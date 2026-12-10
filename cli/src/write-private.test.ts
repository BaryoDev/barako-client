import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSync } from "node:fs";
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

  it("keeps writing until every byte is out, however short the writes are", () => {
    const p = join(dir, "cms.yaml");
    const text = "version: 1\ncafé: ü\n".repeat(20);
    const sizes: number[] = [];
    // Three bytes at a time, and never more than asked for.
    writePrivateFile(p, text, (fd, buffer, offset, length) => {
      const n = writeSync(fd, buffer, offset, Math.min(3, length));
      sizes.push(n);
      return n;
    });
    expect(readFileSync(p, "utf8")).toBe(text);
    expect(sizes.length).toBeGreaterThan(Buffer.byteLength(text) / 3 - 1);
    expect(readdirSync(dir)).toEqual(["cms.yaml"]);
  });

  it("a write that makes no progress throws before the rename, leaving the old file and no temp", () => {
    const p = join(dir, "cms.yaml");
    writeFileSync(p, "old\n");
    expect(() => writePrivateFile(p, "new content", () => 0)).toThrow(/no progress/);
    expect(readFileSync(p, "utf8")).toBe("old\n");
    expect(readdirSync(dir)).toEqual(["cms.yaml"]);
  });

  it("a write that fails halfway leaves the old file and no temp", () => {
    const p = join(dir, "cms.yaml");
    writeFileSync(p, "old\n");
    let calls = 0;
    expect(() =>
      writePrivateFile(p, "new content", (fd, buffer, offset, length) => {
        if (++calls === 2) throw new Error("ENOSPC");
        return writeSync(fd, buffer, offset, Math.min(4, length));
      }),
    ).toThrow(/ENOSPC/);
    expect(readFileSync(p, "utf8")).toBe("old\n");
    expect(readdirSync(dir)).toEqual(["cms.yaml"]);
  });
});
