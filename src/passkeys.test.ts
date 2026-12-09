import vm from "node:vm";
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  assertionToJson,
  base64UrlToBuffer,
  bufferToBase64Url,
  createClient,
  createPasskey,
  getPasskey,
  memoryStore,
  passkeysAvailable,
  registrationToJson,
  toCreationOptions,
  toRequestOptions,
  BarakoError,
} from "./index";

const BASE = "https://cms.test/barakocms-api";

function mockFetch(responses: Array<{ status?: number; body?: unknown; headers?: Record<string, string> }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let i = 0;
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses[Math.min(i, responses.length - 1)];
    i++;
    const status = r.status ?? 200;
    const payload = r.body !== undefined ? JSON.stringify(r.body) : "";
    return new Response(status === 204 || payload === "" ? null : payload, { status, headers: r.headers });
  }) as unknown as typeof fetch;
  return Object.assign(fn, { calls });
}

const hdr = (init: RequestInit, name: string) => (init.headers as Record<string, string>)?.[name];
const sent = (init: RequestInit) => JSON.parse(String(init.body));
const tokens = { token: "t1", expiry: "", refreshToken: "r1", refreshTokenExpiry: "" };
const cred = { id: "abc", rawId: "abc", type: "public-key" as const, response: { clientDataJSON: "x", authenticatorData: "y", signature: "z" }, clientExtensionResults: {} };

// --- magic link, methods, step-up ------------------------------------------

describe("sign-in methods and magic links", () => {
  it("lists the methods with the tenant header", async () => {
    const f = mockFetch([{ body: { methods: ["password", "magic-link", "passkey"] } }]);
    const cms = createClient({ baseUrl: BASE, fetch: f });
    expect(await cms.auth.methods("acme")).toEqual({ methods: ["password", "magic-link", "passkey"] });
    expect(f.calls[0].url).toBe(`${BASE}/api/auth/methods`);
    expect(f.calls[0].init.method).toBe("GET");
    expect(hdr(f.calls[0].init, "X-Tenant")).toBe("acme");
  });

  it("requests a link: POST, email in the body, tenant header, nothing stored", async () => {
    const f = mockFetch([{ body: { message: "If that email is registered, a sign-in link has been sent." } }]);
    const store = memoryStore();
    const cms = createClient({ baseUrl: BASE, fetch: f, storage: store });
    const res = await cms.auth.requestMagicLink("a@b.test", "acme");
    expect(res.message).toMatch(/sign-in link/);
    expect(f.calls[0].url).toBe(`${BASE}/api/auth/magic-link/request`);
    expect(f.calls[0].init.method).toBe("POST");
    expect(sent(f.calls[0].init)).toEqual({ email: "a@b.test" });
    expect(hdr(f.calls[0].init, "X-Tenant")).toBe("acme");
    expect(store.get()).toEqual({});
  });

  it("maps a tenant that refuses links to a 403 BarakoError", async () => {
    const f = mockFetch([{ status: 403, body: { message: "This tenant does not allow magic-link sign-in." } }]);
    const cms = createClient({ baseUrl: BASE, fetch: f });
    const err = await cms.auth.requestMagicLink("a@b.test").catch((e) => e);
    expect(err).toBeInstanceOf(BarakoError);
    expect(err.status).toBe(403);
    expect(err.message).toMatch(/does not allow magic-link/);
  });

  it("confirms a link and stores the tokens", async () => {
    const f = mockFetch([{ body: tokens }]);
    const store = memoryStore();
    const cms = createClient({ baseUrl: BASE, fetch: f, storage: store });
    await cms.auth.confirmMagicLink("id.secret", "acme");
    expect(f.calls[0].url).toBe(`${BASE}/api/auth/magic-link/confirm`);
    expect(f.calls[0].init.method).toBe("POST");
    expect(sent(f.calls[0].init)).toEqual({ token: "id.secret" });
    expect(hdr(f.calls[0].init, "X-Tenant")).toBe("acme");
    expect(store.get()).toEqual({ token: "t1", refreshToken: "r1" });
    expect(cms.auth.isAuthenticated).toBe(true);
  });

  it("returns the MFA challenge from a link and stores nothing", async () => {
    const challenge = { requiresMfa: true, mfaChallengeToken: "c", mfaMethods: ["totp", "passkey"], token: "", refreshToken: "" };
    const f = mockFetch([{ body: challenge }]);
    const store = memoryStore();
    const cms = createClient({ baseUrl: BASE, fetch: f, storage: store });
    const res = await cms.auth.confirmMagicLink("id.secret");
    expect(res.requiresMfa).toBe(true);
    expect(res.mfaChallengeToken).toBe("c");
    expect(res.mfaMethods).toEqual(["totp", "passkey"]);
    expect(store.get()).toEqual({});
  });

  it("maps a bad link to a 400 and does not refresh", async () => {
    const f = mockFetch([{ status: 400, body: { message: "Invalid or expired link." } }]);
    const cms = createClient({ baseUrl: BASE, fetch: f });
    await expect(cms.auth.confirmMagicLink("nope")).rejects.toMatchObject({ status: 400, message: "Invalid or expired link." });
    expect(f.calls).toHaveLength(1);
  });

  it("trades an MFA code for a step-up token", async () => {
    const f = mockFetch([{ body: { stepUpToken: "s", expiresAt: "later" } }]);
    const cms = createClient({ baseUrl: BASE, fetch: f, token: "jwt" });
    expect(await cms.auth.stepUp("123456")).toEqual({ stepUpToken: "s", expiresAt: "later" });
    expect(f.calls[0].url).toBe(`${BASE}/api/auth/mfa/step-up`);
    expect(f.calls[0].init.method).toBe("POST");
    expect(sent(f.calls[0].init)).toEqual({ code: "123456" });
    expect(hdr(f.calls[0].init, "Authorization")).toBe("Bearer jwt");
  });
});

