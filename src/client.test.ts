import { describe, it, expect } from "vitest";
import { createClient, BarakoError, tenantOfToken, memoryStore, ContentStatus, type TokenStore } from "./index";

// --- helpers ---------------------------------------------------------------

const BASE = "https://cms.test/barakocms-api";

/** A fake fetch that records calls and replays programmed responses in order. */
function mockFetch(responses: Array<{ status?: number; body?: unknown; text?: string; headers?: Record<string, string> }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let i = 0;
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses[Math.min(i, responses.length - 1)];
    i++;
    const status = r.status ?? 200;
    const payload = r.text ?? (r.body !== undefined ? JSON.stringify(r.body) : "");
    // 204/205/304 must have a null body per the Response constructor.
    const nullBody = status === 204 || status === 205 || status === 304;
    return new Response(nullBody || payload === "" ? null : payload, { status, headers: r.headers });
  }) as unknown as typeof fetch;
  return Object.assign(fn, { calls });
}

function b64url(o: unknown): string {
  return btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function jwt(claims: Record<string, unknown>): string {
  return `${b64url({ alg: "HS256" })}.${b64url(claims)}.sig`;
}
function authHeader(init: RequestInit): string | undefined {
  return (init.headers as Record<string, string>)?.["Authorization"];
}
function tenantHeader(init: RequestInit): string | undefined {
  return (init.headers as Record<string, string>)?.["X-Tenant"];
}

// --- API-key auth ----------------------------------------------------------

describe("API-key auth", () => {
  it("sends the key as a bearer token and no X-Tenant", async () => {
    const fetchImpl = mockFetch([{ body: { items: [], page: 1 } }]);
    const cms = createClient({ baseUrl: BASE, apiKey: "bcms_secret", fetch: fetchImpl });

    await cms.contents.list({ contentType: "post" });

    expect(fetchImpl.calls[0].url).toBe(`${BASE}/api/contents?contentType=post`);
    expect(authHeader(fetchImpl.calls[0].init)).toBe("Bearer bcms_secret");
    expect(tenantHeader(fetchImpl.calls[0].init)).toBeUndefined();
  });

  it("does not attempt a refresh on 401", async () => {
    const fetchImpl = mockFetch([{ status: 401, body: { message: "Invalid API key" } }]);
    const cms = createClient({ baseUrl: BASE, apiKey: "bcms_bad", fetch: fetchImpl });

    await expect(cms.contents.list()).rejects.toMatchObject({ status: 401 });
    expect(fetchImpl.calls).toHaveLength(1); // one attempt, no refresh
  });
});

// --- JWT auth --------------------------------------------------------------

describe("JWT auth", () => {
  it("derives X-Tenant from the token claim", async () => {
    const token = jwt({ tenant: "acme", UserId: "1" });
    const fetchImpl = mockFetch([{ body: [] }]);
    const cms = createClient({ baseUrl: BASE, token, fetch: fetchImpl });

    await cms.contentTypes.list();

    expect(authHeader(fetchImpl.calls[0].init)).toBe(`Bearer ${token}`);
    expect(tenantHeader(fetchImpl.calls[0].init)).toBe("acme");
  });

  it("refreshes once on 401 and retries, sharing one refresh for concurrent calls", async () => {
    const oldToken = jwt({ tenant: "acme" });
    const newToken = jwt({ tenant: "acme" });
    // Two initial 401s, one refresh, then two OK retries.
    const fetchImpl = mockFetch([
      { status: 401, body: { message: "expired" } },
      { status: 401, body: { message: "expired" } },
      { status: 200, body: { token: newToken, refreshToken: "r2" } }, // refresh
      { body: { items: [] } },
      { body: [] },
    ]);
    const cms = createClient({ baseUrl: BASE, token: oldToken, refreshToken: "r1", fetch: fetchImpl });

    await Promise.all([cms.contents.list(), cms.contentTypes.list()]);

    const refreshCalls = fetchImpl.calls.filter((c) => c.url.endsWith("/api/auth/refresh"));
    expect(refreshCalls).toHaveLength(1); // single-flight: concurrent 401s share one refresh
    // The retried requests carry the new token.
    const retried = fetchImpl.calls.filter((c) => !c.url.endsWith("/api/auth/refresh"));
    expect(authHeader(retried[retried.length - 1].init)).toBe(`Bearer ${newToken}`);
  });

  it("login posts credentials with X-Tenant and stores the tokens", async () => {
    const token = jwt({ tenant: "acme" });
    const fetchImpl = mockFetch([
      { body: { token, expiry: "", refreshToken: "r", refreshTokenExpiry: "" } }, // login
      { body: [] }, // subsequent call uses the stored token
    ]);
    const cms = createClient({ baseUrl: BASE, fetch: fetchImpl });

    await cms.auth.login("user", "pass", "acme");
    expect(cms.auth.isAuthenticated).toBe(true);
    expect(fetchImpl.calls[0].url).toBe(`${BASE}/api/auth/login`);
    expect(tenantHeader(fetchImpl.calls[0].init)).toBe("acme");
    expect(JSON.parse(fetchImpl.calls[0].init.body as string)).toEqual({ username: "user", password: "pass" });

    await cms.contentTypes.list();
    expect(authHeader(fetchImpl.calls[1].init)).toBe(`Bearer ${token}`);
  });
});

// --- keeping the refresh token ---------------------------------------------

describe("keeping the refresh token", () => {
  // barakoCMS no longer issues a refresh token on a tenant switch: the one from sign-in covers every
  // tenant the user belongs to. The response keeps the field, empty.
  for (const [name, switchBody] of [
    ["empty", { refreshToken: "", refreshTokenExpiry: "0001-01-01T00:00:00" }],
    ["missing", {}],
  ] as const) {
    it(`switch keeps the existing refresh token when the response's is ${name}`, async () => {
      const home = jwt({ tenant: "home" });
      const away = jwt({ tenant: "away" });
      const store = memoryStore({ token: home, refreshToken: "r1" });
      const fetchImpl = mockFetch([
        { body: { token: away, expiry: "", ...switchBody } }, // switch
        { status: 401, body: { message: "expired" } },
        { body: { token: jwt({ tenant: "away" }), refreshToken: "r2" } }, // refresh
        { body: [] },
      ]);
      const cms = createClient({ baseUrl: BASE, storage: store, fetch: fetchImpl });

      await cms.me.switch("away");
      expect(store.get()).toEqual({ token: away, refreshToken: "r1" });

      await cms.contentTypes.list();
      const refresh = fetchImpl.calls.find((c) => c.url.endsWith("/api/auth/refresh"));
      expect(refresh).toBeDefined();
      expect(JSON.parse(refresh!.init.body as string)).toEqual({ refreshToken: "r1" });
      expect(tenantHeader(refresh!.init)).toBe("away");
    });
  }

  it("switch sends the tenant as tenant, and as club for an API older than 4.6", async () => {
    const store = memoryStore({ token: jwt({ tenant: "home" }), refreshToken: "r1" });
    const fetchImpl = mockFetch([{ body: { token: jwt({ tenant: "away" }), expiry: "", refreshToken: "" } }]);
    const cms = createClient({ baseUrl: BASE, storage: store, fetch: fetchImpl });

    await cms.me.switch("away");

    const call = fetchImpl.calls.find((c) => c.url.endsWith("/api/me/switch"));
    expect(call).toBeDefined();
    expect(JSON.parse(call!.init.body as string)).toEqual({ tenant: "away", club: "away" });
  });

  it("switch still stores a refresh token an older API returns", async () => {
    const away = jwt({ tenant: "away" });
    const store = memoryStore({ token: jwt({ tenant: "home" }), refreshToken: "r1" });
    const fetchImpl = mockFetch([{ body: { token: away, expiry: "", refreshToken: "r-switch" } }]);
    const cms = createClient({ baseUrl: BASE, storage: store, fetch: fetchImpl });

    await cms.me.switch("away");

    expect(store.get()).toEqual({ token: away, refreshToken: "r-switch" });
  });

  // A refresh always rotates, so the token just sent is now used. Keeping it would make the next
  // refresh a replay, which the server answers by revoking every session the user has.
  it("an explicit refresh that returns no refresh token signs out", async () => {
    const store = memoryStore({ token: jwt({ tenant: "acme" }), refreshToken: "r1" });
    const fetchImpl = mockFetch([{ body: { token: jwt({ tenant: "acme" }), expiry: "", refreshToken: "" } }]);
    const cms = createClient({ baseUrl: BASE, storage: store, fetch: fetchImpl });

    await expect(cms.auth.refresh()).rejects.toThrow();

    expect(store.get()).toEqual({});
    expect(cms.auth.isAuthenticated).toBe(false);
  });

  it("an automatic refresh that returns no refresh token signs out", async () => {
    const store = memoryStore({ token: jwt({ tenant: "acme" }), refreshToken: "r1" });
    const fetchImpl = mockFetch([
      { status: 401, body: { message: "expired" } },
      { body: { token: jwt({ tenant: "acme" }), refreshToken: "" } }, // refresh
      { body: [] },
    ]);
    const cms = createClient({ baseUrl: BASE, storage: store, fetch: fetchImpl });

    await expect(cms.contentTypes.list()).rejects.toMatchObject({ status: 401 });

    expect(store.get()).toEqual({});
    expect(fetchImpl.calls.filter((c) => c.url.endsWith("/api/auth/refresh"))).toHaveLength(1);
  });

  it("a refresh that returns a new refresh token stores it", async () => {
    const next = jwt({ tenant: "acme" });
    const store = memoryStore({ token: jwt({ tenant: "acme" }), refreshToken: "r1" });
    const fetchImpl = mockFetch([{ body: { token: next, expiry: "", refreshToken: "r2" } }]);
    const cms = createClient({ baseUrl: BASE, storage: store, fetch: fetchImpl });

    await cms.auth.refresh();

    expect(store.get()).toEqual({ token: next, refreshToken: "r2" });
  });
});

// --- transport / errors ----------------------------------------------------

describe("transport", () => {
  it("throws a BarakoError carrying the status and server message", async () => {
    const fetchImpl = mockFetch([{ status: 400, body: { message: "Field 'Email' expects type 'email'" } }]);
    const cms = createClient({ baseUrl: BASE, apiKey: "bcms_x", fetch: fetchImpl });

    const err = await cms.contents.create({ contentType: "m", data: {} }).catch((e) => e);
    expect(err).toBeInstanceOf(BarakoError);
    expect(err.status).toBe(400);
    expect(err.isValidation).toBe(true);
    expect(err.message).toContain("email");
  });

  it("returns undefined for a 204 (e.g. a status change with no body)", async () => {
    const fetchImpl = mockFetch([{ status: 204 }]);
    const cms = createClient({ baseUrl: BASE, apiKey: "bcms_x", fetch: fetchImpl });
    await expect(cms.contents.setStatus("id", ContentStatus.Archived)).resolves.toBeUndefined();
  });

  it("omits undefined query params", async () => {
    const fetchImpl = mockFetch([{ body: {} }]);
    const cms = createClient({ baseUrl: BASE, apiKey: "bcms_x", fetch: fetchImpl });
    await cms.contents.list({ contentType: "post", pageSize: 5 });
    expect(fetchImpl.calls[0].url).toBe(`${BASE}/api/contents?contentType=post&pageSize=5`);
  });
});

describe("tenantOfToken", () => {
  it("reads the tenant claim, or null when absent/invalid", () => {
    expect(tenantOfToken(jwt({ tenant: "acme" }))).toBe("acme");
    expect(tenantOfToken(jwt({ UserId: "1" }))).toBeNull();
    expect(tenantOfToken("not-a-jwt")).toBeNull();
    expect(tenantOfToken(undefined)).toBeNull();
  });
});

// --- public delivery (anonymous) -------------------------------------------

describe("public delivery", () => {
  it("lists published entries with no auth, and sends X-Tenant when configured", async () => {
    const fetchImpl = mockFetch([{ body: { items: [{ id: "1", contentType: "post", slug: "hello", data: {} }], page: 1 } }]);
    const cms = createClient({ baseUrl: BASE, tenant: "acme", fetch: fetchImpl });

    const page = await cms.public.list("post", { page: 1, pageSize: 10 });

    expect(page.items[0].slug).toBe("hello");
    expect(fetchImpl.calls[0].url).toBe(`${BASE}/api/public/post?page=1&pageSize=10`);
    expect(authHeader(fetchImpl.calls[0].init)).toBeUndefined();
    expect(tenantHeader(fetchImpl.calls[0].init)).toBe("acme");
  });

  it("gets an entry by slug", async () => {
    const fetchImpl = mockFetch([{ body: { id: "1", contentType: "post", slug: "hello", data: { Title: "Hi" } } }]);
    const cms = createClient({ baseUrl: BASE, fetch: fetchImpl });

    const post = await cms.public.bySlug("post", "hello");

    expect(post?.data.Title).toBe("Hi");
    expect(fetchImpl.calls[0].url).toBe(`${BASE}/api/public/post/hello`);
  });

  it("returns null (not an error) when a slug is not found", async () => {
    const fetchImpl = mockFetch([{ status: 404, text: "not found" }]);
    const cms = createClient({ baseUrl: BASE, fetch: fetchImpl });

    await expect(cms.public.bySlug("post", "nope")).resolves.toBeNull();
  });

  it("fetches a menu (a 'menu' content type) and returns null when missing", async () => {
    /* The API returns a PublicContent; the client maps data.Name/data.Items into a PublicMenu.
     * Item keys arrive PascalCase from the admin and are normalized to the typed shape. */
    const ok = mockFetch([
      {
        body: {
          id: "1",
          contentType: "menu",
          slug: "main",
          data: {
            Name: "Main",
            Items: [
              { Label: "Blog", Url: "/blog", OpenInNewTab: true },
              { Label: "Docs", Url: "/docs", Children: [{ Label: "Guide", Url: "/docs/guide" }] },
            ],
          },
        },
      },
    ]);
    const cms1 = createClient({ baseUrl: BASE, fetch: ok });
    const menu = await cms1.public.menu("main");
    expect(menu?.name).toBe("Main");
    expect(menu?.items[0].label).toBe("Blog");
    expect(menu?.items[0].openInNewTab).toBe(true);
    expect(menu?.items[1].children?.[0].label).toBe("Guide");
    expect(ok.calls[0].url).toBe(`${BASE}/api/public/menu/main`);

    const missing = mockFetch([{ status: 404 }]);
    const cms2 = createClient({ baseUrl: BASE, fetch: missing });
    await expect(cms2.public.menu("nope")).resolves.toBeNull();
  });

  it("builds a public file URL", () => {
    const cms = createClient({ baseUrl: BASE, fetch: mockFetch([]) });
    expect(cms.public.fileUrl("abc-123")).toBe(`${BASE}/api/public/files/abc-123`);
  });
});

// --- List endpoints answer with the paged envelope ---------------------------

describe("lists that return every item", () => {
  it("reads content types from /api/content-types and unwraps the envelope", async () => {
    const fetchImpl = mockFetch([
      { body: { items: [{ name: "post" }, { name: "page" }], page: 1, pageSize: 100, totalItems: 2, totalPages: 1, hasNextPage: false } },
    ]);
    const cms = createClient({ baseUrl: BASE, apiKey: "bcms_k", fetch: fetchImpl });

    const types = await cms.contentTypes.list();

    expect(types).toHaveLength(2);
    expect(types.map((t) => t.name)).toEqual(["post", "page"]);
    expect(fetchImpl.calls[0].url).toBe(`${BASE}/api/content-types?page=1&pageSize=100`);
  });

  it("follows hasNextPage until the last page", async () => {
    const fetchImpl = mockFetch([
      { body: { items: [{ slug: "a", name: "A" }], page: 1, pageSize: 100, totalItems: 2, totalPages: 2, hasNextPage: true } },
      { body: { items: [{ slug: "b", name: "B" }], page: 2, pageSize: 100, totalItems: 2, totalPages: 2, hasNextPage: false } },
    ]);
    const cms = createClient({ baseUrl: BASE, apiKey: "bcms_k", fetch: fetchImpl });

    const tenants = await cms.me.tenants();

    expect(tenants).toHaveLength(2);
    expect(tenants.map((t) => t.slug)).toEqual(["a", "b"]);
    expect(fetchImpl.calls).toHaveLength(2);
    expect(fetchImpl.calls[1].url).toBe(`${BASE}/api/me/tenants?page=2&pageSize=100`);
  });

  it("unwraps an entry's version history", async () => {
    const fetchImpl = mockFetch([
      { body: { items: [{ version: 2, status: "Published" }, { version: 1, status: "Draft" }], page: 1, pageSize: 100, totalItems: 2, totalPages: 1, hasNextPage: false } },
    ]);
    const cms = createClient({ baseUrl: BASE, apiKey: "bcms_k", fetch: fetchImpl });

    const history = await cms.contents.history("e1");

    expect(history).toHaveLength(2);
    expect(history.map((v) => v.version)).toEqual([2, 1]);
  });

  it("takes a bare array as the whole list", async () => {
    const fetchImpl = mockFetch([{ body: [{ name: "post" }] }]);
    const cms = createClient({ baseUrl: BASE, apiKey: "bcms_k", fetch: fetchImpl });

    const types = await cms.contentTypes.list();

    expect(types).toHaveLength(1);
    expect(fetchImpl.calls).toHaveLength(1);
  });
});

describe("status names", () => {
  it("a get answering a status name compares equal to the enum", async () => {
    const fetchImpl = mockFetch([{ body: { id: "1", contentType: "post", data: {}, status: "Published", version: 1 } }]);
    const cms = createClient({ baseUrl: BASE, apiKey: "bcms_k", fetch: fetchImpl });
    const entry = await cms.contents.get("1");
    expect(entry.status === ContentStatus.Published).toBe(true);
  });
});

describe("path encoding", () => {
  it("encodes content ids in request paths", async () => {
    const fetchImpl = mockFetch([{ body: {} }, { body: {} }, { body: {} }, { body: { items: [], page: 1 } }]);
    const cms = createClient({ baseUrl: BASE, apiKey: "bcms_k", fetch: fetchImpl });

    await cms.contents.get("../x");
    await cms.contents.update("a/b", { data: {} } as never);
    await cms.contents.setStatus("a/b", ContentStatus.Published);
    await cms.contents.history("../x");

    expect(fetchImpl.calls[0].url).toBe(`${BASE}/api/contents/..%2Fx`);
    expect(fetchImpl.calls[1].url).toBe(`${BASE}/api/contents/a%2Fb`);
    expect(fetchImpl.calls[2].url).toBe(`${BASE}/api/contents/a%2Fb/status`);
    expect(fetchImpl.calls[3].url).toContain(`${BASE}/api/contents/..%2Fx/history`);
  });

  it("refuses empty and dot segments", async () => {
    const fetchImpl = mockFetch([{ body: {} }]);
    const cms = createClient({ baseUrl: BASE, apiKey: "bcms_k", fetch: fetchImpl });

    for (const bad of ["", ".", ".."]) {
      await expect((async () => cms.contents.get(bad))()).rejects.toThrow(/path segment/);
      await expect((async () => cms.contents.setStatus(bad, ContentStatus.Published))()).rejects.toThrow(/path segment/);
    }
    expect(fetchImpl.calls).toHaveLength(0);
  });
});

// --- authoring calls -------------------------------------------------------

function hdr(init: RequestInit, name: string): string | undefined {
  return (init.headers as Record<string, string>)?.[name];
}

describe("authoring calls", () => {
  const id = "11111111-1111-1111-1111-111111111111";
  const key = (f: ReturnType<typeof mockFetch>) => createClient({ baseUrl: BASE, apiKey: "bcms_k", fetch: f });

  it("get returns the ETag header as etag", async () => {
    const f = mockFetch([{ body: { id }, headers: { ETag: '"abc"' } }]);
    const got = await key(f).contents.get(id);
    expect(f.calls[0].url).toBe(`${BASE}/api/contents/${id}`);
    expect(got.etag).toBe('"abc"');
  });

  it("get leaves etag undefined when there is no header", async () => {
    const f = mockFetch([{ body: { id } }]);
    expect((await key(f).contents.get(id)).etag).toBeUndefined();
  });

  it("update with ifMatch sends If-Match and returns the new etag", async () => {
    const f = mockFetch([{ body: { id, version: 2 }, headers: { ETag: '"new"' } }]);
    const res = await key(f).contents.update(id, { data: { a: 1 } }, { ifMatch: '"old"' });
    expect(f.calls[0].init.method).toBe("PUT");
    expect(hdr(f.calls[0].init, "If-Match")).toBe('"old"');
    expect(JSON.parse(f.calls[0].init.body as string)).toEqual({ id, data: { a: 1 } });
    expect(res).toMatchObject({ id, version: 2, etag: '"new"' });
  });

  it("update with dryRun sends dryRun and returns the changes", async () => {
    const changes = [{ field: "title", from: "a", to: "b" }];
    const f = mockFetch([{ body: { id, dryRun: true, changes } }]);
    const res = await key(f).contents.update(id, { data: { title: "b" } }, { dryRun: true });
    expect(JSON.parse(f.calls[0].init.body as string)).toEqual({ id, data: { title: "b" }, dryRun: true });
    expect(res).toMatchObject({ dryRun: true, changes });
  });

  it("create with idempotencyKey sends Idempotency-Key", async () => {
    const f = mockFetch([{ body: { id, version: 1 } }]);
    await key(f).contents.create({ contentType: "post", data: {} }, { idempotencyKey: "k1" });
    expect(f.calls[0].init.method).toBe("POST");
    expect(hdr(f.calls[0].init, "Idempotency-Key")).toBe("k1");
    expect(JSON.parse(f.calls[0].init.body as string)).toEqual({ contentType: "post", data: {} });
  });

  it("create with dryRun sends dryRun in the body", async () => {
    const f = mockFetch([{ body: { dryRun: true, changes: [] } }]);
    const res = await key(f).contents.create({ contentType: "post", data: {} }, { dryRun: true });
    expect(JSON.parse(f.calls[0].init.body as string)).toEqual({ contentType: "post", data: {}, dryRun: true });
    expect(res).toMatchObject({ dryRun: true });
  });

  it("list sends search encoded", async () => {
    const f = mockFetch([{ body: { items: [] } }]);
    await key(f).contents.list({ search: "a b" });
    expect(f.calls[0].url).toBe(`${BASE}/api/contents?search=a%20b`);
  });

  it("bySlug encodes both segments and returns etag", async () => {
    const f = mockFetch([{ body: { id }, headers: { ETag: '"e"' } }]);
    const got = await key(f).contents.bySlug("post", "a/b");
    expect(f.calls[0].url).toBe(`${BASE}/api/contents/by-slug/post/a%2Fb`);
    expect(got.etag).toBe('"e"');
  });

  it("transition sends the transition name to /status", async () => {
    const f = mockFetch([{ body: { message: "ok" } }]);
    await key(f).contents.transition(id, "submit");
    expect(f.calls[0].init.method).toBe("PUT");
    expect(f.calls[0].url).toBe(`${BASE}/api/contents/${id}/status`);
    expect(JSON.parse(f.calls[0].init.body as string)).toEqual({ id, transition: "submit" });
  });

  it("transition sends data when given", async () => {
    const f = mockFetch([{ body: {} }]);
    await key(f).contents.transition(id, "submit", { note: "x" });
    expect(JSON.parse(f.calls[0].init.body as string)).toEqual({ id, transition: "submit", data: { note: "x" } });
  });

  it("schedule sends the scheduled times to /schedule", async () => {
    const f = mockFetch([{ body: { message: "ok" } }]);
    await key(f).contents.schedule(id, { publishAt: "2026-12-01T00:00:00Z", unpublishAt: null, version: 3 });
    expect(f.calls[0].init.method).toBe("PUT");
    expect(f.calls[0].url).toBe(`${BASE}/api/contents/${id}/schedule`);
    expect(JSON.parse(f.calls[0].init.body as string)).toEqual({
      id,
      scheduledPublishAt: "2026-12-01T00:00:00Z",
      scheduledUnpublishAt: null,
      version: 3,
    });
  });

  it("rollback POSTs the version route", async () => {
    const f = mockFetch([{ body: { id } }]);
    await key(f).contents.rollback(id, "v1");
    expect(f.calls[0].init.method).toBe("POST");
    expect(f.calls[0].url).toBe(`${BASE}/api/contents/${id}/rollback/v1`);
  });

  it("erase DELETEs the erase route", async () => {
    const f = mockFetch([{ status: 204 }]);
    await expect(key(f).contents.erase(id)).resolves.toBeUndefined();
    expect(f.calls[0].init.method).toBe("DELETE");
    expect(f.calls[0].url).toBe(`${BASE}/api/contents/${id}/erase`);
  });

  it("contentTypes.readable returns the names", async () => {
    const f = mockFetch([{ body: { items: [{ name: "post", displayName: "Post" }] } }]);
    expect(await key(f).contentTypes.readable()).toEqual(["post"]);
    expect(f.calls[0].url).toBe(`${BASE}/api/contents/types`);
  });

  it("contentTypes.get reads one type", async () => {
    const f = mockFetch([{ body: { name: "post", fields: [] } }]);
    await key(f).contentTypes.get("post");
    expect(f.calls[0].url).toBe(`${BASE}/api/contents/types/post`);
  });

  it("contentTypes.addField posts one field to the encoded type name", async () => {
    const f = mockFetch([{ body: { contentType: "my type", added: "Note", fields: ["Title", "Note"] } }]);
    const res = await key(f).contentTypes.addField("my type", { fieldName: "Note", type: "text", displayName: "Note", isRequired: false });
    expect(res.added).toBe("Note");
    expect(f.calls[0].url).toBe(`${BASE}/api/content-types/my%20type/fields`);
    expect(f.calls[0].init.method).toBe("POST");
    expect(JSON.parse(f.calls[0].init.body as string)).toEqual({ fieldName: "Note", type: "text", displayName: "Note", isRequired: false });
  });

  it("contentTypes.addField refuses a type name that would collapse the path", async () => {
    const f = mockFetch([{ body: {} }]);
    await expect(key(f).contentTypes.addField("..", { fieldName: "A", type: "text" })).rejects.toThrow(/Invalid path segment/);
    expect(f.calls).toHaveLength(0);
  });

  it("config.export reads the document and sends sections and types as comma lists", async () => {
    const doc = { version: 1, exportedAt: "2026-12-10T00:00:00Z", gaps: {}, withheld: [], contentTypes: {} };
    const f = mockFetch([{ body: doc }, { body: doc }]);
    const cms = key(f);
    expect(await cms.config.export()).toEqual(doc);
    await cms.config.export({ sections: ["contentTypes", "roles"], types: ["post", "page"] });
    expect(f.calls[0].url).toBe(`${BASE}/api/config/export`);
    expect(f.calls[0].init.method).toBe("GET");
    expect(f.calls[1].url).toBe(`${BASE}/api/config/export?sections=contentTypes%2Croles&types=post%2Cpage`);
  });

  it("config.plan posts the document and config.apply adds allowDestructive, false by default", async () => {
    const plan = { applied: false, hasDestructiveChanges: false, isEmpty: true, errors: [], refusals: [], sections: [] };
    const f = mockFetch([{ body: plan }, { body: { ...plan, applied: true } }, { body: { ...plan, applied: true } }]);
    const cms = key(f);
    const document = { version: 1, contentTypes: { post: {} } };
    expect(await cms.config.plan(document)).toEqual(plan);
    await cms.config.apply(document);
    await cms.config.apply(document, { allowDestructive: true });
    expect(f.calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      `POST ${BASE}/api/config/plan`,
      `POST ${BASE}/api/config/apply`,
      `POST ${BASE}/api/config/apply`,
    ]);
    expect(JSON.parse(f.calls[0].init.body as string)).toEqual({ document });
    expect(JSON.parse(f.calls[1].init.body as string)).toEqual({ document, allowDestructive: false });
    expect(JSON.parse(f.calls[2].init.body as string)).toEqual({ document, allowDestructive: true });
  });

  it("config.apply rejects a refused apply with the plan as the error body", async () => {
    const plan = { applied: false, hasDestructiveChanges: true, isEmpty: false, errors: [], refusals: [], sections: [] };
    const err = await key(mockFetch([{ status: 409, body: plan }])).config.apply({ version: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(BarakoError);
    expect(err.status).toBe(409);
    expect(err.body).toEqual(plan);
  });

  it("blocks.schema and pages.tree read their routes", async () => {
    const f = mockFetch([{ body: {} }, { body: {} }]);
    const cms = key(f);
    await cms.blocks.schema();
    await cms.pages.tree();
    expect(f.calls[0].url).toBe(`${BASE}/api/blocks/schema`);
    expect(f.calls[1].url).toBe(`${BASE}/api/pages/tree`);
  });
});

// --- plain http refusal ------------------------------------------------------

const page = { items: [], page: 1, pageSize: 10, totalCount: 0 };

describe("plain http", () => {
  const REMOTE = "http://cms.example.com/api";
  const refusal = /allowInsecureHttp/;

  it("refuses an API key, a token or a refresh token to a remote host", () => {
    const fetchImpl = mockFetch([{ body: {} }]);
    expect(() => createClient({ baseUrl: REMOTE, apiKey: "bcms_x", fetch: fetchImpl })).toThrow(refusal);
    expect(() => createClient({ baseUrl: REMOTE, token: "t", fetch: fetchImpl })).toThrow(refusal);
    expect(() => createClient({ baseUrl: REMOTE, refreshToken: "r", fetch: fetchImpl })).toThrow(refusal);
    const store = memoryStore({ token: "t" });
    expect(() => createClient({ baseUrl: REMOTE, storage: store, fetch: fetchImpl })).toThrow(refusal);
    expect(fetchImpl.calls).toHaveLength(0);
  });

  it("refuses a login before it sends the password", async () => {
    const fetchImpl = mockFetch([{ body: { token: "t", refreshToken: "r" } }]);
    const cms = createClient({ baseUrl: REMOTE, fetch: fetchImpl });
    await expect(cms.auth.login("u", "p")).rejects.toThrow(refusal);
    expect(fetchImpl.calls).toHaveLength(0);
  });

  it("refuses a refresh and a logout that carry only a refresh token, from a store filled after construction", async () => {
    const fetchImpl = mockFetch([{ body: {} }]);
    const store = memoryStore();
    const cms = createClient({ baseUrl: REMOTE, storage: store, fetch: fetchImpl });
    // No access token, so no Authorization header: only the refresh token in the body is refused.
    store.set({ refreshToken: "r" });
    await expect(cms.auth.refresh()).rejects.toThrow(refusal);
    await expect(cms.auth.logout()).rejects.toThrow(refusal);
    expect(fetchImpl.calls).toHaveLength(0);
  });

  it("refuses a request with a token from a store filled after construction", async () => {
    const fetchImpl = mockFetch([{ body: page }]);
    const store = memoryStore();
    const cms = createClient({ baseUrl: REMOTE, storage: store, fetch: fetchImpl });
    store.set({ token: "t" });
    await expect(cms.contents.list({ contentType: "post" })).rejects.toThrow(refusal);
    expect(fetchImpl.calls).toHaveLength(0);
  });

  it("builds with a store that cannot be read yet, and refuses its token when it is sent", async () => {
    const fetchImpl = mockFetch([{ body: page }]);
    let ready = false;
    const store: TokenStore = {
      get: () => {
        if (!ready) throw new ReferenceError("localStorage is not defined");
        return { token: "t" };
      },
      set: () => {},
      clear: () => {},
    };
    const cms = createClient({ baseUrl: REMOTE, storage: store, fetch: fetchImpl });
    ready = true;
    await expect(cms.contents.list({ contentType: "post" })).rejects.toThrow(refusal);
    expect(fetchImpl.calls).toHaveLength(0);
  });

  it("refuses the automatic token refresh before it sends the refresh token", async () => {
    const fetchImpl = mockFetch([{ status: 401 }]);
    const store = memoryStore();
    const cms = createClient({ baseUrl: REMOTE, storage: store, fetch: fetchImpl });
    store.set({ refreshToken: "r" }); // no access token, so the first request carries no credential
    await expect(cms.contents.list({ contentType: "post" })).rejects.toThrow(refusal);
    expect(fetchImpl.calls).toHaveLength(1);
    expect(fetchImpl.calls[0]!.url).not.toContain("/auth/refresh");
  });

  it("allows https", async () => {
    const fetchImpl = mockFetch([{ body: page }]);
    const cms = createClient({ baseUrl: BASE, apiKey: "bcms_x", fetch: fetchImpl });
    await cms.contents.list({ contentType: "post" });
    expect(fetchImpl.calls).toHaveLength(1);
  });

  it("allows each loopback form", async () => {
    for (const base of ["http://localhost:5188", "http://127.0.0.1:5188", "http://127.8.9.10", "http://[::1]:5188"]) {
      const fetchImpl = mockFetch([{ body: page }]);
      const cms = createClient({ baseUrl: base, apiKey: "bcms_x", fetch: fetchImpl });
      await cms.contents.list({ contentType: "post" });
      expect(authHeader(fetchImpl.calls[0]!.init)).toBe("Bearer bcms_x");
    }
  });

  it("allows a remote host with allowInsecureHttp", async () => {
    const fetchImpl = mockFetch([{ body: page }, { body: { token: "t", refreshToken: "r" } }]);
    const cms = createClient({ baseUrl: "http://api:8080", apiKey: "bcms_x", allowInsecureHttp: true, fetch: fetchImpl });
    await cms.contents.list({ contentType: "post" });
    const jwtClient = createClient({ baseUrl: "http://api:8080", allowInsecureHttp: true, fetch: fetchImpl });
    await jwtClient.auth.login("u", "p");
    expect(fetchImpl.calls).toHaveLength(2);
  });

  it("allows http with no credential, for public reads", async () => {
    const fetchImpl = mockFetch([{ body: page }]);
    const cms = createClient({ baseUrl: REMOTE, fetch: fetchImpl });
    await cms.public.list("post");
    expect(fetchImpl.calls).toHaveLength(1);
    expect(authHeader(fetchImpl.calls[0]!.init)).toBeUndefined();
  });
});

describe("redirects on credential bodies", () => {
  function recorder(replies: Array<{ status?: number; body?: unknown }>) {
    const seen: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
    let i = 0;
    const fn = (async (url: string, init: RequestInit) => {
      seen.push({ url, redirect: init.redirect });
      const r = replies[Math.min(i++, replies.length - 1)]!;
      return new Response(r.body !== undefined ? JSON.stringify(r.body) : null, { status: r.status ?? 200 });
    }) as unknown as typeof fetch;
    return Object.assign(fn, { seen });
  }
  const tokens = { token: "t", refreshToken: "r2" };
  const pg = { items: [], page: 1, pageSize: 10, totalCount: 0 };

  it("sends login, refresh and logout with redirect error", async () => {
    const f = recorder([{ body: tokens }]);
    const cms = createClient({ baseUrl: BASE, fetch: f });
    await cms.auth.login("u", "p");
    await cms.auth.refresh();
    await cms.auth.logout();
    expect(f.seen.map((s) => s.redirect)).toEqual(["error", "error", "error"]);
  });

  it("sends the automatic refresh with redirect error and a plain read without it", async () => {
    const f = recorder([{ status: 401 }, { body: tokens }, { body: pg }]);
    const cms = createClient({ baseUrl: BASE, token: "t", refreshToken: "r", fetch: f });
    await cms.contents.list({ contentType: "post" });
    expect(f.seen[0]!.redirect === undefined || f.seen[0]!.redirect === "follow").toBe(true);
    expect(f.seen[1]!.url).toContain("/api/auth/refresh");
    expect(f.seen[1]!.redirect).toBe("error");
    expect(f.seen[2]!.redirect === undefined || f.seen[2]!.redirect === "follow").toBe(true);
  });

  it("says the auth endpoint redirected, without the target query string", async () => {
    const f = (async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: new Error("unexpected redirect to https://x.test/a?secret=1") });
    }) as unknown as typeof fetch;
    const cms = createClient({ baseUrl: BASE, fetch: f });
    const err = await cms.auth.login("u", "p").catch((e) => e);
    expect(err).toBeInstanceOf(BarakoError);
    expect(err.message).toContain("auth endpoint redirected");
    expect(err.message).not.toContain("secret");
  });
});
