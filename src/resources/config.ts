import { callOpts, type CallOptions } from "../http";
import type { Transport } from "../transport";
import type { ConfigApplyOptions, ConfigDocument, ConfigExportOptions, ConfigPlan } from "../types";

export interface ConfigResource {
  /** The tenant's configuration as one document (GET /api/config/export). `sections` and `types` narrow
   *  it. Needs the `manage_config` capability. A section the key may not read is named under
   *  `withheld` and left out. */
  export(opts?: ConfigExportOptions & CallOptions): Promise<ConfigDocument>;
  /** What applying a document would change (POST /api/config/plan). Writes nothing. Core answers 200 even
   *  when the plan cannot be applied: read `errors`, `refusals` and each section's `errors`, `refusals`
   *  and `conflicts` in the plan. It rejects with `BarakoError` only for a document it cannot read at all
   *  (400) or a caller who may not plan (403), with the plan as `body`. */
  plan(document: ConfigDocument, opts?: CallOptions): Promise<ConfigPlan>;
  /** Converge the tenant to a document, all of it or none (POST /api/config/apply). A plan with a
   *  destructive change is refused with 409 unless `allowDestructive` is true. Every refusal (400, 403
   *  and 409) carries the plan as `body`, and nothing is written. */
  apply(document: ConfigDocument, opts?: ConfigApplyOptions & CallOptions): Promise<ConfigPlan>;
}

export function configResource(transport: Transport): ConfigResource {
  return {
    export: async (opts) =>
      transport.request<ConfigDocument>({
        method: "GET",
        path: "/api/config/export",
        query: {
          sections: opts?.sections?.length ? opts.sections.join(",") : undefined,
          types: opts?.types?.length ? opts.types.join(",") : undefined,
        },
        ...callOpts(opts),
      }),

    plan: async (document, opts) =>
      transport.request<ConfigPlan>({ method: "POST", path: "/api/config/plan", body: { document }, ...callOpts(opts) }),

    apply: async (document, opts) =>
      transport.request<ConfigPlan>({
        method: "POST",
        path: "/api/config/apply",
        body: { document, allowDestructive: opts?.allowDestructive === true },
        ...callOpts(opts),
      }),
  };
}
