import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import { run } from "../main";

afterEach(() => vi.unstubAllGlobals());

const ENV = { BARAKO_URL: "https://cms.test", BARAKO_API_KEY: "bcms_testkey" };
const BASE = "https://cms.test";

interface Call {
  method: string;
  url: string;
  body?: any;
}
interface Reply {
  status?: number;
  body?: unknown;
}

/** Runs the CLI end to end against a fake fetch that records every request. */
async function cli(argv: string[], opts: { env?: Record<string, string>; files?: Record<string, string>; sizes?: Record<string, number>; reply?: (call: Call) => Reply } = {}) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const call: Call = { method: init.method ?? "GET", url, body: init.body === undefined ? undefined : JSON.parse(init.body as string) };
    calls.push(call);
    const r = opts.reply?.(call) ?? { body: {} };
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  });
  const files = opts.files ?? {};
  const wrote: Record<string, string> = {};
  const stdout: string[] = [];
  const stderr: string[] = [];
  const reads: string[] = [];
  const code = await run(argv, { ...ENV, ...opts.env }, {
    readFile: (p) => {
      reads.push(p);
      if (!(p in files)) throw new Error("ENOENT");
      return files[p]!;
    },
    ...(opts.sizes ? { fileSize: (p: string) => opts.sizes![p] ?? 0 } : {}),
    writeFile: (p, text) => {
      wrote[p] = text;
    },
    write: (stream, text) => (stream === "stdout" ? stdout : stderr).push(text),
  });
  const out = stdout.join("");
  const err = stderr.join("");
  return { code, calls, reads, out, err, wrote, json: (out || err).trim().startsWith("{") ? JSON.parse((out || err).trim()) : undefined };
}

const DOC = { version: 1, contentTypes: { post: { fields: [{ name: "Title", type: "text" }] } } };
const PLAN_ONE = {
  applied: false,
  hasDestructiveChanges: false,
  isEmpty: false,
  errors: [],
  refusals: [],
  sections: [
    {
      section: "contentTypes",
      changes: [{ key: "post", kind: "create", summary: "Adds the content type post.", details: ["field Title (text)"] }],
      errors: [],
      refusals: [],
      conflicts: [],
      notes: [],
    },
  ],
};
const PLAN_DESTRUCTIVE = {
  applied: false,
  hasDestructiveChanges: true,
  isEmpty: false,
  errors: [],
  refusals: [],
  sections: [
    {
      section: "contentTypes",
      changes: [
        { key: "post", kind: "change", summary: "Changes the content type post.", details: [] },
        { key: "page", kind: "destructive", summary: "Removes the field Body from page.", details: ["stored values are lost"] },
      ],
      errors: [],
      refusals: [],
      conflicts: [],
      notes: [],
    },
  ],
};
const EMPTY_PLAN = { applied: false, hasDestructiveChanges: false, isEmpty: true, errors: [], refusals: [], sections: [] };
const FILES = { "cms.json": JSON.stringify(DOC), "cms.yaml": "version: 1\ncontentTypes:\n  post:\n    fields:\n      - name: Title\n        type: text\n" };

describe("barako plan", () => {
  it("posts the document from a JSON file and prints the plan as text", async () => {
    const r = await cli(["plan", "-f", "cms.json", "-o", "text"], { files: FILES, reply: () => ({ body: PLAN_ONE }) });
    expect(r.code).toBe(0);
    expect(r.calls.map((c) => `${c.method} ${c.url}`)).toEqual([`POST ${BASE}/api/config/plan`]);
    expect(r.calls[0]!.body).toEqual({ document: DOC });
    expect(r.out).toContain("1 change planned: 1 create, 0 change, 0 destructive.");
    expect(r.out).toContain("contentTypes");
    expect(r.out).toContain("create      post  Adds the content type post.");
    expect(r.out).toContain("field Title (text)");
    expect(r.out).not.toContain("{");
  });

  it("reads a YAML file and sends the same document", async () => {
    const r = await cli(["plan", "-f", "cms.yaml", "-o", "text"], { files: FILES, reply: () => ({ body: EMPTY_PLAN }) });
    expect(r.code).toBe(0);
    expect(r.calls[0]!.body).toEqual({ document: DOC });
    expect(r.out).toContain("Nothing to change.");
  });

  it("tries JSON, then YAML, for a name with no known extension", async () => {
    const files = { a: JSON.stringify(DOC), b: FILES["cms.yaml"] };
    expect((await cli(["plan", "-f", "a"], { files, reply: () => ({ body: EMPTY_PLAN }) })).calls[0]!.body).toEqual({ document: DOC });
    expect((await cli(["plan", "-f", "b"], { files, reply: () => ({ body: EMPTY_PLAN }) })).calls[0]!.body).toEqual({ document: DOC });
  });

  it("shows a destructive plan and says apply needs the flag, with exit 0", async () => {
    const r = await cli(["plan", "-f", "cms.json", "-o", "text"], { files: FILES, reply: () => ({ body: PLAN_DESTRUCTIVE }) });
    expect(r.code).toBe(0);
    expect(r.out).toContain("destructive");
    expect(r.out).toContain("Removes the field Body from page.");
    expect(r.out).toContain("--allow-destructive");
  });

  it("prints one line of JSON by default with a fixed shape: keys and their order", async () => {
    const r = await cli(["plan", "-f", "cms.json"], { files: FILES, reply: () => ({ body: PLAN_DESTRUCTIVE }) });
    expect(r.code).toBe(0);
    expect(r.out.trim().split("\n")).toHaveLength(1);
    expect(Object.keys(r.json)).toEqual(["ok", "result"]);
    const plan = r.json.result;
    expect(Object.keys(plan)).toEqual(["applied", "hasDestructiveChanges", "isEmpty", "errors", "refusals", "sections", "hash"]);
    expect(Object.keys(plan.sections[0])).toEqual(["section", "changes", "errors", "refusals", "conflicts", "notes"]);
    expect(Object.keys(plan.sections[0].changes[0])).toEqual(["key", "kind", "summary", "details"]);
    expect(plan.hasDestructiveChanges).toBe(true);
    expect(plan.isEmpty).toBe(false);
    expect(plan.sections[0].changes.map((c: { kind: string }) => c.kind)).toEqual(["change", "destructive"]);
  });

  it("fills a shape core left short, so the keys never vary", async () => {
    const r = await cli(["plan", "-f", "cms.json"], { files: FILES, reply: () => ({ body: { sections: [{ section: "roles", changes: [{ key: "editor", kind: "destructive" }] }] } }) });
    const plan = r.json.result;
    expect(Object.keys(plan)).toEqual(["applied", "hasDestructiveChanges", "isEmpty", "errors", "refusals", "sections", "hash"]);
    expect(plan.hasDestructiveChanges).toBe(true);
    expect(plan.sections[0]).toEqual({ section: "roles", changes: [{ key: "editor", kind: "destructive", summary: "", details: [] }], errors: [], refusals: [], conflicts: [], notes: [] });
  });
});

