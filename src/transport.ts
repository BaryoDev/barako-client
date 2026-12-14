import { trimTrailingSlashes } from "./path";
import type { Authenticator } from "./auth";
import { callOpts, fetchText, invalidJson, isRead, redactError, redactText, resolveTimeout, toError, type CallOptions, type HttpLimits, type TextResponse } from "./http";

/** One value in a query string. `undefined` leaves the parameter out. */
type QueryValue = string | number | boolean | undefined;

export interface RequestOptions extends CallOptions {
  method: string;
  path: string;
  /** A record sends one parameter per key. A list of pairs sends them in order and may repeat a key,
   *  which a record cannot. Keys and values are percent-encoded. `undefined` leaves a parameter out. */
  query?: Record<string, QueryValue> | ReadonlyArray<readonly [string, QueryValue]>;
  body?: unknown;
  /** Extra headers for this request (e.g. X-Tenant on login). */
  headers?: Record<string, string>;
  /** Skip auth recovery/retry (used by the auth endpoints themselves). */
  noRetry?: boolean;
  /** Count this request as a read for the timeout and the outcome note, whatever its method. For a
   *  request that saves nothing (a login, a dry run). */
  read?: boolean;
  /** Take the read timeout default, but keep the method's outcome note. For a request that may
   *  change state yet must not wait forever (the token refresh). Ignored when `read` is set. */
  readDeadline?: boolean;
  /** The body carries a credential (a login or a refresh). Checked against the plain http guard. */
  credentialed?: boolean;
  /** Ask fetch not to use or fill an HTTP cache for this request (`cache: "no-store"`). For a read
   *  that can return unpublished content. */
  noStore?: boolean;
  /** Strings that must not appear in an error from this request, in the message or in a string
   *  inside the body. Each is replaced by `***`, as sent and as percent-encoded, before the text is cut
   *  to its limit. For a secret that has to travel in the URL. A request with any also passes the plain http guard. */
  redact?: readonly string[];
}

/** The HTTP layer: builds requests, attaches auth + tenant headers, retries once after a recovered
 *  401, and turns non-2xx into a typed BarakoError. Uses the global fetch (Node 18+, browsers, edge)
 *  unless a custom one is supplied. Every request is bounded by a timeout and can be aborted. It
 *  never retries after a timeout or a network error. */
export class Transport {
  constructor(
    private readonly baseUrl: string,
    private readonly auth: Authenticator,
    private readonly fetchImpl: typeof fetch,
    private readonly limits: HttpLimits = { timeouts: { readMs: 0, writeMs: 0 } },
    private readonly guard: () => void = () => {},
  ) {
    this.baseUrl = trimTrailingSlashes(baseUrl);
  }

  async request<T>(opts: RequestOptions): Promise<T> {
    return (await this.requestWithHeaders<T>(opts)).body;
  }

  /** Same as request, but also returns the response headers (for ETag and the like). */
  async requestWithHeaders<T>(opts: RequestOptions): Promise<{ body: T; headers: Headers }> {
    if (!opts.redact?.length) return this.exchange<T>(opts);
    try {
      return await this.exchange<T>(opts);
    } catch (e) {
      throw redactError(e, opts.redact);
    }
  }

  private async exchange<T>(opts: RequestOptions): Promise<{ body: T; headers: Headers }> {
    let res = await this.send(opts);

    if (res.status === 401 && !opts.noRetry && (await this.auth.recover(callOpts(opts)))) {
      res = await this.send(opts); // retry once with the refreshed credential
    }

    // The text of an error is redacted before it is cut to its limit, and not after: a cut inside
    // a secret leaves a prefix that the redaction no longer finds. A JSON error is parsed first and
    // redacted as parsed (see `requestWithHeaders`), so a replacement cannot make it invalid JSON.
    const quoted = (text: string) => redactText(text, opts.redact);

    if (!res.ok) {
      throw toError(res, opts.redact);
    }

    // 204 and empty bodies deserialize to undefined.
    if (res.status === 204 || !res.text) return { body: undefined as T, headers: res.headers };
    let body: T;
    try {
      body = JSON.parse(res.text) as T;
    } catch {
      throw invalidJson(res.status, quoted(res.text));
    }
    return { body, headers: res.headers };
  }

  private async send(opts: RequestOptions): Promise<TextResponse> {
    // The path is appended to the base URL, so one that does not start with a single "/" could name
    // another host ("@h/x", ".h/x") or a protocol relative URL. Nothing here sends a credential first.
    if (typeof opts.path !== "string" || !opts.path.startsWith("/") || opts.path.startsWith("//")) {
      throw new TypeError(`Refusing to send to the path ${JSON.stringify(opts.path)}, which does not start with a single "/".`);
    }
    const url = this.baseUrl + opts.path + queryString(opts.query);
    const headers: Record<string, string> = {};

    const auth = this.auth.authHeader();
    if (auth) headers["Authorization"] = auth;
    const tenant = this.auth.tenantHeader();
    if (tenant) headers["X-Tenant"] = tenant;
    // Per-request headers win (e.g. X-Tenant on login before a token exists).
    Object.assign(headers, opts.headers);
    // Anything that carries a credential passes the plain http guard first, so no path skips it. A
    // request with a secret to redact carries one in its URL.
    if (opts.credentialed || opts.redact?.length || Object.keys(headers).some((k) => k.toLowerCase() === "authorization")) {
      this.guard();
    }

    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.body);
    }

    const read = opts.read ?? isRead(opts.method);
    const res = await fetchText(
      this.fetchImpl,
      url,
      {
        method: opts.method,
        headers,
        body,
        // A request with a secret in its URL must not follow a redirect that could carry it elsewhere.
        ...(opts.credentialed || opts.redact?.length ? { redirect: "error" as const } : {}),
        ...(opts.noStore ? { cache: "no-store" as const } : {}),
      },
      {
        signals: [this.limits.signal, opts.signal],
        timeoutMs: resolveTimeout(
          opts.timeoutMs,
          read || opts.readDeadline ? this.limits.timeouts.readMs : this.limits.timeouts.writeMs,
        ),
        read,
        redact: opts.redact,
      },
    );
    this.limits.onResponse?.(opts.path, res.headers);
    return res;
  }
}

function queryString(query?: RequestOptions["query"]): string {
  if (!query) return "";
  const entries: ReadonlyArray<readonly [string, QueryValue]> = Array.isArray(query)
    ? (query as ReadonlyArray<readonly [string, QueryValue]>)
    : Object.entries(query as Record<string, QueryValue>);
  const parts = entries
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return parts.length ? `?${parts.join("&")}` : "";
}
