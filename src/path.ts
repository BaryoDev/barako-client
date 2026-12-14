/** Encode one caller-supplied URL path segment. Refuses "", "." and "..", which
 *  encodeURIComponent leaves unchanged and URL resolution would collapse. */
export function pathSegment(value: string): string {
  if (value === "" || value === "." || value === "..") {
    throw new TypeError(`Invalid path segment: ${JSON.stringify(value)}`);
  }
  return encodeURIComponent(value);
}

/** Remove every trailing "/" from a string. Runs in linear time on any input. */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return end === value.length ? value : value.slice(0, end);
}

const PATH_CHARS = /^[A-Za-z0-9._~\-/{}]+$/;

/**
 * Why a route template is not allowed, or undefined when it is. It starts with `/api/`, holds no
 * `?`, `#`, `..`, `//`, `\`, `%` (so no percent-encoded dot, slash or backslash either) or whitespace,
 * only letters, digits and `. _ ~ - /` besides placeholders, and no empty or `.` segment. A
 * placeholder is allowed only as a whole segment that `placeholder` accepts. `note` names the
 * placeholder in the messages. Shared by `resources` and by the requests a slice makes, so both
 * keep a route on the client's own host and under `/api/`.
 */
export function routeProblem(path: unknown, placeholder: (segment: string) => boolean, note: string): string | undefined {
  if (typeof path !== "string") return `"path" must be a string.`;
  if (!path.startsWith("/api/")) return `"path" must start with /api/.`;
  for (const bad of ["?", "#", "..", "//", "\\", "%"]) {
    if (path.includes(bad)) return `"path" must not contain ${JSON.stringify(bad)}.`;
  }
  if (/\s/.test(path)) return `"path" must not contain whitespace.`;
  if (!PATH_CHARS.test(path.slice(1))) return `"path" may hold only letters, digits, . _ ~ - / and ${note}.`;
  for (const seg of path.split("/").slice(1)) {
    if (seg === "." || seg === "") return `"path" must not hold an empty or "." segment.`;
    if ((seg.includes("{") || seg.includes("}")) && !placeholder(seg)) {
      return `"path" may hold no placeholder but ${note}, and ${note} must be a whole segment.`;
    }
  }
  return undefined;
}