describe("email codes and the TOTP second factor", () => {
  it("requests a code with the tenant header and stores nothing", async () => {
    const f = mockFetch([{ body: { message: "If that email is registered, a code has been sent." } }]);
    const store = memoryStore();
    const cms = createClient({ baseUrl: BASE, fetch: f, storage: store });
    expect((await cms.auth.requestEmailCode("a@b.test", "acme")).message).toMatch(/code/);
    expect(f.calls[0].url).toBe(`${BASE}/api/auth/otp/request`);
    expect(f.calls[0].init.method).toBe("POST");
    expect(sent(f.calls[0].init)).toEqual({ email: "a@b.test" });
    expect(hdr(f.calls[0].init, "X-Tenant")).toBe("acme");
    expect(store.get()).toEqual({});
  });

  it("maps a tenant that refuses codes to 403 and no mail provider to 503", async () => {
    const f = mockFetch([{ status: 403, body: { message: "no" } }, { status: 503, body: { message: "no mail" } }]);
    const cms = createClient({ baseUrl: BASE, fetch: f });
    await expect(cms.auth.requestEmailCode("a@b.test")).rejects.toMatchObject({ status: 403 });
    await expect(cms.auth.requestEmailCode("a@b.test")).rejects.toMatchObject({ status: 503 });
  });

  it("verifies a code and stores the tokens", async () => {
    const f = mockFetch([{ body: tokens }]);
    const store = memoryStore();
    const cms = createClient({ baseUrl: BASE, fetch: f, storage: store });
    await cms.auth.verifyEmailCode("a@b.test", "123456", undefined, "acme");
    expect(f.calls[0].url).toBe(`${BASE}/api/auth/otp/verify`);
    expect(f.calls[0].init.method).toBe("POST");
    expect(sent(f.calls[0].init)).toEqual({ email: "a@b.test", code: "123456" });
    expect(hdr(f.calls[0].init, "X-Tenant")).toBe("acme");
    expect(store.get()).toEqual({ token: "t1", refreshToken: "r1" });
  });

  it("sends the approval challenge of a device approval", async () => {
    const f = mockFetch([{ body: tokens }]);
    const cms = createClient({ baseUrl: BASE, fetch: f });
    await cms.auth.verifyEmailCode("a@b.test", "123456", "chal");
    expect(sent(f.calls[0].init)).toEqual({ email: "a@b.test", code: "123456", approvalChallenge: "chal" });
  });

  it("returns the MFA challenge from a code and stores nothing; a wrong code is a 400", async () => {
    const f = mockFetch([
      { body: { requiresMfa: true, mfaChallengeToken: "c", mfaMethods: ["totp"], token: "", refreshToken: "" } },
      { status: 400, body: { message: "Invalid or expired code." } },
    ]);
    const store = memoryStore();
    const cms = createClient({ baseUrl: BASE, fetch: f, storage: store });
    expect((await cms.auth.verifyEmailCode("a@b.test", "1")).requiresMfa).toBe(true);
    expect(store.get()).toEqual({});
    await expect(cms.auth.verifyEmailCode("a@b.test", "2")).rejects.toMatchObject({ status: 400 });
  });

  it("answers an MFA challenge with a code and stores the tokens", async () => {
    const f = mockFetch([{ body: tokens }]);
    const store = memoryStore();
    const cms = createClient({ baseUrl: BASE, fetch: f, storage: store });
    await cms.auth.verifyMfa("chal", "123456", "acme");
    expect(f.calls[0].url).toBe(`${BASE}/api/auth/mfa/verify`);
    expect(f.calls[0].init.method).toBe("POST");
    expect(sent(f.calls[0].init)).toEqual({ challengeToken: "chal", code: "123456" });
    expect(hdr(f.calls[0].init, "X-Tenant")).toBe("acme");
    expect(store.get()).toEqual({ token: "t1", refreshToken: "r1" });
  });

  it("maps a wrong code or an expired challenge to a 400 and stores nothing", async () => {
    const f = mockFetch([{ status: 400, body: { message: "Invalid code." } }]);
    const store = memoryStore();
    const cms = createClient({ baseUrl: BASE, fetch: f, storage: store });
    await expect(cms.auth.verifyMfa("chal", "000000")).rejects.toMatchObject({ status: 400, message: "Invalid code." });
    expect(store.get()).toEqual({});
  });
});

