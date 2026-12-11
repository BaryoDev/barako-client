import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { attendanceProbe, clientVersionLoadedBy, configProbe } from "./config-support";

// Exports the configuration of one instance, applies it to a fresh one, and asserts that a second
// plan against the fresh one is empty. Skipped unless BARAKO_URL (the instance to export from) and
// BARAKO_FRESH_URL (an instance with a database of its own that nothing has been applied to) are both
// set. It also skips, with the reason, when the built CLI loads a client older than 0.8.0 (see
// config-support.ts). On any core, a 404 from the export route fails the suite.
// The attendance kit case also needs core's built-in attendance kit, which is on master and in no release
// yet, so it skips on 5.9.0 and runs on master. On any other core a 404 for the kit fails it.
// Start both with cli/test/compose.yml. See cli/README.md.
//
// Core does not let an API key hold manage_config, so the CLI is given the token of the admin who
// signs in. It sends whatever it is given as a bearer token.

const SOURCE = (process.env.BARAKO_URL ?? "").replace(/\/+$/, "");
const FRESH = (process.env.BARAKO_FRESH_URL ?? "").replace(/\/+$/, "");
const ADMIN_USER = process.env.BARAKO_ADMIN_USER ?? "cliadmin";
const ADMIN_PASSWORD = process.env.BARAKO_ADMIN_PASSWORD ?? "Cli-Test-Admin-1234!";
const MAIN = fileURLToPath(new URL("../dist/main.js", import.meta.url));

interface Run {
  code: number;
  stdout: string;
  stderr: string;
  json: any;
}

async function call(base: string, method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

/** Sign-in answers 401 until the first-run seeder is done, so wait on the readiness probe. */
async function waitReady(base: string): Promise<void> {
  const deadline = Date.now() + 150_000;
  for (;;) {
    try {
      if ((await fetch(`${base}/health/ready`)).ok) return;
    } catch {
      // The server is not listening yet.
    }
    if (Date.now() >= deadline) throw new Error(`${base} did not become ready in 150s.`);
    await new Promise((r) => setTimeout(r, 3000));
  }
}

async function signIn(base: string): Promise<string> {
  const res = await call(base, "POST", "/api/auth/login", { username: ADMIN_USER, password: ADMIN_PASSWORD });
  if (res.status !== 200 || !res.body?.token) throw new Error(`Sign-in to ${base} answered ${res.status}.`);
  return res.body.token as string;
}

function barako(base: string, token: string, args: string[]): Promise<Run> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [MAIN, ...args],
      { env: { PATH: process.env.PATH, BARAKO_URL: base, BARAKO_API_KEY: token }, encoding: "utf8" },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 99) : 0;
        let json: unknown;
        try {
          json = JSON.parse((code === 0 ? stdout : stderr).trim());
        } catch {
          json = undefined;
        }
        resolve({ code, stdout, stderr, json });
      },
    );
  });
}

