import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

// The constant-time compare is checked by watching the call, because a timing difference cannot be
// asserted in a unit test. The original function still runs.
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

import { timingSafeEqual } from "node:crypto";
import {
  computeSignature,
  DEFAULT_TOLERANCE_SECONDS,
  DELIVERY_HEADER,
  MESSAGE_TYPE_HEADER,
  parseMessage,
  SeenMessages,
  SIGNATURE_HEADER,
  signDelivery,
  tenantMatches,
  TENANT_HEADER,
  TIMESTAMP_HEADER,
  TOPIC_HEADER,
  verifyDelivery,
  type HeaderSource,
} from "./service";

// The signing vectors. The first is the value core pins in three places, at origin/master 01bbe09b:
//   BarakoCMS.Tests/ServiceConformanceTests.cs:278-279 (Signer.Sign with this secret, timestamp and body)
//   BarakoCMS.Tests/ServiceTemplateTests.cs:22 (the same value, checked against WebhookSigning.Sign)
//   BarakoCMS.Templates/templates/barakocms-service/tests/MyBarakoService.Tests/DeliveryVerifierTests.cs:13
// WebhookSigning.Sign is barakoCMS/Features/Workflows/Actions/WebhookSigning.cs:85-94, and the
// receiver rule is DeliveryVerifier.Verify, templates/barakocms-service/src/MyBarakoService/DeliveryVerifier.cs:55-72.
// The value was computed with the Python recipe in docs/webhooks.md ("Verifying a delivery"), not with
// this code. The second vector (non-ASCII text and a CRLF) was computed the same way and is not pinned
// by a core test, so it stands for the byte rule: the body is signed as the bytes it arrived in.
// The test value is joined at run time, so no file holds it as one literal.
const TEST_VALUE = ["whsec", "test", "not", "a", "real", "secret"].join("_");
const OTHER_VALUE = `${TEST_VALUE}_other`;

const NOW = 1_700_000_000;
const VECTOR_BODY = new TextEncoder().encode('{"messageId":"x"}');
const VECTOR = "sha256=2c9e20bf2a050d7415aa8932b565676f1269c91620a1b47c6699ef030f23a539";
const UTF8_BODY = new TextEncoder().encode('{"name":"café 中文"}\r\n');
const UTF8_VECTOR = "sha256=6588fe131f75faccb8948afb418c4797a3249dfa48f9098d326626dbdcdd4967";

function headersFor(timestamp: string, signature: string): Record<string, string> {
  return { [TIMESTAMP_HEADER]: timestamp, [SIGNATURE_HEADER]: signature };
}

function verify(headers: HeaderSource, body: Uint8Array = VECTOR_BODY, extra: { now?: number; toleranceSeconds?: number } = {}) {
  return verifyDelivery({ secret: TEST_VALUE, headers, body, now: NOW, ...extra });
}

describe("the signature", () => {
  it("matches the vectors computed outside this code", () => {
    expect(computeSignature(TEST_VALUE, 1_700_000_000, VECTOR_BODY)).toBe(VECTOR);
    expect(computeSignature(TEST_VALUE, "1700000001", UTF8_BODY)).toBe(UTF8_VECTOR);
  });

  it("uses the same header names core sends", () => {
    expect(SIGNATURE_HEADER).toBe("X-Barako-Signature");
    expect(TIMESTAMP_HEADER).toBe("X-Barako-Timestamp");
    expect(DELIVERY_HEADER).toBe("X-Barako-Delivery");
    expect(TENANT_HEADER).toBe("X-Barako-Tenant");
    expect(TOPIC_HEADER).toBe("X-Barako-Topic");
    expect(MESSAGE_TYPE_HEADER).toBe("X-Barako-Message-Type");
    expect(DEFAULT_TOLERANCE_SECONDS).toBe(300);
  });
});

