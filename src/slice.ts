import type { CallOptions } from "./http";

/** What a slice may ask the client to send. A slice gets no other way to reach the network, so it
 *  cannot set a header, skip the token refresh or take a credential: those stay with the base client. */
export interface SliceRequestOptions {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** The route as the document writes it, with `{name}` placeholders filled from `params`. */
  path: string;
  /** One value for each placeholder in `path`. Each is percent-encoded as a single path segment. */
  params?: Record<string, string | number>;
  /** Query parameters, a string, number or boolean each. `undefined` leaves one out and an array
   *  repeats the key, in order. Anything else is refused before the request. */
  query?: object;
  /** A JSON body. */
  body?: unknown;
  /** True when the request carries a secret (a password, a token, a stored credential). The client
   *  then refuses it over plain http to a host that is not loopback, unless `allowInsecureHttp` is
   *  set, and does not follow a redirect. It only ever makes a request stricter. */
  credentialed?: boolean;
  /** The caller's `signal` and `timeoutMs`. */
  opts?: CallOptions;
}

/** Sends one request through the client that used the slice: its auth, tenant header, timeouts,
 *  contract check and error type. Resolves with the parsed JSON body, or `undefined` for an empty one. */
export type SliceRequest = <T>(request: SliceRequestOptions) => Promise<T>;

/**
 * A set of typed methods the client does not carry itself, added with `client.use(slice)`. Each tag
 * becomes one member of `client.api`. The generator writes slices from an OpenAPI document, and
 * `use` accepts any object of this shape.
 */
export interface Slice<Api extends object = Record<string, object>> {
  /** Names the slice. A client takes each name once, so the same slice cannot be used twice. */
  readonly name: string;
  /** The barakoCMS module the slice's routes belong to, or `null` for core. */
  readonly module: string | null;
  /** One factory per tag. The tag is the name under `client.api`. */
  readonly tags: { readonly [Tag in keyof Api]: (request: SliceRequest) => Api[Tag] };
}
