import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { createClient } from "./index";
import { coreApi } from "./api/index";

const BASE = "https://cms.test/barakocms-api";

/** A fake fetch that records each call and answers 200 with `{}` or 204 with no body. */
function recorder() {
  const calls: Array<{ url: string; method: string; body: string | undefined; contentType: string | undefined }> = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      method: String(init.method),
      body: init.body as string | undefined,
      contentType: (init.headers as Record<string, string>)["Content-Type"],
    });
    return init.method === "DELETE" ? new Response(null, { status: 204 }) : new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  return Object.assign(fn, { calls });
}

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));

describe("the generated Connectors tag", () => {
  it("A_generated_call_for_each_verb_sends_the_method_path_query_and_body_the_document_names", async () => {
    const fetchImpl = recorder();
    const api = createClient({ baseUrl: BASE, apiKey: "bcms_secret", fetch: fetchImpl }).use(coreApi).api.connectors;
    const save = { name: "Billing", baseUrl: "https://billing.example.test", enabled: true };

    // each row: the call, then the route the document names for it
    const rows: Array<[() => Promise<unknown>, string, string, string?]> = [
      [() => api.list({ deleted: true, page: 2, pageSize: 25, sortOrder: "desc" }), "GET", "/api/connectors?deleted=true&page=2&pageSize=25&sortOrder=desc"],
      [() => api.list(), "GET", "/api/connectors"],
      [() => api.create(save), "POST", "/api/connectors", JSON.stringify(save)],
      [() => api.get("billing"), "GET", "/api/connectors/billing"],
      [() => api.update("billing", save), "PUT", "/api/connectors/billing", JSON.stringify(save)],
      [() => api.remove("billing"), "DELETE", "/api/connectors/billing"],
      [() => api.erase("billing"), "DELETE", "/api/connectors/billing/erase"],
      [() => api.restore("billing"), "POST", "/api/connectors/billing/restore"],
      [() => api.test("a b"), "POST", "/api/connectors/a%20b/test"],
    ];
    for (const [call] of rows) await call();

    expect(fetchImpl.calls).toHaveLength(rows.length);
    rows.forEach(([, method, path, body], i) => {
      const sent = fetchImpl.calls[i];
      expect(`${sent.method} ${sent.url}`).toBe(`${method} ${BASE}${path}`);
      expect(sent.body).toBe(body);
      expect(sent.contentType).toBe(body === undefined ? undefined : "application/json");
    });

    // the routes called are exactly the routes the pinned document lists for the tag, so a route
    // the document adds or drops shows here as well as in the generated file
    const doc = read("../openapi/core.json");
    const fromDocument = Object.entries(doc.paths as Record<string, Record<string, { tags?: string[] }>>)
      .flatMap(([path, item]) =>
        Object.entries(item)
          .filter(([, op]) => op.tags?.includes("Connectors"))
          .map(([method]) => `${method.toUpperCase()} ${path.replace(/\{[^}]+\}/g, "{}")}`),
      )
      .sort();
    const called = [...new Set(rows.map(([, method, path]) => `${method} ${path.split("?")[0].replace(/\/(billing|a%20b)/, "/{}")}`))].sort();
    expect(called).toEqual(fromDocument);
    expect(fromDocument.length).toBeGreaterThan(0);
  });

  it("a write that can carry a secret is refused over plain http, and a read is not", async () => {
    const fetchImpl = recorder();
    const api = createClient({ baseUrl: "http://cms.example.test", fetch: fetchImpl }).use(coreApi).api.connectors;
    const save = { name: "Billing", secrets: { key: "value" }, inbound: { secret: "s" } };
    await expect(api.create(save)).rejects.toThrow(/plain http/);
    await expect(api.update("billing", save)).rejects.toThrow(/plain http/);
    expect(fetchImpl.calls).toHaveLength(0);
    // the reads, and the calls with no body, are not marked, so they behave as before
    await api.list();
    await api.get("billing");
    await api.restore("billing");
    expect(fetchImpl.calls).toHaveLength(3);

    const secure = recorder();
    await createClient({ baseUrl: "https://cms.example.test", fetch: secure }).use(coreApi).api.connectors.create(save);
    expect(secure.calls).toHaveLength(1);
  });

  it("the slice names itself core and carries no module", () => {
    expect(coreApi.name).toBe("core");
    expect(coreApi.module).toBeNull();
    expect(Object.keys(coreApi.tags)).toEqual(["connectors"]);
  });
});

describe("the package", () => {
  it("The_published_dependencies_are_still_empty", () => {
    const pkg = read("../package.json");
    expect(pkg.name).toBe("@baryodev/barako-client");
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
  });
});