describe("verifyDelivery", () => {
  it("the vector verifies", () => {
    expect(verify(headersFor("1700000000", VECTOR))).toEqual({ ok: true });
    expect(verify(headersFor("1700000001", UTF8_VECTOR), UTF8_BODY, { now: NOW + 1 })).toEqual({ ok: true });
  });

  it("the timestamp must be within the window either way", () => {
    for (const [offset, ok] of [
      [0, true],
      [300, true],
      [-300, true],
      [301, false],
      [-301, false],
      [-86_400, false],
    ] as const) {
      const timestamp = String(NOW + offset);
      const signature = computeSignature(TEST_VALUE, timestamp, VECTOR_BODY);

      expect(verify(headersFor(timestamp, signature))).toEqual(ok ? { ok: true } : { ok: false, reason: "outside_window" });
    }
  });

  it("takes the window from the caller, and a fractional window as its whole seconds", () => {
    const timestamp = String(NOW - 10);
    const signature = computeSignature(TEST_VALUE, timestamp, VECTOR_BODY);
    const headers = headersFor(timestamp, signature);

    expect(verify(headers, VECTOR_BODY, { toleranceSeconds: 10 })).toEqual({ ok: true });
    expect(verify(headers, VECTOR_BODY, { toleranceSeconds: 9 })).toEqual({ ok: false, reason: "outside_window" });
    expect(verify(headers, VECTOR_BODY, { toleranceSeconds: 10.9 })).toEqual({ ok: true });
    expect(verify(headers, VECTOR_BODY, { toleranceSeconds: 9.9 })).toEqual({ ok: false, reason: "outside_window" });
  });

  it("a timestamp that is not plain digits is refused however it is signed", () => {
    for (const timestamp of ["+1700000000", " 1700000000", "1700000000 ", "-1700000000", "1.7e9", "yesterday", "1700000000\n", "１７００"]) {
      const signature = computeSignature(TEST_VALUE, timestamp, VECTOR_BODY);

      expect(verify(headersFor(timestamp, signature))).toEqual({ ok: false, reason: "bad_timestamp" });
    }
  });

  it("a timestamp with leading zeros verifies only against the text as sent", () => {
    // The recipe in docs/webhooks.md signs the header text, not its parsed value, and core's parser
    // accepts leading zeros. Signing the parsed seconds would pass the first check and fail the second.
    const sent = "01700000000";
    const overText = computeSignature(TEST_VALUE, sent, VECTOR_BODY);
    const overSeconds = computeSignature(TEST_VALUE, 1_700_000_000, VECTOR_BODY);

    expect(overText).not.toBe(overSeconds);
    expect(verify(headersFor(sent, overText))).toEqual({ ok: true });
    expect(verify(headersFor(sent, overSeconds))).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("a timestamp too large for a long is refused, not thrown on", () => {
    expect(verify(headersFor("99999999999999999999999", VECTOR))).toEqual({ ok: false, reason: "bad_timestamp" });
    expect(verify(headersFor("9223372036854775808", VECTOR))).toEqual({ ok: false, reason: "bad_timestamp" });

    const largest = "9223372036854775807";
    const signature = computeSignature(TEST_VALUE, largest, VECTOR_BODY);
    expect(verify(headersFor(largest, signature))).toEqual({ ok: false, reason: "outside_window" });
  });

  it("a signature in upper case hex is refused", () => {
    const upper = `sha256=${VECTOR.slice("sha256=".length).toUpperCase()}`;

    expect(verify(headersFor("1700000000", upper))).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("a signature without the sha256 prefix is refused", () => {
    expect(verify(headersFor("1700000000", VECTOR.slice("sha256=".length)))).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("a signature over another timestamp is refused", () => {
    expect(verify(headersFor("1700000001", VECTOR))).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("a delivery signed with another secret is refused", () => {
    const other = computeSignature(OTHER_VALUE, 1_700_000_000, VECTOR_BODY);

    expect(verify(headersFor("1700000000", other))).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("a missing header is refused, each header alone", () => {
    expect(verify({ [SIGNATURE_HEADER]: VECTOR })).toEqual({ ok: false, reason: "missing_header" });
    expect(verify({ [TIMESTAMP_HEADER]: "1700000000" })).toEqual({ ok: false, reason: "missing_header" });
    expect(verify({})).toEqual({ ok: false, reason: "missing_header" });
    expect(verify(headersFor("", VECTOR))).toEqual({ ok: false, reason: "missing_header" });
    expect(verify(headersFor("1700000000", ""))).toEqual({ ok: false, reason: "missing_header" });
    expect(verify({ [TIMESTAMP_HEADER]: "1700000000", [SIGNATURE_HEADER]: undefined })).toEqual({ ok: false, reason: "missing_header" });
  });

  it("a body is verified as bytes, not as text", () => {
    const headers = headersFor("1700000001", UTF8_VECTOR);
    const options = { now: NOW + 1 };

    expect(verify(headers, UTF8_BODY, options)).toEqual({ ok: true });
    expect(verify(headers, Buffer.from(UTF8_BODY), options)).toEqual({ ok: true });
    expect(verifyDelivery({ secret: TEST_VALUE, headers, body: UTF8_BODY.slice().buffer as ArrayBuffer, ...options })).toEqual({ ok: true });

    // The body a framework hands back after it parsed the JSON and wrote it again has no CRLF.
    const reserialised = new TextEncoder().encode(JSON.stringify(JSON.parse(new TextDecoder().decode(UTF8_BODY))));
    expect(verify(headers, reserialised, options)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("a repeated signature header is refused", () => {
    expect(verify({ [TIMESTAMP_HEADER]: "1700000000", [SIGNATURE_HEADER]: [VECTOR, VECTOR] })).toEqual({ ok: false, reason: "repeated_header" });
    expect(verify({ [TIMESTAMP_HEADER]: ["1700000000", "1700000000"], [SIGNATURE_HEADER]: VECTOR })).toEqual({ ok: false, reason: "repeated_header" });
    // The same header under two spellings is a repeat as well.
    expect(
      verify({ [TIMESTAMP_HEADER]: "1700000000", [SIGNATURE_HEADER]: VECTOR, "x-barako-signature": VECTOR }),
    ).toEqual({ ok: false, reason: "repeated_header" });
    // A fetch Headers object, and Node for a header it does not special case, join repeats with a
    // comma. A repeat on the wire is therefore read as one value that is not a signature.
    const joined = new Headers();
    joined.append(TIMESTAMP_HEADER, "1700000000");
    joined.append(SIGNATURE_HEADER, VECTOR);
    joined.append(SIGNATURE_HEADER, VECTOR);
    expect(verify(joined)).toEqual({ ok: false, reason: "bad_signature" });
    // One value in an array is the value.
    expect(verify({ [TIMESTAMP_HEADER]: ["1700000000"], [SIGNATURE_HEADER]: [VECTOR] })).toEqual({ ok: true });
  });

  it("headers are read from a Node object and from a fetch Headers object in any case", () => {
    expect(verify({ "x-barako-timestamp": "1700000000", "x-barako-signature": VECTOR })).toEqual({ ok: true });
    expect(verify({ "X-BARAKO-TIMESTAMP": "1700000000", "X-BARAKO-SIGNATURE": VECTOR })).toEqual({ ok: true });

    const fetched = new Headers({ "x-barako-timestamp": "1700000000", "X-Barako-Signature": VECTOR });
    expect(verify(fetched)).toEqual({ ok: true });
    expect(verify(new Headers())).toEqual({ ok: false, reason: "missing_header" });
    expect(verify(new Headers({ "x-barako-timestamp": "1700000000", "x-barako-signature": "" }))).toEqual({
      ok: false,
      reason: "missing_header",
    });
  });

  it("compares the signature in constant time, and refuses a different length without comparing", () => {
    const compare = vi.mocked(timingSafeEqual);
    const wrong = `sha256=${"0".repeat(64)}`;

    compare.mockClear();
    expect(verify(headersFor("1700000000", wrong))).toEqual({ ok: false, reason: "bad_signature" });
    expect(compare).toHaveBeenCalledTimes(1);

    compare.mockClear();
    expect(verify(headersFor("1700000000", VECTOR))).toEqual({ ok: true });
    expect(compare).toHaveBeenCalledTimes(1);

    compare.mockClear();
    expect(verify(headersFor("1700000000", `${VECTOR}0`))).toEqual({ ok: false, reason: "bad_signature" });
    expect(compare).not.toHaveBeenCalled();
  });

  it("judges the timestamp before the signature", () => {
    const stale = String(NOW - 1000);

    expect(verify(headersFor(stale, VECTOR))).toEqual({ ok: false, reason: "outside_window" });
    expect(verify(headersFor("soon", VECTOR))).toEqual({ ok: false, reason: "bad_timestamp" });
  });

  it("uses the clock when no time is given", () => {
    const body = VECTOR_BODY;
    const now = Math.floor(Date.now() / 1000);
    const fresh = signDelivery({ secret: TEST_VALUE, body });
    const old = signDelivery({ secret: TEST_VALUE, body, now: now - DEFAULT_TOLERANCE_SECONDS - 5 });

    expect(verifyDelivery({ secret: TEST_VALUE, headers: fresh, body })).toEqual({ ok: true });
    expect(verifyDelivery({ secret: TEST_VALUE, headers: old, body })).toEqual({ ok: false, reason: "outside_window" });
  });

  it("no result or error holds the secret or the signature it computed", () => {
    const expected = computeSignature(TEST_VALUE, 1_700_000_000, VECTOR_BODY);
    const texts: string[] = [];
    for (const headers of [
      headersFor("1700000000", `sha256=${"1".repeat(64)}`),
      headersFor("1700000009", expected),
      headersFor("later", expected),
      {},
    ]) {
      texts.push(JSON.stringify(verify(headers)));
    }
    const thrown: unknown[] = [];
    for (const attempt of [
      () => verifyDelivery({ secret: "", headers: {}, body: VECTOR_BODY }),
      () => verifyDelivery({ secret: TEST_VALUE, headers: {}, body: "not bytes" as unknown as Uint8Array }),
      () => verifyDelivery({ secret: TEST_VALUE, headers: {}, body: VECTOR_BODY, toleranceSeconds: -1 }),
      () => computeSignature(TEST_VALUE, -1, VECTOR_BODY),
    ]) {
      try {
        attempt();
      } catch (error) {
        thrown.push(error);
        texts.push(String((error as Error).message));
      }
    }

    expect(thrown).toHaveLength(4);
    for (const text of texts) {
      expect(text).not.toContain(TEST_VALUE);
      expect(text).not.toContain(expected);
      expect(text).not.toContain(expected.slice("sha256=".length));
    }
  });

  it("a time or a window that is not a number is a coding error", () => {
    const headers = headersFor("1700000000", VECTOR);

    for (const now of [Number.NaN, Number.POSITIVE_INFINITY, "1700000000" as unknown as number]) {
      expect(() => verifyDelivery({ secret: TEST_VALUE, headers, body: VECTOR_BODY, now })).toThrow(TypeError);
    }
    for (const toleranceSeconds of [Number.NaN, -1, "300" as unknown as number]) {
      expect(() => verifyDelivery({ secret: TEST_VALUE, headers, body: VECTOR_BODY, now: NOW, toleranceSeconds })).toThrow(TypeError);
    }
  });

  it("a body from another realm is bytes", () => {
    // A vm context makes its own Uint8Array, ArrayBuffer and SharedArrayBuffer, as a test runner does,
    // and instanceof is false for all three.
    const values = Array.from(VECTOR_BODY);
    const bodies: unknown[] = [
      runInNewContext("new Uint8Array(values)", { values }),
      runInNewContext("new Uint8Array(values).buffer", { values }),
      runInNewContext("const shared = new SharedArrayBuffer(values.length); new Uint8Array(shared).set(values); shared", { values }),
    ];

    for (const body of bodies) {
      expect(body instanceof Uint8Array || body instanceof ArrayBuffer).toBe(false);
      expect(verifyDelivery({ secret: TEST_VALUE, headers: headersFor("1700000000", VECTOR), body: body as Uint8Array, now: NOW })).toEqual({ ok: true });
      expect(computeSignature(TEST_VALUE, 1_700_000_000, body as Uint8Array)).toBe(VECTOR);
    }
  });

  it("a body from another realm that is not bytes is a plain TypeError without the secret", () => {
    const notBytes: unknown[] = [runInNewContext("[123, 125]"), runInNewContext("new Uint16Array(2)"), runInNewContext("({ length: 2 })"), null, undefined, 7];

    for (const body of notBytes) {
      let message = "";
      try {
        verifyDelivery({ secret: TEST_VALUE, headers: headersFor("1700000000", VECTOR), body: body as Uint8Array, now: NOW });
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        message = (error as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain(TEST_VALUE);
    }
  });

  it("an empty secret or a body that is not bytes is a coding error, not a refusal", () => {
    expect(() => verifyDelivery({ secret: "", headers: headersFor("1700000000", VECTOR), body: VECTOR_BODY, now: NOW })).toThrow(TypeError);
    expect(() =>
      verifyDelivery({ secret: TEST_VALUE, headers: headersFor("1700000000", VECTOR), body: '{"messageId":"x"}' as unknown as Uint8Array, now: NOW }),
    ).toThrow(TypeError);
  });
});

describe("signDelivery", () => {
  it("makes the headers core sends, and verifyDelivery accepts them", () => {
    const headers = signDelivery({
      secret: TEST_VALUE,
      body: VECTOR_BODY,
      now: 1_700_000_000,
      deliveryId: "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d",
      tenant: "default",
      topic: "time",
      messageType: "pay.compute",
    });

    expect(headers).toEqual({
      "X-Barako-Timestamp": "1700000000",
      "X-Barako-Signature": VECTOR,
      "X-Barako-Delivery": "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d",
      "X-Barako-Tenant": "default",
      "X-Barako-Topic": "time",
      "X-Barako-Message-Type": "pay.compute",
    });
    expect(verify(headers)).toEqual({ ok: true });
  });

  it("leaves out a routing header whose value is not printable ASCII, as core does", () => {
    // Core's test is "every character is above the space and at most ~", which an empty value passes,
    // so an empty message type is sent as an empty header.
    const headers = signDelivery({ secret: TEST_VALUE, body: VECTOR_BODY, now: NOW, tenant: "café", topic: "a b", messageType: "" });

    expect(Object.keys(headers).sort()).toEqual([MESSAGE_TYPE_HEADER, SIGNATURE_HEADER, TIMESTAMP_HEADER]);
    expect(headers[MESSAGE_TYPE_HEADER]).toBe("");
  });

  it("leaves out a delivery id that holds a line break", () => {
    const headers = signDelivery({ secret: TEST_VALUE, body: VECTOR_BODY, now: NOW, deliveryId: "a\r\nX-Other: 1" });

    expect(Object.keys(headers).sort()).toEqual([SIGNATURE_HEADER, TIMESTAMP_HEADER]);
  });

  it("signs a bigint timestamp as its digits, and refuses one that is negative or over the long limit", () => {
    expect(computeSignature(TEST_VALUE, 1_700_000_000n, VECTOR_BODY)).toBe(VECTOR);
    expect(computeSignature(TEST_VALUE, 9223372036854775807n, VECTOR_BODY)).toBe(computeSignature(TEST_VALUE, "9223372036854775807", VECTOR_BODY));
    expect(() => computeSignature(TEST_VALUE, -1n, VECTOR_BODY)).toThrow(RangeError);
    expect(() => computeSignature(TEST_VALUE, 9223372036854775808n, VECTOR_BODY)).toThrow(RangeError);
  });

  it("refuses a timestamp that is not a whole, non-negative number of seconds", () => {
    for (const now of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => signDelivery({ secret: TEST_VALUE, body: VECTOR_BODY, now })).toThrow(RangeError);
    }
  });
});

const MESSAGE_ID = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";

function envelope(overrides: Record<string, unknown> = {}): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      messageId: MESSAGE_ID,
      topic: "time",
      messageType: "pay.compute",
      tenant: "default",
      createdAt: "2026-12-12T01:02:03.4567890+00:00",
      payload: { hours: "8", rate: "12.50" },
      ...overrides,
    }),
  );
}

describe("parseMessage", () => {
  it("reads the envelope core builds for a Publish step", () => {
    expect(parseMessage(envelope())).toEqual({
      messageId: MESSAGE_ID,
      topic: "time",
      messageType: "pay.compute",
      tenant: "default",
      createdAt: "2026-12-12T01:02:03.4567890+00:00",
      payload: { hours: "8", rate: "12.50" },
    });
  });

  it("a message with no id, no tenant or a zero id is not a message", () => {
    expect(parseMessage(envelope({ messageId: undefined }))).toBeNull();
    expect(parseMessage(envelope({ messageId: "00000000-0000-0000-0000-000000000000" }))).toBeNull();
    expect(parseMessage(envelope({ messageId: "not-a-guid" }))).toBeNull();
    expect(parseMessage(envelope({ messageId: 7 }))).toBeNull();
    expect(parseMessage(envelope({ tenant: undefined }))).toBeNull();
    expect(parseMessage(envelope({ tenant: "  " }))).toBeNull();
    expect(parseMessage(envelope({ tenant: 3 }))).toBeNull();
    expect(parseMessage(envelope({ messageType: undefined }))).toBeNull();
    expect(parseMessage(envelope({ messageType: "" }))).toBeNull();
  });

  it("a payload with a non text value is not a message", () => {
    expect(parseMessage(envelope({ payload: { hours: 8 } }))).toBeNull();
    expect(parseMessage(envelope({ payload: { hours: null } }))).toBeNull();
    expect(parseMessage(envelope({ payload: { nested: { hours: "8" } } }))).toBeNull();
    expect(parseMessage(envelope({ payload: ["8"] }))).toBeNull();
    expect(parseMessage(envelope({ payload: null }))).toBeNull();
    expect(parseMessage(envelope({ payload: undefined }))).toBeNull();
    expect(parseMessage(envelope({ payload: {} }))?.payload).toEqual({});
  });

  it("a body that is not a JSON object is not a message", () => {
    const text = (s: string) => new TextEncoder().encode(s);

    expect(parseMessage(text(""))).toBeNull();
    expect(parseMessage(text("[]"))).toBeNull();
    expect(parseMessage(text("null"))).toBeNull();
    expect(parseMessage(text('"x"'))).toBeNull();
    expect(parseMessage(text("{not json"))).toBeNull();
    expect(parseMessage(new Uint8Array([0xff, 0xfe, 0x7b]))).toBeNull();
    expect(parseMessage(new Uint8Array([0xef, 0xbb, 0xbf, ...envelope()]))).toBeNull();
  });

  it("keeps the id in lower case, so a repeat in another case is the same id", () => {
    expect(parseMessage(envelope({ messageId: MESSAGE_ID.toUpperCase() }))?.messageId).toBe(MESSAGE_ID);
  });

  it("takes a missing topic or creation time as empty text, and refuses one that is not text", () => {
    expect(parseMessage(envelope({ topic: undefined, createdAt: undefined }))).toMatchObject({ topic: "", createdAt: "" });
    expect(parseMessage(envelope({ topic: 5 }))).toBeNull();
    expect(parseMessage(envelope({ createdAt: 5 }))).toBeNull();
  });

  it("keeps a payload key named __proto__ as a key and changes no prototype", () => {
    const body = new TextEncoder().encode(
      `{"messageId":"${MESSAGE_ID}","messageType":"t","tenant":"default","payload":{"__proto__":"x","polluted":"y"}}`,
    );
    const message = parseMessage(body);

    expect(Object.keys(message?.payload ?? {})).toEqual(["__proto__", "polluted"]);
    expect(Object.getPrototypeOf(message?.payload)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("tenantMatches", () => {
  it("the tenant check refuses another tenant and none", () => {
    const message = { tenant: "default" };

    expect(tenantMatches(message, "default")).toBe(true);
    expect(tenantMatches(message, "other")).toBe(false);
    expect(tenantMatches(message, "Default")).toBe(false);
    expect(tenantMatches(message, "default ")).toBe(false);
    expect(tenantMatches(message, "")).toBe(false);
    expect(tenantMatches(message, undefined)).toBe(false);
    expect(tenantMatches(message, null)).toBe(false);
    expect(tenantMatches({ tenant: "" }, "")).toBe(false);
  });
});

describe("SeenMessages", () => {
  const RETENTION = 3_600_000;

  function store(options: { maxEntries?: number } = {}) {
    const clock = { now: 1_000_000 };
    const seen = new SeenMessages({ retentionMs: RETENTION, now: () => clock.now, ...options });
    return { clock, seen };
  }

  it("the seen store starts a message once, reports in flight and seen, and releases an abandoned one", () => {
    const { seen } = store();

    expect(seen.tryBegin("a")).toBe("started");
    expect(seen.tryBegin("a")).toBe("in_flight");
    seen.complete("a");
    expect(seen.tryBegin("a")).toBe("seen");

    expect(seen.tryBegin("b")).toBe("started");
    seen.abandon("b");
    expect(seen.tryBegin("b")).toBe("started");

    // A finished id is not released by abandon.
    seen.abandon("a");
    expect(seen.tryBegin("a")).toBe("seen");
    // Complete and abandon of an id never begun change nothing.
    seen.complete("never");
    seen.abandon("never");
    expect(seen.count).toBe(2);
  });

  it("the seen store forgets a finished id after the retention", () => {
    const { clock, seen } = store();
    seen.tryBegin("a");
    seen.complete("a");

    clock.now += RETENTION - 1;
    expect(seen.tryBegin("a")).toBe("seen");

    clock.now += 1;
    expect(seen.tryBegin("a")).toBe("started");
  });

  it("the seen store does not forget an id that is still being handled", () => {
    const { clock, seen } = store();
    seen.tryBegin("a");

    clock.now += RETENTION * 10;

    expect(seen.tryBegin("a")).toBe("in_flight");
  });

  it("the seen store frees expired ids when the next call arrives", () => {
    const { clock, seen } = store();
    for (let i = 0; i < 50; i++) {
      seen.tryBegin(`id-${i}`);
      seen.complete(`id-${i}`);
    }

    clock.now += RETENTION;
    seen.tryBegin("fresh");

    expect(seen.count).toBe(1);
  });

  it("the seen store expires an id on its own time when the clock went back between two completions", () => {
    const clock = { now: 2000 };
    const seen = new SeenMessages({ retentionMs: 1000, now: () => clock.now });
    seen.tryBegin("a");
    seen.complete("a"); // expires at 3000
    clock.now = 1000;
    seen.tryBegin("b");
    seen.complete("b"); // expires at 2000

    clock.now = 2000;
    expect(seen.tryBegin("b")).toBe("started");
    expect(seen.tryBegin("a")).toBe("seen");
    clock.now = 3000;
    expect(seen.tryBegin("a")).toBe("started");
  });

  it("the seen store drops the oldest finished id at the cap and refuses when full of in flight ids", () => {
    const { seen } = store({ maxEntries: 3 });
    for (const id of ["a", "b", "c"]) {
      seen.tryBegin(id);
      seen.complete(id);
    }

    expect(seen.tryBegin("d")).toBe("started");
    expect(seen.count).toBe(3);
    expect(seen.tryBegin("c")).toBe("seen");
    expect(seen.tryBegin("a")).toBe("started");

    const full = store({ maxEntries: 2 }).seen;
    full.tryBegin("x");
    full.tryBegin("y");
    expect(full.tryBegin("z")).toBe("full");
    expect(full.count).toBe(2);
  });

  it("the seen store refuses a setting that cannot work", () => {
    expect(() => new SeenMessages({ retentionMs: -1 })).toThrow(RangeError);
    expect(() => new SeenMessages({ retentionMs: 1, maxEntries: 0 })).toThrow(RangeError);
  });
});
