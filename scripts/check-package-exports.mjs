#!/usr/bin/env node
// Checks the published shape of @baryodev/barako-client after `npm run build`:
//
//   - dist/service.js, dist/service.cjs, dist/service.d.ts and dist/service.d.cts exist, and the
//     "./service" export gives each of import and require its own declaration file
//   - a packed tarball resolves "@baryodev/barako-client/service" by import and by require
//   - the main entry (dist/index.js, dist/index.cjs and the two declaration files) imports no Node
//     built-in and refers to no Node types, so a browser or edge bundle that takes only the main entry
//     never meets node:crypto
//   - package.json has no runtime dependencies
//
// Usage: node scripts/check-package-exports.mjs [root]   (root defaults to the current directory)
// Exit 0 when every check holds, 1 when one fails. Each failure prints one line starting "FAIL".
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? process.cwd());
const failures = [];
const fail = (message) => failures.push(message);

const pkgPath = join(root, "package.json");
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));

for (const file of ["dist/service.js", "dist/service.cjs", "dist/service.d.ts", "dist/service.d.cts"]) {
  if (!existsSync(join(root, file))) fail(`${file} is missing`);
}

// A CommonJS consumer under node16 resolution reads a .d.ts as ESM, so each condition names its own.
const service = pkg.exports?.["./service"];
if (service?.import?.types !== "./dist/service.d.ts") fail(`exports["./service"].import.types is not ./dist/service.d.ts`);
if (service?.require?.types !== "./dist/service.d.cts") fail(`exports["./service"].require.types is not ./dist/service.d.cts`);

if (Object.keys(pkg.dependencies ?? {}).length > 0) {
  fail(`package.json has runtime dependencies: ${Object.keys(pkg.dependencies).join(", ")}`);
}

// Every module specifier a built file loads, by import, export-from, dynamic import or require.
function specifiers(text) {
  const found = new Set();
  const patterns = [
    /\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) found.add(match[1]);
  }
  return [...found];
}

const builtins = new Set(builtinModules.flatMap((name) => [name, name.replace(/^node:/, "")]));
for (const file of ["dist/index.js", "dist/index.cjs", "dist/index.d.ts", "dist/index.d.cts"]) {
  const path = join(root, file);
  if (!existsSync(path)) {
    fail(`${file} is missing`);
    continue;
  }
  const text = readFileSync(path, "utf8");
  for (const spec of specifiers(text)) {
    if (spec.startsWith("node:") || builtins.has(spec.split("/")[0])) fail(`${file} loads the Node built-in "${spec}"`);
  }
  for (const match of text.matchAll(/\/\/\/\s*<reference\s+types\s*=\s*["']([^"']+)["']/g)) {
    if (match[1] === "node" || match[1].startsWith("node/") || match[1] === "@types/node") fail(`${file} refers to the Node types`);
  }
}

if (failures.length === 0) {
  const work = mkdtempSync(join(tmpdir(), "barako-exports-"));
  try {
    const out = execFileSync("npm", ["pack", "--silent", "--ignore-scripts", "--pack-destination", work], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    });
    const tarball = out.trim().split("\n").pop();
    const dest = join(work, "node_modules", "@baryodev", "barako-client");
    mkdirSync(dest, { recursive: true });
    execFileSync("tar", ["-xzf", join(work, tarball), "--strip-components=1", "-C", dest]);

    const body = (load) =>
      `const m = ${load};\n` +
      `for (const name of ["verifyDelivery", "computeSignature", "signDelivery", "parseMessage", "tenantMatches"]) {\n` +
      `  if (typeof m[name] !== "function") throw new Error(name + " is not exported");\n` +
      `}\n` +
      `if (typeof m.SeenMessages !== "function") throw new Error("SeenMessages is not exported");\n`;
    const main = (load) => `const c = ${load};\nif (typeof c.createClient !== "function") throw new Error("createClient is not exported");\n`;
    writeFileSync(
      join(work, "check.mjs"),
      body('await import("@baryodev/barako-client/service")') + main('await import("@baryodev/barako-client")'),
    );
    writeFileSync(
      join(work, "check.cjs"),
      body('require("@baryodev/barako-client/service")') + main('require("@baryodev/barako-client")'),
    );
    for (const file of ["check.mjs", "check.cjs"]) {
      try {
        execFileSync(process.execPath, [file], { cwd: work, stdio: ["ignore", "pipe", "pipe"] });
      } catch (error) {
        const detail = String(error.stderr ?? error.message).trim().split("\n")[0];
        fail(`${file === "check.mjs" ? "import" : "require"} of @baryodev/barako-client/service failed: ${detail}`);
      }
    }
  } catch (error) {
    fail(`could not pack and unpack the package: ${String(error.message).split("\n")[0]}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (failures.length > 0) {
  for (const message of failures) console.error(`FAIL ${message}`);
  process.exit(1);
}
console.log("The package exports check passed.");
