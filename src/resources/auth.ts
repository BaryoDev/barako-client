import { callOpts, type CallOptions } from "../http";
import type { Transport } from "../transport";
import type { TokenStore } from "../auth";
import type { AuthTokens, EmailCodeRequested, MagicLinkRequested, SignInMethods, StepUpToken } from "../types";

export interface AuthResource {
  /** Sign in with a username and password. Optionally scope the token to a tenant (sent as X-Tenant).
   *  Stores the returned tokens. If the deployment requires device approval, the response has
   *  `requiresDeviceApproval: true` and no tokens; collect the emailed code and pass it, with the
   *  `approvalChallenge`, to `verifyEmailCode`. */
  login(username: string, password: string, tenant?: string, opts?: CallOptions): Promise<AuthTokens>;
  /** The sign-in methods this tenant offers (`password`, `email-code`, `magic-link`, `passkey`, and
   *  any a module adds), so a login screen can draw its choices. Anonymous. */
  methods(tenant?: string, opts?: CallOptions): Promise<SignInMethods>;
  /** Email a single-use sign-in link to `email`. The answer is the same whether or not the address
   *  is registered. The tenant must allow `magic-link`, or the call fails with 403. Pass the tenant
   *  the link is for: it can only be used there. */
  requestMagicLink(email: string, tenant?: string, opts?: CallOptions): Promise<MagicLinkRequested>;
  /** Spend the `token` from the link (the `token` query value of the emailed URL) and sign in. Stores
   *  the returned tokens. When the account has MFA the answer has `requiresMfa: true` and a
   *  `mfaChallengeToken` instead, and nothing is stored. A bad, used or expired link fails with 400.
   *  Pass the same tenant the link was requested for. */
  confirmMagicLink(token: string, tenant?: string, opts?: CallOptions): Promise<AuthTokens>;
  /** Email a sign-in code to `email`. The answer is the same whether or not the address is
   *  registered. The tenant must allow `otp` (the `email-code` method) and the instance needs a mail
   *  provider, or the call fails (403, or 503 with no provider). */
  requestEmailCode(email: string, tenant?: string, opts?: CallOptions): Promise<EmailCodeRequested>;
  /** Spend an emailed code, a sign-in code or the device approval code a login asked for, and sign
   *  in. Stores the returned tokens. For a device approval, pass the `approvalChallenge` the login
   *  returned: a tenant that does not allow sign-in codes spends the code only with it. When the
   *  account has MFA the answer has `requiresMfa` and nothing is stored. A wrong code fails with 400. */
  verifyEmailCode(
    email: string,
    code: string,
    approvalChallenge?: string,
    tenant?: string,
    opts?: CallOptions,
  ): Promise<AuthTokens>;
  /** Answer an MFA challenge with a code from the authenticator app or a recovery code.
   *  `challengeToken` is the `mfaChallengeToken` a sign-in returned. Stores the returned tokens.
   *  A wrong code fails with 400 and counts toward the account's lock (five wrong codes, 15 minutes).
   *  For a passkey as the second factor see `passkeys.mfaStart`. */
  verifyMfa(challengeToken: string, code: string, tenant?: string, opts?: CallOptions): Promise<AuthTokens>;
  /** Trade a code from the authenticator app (or a recovery code) for a short-lived step-up token,
   *  for the account with MFA that adds or removes a passkey. Signed in, MFA enrolled. */
  stepUp(code: string, opts?: CallOptions): Promise<StepUpToken>;
  /** Revoke the refresh token server-side and clear the local store. */
  logout(opts?: CallOptions): Promise<void>;
  /** Force a token refresh now. Normally automatic on a 401. */
  refresh(opts?: CallOptions): Promise<AuthTokens>;
  /** Whether an access token is currently held. */
  readonly isAuthenticated: boolean;
}