describe("device approval on login", () => {
  const approval = {
    requiresDeviceApproval: true,
    message: "Check your email.",
    email: "a@b.test",
    approvalChallenge: "chal",
    token: "",
    refreshToken: "",
  };

  it("types the fields the server sends, stores nothing, and keeps the old name working", async () => {
    const f = mockFetch([{ body: approval }]);
    const store = memoryStore();
    const cms = createClient({ baseUrl: BASE, fetch: f, storage: store });
    const res = await cms.auth.login("u", "p");
    expect(res.requiresDeviceApproval).toBe(true);
    expect(res.approvalChallenge).toBe("chal");
    expect(res.email).toBe("a@b.test");
    expect(res.deviceApprovalRequired).toBe(true);
    expect(store.get()).toEqual({});
  });

  it("leaves the old name unset on a normal login", async () => {
    const f = mockFetch([{ body: tokens }]);
    const cms = createClient({ baseUrl: BASE, fetch: f });
    expect((await cms.auth.login("u", "p")).deviceApprovalRequired).toBeUndefined();
  });

  it("completes with the emailed code and the challenge", async () => {
    const f = mockFetch([{ body: approval }, { body: tokens }]);
    const store = memoryStore();
    const cms = createClient({ baseUrl: BASE, fetch: f, storage: store });
    const a = await cms.auth.login("u", "p");
    await cms.auth.verifyEmailCode(a.email!, "123456", a.approvalChallenge);
    expect(sent(f.calls[1].init)).toEqual({ email: "a@b.test", code: "123456", approvalChallenge: "chal" });
    expect(store.get()).toEqual({ token: "t1", refreshToken: "r1" });
  });
});

// --- passkeys ---------------------------------------------------------------

describe("passkey sign-in", () => {
  it("starts with POST, no body, the tenant header and no token", async () => {
    const f = mockFetch([{ body: { options: { challenge: "Y2g" }, expiresAt: "later" } }]);
    const cms = createClient({ baseUrl: BASE, fetch: f });
    const res = await cms.passkeys.signInStart("acme");
    expect(res.options.challenge).toBe("Y2g");
    expect(f.calls[0].url).toBe(`${BASE}/api/auth/passkeys/sign-in/start`);
    expect(f.calls[0].init.method).toBe("POST");
    expect(f.calls[0].init.body).toBeUndefined();
    expect(hdr(f.calls[0].init, "X-Tenant")).toBe("acme");
  });

  it("finishes with the credential and stores the tokens", async () => {
    const f = mockFetch([{ body: tokens }]);
    const store = memoryStore();
    const cms = createClient({ baseUrl: BASE, fetch: f, storage: store });
    await cms.passkeys.signInFinish(cred, "acme");
    expect(f.calls[0].url).toBe(`${BASE}/api/auth/passkeys/sign-in/finish`);
    expect(sent(f.calls[0].init)).toEqual({ credential: cred });
    expect(hdr(f.calls[0].init, "X-Tenant")).toBe("acme");
    expect(store.get()).toEqual({ token: "t1", refreshToken: "r1" });
  });

  it("stores the limited token of an account that must enrol in MFA", async () => {
    const f = mockFetch([{ body: { ...tokens, mfaEnrollmentRequired: true } }]);
    const store = memoryStore();
    const cms = createClient({ baseUrl: BASE, fetch: f, storage: store });
    const res = await cms.passkeys.signInFinish(cred);
    expect(res.mfaEnrollmentRequired).toBe(true);
    expect(store.get()).toEqual({ token: "t1", refreshToken: "r1" });
  });

  it("returns the MFA challenge, totp only, and stores nothing", async () => {
    const f = mockFetch([{ body: { requiresMfa: true, mfaChallengeToken: "c", mfaMethods: ["totp"], token: "", refreshToken: "" } }]);
    const store = memoryStore();
    const cms = createClient({ baseUrl: BASE, fetch: f, storage: store });
    const res = await cms.passkeys.signInFinish(cred);
    expect(res).toMatchObject({ requiresMfa: true, mfaChallengeToken: "c", mfaMethods: ["totp"] });
    expect(store.get()).toEqual({});
  });

  it("maps a refused passkey to 400 and a tenant that does not allow passkeys to 403", async () => {
    const f = mockFetch([
      { status: 400, body: { message: "The passkey could not be verified." } },
      { status: 403, body: { message: "This tenant does not allow passkey sign-in." } },
    ]);
    const cms = createClient({ baseUrl: BASE, fetch: f });
    await expect(cms.passkeys.signInFinish(cred)).rejects.toMatchObject({ status: 400, isValidation: true });
    await expect(cms.passkeys.signInStart()).rejects.toMatchObject({ status: 403, isForbidden: true });
  });
});

