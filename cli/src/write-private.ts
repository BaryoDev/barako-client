import { closeSync, fsyncSync, lstatSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { CliError } from "./output";

/** The shape of `writeSync` for a buffer: returns how many bytes it wrote, which may be fewer than asked. */
export type WriteFn = (fd: number, buffer: Buffer, offset: number, length: number) => number;

/** Writes every byte, however the writes are cut. A write of nothing is an error, not a loop. */
function writeAll(fd: number, text: string, write: WriteFn): void {
  const buffer = Buffer.from(text, "utf8");
  let done = 0;
  while (done < buffer.length) {
    const n = write(fd, buffer, done, buffer.length - done);
    if (n <= 0) throw new Error("A write made no progress.");
    done += n;
  }
}

/**
 * Writes a file that only the user can read, all or nothing. The text goes to a new file next to the
 * target (created with `wx`, mode 0600) and is renamed over it, so a crash leaves the old file or the
 * new one and never half of it, and a file that existed with wider rights ends private. A symlink at
 * the target is refused rather than followed, and so is anything that is not a regular file.
 */
export function writePrivateFile(path: string, text: string, write: WriteFn = writeSync): void {
  let existing;
  try {
    existing = lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (existing?.isSymbolicLink()) {
    throw new CliError("usage", `Refusing to write through the symlink ${path}. Name a file, or remove the link.`);
  }
  if (existing && !existing.isFile()) {
    throw new CliError("usage", `${path} is not a regular file.`);
  }
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeAll(fd, text, write);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (err) {
    try {
      unlinkSync(temp);
    } catch {
      // The temp file is already gone.
    }
    throw err;
  }
}