export function authResource(transport: Transport, store: TokenStore): AuthResource {
  return {
    get isAuthenticated() {
      return Boolean(store.get().token);
    },

    async login(username, password, tenant, opts) {
      const tokens = await transport.request<AuthTokens>({
        method: "POST",
        path: "/api/auth/login",
        body: { username, password },
        headers: tenant ? { "X-Tenant": tenant } : undefined,
        noRetry: true,
        credentialed: true, // carries the password
        read: true, // saves nothing, so it takes the read timeout
        ...callOpts(opts),
      });
      if (tokens?.token) store.set({ token: tokens.token, refreshToken: tokens.refreshToken });
      // Before 0.8 the type said `deviceApprovalRequired`, a name the server never sent. Fill it in
      // so code written against that name sees the answer.
      if (tokens?.requiresDeviceApproval && tokens.deviceApprovalRequired === undefined) {
        tokens.deviceApprovalRequired = true;
      }
      return tokens;
    },

    methods: (tenant, opts) =>
      transport.request<SignInMethods>({
        method: "GET",
        path: "/api/auth/methods",
        headers: tenant ? { "X-Tenant": tenant } : undefined,
        noRetry: true,
        ...callOpts(opts),
      }),

    requestMagicLink: (email, tenant, opts) =>
      transport.request<MagicLinkRequested>({
        method: "POST",
        path: "/api/auth/magic-link/request",
        body: { email },
        headers: tenant ? { "X-Tenant": tenant } : undefined,
        noRetry: true,
        readDeadline: true, // sends a mail, so a timeout still says the outcome is unknown
        ...callOpts(opts),
      }),

    requestEmailCode: (email, tenant, opts) =>
      transport.request<EmailCodeRequested>({
        method: "POST",
        path: "/api/auth/otp/request",
        body: { email },
        headers: tenant ? { "X-Tenant": tenant } : undefined,
        noRetry: true,
        readDeadline: true, // sends a mail, so a timeout still says the outcome is unknown
        ...callOpts(opts),
      }),

    async verifyEmailCode(email, code, approvalChallenge, tenant, opts) {
      const tokens = await transport.request<AuthTokens>({
        method: "POST",
        path: "/api/auth/otp/verify",
        body: { email, code, ...(approvalChallenge ? { approvalChallenge } : {}) },
        headers: tenant ? { "X-Tenant": tenant } : undefined,
        noRetry: true,
        credentialed: true, // carries the code
        readDeadline: true, // spends the code
        ...callOpts(opts),
      });
      if (tokens?.token) store.set({ token: tokens.token, refreshToken: tokens.refreshToken });
      return tokens;
    },

    async verifyMfa(challengeToken, code, tenant, opts) {
      const tokens = await transport.request<AuthTokens>({
        method: "POST",
        path: "/api/auth/mfa/verify",
        body: { challengeToken, code },
        headers: tenant ? { "X-Tenant": tenant } : undefined,
        noRetry: true,
        credentialed: true, // carries the challenge token and a code
        readDeadline: true,
        ...callOpts(opts),
      });
      if (tokens?.token) store.set({ token: tokens.token, refreshToken: tokens.refreshToken });
      return tokens;
    },

    async confirmMagicLink(token, tenant, opts) {
      const tokens = await transport.request<AuthTokens>({
        method: "POST",
        path: "/api/auth/magic-link/confirm",
        body: { token },
        headers: tenant ? { "X-Tenant": tenant } : undefined,
        noRetry: true,
        credentialed: true, // carries the link secret
        readDeadline: true, // spends the link
        ...callOpts(opts),
      });
      if (tokens?.token) store.set({ token: tokens.token, refreshToken: tokens.refreshToken });
      return tokens;
    },

    stepUp: (code, opts) =>
      transport.request<StepUpToken>({
        method: "POST",
        path: "/api/auth/mfa/step-up",
        body: { code },
        credentialed: true, // carries a one-time code
        read: true, // a wrong code counts toward the account's lock, but nothing is saved that a repeat would change
        ...callOpts(opts),
      }),

    async logout(opts) {
      const { refreshToken } = store.get();
      try {
        await transport.request<void>({
          method: "POST",
          path: "/api/auth/logout",
          body: refreshToken ? { refreshToken } : {},
          noRetry: true,
          credentialed: Boolean(refreshToken),
          read: true,
          ...callOpts(opts),
        });
      } finally {
        store.clear();
      }
    },

    async refresh(opts) {
      const { refreshToken } = store.get();
      if (!refreshToken) throw new Error("No refresh token available.");
      const tokens = await transport.request<AuthTokens>({
        method: "POST",
        path: "/api/auth/refresh",
        body: { refreshToken },
        noRetry: true,
        credentialed: true, // carries the refresh token
        // The read timeout, as the automatic refresh uses. Not `read: true`: the server may have
        // rotated the token, so a timed out refresh still says the outcome is unknown.
        readDeadline: true,
        ...callOpts(opts),
      });
      // A refresh always rotates, so the token just sent is used and cannot be kept.
      if (!tokens.refreshToken) {
        store.clear();
        throw new Error("The refresh returned no refresh token. Signed out.");
      }
      store.set({ token: tokens.token, refreshToken: tokens.refreshToken });
      return tokens;
    },
  };
}