describe("passkey registration and management", () => {
  it("starts with the password in the body", async () => {
    const f = mockFetch([{ body: { options: { challenge: "Y2g", user: { id: "dQ" } }, expiresAt: "later" } }]);
    const cms = createClient({ baseUrl: BASE, fetch: f, token: "jwt" });
    await cms.passkeys.registerStart({ currentPassword: "pw" });
    expect(f.calls[0].url).toBe(`${BASE}/api/auth/passkeys/register/start`);
    expect(f.calls[0].init.method).toBe("POST");
    expect(sent(f.calls[0].init)).toEqual({ currentPassword: "pw" });
    expect(hdr(f.calls[0].init, "Authorization")).toBe("Bearer jwt");
    expect(hdr(f.calls[0].init, "X-Step-Up")).toBeUndefined();
  });

  it("starts with a step-up token in X-Step-Up and no password", async () => {
    const f = mockFetch([{ body: { options: {}, expiresAt: "later" } }]);
    const cms = createClient({ baseUrl: BASE, fetch: f, token: "jwt" });
    await cms.passkeys.registerStart({ stepUp: "s" });
    expect(hdr(f.calls[0].init, "X-Step-Up")).toBe("s");
    expect(sent(f.calls[0].init)).toEqual({});
  });

  it("starts with no proof for an account that signed in a moment ago", async () => {
    const f = mockFetch([{ body: { options: {}, expiresAt: "later" } }]);
    const cms = createClient({ baseUrl: BASE, fetch: f, token: "jwt" });
    await cms.passkeys.registerStart();
    expect(sent(f.calls[0].init)).toEqual({});
  });

  it("uses the tenant from the token claim", async () => {
    const claims = btoa(JSON.stringify({ tenant: "acme" })).replace(/=+$/, "");
    const f = mockFetch([{ body: { options: {}, expiresAt: "later" } }]);
    const cms = createClient({ baseUrl: BASE, fetch: f, token: `h.${claims}.s` });
    await cms.passkeys.registerStart();
    expect(hdr(f.calls[0].init, "X-Tenant")).toBe("acme");
  });

  it("finishes with a name and the credential, and returns the passkey", async () => {
    const passkey = { id: "p1", name: "work laptop", createdAt: "now", lastUsedAt: null, transports: ["internal"] };
    const f = mockFetch([{ status: 201, body: passkey }]);
    const cms = createClient({ baseUrl: BASE, fetch: f, token: "jwt" });
    const reg = { ...cred, response: { clientDataJSON: "x", attestationObject: "y" } };
    expect(await cms.passkeys.registerFinish("work laptop", reg)).toEqual(passkey);
    expect(f.calls[0].url).toBe(`${BASE}/api/auth/passkeys/register/finish`);
    expect(sent(f.calls[0].init)).toEqual({ name: "work laptop", credential: reg });
  });

  it("lists every page", async () => {
    const item = (id: string) => ({ id, name: id, createdAt: "", lastUsedAt: null, transports: [] });
    const f = mockFetch([
      { body: { items: [item("a")], page: 1, pageSize: 100, totalItems: 2, totalPages: 1, hasNextPage: false, hasPreviousPage: false } },
    ]);
    const cms = createClient({ baseUrl: BASE, fetch: f, token: "jwt" });
    expect(await cms.passkeys.list()).toHaveLength(1);
    expect(f.calls[0].url).toBe(`${BASE}/api/auth/passkeys?page=1&pageSize=100`);
    expect(f.calls[0].init.method).toBe("GET");
  });

  it("removes with DELETE, the id encoded, and the proof", async () => {
    const f = mockFetch([{ status: 204 }, { status: 204 }]);
    const cms = createClient({ baseUrl: BASE, fetch: f, token: "jwt" });
    await cms.passkeys.remove("p/1", { currentPassword: "pw" });
    await cms.passkeys.remove("p2", { stepUp: "s" });
    expect(f.calls[0].url).toBe(`${BASE}/api/auth/passkeys/p%2F1`);
    expect(f.calls[0].init.method).toBe("DELETE");
    expect(sent(f.calls[0].init)).toEqual({ currentPassword: "pw" });
    expect(f.calls[1].url).toBe(`${BASE}/api/auth/passkeys/p2`);
    expect(f.calls[1].init.method).toBe("DELETE");
    expect(f.calls[1].init.body).toBeUndefined();
    expect(hdr(f.calls[1].init, "X-Step-Up")).toBe("s");
  });

  it("tells a missing step-up from a wrong password", async () => {
    const f = mockFetch([
      { status: 403, body: { message: "Confirm with your authenticator code." }, headers: { "X-Step-Up-Required": "true" } },
      { status: 403, body: { message: "The password is wrong." } },
      { status: 403, body: { message: "x" }, headers: { "X-Step-Up-Required": "false" } },
    ]);
    const cms = createClient({ baseUrl: BASE, fetch: f, token: "jwt" });
    const needs = await cms.passkeys.registerStart().catch((e) => e);
    const wrong = await cms.passkeys.registerStart({ currentPassword: "no" }).catch((e) => e);
    const off = await cms.passkeys.remove("p1").catch((e) => e);
    expect(needs.stepUpRequired).toBe(true);
    expect(needs).toMatchObject({ status: 403, message: "Confirm with your authenticator code.", isForbidden: true });
    expect(wrong.stepUpRequired).toBeUndefined();
    expect(off.stepUpRequired).toBeUndefined();
    expect(wrong.status).toBe(403);
  });

  it("refuses an empty or dot id before any request", async () => {
    const f = mockFetch([{ status: 204 }]);
    const cms = createClient({ baseUrl: BASE, fetch: f, token: "jwt" });
    for (const bad of ["", ".", ".."]) await expect(cms.passkeys.remove(bad)).rejects.toThrow(/path segment/);
    expect(f.calls).toHaveLength(0);
  });

  it("maps 403 (proof), 404 (not yours) and 409 (limit) to a BarakoError", async () => {
    const f = mockFetch([
      { status: 403, body: { message: "Enter your current password." } },
      { status: 404, body: {} },
      { status: 409, body: { message: "A user can hold 20 passkeys. Delete one first." } },
    ]);
    const cms = createClient({ baseUrl: BASE, fetch: f, token: "jwt" });
    await expect(cms.passkeys.registerStart()).rejects.toMatchObject({ status: 403 });
    await expect(cms.passkeys.remove("p1")).rejects.toMatchObject({ status: 404, isNotFound: true });
    await expect(cms.passkeys.registerFinish("x", cred as never)).rejects.toMatchObject({ status: 409 });
  });

  it("refreshes once on a 401 and retries, like other signed-in calls", async () => {
    const f = mockFetch([
      { status: 401, body: {} },
      { body: { token: "t2", expiry: "", refreshToken: "r2", refreshTokenExpiry: "" } },
      { body: { options: {}, expiresAt: "later" } },
    ]);
    const cms = createClient({ baseUrl: BASE, fetch: f, token: "jwt", refreshToken: "r1" });
    await cms.passkeys.registerStart({ currentPassword: "pw" });
    expect(f.calls.map((c) => c.url)).toEqual([
      `${BASE}/api/auth/passkeys/register/start`,
      `${BASE}/api/auth/refresh`,
      `${BASE}/api/auth/passkeys/register/start`,
    ]);
    expect(hdr(f.calls[2].init, "Authorization")).toBe("Bearer t2");
    expect(sent(f.calls[2].init)).toEqual({ currentPassword: "pw" });
  });
});

