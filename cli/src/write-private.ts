import { closeSync, fsyncSync, lstatSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { CliError } from "./output";

/**
 * Writes a file that only the user can read, all or nothing. The text goes to a new file next to the
 * target (created with `wx`, mode 0600) and is renamed over it, so a crash leaves the old file or the
 * new one and never half of it, and a file that existed with wider rights ends private. A symlink at
 * the target is refused rather than followed, and so is anything that is not a regular file.
 */
export function writePrivateFile(path: string, text: string): void {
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
      writeSync(fd, text);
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
