import { defineConfig } from "tsup";

// No `clean` here: the build script empties dist first, so the two builds cannot delete each other.
export default defineConfig([
  {
    entry: ["src/index.ts"],
    format: ["esm", "cjs"],
    dts: true,
    sourcemap: true,
    outExtension({ format }) {
      return { js: format === "cjs" ? ".cjs" : ".js" };
    },
  },
  // The service helper uses node:crypto, so it is built from its own entry and the main entry
  // never imports it. Nothing is shared between the two builds.
  {
    entry: ["src/service.ts"],
    format: ["esm", "cjs"],
    platform: "node",
    target: "node18",
    // Keep `node:crypto` as written: tsup rewrites it to bare `crypto` otherwise.
    removeNodeProtocol: false,
    dts: true,
    sourcemap: true,
    outExtension({ format }) {
      return { js: format === "cjs" ? ".cjs" : ".js" };
    },
  },
  {
    entry: ["src/cli.ts"],
    format: ["esm"],
    platform: "node",
    target: "node18",
    sourcemap: true,
    banner: { js: "#!/usr/bin/env node" },
  },
]);