describe("administrator passkey calls", () => {
  const USER = "11111111-2222-3333-4444-555555555555";
  const row = (id: string, tenant: string) => ({ id, name: id, tenant, createdAt: "now", lastUsedAt: null, transports: ["usb"] });

  it("lists a user's passkeys in every tenant, with the tenant header", async () => {
    const page = { page: 1, pageSize: 100, totalItems: 2, totalPages: 1, hasNextPage: false, hasPreviousPage: false };
    const f = mockFetch([{ body: { ...page, items: [row("a", "acme"), row("b", "beta")] } }]);
    const cms = createClient({ baseUrl: BASE, fetch: f, token: "jwt", tenant: "acme" });
    const list = await cms.users.listPasskeys(USER);
    expect(list.map((p) => p.tenant)).toEqual(["acme", "beta"]);
    expect(f.calls[0].url).toBe(`${BASE}/api/users/${USER}/passkeys?page=1&pageSize=100`);
    expect(f.calls[0].init.method).toBe("GET");
    expect(hdr(f.calls[0].init, "X-Tenant")).toBe("acme");
  });

  it("reads every page of the list", async () => {
    const full = Array.from({ length: 100 }, (_, i) => row(`p${i}`, "acme"));
    const base = { page: 1, pageSize: 100, totalItems: 101, totalPages: 2, hasPreviousPage: false };
    const f = mockFetch([
      { body: { ...base, items: full, hasNextPage: true } },
      { body: { ...base, page: 2, items: [row("last", "beta")], hasNextPage: false } },
    ]);
    const cms = createClient({ baseUrl: BASE, fetch: f, token: "jwt" });
    expect(await cms.users.listPasskeys(USER)).toHaveLength(101);
    expect(f.calls[1].url).toBe(`${BASE}/api/users/${USER}/passkeys?page=2&pageSize=100`);
  });

  it("removes one with DELETE, both ids encoded, the reason in the body and the tenant header", async () => {
    const f = mockFetch([{ status: 204 }]);
    const cms = createClient({ baseUrl: BASE, fetch: f, token: "jwt", tenant: "acme" });
    await cms.users.removePasskey("u/1", "p 2", "lost phone");
    expect(f.calls[0].url).toBe(`${BASE}/api/users/u%2F1/passkeys/p%202`);
    expect(f.calls[0].init.method).toBe("DELETE");
    expect(sent(f.calls[0].init)).toEqual({ reason: "lost phone" });
    expect(hdr(f.calls[0].init, "X-Tenant")).toBe("acme");
  });

  it("removes all and returns the count, also when it is zero", async () => {
    const f = mockFetch([{ body: { removed: 3 } }, { body: { removed: 0 } }]);
    const cms = createClient({ baseUrl: BASE, fetch: f, token: "jwt", tenant: "acme" });
    expect(await cms.users.removePasskeys(USER, "lost phone")).toEqual({ removed: 3 });
    expect(f.calls[0].url).toBe(`${BASE}/api/users/${USER}/passkeys`);
    expect(f.calls[0].init.method).toBe("DELETE");
    expect(sent(f.calls[0].init)).toEqual({ reason: "lost phone" });
    expect(hdr(f.calls[0].init, "X-Tenant")).toBe("acme");
    expect(await cms.users.removePasskeys(USER, "again")).toEqual({ removed: 0 });
  });

  it("refuses a blank reason or an empty id before any request", async () => {
    const f = mockFetch([{ status: 204 }]);
    const cms = createClient({ baseUrl: BASE, fetch: f, token: "jwt" });
    for (const bad of ["", "  "]) {
      await expect(cms.users.removePasskey(USER, "p1", bad)).rejects.toThrow(/reason is required/);
      await expect(cms.users.removePasskeys(USER, bad)).rejects.toThrow(/reason is required/);
    }
    await expect(cms.users.listPasskeys("")).rejects.toThrow(/path segment/);
    await expect(cms.users.removePasskey(USER, "..", "r")).rejects.toThrow(/path segment/);
    expect(f.calls).toHaveLength(0);
  });

  it("maps a refused call to a BarakoError (403, 404, 400)", async () => {
    const f = mockFetch([
      { status: 403, body: { message: "Only a SuperAdmin can change a platform user." } },
      { status: 404, body: {} },
      { status: 400, body: { message: "Remove your own passkeys at /api/auth/passkeys." } },
    ]);
    const cms = createClient({ baseUrl: BASE, fetch: f, token: "jwt" });
    await expect(cms.users.listPasskeys(USER)).rejects.toMatchObject({ status: 403, isForbidden: true });
    await expect(cms.users.removePasskey(USER, "p1", "r")).rejects.toMatchObject({ status: 404, isNotFound: true });
    const err = await cms.users.removePasskeys(USER, "r").catch((e) => e);
    expect(err).toBeInstanceOf(BarakoError);
    expect(err.status).toBe(400);
  });
});

