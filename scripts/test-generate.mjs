#!/usr/bin/env node
// Tests for scripts/generate.mjs, against small documents written here. No network, no real core.
// Run: node --test scripts/test-generate.mjs   (npm test runs it)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { GenerateError, MARK, checkPin, generate, methodName, sync, tagFile, tagProperty } from "./generate.mjs";

const json = (schema) => ({ content: { "application/json": { schema } } });
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });

/** A document with one tag, Widgets, and one of each shape the generator reads. */
function document(extra = {}, remove = []) {
  const paths = {
    "/api/widgets": {
      get: {
        tags: ["Widgets"],
        parameters: [
          { in: "query", name: "page", required: true, schema: { type: "integer", format: "int32" } },
          { in: "query", name: "deleted", schema: { type: "boolean", nullable: true } },
        ],
        responses: { 200: { description: "Success", ...json(ref("WidgetPage")) } },
      },
      post: {
        tags: ["Widgets"],
        requestBody: { required: true, ...json(ref("SaveWidget")) },
        responses: { 200: { description: "Success", ...json(ref("Widget")) } },
      },
    },
    "/api/widgets/{id}": {
      get: {
        tags: ["Widgets"],
        parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
        responses: { 200: { description: "Success", ...json(ref("Widget")) } },
      },
      delete: {
        tags: ["Widgets"],
        parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
        responses: { 204: { description: "No Content" } },
      },
    },
    ...extra,
  };
  for (const key of remove) {
    const [method, path] = key.split(" ");
    delete paths[path][method.toLowerCase()];
    if (Object.keys(paths[path]).length === 0) delete paths[path];
  }
  return {
    openapi: "3.0.0",
    info: { title: "Fixture", version: "1" },
    paths,
    components: {
      schemas: {
        Widget: {
          type: "object",
          properties: {
            id: { type: "string", format: "guid" },
            name: { type: "string" },
            note: { type: "string", nullable: true },
            kind: { type: "string", enum: ["small", "large"] },
            tags: { type: "array", items: { type: "string" } },
            extra: { type: "object", additionalProperties: { type: "string" } },
          },
        },
        SaveWidget: { type: "object", properties: { name: { type: "string" }, note: { type: "string", nullable: true } } },
        WidgetPage: { type: "object", properties: { items: { type: "array", items: ref("Widget") }, page: { type: "integer" } } },
      },
    },
  };
}

const config = (extra = {}) => ({ out: "src/api", modules: { Widgets: null }, ...extra });
const run = (doc, cfg = config(), overrides = {}) => generate({ doc, config: cfg, overrides });
const tagFileOf = (result) => result.files.get("widgets.ts");

