import { trimTrailingSlashes } from "./path";
import {
  ApiKeyAuthenticator,
  JwtAuthenticator,
  memoryStore,
  type Authenticator,
  type TokenStore,
} from "./auth";
import { createContractMonitor, type ContractMismatch } from "./contract";
import { plainHttpGuard, resolveTimeouts, type HttpLimits, type Timeouts } from "./http";
import { Transport } from "./transport";
import type { Slice } from "./slice";
import { sliceRequest, slicer } from "./use";
import { resourcesApi, type ResourceDefinition, type ResourcesApi } from "./resources";
import { authResource, type AuthResource } from "./resources/auth";
import { passkeysResource, type PasskeysResource } from "./resources/passkeys";
import { usersResource, type UsersResource } from "./resources/users";
import { meResource, type MeResource } from "./resources/me";
import { contentsResource, type ContentsResource } from "./resources/contents";
import { contentTypesResource, type ContentTypesResource } from "./resources/content-types";
import { blocksResource, type BlocksResource } from "./resources/blocks";
import { pagesResource, type PagesResource } from "./resources/pages";
import { publicResource, type PublicResource } from "./resources/public";
import { configResource, type ConfigResource } from "./resources/config";

export interface ClientConfig {
  /** API base URL, e.g. https://playground.baryo.dev/barakocms-api */
  baseUrl: string;
  /** API-key auth: a `bcms_...` key. The server derives the tenant, so no login and no X-Tenant. */
  apiKey?: string;
  /** JWT auth: start with an existing access token (and optional refresh token) instead of logging in. */
  token?: string;
  refreshToken?: string;
  /** Force the X-Tenant for JWT auth (otherwise derived from the token's claim). Ignored for API keys. */
  tenant?: string;
  /** Where JWT tokens live between requests. Defaults to an in-memory store. Use browserStore() in a browser. */
  storage?: TokenStore;
  /** Custom fetch (for Node <18, tests, or interception). Defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Allow a credential (API key, token, or a login) over plain `http:` to a host that is not
   *  loopback. Off by default: `createClient` throws when a credential is configured, and a login or
   *  refresh throws before it sends. Set it only on a trusted network, such as a compose network that
   *  calls `http://api:8080`. Loopback (`localhost`, `127.x.x.x`, `[::1]`) and `https:` never need it. */
  allowInsecureHttp?: boolean;
  /** Timeouts in milliseconds, covering headers and body. Reads (GET, HEAD) default to 30000. Writes
   *  (every other method) default to 0, no limit. 0 turns one off. A request that runs out gets a
   *  BarakoError with code `timeout`. The token refresh counts as a read. */
  timeouts?: Timeouts;
  /** Aborts every request of this client when it fires. A request stopped this way gets a
   *  BarakoError with code `aborted`. */
  signal?: AbortSignal;
  /** Called once per surface (`admin`, `delivery`) when the API's contract version is outside the
   *  range this client supports. Without it the client logs one `console.warn`. It never changes
   *  the result of a request. */
  onContractMismatch?: (info: ContractMismatch) => void;
  /** Resources to add to the built in table the generic verbs read. A bad definition, or a name
   *  that is already built in, throws here, before any request. */
  resources?: ResourceDefinition[];
}

export interface BarakoClient {
  auth: AuthResource;
  /** Passkey sign-in, registration and management, and a passkey as an MFA second factor. The browser
   *  side is in `createPasskey`, `getPasskey` and the other WebAuthn helpers. */
  passkeys: PasskeysResource;
  /** User administration: an administrator lists and removes another user's passkeys. */
  users: UsersResource;
  me: MeResource;
  contents: ContentsResource;
  contentTypes: ContentTypesResource;
  blocks: BlocksResource;
  pages: PagesResource;
  /** Anonymous public delivery for a website frontend (no auth needed). */
  public: PublicResource;
  /** The resource table and `call`, the generic route caller behind `barako get`, `list`, `create`,
   *  `update` and `delete`. */
  resources: ResourcesApi;
  /** Export, plan and apply the tenant's configuration as one document. */
  config: ConfigResource;
  /**
   * Add a slice: typed methods for routes this client does not carry, one member of `client.api` for
   * each tag. It changes this client and returns it, typed with the slice's methods, so
   * `client.use(slice).api.tag.method()` and a separate `client.use(slice)` both work. Every call
   * goes through this client's own transport, so auth, the tenant header, timeouts, `signal` and the
   * contract check apply. A slice that is malformed, was used on this client before, or would replace
   * a member of `client.api` throws here, before any request, and changes nothing.
   */
  use<Api extends object>(slice: Slice<Api>): this & { readonly api: Api };
}

/** True when the URL parses and carries a user or password. A relative URL has neither. */
function hasCredentials(url: string): boolean {
  try {
    const u = new URL(url);
    return u.username !== "" || u.password !== "";
  } catch {
    return false;
  }
}

/** True when the store holds a token or a refresh token. A store that throws on read holds none yet. */
function heldCredential(store: TokenStore): boolean {
  try {
    const held = store.get();
    return Boolean(held.token || held.refreshToken);
  } catch {
    return false;
  }
}

/**
 * Create a barakoCMS client. Framework-agnostic; runs anywhere fetch does.
 *
 * ```ts
 * // machine caller: an API key
 * const cms = createClient({ baseUrl, apiKey: "bcms_..." });
 * const posts = await cms.contents.list({ contentType: "post" });
 *
 * // human app: log in, tokens refresh automatically
 * const cms = createClient({ baseUrl });
 * await cms.auth.login("user", "pass");
 * ```
 */
export function createClient(config: ClientConfig): BarakoClient {
  if (!config.baseUrl) throw new Error("createClient: baseUrl is required.");
  if (hasCredentials(config.baseUrl)) {
    throw new Error(
      "createClient: baseUrl must not contain a user or password. Use apiKey, or sign in with auth.login.",
    );
  }
  const baseUrl = trimTrailingSlashes(config.baseUrl);
  const fetchImpl = config.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("createClient: no global fetch here, pass config.fetch.");
  }

  const guard = plainHttpGuard(config.baseUrl, config.allowInsecureHttp);

  const timeouts = resolveTimeouts(config.timeouts);
  const limits: HttpLimits = {
    timeouts,
    signal: config.signal,
    onResponse: createContractMonitor(config.onContractMismatch),
  };

  const store =
    config.storage ?? memoryStore({ token: config.token, refreshToken: config.refreshToken });

  // A credential held now must not go out over plain http. A login later is checked when it is sent.
  // A store that cannot be read yet (the browser store during server rendering) is skipped here; every
  // request that carries a credential is checked again when it is sent.
  if (config.apiKey || heldCredential(store)) guard();

  const auth: Authenticator = config.apiKey
    ? new ApiKeyAuthenticator(config.apiKey)
    : new JwtAuthenticator(store, baseUrl, fetchImpl, config.tenant, limits, guard);

  const transport = new Transport(config.baseUrl, auth, fetchImpl, limits, guard);
  const resources = resourcesApi(transport, config.resources);

  // `use` returns the client it was called on, so it reads the object built below.
  const use = slicer(() => client, sliceRequest(transport));
  const client: BarakoClient = {
    auth: authResource(transport, store),
    passkeys: passkeysResource(transport, store),
    users: usersResource(transport),
    me: meResource(transport, store),
    contents: contentsResource(transport),
    contentTypes: contentTypesResource(transport),
    blocks: blocksResource(transport),
    pages: pagesResource(transport),
    public: publicResource(transport, config.baseUrl),
    resources,
    config: configResource(transport),
    use: use as BarakoClient["use"],
  };
  return client;
}