describe("passkey as a second factor", () => {
  it("starts with the challenge token and the tenant header", async () => {
    const f = mockFetch([{ body: { options: { challenge: "Y2g", allowCredentials: [] }, expiresAt: "later" } }]);
    const cms = createClient({ baseUrl: BASE, fetch: f });
    await cms.passkeys.mfaStart("chal", "acme");
    expect(f.calls[0].url).toBe(`${BASE}/api/auth/mfa/passkey/start`);
    expect(f.calls[0].init.method).toBe("POST");
    expect(sent(f.calls[0].init)).toEqual({ challengeToken: "chal" });
    expect(hdr(f.calls[0].init, "X-Tenant")).toBe("acme");
  });

  it("finishes with the same token and the credential, and stores the tokens", async () => {
    const f = mockFetch([{ body: tokens }]);
    const store = memoryStore();
    const cms = createClient({ baseUrl: BASE, fetch: f, storage: store });
    await cms.passkeys.mfaFinish("chal", cred, "acme");
    expect(f.calls[0].url).toBe(`${BASE}/api/auth/mfa/passkey/finish`);
    expect(sent(f.calls[0].init)).toEqual({ challengeToken: "chal", credential: cred });
    expect(hdr(f.calls[0].init, "X-Tenant")).toBe("acme");
    expect(store.get()).toEqual({ token: "t1", refreshToken: "r1" });
  });

  it("maps a refused challenge to 400 and stores nothing", async () => {
    const f = mockFetch([{ status: 400, body: { message: "The passkey could not be verified." } }]);
    const store = memoryStore();
    const cms = createClient({ baseUrl: BASE, fetch: f, storage: store });
    await expect(cms.passkeys.mfaFinish("chal", cred)).rejects.toMatchObject({ status: 400 });
    expect(store.get()).toEqual({});
  });

  it("refuses to send a challenge token over plain http to a remote host", async () => {
    const f = mockFetch([{ body: {} }]);
    const cms = createClient({ baseUrl: "http://cms.test", fetch: f });
    await expect(cms.passkeys.mfaStart("chal")).rejects.toThrow(/http/i);
    expect(f.calls).toHaveLength(0);
  });
});

// --- WebAuthn glue ----------------------------------------------------------