test("Generating_twice_gives_no_diff", () => {
  const first = run(document());
  const second = run(document());
  assert.deepEqual([...first.files], [...second.files]);
  assert.ok(first.files.size > 0);

  // on disk: a run writes the files, a check finds nothing to change, and a hand edit is found
  const root = mkdtempSync(join(tmpdir(), "barako-generate-"));
  try {
    assert.ok(sync({ root, config: config(), files: first.files, check: false }).length > 0);
    assert.deepEqual(sync({ root, config: config(), files: second.files, check: true }), []);
    assert.deepEqual(sync({ root, config: config(), files: second.files, check: false }), []);
    writeFileSync(join(root, "src/api/widgets.ts"), `${tagFileOf(first)}// edited\n`);
    assert.deepEqual(sync({ root, config: config(), files: second.files, check: true }), ["src/api/widgets.ts"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A_route_the_document_adds_appears_as_a_method", () => {
  const added = {
    "/api/widgets/{id}/archive": {
      post: {
        tags: ["Widgets"],
        parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
        responses: { 200: { description: "Success", ...json(ref("Widget")) } },
      },
    },
  };
  const before = tagFileOf(run(document()));
  const after = tagFileOf(run(document(added)));
  assert.doesNotMatch(before, /archive\(/);
  assert.match(after, /archive\(id: string, opts\?: CallOptions\): Promise<Widget>;/);
  assert.match(after, /archive: \(id, opts\) => request\(\{ method: "POST", path: "\/api\/widgets\/\{id\}\/archive", params: \{ id \}, opts \}\)/);
});

test("A_route_the_document_removes_disappears", () => {
  const before = tagFileOf(run(document()));
  const after = tagFileOf(run(document({}, ["DELETE /api/widgets/{id}"])));
  assert.match(before, /remove\(id: string/);
  assert.doesNotMatch(after, /remove\(/);
  assert.doesNotMatch(after, /remove:/);
  assert.match(after, /get\(id: string/);
});

test("A_tag_with_no_module_mapping_fails_naming_the_tag", () => {
  const gadgets = { "/api/gadgets": { get: { tags: ["Gadgets"], responses: { 200: { description: "Success" } } } } };
  assert.throws(() => run(document(gadgets)), (e) => e instanceof GenerateError && /Gadgets/.test(e.message) && !/Widgets/.test(e.message));
  // a tag that is not selected still has to be mapped, so a new tag in core is seen at once
  assert.throws(() => run(document(gadgets), config({ tags: ["Widgets"] })), /Gadgets/);
  // and mapped, it passes
  assert.doesNotThrow(() => run(document(gadgets), config({ modules: { Widgets: null, Gadgets: "gadgets" } })));
  // a module name that is not a name is refused
  assert.throws(() => run(document(), config({ modules: { Widgets: "Not A Name" } })), /Widgets/);
});

test("An_operation_the_generator_cannot_send_is_listed_and_not_emitted", () => {
  const unsendable = {
    "/api/widgets/import": {
      post: {
        tags: ["Widgets"],
        requestBody: { content: { "multipart/form-data": { schema: { type: "object" } } } },
        responses: { 200: { description: "Success", ...json(ref("Widget")) } },
      },
    },
    "/api/widgets/export": {
      get: {
        tags: ["Widgets"],
        responses: { 200: { description: "Success", content: { "application/xml": { schema: { type: "string" } } } } },
      },
    },
    "/api/widgets/trace": {
      get: { tags: ["Widgets"], parameters: [{ in: "header", name: "X-Trace", schema: { type: "string" } }], responses: { 204: { description: "No Content" } } },
    },
    "/api/widgets/open": {
      post: { tags: ["Widgets"], requestBody: { content: { "*/*": { schema: { type: "string" } } } }, responses: { 204: { description: "No Content" } } },
    },
  };
  const result = run(document(unsendable));
  assert.equal(result.skipped.length, 4);
  assert.equal(result.counts.generated, 4);
  const source = tagFileOf(result);
  for (const gone of ["import", "export", "trace", "open"]) assert.doesNotMatch(source, new RegExp(`\\b${gone}\\b[(:]`));
  assert.doesNotMatch(source, /widgets\/import/);
  const report = result.files.get("skipped-and-untyped.md");
  assert.match(report, /POST \/api\/widgets\/import \(Widgets\): the request body is multipart\/form-data/);
  assert.match(report, /GET \/api\/widgets\/export \(Widgets\): the response is application\/xml/);
  assert.match(report, /GET \/api\/widgets\/trace \(Widgets\): a header parameter, X-Trace/);
  assert.match(report, /POST \/api\/widgets\/open \(Widgets\): the request body is \*\/\*/);
});

test("An_operation_with_no_typed_response_is_emitted_as_unknown_and_listed", () => {
  const untyped = {
    "/api/widgets/ping": { get: { tags: ["Widgets"], responses: { 200: { description: "Success" } } } },
    "/api/widgets/any": { get: { tags: ["Widgets"], responses: { 200: { description: "Success", content: { "application/json": {} } } } } },
  };
  const result = run(document(untyped));
  assert.match(tagFileOf(result), /listPing\(opts\?: CallOptions\): Promise<unknown>;/);
  assert.match(tagFileOf(result), /listAny\(opts\?: CallOptions\): Promise<unknown>;/);
  assert.match(result.files.get("skipped-and-untyped.md"), /- GET \/api\/widgets\/any \(Widgets\)\n- GET \/api\/widgets\/ping \(Widgets\)/);
});

test("Two_operations_that_would_get_one_name_fail_the_generation", () => {
  const twin = {
    "/api/widgets/{slug}": {
      get: {
        tags: ["Widgets"],
        parameters: [{ in: "path", name: "slug", required: true, schema: { type: "string" } }],
        responses: { 200: { description: "Success", ...json(ref("Widget")) } },
      },
    },
  };
  assert.throws(() => run(document(twin)), GenerateError);
  assert.throws(() => run(document(twin)), (e) => /GET \/api\/widgets\/\{id\}/.test(e.message) && /GET \/api\/widgets\/\{slug\}/.test(e.message) && /Widgets\.get/.test(e.message));
  // an override gives one of them another name and the generation passes
  const result = run(document(twin), config(), { "GET /api/widgets/{slug}": "getBySlug" });
  assert.match(tagFileOf(result), /getBySlug\(slug: string/);
});

test("An_override_that_names_no_operation_fails", () => {
  assert.throws(() => run(document(), config(), { "GET /api/gone": "list" }), /names an operation the document does not have/);
  assert.throws(() => run(document(), config(), { "GET /api/widgets": "Not-A-Name" }), /not a method name/);
  assert.match(tagFileOf(run(document(), config(), { "GET /api/widgets": "all" })), /all\(query\?: WidgetsAllQuery/);
});

test("The_pin_must_match_the_document", () => {
  const text = '{"a":1}\n';
  const sha = "4f6a2a4e9b0c1e8e0e0b5b44c5e3f0a2d3b8e8d3a1f5c0b2d9e7a6b5c4d3e2f1";
  const pin = (hash) => `repository: BaryoDev/barakoCMS\ncommit: abc\npath: openapi/baseline.json\nsha256: ${hash}\n`;
  assert.throws(() => checkPin(text, pin(sha)), /does not match the pin/);
  assert.doesNotThrow(() => checkPin(text, pin(createHash("sha256").update(text).digest("hex"))));
  assert.throws(() => checkPin(text, "repository: x\n"), /pin file has no commit/);
});

test("Method_names_follow_the_rule", () => {
  const table = [
    ["get", [], "list"],
    ["post", [], "create"],
    ["get", ["{slug}"], "get"],
    ["put", ["{slug}"], "update"],
    ["patch", ["{slug}"], "patch"],
    ["delete", ["{slug}"], "remove"],
    ["post", ["{slug}", "restore"], "restore"],
    ["post", ["{slug}", "test"], "test"],
    ["get", ["role-mappings"], "listRoleMappings"],
    ["put", ["settings"], "updateSettings"],
    ["delete", ["{id}", "passkeys", "{pid}"], "removePasskeys"],
    ["get", ["{id}", "passkeys", "{pid}"], "getPasskeys"],
    ["post", ["{id}", "passkeys"], "passkeys"],
    ["post", ["{id}", "passkeys", "{pid}"], "createPasskeys"],
  ];
  for (const [method, rest, name] of table) assert.equal(methodName(method, rest), name, `${method} ${rest.join("/")}`);
  assert.throws(() => methodName("head", []), /no naming rule/);
  assert.equal(tagProperty("Connectors"), "connectors");
  assert.equal(tagProperty("ApiKeys"), "apiKeys");
  assert.equal(tagProperty("AI"), "ai");
  assert.equal(tagFile("ConnectorDeliveries"), "connector-deliveries");
  assert.equal(tagFile("AI"), "ai");
});

test("The_main_root_of_a_tag_is_left_out_of_its_method_names", () => {
  const nested = {
    "/api/widgets/{id}/parts": {
      get: {
        tags: ["Widgets"],
        parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
        responses: { 200: { description: "Success", ...json({ type: "array", items: ref("Widget") }) } },
      },
    },
  };
  const source = tagFileOf(run(document(nested)));
  assert.match(source, /listParts\(id: string, opts\?: CallOptions\): Promise<Widget\[\]>;/);
  assert.match(source, /^ {2}list\(query\?: WidgetsListQuery/m);
});

test("Types_follow_the_document", () => {
  const result = run(document());
  const schemas = result.files.get("schemas.ts");
  // a response property is present unless the document says it is nullable
  assert.match(schemas, /export interface Widget \{[\s\S]*?\n {2}id: string;/);
  assert.match(schemas, /\n {2}note: string \| null;/);
  assert.match(schemas, /\n {2}kind: "small" \| "large";/);
  assert.match(schemas, /\n {2}tags: string\[\];/);
  assert.match(schemas, /\n {2}extra: Record<string, string>;/);
  assert.match(schemas, /\n {2}items: Widget\[\];/);
  // a request property is optional, because the document lists almost none as required
  assert.match(schemas, /export interface SaveWidget \{\n {2}name\?: string;\n {2}note\?: string \| null;\n\}/);
  // a query parameter is optional even when the document marks it required, and null is dropped
  assert.match(tagFileOf(result), /export interface WidgetsListQuery \{\n {2}page\?: number;\n {2}deleted\?: boolean;\n\}/);
  // the method takes the body first and the call options last
  assert.match(tagFileOf(result), /create\(body: SaveWidget, opts\?: CallOptions\): Promise<Widget>;/);
});

test("A_schema_the_document_marks_required_is_believed", () => {
  const doc = document();
  doc.components.schemas.SaveWidget.required = ["name"];
  doc.components.schemas.Widget.required = ["id"];
  const schemas = run(doc).files.get("schemas.ts");
  assert.match(schemas, /export interface SaveWidget \{\n {2}name: string;\n {2}note\?: string \| null;/);
  assert.match(schemas, /export interface Widget \{\n {2}id: string;\n {2}name\?: string;/);
});

test("A_schema_used_to_send_and_to_receive_is_written_twice", () => {
  const doc = document();
  doc.paths["/api/widgets"].post.requestBody = { required: true, ...json(ref("Widget")) };
  const result = run(doc);
  const schemas = result.files.get("schemas.ts");
  assert.match(schemas, /export interface Widget \{\n {2}id: string;/);
  assert.match(schemas, /export interface WidgetInput \{\n {2}id\?: string;/);
  assert.match(tagFileOf(result), /create\(body: WidgetInput,/);
});

test("A_path_placeholder_with_no_declared_parameter_fails", () => {
  const broken = document();
  broken.paths["/api/widgets/{id}"].get.parameters = [];
  assert.throws(() => run(broken), /has \{id\} in its path and declares no such path parameter/);
});

test("An_operation_with_more_or_fewer_than_one_tag_fails", () => {
  const doc = document();
  doc.paths["/api/widgets"].get.tags = [];
  assert.throws(() => run(doc), /GET \/api\/widgets has 0 tags/);
});

test("A_stale_generated_file_is_found_and_removed_but_a_hand_written_one_is_kept", () => {
  const root = mkdtempSync(join(tmpdir(), "barako-generate-"));
  try {
    const files = run(document()).files;
    sync({ root, config: config(), files, check: false });
    const dir = join(root, "src/api");
    const generatedTail = readFileSync(join(dir, "widgets.ts"), "utf8");
    writeFileSync(join(dir, "gone.ts"), generatedTail);
    writeFileSync(join(dir, "mine.ts"), "export const mine = 1;\n");
    // a folder, such as a hand-written __tests__, is neither read nor removed
    mkdirSync(join(dir, "__tests__"));
    writeFileSync(join(dir, "__tests__", "a.test.ts"), "export {};\n");
    // a hand-written file that quotes the mark below its first line is not generated
    writeFileSync(join(dir, "quotes.ts"), `export const note = 1;\n// ${MARK}\n`);
    assert.deepEqual(sync({ root, config: config(), files, check: true }), ["src/api/gone.ts (stale, no longer generated)"]);
    sync({ root, config: config(), files, check: false });
    assert.deepEqual(readdirSync(dir).filter((f) => ["gone.ts", "mine.ts", "quotes.ts", "__tests__"].includes(f)).sort(), ["__tests__", "mine.ts", "quotes.ts"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Generated_files_import_only_the_base_client_and_each_other", () => {
  const dir = join(fileURLToPath(new URL("..", import.meta.url)), "src/api");
  const allowed = /^(\.\.\/(http|slice)|\.\/[a-z0-9-]+)$/;
  let seen = 0;
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
    const text = readFileSync(join(dir, name), "utf8");
    for (const m of text.matchAll(/\bfrom\s+"([^"]+)"/g)) {
      seen++;
      assert.match(m[1], allowed, `${name} imports ${m[1]}`);
    }
  }
  assert.ok(seen > 0);
});

test("The_committed_files_are_what_the_generator_writes", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const cfg = JSON.parse(readFileSync(join(root, "scripts/generate.config.json"), "utf8"));
  const doc = JSON.parse(readFileSync(join(root, cfg.input), "utf8"));
  const overrides = JSON.parse(readFileSync(join(root, cfg.overrides), "utf8"));
  checkPin(readFileSync(join(root, cfg.input), "utf8"), readFileSync(join(root, cfg.pin), "utf8"));
  const { files } = generate({ doc, config: cfg, overrides });
  assert.deepEqual(sync({ root, config: cfg, files, check: true }), []);
});

test("A_request_that_sends_a_secret_is_marked_credentialed", () => {
  const doc = document({
    "/api/widgets/keys": {
      post: {
        tags: ["Widgets"],
        requestBody: { required: true, ...json(ref("SaveKey")) },
        responses: { 200: { description: "Success", ...json(ref("Widget")) } },
      },
      put: {
        tags: ["Widgets"],
        requestBody: { required: true, ...json(ref("SaveWidget")) },
        responses: { 200: { description: "Success", ...json(ref("Widget")) } },
      },
    },
    "/api/widgets/loop": {
      post: {
        tags: ["Widgets"],
        requestBody: { required: true, ...json(ref("Loop")) },
        responses: { 204: { description: "No Content" } },
      },
    },
    "/api/widgets/confirm": {
      get: {
        tags: ["Widgets"],
        parameters: [{ in: "query", name: "token", schema: { type: "string" } }],
        responses: { 204: { description: "No Content" } },
      },
    },
  });
  // a secret three levels down, through a reference and an array
  doc.components.schemas.SaveKey = { type: "object", properties: { label: { type: "string" }, parts: { type: "array", items: ref("KeyPart") } } };
  doc.components.schemas.KeyPart = { type: "object", properties: { inner: ref("KeyInner") } };
  doc.components.schemas.KeyInner = { type: "object", properties: { apiKey: { type: "string" } } };
  // a schema that refers to itself must not loop
  doc.components.schemas.Loop = { type: "object", properties: { next: ref("Loop"), name: { type: "string" } } };
  const source = tagFileOf(run(doc));
  assert.match(source, /request\(\{ method: "POST", path: "\/api\/widgets\/keys", body, credentialed: true, opts \}\)/);
  assert.match(source, /request\(\{ method: "GET", path: "\/api\/widgets\/confirm", query, credentialed: true, opts \}\)/);
  // no secret in the body, in a read, or in a self referring schema: not marked
  assert.match(source, /request\(\{ method: "PUT", path: "\/api\/widgets\/keys", body, opts \}\)/);
  assert.match(source, /request\(\{ method: "POST", path: "\/api\/widgets\/loop", body, opts \}\)/);
  assert.match(source, /list: \(query, opts\) => request\(\{ method: "GET", path: "\/api\/widgets", query, opts \}\)/);
  assert.match(source, /get: \(id, opts\) => request\(\{ method: "GET", path: "\/api\/widgets\/\{id\}", params: \{ id \}, opts \}\)/);
});