describe("a plan that cannot be applied", () => {
  const section = (extra: object) => ({ ...PLAN_ONE, sections: [{ ...PLAN_ONE.sections[0], ...extra }] });

  it("with an error in a section exits 2 as validation, and the envelope keeps the plan", async () => {
    const body = section({ errors: ["post: a field name is used twice"] });
    const r = await cli(["plan", "-f", "cms.json"], { files: FILES, reply: () => ({ body }) });
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(Object.keys(r.json)).toEqual(["ok", "error"]);
    expect(Object.keys(r.json.error)).toEqual(["code", "status", "message", "details"]);
    expect(r.json.error.code).toBe("validation");
    expect(r.json.error.status).toBe(400);
    expect(r.json.error.message).toContain("contentTypes: post: a field name is used twice");
    expect(r.json.error.details.sections[0].errors).toEqual(["post: a field name is used twice"]);
  });

  it("with an error on the document itself exits 2", async () => {
    const r = await cli(["plan", "-f", "cms.json"], { files: FILES, reply: () => ({ body: { ...EMPTY_PLAN, errors: ["No version."] } }) });
    expect(r.code).toBe(2);
    expect(r.json.error.code).toBe("validation");
  });

  it("with a conflict exits 3", async () => {
    const r = await cli(["plan", "-f", "cms.json"], { files: FILES, reply: () => ({ body: section({ conflicts: ["post is changed by another write"] }) }) });
    expect(r.code).toBe(3);
    expect(r.json.error.code).toBe("conflict");
    expect(r.json.error.status).toBe(409);
    expect(r.json.error.message).toContain("post is changed by another write");
  });

  it("with a refusal exits 5 and says these routes need a user token", async () => {
    const r = await cli(["plan", "-f", "cms.json"], { files: FILES, reply: () => ({ body: section({ refusals: ["roles needs manage_roles"] }) }) });
    expect(r.code).toBe(5);
    expect(r.json.error.code).toBe("forbidden");
    expect(r.json.error.message).toContain("These routes need a user token with manage_config, not an API key.");
  });

  it("a plan with only a destructive change is still a plan, exit 0", async () => {
    const r = await cli(["plan", "-f", "cms.json"], { files: FILES, reply: () => ({ body: PLAN_DESTRUCTIVE }) });
    expect(r.code).toBe(0);
    expect(r.json.result.hasDestructiveChanges).toBe(true);
  });
});

describe("barako apply", () => {
  const reply = (c: Call): Reply =>
    c.body.allowDestructive === true ? { body: { ...PLAN_DESTRUCTIVE, applied: true } } : { status: 409, body: PLAN_DESTRUCTIVE };

  it("refuses a destructive plan without --allow-destructive: posts false, shows the plan, exits 3", async () => {
    const r = await cli(["apply", "-f", "cms.json", "-o", "text"], { files: FILES, reply });
    expect(r.code).toBe(3);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.url).toBe(`${BASE}/api/config/apply`);
    expect(r.calls[0]!.body).toEqual({ document: DOC, allowDestructive: false });
    expect(r.out).toBe("");
    expect(r.err).toContain("error (conflict): The document holds destructive changes, so nothing was applied.");
    expect(r.err).toContain("--allow-destructive");
    expect(r.err).toContain("Removes the field Body from page.");
  });

  it("the refusal is the usual error envelope on stderr, names the flag, and keeps the server's plan in details", async () => {
    const r = await cli(["apply", "-f", "cms.json"], { files: FILES, reply });
    expect(r.code).toBe(3);
    expect(r.out).toBe("");
    expect(Object.keys(r.json)).toEqual(["ok", "error"]);
    expect(Object.keys(r.json.error)).toEqual(["code", "status", "message", "details"]);
    expect(r.json.ok).toBe(false);
    expect(r.json.error.code).toBe("conflict");
    expect(r.json.error.status).toBe(409);
    expect(r.json.error.message).toContain("--allow-destructive");
    expect(r.json.error.message).not.toContain("\n");
    expect(r.json.error.details).toEqual(PLAN_DESTRUCTIVE);
  });

  it("with --allow-destructive posts true and prints what was applied", async () => {
    const r = await cli(["apply", "-f", "cms.json", "--allow-destructive", "-o", "text"], { files: FILES, reply });
    expect(r.code).toBe(0);
    expect(r.calls[0]!.body).toEqual({ document: DOC, allowDestructive: true });
    expect(r.out).toContain("Applied 2 changes.");
    expect(r.out).toContain("destructive");
  });

  it("applies a plan with no destructive change without the flag", async () => {
    const r = await cli(["apply", "-f", "cms.yaml", "-o", "text"], { files: FILES, reply: () => ({ body: { ...PLAN_ONE, applied: true } }) });
    expect(r.code).toBe(0);
    expect(r.calls[0]!.body.allowDestructive).toBe(false);
    expect(r.out).toContain("Applied 1 change.");
  });

  it("says so when there was nothing to apply", async () => {
    const r = await cli(["apply", "-f", "cms.json", "-o", "text"], { files: FILES, reply: () => ({ body: { ...EMPTY_PLAN, applied: true } }) });
    expect(r.out).toContain("Nothing to apply.");
  });

  it("prints one line of JSON by default with a fixed shape: keys and their order", async () => {
    const r = await cli(["apply", "-f", "cms.json", "--allow-destructive"], { files: FILES, reply });
    expect(r.code).toBe(0);
    expect(r.out.trim().split("\n")).toHaveLength(1);
    expect(Object.keys(r.json)).toEqual(["ok", "result"]);
    expect(Object.keys(r.json.result)).toEqual(["applied", "hasDestructiveChanges", "isEmpty", "errors", "refusals", "sections", "hash"]);
    expect(Object.keys(r.json.result.sections[0].changes[0])).toEqual(["key", "kind", "summary", "details"]);
    expect(r.json.result.applied).toBe(true);
  });

  it("a 403 exits 5 and says these routes need a user token, not an API key", async () => {
    const r = await cli(["apply", "-f", "cms.json"], { files: FILES, reply: () => ({ status: 403, body: { title: "Forbidden" } }) });
    expect(r.code).toBe(5);
    expect(r.json.error.code).toBe("forbidden");
    expect(r.json.error.status).toBe(403);
    expect(r.json.error.message).toBe("Forbidden These routes need a user token with manage_config, not an API key. Set BARAKO_API_KEY to that token.");
  });

  it("needs -f", async () => {
    const r = await cli(["apply"], { files: FILES });
    expect(r.code).toBe(1);
    expect(r.calls).toHaveLength(0);
    expect(r.json.error.message).toContain('Missing flag "file"');
  });
});

