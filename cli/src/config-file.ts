import type { ConfigDocument } from "@baryodev/barako-client";
import { parse as parseYaml, stringify as stringifyYaml, YAMLParseError } from "yaml";
import { CliError } from "./output";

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
  if (err instanceof YAMLParseError) {
    const where = err.linePos?.[0];
    return where ? `line ${where.line}, column ${where.col}: ${err.code}` : err.code;
  }
  return "it cannot be read";
}

function readJson(path: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    const where = jsonProblem(err, text);
    throw new CliError("validation", `${path} is not valid JSON${where ? ` (${where})` : ""}.`);
  }
}

function readYaml(path: string, text: string): unknown {
  try {
    return parseYaml(text, { schema: "core", uniqueKeys: true });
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
      } catch {
        try {
          value = parseYaml(text, { schema: "core", uniqueKeys: true });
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
