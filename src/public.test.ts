import { randomBytes } from "node:crypto";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { createClient, BarakoError, type PublicFilter, type PublicListQuery } from "./index";
import { redactError, redactText } from "./http";
import { MIN_PREVIEW_TOKEN_LENGTH } from "./resources/public";

const BASE = "https://cms.test/barakocms-api";
// A share key as POST /api/preview issues it: 32 random bytes, base64url, 43 characters.
const KEY = randomBytes(32).toString("base64url");
const TOKEN = "pv.tok en&x=1é/+ Zk9-tail-0123456789";
const ENCODED_TOKEN = encodeURIComponent(TOKEN);

type Reply = { status?: number; body?: unknown; text?: string; throws?: (url: string) => Error };

/** A fetch double that records each call and replays the replies in order. No network, no timers. */
function fake(replies: Reply[] = [{ body: { items: [], page: 1 } }]) {
  const calls: Array<{ url: string; init: RequestInit & { cache?: string } }> = [];
  let i = 0;
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = replies[Math.min(i, replies.length - 1)]!;
    i++;
    if (r.throws) throw r.throws(url);
    const payload = r.text ?? (r.body !== undefined ? JSON.stringify(r.body) : "");
    return new Response(payload === "" ? null : payload, { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return Object.assign(fn, { calls });
}

function setup(replies?: Reply[], tenant?: string) {
  const fetchImpl = fake(replies);
  const cms = createClient({ baseUrl: BASE, tenant, fetch: fetchImpl });
  return { cms, calls: fetchImpl.calls, url: () => fetchImpl.calls[0]!.url };
}

/** The parameters a URL carries, decoded, in the order sent. */
function params(url: string): Array<[string, string]> {
  return [...new URL(url).searchParams.entries()];
}

const LIST = `${BASE}/api/public/post`;
const eq = (field: string, value: string): PublicFilter => ({ field, op: "eq", value });

describe("public.list and bySlug, a call with no new option", () => {
  it("sends the same URL as before for every shape that compiled", async () => {
    const cases: Array<[PublicListQuery | undefined, string]> = [
      [undefined, LIST],
      [{}, LIST],
      [{ page: 2 }, `${LIST}?page=2`],
      [{ pageSize: 5 }, `${LIST}?pageSize=5`],
      [{ page: 1, pageSize: 10 }, `${LIST}?page=1&pageSize=10`],
    ];
    for (const [query, expected] of cases) {
      const { cms, url } = setup();
      await cms.public.list("post", query);
      expect(url()).toBe(expected);
    }
  });

  it("sends bySlug with no query and no cache setting, with or without a call option", async () => {
    for (const opts of [undefined, {}, { timeoutMs: 1000 }, { preview: "" }, { preview: "  " }, { preview: "\n\t" }]) {
      const { cms, calls } = setup([{ body: { id: "1", contentType: "post", data: {} } }]);
      await cms.public.bySlug("post", "hello", opts);
      expect(calls[0]!.url).toBe(`${LIST}/hello`);
      expect("cache" in calls[0]!.init).toBe(false);
    }
  });

  it("sends the tenant header and no Authorization with the new options", async () => {
    const { cms, calls } = setup(undefined, "acme");
    await cms.public.list("post", { include: ["Author"], sort: "-Title" });
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers["X-Tenant"]).toBe("acme");
    expect(headers["Authorization"]).toBeUndefined();
  });
});

describe("an options object from plain JavaScript", () => {
  it("is read for include, filter and sort only when each is of the right kind, and a wrong kind adds nothing", async () => {
    const wrong = [
      { include: "Author" },
      { include: { 0: "Author", length: 1 } },
      { filter: "Author" },
      { filter: { field: "A", op: "eq", value: "1" } },
      { sort: 5 },
      { sort: true },
      { sort: null },
      { sort: ["Title"] },
      { sort: [] },
      { filter: [null] },
      { filter: [undefined, null, "A"] },
      { include: null, filter: null },
    ];
    for (const extra of wrong) {
      const { cms, url } = setup();
      await cms.public.list("post", { page: 1, ...extra } as unknown as PublicListQuery);
      expect(url()).toBe(`${LIST}?page=1`);
    }
  });
});

describe("a filter list with entries of the wrong kind", () => {
  it("sends the entries that are filters and leaves a null out", async () => {
    const { cms, url } = setup();
    await cms.public.list("post", { filter: [null, eq("A", "b"), undefined, eq("C", "d")] } as unknown as PublicListQuery);
    expect(params(url())).toEqual([
      ["filter[A][eq]", "b"],
      ["filter[C][eq]", "d"],
    ]);
  });

  it("leaves an array out like a null, and still sends the request", async () => {
    const { cms, url } = setup();
    await cms.public.list("post", { filter: [[], eq("A", "b"), [eq("C", "d")]] } as unknown as PublicListQuery);
    expect(params(url())).toEqual([["filter[A][eq]", "b"]]);
  });
});

describe("include", () => {
  it("is one include parameter, names joined by a comma, and nothing else", async () => {
    const { cms, url } = setup();
    await cms.public.list("post", { include: ["Author", "Category"] });
    expect(url()).toBe(`${LIST}?include=Author%2CCategory`);
  });

  it("adds nothing for an empty array", async () => {
    const { cms, url } = setup();
    await cms.public.list("post", { page: 1, include: [] });
    expect(url()).toBe(`${LIST}?page=1`);
  });

  it("refuses a name with a comma before any request", async () => {
    const { cms, calls } = setup();
    await expect(cms.public.list("post", { include: ["a,b"] })).rejects.toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(0);
  });

  it("refuses a blank name before any request", async () => {
    for (const bad of ["", "  "]) {
      const { cms, calls } = setup();
      await expect(cms.public.list("post", { include: [bad] })).rejects.toBeInstanceOf(TypeError);
      expect(calls).toHaveLength(0);
    }
  });
});

describe("filter", () => {
  it("is one filter[field][op] parameter per filter", async () => {
    const { cms, url } = setup();
    await cms.public.list("post", { filter: [eq("Author", "a1")] });
    expect(url()).toBe(`${LIST}?filter%5BAuthor%5D%5Beq%5D=a1`);
  });

  it("sends a number and a boolean as text", async () => {
    const { cms, url } = setup();
    await cms.public.list("post", {
      filter: [
        { field: "Rating", op: "gte", value: 4.5 },
        { field: "Featured", op: "eq", value: false },
      ],
    });
    expect(params(url())).toEqual([
      ["filter[Rating][gte]", "4.5"],
      ["filter[Featured][eq]", "false"],
    ]);
  });

  it("adds nothing for an empty array", async () => {
    const { cms, url } = setup();
    await cms.public.list("post", { filter: [] });
    expect(url()).toBe(LIST);
  });

  it("keeps the order of several filters, a repeated field and a repeated operator included", async () => {
    const { cms, url } = setup();
    await cms.public.list("post", {
      filter: [eq("Tag", "b"), eq("Author", "z"), eq("Tag", "a"), { field: "Title", op: "contains", value: "x" }],
    });
    expect(params(url())).toEqual([
      ["filter[Tag][eq]", "b"],
      ["filter[Author][eq]", "z"],
      ["filter[Tag][eq]", "a"],
      ["filter[Title][contains]", "x"],
    ]);
  });

  it("sends a near filter as lat,lng,radiusKm", async () => {
    const { cms, url } = setup();
    await cms.public.list("store", {
      filter: [{ field: "Location", op: "near", value: { lat: 6.5031, lng: 124.8469, radiusKm: 60 } }],
      sort: "distance",
    });
    expect(url()).toBe(`${BASE}/api/public/store?filter%5BLocation%5D%5Bnear%5D=6.5031%2C124.8469%2C60&sort=distance`);
  });

  it("refuses a value that is not text, a boolean or a finite number, before any request", async () => {
    const bad = [Number.NaN, Number.POSITIVE_INFINITY, undefined, null, { a: 1 }];
    for (const value of bad) {
      const { cms, calls } = setup();
      const filter = [{ field: "A", op: "eq", value }] as unknown as PublicFilter[];
      await expect(cms.public.list("post", { filter })).rejects.toBeInstanceOf(TypeError);
      expect(calls).toHaveLength(0);
    }
  });

  it("refuses a near filter whose point or radius is not a finite number, before any request", async () => {
    const { cms, calls } = setup();
    const near = [{ field: "L", op: "near", value: { lat: 1, lng: Number.NaN, radiusKm: 1 } }] as PublicFilter[];
    await expect(cms.public.list("post", { filter: near })).rejects.toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(0);
  });
});

describe("sort", () => {
  it("sends the server's own form as given", async () => {
    const { cms, url } = setup();
    await cms.public.list("post", { sort: "-publishedAt" });
    expect(url()).toBe(`${LIST}?sort=-publishedAt`);
  });

  it("sends an object as field, or -field for desc", async () => {
    const a = setup();
    await a.cms.public.list("post", { sort: { field: "Title" } });
    expect(a.url()).toBe(`${LIST}?sort=Title`);
    const b = setup();
    await b.cms.public.list("post", { sort: { field: "Title", direction: "asc" } });
    expect(b.url()).toBe(`${LIST}?sort=Title`);
    const c = setup();
    await c.cms.public.list("post", { sort: { field: "Title", direction: "desc" } });
    expect(c.url()).toBe(`${LIST}?sort=-Title`);
  });

  it("adds nothing for an empty string", async () => {
    const { cms, url } = setup();
    await cms.public.list("post", { sort: "" });
    expect(url()).toBe(LIST);
  });

  it("refuses an object with no field name, before any request", async () => {
    const { cms, calls } = setup();
    const sort = {} as unknown as PublicListQuery["sort"];
    await expect(cms.public.list("post", { sort })).rejects.toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(0);
  });
});

describe("all list options together", () => {
  it("sends page, pageSize, include, the filters in order, then sort", async () => {
    const { cms, url } = setup();
    await cms.public.list("post", {
      sort: { field: "publishedAt", direction: "desc" },
      filter: [eq("Author", "a1"), { field: "Rating", op: "gte", value: 4 }],
      include: ["Author", "Category"],
      pageSize: 10,
      page: 2,
    });
    expect(url()).toBe(
      `${LIST}?page=2&pageSize=10&include=Author%2CCategory` +
        `&filter%5BAuthor%5D%5Beq%5D=a1&filter%5BRating%5D%5Bgte%5D=4&sort=-publishedAt`,
    );
  });
});

describe("encoding", () => {
  const values = [
    "a&b=c",
    "x,y",
    "two words",
    "naïve café 日本語 😀",
    "[a][b]",
    "50%",
    "+plus",
    "#frag?q",
    "a;b/c\\d",
    "x&filter[Evil][eq]=1",
  ];

  it("delivers each filter value as that value, and adds no other parameter", async () => {
    const { cms, url } = setup();
    await cms.public.list("post", { filter: values.map((v, i) => eq(`F${i}`, v)) });
    expect(params(url())).toEqual(values.map((v, i) => [`filter[F${i}][eq]`, v]));
    expect(new URL(url()).hash).toBe("");
  });

  it("keeps a hostile field name inside one key", async () => {
    const field = "x][eq]=1&filter[y";
    const { cms, url } = setup();
    await cms.public.list("post", { filter: [eq(field, "v")], include: ["A"], sort: "-A b&c" });
    expect(params(url())).toEqual([
      ["include", "A"],
      [`filter[${field}][eq]`, "v"],
      ["sort", "-A b&c"],
    ]);
  });

  it("delivers a preview token as that token", async () => {
    const { cms, url } = setup([{ body: { id: "1", contentType: "post", data: {} } }]);
    await cms.public.bySlug("post", "hello", { preview: TOKEN });
    expect(params(url())).toEqual([["preview", TOKEN]]);
    expect(url()).toBe(`${LIST}/hello?preview=${ENCODED_TOKEN}`);
  });
});

describe("preview", () => {
  const post = { id: "1", contentType: "post", slug: "hello", data: { Title: "Draft" } };

  it("is the preview query parameter alone, with no header for it", async () => {
    const { cms, calls } = setup([{ body: post }], "acme");
    await expect(cms.public.bySlug("post", "hello", { preview: KEY })).resolves.toMatchObject({ id: "1" });
    expect(calls[0]!.url).toBe(`${LIST}/hello?preview=${KEY}`);
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(Object.keys(headers).sort()).toEqual(["X-Tenant"]);
  });

  it("asks fetch not to cache, and does not answer a second call from the first", async () => {
    const { cms, calls } = setup([{ body: post }]);
    await cms.public.bySlug("post", "hello", { preview: KEY });
    await cms.public.bySlug("post", "hello", { preview: KEY });
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.init.cache)).toEqual(["no-store", "no-store"]);
  });

  it("is no token when it is blank, and is sent without the white space around it when it is not", async () => {
    for (const blank of ["", " ", "  ", "\n", "\t \n"]) {
      const { cms, calls } = setup([{ body: post }]);
      await cms.public.bySlug("post", "hello", { preview: blank });
      expect(calls[0]!.url).toBe(`${LIST}/hello`);
      expect("cache" in calls[0]!.init).toBe(false);
    }
    for (const given of [` ${KEY} `, `${KEY}\n`, `\r\n${KEY}\t`]) {
      const { cms, calls } = setup([{ body: post }]);
      await cms.public.bySlug("post", "hello", { preview: given });
      expect(calls[0]!.url).toBe(`${LIST}/hello?preview=${KEY}`);
      expect(calls[0]!.init.cache).toBe("no-store");
    }
  });

  const AT_MIN = "abcdefghijklmnopqrstuvwxyz0123456789".slice(0, MIN_PREVIEW_TOKEN_LENGTH);

  it("is refused before any request when it is one character under the minimum, and the error does not hold it", async () => {
    const short = AT_MIN.slice(0, -1);
    expect(short).toHaveLength(MIN_PREVIEW_TOKEN_LENGTH - 1);
    const { cms, calls } = setup([{ body: post }]);
    const e = await cms.public.bySlug("post", "hello", { preview: short }).catch((x) => x);
    expect(e).toBeInstanceOf(TypeError);
    expect(e.message).toContain("too short");
    expect(`${e.message}\n${e.stack}`.includes(short)).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("is refused when it is under the minimum once trimmed, though the text as given is not", async () => {
    const short = AT_MIN.slice(0, -1);
    const given = `${short}\n`;
    expect(given).toHaveLength(MIN_PREVIEW_TOKEN_LENGTH);
    const { cms, calls } = setup([{ body: post }]);
    const e = await cms.public.bySlug("post", "hello", { preview: given }).catch((x) => x);
    expect(e).toBeInstanceOf(TypeError);
    expect(e.message).toContain("too short");
    expect(e.message.includes(short)).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("is in neither form in the error for a trimmed token, and the trimmed one is the one sent", async () => {
    const given = `${KEY}\n`;
    const replies: Reply[] = [
      { status: 401, body: { message: `bad ${KEY}`, details: [given] } },
      { status: 500, text: `<p>${given}</p><p>?preview=${KEY}%0A</p>` },
      { throws: () => new TypeError(`fetch failed for ${given}`) },
    ];
    for (const reply of replies) {
      const { cms, calls } = setup([reply]);
      const e = await cms.public.bySlug("post", "hello", { preview: given }).catch((x) => x);
      expect(calls[0]!.url).toBe(`${LIST}/hello?preview=${KEY}`);
      const whole = inspect(e, { showHidden: true, depth: 10 });
      expect(whole.includes(KEY)).toBe(false);
      expect(whole.includes(given)).toBe(false);
    }
    const { cms } = setup([{ status: 500, text: `<p>${given}</p>` }]);
    const e = await cms.public.bySlug("post", "hello", { preview: given }).catch((x) => x);
    expect(e.body).toBe("<p>***</p>");
  });

  it("is sent when it is exactly the minimum, and is redacted in a 401, a 500 and a network error", async () => {
    expect(AT_MIN).toHaveLength(MIN_PREVIEW_TOKEN_LENGTH);
    const url = `${LIST}/hello?preview=${AT_MIN}`;
    const replies: Reply[] = [
      { status: 401, body: { message: `No access to ${url}`, details: [AT_MIN] } },
      { status: 500, text: `<h1>Error at ${url}</h1>` },
      { throws: (u) => new TypeError(`fetch failed for ${u}`) },
    ];
    for (const reply of replies) {
      const { cms, calls } = setup([reply]);
      const e = await cms.public.bySlug("post", "hello", { preview: AT_MIN }).catch((x) => x);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe(url);
      expect(e).toBeInstanceOf(BarakoError);
      expect(everything(e)).toContain("***");
      expect(inspect(e, { showHidden: true, depth: 10 }).includes(AT_MIN)).toBe(false);
    }
  });

  it("is null for a 404, as bySlug is without a token", async () => {
    const { cms } = setup([{ status: 404, text: "not found" }]);
    await expect(cms.public.bySlug("post", "hello", { preview: KEY })).resolves.toBeNull();
  });

  it("refuses a token that is not text, before any request", async () => {
    const { cms, calls } = setup();
    const opts = { preview: 5 } as unknown as { preview: string };
    await expect(cms.public.bySlug("post", "hello", opts)).rejects.toThrow("preview must be a string");
    expect(calls).toHaveLength(0);
  });

  /** Everything an error can show a log or a page. */
  function everything(e: unknown): string {
    const err = e as BarakoError;
    return [err.message, String(err.stack), JSON.stringify(err.body), JSON.stringify(err), String(err), Object.keys(err).join()].join("\n");
  }
  function leaks(text: string): boolean {
    return text.includes(TOKEN) || text.includes(ENCODED_TOKEN);
  }

  it("is not in the error for a 401 whose body quotes the request", async () => {
    const url = `${LIST}/hello?preview=${ENCODED_TOKEN}`;
    const { cms } = setup([{ status: 401, body: { message: `No access to ${url}`, instance: url, details: [`token ${TOKEN}`] } }]);
    const e = await cms.public.bySlug("post", "hello", { preview: TOKEN }).catch((x) => x);
    expect(e).toBeInstanceOf(BarakoError);
    expect(e.status).toBe(401);
    expect(e.isUnauthorized).toBe(true);
    expect(everything(e)).toContain("No access to");
    expect(leaks(everything(e))).toBe(false);
  });

  it("is not in the error for a 500 whose body is a page that quotes the request", async () => {
    const { cms } = setup([{ status: 500, text: `<h1>Error at ?preview=${ENCODED_TOKEN} and ${TOKEN}</h1>` }]);
    const e = await cms.public.bySlug("post", "hello", { preview: TOKEN }).catch((x) => x);
    expect(e.status).toBe(500);
    expect(e.body).toContain("<h1>Error at");
    expect(leaks(everything(e))).toBe(false);
  });

  it("is not in the error for a network failure whose reason quotes the URL", async () => {
    const { cms } = setup([{ throws: (url) => new TypeError(`fetch failed for ${url}`) }]);
    const e = await cms.public.bySlug("post", "hello", { preview: TOKEN }).catch((x) => x);
    expect(e).toBeInstanceOf(BarakoError);
    expect(e.code).toBe("network");
    expect(e.message).toContain("fetch failed for");
    expect(leaks(everything(e))).toBe(false);
  });

  it("is nowhere in the error for a network failure that holds the URL in its message, cause and properties", async () => {
    const { cms } = setup([
      {
        throws: (url) =>
          Object.assign(new TypeError(`fetch failed: GET ${url}`), { cause: new Error(`connect ECONNREFUSED ${url}`), url }),
      },
    ]);
    const e = await cms.public.bySlug("post", "hello", { preview: TOKEN }).catch((x) => x);
    expect(e).toBeInstanceOf(BarakoError);
    expect(e.code).toBe("network");
    // Every own property, the stack and any cause, however deep.
    const whole = inspect(e, { showHidden: true, depth: 10 });
    expect(whole).toContain("fetch failed");
    expect(leaks(whole)).toBe(false);
    expect(leaks(everything(e))).toBe(false);
    expect(Object.getOwnPropertyNames(e)).not.toContain("url");
  });

  it("is nowhere in the error for a call aborted while the request is out, whatever the abort reason quotes", async () => {
    let started!: (url: string) => void;
    const began = new Promise<string>((resolve) => (started = resolve));
    // Like a runtime whose abort error quotes the request.
    const never = (async (url: string) => {
      started(url);
      return new Promise<Response>(() => {});
    }) as unknown as typeof fetch;
    const controller = new AbortController();
    const cms = createClient({ baseUrl: BASE, fetch: never });
    const call = cms.public.bySlug("post", "hello", { preview: TOKEN, signal: controller.signal }).catch((x) => x);
    const url = await began;
    controller.abort(Object.assign(new Error(`The operation to ${url} was aborted`), { url }));
    const e = await call;
    expect(e).toBeInstanceOf(BarakoError);
    expect(e.code).toBe("aborted");
    expect(url).toContain(ENCODED_TOKEN);
    expect(leaks(inspect(e, { showHidden: true, depth: 10 }))).toBe(false);
  });

  it("keeps what the error said when no token was sent", async () => {
    const { cms } = setup([{ status: 500, body: { message: `seen ${TOKEN}` } }]);
    const e = await cms.public.bySlug("post", "hello").catch((x) => x);
    expect(e.message).toBe(`seen ${TOKEN}`);
  });

  it("keeps the status, code and other fields of the error it redacts", async () => {
    const { cms } = setup([{ status: 403, body: { message: "no" } }]);
    const e = await cms.public.bySlug("post", "hello", { preview: TOKEN }).catch((x) => x);
    expect(e).toMatchObject({ name: "BarakoError", status: 403, message: "no", body: { message: "no" } });
    expect(e.isForbidden).toBe(true);
  });

  it("does not redact the errors of list", async () => {
    const { cms } = setup([{ status: 500, body: { message: `seen ${TOKEN}` } }]);
    const e = await cms.public.list("post", { include: ["A"] }).catch((x) => x);
    expect(e.message).toBe(`seen ${TOKEN}`);
  });
});

describe("preview over plain http", () => {
  const post = { id: "1", contentType: "post", slug: "hello", data: {} };
  const refusal = /allowInsecureHttp/;
  const on = (baseUrl: string, allowInsecureHttp?: boolean) => {
    const fetchImpl = fake([{ body: post }]);
    return { cms: createClient({ baseUrl, fetch: fetchImpl, allowInsecureHttp }), calls: fetchImpl.calls };
  };

  it("refuses a token to a remote host before any request, and the error has no token", async () => {
    const { cms, calls } = on("http://cms.example.com/api");
    const e = await cms.public.bySlug("post", "hello", { preview: TOKEN }).catch((x) => x);
    expect(e.message).toMatch(refusal);
    expect(`${e.message}\n${e.stack}`.includes(TOKEN)).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("sends the same call over https", async () => {
    const { cms, calls } = on("https://cms.example.com/api");
    await cms.public.bySlug("post", "hello", { preview: TOKEN });
    expect(calls).toHaveLength(1);
  });

  it("sends it to loopback over http, and to a remote host when allowInsecureHttp is set", async () => {
    for (const [base, allow] of [
      ["http://localhost:5000/api", undefined],
      ["http://127.0.0.1:5000/api", undefined],
      ["http://cms.example.com/api", true],
    ] as const) {
      const { cms, calls } = on(base, allow);
      await cms.public.bySlug("post", "hello", { preview: TOKEN });
      expect(calls).toHaveLength(1);
    }
  });

  it("still reads without a token over plain http to a remote host", async () => {
    const { cms, calls } = on("http://cms.example.com/api");
    await cms.public.bySlug("post", "hello");
    await cms.public.bySlug("post", "hello", { preview: "" });
    await cms.public.bySlug("post", "hello", { preview: "  " });
    await cms.public.list("post", { include: ["A"], filter: [eq("A", "b")], sort: "-A" });
    expect(calls).toHaveLength(4);
  });
});

describe("a secret in a text that is cut", () => {
  const SHARE = KEY;
  const SECRETS = [SHARE, TOKEN];
  // Where the quoted URL ends in the text. The text is cut near 500 characters, so these put the cut
  // before, inside and after the secret, and the end of the secret on the cut itself.
  const ENDS = [480, 490, 495, 496, 497, 498, 499, 500, 501, 502, 510];

  const urlOf = (secret: string) => `${LIST}/hello?preview=${encodeURIComponent(secret)}`;
  /** A text that quotes the URL and whose URL ends at `end`. */
  const quoting = (secret: string, end: number) => {
    const url = urlOf(secret);
    return `${"x".repeat(end - url.length - 1)} ${url}</p><p>${"y".repeat(100)}`;
  };
  /** No run of 8 characters of the secret, in either form, is anywhere in `whole`. */
  function noPrefix(whole: string, secret: string) {
    for (const form of [secret, encodeURIComponent(secret)]) {
      for (let i = 0; i + 8 <= form.length; i++) expect(whole.includes(form.slice(i, i + 8))).toBe(false);
    }
  }
  const whole = (e: unknown) => inspect(e, { showHidden: true, depth: 10 });

  it("uses a 43 character key and a token over the minimum length", () => {
    expect(SHARE).toHaveLength(43);
    expect(TOKEN.length).toBeGreaterThanOrEqual(MIN_PREVIEW_TOKEN_LENGTH);
  });

  it("is not left in part in the body of a non JSON error that quotes the request", async () => {
    for (const secret of SECRETS) {
      for (const end of ENDS) {
        const { cms } = setup([{ status: 502, text: quoting(secret, end) }]);
        const e = await cms.public.bySlug("post", "hello", { preview: secret }).catch((x) => x);
        expect(e.status).toBe(502);
        expect(e.body.length).toBeLessThanOrEqual(500);
        expect(e.body.startsWith("xxx")).toBe(true);
        noPrefix(whole(e), secret);
      }
    }
  });

  it("is not left in part in the body of a 200 that is not JSON", async () => {
    for (const secret of SECRETS) {
      for (const end of ENDS) {
        const { cms } = setup([{ status: 200, text: quoting(secret, end) }]);
        const e = await cms.public.bySlug("post", "hello", { preview: secret }).catch((x) => x);
        expect(e.code).toBe("invalid-json");
        expect(e.body.length).toBeLessThanOrEqual(500);
        noPrefix(whole(e), secret);
      }
    }
  });

  it("is not left in part in a network error whose message is longer than the cut", async () => {
    for (const secret of SECRETS) {
      for (const end of ENDS) {
        const { cms } = setup([{ throws: () => new TypeError(quoting(secret, end)) }]);
        const e = await cms.public.bySlug("post", "hello", { preview: secret }).catch((x) => x);
        expect(e.code).toBe("network");
        expect(e.message.startsWith("Network error: xxx")).toBe(true);
        noPrefix(whole(e), secret);
      }
    }
  });

  it("redacts every non empty secret whatever its length, and skips an empty one", () => {
    expect(redactText("Bad abc path", ["abc", ""])).toBe("Bad *** path");
    expect(redactText("Bad abc path", [""])).toBe("Bad abc path");
    expect(redactText("Bad abc path", undefined)).toBe("Bad abc path");
  });

  it("is replaced in its raw and percent-encoded forms, every time it occurs", () => {
    const secret = "pv.a b&c=d/e+f é longer";
    expect(redactText(`${secret} and ${encodeURIComponent(secret)} and ${secret}`, [secret])).toBe("*** and *** and ***");
  });

  it("is removed from a JSON body that writes it with escapes", async () => {
    // Not a token the server makes, but a body may write any character with an escape.
    const odd = `tok"en\\with\nescapes-0123456789-abcdef`;
    const { cms } = setup([{ status: 400, text: JSON.stringify({ message: `seen ${odd}`, details: [odd] }) }]);
    const e = await cms.public.bySlug("post", "hello", { preview: odd }).catch((x) => x);
    expect(e.status).toBe(400);
    expect(e.message).toBe("seen ***");
    expect(e.body).toEqual({ message: "seen ***", details: ["***"] });
  });

  it("leaves every other field of the error as it was", () => {
    const e = new BarakoError(409, `seen ${SHARE}`, { a: [SHARE, 1, null], b: { c: SHARE } }, {
      code: "timeout",
      outcomeUnknown: true,
      stepUpRequired: true,
    });
    const r = redactError(e, [SHARE]) as BarakoError;
    expect(r).toBeInstanceOf(BarakoError);
    expect(r).toMatchObject({ status: 409, code: "timeout", outcomeUnknown: true, stepUpRequired: true, message: "seen ***" });
    expect(r.body).toEqual({ a: ["***", 1, null], b: { c: "***" } });
    const plain = redactError(new BarakoError(404, "gone"), [SHARE]) as BarakoError;
    expect(plain.code).toBeUndefined();
    expect(plain.outcomeUnknown).toBeUndefined();
    expect(plain.stepUpRequired).toBeUndefined();
    const other = new Error(`x ${SHARE}`);
    expect(redactError(other, [SHARE])).toBe(other);
  });
});

describe("an error that carries a preview token", () => {
  const key = (e: unknown) => inspect(e, { showHidden: true, depth: 10 });

  it("is replaced in the form a URL writes an apostrophe", async () => {
    const secret = "pv.it's-a-token-0123456789-abcdefghij";
    expect(redactText("GET https://x.test/a?preview=pv.it%27s-a-token", ["pv.it's-a-token"])).toBe("GET https://x.test/a?preview=***");
    // An adapter that reports the URL as the URL parser writes it.
    const { cms } = setup([{ throws: (url) => new TypeError(`fetch failed for ${new URL(url).href}`) }]);
    const e = await cms.public.bySlug("post", "hello", { preview: secret }).catch((x) => x);
    expect(e.code).toBe("network");
    expect(key(e)).not.toContain("%27s-a-token");
    expect(key(e)).not.toContain("it's-a-token");
  });

  it("keeps its status when the JSON body is nested deeper than the call stack", async () => {
    const n = 50_000;
    const text = "[".repeat(n) + JSON.stringify(`seen ${KEY}`) + "]".repeat(n);
    const gone = setup([{ status: 404, text }]);
    expect(await gone.cms.public.bySlug("post", "hello", { preview: KEY })).toBeNull();
    const failed = setup([{ status: 500, text }]);
    const e = await failed.cms.public.bySlug("post", "hello", { preview: KEY }).catch((x) => x);
    expect(e).toBeInstanceOf(BarakoError);
    expect(e.status).toBe(500);
    let v = e.body;
    let depth = 0;
    while (Array.isArray(v)) {
      v = v[0];
      depth++;
    }
    expect(depth).toBe(n);
    expect(v).toBe("seen ***");
  });

  it("is removed from a key of the JSON body, even one written with an escape", async () => {
    const escaped = `\\u${KEY.charCodeAt(0).toString(16).padStart(4, "0")}${KEY.slice(1)}`;
    const { cms } = setup([{ status: 400, text: `{"${escaped}":1,"${KEY}":2,"ok":3}` }]);
    const e = await cms.public.bySlug("post", "hello", { preview: KEY }).catch((x) => x);
    expect(e.status).toBe(400);
    expect(Object.keys(e.body)).toEqual(["***", "ok"]);
    expect(key(e)).not.toContain(KEY.slice(1));
  });

  it("stays structured when the token is written as a number in a JSON body", async () => {
    const digits = "1234567890".repeat(4);
    const { cms } = setup([{ status: 400, text: `{"message":"bad preview","id":${digits}}` }]);
    const e = await cms.public.bySlug("post", "hello", { preview: digits }).catch((x) => x);
    expect(e.status).toBe(400);
    expect(e.message).toBe("bad preview");
    expect(e.body.message).toBe("bad preview");
  });

  it("is sent without following a redirect, and a read with no token is not", async () => {
    const withToken = setup();
    await withToken.cms.public.bySlug("post", "hello", { preview: KEY });
    expect(withToken.calls[0]!.init.redirect).toBe("error");
    const plain = setup();
    await plain.cms.public.bySlug("post", "hello");
    await plain.cms.public.list("post", { page: 1 });
    expect(plain.calls.map((c) => c.init.redirect === undefined || c.init.redirect === "follow")).toEqual([true, true]);
  });
});

describe("types", () => {
  it("rejects a typo in an operator, a direction or an option at compile time", () => {
    // Checked by `npm run typecheck`, which covers this file. Nothing here runs.
    const compileOnly = () => {
      const cms = createClient({ baseUrl: BASE });
      // @ts-expect-error not an operator
      void cms.public.list("post", { filter: [{ field: "A", op: "equals", value: "x" }] });
      // @ts-expect-error not a direction
      void cms.public.list("post", { sort: { field: "A", direction: "descending" } });
      // @ts-expect-error a near filter takes a point, not text
      void cms.public.list("post", { filter: [{ field: "A", op: "near", value: "1,2,3" }] });
      // @ts-expect-error include is a list of names
      void cms.public.list("post", { include: "Author" });
      // @ts-expect-error the server takes one sort
      void cms.public.list("post", { sort: ["A", "B"] });
      // @ts-expect-error the token is text
      void cms.public.bySlug("post", "x", { preview: 1 });
      // @ts-expect-error no such option
      void cms.public.bySlug("post", "x", { previewToken: "t" });
    };
    expect(typeof compileOnly).toBe("function");
  });
});