describe("control characters from the server", () => {
  const HOSTILE = {
    ...PLAN_ONE,
    errors: ["bad \u001b[31m doc"],
    sections: [
      {
        section: "sec\u001b]0;x\u0007",
        changes: [{ key: "k\u001b[2Jey", kind: "create", summary: "sum\u009bmary\u001b[2J", details: ["d\u001b[H\r"] }],
        errors: ["e\u009b"],
        refusals: [],
        conflicts: [],
        notes: ["n\u001b"],
      },
    ],
  };
  // The same plan without what makes a plan fail, so it prints.
  const HOSTILE_OK = { ...HOSTILE, errors: [], sections: [{ ...HOSTILE.sections[0], errors: [] }] };
  const clean = (text: string) => {
    expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
  };

  it("are written out, not printed, in the text of a plan", async () => {
    const r = await cli(["plan", "-f", "cms.json", "-o", "text"], { files: FILES, reply: () => ({ body: HOSTILE_OK }) });
    expect(r.code).toBe(0);
    clean(r.out);
    expect(r.out).toContain("k\\u001b[2Jey");
    expect(r.out).toContain("sum\\u009bmary\\u001b[2J");
    expect(r.out).toContain("d\\u001b[H\\u000d");
  });

  it("are written out in a refusal and in the file name of an export", async () => {
    const r = await cli(["apply", "-f", "cms.json", "-o", "text"], { files: FILES, reply: () => ({ status: 409, body: { ...HOSTILE, title: "T\u001b[2J" } }) });
    expect(r.code).toBe(3);
    clean(r.err);
    expect(r.err).toContain("T\\u001b[2J");
    const p = await cli(["plan", "-f", "cms.json", "-o", "text"], { files: FILES, reply: () => ({ body: HOSTILE }) });
    expect(p.code).toBe(2);
    clean(p.err);
    expect(p.err).toContain("k\\u001b[2Jey");
    const e = await cli(["export", "-f", "a\u001b[2J.yaml"], { reply: () => ({ body: { version: 1 } }) });
    clean(e.out);
  });

  it("stay as JSON escapes in the default output", async () => {
    const r = await cli(["plan", "-f", "cms.json"], { files: FILES, reply: () => ({ body: HOSTILE_OK }) });
    clean(r.out);
    expect(r.json.result.sections[0].changes[0].key).toBe("k\u001b[2Jey");
  });
});

