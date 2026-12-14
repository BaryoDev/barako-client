# The slice generator

`scripts/generate.mjs` turns core's OpenAPI document into typed slices for `client.use()`. This note
records what was tried, the numbers, the choice and how to change the pin.

## What a slice needs from a generator

1. One slice per tag, so `client.api.<tag>` holds that tag's methods and nothing else.
2. Output that can be committed and reviewed as a diff.
3. A swappable transport, so a slice calls the base client and brings no HTTP stack, auth or retry of its own.
4. No npm runtime dependency, so the README promise "no runtime dependencies" stays true.

## Tried

Both were run on `openapi/core.json` as pinned (commit 61dfba8b in `openapi/SOURCE`, 358 operations, 47 tags).

| Candidate | Output | Result |
| --- | --- | --- |
| `openapi-typescript` 7.13.0 | 26,800 lines, one file | Types only: a `paths` map and an `operations` map. No methods, no grouping by tag, no transport. It meets 4 and half of 2, and a method layer would still have to be written by hand. |
| `@hey-api/openapi-ts` 0.99.0, default plugins | 26,870 lines in 16 files, about 1,400 of them a vendored client | Methods named from the served operation id (`barakoCmsFeaturesConnectorsListConnectorsEndpoint`), flat and not grouped by tag. It sends through its own fetch client, so auth, the tenant header, the contract check and the refresh would have to be rebuilt on it. Needs no npm runtime package. It meets 4 and fails 1 and 3 as configured. I did not try its tag grouping options or a custom client plugin. |

Not tried: Kiota (needs `@microsoft/kiota-*` packages at runtime, as I understand its TypeScript output, and organizes by path), Orval, NSwag's TypeScript output, swagger-typescript-api. Each of those either needs a runtime package or its own HTTP layer, which fails 3 or 4, and I did not install them.

## Chosen

An in-repo script, `scripts/generate.mjs`, about 700 lines with no dependency. The owner ruled on 2026-12-14 that generated slices import only the base client and that either a generator with no runtime package or a script written here is fine. Neither tried generator gave method names the client can keep stable, and one needs a transport rewrite, so the script is the smaller thing to keep. It reads OpenAPI 3.0, as core serves, and nothing else.

There is no generator package to pin. What is pinned is the input: `openapi/core.json`, a copy of core's `openapi/baseline.json`, with the core repository, commit, blob and the file's sha256 in `openapi/SOURCE`. `npm run generate:check` fails when the file does not match the sha256 in `SOURCE`, so the pin cannot drift from the file.

## What it writes

For the tags in `scripts/generate.config.json` it writes into `src/api/`:

- one file per tag (`connectors.ts`): a `<Tag>Methods` interface and a `<tag>Tag(request)` function
- `schemas.ts`: the types those methods use, and only those
- `index.ts`: one slice per module, `coreApi` for the tags whose module is `null`
- `skipped-and-untyped.md`: the operations it did not generate and the ones with no typed response

Generated files import only types from the base client (`../http`, `../slice`) and each other, so the main bundle is unchanged and the package keeps no runtime dependency.

Types: a response property is present unless the document marks it nullable, and then it is `T | null`. A request property is optional, because the document marks almost none as required. A schema that lists `required` is believed in both places. A schema used to send and to receive is written twice, the second as `<Name>Input`. A query parameter is optional even when the document marks it required, because it marks a parameter required when the server gives it a default.

Skipped, and named in the report: a request body that is not JSON (multipart, form encoded, `*/*`), a response that is not JSON, a header or cookie parameter, and a query parameter that is not a scalar or a list of scalars. A 2xx with no schema is emitted as `unknown` and listed.

## Method names

The client names methods, because the served operation ids are C# type names that change when core renames a class. The rule is in `methodName` and uses the tag, the HTTP verb and the shape of the path after `/api` and after the tag's main root:

- no extra words: `GET` is `list` (`get` when the path ends in a placeholder), `POST` is `create`, `PUT` is `update`, `PATCH` is `patch`, `DELETE` is `remove`
- extra words: `GET` is `get` plus the words when the path ends in a placeholder and `list` plus the words otherwise, `POST` is `create` plus the words after a placeholder and the words alone otherwise (`restore`, `test`), `PUT`, `PATCH` and `DELETE` are `update`, `patch` and `remove` plus the words

`scripts/generate.overrides.json` holds the names the rule gets wrong, keyed by `"METHOD /path"`. Generation fails, and writes nothing, when two operations of a tag would get one name, when an override names an operation the document does not have, and when a tag has no module in the config. Over the whole document the rule collides three times, and the three are overridden, along with the `erase` routes, which the rule would call `removeErase`.

## Numbers

| | Operations | Generated lines |
| --- | --- | --- |
| The tag generated now (`Connectors`) | 8 | 154 code lines (47 methods, 91 types, 16 slice) plus a 17 line report, 19 code lines per operation |
| Every tag, as a measurement only | 353 of 358 | 10,943 lines in 50 files, 31 per operation |

Every tag is under the 12,000 line mark in the spec, so shipping the whole core slice does not need to split by tag. The five skipped operations: `GET /api/contents` and `GET /api/workflow-runs` (their `status` query parameter is a schema reference, which the generator does not read yet), `POST /api/auth/facebook/data-deletion` (form encoded), `POST /api/import/spreadsheet` (multipart) and `POST /api/me/switch` (`*/*`).

## Before slice 2 generates more tags

A slice call sends through `Transport.request` with only the method, path, query, body, `signal` and `timeoutMs`. It cannot set `credentialed`, `noRetry` or `redact`, and the hand-written calls set them where a request carries a secret. Slice 2 must not generate the `Auth` tag, or any operation whose body or query carries a password, token, code or secret (`POST /api/auth/login`, `/mfa/verify`, `/magic-link/confirm`, `/refresh`, `GET /api/auth/magic-link/confirm` with its `token` query, and the `ExternalAuth` tag), until a generated call gets the same credentialed, no retry and redaction handling as the hand-written auth calls in `src/resources/auth.ts`. Either those operations stay skipped and are listed in the report, or `SliceRequestOptions` gains flags the config sets per operation and `sliceRequest` maps to `credentialed`, `noRetry` and `redact`. That work is slice 2's, and `Auth` stays out of `tags` until it is done.

Every request path a slice sends is checked by `routeProblem` in `src/path.ts`, the check `resources` uses: it must start with `/api/`, so the two `/ofrep/v1/...` routes of `FeatureFlags` are refused at call time. Slice 2 skips them or widens the check on purpose. `Transport.send` also refuses any path that does not start with a single `/`.

## Changing the pin by hand

1. Download the file from core at the commit to pin: `gh api -H "Accept: application/vnd.github.raw" "repos/BaryoDev/barakoCMS/contents/openapi/baseline.json?ref=<commit>" > openapi/core.json`
2. Put the commit, the blob (`gh api "repos/BaryoDev/barakoCMS/contents/openapi/baseline.json?ref=<commit>" --jq .sha`) and `shasum -a 256 openapi/core.json` in `openapi/SOURCE`.
3. Read the new document for example tokens before committing, since gitleaks scans it.
4. Run `npm run generate`. Fix any failure it names: add a module for a new tag, add an override for a name clash, drop one for a route that is gone.
5. Run `npm run generate:check`, `npm test` and `npm run build`.

To generate another tag, add it to `tags` in `scripts/generate.config.json` and run `npm run generate`.
