import { asBytes, type Bytes } from "./sign";

/**
 * What a `Publish` step sends: the id, the topic, the type, the tenant and the payload the step
 * named. The payload holds text values only. Core builds it in `PublishAction.NewMessage`.
 */
export interface ServiceMessage {
  /** The id in the signed body, lower case. Deduplicate on this, not on `X-Barako-Delivery`, which is unsigned. */
  messageId: string;
  topic: string;
  messageType: string;
  tenant: string;
  createdAt: string;
  payload: Record<string, string>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

function blank(value: unknown): boolean {
  return typeof value !== "string" || value.trim().length === 0;
}

/** A text value that may be absent: the template's envelope leaves a missing topic empty. */
function optionalText(value: unknown): string | null {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : null;
}

/**
 * The message in a verified body, or null when the body is not a message this helper understands:
 * not JSON, no id or a zero id, no type, no tenant, or a payload that is not an object of text
 * values. Verify the signature first, and parse the same bytes.
 *
 * Compared with the template's parser it is stricter on names (only the camelCase names core writes,
 * not any case) and on a payload value that is null, and looser on `createdAt`, which only has to be
 * text.
 */
export function parseMessage(body: Bytes): ServiceMessage | null {
  let json: unknown;
  try {
    // A byte order mark is kept, so it fails to parse, as it does for the template.
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(asBytes(body)));
  } catch {
    return null;
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) return null;
  const envelope = json as Record<string, unknown>;

  const id = envelope.messageId;
  if (typeof id !== "string" || !UUID.test(id) || id.toLowerCase() === ZERO_UUID) return null;
  if (blank(envelope.messageType) || blank(envelope.tenant)) return null;

  const topic = optionalText(envelope.topic);
  const createdAt = optionalText(envelope.createdAt);
  if (topic === null || createdAt === null) return null;

  const payload = envelope.payload;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  // The parsed object is returned as it is, so a key named __proto__ stays an own property.
  for (const value of Object.values(payload as Record<string, unknown>)) {
    if (typeof value !== "string") return null;
  }

  return {
    messageId: id.toLowerCase(),
    topic,
    messageType: envelope.messageType as string,
    tenant: envelope.tenant as string,
    createdAt,
    payload: payload as Record<string, string>,
  };
}

/**
 * The signature proves a body came from barakoCMS, not which tenant it was for, and a holder of the
 * secret can sign any tenant. Compared exactly. False when this service has no tenant set.
 */
export function tenantMatches(message: Pick<ServiceMessage, "tenant">, tenant: string | null | undefined): boolean {
  return typeof tenant === "string" && tenant.trim().length > 0 && message.tenant === tenant;
}
