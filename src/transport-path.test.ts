import { describe, expect, it } from "vitest";
import { ApiKeyAuthenticator } from "./auth";
import { Transport } from "./transport";

function transport(baseUrl: string) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    calls.push(url);
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, transport: new Transport(baseUrl, new ApiKeyAuthenticator("bcms_secret"), fetchImpl) };
}

describe("Transport.send path check", () => {
  // The path is appended to the base URL. With a base URL that has no path, "@h/x" and ".h/x"
  // would name another host, and "//h/x" a protocol relative one, and the bearer key would go there.
  for (const path of ["@evil.test/x", ".evil.test/x", "//evil.test/x", "api/x", ":8080/x", ""]) {
    it(`refuses ${JSON.stringify(path)} before any request`, async () => {
      const { calls, transport: t } = transport("https://cms.test");
      await expect(t.request({ method: "GET", path })).rejects.toBeInstanceOf(TypeError);
      expect(calls).toHaveLength(0);
    });
  }

  it("sends a path that starts with a single slash", async () => {
    const { calls, transport: t } = transport("https://cms.test");
    await t.request({ method: "GET", path: "/api/x" });
    expect(calls).toEqual(["https://cms.test/api/x"]);
  });
});