const bytes = (b: ArrayBuffer) => Array.from(new Uint8Array(b));

describe("base64url", () => {
  it("refuses a long run of padding that is not at the end, in linear time", () => {
    expect(() => base64UrlToBuffer("=".repeat(200_000) + "A")).toThrow("Not a base64url string.");
    expect(bytes(base64UrlToBuffer("AQID" + "=".repeat(200_000)))).toEqual([1, 2, 3]);
  });

  it("round trips every byte value", () => {
    const all = new Uint8Array(256).map((_, i) => i);
    const text = bufferToBase64Url(all);
    expect(bytes(base64UrlToBuffer(text))).toEqual(Array.from(all));
  });

  it("uses the URL-safe alphabet and no padding", () => {
    // 0xfb 0xff 0xfe is "+//+" in standard base64.
    expect(bufferToBase64Url(new Uint8Array([0xfb, 0xff, 0xfe]))).toBe("-__-");
    expect(bufferToBase64Url(new Uint8Array([1]))).toBe("AQ");
    expect(bufferToBase64Url(new Uint8Array([1, 2]))).toBe("AQI");
    expect(bufferToBase64Url(new Uint8Array([]))).toBe("");
  });

  it("decodes with or without padding", () => {
    expect(bytes(base64UrlToBuffer("AQ"))).toEqual([1]);
    expect(bytes(base64UrlToBuffer("AQ=="))).toEqual([1]);
    expect(bytes(base64UrlToBuffer("AQI"))).toEqual([1, 2]);
    expect(bytes(base64UrlToBuffer("AQI="))).toEqual([1, 2]);
    expect(bytes(base64UrlToBuffer("-__-"))).toEqual([0xfb, 0xff, 0xfe]);
    expect(bytes(base64UrlToBuffer(""))).toEqual([]);
  });

  it("rejects standard-alphabet characters and an impossible length", () => {
    expect(() => base64UrlToBuffer("a+b/")).toThrow(/base64url/);
    expect(() => base64UrlToBuffer("a b")).toThrow(/base64url/);
    expect(() => base64UrlToBuffer("A")).toThrow(/base64url/);
  });

  it("encodes a buffer from another realm", () => {
    const foreign = vm.runInNewContext("new Uint8Array([1, 2]).buffer") as ArrayBuffer;
    expect(foreign instanceof ArrayBuffer).toBe(false);
    expect(bufferToBase64Url(foreign)).toBe("AQI");
    const view = vm.runInNewContext("new Uint8Array([9, 1, 2])") as Uint8Array;
    expect(bufferToBase64Url(view.subarray(1))).toBe("AQI");
  });

  it("encodes a view at its own offset and a large buffer", () => {
    const backing = new Uint8Array([9, 9, 1, 2, 9]);
    expect(bufferToBase64Url(backing.subarray(2, 4))).toBe("AQI");
    const big = new Uint8Array(100_000).fill(7);
    expect(bytes(base64UrlToBuffer(bufferToBase64Url(big)))).toEqual(Array.from(big));
  });
});

describe("options to browser types", () => {
  it("decodes the creation options and leaves the rest alone", () => {
    const out = toCreationOptions({
      rp: { id: "cms.test", name: "Cms" },
      user: { id: "AQI", name: "ann", displayName: "Ann" },
      challenge: "-__-",
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      excludeCredentials: [{ id: "AQ", type: "public-key", transports: ["internal"] }],
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      attestation: "none",
    });
    expect(bytes(out.challenge as ArrayBuffer)).toEqual([0xfb, 0xff, 0xfe]);
    expect(bytes(out.user.id as ArrayBuffer)).toEqual([1, 2]);
    expect(out.user.name).toBe("ann");
    expect(out.rp).toEqual({ id: "cms.test", name: "Cms" });
    expect(bytes(out.excludeCredentials![0].id as ArrayBuffer)).toEqual([1]);
    expect(out.excludeCredentials![0].transports).toEqual(["internal"]);
    expect(out.authenticatorSelection).toEqual({ residentKey: "required", userVerification: "required" });
    expect(out.attestation).toBe("none");
  });

  it("decodes the request options, with and without allowCredentials", () => {
    const open = toRequestOptions({ challenge: "AQ", rpId: "cms.test", userVerification: "required" });
    expect(bytes(open.challenge as ArrayBuffer)).toEqual([1]);
    expect("allowCredentials" in open).toBe(false);
    const own = toRequestOptions({ challenge: "AQ", allowCredentials: [{ id: "AQI", type: "public-key" }] });
    expect(bytes(own.allowCredentials![0].id as ArrayBuffer)).toEqual([1, 2]);
  });
});

function fakeCredential(response: object, extra: object = {}) {
  return {
    id: "AQI",
    rawId: new Uint8Array([1, 2]).buffer,
    type: "public-key",
    response,
    getClientExtensionResults: () => ({}),
    ...extra,
  } as unknown as PublicKeyCredential;
}

