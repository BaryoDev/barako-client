import type { ConfigDocument } from "@baryodev/barako-client";
import { Document, isMap, isNode, isScalar, isSeq, LineCounter, parseDocument, stringify as stringifyYaml, YAMLError, type Node } from "yaml";
import { CliError } from "./output";

/** The most a configuration file may hold. Core refuses a request body over 10 MiB anyway. */
export const MAX_CONFIG_BYTES = 10 * 1024 * 1024;

/** Stops a file over the limit, before it is read when the size is known from a stat. */
export function checkConfigSize(path: string, bytes: number, what = ""): void {
  if (bytes > MAX_CONFIG_BYTES) {
    throw new CliError("validation", `${path} is ${(bytes / 1024 / 1024).toFixed(1)} MB${what}, over the ${MAX_CONFIG_BYTES / 1024 / 1024} MB limit for a configuration file.`);
  }
}

type Kind = "json" | "yaml" | "either";

function kindOf(path: string): Kind {
  const lower = path.toLowerCase();
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "yaml";
  return "either";
}

/** True when a file name asks for YAML. */
export function isYamlPath(path: string): boolean {
  return kindOf(path) === "yaml";
}

/** Where JSON.parse stopped, when it says, without the text around it: the file may hold secrets. */
function jsonProblem(err: unknown, text: string): string | undefined {
  const message = err instanceof Error ? err.message : "";
  const lineCol = /line (\d+) column (\d+)/.exec(message);
  if (lineCol) return `line ${lineCol[1]}, column ${lineCol[2]}`;
  const pos = /position (\d+)/.exec(message);
  if (pos) {
    const before = text.slice(0, Number(pos[1]));
    const line = before.split("\n").length;
    return `line ${line}, column ${Number(pos[1]) - before.lastIndexOf("\n")}`;
  }
  return undefined;
}

function yamlProblem(err: unknown): string {
  if (err instanceof YAMLError) {
    const where = err.linePos?.[0];
    return where ? `line ${where.line}, column ${where.col}: ${err.code}` : err.code;
  }
  return "it cannot be read";
}

/** How deep a document may nest. A configuration document is a few levels deep. */
export const MAX_DEPTH = 200;

const tooDeep = (path: string) => new CliError("validation", `${path} is nested more than ${MAX_DEPTH} levels deep.`);

/** Parses without the parser's own repeated-key check, which compares every key with every other in a
 *  map and does not finish on a map of a few hundred thousand keys. checkTree does that in one pass. */
function parseTree(path: string, text: string): { doc: Document.Parsed; lines: LineCounter } {
  const lines = new LineCounter();
  let doc: Document.Parsed;
  try {
    doc = parseDocument(text, { schema: "core", uniqueKeys: false, logLevel: "silent", lineCounter: lines });
  } catch (err) {
    // A stack that ran out on a deep document.
    if (err instanceof RangeError) throw tooDeep(path);
    throw err;
  }
  if (doc.errors.some((e) => e.code === "RESOURCE_EXHAUSTION")) throw tooDeep(path);
  return { doc, lines };
}

/** Walks the parsed tree once, with no recursion: refuses a document nested past MAX_DEPTH, and the first
 *  key a map holds twice, naming its line and column and not the key. A set per map keeps it linear. */
function checkTree(path: string, doc: Document.Parsed, lines: LineCounter): void {
  const stack: { node: unknown; depth: number }[] = [{ node: doc.contents, depth: 1 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (!isMap(node) && !isSeq(node)) continue;
    if (depth > MAX_DEPTH) throw tooDeep(path);
    const children: unknown[] = [];
    if (isMap(node)) {
      const seen = new Set<string>();
      for (const pair of node.items) {
        const key = pair.key;
        const at = isNode(key) && key.range ? lines.linePos(key.range[0]) : undefined;
        const where = at ? ` (line ${at.line}, column ${at.col})` : "";
        // The property name the CLI will send is the string of the resolved key, so `1` and "1" are one
        // key. A collection or an alias as a key has no plain name, and is refused.
        if (!isScalar(key)) throw new CliError("validation", `${path} uses a key that is not a plain value${where}.`);
        // As the yaml package names the property when it builds the object: a null key is "".
        const id = key.value === null ? "" : String(key.value);
        if (seen.has(id)) throw new CliError("validation", `${path} holds a key more than once${where}.`);
        seen.add(id);
        if (isNode(pair.value)) children.push(pair.value);
      }
    } else {
      for (const item of node.items) if (isNode(item)) children.push(item as Node);
    }
    for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i], depth: depth + 1 });
  }
}

