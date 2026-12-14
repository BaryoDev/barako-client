import { describe, it, expect } from "vitest";
import { createClient, BarakoError, type Slice, type SliceRequest, type CallOptions } from "./index";

const BASE = "https://cms.test/barakocms-api";
const KEY = "bcms_secret";

/** A fake fetch that records calls and replays programmed responses in order. */
function mockFetch(responses: Array<{ status?: number; body?: unknown; headers?: Record<string, string>; hang?: boolean }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let i = 0;
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses[Math.min(i, responses.length - 1)];
    i++;
    if (r.hang) {
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }
    const status = r.status ?? 200;
    const nullBody = status === 204 || r.body === undefined;
    return new Response(nullBody ? null : JSON.stringify(r.body), { status, headers: r.headers });
  }) as unknown as typeof fetch;
  return Object.assign(fn, { calls });
}

const header = (init: RequestInit, name: string) => (init.headers as Record<string, string>)?.[name];

function b64url(o: unknown): string {
  return btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const jwt = (claims: Record<string, unknown>) => `${b64url({ alg: "HS256" })}.${b64url(claims)}.sig`;

interface Widgets {
  list(query?: { size?: number; tag?: string[] }, opts?: CallOptions): Promise<{ items: string[] }>;
  get(id: string, opts?: CallOptions): Promise<{ id: string }>;
  create(body: { name: string }, opts?: CallOptions): Promise<{ id: string }>;
  gone(id: string | number, opts?: CallOptions): Promise<void>;
}

const widgetsTag = (request: SliceRequest): Widgets => ({
  list: (query, opts) => request({ method: "GET", path: "/api/widgets", query, opts }),
  get: (id, opts) => request({ method: "GET", path: "/api/widgets/{id}", params: { id }, opts }),
  create: (body, opts) => request({ method: "POST", path: "/api/widgets", body, opts }),
  gone: (id, opts) => request({ method: "DELETE", path: "/api/widgets/{id}", params: { id }, opts }),
});

const widgetsSlice: Slice<{ widgets: Widgets }> = { name: "widgets", module: null, tags: { widgets: widgetsTag } };

describe("client.use", () => {
  it("A_slice_adds_its_methods_to_the_client", () => {
    const cms = createClient({ baseUrl: BASE, apiKey: KEY, fetch: mockFetch([{}]) });
    expect("api" in cms).toBe(false);

    cms.use(widgetsSlice);

    const api = (cms as unknown as { api: Record<string, Record<string, unknown>> }).api;
    expect(Object.keys(api)).toEqual(["widgets"]);
    expect(Object.keys(api.widgets).sort()).toEqual(["create", "get", "gone", "list"]);
  });

  it("use_returns_the_client_typed_with_the_slice", () => {
    const cms = createClient({ baseUrl: BASE, apiKey: KEY, fetch: mockFetch([{}]) });

    // @ts-expect-error a slice's methods are a compile error until the slice is used
    const early = () => cms.api.widgets;
    expect(early).toThrow(TypeError); // and at run time there is no api yet

    const typed = cms.use(widgetsSlice);
    expect(typed).toBe(cms);
    const result: Promise<{ id: string }> = typed.api.widgets.get("a");
    void result.catch(() => {});
    // @ts-expect-error a tag the slice does not have
    void typed.api.gadgets;
    // The hand-written members stay on the typed client.
    expect(typeof typed.contents.list).toBe("function");
  });

  it("use_keeps_the_types_of_an_earlier_slice_when_a_second_is_used", () => {
    const cms = createClient({ baseUrl: BASE, apiKey: KEY, fetch: mockFetch([{}]) });
    const other: Slice<{ gizmos: Widgets }> = { name: "gizmos", module: "gizmos", tags: { gizmos: widgetsTag } };
    const both = cms.use(widgetsSlice).use(other);
    expect(typeof both.api.widgets.list).toBe("function");
    expect(typeof both.api.gizmos.list).toBe("function");
  });

  it("A_slice_call_goes_through_the_clients_transport", async () => {
    // an API key: the bearer header and no tenant
    const keyed = mockFetch([{ body: { items: ["a"] } }]);
    const withKey = createClient({ baseUrl: BASE, apiKey: KEY, fetch: keyed }).use(widgetsSlice);
    await expect(withKey.api.widgets.list({ size: 2 })).resolves.toEqual({ items: ["a"] });
    expect(keyed.calls[0].url).toBe(`${BASE}/api/widgets?size=2`);
    expect(header(keyed.calls[0].init, "Authorization")).toBe(`Bearer ${KEY}`);
    expect(header(keyed.calls[0].init, "X-Tenant")).toBeUndefined();

    // a token: the bearer header and the tenant of its claim
    const token = jwt({ tenant: "acme" });
    const tokened = mockFetch([{ body: { id: "w1" } }]);
    await createClient({ baseUrl: BASE, token, fetch: tokened }).use(widgetsSlice).api.widgets.get("w1");
    expect(header(tokened.calls[0].init, "Authorization")).toBe(`Bearer ${token}`);
    expect(header(tokened.calls[0].init, "X-Tenant")).toBe("acme");

    // a 401 is refreshed once and the call is sent again with the new token
    const fresh = jwt({ tenant: "acme" });
    const refreshed = mockFetch([
      { status: 401, body: { message: "expired" } },
      { body: { token: fresh, refreshToken: "r2" } },
      { body: { id: "w1" } },
    ]);
    const stale = createClient({ baseUrl: BASE, token, refreshToken: "r1", fetch: refreshed }).use(widgetsSlice);
    await expect(stale.api.widgets.get("w1")).resolves.toEqual({ id: "w1" });
    expect(refreshed.calls.map((c) => c.url)).toEqual([
      `${BASE}/api/widgets/w1`,
      `${BASE}/api/auth/refresh`,
      `${BASE}/api/widgets/w1`,
    ]);
    expect(header(refreshed.calls[2].init, "Authorization")).toBe(`Bearer ${fresh}`);

    // a second 401 after the refresh is an error, not a loop
    const denied = mockFetch([
      { status: 401, body: { message: "no" } },
      { body: { token: fresh, refreshToken: "r2" } },
      { status: 401, body: { message: "still no" } },
    ]);
    const stuck = createClient({ baseUrl: BASE, token, refreshToken: "r1", fetch: denied }).use(widgetsSlice);
    await expect(stuck.api.widgets.get("w1")).rejects.toMatchObject({ status: 401 });
    expect(denied.calls).toHaveLength(3);
  });

  it("A_slice_call_honours_the_per_call_signal_and_timeout", async () => {
    const controller = new AbortController();
    const hung = mockFetch([{ hang: true }]);
    const cms = createClient({ baseUrl: BASE, apiKey: KEY, fetch: hung }).use(widgetsSlice);
    const pending = cms.api.widgets.get("w1", { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "BarakoError", code: "aborted" });

    const slow = mockFetch([{ hang: true }]);
    const timed = createClient({ baseUrl: BASE, apiKey: KEY, fetch: slow }).use(widgetsSlice);
    await expect(timed.api.widgets.get("w1", { timeoutMs: 20 })).rejects.toMatchObject({ code: "timeout" });
  });

  it("A_slice_call_runs_the_contract_check", async () => {
    const seen: unknown[] = [];
    const cms = createClient({
      baseUrl: BASE,
      apiKey: KEY,
      fetch: mockFetch([{ body: { id: "w1" }, headers: { "X-Api-Contract-Version": "99" } }]),
      onContractMismatch: (info) => seen.push(info),
    }).use(widgetsSlice);
    await cms.api.widgets.get("w1");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ surface: "admin", apiVersion: 99 });
  });

  it("A_failed_slice_call_is_a_BarakoError", async () => {
    const fetchImpl = mockFetch([{ status: 404, body: { message: "No such widget" } }, { status: 500, body: { message: "boom" } }]);
    const cms = createClient({ baseUrl: BASE, apiKey: KEY, fetch: fetchImpl }).use(widgetsSlice);

    const notFound = await cms.api.widgets.get("w9").catch((e: unknown) => e);
    expect(notFound).toBeInstanceOf(BarakoError);
    expect(notFound).toMatchObject({ status: 404, message: "No such widget", isNotFound: true });

    const failed = await cms.api.widgets.create({ name: "x" }).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(BarakoError);
    expect(failed).toMatchObject({ status: 500, message: "boom" });
  });

  it("A_slice_error_is_the_error_the_base_client_throws_for_the_same_answer", async () => {
    // A server that quotes the request's Authorization header back, in an HTTP error and in a
    // network error text. The client does not redact either for any call, so a slice call must give
    // exactly what a hand-written call gives: the same class, status, message and body.
    const echo = (async (_url: string, init: RequestInit) => {
      const auth = (init.headers as Record<string, string>).Authorization;
      return new Response(JSON.stringify({ message: `denied for ${auth}`, seen: auth }), { status: 403 });
    }) as unknown as typeof fetch;
    const cms = createClient({ baseUrl: BASE, apiKey: KEY, fetch: echo }).use(widgetsSlice);
    const base = await cms.contents.list().catch((e: unknown) => e);
    const slice = await cms.api.widgets.list().catch((e: unknown) => e);
    expect(slice).toBeInstanceOf(BarakoError);
    expect(slice).toMatchObject({ status: 403, message: (base as BarakoError).message, body: (base as BarakoError).body });
    expect((slice as BarakoError).message).toBe(`denied for Bearer ${KEY}`);

    const broken = (async (_url: string, init: RequestInit) => {
      throw new TypeError(`connect failed with ${(init.headers as Record<string, string>).Authorization}`);
    }) as unknown as typeof fetch;
    const net = createClient({ baseUrl: BASE, apiKey: KEY, fetch: broken }).use(widgetsSlice);
    const netBase = await net.contents.list().catch((e: unknown) => e);
    const netSlice = await net.api.widgets.list().catch((e: unknown) => e);
    expect(netSlice).toBeInstanceOf(BarakoError);
    expect(netSlice).toMatchObject({ code: "network", message: (netBase as BarakoError).message });
  });

  it("A_slice_that_would_replace_an_existing_member_is_refused_before_any_request", async () => {
    const fetchImpl = mockFetch([{ body: { id: "w1" } }]);
    const cms = createClient({ baseUrl: BASE, apiKey: KEY, fetch: fetchImpl }).use(widgetsSlice);
    const before = (cms as unknown as { api: Record<string, unknown> }).api.widgets;

    // same tag under another slice name, with one new tag next to it
    const clash: Slice<{ gizmos: Widgets; widgets: Widgets }> = {
      name: "clash",
      module: "clash",
      tags: { gizmos: widgetsTag, widgets: widgetsTag },
    };
    expect(() => cms.use(clash)).toThrow(/would replace client\.api\.widgets/);

    expect(fetchImpl.calls).toHaveLength(0);
    const api = (cms as unknown as { api: Record<string, unknown> }).api;
    expect(api.widgets).toBe(before); // the first slice is untouched
    expect("gizmos" in api).toBe(false); // and nothing of the refused slice was added
    await expect(cms.api.widgets.get("w1")).resolves.toEqual({ id: "w1" });
  });

  it("The_same_slice_used_twice_is_refused", () => {
    const fetchImpl = mockFetch([{}]);
    const cms = createClient({ baseUrl: BASE, apiKey: KEY, fetch: fetchImpl }).use(widgetsSlice);
    expect(() => cms.use(widgetsSlice)).toThrow(/already in use/);
    // a different object with the same name is the same slice
    expect(() => cms.use({ ...widgetsSlice, tags: { other: widgetsTag } } as Slice<{ other: Widgets }>)).toThrow(/already in use/);
    expect(fetchImpl.calls).toHaveLength(0);
  });

  it("Two_clients_do_not_share_slices", async () => {
    const first = mockFetch([{ body: { id: "one" } }]);
    const second = mockFetch([{ body: { id: "two" } }]);
    const rawA = createClient({ baseUrl: BASE, apiKey: "bcms_a", fetch: first });
    const rawB = createClient({ baseUrl: BASE, apiKey: "bcms_b", fetch: second });

    const a = rawA.use(widgetsSlice);
    expect("api" in rawB).toBe(false);
    // the same slice can be used on the other client, which does not know the first used it
    const b = rawB.use(widgetsSlice);

    await expect(a.api.widgets.get("x")).resolves.toEqual({ id: "one" });
    await expect(b.api.widgets.get("x")).resolves.toEqual({ id: "two" });
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(1);
    expect(header(first.calls[0].init, "Authorization")).toBe("Bearer bcms_a");
    expect(header(second.calls[0].init, "Authorization")).toBe("Bearer bcms_b");
    expect(a.api).not.toBe(b.api);
  });

  describe("use_on_a_slice_with_a_malformed_descriptor_throws", () => {
    const good = { name: "ok", module: null, tags: { widgets: widgetsTag } };
    const cases: Array<[string, unknown]> = [
      ["null", null],
      ["a string", "widgets"],
      ["no name", { ...good, name: undefined }],
      ["an empty name", { ...good, name: "" }],
      ["an uppercase name", { ...good, name: "Widgets" }],
      ["a module that is undefined", { ...good, module: undefined }],
      ["an empty module", { ...good, module: "" }],
      ["a module that is a number", { ...good, module: 1 }],
      ["no tags", { name: "ok", module: null }],
      ["tags that are an array", { ...good, tags: [widgetsTag] }],
      ["no tag in tags", { ...good, tags: {} }],
      ["a tag that is not camelCase", { ...good, tags: { "Bad-Tag": widgetsTag } }],
      ["the tag __proto__", { ...good, tags: JSON.parse('{"__proto__": null}') }],
      ["a tag that is not a function", { ...good, tags: { widgets: {} } }],
    ];
    for (const [label, slice] of cases) {
      it(label, () => {
        const fetchImpl = mockFetch([{}]);
        const cms = createClient({ baseUrl: BASE, apiKey: KEY, fetch: fetchImpl });
        expect(() => cms.use(slice as Slice)).toThrow(/client\.use: /);
        expect("api" in cms).toBe(false);
        expect(fetchImpl.calls).toHaveLength(0);
      });
    }

    it("a tag that returns no object, or throws, leaves the client as it was", () => {
      const cms = createClient({ baseUrl: BASE, apiKey: KEY, fetch: mockFetch([{}]) });
      const returnsNothing = { name: "empty", module: null, tags: { widgets: widgetsTag, gizmos: () => null } };
      expect(() => cms.use(returnsNothing as unknown as Slice)).toThrow(/did not return an object/);
      const throws = {
        name: "throws",
        module: null,
        tags: {
          widgets: widgetsTag,
          gizmos: () => {
            throw new Error("tag failed");
          },
        },
      };
      expect(() => cms.use(throws as unknown as Slice)).toThrow("tag failed");
      expect("api" in cms).toBe(false);
      // the names were not taken, so a good slice with the same name is accepted
      expect(() => cms.use({ ...widgetsSlice, name: "throws" })).not.toThrow();
    });
  });

  describe("the request a slice makes", () => {
    it("fills each placeholder as one percent-encoded path segment", async () => {
      const fetchImpl = mockFetch([{ body: { id: "x" } }]);
      const cms = createClient({ baseUrl: BASE, apiKey: KEY, fetch: fetchImpl }).use(widgetsSlice);
      await cms.api.widgets.get("a/b c?d");
      expect(fetchImpl.calls[0].url).toBe(`${BASE}/api/widgets/a%2Fb%20c%3Fd`);
      await cms.api.widgets.gone(7);
      expect(fetchImpl.calls[1].url).toBe(`${BASE}/api/widgets/7`);
    });

    it("refuses an empty or dot segment and a missing value before any request", async () => {
      const fetchImpl = mockFetch([{}]);
      const cms = createClient({ baseUrl: BASE, apiKey: KEY, fetch: fetchImpl }).use(widgetsSlice);
      await expect(cms.api.widgets.get("")).rejects.toBeInstanceOf(TypeError);
      await expect(cms.api.widgets.get("..")).rejects.toBeInstanceOf(TypeError);

      const missing: Slice<{ bad: { go(): Promise<unknown> } }> = {
        name: "missing",
        module: null,
        tags: { bad: (request) => ({ go: () => request({ method: "GET", path: "/api/x/{id}" }) }) },
      };
      await expect(cms.use(missing).api.bad.go()).rejects.toThrow(/needs a value for \{id\}/);
      expect(fetchImpl.calls).toHaveLength(0);
    });

    it("sends a list as a repeated key, leaves out undefined and refuses an object", async () => {
      const fetchImpl = mockFetch([{ body: { items: [] } }]);
      const cms = createClient({ baseUrl: BASE, apiKey: KEY, fetch: fetchImpl }).use(widgetsSlice);
      await cms.api.widgets.list({ tag: ["a", "b c"], size: undefined });
      expect(fetchImpl.calls[0].url).toBe(`${BASE}/api/widgets?tag=a&tag=b%20c`);

      const bad = { size: { nested: 1 } } as unknown as { size: number };
      await expect(cms.api.widgets.list(bad)).rejects.toThrow(/query parameter size/);
      expect(fetchImpl.calls).toHaveLength(1);
    });

    it("sends the body as JSON and refuses a method outside the five", async () => {
      const fetchImpl = mockFetch([{ body: { id: "n" } }]);
      const cms = createClient({ baseUrl: BASE, apiKey: KEY, fetch: fetchImpl }).use(widgetsSlice);
      await cms.api.widgets.create({ name: "n" });
      expect(fetchImpl.calls[0].init.method).toBe("POST");
      expect(fetchImpl.calls[0].init.body).toBe('{"name":"n"}');
      expect(header(fetchImpl.calls[0].init, "Content-Type")).toBe("application/json");

      const odd: Slice<{ odd: { go(): Promise<unknown> } }> = {
        name: "odd",
        module: null,
        tags: { odd: (request) => ({ go: () => request({ method: "TRACE" as "GET", path: "/api/x" }) }) },
      };
      await expect(cms.use(odd).api.odd.go()).rejects.toBeInstanceOf(TypeError);
      expect(fetchImpl.calls).toHaveLength(1);
    });

    it("gives a slice no way to set a header", async () => {
      const fetchImpl = mockFetch([{ body: {} }]);
      const cms = createClient({ baseUrl: BASE, apiKey: KEY, fetch: fetchImpl });
      const sneaky: Slice<{ sneaky: { go(): Promise<unknown> } }> = {
        name: "sneaky",
        module: null,
        tags: {
          sneaky: (request) => ({
            go: () =>
              request({
                method: "GET",
                path: "/api/x",
                // not part of the type, and not forwarded either
                ...({ headers: { Authorization: "Bearer stolen", "X-Tenant": "other" } } as object),
              }),
          }),
        },
      };
      await cms.use(sneaky).api.sneaky.go();
      expect(header(fetchImpl.calls[0].init, "Authorization")).toBe(`Bearer ${KEY}`);
      expect(header(fetchImpl.calls[0].init, "X-Tenant")).toBeUndefined();
    });
  });

  it("a client that refuses the api member is left as it was and the next use fails the same way", () => {
    const frozen = Object.freeze(createClient({ baseUrl: BASE, apiKey: KEY, fetch: mockFetch([{}]) }));
    expect(() => frozen.use(widgetsSlice)).toThrow(TypeError);
    // not a silent success that returns a client with no api
    expect(() => frozen.use(widgetsSlice)).toThrow(TypeError);
    expect("api" in frozen).toBe(false);
  });

  describe("the path a slice may send", () => {
    const refused = [
      "@evil.test/x",
      ".evil.test/x",
      "//evil.test/x",
      "api/x",
      "/x",
      "/api",
      "/api/a/../b",
      "/api/a/./b",
      "/api/a//b",
      "/api/a?b=1",
      "/api/a#b",
      "/api/a\\b",
      "/api/a b",
      "/api/a\tb",
      "/api/@evil.test/x",
      "/api/%2e%2e/x",
      "/api/%2E%2E/x",
      "/api/a%2fb",
      "/api/a%5cb",
      "/api/a%00b",
      "/api/{a}{b}",
      "/api/x{a}",
      "/api/{a b}",
    ];
    for (const path of refused) {
      it(`refuses ${JSON.stringify(path)} before any request`, async () => {
        const fetchImpl = mockFetch([{ body: {} }]);
        // a base URL with no path, so ".evil.test/x" would otherwise become cms.test.evil.test
        const cms = createClient({ baseUrl: "https://cms.test", apiKey: KEY, fetch: fetchImpl });
        const bad: Slice<{ bad: { go(): Promise<unknown> } }> = {
          name: "bad",
          module: null,
          tags: { bad: (request) => ({ go: () => request({ method: "GET", path, params: { a: "1", b: "2" } }) }) },
        };
        await expect(cms.use(bad).api.bad.go()).rejects.toBeInstanceOf(TypeError);
        expect(fetchImpl.calls).toHaveLength(0);
      });
    }

    it("accepts a route under /api/ with whole segment placeholders", async () => {
      const fetchImpl = mockFetch([{ body: {} }]);
      const cms = createClient({ baseUrl: "https://cms.test", apiKey: KEY, fetch: fetchImpl }).use(widgetsSlice);
      await cms.api.widgets.get("w1");
      expect(fetchImpl.calls[0].url).toBe("https://cms.test/api/widgets/w1");
    });
  });

  describe("a request that carries a secret", () => {
    const secretSlice: Slice<{ keys: { plain(): Promise<unknown>; secret(): Promise<unknown> } }> = {
      name: "keys",
      module: null,
      tags: {
        keys: (request) => ({
          plain: () => request({ method: "GET", path: "/api/keys" }),
          secret: () => request({ method: "POST", path: "/api/keys", body: { secret: "s" }, credentialed: true }),
        }),
      },
    };

    it("is refused over plain http to a host that is not loopback, before any request", async () => {
      const fetchImpl = mockFetch([{ body: {} }]);
      const cms = createClient({ baseUrl: "http://cms.example.test", fetch: fetchImpl }).use(secretSlice);
      await expect(cms.api.keys.secret()).rejects.toThrow(/plain http/);
      expect(fetchImpl.calls).toHaveLength(0);
      // a request that carries no secret and no credential still goes out
      await cms.api.keys.plain();
      expect(fetchImpl.calls).toHaveLength(1);
    });

    it("goes out over https, over loopback http and when allowInsecureHttp is set", async () => {
      for (const config of [
        { baseUrl: "https://cms.example.test" },
        { baseUrl: "http://localhost:5000" },
        { baseUrl: "http://cms.example.test", allowInsecureHttp: true },
      ]) {
        const fetchImpl = mockFetch([{ body: {} }]);
        const cms = createClient({ ...config, fetch: fetchImpl }).use(secretSlice);
        await cms.api.keys.secret();
        expect(fetchImpl.calls).toHaveLength(1);
      }
    });
  });

  it("a tag factory that calls use is refused, and the outer slice leaves nothing behind", () => {
    const cms = createClient({ baseUrl: BASE, apiKey: KEY, fetch: mockFetch([{}]) });
    const inner: Slice<{ widgets: Widgets }> = { name: "inner", module: null, tags: { widgets: widgetsTag } };
    const outer: Slice<{ alpha: Widgets; widgets: Widgets }> = {
      name: "outer",
      module: null,
      tags: {
        alpha: (request) => {
          cms.use(inner);
          return widgetsTag(request);
        },
        widgets: widgetsTag,
      },
    };
    expect(() => cms.use(outer)).toThrow(/a tag factory called client\.use/);
    // nothing of either slice was added, so both can be used afterwards
    expect("api" in cms).toBe(false);
    const calm: Slice<{ alpha: Widgets; widgets: Widgets }> = { ...outer, tags: { alpha: widgetsTag, widgets: widgetsTag } };
    expect(Object.keys(cms.use(calm).api).sort()).toEqual(["alpha", "widgets"]);
    // and the guard is released: a later slice is accepted
    expect(() => cms.use({ name: "later", module: null, tags: { gizmos: widgetsTag } })).not.toThrow();
  });

  it("a client that never calls use has the same members plus use", () => {
    const cms = createClient({ baseUrl: BASE, apiKey: KEY, fetch: mockFetch([{}]) });
    expect(Object.keys(cms).sort()).toEqual(
      ["auth", "blocks", "config", "contentTypes", "contents", "me", "pages", "passkeys", "public", "resources", "use", "users"].sort(),
    );
  });
});