describe("barako export", () => {
  const DOC_OUT = { version: 1, exportedAt: "2026-12-10T00:00:00Z", gaps: { roles: ["a stored secret"] }, withheld: ["tenants"], contentTypes: { post: { fields: [] } } };

  it("prints the document in the usual envelope, one line, with nothing on stderr", async () => {
    const r = await cli(["export"], { reply: () => ({ body: DOC_OUT }) });
    expect(r.code).toBe(0);
    expect(r.calls.map((c) => `${c.method} ${c.url}`)).toEqual([`GET ${BASE}/api/config/export`]);
    expect(r.out.trim().split("\n")).toHaveLength(1);
    expect(Object.keys(r.json)).toEqual(["ok", "result"]);
    expect(r.json).toEqual({ ok: true, result: DOC_OUT });
    expect(r.err).toBe("");
  });

  it("with -o text prints the bare document, which can be redirected to a file", async () => {
    const r = await cli(["export", "-o", "text"], { reply: () => ({ body: DOC_OUT }) });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual(DOC_OUT);
  });

  it("-f file.yaml writes YAML that reads back to the same document", async () => {
    const r = await cli(["export", "-f", "out.yaml", "-o", "text"], { reply: () => ({ body: DOC_OUT }) });
    expect(r.code).toBe(0);
    expect(r.out.trim().split("\n")[0]).toBe("Wrote out.yaml (1 section).");
    expect(parseYaml(r.wrote["out.yaml"]!, { schema: "core" })).toEqual(DOC_OUT);
    expect(r.wrote["out.yaml"]).not.toContain("{");
  });

  it("in text mode a written export says what it leaves out", async () => {
    const r = await cli(["export", "-f", "out.yaml", "-o", "text"], { reply: () => ({ body: DOC_OUT }) });
    expect(r.out.trim().split("\n")).toEqual([
      "Wrote out.yaml (1 section).",
      "Withheld: tenants. The key may not read them, so they are not in the file.",
      "Gaps: 1 item in 1 section (roles 1). Stored data the export could not represent, listed under gaps in the file.",
    ]);
    const whole = await cli(["export", "-f", "out.yaml", "-o", "text"], { reply: () => ({ body: { version: 1, contentTypes: {} } }) });
    expect(whole.out.trim()).toBe("Wrote out.yaml (1 section).");
  });

  it("-f file.yml is YAML too, and any other name is JSON", async () => {
    const yml = await cli(["export", "-f", "out.yml"], { reply: () => ({ body: DOC_OUT }) });
    expect(parseYaml(yml.wrote["out.yml"]!, { schema: "core" })).toEqual(DOC_OUT);
    const json = await cli(["export", "-f", "out.json"], { reply: () => ({ body: DOC_OUT }) });
    expect(JSON.parse(json.wrote["out.json"]!)).toEqual(DOC_OUT);
    expect(json.wrote["out.json"]!.endsWith("\n")).toBe(true);
  });

  it("with -f the envelope names the file, in a fixed shape", async () => {
    const r = await cli(["export", "-f", "out.yaml"], { reply: () => ({ body: DOC_OUT }) });
    expect(Object.keys(r.json)).toEqual(["ok", "result"]);
    expect(Object.keys(r.json.result)).toEqual(["written", "sections", "withheld", "gaps"]);
    expect(r.json.result).toEqual({ written: "out.yaml", sections: ["contentTypes"], withheld: ["tenants"], gaps: { roles: ["a stored secret"] } });
  });

  it("sends --sections and --types as comma lists", async () => {
    const r = await cli(["export", "--sections", "contentTypes, roles", "--types", "post"], { reply: () => ({ body: DOC_OUT }) });
    expect(r.calls[0]!.url).toBe(`${BASE}/api/config/export?sections=contentTypes%2Croles&types=post`);
    expect((await cli(["export", "--types", " , "])).code).toBe(1);
  });

  it("writes no file when the server refuses", async () => {
    const r = await cli(["export", "-f", "out.yaml"], { reply: () => ({ status: 403, body: { title: "Forbidden", errors: { capability: ["manage_config is required"] } } }) });
    expect(r.code).toBe(5);
    expect(r.json.error.message).toContain("These routes need a user token with manage_config, not an API key.");
    expect(r.wrote).toEqual({});
  });

  it("reports a file it cannot write", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(DOC_OUT)));
    const err: string[] = [];
    const code = await run(["export", "-f", "/nope/out.yaml"], ENV, {
      readFile: () => "",
      writeFile: () => {
        throw new Error("EACCES");
      },
      write: (_s, t) => err.push(t),
    });
    expect(code).toBe(1);
    expect(err.join("")).toContain("Cannot write the file /nope/out.yaml.");
  });
});

describe("a file that cannot be used", () => {
  it("a missing file is a usage error, exit 1, and nothing is sent", async () => {
    const r = await cli(["plan", "-f", "nope.yaml", "-o", "text"], { files: FILES });
    expect(r.code).toBe(1);
    expect(r.calls).toHaveLength(0);
    expect(r.err).toContain("error (usage): Cannot read the file nope.yaml.");
  });

  it("invalid JSON is exit 2 and never echoes the content", async () => {
    const r = await cli(["apply", "-f", "bad.json"], { files: { "bad.json": '{\n  "version": 1,\n  "token": bcms_secretvalue\n}' } });
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(0);
    expect(r.json.error.code).toBe("validation");
    expect(r.json.error.message).toMatch(/^bad\.json is not valid JSON( \(line \d+, column \d+\))?\.$/);
    expect(r.err).not.toContain("bcms_secretvalue");
  });

  it("invalid YAML is exit 2", async () => {
    const r = await cli(["plan", "-f", "bad.yaml", "-o", "text"], { files: { "bad.yaml": "version: 1\ncontentTypes: [unclosed\n" } });
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(0);
    expect(r.err).toMatch(/^error \(validation\): bad\.yaml is not valid YAML \(line \d+, column \d+: [A-Z_]+\)\.\n$/);
  });

  it("a .json file is not read as YAML", async () => {
    const r = await cli(["plan", "-f", "a.json", "-o", "text"], { files: { "a.json": "version: 1\n" } });
    expect(r.code).toBe(2);
    expect(r.err).toContain("a.json is not valid JSON");
  });

  it("a name with no known extension that is neither says so", async () => {
    const r = await cli(["plan", "-f", "a.txt", "-o", "text"], { files: { "a.txt": "a: [1\nb: }{" } });
    expect(r.code).toBe(2);
    expect(r.err).toContain("a.txt is neither valid JSON nor valid YAML");
  });

  it("a file that is not an object is exit 2", async () => {
    for (const [name, text] of [["list.yaml", "- a\n- b\n"], ["num.json", "3"], ["empty.yaml", ""], ["null.json", "null"]] as const) {
      const r = await cli(["plan", "-f", name, "-o", "text"], { files: { [name]: text } });
      expect(r.code, name).toBe(2);
      expect(r.err, name).toContain(`${name} must hold a configuration document`);
    }
  });
});