/** Reads YAML. An error is thrown, and so is a warning such as an unknown tag, which the parser
 *  would otherwise answer with a changed value. A repeated key and a document nested too deep are
 *  refused. */
function parseYamlText(path: string, text: string): unknown {
  const { doc, lines } = parseTree(path, text);
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem) throw problem;
  checkTree(path, doc, lines);
  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: MAX_ALIAS_COUNT });
  } catch (err) {
    // The parser's own stop on an alias that expands to too much.
    if (err instanceof ReferenceError) throw new CliError("validation", `${path} expands its aliases to more than the limit allows.`);
    throw err;
  }
  checkResolved(path, value);
  return value;
}

/** How many alias references the parser resolves, counting what each expands to. */
const MAX_ALIAS_COUNT = 100;

/** Walks the value the aliases resolved to. The syntax tree is shallow where an alias reaches a deep
 *  node, and an alias to a parent makes a loop, so depth and loops are checked here too. At most
 *  MAX_DEPTH calls deep, so the recursion is safe. */
function checkResolved(path: string, value: unknown): void {
  const above = new Set<object>();
  const visit = (v: unknown, depth: number): void => {
    if (typeof v !== "object" || v === null) return;
    if (above.has(v)) throw new CliError("validation", `${path} holds a loop: an alias that points at a collection it is inside.`);
    if (depth > MAX_DEPTH) throw tooDeep(path);
    above.add(v);
    for (const child of Array.isArray(v) ? v : Object.values(v)) visit(child, depth + 1);
    above.delete(v);
  };
  visit(value, 1);
}

/** JSON.parse keeps the last of a repeated key without a word. Valid JSON is also YAML, so the same text
 *  is walked as YAML. Anything else the YAML parser dislikes is left to JSON.parse, which has already
 *  accepted the text. */
function checkJsonTree(path: string, text: string): void {
  const { doc, lines } = parseTree(path, text);
  checkTree(path, doc, lines);
}

function readJson(path: string, text: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    const where = jsonProblem(err, text);
    throw new CliError("validation", `${path} is not valid JSON${where ? ` (${where})` : ""}.`);
  }
  checkJsonTree(path, text);
  return value;
}

function readYaml(path: string, text: string): unknown {
  try {
    return parseYamlText(path, text);
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError("validation", `${path} is not valid YAML (${yamlProblem(err)}).`);
  }
}

/** Reads a configuration document. A .json file is read as JSON and a .yaml or .yml file as YAML.
 *  Any other name is tried as JSON, then as YAML. The server checks the version and the sections. */
export function parseConfigText(path: string, text: string): ConfigDocument {
  let value: unknown;
  switch (kindOf(path)) {
    case "json":
      value = readJson(path, text);
      break;
    case "yaml":
      value = readYaml(path, text);
      break;
    default:
      try {
        value = JSON.parse(text);
        checkJsonTree(path, text);
      } catch (err) {
        if (err instanceof CliError) throw err;
        try {
          value = parseYamlText(path, text);
        } catch (err) {
          if (err instanceof CliError) throw err;
          throw new CliError("validation", `${path} is neither valid JSON nor valid YAML (${yamlProblem(err)}).`);
        }
      }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CliError("validation", `${path} must hold a configuration document, an object with a version and one key per section.`);
  }
  return value as ConfigDocument;
}

/** The document as text: YAML for a .yaml or .yml name, otherwise indented JSON. Ends with a newline. */
export function formatConfig(doc: ConfigDocument, path?: string): string {
  if (path !== undefined && isYamlPath(path)) return stringifyYaml(doc, { schema: "core", lineWidth: 0 });
  return JSON.stringify(doc, null, 2) + "\n";
}

/** The document as compact JSON with every object's keys in order, so the same document gives the same
 *  text whatever order a file wrote its keys in. */
export function canonicalJson(doc: ConfigDocument): string {
  const sorted = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sorted);
    if (typeof v === "object" && v !== null) {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v).sort()) {
        Object.defineProperty(out, k, { value: sorted((v as Record<string, unknown>)[k]), enumerable: true, writable: true, configurable: true });
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(sorted(doc));
}
