// What every command prints with --json, pinned by key names, key order and the type of each value.
//
// The table at the top lists every command the CLI registers, and the test that pins its success and
// its failure. A walking test fails, naming the command, when a command has no entry, so a new command
// cannot ship without a pin. Where a command passes the server's body through, the pin covers what the
// CLI adds or guarantees (the envelope, nothing dropped, nothing added) and the rest is the server's
// contract. Plan, apply and export keep their success pins in src/commands/config.test.ts.
//
// There are no known gaps: every path of every command is pinned.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run, type Io } from "../src/main";
import { CliError, render, type ErrorCode } from "../src/output";
import { commands, type Command } from "../src/registry";
import { makeStackCommands, type DockerResult, type HttpReply, type StackDeps } from "../src/commands/stack";

afterEach(() => vi.unstubAllGlobals());

const ENV = { BARAKO_URL: "https://cms.test", BARAKO_API_KEY: "bcms_testkey" };
const THIS = "test/json-shapes.test.ts";
const CONFIG_TESTS = "src/commands/config.test.ts";

// ---------------------------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------------------------

interface Ref {
  /** Relative to cli/. */
  file: string;
  suite?: string;
  test: string;
}
type Pins = Ref[] | { reason: string };
interface Entry {
  success: Pins;
  failure: Pins;
}

const P = {
  commands: "commands: the list and the global options keep their keys and order",
  types: "types: the result is an array of names",
  schema: "schema: the server's fields, then dataSchema last, with its own keys in order",
  contentList: "content list: the server's page passes through, and --all gives items then truncated",
  contentGet: "content get: the server's entry passes through without its etag",
  contentHistory: "content history: the result is one flat array",
  pagesTree: "pages tree: the server's tree passes through",
  contentCreate: "content create: the server's answer passes through, a dry run too",
  contentUpdate: "content update: the server's answer passes through, with etag last when the server sends one",
  contentStatus: "content publish, unpublish and archive: id, status, then message when the server sends one",
  contentRestore: "content restore: id and status, and a dry run says dryRun, checkedBy, from, to",
  contentTransition: "content transition: id and transition, then message when the server sends one",
  contentSchedule: "content schedule: the server's answer passes through, null when it sends none",
  contentRollback: "content rollback: the server's entry passes through",
  contentErase: "content erase: erased is the id",
  resources: "resources: name, source, verbs, routes, dryRun for each resource",
  genericGet: "get: the server's row passes through without its etag",
  genericList: "list: the server's page passes through, and --all gives items then truncated",
  genericCreate: "create: the server's answer passes through",
  genericUpdate: "update: the server's answer passes through, with etag last when the server sends one",
  genericDelete: "delete: deleted and resource",
  mcpFailure: "mcp: the two refusals before it serves use the error envelope",
  upSuccess: "up: the result keeps its keys and order on a first start and on a running stack",
  upFailure: "up: a refusal before it prints progress uses the error envelope",
  upStatus: "status: an unconfigured stack, and a configured one with its services and urls",
  down: "down: stopped with a reason, or stopped with dataKept",
  reset: "reset: reset with a reason, with dataDeleted, and repaired when it had to clean up by hand",
  stackFailures: "status, down and reset: a corrupt stack and a missing --yes use the error envelope",
  usage: "every command answers a bad flag in the error envelope",
  http: "every command that calls the server answers each refusal and a network failure in the error envelope",
  codes: "the error envelope has the same keys and value types for every error code",
  walk: "every registered command has an entry in the shape table, and every entry names a command that exists",
  withheld: "the withheld output has the keys of every other error and holds none of the withheld value",
  upQuiet: "up: progress lines go to a terminal in either format, and to a pipe only with -o text",
  upBootstrapFailure: "up: a failure in the bootstrap leaves the one error line on a pipe, and ends a terminal's stderr with it",
  upFormat: "up: a run with no format set means JSON, so a pipe gets no progress line",
  upNotice: "up: notice sits right after bootstrapped, whether it came from the start, a running stack or the bootstrap",
};

const mine = (test: string): Ref => ({ file: THIS, test });
const cfg = (suite: string, test: string): Ref => ({ file: CONFIG_TESTS, suite, test });
const FAIL_ONLINE = [mine(P.usage), mine(P.http)];
const FAIL_OFFLINE = [mine(P.usage)];

/** One entry for each command the CLI registers. */
const SHAPES: Record<string, Entry> = {
  commands: { success: [mine(P.commands)], failure: FAIL_OFFLINE },
  plan: {
    success: [cfg("barako plan", "prints one line of JSON by default with a fixed shape: keys and their order")],
    failure: FAIL_ONLINE,
  },
  apply: {
    success: [cfg("barako apply", "prints one line of JSON by default with a fixed shape: keys and their order")],
    failure: FAIL_ONLINE,
  },
  export: {
    success: [
      cfg("barako export", "prints the document in the usual envelope, one line, with nothing on stderr"),
      cfg("barako export", "with -f the envelope names the file, in a fixed shape"),
    ],
    failure: FAIL_ONLINE,
  },
  types: { success: [mine(P.types)], failure: FAIL_ONLINE },
  schema: { success: [mine(P.schema)], failure: FAIL_ONLINE },
  "content list": { success: [mine(P.contentList)], failure: FAIL_ONLINE },
  "content get": { success: [mine(P.contentGet)], failure: FAIL_ONLINE },
  "content history": { success: [mine(P.contentHistory)], failure: FAIL_ONLINE },
  "pages tree": { success: [mine(P.pagesTree)], failure: FAIL_ONLINE },
  "content create": { success: [mine(P.contentCreate)], failure: FAIL_ONLINE },
  "content update": { success: [mine(P.contentUpdate)], failure: FAIL_ONLINE },
  "content publish": { success: [mine(P.contentStatus)], failure: FAIL_ONLINE },
  "content unpublish": { success: [mine(P.contentStatus)], failure: FAIL_ONLINE },
  "content archive": { success: [mine(P.contentStatus)], failure: FAIL_ONLINE },
  "content restore": { success: [mine(P.contentRestore)], failure: FAIL_ONLINE },
  "content transition": { success: [mine(P.contentTransition)], failure: FAIL_ONLINE },
  "content schedule": { success: [mine(P.contentSchedule)], failure: FAIL_ONLINE },
  "content rollback": { success: [mine(P.contentRollback)], failure: FAIL_ONLINE },
  "content erase": { success: [mine(P.contentErase)], failure: FAIL_ONLINE },
  resources: { success: [mine(P.resources)], failure: FAIL_OFFLINE },
  get: { success: [mine(P.genericGet)], failure: FAIL_ONLINE },
  list: { success: [mine(P.genericList)], failure: FAIL_ONLINE },
  create: { success: [mine(P.genericCreate)], failure: FAIL_ONLINE },
  update: { success: [mine(P.genericUpdate)], failure: FAIL_ONLINE },
  delete: { success: [mine(P.genericDelete)], failure: FAIL_ONLINE },
  // The one command with no result. stdout is the MCP protocol: JSON-RPC lines from a server that runs
  // until its input ends. It never prints the result envelope on success. Its refusals before it starts
  // serving do use the envelope.
  mcp: {
    success: { reason: "a long running stdio server: stdout is JSON-RPC lines for an MCP client, not a result envelope" },
    failure: [mine(P.usage), mine(P.mcpFailure)],
  },
  up: {
    success: [mine(P.upSuccess), mine(P.upNotice), mine(P.upFormat)],
    failure: [mine(P.usage), mine(P.upFailure), mine(P.upQuiet), mine(P.upBootstrapFailure)],
  },
  status: { success: [mine(P.upStatus)], failure: [mine(P.usage), mine(P.stackFailures)] },
  down: { success: [mine(P.down)], failure: [mine(P.usage), mine(P.stackFailures)] },
  reset: { success: [mine(P.reset)], failure: [mine(P.usage), mine(P.stackFailures)] },
};

