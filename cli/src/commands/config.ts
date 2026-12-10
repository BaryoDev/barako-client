import { BarakoError, type ConfigDocument } from "@baryodev/barako-client";
import { configCalls } from "../client-api";
import { createHash } from "node:crypto";
import { canonicalJson, checkConfigSize, formatConfig, parseConfigText } from "../config-file";
import { CliError, escapeControls as esc, scrubValue, toCliError } from "../output";
import { commands, type ArgSpec, type Command, type RunContext } from "../registry";

const FILE: ArgSpec = {
  name: "file",
  short: "f",
  kind: "flag",
  type: "string",
  required: true,
  description: "The configuration document. A .yaml or .yml file is read as YAML, a .json file as JSON, any other name as JSON, then YAML.",
};

/** Keys an export writes about itself. They are not sections. */
const METADATA = new Set(["version", "exportedAt", "gaps", "withheld", "contentsWithheld"]);

export interface PlanChange {
  key: string;
  kind: string;
  summary: string;
  details: string[];
}

export interface PlanSection {
  section: string;
  changes: PlanChange[];
  errors: string[];
  refusals: string[];
  conflicts: string[];
  notes: string[];
}

/** What plan and apply print with `--json`: core's own names, in a fixed order. */
export interface PlanResult {
  applied: boolean;
  hasDestructiveChanges: boolean;
  isEmpty: boolean;
  errors: string[];
  refusals: string[];
  sections: PlanSection[];
  /** SHA-256 of the document that was sent, as canonical JSON (keys in order, no spaces). Give it to
   *  `apply --expect` to apply only that document. */
  hash: string;
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function text(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Core's plan with every key present and in the same order, whatever the server left out. The two
 *  flags are worked out from the changes, so they hold on a server that does not send them. */
export function toPlanResult(raw: unknown, hash: string): PlanResult {
  const r = isObject(raw) ? raw : {};
  const sections: PlanSection[] = (Array.isArray(r.sections) ? r.sections : []).filter(isObject).map((s) => ({
    section: text(s.section),
    changes: (Array.isArray(s.changes) ? s.changes : []).filter(isObject).map((c) => ({
      key: text(c.key),
      kind: text(c.kind),
      summary: text(c.summary),
      details: strings(c.details),
    })),
    errors: strings(s.errors),
    refusals: strings(s.refusals),
    conflicts: strings(s.conflicts),
    notes: strings(s.notes),
  }));
  const changes = sections.flatMap((s) => s.changes);
  return {
    applied: r.applied === true,
    hasDestructiveChanges: changes.some((c) => c.kind === "destructive"),
    isEmpty: changes.length === 0,
    errors: strings(r.errors),
    refusals: strings(r.refusals),
    sections,
    hash,
  };
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The plan as lines a person reads. */
export function planText(plan: PlanResult, hint = true): string {
  const changes = plan.sections.flatMap((s) => s.changes);
  const count = (kind: string) => changes.filter((c) => c.kind === kind).length;
  const out: string[] = [];
  if (plan.applied) {
    out.push(plan.isEmpty ? "Nothing to apply. The instance already matches the document." : `Applied ${plural(changes.length, "change", "changes")}.`);
  } else if (plan.isEmpty) {
    out.push("Nothing to change.");
  } else {
    out.push(`${plural(changes.length, "change", "changes")} planned: ${count("create")} create, ${count("change")} change, ${count("destructive")} destructive.`);
  }
  for (const e of plan.errors) out.push(`Error: ${esc(e)}`);
  for (const r of plan.refusals) out.push(`Refused: ${esc(r)}`);
  for (const s of plan.sections) {
    if (!s.changes.length && !s.errors.length && !s.refusals.length && !s.conflicts.length && !s.notes.length) continue;
    out.push("", esc(s.section));
    for (const c of s.changes) {
      out.push(`  ${esc(c.kind).padEnd(11)} ${esc(c.key)}  ${esc(c.summary)}`.trimEnd());
      for (const d of c.details) out.push(`      ${esc(d)}`);
    }
    for (const e of s.errors) out.push(`  error: ${esc(e)}`);
    for (const r of s.refusals) out.push(`  refused: ${esc(r)}`);
    for (const c of s.conflicts) out.push(`  conflict: ${esc(c)}`);
    for (const n of s.notes) out.push(`  note: ${esc(n)}`);
  }
  if (hint && plan.hasDestructiveChanges && !plan.applied) {
    out.push("", "This plan holds destructive changes. Apply needs --allow-destructive.");
  }
  if (plan.hash) out.push("", `Document hash: ${plan.hash}${plan.applied ? "" : " (apply --expect <hash> applies only this document)"}`);
  return out.join("\n");
}

/** The document from the file named by -f, and its hash. */
function readDocument(ctx: RunContext, args: Record<string, unknown>): { document: ConfigDocument; hash: string } {
  const path = args.file as string;
  let raw: string;
  try {
    // The size is checked from a stat first, so a huge file is never read.
    if (ctx.fileSize) checkConfigSize(path, ctx.fileSize(path));
    raw = ctx.readFile(path);
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError("usage", `Cannot read the file ${path}.`);
  }
  checkConfigSize(path, Buffer.byteLength(raw));
  const document = parseConfigText(path, raw);
  // Serialized once: the size of what will be sent, aliases expanded, and the hash of it.
  const canonical = canonicalJson(document);
  checkConfigSize(path, Buffer.byteLength(canonical), " once its aliases are expanded");
  return { document, hash: createHash("sha256").update(canonical).digest("hex") };
}

const USER_TOKEN_HINT = " These routes need a user token with manage_config, not an API key. Set BARAKO_API_KEY to that token.";

const DEFAULT_TITLES: Record<number, string> = {
  400: "The document cannot be applied.",
  403: "The key may not make a change the document asks for.",
  409: "The server refused the change.",
  422: "The server refused the change.",
};

/** The messages of a problem detail `errors` member, which is a list or a map from a field to a list. */
function problemErrors(errors: unknown): string[] {
  if (Array.isArray(errors)) {
    return errors.flatMap((e) => (typeof e === "string" ? [e] : isObject(e) && typeof e.message === "string" ? [e.message] : []));
  }
  if (!isObject(errors)) return [];
  return Object.entries(errors).flatMap(([field, v]) => {
    const list = typeof v === "string" ? [v] : strings(v);
    return list.map((m) => `${field}: ${m}`);
  });
}

/** Everything a refusal body says: a problem detail's detail and errors, and a plan's errors,
 *  refusals and conflicts. */
function refusalLines(body: Record<string, unknown>): string[] {
  const lines: string[] = [];
  if (typeof body.detail === "string" && body.detail) lines.push(body.detail);
  lines.push(...problemErrors(body.errors), ...strings(body.refusals));
  if (Array.isArray(body.sections)) {
    for (const s of body.sections.filter(isObject)) {
      const name = text(s.section);
      for (const m of [...strings(s.errors), ...strings(s.refusals), ...strings(s.conflicts)]) lines.push(name ? `${name}: ${m}` : m);
    }
  }
  return lines;
}

/** A refusal from core as a CliError. The exit code follows the status. The message holds the problem
 *  title and every error. Core answers a refused plan or apply with the plan itself, so text mode adds it. */
export function configFailure(err: unknown, _ctx: RunContext, allowDestructive: boolean): CliError {
  const base = toCliError(err);
  if (!(err instanceof BarakoError) || err.status === 0) return base;
  if (!isObject(err.body)) {
    // A body that is not an object has nothing to read, but a 403 still means the same thing.
    return err.status === 403
      ? new CliError(base.code, base.message + USER_TOKEN_HINT, { status: 403, details: base.details })
      : base;
  }
  const body = err.body;
  const isPlan = Array.isArray(body.sections);
  const plan = isPlan ? toPlanResult(body, text(body.hash)) : undefined;
  const lines = refusalLines(body);
  let message: string;
  if (err.status === 409 && plan?.hasDestructiveChanges && !allowDestructive && lines.length === 0) {
    message = "The document holds destructive changes, so nothing was applied. Review the plan, then run apply again with --allow-destructive.";
  } else {
    const title = text(body.title) || text(body.message) || DEFAULT_TITLES[err.status] || base.message;
    message = lines.length ? `${title} ${lines.join(" ")}` : title;
  }
  if (err.status === 403) message += USER_TOKEN_HINT;
  const textExtra = plan && plan.sections.length ? planText(plan, false) : undefined;
  return new CliError(base.code, message, { status: err.status, details: err.body, ...(textExtra ? { textExtra } : {}) });
}

const planCommand: Command = {
  name: "plan",
  summary: "Show what applying a configuration document would change. Changes nothing. Needs manage_config.",
  args: [FILE],
  text: (r) => planText(r as PlanResult),
  async run(ctx, args) {
    const { document, hash } = readDocument(ctx, args);
    let plan: PlanResult;
    try {
      plan = toPlanResult(await configCalls(ctx.client).plan(document), hash);
    } catch (err) {
      throw configFailure(err, ctx, false);
    }
    // Core answers a plan 200 even when it cannot be applied. Say so with the exit code apply would get
    // for it, in core's own order: refused (5), a changed record (3), an error in a section (2).
    const refused = plan.refusals.length > 0 || plan.sections.some((s) => s.refusals.length > 0);
    const conflict = plan.sections.some((s) => s.conflicts.length > 0);
    const invalid = plan.errors.length > 0 || plan.sections.some((s) => s.errors.length > 0);
    const status = refused ? 403 : conflict ? 409 : invalid ? 400 : 0;
    if (status !== 0) throw configFailure(new BarakoError(status, "", plan), ctx, false);
    return plan;
  },
};

const applyCommand: Command = {
  name: "apply",
  summary: "Apply a configuration document, all of it or none. A destructive change needs --allow-destructive. Needs manage_config.",
  args: [
    FILE,
    { name: "expect", kind: "flag", type: "string", description: "The hash that plan printed. Apply stops with exit 3, sending nothing, when the file is not the document that was planned." },
    { name: "allow-destructive", kind: "flag", type: "boolean", description: "Allow the changes the plan marks destructive. Without it, a plan that holds one is refused (exit 3) and nothing is applied." },
  ],
  text: (r) => planText(r as PlanResult),
  async run(ctx, args) {
    const { document, hash } = readDocument(ctx, args);
    const expect = args.expect;
    if (typeof expect === "string") {
      const want = expect.trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(want)) throw new CliError("usage", "--expect must be the hash that plan printed, 64 hexadecimal characters.");
      if (want !== hash) {
        throw new CliError(
          "conflict",
          `The file is not the document that was planned: its hash is ${hash}, and --expect is ${want}. Nothing was sent. Run plan again, review it, then apply with its hash.`,
          { details: { expected: want, actual: hash } },
        );
      }
    }
    const allowDestructive = args["allow-destructive"] === true;
    try {
      return toPlanResult(await configCalls(ctx.client).apply(document, { allowDestructive }), hash);
    } catch (err) {
      throw configFailure(err, ctx, allowDestructive);
    }
  },
};

/** The result of an export written to a file, told apart from a document: a document always has a
 *  `version`, and this has `written`. Redaction copies the result, so identity cannot be used. */
const isWritten = (r: unknown): r is Record<string, unknown> => isObject(r) && typeof r.written === "string" && !("version" in r);

function list(args: Record<string, unknown>, name: string): string[] | undefined {
  const v = args[name];
  if (typeof v !== "string") return undefined;
  const items = v.split(",").map((s) => s.trim()).filter(Boolean);
  if (items.length === 0) throw new CliError("usage", `--${name} needs at least one name. Leave it out to export everything.`);
  return items;
}

/** What a written export says, with what it leaves out, so nobody takes it for the whole configuration. */
function writtenText(r: Record<string, unknown>): string {
  const sections = r.sections as string[];
  const withheld = r.withheld as string[];
  const gaps = Object.entries(r.gaps as Record<string, unknown>).map(([section, v]) => [section, strings(v).length] as const);
  const out = [`Wrote ${esc(r.written as string)} (${plural(sections.length, "section", "sections")}).`];
  if (withheld.length) out.push(`Withheld: ${withheld.map((w) => esc(w)).join(", ")}. The key may not read them, so they are not in the file.`);
  if (gaps.length) {
    const total = gaps.reduce((n, [, count]) => n + count, 0);
    out.push(`Gaps: ${plural(total, "item", "items")} in ${plural(gaps.length, "section", "sections")} (${gaps.map(([s, n]) => `${esc(s)} ${n}`).join(", ")}). Stored data the export could not represent, listed under gaps in the file.`);
  }
  return out.join("\n");
}

const exportCommand: Command = {
  name: "export",
  summary: "Print the instance's configuration as one document, or write it to a file with -f. A .yaml or .yml file gets YAML. Needs manage_config.",
  args: [
    { name: "file", short: "f", kind: "flag", type: "string", description: "Write the document to this file instead of printing it. A .yaml or .yml name gets YAML, any other name JSON. The file is private to you. The result names the file." },
    { name: "sections", kind: "flag", type: "string", description: "Only these sections, comma separated." },
    { name: "types", kind: "flag", type: "string", description: "Only these content types in contentTypes and contents, comma separated." },
  ],
  text: (r) => (isWritten(r) ? writtenText(r) : formatConfig(r as ConfigDocument).trimEnd()),
  async run(ctx, args) {
    const out = args.file;
    if (typeof out === "string" && out.trim() === "") throw new CliError("usage", "-f needs a file name.");
    if (typeof out === "string" && !ctx.writeFile) throw new CliError("usage", "This run cannot write files.");
    let doc: ConfigDocument;
    try {
      doc = await configCalls(ctx.client).export({ sections: list(args, "sections"), types: list(args, "types") });
    } catch (err) {
      throw configFailure(err, ctx, false);
    }
    if (typeof out !== "string") return doc;
    // Stdout is redacted when it is rendered. A file gets the same redaction, so a key that turns up in
    // the document is not written to disk either.
    const safe = scrubValue(doc, ctx.secrets ?? []) as ConfigDocument;
    try {
      ctx.writeFile!(out, formatConfig(safe, out));
    } catch (err) {
      if (err instanceof CliError) throw err;
      throw new CliError("usage", `Cannot write the file ${out}.`);
    }
    const result = {
      written: out,
      sections: Object.keys(safe).filter((k) => !METADATA.has(k)),
      withheld: strings(safe.withheld),
      gaps: isObject(safe.gaps) ? safe.gaps : {},
    };
    return result;
  },
};

commands.push(planCommand, applyCommand, exportCommand);