describe("a file that is too big, or reads two ways", () => {
  it("over 10 MB by its size on disk is refused with exit 2 before it is read", async () => {
    const r = await cli(["plan", "-f", "big.yaml"], { files: { "big.yaml": "version: 1\n" }, sizes: { "big.yaml": 11 * 1024 * 1024 } });
    expect(r.code).toBe(2);
    expect(r.reads).toEqual([]);
    expect(r.calls).toHaveLength(0);
    expect(r.json.error.code).toBe("validation");
    expect(r.json.error.message).toBe("big.yaml is 11.0 MB, over the 10 MB limit for a configuration file.");
  });

  it("over 10 MB once read is refused too, when no size was available", async () => {
    const big = JSON.stringify({ version: 1, pad: "a".repeat(10 * 1024 * 1024 + 1) });
    const r = await cli(["plan", "-f", "big.json"], { files: { "big.json": big } });
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(0);
    expect(r.json.error.message).toMatch(/over the 10 MB limit/);
  });

  it("a file just under the limit is read", async () => {
    const r = await cli(["plan", "-f", "ok.yaml"], { files: { "ok.yaml": "version: 1\n" }, sizes: { "ok.yaml": 10 * 1024 * 1024 }, reply: () => ({ body: EMPTY_PLAN }) });
    expect(r.code).toBe(0);
  });

  it("YAML with a tag the parser does not know is an error, not a changed value", async () => {
    const r = await cli(["plan", "-f", "tag.yaml"], { files: { "tag.yaml": "version: 1\nnote: !!nonsense value\n" } });
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(0);
    expect(r.json.error.message).toMatch(/^tag\.yaml is not valid YAML \(line 2, column \d+: TAG_RESOLVE_FAILED\)\.$/);
  });

  it("a repeated key in JSON is refused, as it is in YAML, and the name is not echoed", async () => {
    const dup = '{\n  "version": 1,\n  "contentTypes": {},\n  "contentTypes": {"post": {}}\n}';
    for (const name of ["dup.json", "dup"]) {
      const r = await cli(["plan", "-f", name], { files: { [name]: dup } });
      expect(r.code, name).toBe(2);
      expect(r.calls, name).toHaveLength(0);
      expect(r.json.error.message, name).toBe(`${name} holds a key more than once (line 4, column 3).`);
    }
    const nested = await cli(["plan", "-f", "n.json"], { files: { "n.json": '{"version":1,"a":{"b":1,"b":2}}' } });
    expect(nested.code).toBe(2);
    const yaml = await cli(["plan", "-f", "dup.yaml"], { files: { "dup.yaml": "version: 1\na: 1\na: 2\n" } });
    expect(yaml.code).toBe(2);
  });

  it("checks a JSON object of 50000 keys in well under 3 seconds, for JSON and for YAML", async () => {
    const entries = Array.from({ length: 50_000 }, (_, i) => `"key${i}":{"n":${i}}`).join(",");
    const json = `{"version":1,${entries}}`;
    const yaml = "version: 1\n" + Array.from({ length: 50_000 }, (_, i) => `key${i}: {n: ${i}}`).join("\n") + "\n";
    for (const [name, text] of [["big.json", json], ["big.yaml", yaml]] as const) {
      const started = Date.now();
      const r = await cli(["plan", "-f", name], { files: { [name]: text }, reply: () => ({ body: EMPTY_PLAN }) });
      expect(r.code, name).toBe(0);
      expect(Date.now() - started, name).toBeLessThan(3000);
      expect(Object.keys(r.calls[0]!.body.document)).toHaveLength(50_001);
    }
  });

  it("still finds a repeated key at the end of 50000 keys, and one deep in the tree", async () => {
    const entries = Array.from({ length: 50_000 }, (_, i) => `"key${i}":1`).join(",");
    const last = await cli(["plan", "-f", "d.json"], { files: { "d.json": `{"version":1,${entries},"key7":2}` } });
    expect(last.code).toBe(2);
    expect(last.json.error.message).toMatch(/^d\.json holds a key more than once \(line 1, column \d+\)\.$/);

    const depth = 90; // a map and an array each, 180 levels
    const deep = `{"version":1,"a":${'{"x":['.repeat(depth)}{"k":1,"j":2,"k":3}${"]}".repeat(depth)}}`;
    const r = await cli(["plan", "-f", "deep.json"], { files: { "deep.json": deep } });
    expect(r.code).toBe(2);
    expect(r.json.error.message).toMatch(/holds a key more than once/);

    const yamlDeep = "version: 1\na:\n  - b:\n      c: 1\n      d: 2\n      c: 3\n";
    expect((await cli(["plan", "-f", "deep.yaml"], { files: { "deep.yaml": yamlDeep } })).json.error.message).toBe("deep.yaml holds a key more than once (line 6, column 7).");
  });

  it("refuses a document nested past 200 levels as too deep, and does not skip the check", async () => {
    const tooDeep = `{"version":1,"a":${"[".repeat(300)}${"]".repeat(300)}}`;
    const r = await cli(["plan", "-f", "deep.json"], { files: { "deep.json": tooDeep } });
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(0);
    expect(r.json.error.message).toBe("deep.json is nested more than 200 levels deep.");
    const y = await cli(["plan", "-f", "deep.yaml"], { files: { "deep.yaml": `version: 1\na: ${"[".repeat(300)}${"]".repeat(300)}\n` } });
    expect(y.code).toBe(2);
    expect(y.json.error.message).toMatch(/nested more than 200 levels deep|RESOURCE_EXHAUSTION/);
    const ok = await cli(["plan", "-f", "ok.json"], { files: { "ok.json": `{"version":1,"a":${"[".repeat(150)}${"]".repeat(150)}}` }, reply: () => ({ body: EMPTY_PLAN }) });
    expect(ok.code).toBe(0);
  });

  it("the same key in two different objects is fine", async () => {
    const r = await cli(["plan", "-f", "ok.json"], { files: { "ok.json": '{"version":1,"a":{"name":"x"},"b":{"name":"y"}}' }, reply: () => ({ body: EMPTY_PLAN }) });
    expect(r.code).toBe(0);
    expect(r.calls[0]!.body).toEqual({ document: { version: 1, a: { name: "x" }, b: { name: "y" } } });
  });
});