/** Entries that name the shared error pins above must be in the matching list below. */
const ONLINE_COMMANDS = Object.entries(SHAPES)
  .filter(([, e]) => Array.isArray(e.failure) && e.failure.some((r) => r.test === P.http))
  .map(([name]) => name);

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

/** Every test title in this file, so the table can check its own references. */
const titles = new Set<string>();
function pin(title: string, fn: () => void | Promise<void>) {
  titles.add(title);
  it(title, fn);
}

/** The type of a JSON value as one word. An array says what it holds. */
function ty(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) {
    const kinds = [...new Set(v.map(ty))];
    return kinds.length === 0 ? "array(empty)" : `array(${kinds.join("|")})`;
  }
  return typeof v;
}

/** Key and type for every key, in order. Equal to a list only when names, order and types all match. */
function shape(v: unknown): [string, string][] {
  return Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, ty(x)]);
}

interface Call {
  method: string;
  url: string;
  body?: any;
}
interface Reply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  /** The request fails before any answer. */
  network?: boolean;
}
interface Run {
  argv: string[];
  code: number;
  calls: Call[];
  out: string;
  err: string;
}

/** Runs the CLI end to end against a fake fetch that records every request. */
async function cli(
  argv: string[],
  opts: { files?: Record<string, string>; reply?: (call: Call) => Reply; io?: Partial<Io> } = {},
): Promise<Run> {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const call: Call = { method: init.method ?? "GET", url, body: init.body === undefined ? undefined : JSON.parse(init.body as string) };
    calls.push(call);
    const r = opts.reply?.(call) ?? { body: {} };
    if (r.network) throw new TypeError("fetch failed");
    const status = r.status ?? 200;
    return new Response(status === 204 || r.body === undefined ? null : JSON.stringify(r.body), { status, headers: r.headers });
  });
  const files = opts.files ?? {};
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await run(argv, ENV, {
    readFile: (p) => {
      if (!(p in files)) throw new Error("ENOENT");
      return files[p]!;
    },
    write: (stream, text) => (stream === "stdout" ? stdout : stderr).push(text),
    ...opts.io,
  });
  return { argv, code, calls, out: stdout.join(""), err: stderr.join("") };
}

/** A success: one line on stdout, the envelope keys in order, exit 0. Returns the result. */
function ok(r: Run, opts: { quiet?: boolean } = {}): any {
  const at = r.argv.join(" ");
  expect(r.code, `${at}: ${r.err}`).toBe(0);
  if (opts.quiet !== false) expect(r.err, at).toBe("");
  expect(r.out.endsWith("\n"), at).toBe(true);
  expect(r.out.trim().split("\n"), at).toHaveLength(1);
  const body = JSON.parse(r.out);
  expect(Object.keys(body), at).toEqual(["ok", "result"]);
  expect(body.ok, at).toBe(true);
  return body.result;
}

/** A failure: one line on stderr, nothing on stdout, the envelope keys in order, the exit code. */
function bad(r: Run, want: { exit: number; code: string; status: number | null; details: string }, label = ""): any {
  const at = `${label} ${r.argv.join(" ")}`.trim();
  expect(r.code, `${at}: ${r.err}`).toBe(want.exit);
  expect(r.out, at).toBe("");
  expect(r.err.endsWith("\n"), at).toBe(true);
  expect(r.err.trim().split("\n"), at).toHaveLength(1);
  const body = JSON.parse(r.err);
  expect(Object.keys(body), at).toEqual(["ok", "error"]);
  expect(body.ok, at).toBe(false);
  expect(Object.keys(body.error), at).toEqual(["code", "status", "message", "details"]);
  expect(body.error.code, at).toBe(want.code);
  expect(body.error.status, at).toBe(want.status);
  expect(ty(body.error.message), at).toBe("string");
  expect(ty(body.error.details), at).toBe(want.details);
  return body.error;
}

const BASE = "https://cms.test";
const DOC = { version: 1, contentTypes: { post: { fields: [{ name: "Title", type: "text" }] } } };
const INVOICES = {
  name: "invoices",
  list: { method: "GET", path: "/api/modules/invoices" },
  get: { method: "GET", path: "/api/modules/invoices/{id}" },
  create: { method: "POST", path: "/api/modules/invoices", dryRun: true },
  update: { method: "PUT", path: "/api/modules/invoices/{id}" },
  delete: { method: "DELETE", path: "/api/modules/invoices/{id}" },
};
const FILES = { "cms.json": JSON.stringify(DOC), "res.json": JSON.stringify({ resources: [INVOICES] }) };
const ENTRY = { id: "c1", contentType: "post", data: { Title: "x" }, status: "Draft", version: 3 };
const PAGE = { items: [{ id: "c1" }], page: 1, pageSize: 20, totalItems: 1, totalPages: 1, hasNextPage: false, hasPreviousPage: false };

/** Every command that calls the server, with a command line whose first request is the one that fails. */
const ONLINE: { command: string; argv: string[] }[] = [
  { command: "plan", argv: ["plan", "-f", "cms.json"] },
  { command: "apply", argv: ["apply", "-f", "cms.json"] },
  { command: "export", argv: ["export"] },
  { command: "types", argv: ["types"] },
  { command: "schema", argv: ["schema", "post"] },
  { command: "content list", argv: ["content", "list", "post"] },
  { command: "content get", argv: ["content", "get", "c1"] },
  { command: "content history", argv: ["content", "history", "c1"] },
  { command: "pages tree", argv: ["pages", "tree"] },
  { command: "content create", argv: ["content", "create", "post", "--set", "Title=x"] },
  { command: "content update", argv: ["content", "update", "c1", "--set", "Title=y"] },
  { command: "content publish", argv: ["content", "publish", "c1"] },
  { command: "content unpublish", argv: ["content", "unpublish", "c1"] },
  { command: "content archive", argv: ["content", "archive", "c1"] },
  { command: "content restore", argv: ["content", "restore", "c1"] },
  { command: "content transition", argv: ["content", "transition", "c1", "submit"] },
  { command: "content schedule", argv: ["content", "schedule", "c1", "--publish-at", "2026-12-20T09:00:00Z"] },
  { command: "content rollback", argv: ["content", "rollback", "c1", "v1", "--confirm", "c1"] },
  { command: "content erase", argv: ["content", "erase", "c1", "--confirm", "c1"] },
  { command: "get", argv: ["get", "contents", "c1"] },
  { command: "list", argv: ["list", "contents"] },
  { command: "create", argv: ["create", "contents", "--set", "a=b"] },
  { command: "update", argv: ["update", "contents", "c1", "--set", "a=b"] },
  { command: "delete", argv: ["delete", "invoices", "i1", "--confirm", "i1", "--resources", "res.json"] },
];

