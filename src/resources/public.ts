import { pathSegment, trimTrailingSlashes } from "../path";
import { callOpts, type CallOptions } from "../http";
import type { Transport } from "../transport";
import { BarakoError } from "../errors";
import type { MenuItem, Paged, PublicContent, PublicMenu } from "../types";

/** The comparison operators of `filter[field][op]=value`. `has` needs barakoCMS 4.6 or later. */
export type PublicFilterOp = "eq" | "ne" | "lt" | "lte" | "gt" | "gte" | "contains" | "has";

/** A value to compare with. It is sent as text: `true` as `true`, `5` as `5`. */
export type PublicFilterValue = string | number | boolean;

/**
 * One `filter[field][op]=value` of a list. Only fields the content type marks Public can be
 * filtered, and the server answers 400 for any other. A filter on a reference field takes the id of
 * the entry it points to. See the delivery API doc of barakoCMS for what each operator does to each
 * field type.
 */
export type PublicFilter =
  | { field: string; op: PublicFilterOp; value: PublicFilterValue }
  /** Entries within `radiusKm` of a point, on a geopoint field. At most one per request. */
  | { field: string; op: "near"; value: { lat: number; lng: number; radiusKm: number } };

/**
 * An order for a list: a field name, or `-name` for descending, as the server reads it, or an
 * object. The server takes one sort, so there is no list form. `sort: "distance"` orders by the
 * distance a `near` filter measured.
 */
export type PublicSort = string | { field: string; direction?: "asc" | "desc" };

export interface PublicListQuery {
  page?: number;
  pageSize?: number;
  /**
   * Reference fields to replace with the entries they point to, in the same request. Sent as one
   * `include` parameter, names joined by commas. At most 5 (the server answers 400 for more), each
   * a Public reference field. An empty array adds nothing to the request.
   */
  include?: readonly string[];
  /**
   * Narrow the list, in order. Each one is its own `filter[field][op]` parameter, and the same field
   * may appear twice. At most 5 (the server answers 400 for more), a value up to 256 characters (from barakoCMS 4.6). An
   * empty array adds nothing to the request.
   */
  filter?: readonly PublicFilter[];
  /** Replaces the default order, newest first. An empty string adds nothing to the request. */
  sort?: PublicSort;
}

/** Options of `bySlug`, next to the per-call `signal` and `timeoutMs`. */
export interface PublicBySlugOptions extends CallOptions {
  /**
   * A preview token from `POST /api/preview`, to read an entry that is not published yet. The
   * server reads it from the `preview` query parameter only, so it is sent there. The request
   * asks fetch not to cache the answer, and the token is replaced by `***` in any error this call
   * throws. Like any credential it is refused over plain http to a host that is not loopback, unless
   * the client sets `allowInsecureHttp`; nothing is sent then. A token the server does not accept (wrong, expired, for another entry) is not an
   * error: the answer is the published entry, or `null` when there is none. An empty or blank string
   * is no token and adds nothing to the request. White space around the token is trimmed first. A
   * token of 1 to 31 characters once trimmed is refused with a `TypeError` before any request: the
   * server issues 43 or more.
   */
  preview?: string;
}

/**
 * Every method takes an optional trailing `{ signal, timeoutMs }` for that call.
 *
 * The anonymous public delivery surface for a website frontend: published content by type or slug,
 * navigation menus, and public file URLs. No auth is needed; set `tenant` on the client to scope a
 * multi-tenant deployment to one site.
 */
export interface PublicResource {
  /** Published entries of a content type, newest first. */
  list(type: string, query?: PublicListQuery, opts?: CallOptions): Promise<Paged<PublicContent>>;
  /** A single published entry by its slug, or null if there is none. With `preview`, an unpublished
   *  entry too, when the token is for it. */
  bySlug(type: string, slug: string, opts?: PublicBySlugOptions): Promise<PublicContent | null>;
  /**
   * A navigation menu by slug (e.g. "main", "footer"), or null if there is none. A menu is just a
   * `menu` content type read through public delivery, so it stays pluggable like any other content.
   */
  menu(slug: string, opts?: CallOptions): Promise<PublicMenu | null>;
  /** The public URL for a file id, to use directly as an `<img>` src. */
  fileUrl(id: string): string;
}

/**
 * Normalize a stored menu `Items` value (arbitrary JSON from the `json` field) into typed MenuItems.
 * Accepts both PascalCase (as stored by the admin) and camelCase keys, and caps nesting at one level.
 */
function toMenuItems(raw: unknown, depth = 0): MenuItem[] {
  if (!Array.isArray(raw)) return [];
  const items: MenuItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const label = (e.label ?? e.Label) as unknown;
    const url = (e.url ?? e.Url) as unknown;
    if (typeof label !== "string" || label.trim() === "") continue;
    const item: MenuItem = {
      label: label.trim(),
      url: typeof url === "string" ? url : "",
      openInNewTab: Boolean(e.openInNewTab ?? e.OpenInNewTab),
    };
    if (depth === 0) {
      const children = toMenuItems(e.children ?? e.Children, depth + 1);
      if (children.length) item.children = children;
    }
    items.push(item);
  }
  return items;
}

type Pair = readonly [string, string | number | boolean | undefined];

