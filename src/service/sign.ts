import { createHmac } from "node:crypto";
import { types } from "node:util";

// The header names and the signed string of a delivery from barakoCMS. They match core's
// WebhookSigning (barakoCMS/Features/Workflows/Actions/WebhookSigning.cs, the three header
// constants and Sign) and SignedHttpOutboxTransport (the topic and message type headers).
export const SIGNATURE_HEADER = "X-Barako-Signature";
export const TIMESTAMP_HEADER = "X-Barako-Timestamp";
export const DELIVERY_HEADER = "X-Barako-Delivery";
export const TENANT_HEADER = "X-Barako-Tenant";
export const TOPIC_HEADER = "X-Barako-Topic";
export const MESSAGE_TYPE_HEADER = "X-Barako-Message-Type";

/** The window the docs recipe uses: a timestamp more than this many seconds from now is refused. */
export const DEFAULT_TOLERANCE_SECONDS = 300;

const INT64_MAX = 9223372036854775807n;

/** The bytes of a body: a `Uint8Array` (a Node `Buffer` is one), an `ArrayBuffer` or a `SharedArrayBuffer`. */
export type Bytes = Uint8Array | ArrayBuffer | SharedArrayBuffer;

/**
 * Read as bytes without `instanceof`, which is false for a body made in another realm (a `vm`
 * context, as a test runner makes). A brand check and a tag check work across realms.
 */
export function asBytes(body: Bytes): Uint8Array {
  if (ArrayBuffer.isView(body) && Object.prototype.toString.call(body) === "[object Uint8Array]") {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (types.isAnyArrayBuffer(body)) return new Uint8Array(body);
  throw new TypeError("The body must be bytes (a Uint8Array, an ArrayBuffer or a SharedArrayBuffer), read before it is parsed.");
}

export function requireSecret(secret: unknown): string {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new TypeError("The secret must be a non-empty string.");
  }
  return secret;
}

/**
 * The timestamp as text. A string is used as given, because a receiver verifies the text it was sent
 * and not its parsed value. A number or bigint must be a whole, non-negative unix time in seconds.
 */
function timestampText(timestamp: number | bigint | string): string {
  if (typeof timestamp === "string") return timestamp;
  if (typeof timestamp === "bigint") {
    if (timestamp < 0n || timestamp > INT64_MAX) throw new RangeError("The timestamp does not fit a signed 64 bit integer.");
    return timestamp.toString();
  }
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new RangeError("The timestamp must be a whole, non-negative number of seconds.");
  }
  return String(timestamp);
}

/**
 * `sha256=` and the lowercase hex HMAC-SHA256, keyed with the UTF-8 secret, over the UTF-8 timestamp
 * text, a dot, and the raw body bytes.
 */
export function computeSignature(secret: string, timestamp: number | bigint | string, body: Bytes): string {
  const mac = createHmac("sha256", Buffer.from(requireSecret(secret), "utf8"));
  mac.update(`${timestampText(timestamp)}.`, "utf8");
  mac.update(asBytes(body));
  return `sha256=${mac.digest("hex")}`;
}

export interface SignDeliveryInput {
  secret: string;
  /** The exact bytes that will be sent. */
  body: Bytes;
  /** Unix time in whole seconds. Defaults to now. */
  now?: number;
  /** The message id, sent as `X-Barako-Delivery`. Unsigned, like core's. */
  deliveryId?: string;
  tenant?: string;
  topic?: string;
  messageType?: string;
}

// Core sends the routing headers only when every character is printable ASCII with no space, which
// an empty value also is. The delivery id gets the same rule, so a line break cannot reach a header.
const PRINTABLE_ASCII = /^[\x21-\x7e]*$/;

/**
 * The headers core would send for a body, for a service's own tests: sign what you are about to post
 * to your handler, and post the same bytes.
 */
export function signDelivery(input: SignDeliveryInput): Record<string, string> {
  const timestamp = input.now ?? Math.floor(Date.now() / 1000);
  const headers: Record<string, string> = {
    [TIMESTAMP_HEADER]: timestampText(timestamp),
    [SIGNATURE_HEADER]: computeSignature(input.secret, timestamp, input.body),
  };
  if (input.deliveryId !== undefined && PRINTABLE_ASCII.test(input.deliveryId)) headers[DELIVERY_HEADER] = input.deliveryId;
  const routing: Array<[string, string | undefined]> = [
    [TENANT_HEADER, input.tenant],
    [TOPIC_HEADER, input.topic],
    [MESSAGE_TYPE_HEADER, input.messageType],
  ];
  for (const [name, value] of routing) {
    if (value !== undefined && PRINTABLE_ASCII.test(value)) headers[name] = value;
  }
  return headers;
}
