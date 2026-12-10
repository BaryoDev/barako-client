import type { ConfigDocument } from "@baryodev/barako-client";
import { parseDocument, stringify as stringifyYaml, YAMLError } from "yaml";
import { CliError } from "./output";

/** The most a configuration file may hold. Core refuses a request body over 10 MiB anyway. */
export const MAX_CONFIG_BYTES = 10 * 1024 * 1024;

/** Stops a file over the limit, before it is read when the size is known from a stat. */
export function checkConfigSize(path: string, bytes: number): void {
  if (bytes > MAX_CONFIG_BYTES) {
    throw new CliError("validation", `${path} is ${(bytes / 1024 / 1024).toFixed(1)} MB, over the ${MAX_CONFIG_BYTES / 1024 / 1024} MB limit for a configuration file.`);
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

const YAML_OPTIONS = { schema: "core", uniqueKeys: true, logLevel: "silent" } as const;

/** Reads YAML. An error is thrown, and so is a warning such as an unknown tag, which the parser
 *  would otherwise answer with a changed value. */
function parseYamlText(text: string): unknown {
  const doc = parseDocument(text, YAML_OPTIONS);
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem) throw problem;
  return doc.toJS();
}

/** JSON.parse keeps the last of a repeated key without a word. Valid JSON is also YAML, so the YAML
 *  parser, which refuses a repeated key, is asked about the same text. Anything else it dislikes is
 *  left to JSON.parse, which has already accepted the text. */
function refuseDuplicateKeys(path: string, text: string): void {
  const dup = parseDocument(text, YAML_OPTIONS).errors.find((e) => e.code === "DUPLICATE_KEY");
  if (dup) {
    const where = dup.linePos?.[0];
    throw new CliError("validation", `${path} holds a key more than once${where ? ` (line ${where.line}, column ${where.col})` : ""}.`);
  }
}

function readJson(path: string, text: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    const where = jsonProblem(err, text);
    throw new CliError("validation", `${path} is not valid JSON${where ? ` (${where})` : ""}.`);
  }
  refuseDuplicateKeys(path, text);
  return value;
}

function readYaml(path: string, text: string): unknown {
  try {
    return parseYamlText(text);
  } catch (err) {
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
        refuseDuplicateKeys(path, text);
      } catch (err) {
        if (err instanceof CliError) throw err;
        try {
          value = parseYamlText(text);
        } catch (err) {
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