describe("credential to JSON", () => {
  it("writes a registration the way the server reads it", () => {
    const json = registrationToJson(
      fakeCredential(
        {
          clientDataJSON: new Uint8Array([3]).buffer,
          attestationObject: new Uint8Array([4, 5]).buffer,
          getTransports: () => ["internal", "hybrid"],
        },
        { authenticatorAttachment: "platform" },
      ),
    );
    expect(json).toEqual({
      id: "AQI",
      rawId: "AQI",
      type: "public-key",
      authenticatorAttachment: "platform",
      response: { clientDataJSON: "Aw", attestationObject: "BAU", transports: ["internal", "hybrid"] },
      clientExtensionResults: {},
    });
  });

  it("leaves transports out when the browser has none to give", () => {
    const json = registrationToJson(
      fakeCredential({ clientDataJSON: new Uint8Array([3]).buffer, attestationObject: new Uint8Array([4]).buffer }),
    );
    expect(json.response).toEqual({ clientDataJSON: "Aw", attestationObject: "BA" });
    expect("authenticatorAttachment" in json).toBe(false);
  });

  it("keeps only the transports the server accepts", () => {
    const json = registrationToJson(
      fakeCredential({
        clientDataJSON: new Uint8Array([3]).buffer,
        attestationObject: new Uint8Array([4]).buffer,
        getTransports: () => ["usb", "nfc", "ble", "smart-card", "hybrid", "internal", "cable", "lightning"],
      }),
    );
    expect(json.response.transports).toEqual(["usb", "nfc", "ble", "smart-card", "hybrid", "internal"]);
    const none = registrationToJson(
      fakeCredential({
        clientDataJSON: new Uint8Array([3]).buffer,
        attestationObject: new Uint8Array([4]).buffer,
        getTransports: () => ["cable"],
      }),
    );
    expect("transports" in none.response).toBe(false);
  });

  it("sends a zero-length user handle as null", () => {
    const json = assertionToJson(
      fakeCredential({
        clientDataJSON: new Uint8Array([3]).buffer,
        authenticatorData: new Uint8Array([4]).buffer,
        signature: new Uint8Array([5]).buffer,
        userHandle: new ArrayBuffer(0),
      }),
    );
    expect(json.response.userHandle).toBeNull();
  });

  it("writes an assertion, and omits a null user handle", () => {
    const base = {
      clientDataJSON: new Uint8Array([3]).buffer,
      authenticatorData: new Uint8Array([4]).buffer,
      signature: new Uint8Array([0xfb, 0xff, 0xfe]).buffer,
    };
    const withHandle = assertionToJson(fakeCredential({ ...base, userHandle: new Uint8Array([9]).buffer }));
    expect(withHandle.response).toEqual({ clientDataJSON: "Aw", authenticatorData: "BA", signature: "-__-", userHandle: "CQ" });
    const without = assertionToJson(fakeCredential({ ...base, userHandle: null }));
    expect("userHandle" in without.response).toBe(false);
  });
});

describe("running the ceremony", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("says so, in Node, when WebAuthn is not available", async () => {
    expect(passkeysAvailable()).toBe(false);
    await expect(createPasskey({} as never)).rejects.toThrow(/WebAuthn is not available/);
    await expect(getPasskey({ challenge: "AQ" })).rejects.toThrow(/WebAuthn is not available/);
  });

  it("passes decoded options to navigator.credentials and returns JSON", async () => {
    const create = vi.fn(async () =>
      fakeCredential({ clientDataJSON: new Uint8Array([3]).buffer, attestationObject: new Uint8Array([4]).buffer }),
    );
    const get = vi.fn(async () =>
      fakeCredential({
        clientDataJSON: new Uint8Array([3]).buffer,
        authenticatorData: new Uint8Array([4]).buffer,
        signature: new Uint8Array([5]).buffer,
        userHandle: null,
      }),
    );
    vi.stubGlobal("navigator", { credentials: { create, get } });
    vi.stubGlobal("PublicKeyCredential", class {});
    expect(passkeysAvailable()).toBe(true);

    const made = await createPasskey({
      rp: { name: "Cms" },
      user: { id: "AQ", name: "a", displayName: "A" },
      challenge: "AQI",
      pubKeyCredParams: [],
    });
    expect(made.response.attestationObject).toBe("BA");
    const arg = (create.mock.calls[0] as unknown[])[0] as { publicKey: PublicKeyCredentialCreationOptions };
    expect(bytes(arg.publicKey.challenge as ArrayBuffer)).toEqual([1, 2]);

    const got = await getPasskey({ challenge: "AQ" });
    expect(got.response.signature).toBe("BQ");
  });

  it("says so when the browser returns nothing", async () => {
    vi.stubGlobal("navigator", { credentials: { create: async () => null, get: async () => null } });
    vi.stubGlobal("PublicKeyCredential", class {});
    await expect(getPasskey({ challenge: "AQ" })).rejects.toThrow(/no credential/);
  });
});