// ---------------------------------------------------------------------------------------------
// The envelope
// ---------------------------------------------------------------------------------------------

describe("the error envelope", () => {
  const CODES: ErrorCode[] = ["usage", "validation", "rule", "conflict", "version_required", "not_found", "unauthorized", "forbidden", "server", "network"];

  pin(P.codes, () => {
    for (const code of CODES) {
      const bare = render({ ok: false, error: new CliError(code, "m") }, []);
      expect(bare.stream, code).toBe("stderr");
      expect(bare.text.endsWith("\n"), code).toBe(true);
      const a = JSON.parse(bare.text);
      expect(Object.keys(a), code).toEqual(["ok", "error"]);
      expect(a.ok, code).toBe(false);
      expect(shape(a.error), code).toEqual([
        ["code", "string"],
        ["status", "null"],
        ["message", "string"],
        ["details", "null"],
      ]);
      expect(a.error.code, code).toBe(code);

      const full = render({ ok: false, error: new CliError(code, "m", { status: 400, details: { a: 1 } }) }, []);
      const b = JSON.parse(full.text);
      expect(shape(b.error), code).toEqual([
        ["code", "string"],
        ["status", "number"],
        ["message", "string"],
        ["details", "object"],
      ]);
    }
    // A command with nothing to return still prints the envelope, with a null result.
    const empty = render({ ok: true, result: undefined }, []);
    expect(empty.stream).toBe("stdout");
    expect(empty.text).toBe('{"ok":true,"result":null}\n');
  });

  // output.ts answers with a fixed line when the result held a form of the API key after the scrub. It has
  // the keys of every other error, `status` is null as for any error that is not an HTTP answer, and
  // `details` is null, so the withheld value is nowhere in it.
  pin(P.withheld, async () => {
    const secret = 'a b/"c';
    const forms = [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)];
    const direct = render({ ok: true, result: { toJSON: () => `leak ${forms.join(" ")}` } }, secret);
    expect(direct.stream).toBe("stderr");
    expect(direct.exit).toBe(6);
    expect(direct.text.trim().split("\n")).toHaveLength(1);
    const body = JSON.parse(direct.text);
    expect(Object.keys(body)).toEqual(["ok", "error"]);
    expect(shape(body.error)).toEqual([
      ["code", "string"],
      ["status", "null"],
      ["message", "string"],
      ["details", "null"],
    ]);
    expect(body.error.code).toBe("server");
    expect(body.error.message).toBe("output withheld: it contained the API key");
    for (const f of forms) expect(direct.text).not.toContain(f);
    expect(direct.text).not.toContain("leak");

    // Through the whole CLI, with a command whose result leaks the key after the scrub.
    const key = ENV.BARAKO_API_KEY;
    const leaky: Command = { name: "leaky", summary: "", args: [], run: async () => ({ toJSON: () => `leak ${key}` }) };
    commands.push(leaky);
    try {
      const r = await cli(["leaky"]);
      const e = bad(r, { exit: 6, code: "server", status: null, details: "null" });
      expect(e.message).toBe("output withheld: it contained the API key");
      expect(r.out).toBe("");
      expect(r.out + r.err).not.toContain(key);
      expect(r.out + r.err).not.toContain("leak");
    } finally {
      commands.splice(commands.indexOf(leaky), 1);
    }
  });

  pin(P.usage, async () => {
    const listed = ok(await cli(["commands"])).commands.map((c: { name: string }) => c.name) as string[];
    expect(listed.length).toBeGreaterThan(0);
    for (const name of listed) {
      const r = await cli([...name.split(" "), "--bogus-flag"]);
      bad(r, { exit: 1, code: "usage", status: null, details: "null" }, name);
      expect(r.calls, name).toHaveLength(0);
    }
  });

  const KINDS: { label: string; reply: Reply; exit: number; code: string; status: number | null; details: string }[] = [
    { label: "400", reply: { status: 400, body: { message: "refused" } }, exit: 2, code: "validation", status: 400, details: "object" },
    { label: "401", reply: { status: 401, body: { message: "refused" } }, exit: 5, code: "unauthorized", status: 401, details: "object" },
    { label: "403", reply: { status: 403, body: { message: "refused" } }, exit: 5, code: "forbidden", status: 403, details: "object" },
    { label: "404", reply: { status: 404, body: { message: "refused" } }, exit: 4, code: "not_found", status: 404, details: "object" },
    { label: "409", reply: { status: 409, body: { message: "refused" } }, exit: 3, code: "conflict", status: 409, details: "object" },
    { label: "422", reply: { status: 422, body: { message: "refused" } }, exit: 2, code: "rule", status: 422, details: "object" },
    { label: "428", reply: { status: 428, body: { message: "refused" } }, exit: 3, code: "version_required", status: 428, details: "object" },
    { label: "429", reply: { status: 429, body: { message: "refused" } }, exit: 6, code: "server", status: 429, details: "object" },
    { label: "500", reply: { status: 500, body: { message: "refused" } }, exit: 6, code: "server", status: 500, details: "object" },
    { label: "network failure", reply: { network: true }, exit: 6, code: "network", status: null, details: "null" },
  ];

  pin(P.http, async () => {
    for (const kind of KINDS) {
      for (const c of ONLINE) {
        const r = await cli(c.argv, { files: FILES, reply: () => kind.reply });
        bad(r, { exit: kind.exit, code: kind.code, status: kind.status, details: kind.details }, `${c.command} on ${kind.label}:`);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Commands that list themselves and the resources
// ---------------------------------------------------------------------------------------------

/** True when `keys` appear in `order`, each after the one before it. Pins order without needing every key. */
function inOrder(keys: string[], order: string[]): boolean {
  let at = 0;
  for (const k of keys) {
    at = order.indexOf(k, at);
    if (at === -1) return false;
    at++;
  }
  return true;
}

describe("the command list and the resources", () => {
  pin(P.commands, async () => {
    const res = ok(await cli(["commands"]));
    expect(Object.keys(res)).toEqual(["commands", "globals"]);
    const ARG_ORDER = ["name", "short", "kind", "type", "required", "description"];
    for (const c of res.commands) {
      expect(Object.keys(c), c.name).toEqual(["name", "summary", "args"]);
      expect(ty(c.name), c.name).toBe("string");
      expect(ty(c.summary), c.name).toBe("string");
      expect(Array.isArray(c.args), c.name).toBe(true);
      for (const a of c.args) {
        const keys = Object.keys(a);
        expect(inOrder(keys, ARG_ORDER), `${c.name} ${a.name}: ${keys.join(",")}`).toBe(true);
        for (const must of ["name", "kind", "type", "description"]) expect(keys, `${c.name} ${a.name}`).toContain(must);
        expect(["positional", "flag"], `${c.name} ${a.name}`).toContain(a.kind);
        expect(["string", "boolean", "number", "string[]"], `${c.name} ${a.name}`).toContain(a.type);
        expect(ty(a.name) + ty(a.description), `${c.name} ${a.name}`).toBe("stringstring");
        if ("required" in a) expect(a.required, `${c.name} ${a.name}`).toBe(true);
        if ("short" in a) expect(ty(a.short), `${c.name} ${a.name}`).toBe("string");
      }
    }
    expect(res.globals.map((g: { name: string }) => g.name)).toEqual(["url", "key-file", "allow-http", "output"]);
    const GLOBAL_ORDER = ["name", "short", "kind", "type", "description"];
    for (const g of res.globals) {
      expect(inOrder(Object.keys(g), GLOBAL_ORDER), g.name).toBe(true);
      expect(g.kind, g.name).toBe("flag");
    }
  });

  pin(P.resources, async () => {
    const res = ok(await cli(["resources", "--resources", "res.json"], { files: FILES }));
    expect(Array.isArray(res)).toBe(true);
    expect(res.map((x: { name: string }) => x.name)).toEqual(["contents", "content-types", "invoices"]);
    expect(res.map((x: { source: string }) => x.source)).toEqual(["built in", "built in", "file"]);
    for (const x of res) {
      expect(shape(x), x.name).toEqual([
        ["name", "string"],
        ["source", "string"],
        ["verbs", "array(string)"],
        ["routes", "object"],
        // dryRun is empty for a resource whose routes take none, such as content-types.
        ["dryRun", x.dryRun.length > 0 ? "array(string)" : "array(empty)"],
      ]);
      // routes holds one entry for each verb, in the order of verbs, each as the text METHOD path.
      expect(Object.keys(x.routes), x.name).toEqual(x.verbs);
      for (const label of Object.values(x.routes)) expect(ty(label), x.name).toBe("string");
    }
    // With no file, the same keys come back for the built in resources only.
    const builtin = ok(await cli(["resources"]));
    expect(builtin.map((x: { name: string }) => x.name)).toEqual(["contents", "content-types"]);
  });
});

// ---------------------------------------------------------------------------------------------
// Content commands
// ---------------------------------------------------------------------------------------------

describe("read commands", () => {
  pin(P.types, async () => {
    const r = await cli(["types"], { reply: () => ({ body: { items: [{ name: "post" }, { name: "page" }] } }) });
    const res = ok(r);
    expect(ty(res)).toBe("array(string)");
    expect(res).toEqual(["post", "page"]);
    expect(ty(ok(await cli(["types"], { reply: () => ({ body: { items: [] } }) })))).toBe("array(empty)");
  });

  pin(P.schema, async () => {
    // The fields of the type come from the server. The CLI adds dataSchema, last.
    const type = {
      name: "post",
      displayName: "Post",
      description: "A post",
      isSingleton: false,
      fields: [{ name: "Title", type: "text", isRequired: true }],
    };
    const res = ok(await cli(["schema", "post"], { reply: () => ({ body: type }) }));
    expect(shape(res)).toEqual([
      ["name", "string"],
      ["displayName", "string"],
      ["description", "string"],
      ["isSingleton", "boolean"],
      ["fields", "array(object)"],
      ["dataSchema", "object"],
    ]);
    expect(shape(res.dataSchema)).toEqual([
      ["$schema", "string"],
      ["type", "string"],
      ["description", "string"],
      ["properties", "object"],
      ["required", "array(string)"],
    ]);
    // required is left out, not empty, when no field is required.
    const none = ok(await cli(["schema", "post"], { reply: () => ({ body: { ...type, fields: [] } }) }));
    expect(shape(none.dataSchema)).toEqual([
      ["$schema", "string"],
      ["type", "string"],
      ["description", "string"],
      ["properties", "object"],
    ]);
  });

  pin(P.contentList, async () => {
    // The page is the server's. The CLI sends it on as it came, so its keys are the server's contract.
    const res = ok(await cli(["content", "list", "post"], { reply: () => ({ body: PAGE }) }));
    expect(res).toEqual(PAGE);
    expect(Object.keys(res)).toEqual(Object.keys(PAGE));
    // --all is the CLI's own shape.
    const all = await cli(["content", "list", "post", "--all"], { reply: () => ({ body: { items: [{ id: "c1" }], hasNextPage: false } }) });
    const out = ok(all);
    expect(shape(out)).toEqual([
      ["items", "array(object)"],
      ["truncated", "boolean"],
    ]);
    expect(out.truncated).toBe(false);
    const empty = ok(await cli(["content", "list", "post", "--all"], { reply: () => ({ body: { items: [], hasNextPage: false } }) }));
    expect(shape(empty)).toEqual([
      ["items", "array(empty)"],
      ["truncated", "boolean"],
    ]);
  });

  pin(P.contentGet, async () => {
    // The entry is the server's. The CLI drops the ETag, which is a transport detail, and adds nothing.
    const reply = (): Reply => ({ body: ENTRY, headers: { ETag: '"e1"' } });
    const byId = ok(await cli(["content", "get", "c1"], { reply }));
    expect(byId).toEqual(ENTRY);
    expect(Object.keys(byId)).toEqual(Object.keys(ENTRY));
    const bySlug = await cli(["content", "get", "--slug", "post/hello"], { reply });
    expect(bySlug.calls[0]!.url).toBe(`${BASE}/api/contents/by-slug/post/hello`);
    const slugged = ok(bySlug);
    expect(Object.keys(slugged)).toEqual(Object.keys(ENTRY));
  });

  pin(P.contentHistory, async () => {
    // The server pages the history. The CLI joins the pages, so the result is one array.
    const item = { versionId: "v1", version: 1 };
    const res = ok(await cli(["content", "history", "c1"], { reply: () => ({ body: { items: [item], hasNextPage: false } }) }));
    expect(ty(res)).toBe("array(object)");
    expect(res).toEqual([item]);
    expect(ty(ok(await cli(["content", "history", "c1"], { reply: () => ({ body: { items: [], hasNextPage: false } }) })))).toBe("array(empty)");
  });

  pin(P.pagesTree, async () => {
    // The tree is the server's and goes through whole.
    const tree = [{ id: "p1", title: "Home", children: [] }];
    expect(ok(await cli(["pages", "tree"], { reply: () => ({ body: tree }) }))).toEqual(tree);
  });
});

describe("write commands", () => {
  pin(P.contentCreate, async () => {
    // The answer is the server's, for a real create and for a dry run. The CLI adds nothing.
    const made = { id: "c1", version: 1 };
    const res = ok(await cli(["content", "create", "post", "--set", "Title=x"], { reply: () => ({ body: made }) }));
    expect(res).toEqual(made);
    expect(Object.keys(res)).toEqual(["id", "version"]);
    const dry = { dryRun: true, changes: [{ field: "Title" }] };
    const dryRes = ok(await cli(["content", "create", "post", "--set", "Title=x", "--dry-run"], { reply: () => ({ body: dry }) }));
    expect(dryRes).toEqual(dry);
    expect(Object.keys(dryRes)).toEqual(["dryRun", "changes"]);
  });

  pin(P.contentUpdate, async () => {
    // The answer is the server's. When the server sends an ETag header, the client adds it as the last
    // key, and the CLI does not remove it (content get does remove it).
    const written = { id: "c1", version: 4 };
    const plain = (c: Call): Reply => (c.method === "GET" ? { body: ENTRY } : { body: written });
    const a = ok(await cli(["content", "update", "c1", "--set", "Title=y"], { reply: plain }));
    expect(shape(a)).toEqual([
      ["id", "string"],
      ["version", "number"],
    ]);
    const tagged = (c: Call): Reply => (c.method === "GET" ? { body: ENTRY } : { body: written, headers: { ETag: '"e2"' } });
    const b = ok(await cli(["content", "update", "c1", "--set", "Title=y"], { reply: tagged }));
    expect(shape(b)).toEqual([
      ["id", "string"],
      ["version", "number"],
      ["etag", "string"],
    ]);
    const dry = { dryRun: true, changes: [] };
    const d = ok(await cli(["content", "update", "c1", "--set", "Title=y", "--dry-run"], { reply: (c) => (c.method === "GET" ? { body: ENTRY } : { body: dry }) }));
    expect(d).toEqual(dry);
  });

  pin(P.contentStatus, async () => {
    for (const [name, status] of [["publish", "published"], ["unpublish", "draft"], ["archive", "archived"]] as const) {
      const a = ok(await cli(["content", name, "c1"], { reply: () => ({ body: {} }) }));
      expect(shape(a), name).toEqual([
        ["id", "string"],
        ["status", "string"],
      ]);
      expect(a, name).toEqual({ id: "c1", status });
      const b = ok(await cli(["content", name, "c1"], { reply: () => ({ body: { message: "Done" } }) }));
      expect(shape(b), name).toEqual([
        ["id", "string"],
        ["status", "string"],
        ["message", "string"],
      ]);
      // A dry run reads the entry and writes nothing. `from` is null when the server's status is unknown.
      const dry = ok(await cli(["content", name, "c1", "--dry-run"], { reply: () => ({ body: { status: "Draft" } }) }));
      expect(shape(dry), name).toEqual([
        ["dryRun", "boolean"],
        ["checkedBy", "string"],
        ["from", "string"],
        ["to", "string"],
      ]);
      expect(dry, name).toEqual({ dryRun: true, checkedBy: "client", from: "draft", to: status });
      const unknown = ok(await cli(["content", name, "c1", "--dry-run"], { reply: () => ({ body: {} }) }));
      expect(shape(unknown), name).toEqual([
        ["dryRun", "boolean"],
        ["checkedBy", "string"],
        ["from", "null"],
        ["to", "string"],
      ]);
    }
  });

  pin(P.contentRestore, async () => {
    const reply = (c: Call): Reply => (c.method === "GET" ? { body: { status: "Archived" } } : { body: {} });
    const a = ok(await cli(["content", "restore", "c1"], { reply }));
    expect(shape(a)).toEqual([
      ["id", "string"],
      ["status", "string"],
    ]);
    expect(a).toEqual({ id: "c1", status: "draft" });
    const dry = ok(await cli(["content", "restore", "c1", "--dry-run"], { reply }));
    expect(shape(dry)).toEqual([
      ["dryRun", "boolean"],
      ["checkedBy", "string"],
      ["from", "string"],
      ["to", "string"],
    ]);
    expect(dry).toEqual({ dryRun: true, checkedBy: "client", from: "archived", to: "draft" });
  });

  pin(P.contentTransition, async () => {
    const a = ok(await cli(["content", "transition", "c1", "submit"], { reply: () => ({ body: {} }) }));
    expect(shape(a)).toEqual([
      ["id", "string"],
      ["transition", "string"],
    ]);
    expect(a).toEqual({ id: "c1", transition: "submit" });
    const b = ok(await cli(["content", "transition", "c1", "submit"], { reply: () => ({ body: { message: "Submitted" } }) }));
    expect(shape(b)).toEqual([
      ["id", "string"],
      ["transition", "string"],
      ["message", "string"],
    ]);
  });

  pin(P.contentSchedule, async () => {
    // The answer is the server's. With no body (a 204) the result is null.
    const argv = ["content", "schedule", "c1", "--publish-at", "2026-12-20T09:00:00Z"];
    const answer = { id: "c1", scheduledPublishAt: "2026-12-20T09:00:00Z", scheduledUnpublishAt: null };
    const res = ok(await cli(argv, { reply: (c) => (c.method === "GET" ? { body: { id: "c1", version: 3 } } : { body: answer }) }));
    expect(res).toEqual(answer);
    expect(Object.keys(res)).toEqual(Object.keys(answer));
    const none = ok(await cli(argv, { reply: (c) => (c.method === "GET" ? { body: { id: "c1", version: 3 } } : { status: 204 }) }));
    expect(none).toBeNull();
  });

  pin(P.contentRollback, async () => {
    // The entry as it stands after the restore is the server's, sent on whole.
    const entry = { id: "c1", contentType: "post", data: { Title: "x" }, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z", status: "Draft" };
    const res = ok(await cli(["content", "rollback", "c1", "v1", "--confirm", "c1"], { reply: () => ({ body: entry }) }));
    expect(res).toEqual(entry);
    expect(Object.keys(res)).toEqual(Object.keys(entry));
  });

  pin(P.contentErase, async () => {
    const res = ok(await cli(["content", "erase", "c1", "--confirm", "c1"], { reply: () => ({ status: 204 }) }));
    expect(shape(res)).toEqual([["erased", "string"]]);
    expect(res).toEqual({ erased: "c1" });
  });
});

// ---------------------------------------------------------------------------------------------
// The generic verbs
// ---------------------------------------------------------------------------------------------

describe("generic verbs", () => {
  pin(P.genericGet, async () => {
    // The row is the server's. The CLI drops the ETag and adds nothing.
    const row = { id: "i1", version: 3, total: 5 };
    const res = ok(await cli(["get", "invoices", "i1", "--resources", "res.json"], { files: FILES, reply: () => ({ body: row, headers: { ETag: '"e1"' } }) }));
    expect(res).toEqual(row);
    expect(Object.keys(res)).toEqual(["id", "version", "total"]);
  });

  pin(P.genericList, async () => {
    // Without --all the page is the server's. With --all the shape is the CLI's own.
    const res = ok(await cli(["list", "contents"], { reply: () => ({ body: PAGE }) }));
    expect(res).toEqual(PAGE);
    expect(Object.keys(res)).toEqual(Object.keys(PAGE));
    const all = ok(await cli(["list", "contents", "--all"], { reply: () => ({ body: { items: [{ id: "c1" }], hasNextPage: false } }) }));
    expect(shape(all)).toEqual([
      ["items", "array(object)"],
      ["truncated", "boolean"],
    ]);
    expect(all.truncated).toBe(false);
  });

  pin(P.genericCreate, async () => {
    const made = { id: "c2", version: 1 };
    const res = ok(await cli(["create", "contents", "--set", "a=b"], { reply: () => ({ body: made }) }));
    expect(res).toEqual(made);
    expect(Object.keys(res)).toEqual(["id", "version"]);
  });

  pin(P.genericUpdate, async () => {
    // The answer is the server's. An ETag header on the write comes back as the last key, etag.
    const row = { id: "c1", version: 3, data: { a: "x" } };
    const written = { id: "c1", version: 4 };
    const plain = (c: Call): Reply => (c.method === "GET" ? { body: row } : { body: written });
    const a = ok(await cli(["update", "contents", "c1", "--set", "a=b"], { reply: plain }));
    expect(shape(a)).toEqual([
      ["id", "string"],
      ["version", "number"],
    ]);
    const tagged = (c: Call): Reply => (c.method === "GET" ? { body: row } : { body: written, headers: { ETag: '"e2"' } });
    const b = ok(await cli(["update", "contents", "c1", "--set", "a=b"], { reply: tagged }));
    expect(shape(b)).toEqual([
      ["id", "string"],
      ["version", "number"],
      ["etag", "string"],
    ]);
  });

  pin(P.genericDelete, async () => {
    const res = ok(await cli(["delete", "invoices", "i1", "--confirm", "i1", "--resources", "res.json"], { files: FILES, reply: () => ({ status: 204 }) }));
    expect(shape(res)).toEqual([
      ["deleted", "string"],
      ["resource", "string"],
    ]);
    expect(res).toEqual({ deleted: "i1", resource: "invoices" });
  });
});

// ---------------------------------------------------------------------------------------------
// mcp
// ---------------------------------------------------------------------------------------------

describe("mcp", () => {
  pin(P.mcpFailure, async () => {
    // Both refusals come before the server starts, so stdout is still empty and stderr holds one line.
    const writes = await cli(["mcp", "--allow-destructive"]);
    expect(bad(writes, { exit: 1, code: "usage", status: null, details: "null" }).message).toContain("--allow-writes");
    const noInput = await cli(["mcp"]);
    expect(bad(noInput, { exit: 1, code: "usage", status: null, details: "null" }).message).toContain("standard input");
  });
});

// ---------------------------------------------------------------------------------------------
// The local stack commands, against a fake docker, a fake API and a temporary home
// ---------------------------------------------------------------------------------------------

describe("stack commands", () => {
  const SERVICES = ["postgres", "api", "site", "console", "caddy"];
  const STACK = ["up", "status", "down", "reset"];
  const FAKE_KEY = "fake-api-key-for-tests";
  let home: string;
  let homes: string[];
  let running: number;
  let afterUp: boolean;
  let upReply: Partial<DockerResult>;
  let busy: number[];
  let psAll: string;
  let counter: number;
  let clock: number;
  let apiOverride: ((req: { url: string; method: string }) => HttpReply) | undefined;
  let originals: Map<number, Command>;

  const api = (req: { url: string; method: string }): HttpReply => {
    const path = new URL(req.url).pathname;
    if (path === "/health/ready") return { status: 200, body: "Healthy" };
    if (path === "/api/auth/login") return { status: 200, body: JSON.stringify({ token: "fake-jwt", refreshToken: "fake-refresh" }) };
    if (path === "/api/content-types" && req.method === "GET") return { status: 200, body: "[]" };
    if (path === "/api/tenants") return { status: 200, body: "{}" };
    if (path.startsWith("/api/content-types/blueprints/")) return { status: 200, body: "{}" };
    if (path === "/api/api-keys") return { status: 200, body: JSON.stringify({ key: FAKE_KEY }) };
    return { status: 404, body: "" };
  };

  function fakeDeps(): StackDeps {
    return {
      async docker(args) {
        const done = (r: Partial<DockerResult> = {}): DockerResult => ({ code: 0, stdout: "", stderr: "", ...r });
        if (args[0] === "version") return done();
        if (args[0] === "volume" && args[1] === "inspect") return done({ code: 1 });
        if (args[0] === "ps") return done();
        if (args[0] === "compose" && args[1] === "version") return done({ stdout: "2.29.0\n" });
        if (args.includes("ps") && args.includes("--format")) return done({ stdout: psAll });
        if (args.includes("ps") && args.includes("--status")) return done({ stdout: SERVICES.slice(0, afterUp ? 5 : running).join("\n") });
        if (args.includes("ps") && args.includes("--quiet")) return done({ stdout: SERVICES.map((s) => `id-${s}`).join("\n") });
        if (args[0] === "inspect") {
          const rows = args.filter((a) => a.startsWith("id-")).map((id) => id.slice(3));
          return done({ stdout: rows.map((s) => `${s} running 0 ${new Date(-60_000).toISOString()} /barako-${s}-1`).join("\n") });
        }
        if (args.includes("up")) {
          const r = done(upReply);
          afterUp = r.code === 0;
          return r;
        }
        return done();
      },
      async portFree(port) {
        return !busy.includes(port);
      },
      token: (bytes) => {
        counter += 1;
        return `fake${counter}`.padEnd(Math.ceil((bytes * 4) / 3), "x");
      },
      home: () => home,
      async http(req) {
        return (apiOverride ?? api)(req);
      },
      async sleep(ms) {
        clock += ms;
      },
      now: () => clock,
    };
  }

  const dir = () => join(home, ".barako", "stack");
  const noInput = (): AsyncIterable<string> => (async function* () {})();
  const stack = (argv: string[], io: Partial<Io> = {}) => {
    afterUp = false;
    return cli(argv, { io });
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "barako-shapes-"));
    homes = [home];
    running = 0;
    afterUp = false;
    upReply = {};
    busy = [];
    psAll = "";
    counter = 0;
    clock = 0;
    apiOverride = undefined;
    // The registered commands use the real docker. Swap in the same commands on the fake, and put the
    // originals back after, so the registry the walking test reads is unchanged.
    originals = new Map();
    const fakes = makeStackCommands(fakeDeps());
    commands.forEach((c, i) => {
      if (STACK.includes(c.name)) {
        originals.set(i, c);
        commands[i] = fakes.find((f) => f.name === c.name)!;
      }
    });
  });

  afterEach(() => {
    for (const [i, c] of originals) commands[i] = c;
    for (const h of homes) rmSync(h, { recursive: true, force: true });
  });

  const URLS = [
    ["site", "string"],
    ["console", "string"],
    ["api", "string"],
    ["apiLocal", "string"],
  ];
  const UP_SHAPE = [
    ["alreadyRunning", "boolean"],
    ["bootstrapped", "boolean"],
    ["urls", "object"],
    ["adminUser", "string"],
    ["passwordFile", "string"],
    ["passwordKey", "string"],
    ["versions", "object"],
    ["apiKeyFile", "string"],
    ["mcp", "string"],
  ];

  pin(P.upSuccess, async () => {
    // With a standard input, as the real CLI has, stdout is one line and stderr holds nothing.
    const first = await stack(["up"], { stdin: noInput() });
    const res = ok(first);
    expect(shape(res)).toEqual(UP_SHAPE);
    expect(shape(res.urls)).toEqual(URLS);
    expect(Object.keys(res.versions)).toEqual(["core", "press", "brew", "postgres", "caddy"]);
    for (const v of Object.values(res.versions)) expect(ty(v)).toBe("string");
    expect(res.alreadyRunning).toBe(false);
    expect(res.bootstrapped).toBe(true);
    // The same keys when the stack is already running.
    running = 5;
    const again = ok(await stack(["up"]));
    expect(shape(again)).toEqual(UP_SHAPE);
    expect(again.alreadyRunning).toBe(true);
    expect(again.bootstrapped).toBe(false);
  });

  pin(P.upFailure, async () => {
    // A port in use is found before the first progress line, so stderr holds the error alone.
    busy = [8080];
    const r = await stack(["up"], { stdin: noInput() });
    const e = bad(r, { exit: 3, code: "conflict", status: null, details: "null" });
    expect(e.message).toContain("8080");
  });

  pin(P.upStatus, async () => {
    expect(ok(await stack(["status"]))).toEqual({ configured: false, running: false });
    expect(shape(ok(await stack(["status"])))).toEqual([
      ["configured", "boolean"],
      ["running", "boolean"],
    ]);
    ok(await stack(["up"]));
    psAll = '{"Service":"api","State":"running","Health":"healthy"}\n{"Service":"site","State":"exited"}\n';
    const res = ok(await stack(["status"]));
    expect(shape(res)).toEqual([
      ["configured", "boolean"],
      ["running", "boolean"],
      ["port", "number"],
      ["services", "array(object)"],
      ["site", "string"],
      ["console", "string"],
      ["api", "string"],
      ["apiLocal", "string"],
    ]);
    // health is left out, not null, when compose gives none.
    expect(res.services.map((s: object) => shape(s))).toEqual([
      [["service", "string"], ["state", "string"], ["health", "string"]],
      [["service", "string"], ["state", "string"]],
    ]);
  });

  pin(P.down, async () => {
    const none = ok(await stack(["down"]));
    expect(shape(none)).toEqual([
      ["stopped", "boolean"],
      ["reason", "string"],
    ]);
    expect(none.stopped).toBe(false);
    ok(await stack(["up"]));
    const res = ok(await stack(["down"]));
    expect(shape(res)).toEqual([
      ["stopped", "boolean"],
      ["dataKept", "boolean"],
    ]);
    expect(res).toEqual({ stopped: true, dataKept: true });
  });

  pin(P.reset, async () => {
    // Nothing to reset. --yes means it never asks.
    const none = ok(await stack(["reset", "--yes"]));
    expect(shape(none)).toEqual([
      ["reset", "boolean"],
      ["reason", "string"],
    ]);
    expect(none.reset).toBe(false);
    ok(await stack(["up"]));
    // On a terminal that answers no, it stops with a reason. The question itself is not JSON, and it goes
    // to the terminal, not to stdout.
    const declined = ok(await stack(["reset"], { isTTY: true, ask: async () => "no" }));
    expect(shape(declined)).toEqual([
      ["reset", "boolean"],
      ["reason", "string"],
    ]);
    expect(declined.reason).toBe("not confirmed");
    const res = ok(await stack(["reset", "--yes"]));
    expect(shape(res)).toEqual([
      ["reset", "boolean"],
      ["dataDeleted", "boolean"],
    ]);
    expect(res.reset).toBe(true);
    // A state file that cannot be read is cleaned up by hand, and the result says so, last.
    ok(await stack(["up"]));
    writeFileSync(join(dir(), "state.json"), "{}");
    const repaired = ok(await stack(["reset", "--yes"]));
    expect(shape(repaired)).toEqual([
      ["reset", "boolean"],
      ["dataDeleted", "boolean"],
      ["repaired", "boolean"],
    ]);
  });

  pin(P.stackFailures, async () => {
    ok(await stack(["up"]));
    writeFileSync(join(dir(), "state.json"), "{not json");
    for (const name of ["status", "down"]) {
      const e = bad(await stack([name]), { exit: 3, code: "conflict", status: null, details: "null" }, name);
      expect(e.message, name).toContain("state.json is unreadable");
    }
    const e = bad(await stack(["reset"], { isTTY: false }), { exit: 1, code: "usage", status: null, details: "null" }, "reset");
    expect(e.message).toContain("--yes");
  });

  // Progress lines go to stderr when it is a terminal, whatever the format, and otherwise only with -o text.
  // With stderr captured and JSON, stderr holds nothing on success and exactly the one error line on
  // failure. On a terminal the progress comes first and the error line is the last line.
  pin(P.upQuiet, async () => {
    const cases = [
      { name: "terminal, json", argv: ["up"], tty: true, progress: true },
      { name: "terminal, text", argv: ["up", "-o", "text"], tty: true, progress: true },
      { name: "pipe, json", argv: ["up"], tty: false, progress: false },
      { name: "pipe, text", argv: ["up", "-o", "text"], tty: false, progress: true },
    ];
    for (const c of cases) {
      const lines = (r: Run) => r.err.trim().split("\n").filter(Boolean);

      upReply = { code: 1, stderr: "boom" };
      const failed = await stack(c.argv, { stdin: noInput(), stderrIsTTY: c.tty });
      expect(failed.code, c.name).toBe(6);
      expect(failed.out, c.name).toBe("");
      expect(failed.err.includes("Starting the stack"), c.name).toBe(c.progress);
      if (c.argv.includes("text")) {
        expect(lines(failed).at(-1), c.name).toContain("error (server)");
      } else if (c.progress) {
        const last = JSON.parse(lines(failed).at(-1)!);
        expect(Object.keys(last), c.name).toEqual(["ok", "error"]);
        expect(last.error.code, c.name).toBe("server");
        expect(lines(failed).length, c.name).toBeGreaterThan(1);
      } else {
        bad(failed, { exit: 6, code: "server", status: null, details: "null" }, c.name);
      }

      upReply = {};
      const done = await stack(c.argv, { stdin: noInput(), stderrIsTTY: c.tty });
      expect(done.code, c.name).toBe(0);
      expect(done.err.includes("Starting the stack"), c.name).toBe(c.progress);
      if (!c.argv.includes("text")) {
        ok(done, { quiet: c.progress ? false : true });
        if (!c.progress) expect(done.err, c.name).toBe("");
      }
    }
  });

  // The progress calls inside the bootstrap ("Waiting for the API.", "Signing in.") follow the same rule.
  pin(P.upBootstrapFailure, async () => {
    apiOverride = () => ({ status: 503, body: "" });
    const piped = await stack(["up"], { stdin: noInput(), stderrIsTTY: false });
    const e = bad(piped, { exit: 6, code: "network", status: null, details: "null" });
    expect(e.message).toContain("90 seconds");

    const terminal = await stack(["up"], { stdin: noInput(), stderrIsTTY: true });
    expect(terminal.code).toBe(6);
    const lines = terminal.err.trim().split("\n");
    expect(lines).toContain("Waiting for the API.");
    const last = JSON.parse(lines.at(-1)!);
    expect(Object.keys(last)).toEqual(["ok", "error"]);
    expect(last.error.code).toBe("network");
  });

  // A run with no format set is JSON, as in main.ts, so a pipe gets nothing and a terminal gets the lines.
  pin(P.upFormat, async () => {
    const up = makeStackCommands(fakeDeps()).find((c) => c.name === "up")!;
    const log = vi.fn();
    const call = async (extra: object, tty?: boolean) => {
      afterUp = false;
      await up.run({ client: {} as never, readFile: () => "", stdio: { input: noInput(), write: () => {}, log, stderrIsTTY: tty }, ...extra }, {});
    };
    await call({});
    await call({ format: "json" }, false);
    expect(log).not.toHaveBeenCalled();
    await call({}, true);
    expect(log).toHaveBeenCalled();
    log.mockClear();
    await call({ format: "text" });
    expect(log).toHaveBeenCalled();
  });

  // `notice` is optional. When it is there it is third, right after `bootstrapped` and before `urls`, whatever
  // made it: the start of up (--latest), a running stack whose files are older than this release, or the
  // bootstrap (a key file left by an earlier up). Without a notice the shape is the one pinned above.
  pin(P.upNotice, async () => {
    const withNotice = UP_SHAPE.flatMap((pair) => (pair[0] === "bootstrapped" ? [pair, ["notice", "string"]] : [pair]));
    const noticeAt = (x: object) => Object.keys(x).indexOf("notice");

    const fromStart = ok(await stack(["up", "--latest"]));
    expect(shape(fromStart)).toEqual(withNotice);
    expect(noticeAt(fromStart)).toBe(2);

    // A running stack whose Caddyfile differs from this release's.
    writeFileSync(join(dir(), "Caddyfile"), "old\n");
    running = 5;
    const stale = ok(await stack(["up", "--latest"]));
    expect(stale.alreadyRunning).toBe(true);
    expect(shape(stale)).toEqual(withNotice);

    // A key file from an earlier up, with no state: the notice comes from the bootstrap.
    home = mkdtempSync(join(tmpdir(), "barako-shapes-"));
    homes.push(home);
    running = 0;
    mkdirSync(dir(), { recursive: true });
    writeFileSync(join(dir(), "api-key"), "old-key");
    const fromBootstrap = ok(await stack(["up"]));
    expect(shape(fromBootstrap)).toEqual(withNotice);
    expect(fromBootstrap.alreadyRunning).toBe(false);
    expect(fromBootstrap.notice).toContain("earlier barako up");

    // Both at once: the notice from the start comes first, then the one from the bootstrap, joined with one
    // space. Neither is dropped, and the key is still in the one place.
    home = mkdtempSync(join(tmpdir(), "barako-shapes-"));
    homes.push(home);
    mkdirSync(dir(), { recursive: true });
    writeFileSync(join(dir(), "api-key"), "old-key");
    const both = ok(await stack(["up", "--latest"]));
    expect(shape(both)).toEqual(withNotice);
    const first = both.notice.indexOf("Using the newest published images");
    const second = both.notice.indexOf("An API key from an earlier barako up");
    expect(first).toBe(0);
    expect(second).toBeGreaterThan(first);
    expect(both.notice.slice(first, second).endsWith(". ")).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// The walk
// ---------------------------------------------------------------------------------------------

describe("the shape table", () => {
  const refsOf = (p: Pins): Ref[] => (Array.isArray(p) ? p : []);

  function exists(ref: Ref): boolean {
    if (ref.file === THIS) return titles.has(ref.test);
    const text = readFileSync(new URL(`../${ref.file}`, import.meta.url), "utf8");
    return text.includes(JSON.stringify(ref.test)) && (ref.suite === undefined || text.includes(JSON.stringify(ref.suite)));
  }

  pin(P.walk, async () => {
    const listed = ok(await cli(["commands"])).commands.map((c: { name: string }) => c.name) as string[];
    // `commands` lists itself, then the registry. Check it against the registry, so a command left out of
    // the listing cannot hide from the table.
    expect([...listed].sort()).toEqual(["commands", ...commands.map((c) => c.name)].sort());

    const has = (name: string) => Object.prototype.hasOwnProperty.call(SHAPES, name);
    const missing = listed.filter((n) => !has(n));
    expect(missing, `commands with no entry in the shape table: ${missing.join(", ")}`).toEqual([]);
    const stale = Object.keys(SHAPES).filter((n) => !listed.includes(n));
    expect(stale, `shape table entries for commands that no longer exist: ${stale.join(", ")}`).toEqual([]);

    // Every named test must exist.
    const lost: string[] = [];
    for (const [name, entry] of Object.entries(SHAPES)) {
      for (const ref of [...refsOf(entry.success), ...refsOf(entry.failure)]) {
        if (!exists(ref)) lost.push(`${name}: ${ref.file} has no test named "${ref.test}"`);
      }
      for (const pins of [entry.success, entry.failure]) {
        if (!Array.isArray(pins)) expect(pins.reason, `${name}: a reason must say why`).not.toBe("");
      }
    }
    expect(lost, `table entries that name a test that does not exist:\n${lost.join("\n")}`).toEqual([]);

    // The shared failure pins must cover the commands the table says they cover.
    const named = [...ONLINE_COMMANDS].sort();
    expect(ONLINE.map((c) => c.command).sort(), "the commands the table sends to the refusal test").toEqual(named);
    const noUsage = Object.entries(SHAPES)
      .filter(([, e]) => Array.isArray(e.failure) && !e.failure.some((r) => r.test === P.usage))
      .map(([n]) => n);
    expect(noUsage, `commands whose failure pins skip the bad flag test: ${noUsage.join(", ")}`).toEqual([]);
  });
});
