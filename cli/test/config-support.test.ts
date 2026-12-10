import { describe, expect, it } from "vitest";
import { configProbe } from "./config-support";

describe("configProbe", () => {
  it("runs the round trip when the route answers", () => {
    expect(configProbe(200, "master")).toBe("run");
    expect(configProbe(200, "5.9.0")).toBe("run");
  });

  it("skips only on a 404 from the pinned release that predates the routes", () => {
    expect(configProbe(404, "5.9.0")).toBe("skip");
  });

  it("fails on a 404 from master, from another tag, or with no tag", () => {
    expect(() => configProbe(404, "master")).toThrow(/answered 404 on core master/);
    expect(() => configProbe(404, "6.0.0")).toThrow(/404/);
    expect(() => configProbe(404, undefined)).toThrow(/BARAKO_CMS_TAG not set/);
  });

  it("fails on any other status, even on 5.9.0", () => {
    expect(() => configProbe(403, "5.9.0")).toThrow(/403/);
    expect(() => configProbe(500, "master")).toThrow(/500/);
  });
});
