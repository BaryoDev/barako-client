import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** Core releases without the config routes. None of the ones CI runs: 5.9.0 already answers them. */
export const PREDATES_CONFIG: string[] = [];

/**
 * Core releases without the built-in attendance kit. It is on core master (#1494) and in no release yet,
 * so a 404 for it from one of these is the missing kit and not a failure.
 */
export const PREDATES_ATTENDANCE: string[] = ["5.9.0", "5.10.0", "5.10.1"];

/** The first client release with the config calls the CLI needs. */
export const CLIENT_WITH_CONFIG = "0.8.0";

/** True when `version` (major.minor.patch, a prerelease tag ignored) is at least `minimum`. */
export function versionAtLeast(version: string, minimum: string): boolean {
  const parts = (v: string) => v.split("-")[0]!.split(".").map((n) => Number(n));
  const [a, b] = [parts(version), parts(minimum)];
  for (let i = 0; i < 3; i++) {
    const [x, y] = [a[i] ?? 0, b[i] ?? 0];
    if (x !== y) return x > y;
  }
  return true;
}

/**
 * The version of @baryodev/barako-client that the built CLI at `mainPath` loads: the package found by
 * resolving it from that file, as node does, which is the registry copy in node_modules and not the
 * source the unit tests alias. Undefined when it cannot be found.
 */
export function clientVersionLoadedBy(mainPath: string): string | undefined {
  try {
    let dir = dirname(createRequire(mainPath).resolve("@baryodev/barako-client"));
    for (let i = 0; i < 6; i++, dir = dirname(dir)) {
      const file = join(dir, "package.json");
      if (!existsSync(file)) continue;
      const pkg = JSON.parse(readFileSync(file, "utf8")) as { name?: string; version?: string };
      if (pkg.name === "@baryodev/barako-client") return pkg.version;
    }
  } catch {
    // Not installed, or no readable package.json.
  }
  return undefined;
}

export interface ConfigProbe {
  action: "run" | "skip";
  /** Why it skips, for the log and the skip note. */
  reason?: string;
}

/**
 * What the config round trip does. The answer of GET /api/config/export is judged first: 200 runs, a 404
 * from a core named in PREDATES_CONFIG skips, and anything else throws, so a broken master image fails.
 * Then the client the built CLI loads: below 0.8.0 it has no config calls and every command would exit
 * 1, so the test skips and names that version. Once the release moves the CLI's lock to 0.8.0 this
 * stops skipping.
 */
export function configProbe(status: number, tag: string | undefined, clientVersion?: string): ConfigProbe {
  if (status === 404 && PREDATES_CONFIG.includes(tag ?? "")) {
    return { action: "skip", reason: `core ${tag} predates the config routes` };
  }
  if (status !== 200) {
    const core = tag ? `core ${tag}` : "a core with BARAKO_CMS_TAG not set";
    throw new Error(`GET /api/config/export answered ${status} on ${core}. Every core CI runs has the config routes, so this is a failure.`);
  }
  if (clientVersion !== undefined && !versionAtLeast(clientVersion, CLIENT_WITH_CONFIG)) {
    return {
      action: "skip",
      reason: `the built CLI loads @baryodev/barako-client ${clientVersion}, and the config commands need ${CLIENT_WITH_CONFIG} or later. Move the CLI's lock to ${CLIENT_WITH_CONFIG} after the client release.`,
    };
  }
  return { action: "run" };
}

/**
 * What the attendance kit round trip does, from the status of POST /api/content-types/blueprints/attendance.
 * 200 and 201 run it, and so does 409, which is a stack that already holds the kit from an earlier run. A 404
 * from a core named in PREDATES_ATTENDANCE skips, with the reason. Anything else throws, so a core that has
 * the kit and answers badly, or a 404 from master, fails the run.
 */
export function attendanceProbe(status: number, tag: string | undefined): ConfigProbe {
  if (status === 200 || status === 201 || status === 409) return { action: "run" };
  if (status === 404 && PREDATES_ATTENDANCE.includes(tag ?? "")) {
    return { action: "skip", reason: `core ${tag} has no attendance kit, POST /api/content-types/blueprints/attendance answered 404. It is on core master and in no release yet.` };
  }
  const core = tag ? `core ${tag}` : "a core with BARAKO_CMS_TAG not set";
  throw new Error(`POST /api/content-types/blueprints/attendance answered ${status} on ${core}. Only a release listed in PREDATES_ATTENDANCE may answer 404, so this is a failure.`);
}
