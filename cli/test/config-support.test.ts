import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { attendanceProbe, clientVersionLoadedBy, configProbe, versionAtLeast } from "./config-support";

describe("configProbe", () => {
  it("runs the round trip when the route answers and the client has the config calls", () => {
    expect(configProbe(200, "master", "0.8.0")).toEqual({ action: "run" });
    expect(configProbe(200, "5.9.0", "0.9.1")).toEqual({ action: "run" });
    expect(configProbe(200, "master")).toEqual({ action: "run" });
  });

  it("fails on a 404 from 5.9.0 too, since 5.9.0 has the config routes", () => {
    expect(() => configProbe(404, "5.9.0", "0.8.0")).toThrow(/answered 404 on core 5.9.0/);
  });

  it("fails on a 404 from master, from another tag, or with no tag, whatever the client", () => {
    expect(() => configProbe(404, "master", "0.5.0")).toThrow(/answered 404 on core master/);
    expect(() => configProbe(404, "6.0.0", "0.8.0")).toThrow(/404/);
    expect(() => configProbe(404, undefined)).toThrow(/BARAKO_CMS_TAG not set/);
  });

  it("fails on any other status, even on 5.9.0", () => {
    expect(() => configProbe(403, "5.9.0")).toThrow(/403/);
    expect(() => configProbe(500, "master", "0.5.0")).toThrow(/500/);
  });

  it("skips on master and names the version when the client the CLI loads is below 0.8.0", () => {
    const p = configProbe(200, "master", "0.5.0");
    expect(p.action).toBe("skip");
    expect(p.reason).toContain("@baryodev/barako-client 0.5.0");
    expect(p.reason).toContain("0.8.0");
    expect(configProbe(200, "master", "0.7.9").action).toBe("skip");
    expect(configProbe(200, "master", "0.8.0-rc.1").action).toBe("run");
  });
});

describe("attendanceProbe", () => {
  it("runs when the kit is applied, or is already there from an earlier run", () => {
    expect(attendanceProbe(200, "master")).toEqual({ action: "run" });
    expect(attendanceProbe(201, "master")).toEqual({ action: "run" });
    expect(attendanceProbe(409, "master")).toEqual({ action: "run" });
  });

  it("skips on a 404 from a release that has no attendance kit, and says which route", () => {
    for (const tag of ["5.9.0", "5.10.0", "5.10.1"]) {
      const out = attendanceProbe(404, tag);
      expect(out.action).toBe("skip");
      expect(out.reason).toContain(`core ${tag}`);
      expect(out.reason).toContain("/api/content-types/blueprints/attendance");
    }
  });

  it("fails on a 404 from master, from a tag not listed, or with no tag", () => {
    expect(() => attendanceProbe(404, "master")).toThrow(/answered 404 on core master/);
    expect(() => attendanceProbe(404, "6.0.0")).toThrow(/404/);
    expect(() => attendanceProbe(404, undefined)).toThrow(/BARAKO_CMS_TAG not set/);
  });

  it("fails on any other status, even on a release that has no kit", () => {
    expect(() => attendanceProbe(400, "master")).toThrow(/400/);
    expect(() => attendanceProbe(403, "5.9.0")).toThrow(/403/);
    expect(() => attendanceProbe(500, "5.9.0")).toThrow(/500/);
  });
});

describe("versionAtLeast", () => {
  it("compares major, minor and patch as numbers", () => {
    expect(versionAtLeast("0.8.0", "0.8.0")).toBe(true);
    expect(versionAtLeast("0.10.0", "0.8.0")).toBe(true);
    expect(versionAtLeast("1.0.0", "0.8.0")).toBe(true);
    expect(versionAtLeast("0.7.9", "0.8.0")).toBe(false);
    expect(versionAtLeast("0.5.0", "0.8.0")).toBe(false);
  });
});

describe("clientVersionLoadedBy", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("reads the version of the package node resolves from the CLI's file", () => {
    dir = mkdtempSync(join(tmpdir(), "barako-cv-"));
    const pkg = join(dir, "node_modules", "@baryodev", "barako-client");
    mkdirSync(join(pkg, "dist"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@baryodev/barako-client", version: "0.5.0", main: "./dist/index.cjs" }));
    writeFileSync(join(pkg, "dist", "index.cjs"), "module.exports = {};");
    mkdirSync(join(dir, "cli", "dist"), { recursive: true });
    expect(clientVersionLoadedBy(join(dir, "cli", "dist", "main.js"))).toBe("0.5.0");
  });

  it("is undefined when the package is not there", () => {
    dir = mkdtempSync(join(tmpdir(), "barako-cv-"));
    expect(clientVersionLoadedBy(join(dir, "main.js"))).toBeUndefined();
  });

  it("finds the copy this repository installed", () => {
    dir = mkdtempSync(join(tmpdir(), "barako-cv-"));
    const found = clientVersionLoadedBy(join(__dirname, "..", "dist", "main.js"));
    expect(found).toMatch(/^\d+\.\d+\.\d+/);
  });
});