describe("a refusal from core", () => {
  it("text mode cannot be made to show a fake error line by a newline in the server's text", async () => {
    const body = { title: "Conflict\nerror (server): fake", detail: "first\r\nerror (ok): forged", errors: ["x\nerror (rule): y"] };
    const r = await cli(["apply", "-f", "cms.json", "-o", "text"], { files: FILES, reply: () => ({ status: 409, body }) });
    expect(r.code).toBe(3);
    const lines = r.err.trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]!.startsWith("error (conflict): ")).toBe(true);
    expect(r.err).toContain("Conflict\\u000aerror (server): fake");
    expect(r.err).toContain("first\\u000d\\u000aerror (ok): forged");
  });

  it("the plan under a refusal is the CLI's own lines, after the one error line", async () => {
    const r = await cli(["apply", "-f", "cms.json", "-o", "text"], { files: FILES, reply: () => ({ status: 409, body: PLAN_DESTRUCTIVE }) });
    const lines = r.err.split("\n");
    expect(lines[0]).toMatch(/^error \(conflict\): The document holds destructive changes/);
    expect(lines.filter((l) => l.startsWith("error ("))).toHaveLength(1);
    expect(r.err).toContain("destructive page  Removes the field Body from page.");
  });

  it("a 409 problem detail prints its title and errors, exit 3", async () => {
    const body = { type: "about:blank", title: "Conflict", status: 409, errors: { contentTypes: ["The type post changed while it was applied."] } };
    const r = await cli(["apply", "-f", "cms.json", "-o", "text"], { files: FILES, reply: () => ({ status: 409, body }) });
    expect(r.code).toBe(3);
    expect(r.err).toBe("error (conflict): Conflict contentTypes: The type post changed while it was applied.\n");
  });

  it("a 422 problem detail prints its title and errors, exit 2", async () => {
    const body = { title: "Unprocessable Entity", detail: "The document breaks a rule.", errors: ["version must be 1", { message: "roles is empty" }] };
    const r = await cli(["apply", "-f", "cms.json"], { files: FILES, reply: () => ({ status: 422, body }) });
    expect(r.code).toBe(2);
    expect(r.json.error).toEqual({
      code: "rule",
      status: 422,
      message: "Unprocessable Entity The document breaks a rule. version must be 1 roles is empty",
      details: body,
    });
  });

  it("a 409 on a changed record prints the conflicts of the plan, not the destructive hint", async () => {
    const plan = { ...PLAN_DESTRUCTIVE, sections: [{ ...PLAN_DESTRUCTIVE.sections[0], conflicts: ["post is being changed by another write"] }] };
    const r = await cli(["apply", "-f", "cms.json", "--allow-destructive", "-o", "text"], { files: FILES, reply: () => ({ status: 409, body: plan }) });
    expect(r.code).toBe(3);
    expect(r.err).toContain("error (conflict): The server refused the change. contentTypes: post is being changed by another write");
    expect(r.err).not.toContain("holds destructive changes");
  });

  it("a 400 for a document core cannot read lists its errors, exit 2", async () => {
    const body = { applied: false, errors: ["The document declares no version. This server reads version 1: add \"version\": 1."], refusals: [], sections: [] };
    const r = await cli(["plan", "-f", "cms.json", "-o", "text"], { files: FILES, reply: () => ({ status: 400, body }) });
    expect(r.code).toBe(2);
    expect(r.err).toBe("error (validation): The document cannot be applied. The document declares no version. This server reads version 1: add \"version\": 1.\n");
  });

  it("a 403 lists what the key may not do, exit 5", async () => {
    const body = { applied: false, errors: [], refusals: ["roles: manage_roles is required"], sections: [] };
    const r = await cli(["plan", "-f", "cms.json", "-o", "text"], { files: FILES, reply: () => ({ status: 403, body }) });
    expect(r.code).toBe(5);
    expect(r.err).toContain("roles: manage_roles is required");
  });

  it("a server error with a body that is not an object keeps the usual message and exit 6", async () => {
    const r = await cli(["plan", "-f", "cms.json"], { files: FILES, reply: () => ({ status: 500, body: "boom" }) });
    expect(r.code).toBe(6);
  });

  it("never prints the key", async () => {
    const body = { title: "Conflict", detail: "key bcms_testkey was seen" };
    const r = await cli(["apply", "-f", "cms.json"], { files: FILES, reply: () => ({ status: 409, body }) });
    expect(r.err).not.toContain("bcms_testkey");
  });
});

