import { timingSafeEqual } from "node:crypto";
import {
  asBytes,
  computeSignature,
  DEFAULT_TOLERANCE_SECONDS,
  requireSecret,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  type Bytes,
} from "./sign";

/**
 * Where a delivery's headers are read from: a fetch `Headers` object, or a Node headers object
 * (`req.headers`). Names are matched in any case.
 */
export type HeaderSource =
  | { get(name: string): string | null }
  | Record<string, string | string[] | undefined>;

/** Why a delivery was refused. The reasons carry no secret and no computed signature. */
export type DeliveryRefusal =
  | "missing_header"
  | "repeated_header"
  | "bad_timestamp"
  | "outside_window"
  | "bad_signature";

export type DeliveryVerdict = { ok: true } | { ok: false; reason: DeliveryRefusal };

export interface VerifyDeliveryInput {
  secret: string;
  headers: HeaderSource;
  /** The exact bytes received, read before anything parses them. */
  body: Bytes;
  /** Unix time in whole seconds. Defaults to now. */
  now?: number;
  /** How far the timestamp may be from now, either way. Defaults to 300. */
  toleranceSeconds?: number;
}

const INT64_MAX = 9223372036854775807n;

type HeaderRead = { kind: "missing" } | { kind: "repeated" } | { kind: "value"; value: string };

function readHeader(headers: HeaderSource, name: string): HeaderRead {
  if (typeof (headers as { get?: unknown }).get === "function") {
    const value = (headers as { get(name: string): string | null }).get(name);
    return typeof value === "string" && value.length > 0 ? { kind: "value", value } : { kind: "missing" };
  }

  const wanted = name.toLowerCase();
  const found: string[] = [];
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const raw = (headers as Record<string, string | string[] | undefined>)[key];
    if (Array.isArray(raw)) found.push(...raw.filter((v) => typeof v === "string"));
    else if (typeof raw === "string") found.push(raw);
  }
  if (found.length > 1) return { kind: "repeated" };
  return found.length === 1 && found[0].length > 0 ? { kind: "value", value: found[0] } : { kind: "missing" };
}

/** Plain digits that fit a signed 64 bit integer, or null. Leading zeros are allowed, as core's parser allows them. */
function parseTimestamp(text: string): bigint | null {
  if (!/^[0-9]+$/.test(text)) return null;
  const trimmed = text.replace(/^0+(?=[0-9])/, "");
  if (trimmed.length > 19) return null;
  const seconds = BigInt(trimmed);
  return seconds > INT64_MAX ? null : seconds;
}

/**
 * Checks a delivery from barakoCMS the way `docs/webhooks.md` ("Verifying a delivery") specifies it,
 * and the way the service template's `DeliveryVerifier` does. The timestamp is judged first, then
 * the signature. A bad delivery is a verdict, not an exception. A coding error (an empty secret, a
 * body that is not bytes) throws a `TypeError` that does not hold the secret.
 */
export function verifyDelivery(input: VerifyDeliveryInput): DeliveryVerdict {
  const secret = requireSecret(input.secret);
  const body = asBytes(input.body);
  const tolerance = input.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance < 0) {
    throw new TypeError("toleranceSeconds must be a number of seconds, zero or more.");
  }
  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (typeof now !== "number" || !Number.isFinite(now)) throw new TypeError("now must be a unix time in seconds.");

  const timestamp = readHeader(input.headers, TIMESTAMP_HEADER);
  const signature = readHeader(input.headers, SIGNATURE_HEADER);
  if (timestamp.kind === "missing" || signature.kind === "missing") return { ok: false, reason: "missing_header" };
  if (timestamp.kind === "repeated" || signature.kind === "repeated") return { ok: false, reason: "repeated_header" };

  const seconds = parseTimestamp(timestamp.value);
  if (seconds === null) return { ok: false, reason: "bad_timestamp" };

  // Compared as integers, so a value near the 64 bit limit cannot overflow. A whole-second skew is
  // over a fractional tolerance exactly when it is over the tolerance rounded down.
  const skew = BigInt(Math.floor(now)) - seconds;
  const distance = skew < 0n ? -skew : skew;
  if (distance > BigInt(Math.floor(tolerance))) return { ok: false, reason: "outside_window" };

  // The timestamp text as it arrived is what was signed, not its parsed value.
  const expected = Buffer.from(computeSignature(secret, timestamp.value, body), "utf8");
  const actual = Buffer.from(signature.value, "utf8");
  // A length mismatch is a plain refusal, as in core's recipe. Equal lengths are compared in constant time.
  const same = expected.length === actual.length && timingSafeEqual(expected, actual);
  return same ? { ok: true } : { ok: false, reason: "bad_signature" };
}