function filterPair(f: PublicFilter): Pair {
  const key = `filter[${f.field}][${f.op}]`;
  const v = f.value as unknown;
  if (f.op === "near") {
    const n = v as { lat: number; lng: number; radiusKm: number } | null | undefined;
    const parts = [n?.lat, n?.lng, n?.radiusKm];
    if (!parts.every((x) => typeof x === "number" && Number.isFinite(x))) {
      throw new TypeError(`The near filter on ${JSON.stringify(f.field)} needs a finite lat, lng and radiusKm.`);
    }
    return [key, parts.join(",")];
  }
  if (typeof v === "number" ? !Number.isFinite(v) : typeof v !== "string" && typeof v !== "boolean") {
    throw new TypeError(`The filter on ${JSON.stringify(f.field)} needs a string, a boolean or a finite number as its value.`);
  }
  return [key, String(v)];
}

/**
 * The fewest characters a preview token can have. The shortest the server issues is 43: a share key
 * is 32 random bytes in base64url (`ShareLinkKeys.NewKey`), and a signed link or an older JWT is
 * longer, since its signature alone is 43. A shorter string is not a token, and `bySlug` refuses it
 * before any request.
 */
export const MIN_PREVIEW_TOKEN_LENGTH = 32;

/** The options object may come from plain JavaScript, so a value of the wrong kind is left out as
 *  it was before these options existed, and only a list of the right shape is read. */
function includePair(names: unknown): Pair[] {
  if (!Array.isArray(names) || names.length === 0) return [];
  for (const n of names) {
    if (typeof n !== "string" || n.trim() === "" || n.includes(",")) {
      throw new TypeError(`Invalid include name: ${JSON.stringify(n)}. A name is a field name with no comma.`);
    }
  }
  return [["include", names.join(",")]];
}

const isEntry = (f: unknown): boolean => f !== null && typeof f === "object" && !Array.isArray(f);

/** A list of filters, with an entry that is not an object (a `null` or an array) left out like any other wrong kind. */
function filterPairs(filters: unknown): Pair[] {
  return Array.isArray(filters) ? (filters as PublicFilter[]).filter(isEntry).map(filterPair) : [];
}

function sortPair(sort: unknown): Pair[] {
  if (typeof sort === "string") return sort === "" ? [] : [["sort", sort]];
  if (sort === null || typeof sort !== "object" || Array.isArray(sort)) return [];
  const { field, direction } = sort as { field?: unknown; direction?: unknown };
  if (typeof field !== "string" || field === "") {
    throw new TypeError("A sort needs a field name.");
  }
  return [["sort", direction === "desc" ? `-${field}` : field]];
}

/** The query string pairs of a list, the page first, then include, filters and sort. A call that
 *  sets none of the new options gives the two pairs it always gave. */
function listPairs(query: PublicListQuery | undefined): Pair[] | undefined {
  if (!query) return undefined;
  return [
    ["page", query.page],
    ["pageSize", query.pageSize],
    ...includePair(query.include),
    ...filterPairs(query.filter),
    ...sortPair(query.sort),
  ];
}

export function publicResource(transport: Transport, baseUrl: string): PublicResource {
  const base = trimTrailingSlashes(baseUrl);

  const orNull = async <T>(p: Promise<T>): Promise<T | null> => {
    try {
      return await p;
    } catch (e) {
      if (e instanceof BarakoError && e.status === 404) return null;
      throw e;
    }
  };

  return {
    list: async (type, query, opts) =>
      transport.request<Paged<PublicContent>>({
        method: "GET",
        path: `/api/public/${pathSegment(type)}`,
        query: listPairs(query),
        ...callOpts(opts),
      }),

    bySlug: async (type, slug, opts) => {
      const given = opts?.preview;
      if (given !== undefined && typeof given !== "string") {
        throw new TypeError("preview must be a string.");
      }
      // White space around a token is not part of it (a trailing newline from a file or an environment
      // variable), so the trimmed text is what is checked, sent and redacted, and a blank one is no token.
      const preview = given?.trim() || undefined;
      if (preview !== undefined && preview.length < MIN_PREVIEW_TOKEN_LENGTH) {
        throw new TypeError(
          `The preview token is too short to be a preview token: a token has at least ${MIN_PREVIEW_TOKEN_LENGTH} characters.`,
        );
      }
      return orNull(
        transport.request<PublicContent>({
          method: "GET",
          path: `/api/public/${pathSegment(type)}/${pathSegment(slug)}`,
          ...(preview
            ? {
                query: [["preview", preview]],
                noStore: true,
                // The text as given too, in case an error quotes the caller's own input.
                redact: preview === given ? [preview] : [preview, given as string],
              }
            : {}),
          ...callOpts(opts),
        }),
      );
    },

    menu: async (slug, opts) => {
      const content = await orNull(
        transport.request<PublicContent>({
          method: "GET",
          path: `/api/public/menu/${pathSegment(slug)}`,
          ...callOpts(opts),
        }),
      );
      if (!content) return null;
      const d = content.data ?? {};
      return {
        slug: content.slug ?? slug,
        name: typeof d.Name === "string" ? d.Name : "",
        items: toMenuItems(d.Items),
      };
    },

    fileUrl: (id) => `${base}/api/public/files/${pathSegment(id)}`,
  };
}
