/** Core releases without the config routes. The pinned 5.9.0 job is the one the round trip skips on. */
export const PREDATES_CONFIG = ["5.9.0"];

/** What the config round trip does with the answer of GET /api/config/export: `run` on 200, `skip` on a 404 from a
 *  core named in PREDATES_CONFIG, and a thrown error for anything else, so a broken master image fails. */
export function configProbe(status: number, tag: string | undefined): "run" | "skip" {
  if (status === 200) return "run";
  if (status === 404 && PREDATES_CONFIG.includes(tag ?? "")) return "skip";
  const core = tag ? `core ${tag}` : "a core with BARAKO_CMS_TAG not set";
  throw new Error(`GET /api/config/export answered ${status} on ${core}. Only a 404 from ${PREDATES_CONFIG.join(", ")} (which predate the config routes) is skipped.`);
}