describe.skipIf(!SOURCE || !FRESH)("barako config: export, apply to a fresh instance, plan again", () => {
  let tmp = "";
  let sourceToken = "";
  let freshToken = "";
  let skipReason = "";
  const file = () => join(tmp, "config.yaml");

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "barako-config-int-"));
    await Promise.all([waitReady(SOURCE), waitReady(FRESH)]);
    sourceToken = await signIn(SOURCE);
    freshToken = await signIn(FRESH);
    const probe = await call(SOURCE, "GET", "/api/config/export", undefined, sourceToken);
    // Throws unless core answered 200, or 404 on a release that predates the routes. Skips, with the
    // reason, when the client the built CLI loads is older than the config calls.
    const outcome = configProbe(probe.status, process.env.BARAKO_CMS_TAG, clientVersionLoadedBy(MAIN));
    if (outcome.action === "skip") {
      skipReason = outcome.reason ?? "skipped";
      console.warn(`barako config round trip skipped: ${skipReason}`);
      return;
    }

    // Give the source something to export besides what core seeds. A second run on the same stack
    // finds the blueprint already there.
    const blog = await call(SOURCE, "POST", "/api/content-types/blueprints/blog", {}, sourceToken);
    if (blog.status !== 200 && blog.status !== 201 && blog.status !== 409) throw new Error(`The blog blueprint answered ${blog.status}.`);
  }, 240_000);

  afterAll(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  it("exports to a YAML file, applies it to the fresh instance, and a second plan is empty", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);

    const exported = await barako(SOURCE, sourceToken, ["export", "-f", file()]);
    expect(exported.code, exported.stderr).toBe(0);
    expect(Object.keys(exported.json.result)).toEqual(["written", "sections", "withheld", "gaps"]);
    expect(exported.json.result.sections).toContain("contentTypes");
    expect(statSync(file()).size).toBeGreaterThan(0);
    expect(readFileSync(file(), "utf8")).toMatch(/^version: 1$/m);

    // The fresh instance lacks the blog types, so the first plan holds changes and changes nothing.
    const before = await barako(FRESH, freshToken, ["plan", "-f", file()]);
    expect(before.code, before.stderr).toBe(0);
    expect(before.json.result.applied).toBe(false);
    expect(before.json.result.isEmpty).toBe(false);
    expect(before.json.result.hasDestructiveChanges).toBe(false);

    const applied = await barako(FRESH, freshToken, ["apply", "-f", file()]);
    expect(applied.code, applied.stderr).toBe(0);
    expect(applied.json.result.applied).toBe(true);

    const after = await barako(FRESH, freshToken, ["plan", "-f", file()]);
    expect(after.code, after.stderr).toBe(0);
    expect(after.json.result.isEmpty).toBe(true);
    expect(after.json.result.errors).toEqual([]);
    for (const section of after.json.result.sections) expect(section.changes, section.section).toEqual([]);

    // The text form says the same.
    const text = await barako(FRESH, freshToken, ["plan", "-f", file(), "-o", "text"]);
    expect(text.code).toBe(0);
    // Core may add notes (a platform role this instance lacks is skipped) and the CLI prints the hash.
    expect(text.stdout.split("\n")[0]).toBe("Nothing to change.");
    expect(text.stdout).toContain("Document hash: ");
  }, 120_000);

  it("the fresh instance now exports the same content types as the source", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);

    const a = await barako(SOURCE, sourceToken, ["export", "--sections", "contentTypes"]);
    const b = await barako(FRESH, freshToken, ["export", "--sections", "contentTypes"]);
    expect(a.code, a.stderr).toBe(0);
    expect(b.code, b.stderr).toBe(0);
    const [source, fresh] = [JSON.parse(a.stdout).result, JSON.parse(b.stdout).result];
    expect(Object.keys(source.contentTypes ?? {}).length).toBeGreaterThan(0);
    expect(fresh.contentTypes).toEqual(source.contentTypes);
  }, 60_000);

  it("a document from a JSON file applies too, and a bad version is refused with exit 2", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);

    const name = join(tmp, `config-${randomBytes(3).toString("hex")}.json`);
    const exported = await barako(SOURCE, sourceToken, ["export", "-f", name, "--sections", "contentTypes"]);
    expect(exported.code, exported.stderr).toBe(0);
    const again = await barako(FRESH, freshToken, ["plan", "-f", name]);
    expect(again.code, again.stderr).toBe(0);
    expect(again.json.result.isEmpty).toBe(true);

    const future = JSON.parse(readFileSync(name, "utf8"));
    future.version = 999;
    const futureFile = join(tmp, "future.json");
    writeFileSync(futureFile, JSON.stringify(future));
    const refused = await barako(FRESH, freshToken, ["plan", "-f", futureFile]);
    expect(refused.code).toBe(2);
    expect(refused.json.error.code).toBe("validation");
    expect(refused.json.error.message).toContain("version");
  }, 60_000);

  it("the attendance kit exports to YAML, applies to the fresh instance, and a second apply changes nothing", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);

    // Needs core's built-in kit. A rerun on the same stack finds it there (409), which is fine.
    const kit = await call(SOURCE, "POST", "/api/content-types/blueprints/attendance", {}, sourceToken);
    const outcome = attendanceProbe(kit.status, process.env.BARAKO_CMS_TAG);
    if (outcome.action === "skip") {
      console.warn(`barako attendance round trip skipped: ${outcome.reason}`);
      ctx.skip(outcome.reason);
    }

    // The kit holds two content types and nothing else: no workflow, no role.
    const attendance = ["--sections", "contentTypes", "--types", "employee,time-entry"];
    const doc = join(tmp, "attendance.yaml");
    const exported = await barako(SOURCE, sourceToken, ["export", "-f", doc, ...attendance]);
    expect(exported.code, exported.stderr).toBe(0);
    expect(exported.json.result.sections).toEqual(["contentTypes"]);
    const yaml = readFileSync(doc, "utf8");
    expect(yaml).toMatch(/^version: 1$/m);
    expect(yaml).toContain("employee");
    expect(yaml).toContain("time-entry");

    // The fresh instance has neither type, so the first plan creates both and changes nothing.
    const before = await barako(FRESH, freshToken, ["plan", "-f", doc]);
    expect(before.code, before.stderr).toBe(0);
    expect(before.json.result.applied).toBe(false);
    expect(before.json.result.isEmpty).toBe(false);
    expect(before.json.result.hasDestructiveChanges).toBe(false);
    const planned = before.json.result.sections.flatMap((s: any) => s.changes.map((c: any) => `${s.section} ${c.kind} ${c.key}`)).join("\n");
    expect(planned).toMatch(/contentTypes create .*employee/);
    expect(planned).toMatch(/contentTypes create .*time-entry/);

    const first = await barako(FRESH, freshToken, ["apply", "-f", doc]);
    expect(first.code, first.stderr).toBe(0);
    expect(first.json.result.applied).toBe(true);
    expect(first.json.result.errors).toEqual([]);

    // The fresh instance now has the kit's types with their fields, as the source has them.
    const read = async (base: string, token: string) => {
      const r = await barako(base, token, ["export", ...attendance]);
      expect(r.code, r.stderr).toBe(0);
      return JSON.parse(r.stdout).result.contentTypes as Record<string, any>;
    };
    const fieldsOf = (type: any): Record<string, any> => Object.fromEntries(((type?.fields ?? []) as any[]).map((f) => [f.name, f]));
    const fresh = await read(FRESH, freshToken);
    expect(Object.keys(fresh).sort()).toEqual(["employee", "time-entry"]);
    expect(fresh).toEqual(await read(SOURCE, sourceToken));
    const employee = fieldsOf(fresh.employee);
    expect(Object.keys(employee)).toEqual(["Name", "Email", "HoursLast7Days", "EntriesThisMonth"]);
    expect(employee.Name).toMatchObject({ type: "string", isRequired: true });
    expect(employee.Email.type).toBe("email");
    expect(employee.HoursLast7Days).toMatchObject({ type: "decimal", rollup: { from: "time-entry", via: "Employee", fn: "sum", field: "Hours" } });
    expect(employee.EntriesThisMonth).toMatchObject({ type: "int", rollup: { from: "time-entry", via: "Employee", fn: "count" } });
    const entry = fieldsOf(fresh["time-entry"]);
    expect(Object.keys(entry)).toEqual(["Employee", "TimeIn", "TimeOut", "Hours", "Note"]);
    expect(entry.Employee).toMatchObject({ type: "reference", referenceType: "employee", isRequired: true });
    expect(entry.TimeIn.type).toBe("datetime");
    expect(entry.TimeOut.type).toBe("datetime");
    expect(entry.Hours).toMatchObject({ type: "decimal", computed: { fn: "hours" } });

    // The second apply changes nothing: exit 0, no change in any section, and the types are as they were.
    const second = await barako(FRESH, freshToken, ["apply", "-f", doc]);
    expect(second.code, second.stderr).toBe(0);
    expect(second.json.result.isEmpty).toBe(true);
    expect(second.json.result.errors).toEqual([]);
    expect(second.json.result.refusals).toEqual([]);
    for (const section of second.json.result.sections) expect(section.changes, section.section).toEqual([]);
    expect(await read(FRESH, freshToken)).toEqual(fresh);

    // A plan after it is empty too, in JSON and in text.
    const plan = await barako(FRESH, freshToken, ["plan", "-f", doc]);
    expect(plan.code, plan.stderr).toBe(0);
    expect(plan.json.result.applied).toBe(false);
    expect(plan.json.result.isEmpty).toBe(true);
    for (const section of plan.json.result.sections) expect(section.changes, section.section).toEqual([]);
    const text = await barako(FRESH, freshToken, ["plan", "-f", doc, "-o", "text"]);
    expect(text.code).toBe(0);
    expect(text.stdout.split("\n")[0]).toBe("Nothing to change.");
  }, 180_000);
});