describe("the command list", () => {
  it("names the three commands and the -f short flag, and leaves -o to --output", async () => {
    const r = await cli(["commands"]);
    const byName = Object.fromEntries(r.json.result.commands.map((c: { name: string; args: { name: string; short?: string }[] }) => [c.name, c.args]));
    expect(byName.plan.find((a: { name: string }) => a.name === "file").short).toBe("f");
    expect(byName.apply.map((a: { name: string }) => a.name)).toEqual(["file", "expect", "allow-destructive"]);
    expect(byName.export.find((a: { name: string }) => a.name === "file").short).toBe("f");
    expect(r.json.result.globals.find((g: { name: string }) => g.name === "output").short).toBe("o");
    expect(r.json.result.globals.map((g: { name: string }) => g.name)).toEqual(["url", "key-file", "allow-http", "output"]);
  });
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const DOC_HASH = sha('{"contentTypes":{"post":{"fields":[{"name":"Title","type":"text"}]}},"version":1}');

describe("the document hash and apply --expect", () => {
  it("plan returns the SHA-256 of the canonical document, last in the result, whatever the key order or format", async () => {
    const reordered = '{"version":1,"contentTypes":{"post":{"fields":[{"type":"text","name":"Title"}]}}}';
    for (const [name, text] of [["cms.json", FILES["cms.json"]], ["cms.yaml", FILES["cms.yaml"]], ["re.json", reordered]] as const) {
      const r = await cli(["plan", "-f", name], { files: { [name]: text }, reply: () => ({ body: EMPTY_PLAN }) });
      expect(r.json.result.hash, name).toBe(DOC_HASH);
      expect(Object.keys(r.json.result).at(-1)).toBe("hash");
    }
    const other = await cli(["plan", "-f", "o.json"], { files: { "o.json": '{"version":1}' }, reply: () => ({ body: EMPTY_PLAN }) });
    expect(other.json.result.hash).not.toBe(DOC_HASH);
  });

  it("the text of a plan prints the hash and how to use it", async () => {
    const r = await cli(["plan", "-f", "cms.json", "-o", "text"], { files: FILES, reply: () => ({ body: PLAN_ONE }) });
    expect(r.out).toContain(`Document hash: ${DOC_HASH} (apply --expect <hash> applies only this document)`);
  });

  it("apply --expect with the planned hash sends the document", async () => {
    const r = await cli(["apply", "-f", "cms.json", "--expect", DOC_HASH.toUpperCase()], { files: FILES, reply: () => ({ body: { ...PLAN_ONE, applied: true } }) });
    expect(r.code).toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.json.result.hash).toBe(DOC_HASH);
  });

  it("apply --expect refuses a file that changed since the plan: exit 3, conflict, nothing sent", async () => {
    const changed = JSON.stringify({ ...DOC, contentTypes: { post: { fields: [] }, page: {} } });
    const r = await cli(["apply", "-f", "cms.json", "--expect", DOC_HASH, "--allow-destructive"], { files: { "cms.json": changed } });
    expect(r.code).toBe(3);
    expect(r.calls).toHaveLength(0);
    expect(r.json.error.code).toBe("conflict");
    expect(r.json.error.message).toContain(`--expect is ${DOC_HASH}`);
    expect(r.json.error.message).toContain("Run plan again");
    expect(r.json.error.details).toEqual({ expected: DOC_HASH, actual: sha('{"contentTypes":{"page":{},"post":{"fields":[]}},"version":1}') });
  });

  it("apply --expect needs a hash as plan printed it", async () => {
    const r = await cli(["apply", "-f", "cms.json", "--expect", "abc"], { files: FILES });
    expect(r.code).toBe(1);
    expect(r.calls).toHaveLength(0);
    expect(r.json.error.code).toBe("usage");
  });

  it("without --expect apply sends whatever the file holds", async () => {
    const r = await cli(["apply", "-f", "cms.json"], { files: FILES, reply: () => ({ body: { ...PLAN_ONE, applied: true } }) });
    expect(r.calls).toHaveLength(1);
  });
});

describe("aliases, loops and keys in YAML", () => {
  const rejects = async (text: string, message: RegExp, file = "a.yaml") => {
    const r = await cli(["plan", "-f", file], { files: { [file]: text } });
    expect(r.code, text).toBe(2);
    expect(r.calls, text).toHaveLength(0);
    expect(r.json.error.message, text).toMatch(message);
  };

  it("an alias bomb is refused by the alias limit, exit 2", async () => {
    const layers = ["a: &a [" + Array(9).fill("lol").join(",") + "]"];
    let prev = "a";
    for (const n of ["b", "c", "d", "e", "f", "g", "h", "i"]) {
      layers.push(`${n}: &${n} [${Array(9).fill("*" + prev).join(",")}]`);
      prev = n;
    }
    await rejects("version: 1\n" + layers.join("\n") + "\n", /expands its aliases to more than the limit allows/);
  });

  it("aliases that stay under the limit but expand past 10 MB are refused once serialized", async () => {
    const big = "x".repeat(1024 * 1024);
    const text = `version: 1\nbase: &s "${big}"\n` + Array.from({ length: 11 }, (_, i) => `copy${i}: *s`).join("\n") + "\n";
    expect(text.length).toBeLessThan(10 * 1024 * 1024);
    await rejects(text, /MB once its aliases are expanded, over the 10 MB limit/);
  });

  it("120 levels and 120 more through an alias are 240 resolved levels, refused as too deep", async () => {
    const text = `version: 1\na: &a ${"[".repeat(119)}x${"]".repeat(119)}\nb: ${"[".repeat(119)}*a${"]".repeat(119)}\n`;
    await rejects(text, /^a\.yaml is nested more than 200 levels deep\.$/);
  });

  it("an alias that points at its own parent is a loop, exit 2, not an exit 6 crash", async () => {
    await rejects("version: 1\nitems: &x\n  - *x\n", /holds a loop/);
    await rejects("version: 1\nitems: &x\n  child: *x\n", /holds a loop/);
  });

  it("an alias used twice that is not a loop is fine", async () => {
    const r = await cli(["plan", "-f", "ok.yaml"], { files: { "ok.yaml": "version: 1\nbase: &b {n: 1}\none: *b\ntwo: *b\n" }, reply: () => ({ body: EMPTY_PLAN }) });
    expect(r.code).toBe(0);
    expect(r.calls[0]!.body.document).toEqual({ version: 1, base: { n: 1 }, one: { n: 1 }, two: { n: 1 } });
  });

  it("keys 1 and \"1\", and 1 and 1.0, are one property and are refused", async () => {
    await rejects('version: 1\n1: a\n"1": b\n', /^a\.yaml holds a key more than once \(line 3, column 1\)\.$/);
    await rejects("version: 1\n1: a\n1.0: b\n", /holds a key more than once/);
    // A null key becomes the property "", as the yaml package builds the object. It is not "null".
    await rejects('version: 1\nnull: a\n"": b\n', /holds a key more than once \(line 3, column 1\)/);
    await rejects("version: 1\n~: a\n\"\": b\n", /holds a key more than once/);
    const ok = await cli(["plan", "-f", "ok.yaml"], { files: { "ok.yaml": 'version: 1\nnull: a\n"null": b\n' }, reply: () => ({ body: EMPTY_PLAN }) });
    expect(ok.code).toBe(0);
    expect(ok.calls[0]!.body.document).toEqual({ version: 1, "": "a", null: "b" });
  });

  it("a key that is a collection or an alias is refused", async () => {
    await rejects("version: 1\n? [a, b]\n: value\n", /uses a key that is not a plain value \(line 2, column 3\)/);
    await rejects("version: 1\n&k name: 1\n*k : 2\n", /uses a key that is not a plain value|holds a key more than once/);
    await rejects("version: 1\n? {a: 1}\n: value\n", /uses a key that is not a plain value/);
  });
});

describe("403 with a body that is not an object", () => {
  it("still says these routes need a user token, for plan, apply and export", async () => {
    for (const argv of [["plan", "-f", "cms.json"], ["apply", "-f", "cms.json"], ["export"]]) {
      const r = await cli(argv, { files: FILES, reply: () => ({ status: 403, body: "nope" }) });
      expect(r.code, argv[0]).toBe(5);
      expect(r.json.error.code, argv[0]).toBe("forbidden");
      expect(r.json.error.message, argv[0]).toContain("These routes need a user token with manage_config, not an API key.");
    }
  });
});

describe("the key in an exported document", () => {
  it("is redacted in the file as it is on stdout", async () => {
    const doc = { version: 1, connectors: { c: { header: "Bearer bcms_testkey", note: "ok" } } };
    const file = await cli(["export", "-f", "out.yaml"], { reply: () => ({ body: doc }) });
    expect(file.code).toBe(0);
    expect(file.wrote["out.yaml"]).not.toContain("bcms_testkey");
    expect(file.wrote["out.yaml"]).toContain("Bearer [redacted]");
    const json = await cli(["export", "-f", "out.json"], { reply: () => ({ body: doc }) });
    expect(json.wrote["out.json"]).not.toContain("bcms_testkey");
    const stdout = await cli(["export"], { reply: () => ({ body: doc }) });
    expect(stdout.out).not.toContain("bcms_testkey");
    expect(stdout.out).toContain("Bearer [redacted]");
  });
});

describe("a key with a C1 character in it", () => {
  const KEY = "bcms_k\u0085ey_9";

  it("is redacted from text output before the character is escaped", async () => {
    const body = { title: "Conflict", detail: `the key ${KEY} was seen` };
    const r = await cli(["apply", "-f", "cms.json", "-o", "text"], { env: { BARAKO_API_KEY: KEY }, files: FILES, reply: () => ({ status: 409, body }) });
    expect(r.code).toBe(3);
    expect(r.err).not.toContain("bcms_k");
    expect(r.err).not.toContain("u0085");
    expect(r.err).not.toContain("ey_9");
    expect(r.err).toContain("[redacted]");
  });

  it("is redacted from JSON output too", async () => {
    const body = { title: "Conflict", detail: `the key ${KEY} was seen` };
    const r = await cli(["apply", "-f", "cms.json"], { env: { BARAKO_API_KEY: KEY }, files: FILES, reply: () => ({ status: 409, body }) });
    expect(r.err).not.toContain("bcms_k");
    expect(r.err).not.toContain("u0085");
    expect(r.err).toContain("[redacted]");
  });
});

describe("redaction happens on the raw values, before any text is built", () => {
  const KEY = "bcms_k\u001bey_7";

  it("a plan whose summary and details hold the key with a control character prints neither the key nor its pieces", async () => {
    const plan = {
      ...PLAN_ONE,
      sections: [{ ...PLAN_ONE.sections[0], changes: [{ key: `k-${KEY}`, kind: "create", summary: `uses ${KEY}`, details: [`header ${KEY}`] }], notes: [KEY] }],
    };
    const r = await cli(["plan", "-f", "cms.json", "-o", "text"], { env: { BARAKO_API_KEY: KEY }, files: FILES, reply: () => ({ body: plan }) });
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("bcms_k");
    expect(r.out).not.toContain("u001b");
    expect(r.out).not.toContain("ey_7");
    expect(r.out).toContain("uses [redacted]");
    expect(r.out).toContain("header [redacted]");
    expect(r.out).toContain("k-[redacted]");
  });

  it("the same holds for a plan in a refusal's text lines and for an export written as text", async () => {
    const plan = { ...PLAN_DESTRUCTIVE, sections: [{ ...PLAN_DESTRUCTIVE.sections[0], changes: [{ key: "page", kind: "destructive", summary: `drops ${KEY}`, details: [] }] }] };
    const r = await cli(["apply", "-f", "cms.json", "-o", "text"], { env: { BARAKO_API_KEY: KEY }, files: FILES, reply: () => ({ status: 409, body: plan }) });
    expect(r.err).not.toContain("bcms_k");
    expect(r.err).not.toContain("u001b");
    const e = await cli(["export", "-o", "text"], { env: { BARAKO_API_KEY: KEY }, reply: () => ({ body: { version: 1, note: KEY } }) });
    expect(e.out).not.toContain("bcms_k");
    expect(e.out).not.toContain("u001b");
  });
});
