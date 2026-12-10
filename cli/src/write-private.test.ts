import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CliError } from "./output";
import { writePrivateFile } from "./write-private";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "barako-wp-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const mode = (p: string) => lstatSync(p).mode & 0o777;

describe("writePrivateFile", () => {
  it("writes a new file readable by the user only, and leaves no temp file", () => {
    const p = join(dir, "cms.yaml");
    writePrivateFile(p, "version: 1\n");
    expect(readFileSync(p, "utf8")).toBe("version: 1\n");
    expect(mode(p)).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["cms.yaml"]);
  });

  it("makes an existing file private and replaces its content whole", () => {
    const p = join(dir, "cms.yaml");
    writeFileSync(p, "old content that is longer than the new one\n", { mode: 0o644 });
    chmodSync(p, 0o644);
    writePrivateFile(p, "new\n");
    expect(readFileSync(p, "utf8")).toBe("new\n");
    expect(mode(p)).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["cms.yaml"]);
  });

  it("refuses a symlink at the target and leaves what it points at alone", () => {
    const real = join(dir, "real.txt");
    writeFileSync(real, "keep\n");
    const link = join(dir, "link.yaml");
    symlinkSync(real, link);
    expect(() => writePrivateFile(link, "x")).toThrow(CliError);
    expect(() => writePrivateFile(link, "x")).toThrow(/symlink/);
    expect(readFileSync(real, "utf8")).toBe("keep\n");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(["link.yaml", "real.txt"]);
  });

  it("refuses a dangling symlink too", () => {
    const link = join(dir, "dangling.yaml");
    symlinkSync(join(dir, "nowhere"), link);
    expect(() => writePrivateFile(link, "x")).toThrow(/symlink/);
    expect(existsSync(join(dir, "nowhere"))).toBe(false);
  });

  it("refuses a directory", () => {
    const sub = join(dir, "sub");
    mkdirSync(sub);
    expect(() => writePrivateFile(sub, "x")).toThrow(/not a regular file/);
  });

  it("a directory that does not exist is an error and leaves nothing behind", () => {
    expect(() => writePrivateFile(join(dir, "no", "cms.yaml"), "x")).toThrow();
    expect(readdirSync(dir)).toEqual([]);
  });
});
