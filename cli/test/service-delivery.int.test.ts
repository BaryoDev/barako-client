import { randomBytes } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeSignature, verifyDelivery } from "../../src/service";

// The one test that goes red when core changes how it signs a delivery. It starts a receiver on the
// runner, makes a Webhook workflow with a Secret that posts to it, creates an entry, and checks that
// verifyDelivery accepts the raw bytes core sent and refuses them under another secret.
// Skipped unless BARAKO_URL is set. cli/test/compose.yml lets the stack reach the receiver:
// Webhooks__AllowInsecureSignedUrls, a Webhooks__AllowedHosts entry for the receiver's host and port,
// and an extra_hosts line for host.docker.internal. Change the port in both places or neither.

const BASE = (process.env.BARAKO_URL ?? "").replace(/\/+$/, "");
const ADMIN_USER = process.env.BARAKO_ADMIN_USER ?? "cliadmin";
const ADMIN_PASSWORD = process.env.BARAKO_ADMIN_PASSWORD ?? "Cli-Test-Admin-1234!";
const RECEIVER_PORT = Number(process.env.BARAKO_RECEIVER_PORT ?? "18934");
const RECEIVER_HOST = process.env.BARAKO_RECEIVER_HOST ?? "host.docker.internal";

interface Captured {
  headers: IncomingHttpHeaders;
  body: Buffer;
}

async function call(method: string, path: string, body?: unknown, token?: string): Promise<any> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${text}`);
  return text ? JSON.parse(text) : undefined;
}

/** Sign-in answers 401 until the first-run seeder is done, and the auth limiter counts 401s, so wait
 *  on the readiness probe and sign in once. */
async function waitReady(): Promise<void> {
  const deadline = Date.now() + 150_000;
  for (;;) {
    try {
      if ((await fetch(`${BASE}/health/ready`)).ok) return;
    } catch {
      // The server is not listening yet.
    }
    if (Date.now() >= deadline) throw new Error("The server did not become ready in 150s.");
    await new Promise((r) => setTimeout(r, 3000));
  }
}

describe.skipIf(!BASE)("a delivery from a Webhook workflow", () => {
  const received: Captured[] = [];
  let receiver: Server;
  let mine: Captured;
  let key = "";
  let admin = "";
  let workflowId = "";

  beforeAll(async () => {
    const suffix = randomBytes(4).toString("hex");
    // A new value for each run, so no file holds it.
    key = randomBytes(24).toString("hex");

    receiver = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push({ headers: req.headers, body: Buffer.concat(chunks) });
        res.statusCode = 200;
        res.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      receiver.once("error", reject);
      receiver.listen(RECEIVER_PORT, "0.0.0.0", resolve);
    });

    await waitReady();
    admin = (await call("POST", "/api/auth/login", { username: ADMIN_USER, password: ADMIN_PASSWORD }))?.token as string;
    if (!admin) throw new Error("sign-in gave no token");

    // A second run on the same stack finds the blueprint already there.
    await call("POST", "/api/content-types/blueprints/blog", {}, admin).catch((err: Error) => {
      if (!err.message.includes(" answered 409:")) throw err;
    });
    const workflow = await call(
      "POST",
      "/api/workflows",
      {
        name: `service-delivery-${suffix}`,
        triggerContentType: "post",
        triggerEvent: "Created",
        actions: [
          { type: "Webhook", parameters: { Url: `http://${RECEIVER_HOST}:${RECEIVER_PORT}/delivery`, Secret: key } },
        ],
      },
      admin,
    );
    workflowId = String(workflow?.id ?? "");
    await call(
      "POST",
      "/api/contents",
      { contentType: "post", data: { Title: `Delivery ${suffix}`, Slug: `delivery-${suffix}`, Body: "# Hello\n" } },
      admin,
    );

    // The workflow runner sends it, so it arrives a little later.
    const deadline = Date.now() + 120_000;
    for (;;) {
      const found = received.find((r) => r.body.toString("utf8").includes(`delivery-${suffix}`));
      if (found) {
        mine = found;
        return;
      }
      if (Date.now() >= deadline) throw new Error("No delivery reached the receiver in 120s.");
      await new Promise((r) => setTimeout(r, 1000));
    }
  }, 360_000);

  afterAll(async () => {
    // The workflow goes, so later suites on this stack do not send every new post to a closed port.
    if (workflowId) await call("DELETE", `/api/workflows/${workflowId}`, undefined, admin).catch(() => undefined);
    await new Promise<void>((resolve) => (receiver ? receiver.close(() => resolve()) : resolve()));
  });

  it("is accepted by verifyDelivery from the raw bytes core sent", () => {
    expect(verifyDelivery({ secret: key, headers: mine.headers, body: mine.body })).toEqual({ ok: true });
  });

  it("carries the header names and the signature the helper computes", () => {
    const timestamp = String(mine.headers["x-barako-timestamp"]);

    expect(timestamp).toMatch(/^[0-9]+$/);
    expect(mine.headers["x-barako-signature"]).toBe(computeSignature(key, timestamp, mine.body));
  });

  it("is refused under another secret", () => {
    const other = randomBytes(24).toString("hex");

    expect(verifyDelivery({ secret: other, headers: mine.headers, body: mine.body })).toEqual({
      ok: false,
      reason: "bad_signature",
    });
  });

  it("is refused when the body is changed by one byte", () => {
    const changed = Buffer.concat([mine.body, Buffer.from(" ")]);

    expect(verifyDelivery({ secret: key, headers: mine.headers, body: changed })).toEqual({
      ok: false,
      reason: "bad_signature",
    });
  });
});
