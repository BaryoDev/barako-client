import type { BarakoClient, ResourceDefinition } from "@baryodev/barako-client";

export interface ArgSpec {
  name: string;
  kind: "positional" | "flag";
  type: "string" | "boolean" | "number" | "string[]";
  required?: boolean;
  /** One letter, for a flag. */
  short?: string;
  description: string;
}

export interface RunContext {
  client: BarakoClient;
  readFile(path: string): string;
  /** The definitions loaded from --resources or BARAKO_RESOURCES, already checked. */
  fileResources?: ResourceDefinition[];
  /** Standard input and output, for a command that serves a stream. Absent in most tests. */
  stdio?: Stdio;
  /** Key values the command must keep out of anything it writes. */
  secrets?: readonly string[];
  /** True when stdin is a terminal. Absent in most tests. */
  isTty?: boolean;
  /** Asks one question on the terminal and returns the answer. */
  ask?(question: string): Promise<string>;
  /** Writes a file, private to the user. Absent in most tests. */
  writeFile?(path: string, text: string): void;
  /** The size of a file in bytes, before it is read. Absent in most tests. */
  fileSize?(path: string): number;
  /** The output format this run will print in. */
  format?: "json" | "text";
}

export interface Stdio {
  input: AsyncIterable<string | Uint8Array>;
  /** Writes raw text to stdout. Only protocol output goes here. */
  write(text: string): void;
  /** Writes one line to stderr. */
  log(line: string): void;
  /** True when stderr is a terminal. A command prints its progress lines there in either format, and
   *  elsewhere only with `-o text`. The one place that says so, so a test can set it. */
  stderrIsTTY?: boolean;
  /** Calls back when a write failed later, for example a closed stdout pipe. */
  onWriteError?(cb: () => void): void;
}

export interface Command {
  name: string;
  summary: string;
  args: ArgSpec[];
  /** True when the command needs no API connection (no URL or key). */
  offline?: boolean;
  /** True when the command reads the resource table, so --resources and BARAKO_RESOURCES apply. */
  usesResources?: boolean;
  /** True when the command writes its own output, so the CLI prints nothing on success. */
  silent?: boolean;
  /** The text printed for a result with `-o text`, instead of indented JSON. */
  text?(result: unknown): string;
  run(ctx: RunContext, args: Record<string, unknown>): Promise<unknown>;
}

/** Later tasks append to this table. */
export const commands: Command[] = [];
