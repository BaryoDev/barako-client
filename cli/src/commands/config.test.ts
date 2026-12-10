import { afterEach, describe, expect, it, vi } from "vitest";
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
async function cli(argv: string[], opts: { files?: Record<string, string>; reply?: (call: Call) => Reply } = {}) {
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
  const code = await run(argv, ENV, {
    readFile: (p) => {
      if (!(p in files)) throw new Error("ENOENT");
      return files[p]!;
    },
    writeFile: (p, text) => {
      wrote[p] = text;
    },
    write: (stream, text) => (stream === "stdout" ? stdout : stderr).push(text),
  });
  const out = stdout.join("");
  const err = stderr.join("");
  return { code, calls, out, err, wrote, json: (out || err).trim().startsWith("{") ? JSON.parse((out || err).trim()) : undefined };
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
    expect(Object.keys(plan)).toEqual(["applied", "hasDestructiveChanges", "isEmpty", "errors", "refusals", "sections"]);
    expect(Object.keys(plan.sections[0])).toEqual(["section", "changes", "errors", "refusals", "conflicts", "notes"]);
    expect(Object.keys(plan.sections[0].changes[0])).toEqual(["key", "kind", "summary", "details"]);
    expect(plan.hasDestructiveChanges).toBe(true);
    expect(plan.isEmpty).toBe(false);
    expect(plan.sections[0].changes.map((c: { kind: string }) => c.kind)).toEqual(["change", "destructive"]);
  });

  it("fills a shape core left short, so the keys never vary", async () => {
    const r = await cli(["plan", "-f", "cms.json"], { files: FILES, reply: () => ({ body: { sections: [{ section: "roles", changes: [{ key: "editor", kind: "destructive" }] }] } }) });
    const plan = r.json.result;
    expect(Object.keys(plan)).toEqual(["applied", "hasDestructiveChanges", "isEmpty", "errors", "refusals", "sections"]);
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
    expect(Object.keys(r.json.result)).toEqual(["applied", "hasDestructiveChanges", "isEmpty", "errors", "refusals", "sections"]);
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
    expect(r.out.trim()).toBe("Wrote out.yaml (1 section).");
    expect(parseYaml(r.wrote["out.yaml"]!, { schema: "core" })).toEqual(DOC_OUT);
    expect(r.wrote["out.yaml"]).not.toContain("{");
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

describe("a refusal from core", () => {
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
    expect(byName.apply.map((a: { name: string }) => a.name)).toEqual(["file", "allow-destructive"]);
    expect(byName.export.find((a: { name: string }) => a.name === "file").short).toBe("f");
    expect(r.json.result.globals.find((g: { name: string }) => g.name === "output").short).toBe("o");
    expect(r.json.result.globals.map((g: { name: string }) => g.name)).toEqual(["url", "key-file", "allow-http", "output"]);
  });
});
