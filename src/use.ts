import { callOpts } from "./http";
import { pathSegment, routeProblem } from "./path";
import type { RequestOptions, Transport } from "./transport";
import type { Slice, SliceRequest, SliceRequestOptions } from "./slice";

const SLICE_NAME = /^[a-z][a-z0-9-]{0,63}$/;
const TAG_NAME = /^[a-z][A-Za-z0-9]{0,63}$/;
const METHODS: readonly string[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const PLACEHOLDER = /\{([^{}/]+)\}/g;

/** The `request` a slice receives. It fills the path, then sends through `transport` with only the
 *  fields a slice may set. */
export function sliceRequest(transport: Transport): SliceRequest {
  return <T>(request: SliceRequestOptions): Promise<T> => {
    if (!METHODS.includes(request.method)) {
      return Promise.reject(new TypeError(`A slice sent the method ${JSON.stringify(request.method)}.`));
    }
    let path: string;
    try {
      path = fillPath(request.path, request.params);
    } catch (e) {
      return Promise.reject(e);
    }
    let query: RequestOptions["query"];
    try {
      query = request.query ? queryPairs(request.query) : undefined;
    } catch (e) {
      return Promise.reject(e);
    }
    return transport.request<T>({
      method: request.method,
      path,
      query,
      body: request.body,
      ...(request.credentialed === true ? { credentialed: true } : {}),
      ...callOpts(request.opts),
    });
  };
}

function fillPath(template: string, params: SliceRequestOptions["params"]): string {
  // The template is checked as written, before any value is put in. A value is one encoded segment.
  const problem = routeProblem(template, (seg) => /^\{[A-Za-z0-9_-]+\}$/.test(seg), "{name}");
  if (problem) throw new TypeError(`A slice sent the path ${JSON.stringify(template)}. ${problem}`);
  return template.replace(PLACEHOLDER, (_, name: string) => {
    const value = params && Object.prototype.hasOwnProperty.call(params, name) ? params[name] : undefined;
    if (typeof value !== "string" && typeof value !== "number") {
      throw new TypeError(`The path ${template} needs a value for {${name}}.`);
    }
    return pathSegment(String(value));
  });
}

function queryPairs(query: object): Array<readonly [string, string | number | boolean | undefined]> {
  const pairs: Array<readonly [string, string | number | boolean | undefined]> = [];
  const one = (key: string, value: unknown) => {
    if (value !== undefined && typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      throw new TypeError(`The query parameter ${key} is not a string, number, boolean or a list of them.`);
    }
    pairs.push([key, value]);
  };
  for (const [key, value] of Object.entries(query)) {
    if (Array.isArray(value)) for (const item of value) one(key, item);
    else one(key, value);
  }
  return pairs;
}

/** Checks the descriptor before anything is built from it, so a bad slice throws at `use` and not
 *  at the first call. Returns the tag names. */
function checkSlice(slice: unknown): string[] {
  const bad = (why: string): never => {
    throw new Error(`client.use: the slice is malformed, ${why}.`);
  };
  if (slice === null || typeof slice !== "object") return bad("it is not an object");
  const s = slice as { name?: unknown; module?: unknown; tags?: unknown };
  if (typeof s.name !== "string" || !SLICE_NAME.test(s.name)) return bad("name must be lowercase letters, digits and dashes");
  if (s.module !== null && (typeof s.module !== "string" || s.module === "")) return bad("module must be a string, or null for core");
  if (s.tags === null || typeof s.tags !== "object" || Array.isArray(s.tags)) return bad("tags must be an object");
  const names = Object.keys(s.tags);
  if (names.length === 0) return bad("it has no tags");
  for (const tag of names) {
    if (!TAG_NAME.test(tag)) return bad(`tag ${JSON.stringify(tag)} is not a camelCase name`);
    if (typeof (s.tags as Record<string, unknown>)[tag] !== "function") return bad(`tag ${tag} is not a function`);
  }
  return names;
}

/**
 * The `use` of one client. It keeps the slices that client has taken and the `api` object they fill.
 * Nothing is shared between clients, and nothing is added to the client until a slice is accepted
 * whole: a refusal or a throw from a tag leaves `api` as it was.
 */
export function slicer<Client extends object>(client: () => Client, request: SliceRequest) {
  const taken = new Set<string>();
  let api: Record<string, object> | undefined;
  let registering = false;

  return function use<Api extends object>(slice: Slice<Api>): Client & { readonly api: Api } {
    // A tag factory runs while the checks below are already done. A nested `use` could add a tag
    // those checks have not seen, so it is refused and the outer call stays all or nothing.
    if (registering) throw new Error("client.use: a tag factory called client.use, and a slice cannot add another slice while it is being added.");
    registering = true;
    try {
      return register(slice);
    } finally {
      registering = false;
    }
  };

  function register<Api extends object>(slice: Slice<Api>): Client & { readonly api: Api } {
    const tags = checkSlice(slice);
    if (taken.has(slice.name)) throw new Error(`client.use: the slice ${slice.name} is already in use on this client.`);
    for (const tag of tags) {
      if (api && Object.prototype.hasOwnProperty.call(api, tag)) {
        throw new Error(`client.use: the slice ${slice.name} would replace client.api.${tag}, which another slice added.`);
      }
    }

    const built: Array<[string, object]> = [];
    for (const tag of tags) {
      const methods = (slice.tags as Record<string, (r: SliceRequest) => unknown>)[tag](request);
      if (methods === null || typeof methods !== "object") {
        throw new Error(`client.use: tag ${tag} of the slice ${slice.name} did not return an object.`);
      }
      built.push([tag, methods]);
    }

    const target = client();
    // `api` is kept only once it is attached, so a client that refuses the property (a frozen one)
    // is left as it was and the next call tries again.
    let next = api;
    if (!next) {
      next = {};
      Object.defineProperty(target, "api", { value: next, enumerable: true, writable: false, configurable: false });
      api = next;
    }
    for (const [tag, methods] of built) {
      Object.defineProperty(next, tag, { value: methods, enumerable: true, writable: false, configurable: false });
    }
    taken.add(slice.name);
    return target as Client & { readonly api: Api };
  }
}
