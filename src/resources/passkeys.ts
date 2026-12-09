import { callOpts, type CallOptions } from "../http";
import type { Transport } from "../transport";
import type { TokenStore } from "../auth";
import { pathSegment } from "../path";
import type { AuthTokens, Paged, Passkey, PasskeyProof } from "../types";
import type {
  AssertionCredentialJson,
  CreationOptionsJson,
  RegistrationCredentialJson,
  RequestOptionsJson,
} from "../webauthn";
import { allPages } from "./all-pages";

/** The answer of a start call: `options` goes to `getPasskey` or `createPasskey` (or to
 *  `navigator.credentials` after `toRequestOptions` or `toCreationOptions`). A challenge works once
 *  and lives five minutes. */
export interface PasskeyStarted<O> {
  options: O;
  expiresAt: string;
}

export interface PasskeysResource {
  /** Start a passkey sign-in. Anonymous, names no user. Needs the tenant to allow `passkey`. */
  signInStart(tenant?: string, opts?: CallOptions): Promise<PasskeyStarted<RequestOptionsJson>>;
  /** Finish a passkey sign-in with the assertion from `getPasskey`. Stores the returned tokens. When
   *  the account has MFA the answer has `requiresMfa: true`, a `mfaChallengeToken` and
   *  `mfaMethods: ["totp"]` instead, and nothing is stored. Every refusal is a 400. */
  signInFinish(credential: AssertionCredentialJson, tenant?: string, opts?: CallOptions): Promise<AuthTokens>;

  /** Start registering a passkey for the signed-in user. Send `proof` (see `PasskeyProof`). Needs a
   *  person, not an API key. A 403 means the proof was missing or wrong, or the account is locked. */
  registerStart(proof?: PasskeyProof, opts?: CallOptions): Promise<PasskeyStarted<CreationOptionsJson>>;
  /** Finish registering with the credential from `createPasskey` and a name for it (up to 64
   *  characters). The user's other sessions end, and this one stays. */
  registerFinish(name: string, credential: RegistrationCredentialJson, opts?: CallOptions): Promise<Passkey>;
  /** The signed-in user's own passkeys in this tenant, newest first. */
  list(opts?: CallOptions): Promise<Passkey[]>;
  /** Remove one of the user's own passkeys. Same proof as adding one. Another user's passkey is a 404. */
  remove(id: string, proof?: PasskeyProof, opts?: CallOptions): Promise<void>;

  /** Start answering an MFA challenge with a passkey. `challengeToken` is the `mfaChallengeToken` a
   *  sign-in returned, and the answer's `mfaMethods` must hold `"passkey"`. */
  mfaStart(challengeToken: string, tenant?: string, opts?: CallOptions): Promise<PasskeyStarted<RequestOptionsJson>>;
  /** Finish the MFA challenge with the assertion from `getPasskey` and the same `challengeToken`.
   *  Stores the returned tokens. */
  mfaFinish(
    challengeToken: string,
    credential: AssertionCredentialJson,
    tenant?: string,
    opts?: CallOptions,
  ): Promise<AuthTokens>;
}

/** Headers for the proof: the step-up token travels as `X-Step-Up`, the password in the body. */
function proofHeaders(proof?: PasskeyProof): Record<string, string> | undefined {
  return proof?.stepUp ? { "X-Step-Up": proof.stepUp } : undefined;
}

function tenantHeaders(tenant?: string): Record<string, string> | undefined {
  return tenant ? { "X-Tenant": tenant } : undefined;
}

export function passkeysResource(transport: Transport, store: TokenStore): PasskeysResource {
  const keep = (tokens: AuthTokens) => {
    if (tokens?.token) store.set({ token: tokens.token, refreshToken: tokens.refreshToken });
    return tokens;
  };

  return {
    signInStart: (tenant, opts) =>
      transport.request<PasskeyStarted<RequestOptionsJson>>({
        method: "POST",
        path: "/api/auth/passkeys/sign-in/start",
        headers: tenantHeaders(tenant),
        noRetry: true,
        read: true, // stores only a challenge, so it takes the read timeout
        ...callOpts(opts),
      }),

    async signInFinish(credential, tenant, opts) {
      return keep(
        await transport.request<AuthTokens>({
          method: "POST",
          path: "/api/auth/passkeys/sign-in/finish",
          body: { credential },
          headers: tenantHeaders(tenant),
          noRetry: true,
          credentialed: true, // signs in
          readDeadline: true, // spends the challenge
          ...callOpts(opts),
        }),
      );
    },

    registerStart: (proof, opts) =>
      transport.request<PasskeyStarted<CreationOptionsJson>>({
        method: "POST",
        path: "/api/auth/passkeys/register/start",
        body: proof?.currentPassword ? { currentPassword: proof.currentPassword } : {},
        headers: proofHeaders(proof),
        credentialed: Boolean(proof?.currentPassword || proof?.stepUp),
        read: true,
        ...callOpts(opts),
      }),

    registerFinish: (name, credential, opts) =>
      transport.request<Passkey>({
        method: "POST",
        path: "/api/auth/passkeys/register/finish",
        body: { name, credential },
        readDeadline: true, // stores a key, so a timeout still says the outcome is unknown
        ...callOpts(opts),
      }),

    list: (opts) =>
      allPages((query) =>
        transport.request<Paged<Passkey>>({ method: "GET", path: "/api/auth/passkeys", query, ...callOpts(opts) }),
      ),

    remove: async (id, proof, opts) => {
      await transport.request<void>({
        method: "DELETE",
        path: `/api/auth/passkeys/${pathSegment(id)}`,
        body: proof?.currentPassword ? { currentPassword: proof.currentPassword } : undefined,
        headers: proofHeaders(proof),
        credentialed: Boolean(proof?.currentPassword || proof?.stepUp),
        ...callOpts(opts),
      });
    },

    mfaStart: (challengeToken, tenant, opts) =>
      transport.request<PasskeyStarted<RequestOptionsJson>>({
        method: "POST",
        path: "/api/auth/mfa/passkey/start",
        body: { challengeToken },
        headers: tenantHeaders(tenant),
        noRetry: true,
        credentialed: true, // carries the challenge token
        read: true,
        ...callOpts(opts),
      }),

    async mfaFinish(challengeToken, credential, tenant, opts) {
      return keep(
        await transport.request<AuthTokens>({
          method: "POST",
          path: "/api/auth/mfa/passkey/finish",
          body: { challengeToken, credential },
          headers: tenantHeaders(tenant),
          noRetry: true,
          credentialed: true,
          readDeadline: true,
          ...callOpts(opts),
        }),
      );
    },
  };
}
