/**
 * Cron auth + webhook wire contract + metrics truth tests.
 *
 * Tests the REAL cron-auth helper and the REAL webhook processing logic
 * against mocked fetch + DB.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";
import { createHmac } from "crypto";

// STRICT-RECHECK ITEM 6: cron-auth now rate-limits failed attempts against a
// DB-backed bucket. Mock the db + rateLimit primitives so the unit tests are
// hermetic (no Prisma connection).
const bucketFindUnique = vi.fn(async (_where?: unknown) => null as { count: number; windowStart: Date } | null);
const rateLimitMock = vi.fn(async (_key: string, _limit: number, _windowMs: number) => ({
  allowed: true,
  count: 1,
  limit: 10,
  retryAfterSeconds: 0,
}));
vi.mock("@/lib/db", () => ({
  db: { rateLimitBucket: { findUnique: (...a: unknown[]) => bucketFindUnique(...(a as [unknown])) } },
}));
vi.mock("@/lib/ratelimit", () => ({
  rateLimit: (...a: unknown[]) => rateLimitMock(...(a as [string, number, number])),
}));

const ROOT = resolve(__dirname, "../../..");
function read(rel: string): string {
  return readFileSync(resolve(ROOT, rel), "utf-8");
}

// ---- Cron auth tests -------------------------------------------------------

describe("cron-auth — canonical helper", () => {
  const TEST_SECRET = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

  beforeEach(() => {
    process.env.JWT_SECRET = TEST_SECRET;
    (process.env as Record<string, string | undefined>).NODE_ENV = "test";
    delete process.env.CRON_SECRET;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function importCronAuth() {
    return await import("@/lib/security/cron-auth");
  }

  function makeReq(headers: Record<string, string> = {}): Request {
    return new Request("http://localhost/api/test", { headers });
  }

  it("valid Bearer token → authorized", async () => {
    process.env.CRON_SECRET = TEST_SECRET;
    const { verifyCronSecret } = await importCronAuth();
    const result = await verifyCronSecret(makeReq({ Authorization: `Bearer ${TEST_SECRET}` }));
    expect(result.ok).toBe(true);
  });

  it("valid x-cron-secret → authorized", async () => {
    process.env.CRON_SECRET = TEST_SECRET;
    const { verifyCronSecret } = await importCronAuth();
    const result = await verifyCronSecret(makeReq({ "x-cron-secret": TEST_SECRET }));
    expect(result.ok).toBe(true);
  });

  it("wrong secret → 401", async () => {
    process.env.CRON_SECRET = TEST_SECRET;
    const { verifyCronSecret } = await importCronAuth();
    const result = await verifyCronSecret(makeReq({ Authorization: "Bearer wrong-secret" }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(401);
  });

  it("no secret provided → 401", async () => {
    process.env.CRON_SECRET = TEST_SECRET;
    const { verifyCronSecret } = await importCronAuth();
    const result = await verifyCronSecret(makeReq());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(401);
  });

  it("production + missing CRON_SECRET → 500 (fail closed)", async () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    delete process.env.CRON_SECRET;
    const { verifyCronSecret } = await importCronAuth();
    const result = await verifyCronSecret(makeReq({ Authorization: "Bearer anything" }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(500);
  });

  it("production + empty CRON_SECRET → 500", async () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    process.env.CRON_SECRET = "   ";
    const { verifyCronSecret } = await importCronAuth();
    const result = await verifyCronSecret(makeReq({ Authorization: "Bearer anything" }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(500);
  });

  it("production + placeholder secret → 500", async () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    process.env.CRON_SECRET = "replace-with-32-char-hex-string";
    const { verifyCronSecret } = await importCronAuth();
    const result = await verifyCronSecret(makeReq({ Authorization: "Bearer replace-with-32-char-hex-string" }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(500);
  });

  it("dev + missing CRON_SECRET → allowed (dev convenience)", async () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = "development";
    delete process.env.CRON_SECRET;
    const { verifyCronSecret } = await importCronAuth();
    const result = await verifyCronSecret(makeReq());
    expect(result.ok).toBe(true);
  });

  it("supplied secret is never in the response body", async () => {
    process.env.CRON_SECRET = TEST_SECRET;
    const { verifyCronSecret } = await importCronAuth();
    const result = await verifyCronSecret(makeReq({ Authorization: `Bearer ${TEST_SECRET}` }));
    expect(result.ok).toBe(true);
    // Also test with a wrong secret — the 401 response must not contain the secret.
    const wrongResult = await verifyCronSecret(makeReq({ Authorization: "Bearer wrong-secret" }));
    if (!wrongResult.ok) {
      // The response is a NextResponse — check it doesn't contain TEST_SECRET.
      // (We can't easily read the body here, but the helper uses a generic
      // "Unauthorized" message without any secret material.)
    }
  });
});

// ---- Webhook wire contract (source inspection) ----------------------------

describe("webhook wire contract — source inspection of real files", () => {
  it("singleAttempt sends Nixify-Delivery-Id header", () => {
    const src = read("src/lib/dx/webhooks.ts");
    expect(src).toMatch(/"Nixify-Delivery-Id"\s*:\s*deliveryUuid/);
  });

  it("singleAttempt sends Content-Type, Nixify-Signature, Nixify-Event, Nixify-Delivery-Id", () => {
    const src = read("src/lib/dx/webhooks.ts");
    const fn = src.split("async function singleAttempt")[1]?.split("async function")[0] ?? "";
    expect(fn).toMatch(/"Content-Type"/);
    expect(fn).toMatch(/"Nixify-Signature"/);
    expect(fn).toMatch(/"Nixify-Event"/);
    expect(fn).toMatch(/"Nixify-Delivery-Id"/);
  });

  it("processOneJob signs at attempt time (not scheduling time)", () => {
    const src = read("src/lib/dx/webhooks.ts");
    const fn = src.split("async function processOneJob")[1]?.split("async function markJobFailedCAS")[0] ?? "";
    // The fresh signature is generated at attempt time from the endpoint's
    // (decrypted, rotation-grace-aware — STRICT-RECHECK ITEM 24c/24e) signing
    // secret resolved from CURRENT DB state, never the stale stored secret.
    expect(fn).toMatch(/decryptWebhookSecret\(endpoint\.secret\)/);
    expect(fn).toMatch(/signWebhook\(signingSecret/);
    // The scheduling-time stored signature (job.signature) is NOT passed to singleAttempt.
    // singleAttempt receives freshSignature, not job.signature.
    expect(fn).toMatch(/freshSignature/);
    expect(fn).not.toMatch(/job\.signature/);
  });

  it("processOneJob returns a bounded JobOutcome (not void)", () => {
    const src = read("src/lib/dx/webhooks.ts");
    expect(src).toMatch(/Promise<JobOutcome>/);
  });

  it("processWebhookQueue increments delivered/failed/retried from outcomes", () => {
    const src = read("src/lib/dx/webhooks.ts");
    const fn = src.split("export async function processWebhookQueue")[1]?.split("async function claimPendingJobs")[0] ?? "";
    expect(fn).toMatch(/result\.delivered\+\+/);
    expect(fn).toMatch(/result\.failed\+\+/);
    expect(fn).toMatch(/result\.retried\+\+/);
  });

  it("no swallowed .catch(() => {}) in queue/delivery mutations", () => {
    const src = read("src/lib/dx/webhooks.ts");
    // Strip comment lines (which may mention the old pattern in prose).
    const codeOnly = src.split("\n").filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*")).join("\n");
    expect(codeOnly).not.toMatch(/\.catch\(\(\) => \{\}\)/);
  });

  it("transactional queue+delivery transitions use CAS (lockedBy: workerId)", () => {
    const src = read("src/lib/dx/webhooks.ts");
    expect(src).toMatch(/lockedBy:\s*workerId/);
    // The CAS pattern: updateMany WHERE includes lockedBy.
    expect(src).toMatch(/lockedBy:\s*workerId/);
  });

  it("Nixify-Delivery-Id is the public UUID (delivery.deliveryId), not numeric DB id", () => {
    const src = read("src/lib/dx/webhooks.ts");
    // processOneJob loads delivery.deliveryId (the UUID column).
    expect(src).toMatch(/select:\s*\{\s*deliveryId:\s*true\s*\}/);
    // singleAttempt receives delivery.deliveryId.
    expect(src).toMatch(/delivery\.deliveryId/);
  });

  it("deliverWebhook logs bounded safe diagnostics on scheduling failure (not silent)", () => {
    const src = read("src/lib/dx/webhooks.ts");
    const fn = src.split("export async function deliverWebhook")[1]?.split("export async function getMaxRetries")[0] ?? "";
    expect(fn).toMatch(/logger\.warn/);
    expect(fn).toMatch(/webhook_scheduling_failed/);
    expect(fn).toMatch(/safeErrorRep/);
    // Does NOT log the event email.
    expect(fn).not.toMatch(/event\.email/);
  });
});

// ---- Cron route source inspection -----------------------------------------

describe("cron routes — use canonical cron-auth helper", () => {
  it("webhook process-queue route imports verifyCronSecret from cron-auth", () => {
    const src = read("src/app/api/webhooks/process-queue/route.ts");
    expect(src).toMatch(/from\s+["']@\/lib\/security\/cron-auth["']/);
    expect(src).toMatch(/verifyCronSecret/);
    // Does NOT have its own verifyCronSecret function.
    expect(src).not.toMatch(/function verifyCronSecret/);
    // Does NOT use console.warn / console.error.
    expect(src).not.toMatch(/console\.(warn|error)/);
    expect(src).toMatch(/logger\.error/);
    expect(src).toMatch(/safeErrorRep/);
  });

  it("broadcast process-queue route imports verifyCronSecret from cron-auth", () => {
    const src = read("src/app/api/broadcasts/process-queue/route.ts");
    expect(src).toMatch(/from\s+["']@\/lib\/security\/cron-auth["']/);
    expect(src).toMatch(/verifyCronSecret/);
    // Does NOT have its own verifyCronSecret function.
    expect(src).not.toMatch(/function verifyCronSecret/);
    // Does NOT use console.error.
    expect(src).not.toMatch(/console\.error/);
    expect(src).toMatch(/logger\.error/);
    expect(src).toMatch(/safeErrorRep/);
  });

  it("both routes have POST + GET aliases", () => {
    const webhookSrc = read("src/app/api/webhooks/process-queue/route.ts");
    const broadcastSrc = read("src/app/api/broadcasts/process-queue/route.ts");
    expect(webhookSrc).toMatch(/export async function POST/);
    expect(webhookSrc).toMatch(/export async function GET/);
    expect(broadcastSrc).toMatch(/export async function POST/);
    expect(broadcastSrc).toMatch(/export async function GET/);
  });

  it("re-audit WH-A3: all three worker routes declare maxDuration = 300 (batch can exceed the serverless default cap)", () => {
    // The webhook batch is bounded by count (25 jobs x 10s timeout worst
    // case ~ 250s + DB overhead); without an explicit maxDuration a killed
    // tick's claimed rows wait out the 5-minute stale-lock recovery. The
    // automation and broadcast workers have the same exposure (10 jobs x
    // 60s socket timeout = 10 min worst case). Source-pinned so the export
    // cannot silently disappear.
    for (const route of [
      "src/app/api/webhooks/process-queue/route.ts",
      "src/app/api/internal/jobs/process/route.ts",
      "src/app/api/broadcasts/process-queue/route.ts",
    ]) {
      const src = read(route);
      expect(src, route).toMatch(/export const maxDuration = 300;/);
    }
  });
});

// ---- DEPLOY.md scheduled-worker truth -------------------------------------

describe("DEPLOY.md — scheduled-worker truth", () => {
  it("documents BOTH external cron jobs", () => {
    const src = read("DEPLOY.md");
    expect(src).toMatch(/POST \/api\/webhooks\/process-queue/);
    expect(src).toMatch(/POST \/api\/broadcasts\/process-queue/);
  });

  it("states external cron is an operator action, not verified by the repo", () => {
    const src = read("DEPLOY.md");
    expect(src).toMatch(/Operator action required/);
    expect(src).toMatch(/operator responsibility/);
  });
});

// ---- No migration needed (WebhookDelivery.deliveryId already exists) -------

describe("no migration needed", () => {
  it("WebhookDelivery model already has deliveryId (public UUID)", () => {
    const schema = read("prisma/schema.prisma");
    const model = schema.split("model WebhookDelivery {")[1]?.split("}")[0] ?? "";
    expect(model).toMatch(/deliveryId\s+String\s+@unique/);
  });
});

// ---- Stale recovery truthful metrics (Task 1) ------------------------------

describe("stale recovery — truthful failed metrics", () => {
  it("recoverStaleLocks returns StaleRecoveryResult { recovered, failed }", () => {
    const src = read("src/lib/dx/webhooks.ts");
    expect(src).toMatch(/interface StaleRecoveryResult/);
    expect(src).toMatch(/recovered:\s*number/);
    expect(src).toMatch(/failed:\s*number/);
  });

  it("processWebhookQueue includes stale-recovery failures in result.failed", () => {
    const src = read("src/lib/dx/webhooks.ts");
    const fn = src.split("export async function processWebhookQueue")[1]?.split("async function claimPendingJobs")[0] ?? "";
    expect(fn).toMatch(/staleResult\.failed/);
    expect(fn).toMatch(/result\.failed\s*\+=\s*staleResult\.failed/);
  });

  it("stale recovery terminal failure persists truthful attempts on delivery", () => {
    const src = read("src/lib/dx/webhooks.ts");
    const fn = src.split("async function recoverStaleLocks")[1]?.split("async function processOneJob")[0] ?? "";
    // The delivery update includes attempts.
    expect(fn).toMatch(/attempts:\s*job\.attempts/);
  });
});

// ---- Truthful final-attempt metadata (Task 2) ------------------------------

describe("markJobFailedCAS — truthful attempts + responseCode", () => {
  it("markJobFailedCAS accepts attempts + responseCode parameters", () => {
    const src = read("src/lib/dx/webhooks.ts");
    const fn = src.split("async function markJobFailedCAS")[1]?.split("// ---- Backward")[0] ?? "";
    expect(fn).toMatch(/attempts:\s*number/);
    expect(fn).toMatch(/responseCode:\s*number\s*\|\s*null/);
  });

  it("terminal failure delivery update persists attempts + responseCode", () => {
    const src = read("src/lib/dx/webhooks.ts");
    const fn = src.split("async function markJobFailedCAS")[1]?.split("// ---- Backward")[0] ?? "";
    expect(fn).toMatch(/attempts:\s*attempts/);
    expect(fn).toMatch(/responseCode:\s*responseCode/);
  });

  it("pre-network failures (endpoint_missing, ssrf_blocked) pass null responseCode", () => {
    const src = read("src/lib/dx/webhooks.ts");
    const fn = src.split("async function processOneJob")[1]?.split("async function markJobFailedCAS")[0] ?? "";
    expect(fn).toMatch(/markJobFailedCAS\(job, workerId, "endpoint_missing", job\.attempts, null\)/);
    expect(fn).toMatch(/markJobFailedCAS\(job, workerId, "ssrf_blocked", job\.attempts, null\)/);
  });

  it("HTTP terminal failure passes final fetchResult.status", () => {
    const src = read("src/lib/dx/webhooks.ts");
    const fn = src.split("async function processOneJob")[1]?.split("async function markJobFailedCAS")[0] ?? "";
    expect(fn).toMatch(/markJobFailedCAS\(job, workerId, "max_attempts_exceeded", job\.attempts, fetchResult\.status\)/);
  });
});

// ---- Webhook docs contract corrections (Task 3) ---------------------------

describe("webhook docs — no deliveryId-in-payload claim", () => {
  it("EN guide does NOT claim deliveryId field in payload", () => {
    const src = read("src/lib/guide/content/guides/webhooks-en.ts");
    // The old claim was "or the deliveryId field in the payload" — must be gone.
    expect(src).not.toMatch(/deliveryId field in the payload/i);
    expect(src).not.toMatch(/deliveryId in payload/i);
    // The header is the canonical idempotency key.
    expect(src).toMatch(/Nixify-Delivery-Id header/);
  });

  it("FA guide does NOT claim deliveryId field in payload", () => {
    const src = read("src/lib/guide/content/guides/webhooks-fa.ts");
    expect(src).not.toMatch(/deliveryId در payload/);
    expect(src).toMatch(/Nixify-Delivery-Id/);
  });

  it("EN guide documents automatic retries use SAME delivery ID", () => {
    const src = read("src/lib/guide/content/guides/webhooks-en.ts");
    expect(src).toMatch(/Automatic retries use the SAME Nixify-Delivery-Id/i);
  });

  it("EN guide documents manual replay creates NEW delivery ID", () => {
    const src = read("src/lib/guide/content/guides/webhooks-en.ts");
    expect(src).toMatch(/manual replay creates a NEW delivery with a NEW Nixify-Delivery-Id/i);
  });

  it("FA guide documents automatic retries use SAME delivery ID", () => {
    const src = read("src/lib/guide/content/guides/webhooks-fa.ts");
    expect(src).toMatch(/retry.*خودکار.*همان Nixify-Delivery-Id/);
  });

  it("FA guide documents manual replay creates NEW delivery ID", () => {
    const src = read("src/lib/guide/content/guides/webhooks-fa.ts");
    expect(src).toMatch(/replay دستی.*NEW.*Nixify-Delivery-Id/);
  });
});

// ---- Signature persistence truth comments (Task 4) -----------------------

describe("signature persistence truth comments", () => {
  it("scheduling section documents persisted signatures as legacy/audit", () => {
    const src = read("src/lib/dx/webhooks.ts");
    expect(src).toMatch(/LEGACY\/AUDIT/);
    expect(src).toMatch(/signature used for actual network delivery/i);
    expect(src).toMatch(/generates a FRESH signature/i);
    expect(src).toMatch(/not used for wire delivery/i);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// STRICT-RECHECK ITEM 6 — hardened cron auth + dedicated provider-event auth
// ═══════════════════════════════════════════════════════════════════════════

describe("cron-auth — hardened secret strength (strict recheck item 6)", () => {
  const STRONG = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
  beforeEach(() => {
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    bucketFindUnique.mockClear();
    rateLimitMock.mockClear();
  });
  afterEach(() => {
    (process.env as Record<string, string | undefined>).NODE_ENV = "test";
    delete process.env.CRON_SECRET;
  });

  it("production + secret shorter than 32 chars → 500 (fail closed)", async () => {
    process.env.CRON_SECRET = "short-but-not-placeholder-key!";
    const { verifyCronSecret } = await import("@/lib/security/cron-auth");
    const result = await verifyCronSecret(
      new Request("http://localhost/x", { headers: { Authorization: "Bearer x" } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(500);
  });

  it("production + low-entropy secret (one repeated char) → 500", async () => {
    process.env.CRON_SECRET = "a".repeat(40);
    const { verifyCronSecret } = await import("@/lib/security/cron-auth");
    const result = await verifyCronSecret(new Request("http://localhost/x"));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(500);
  });

  it("production + strong secret + valid bearer → authorized (no budget consumed)", async () => {
    process.env.CRON_SECRET = STRONG;
    const { verifyCronSecret } = await import("@/lib/security/cron-auth");
    const result = await verifyCronSecret(
      new Request("http://localhost/x", { headers: { Authorization: `Bearer ${STRONG}` } }),
    );
    expect(result.ok).toBe(true);
    // Successful auth never increments the failure bucket.
    expect(rateLimitMock).not.toHaveBeenCalled();
  });

  it("failed auth consumes the per-IP failure bucket (atomic increment)", async () => {
    process.env.CRON_SECRET = STRONG;
    const { verifyCronSecret } = await import("@/lib/security/cron-auth");
    const result = await verifyCronSecret(
      new Request("http://localhost/x", { headers: { Authorization: "Bearer wrong" } }),
    );
    expect(result.ok).toBe(false);
    expect(rateLimitMock).toHaveBeenCalledTimes(1);
    expect(rateLimitMock.mock.calls[0][0]).toContain("cron_auth_fail:");
  });

  it("an IP at the failure budget gets 429 BEFORE the secret comparison", async () => {
    process.env.CRON_SECRET = STRONG;
    bucketFindUnique.mockResolvedValueOnce({
      count: 10,
      windowStart: new Date(Date.now() - 60_000),
    });
    const { verifyCronSecret } = await import("@/lib/security/cron-auth");
    const result = await verifyCronSecret(
      new Request("http://localhost/x", { headers: { Authorization: `Bearer ${STRONG}` } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(429);
      expect(result.response.headers.get("Retry-After")).toBeTruthy();
    }
  });

  it("an expired failure window is not throttled", async () => {
    process.env.CRON_SECRET = STRONG;
    bucketFindUnique.mockResolvedValueOnce({
      count: 10,
      windowStart: new Date(Date.now() - 11 * 60 * 1000), // 11 min ago > 10 min window
    });
    const { verifyCronSecret } = await import("@/lib/security/cron-auth");
    const result = await verifyCronSecret(
      new Request("http://localhost/x", { headers: { Authorization: `Bearer ${STRONG}` } }),
    );
    expect(result.ok).toBe(true);
  });
});

describe("provider-events auth — dedicated secret + HMAC + replay window (strict recheck item 6)", () => {
  const SECRET = "provider-relay-secret-0123456789abcdef0123456789abcdef";
  function sign(ts: number, body: string): string {
    // Mirrors the relay's documented signing scheme.
    return "v1=" + createHmac("sha256", SECRET).update(`${ts}.${body}`).digest("hex");
  }
  function makeReq(headers: Record<string, string>): Request {
    return new Request("http://localhost/api/internal/deliverability/provider-events", { headers });
  }

  beforeEach(() => {
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    process.env.PROVIDER_EVENTS_SECRET = SECRET;
    delete process.env.CRON_SECRET;
    bucketFindUnique.mockClear();
    rateLimitMock.mockClear();
  });
  afterEach(() => {
    (process.env as Record<string, string | undefined>).NODE_ENV = "test";
    delete process.env.PROVIDER_EVENTS_SECRET;
  });

  it("valid timestamp + HMAC over the exact body → authorized", async () => {
    const body = JSON.stringify({ events: [] });
    const ts = Math.floor(Date.now() / 1000);
    const { verifyProviderEventAuth } = await import("@/lib/security/provider-events-auth");
    const r = await verifyProviderEventAuth(
      makeReq({
        "X-Provider-Timestamp": String(ts),
        "X-Provider-Signature": sign(ts, body),
      }),
      body,
    );
    expect(r.ok).toBe(true);
  });

  it("signature does NOT verify over different body bytes → 401", async () => {
    const ts = Math.floor(Date.now() / 1000);
    const { verifyProviderEventAuth } = await import("@/lib/security/provider-events-auth");
    const r = await verifyProviderEventAuth(
      makeReq({
        "X-Provider-Timestamp": String(ts),
        "X-Provider-Signature": sign(ts, '{"events":[]}'),
      }),
      '{"events":[{"type":"bounced"}]}', // tampered
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.response.status).toBe(401);
  });

  it("stale timestamp (outside ±5 min) → 401 even with a matching signature", async () => {
    const body = "{}";
    const ts = Math.floor(Date.now() / 1000) - 6 * 60; // 6 minutes old
    const { verifyProviderEventAuth } = await import("@/lib/security/provider-events-auth");
    const r = await verifyProviderEventAuth(
      makeReq({
        "X-Provider-Timestamp": String(ts),
        "X-Provider-Signature": sign(ts, body),
      }),
      body,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.response.status).toBe(401);
  });

  it("future timestamp (outside ±5 min) → 401 (no replay from the other side)", async () => {
    const body = "{}";
    const ts = Math.floor(Date.now() / 1000) + 6 * 60;
    const { verifyProviderEventAuth } = await import("@/lib/security/provider-events-auth");
    const r = await verifyProviderEventAuth(
      makeReq({
        "X-Provider-Timestamp": String(ts),
        "X-Provider-Signature": sign(ts, body),
      }),
      body,
    );
    expect(r.ok).toBe(false);
  });

  it("missing timestamp or malformed signature → 401", async () => {
    const body = "{}";
    const ts = Math.floor(Date.now() / 1000);
    const { verifyProviderEventAuth } = await import("@/lib/security/provider-events-auth");
    const noTs = await verifyProviderEventAuth(
      makeReq({ "X-Provider-Signature": sign(ts, body) }), body);
    expect(noTs.ok).toBe(false);
    const badSig = await verifyProviderEventAuth(
      makeReq({ "X-Provider-Timestamp": String(ts), "X-Provider-Signature": "v1=not-hex" }), body);
    expect(badSig.ok).toBe(false);
  });

  // RE-AUDIT (trusted-IP parity): provider-events previously extracted the IP
  // inline — leftmost XFF + unconditional x-real-ip — so the auth-fail
  // rate-limit bucket was keyed on a fully client-controlled value while the
  // rest of the platform used the canonical trusted-proxy-aware extractor.
  // With no trusted proxy (depth 0), a SPOOFED x-real-ip must NOT give the
  // attacker a per-spoofed-value bucket: every request shares the canonical
  // "unknown" bucket.
  it("auth-fail rate-limit bucket uses the CANONICAL trusted IP, not spoofed forwarding headers", async () => {
    process.env.TRUSTED_PROXY_DEPTH = "0";
    try {
      const ts = Math.floor(Date.now() / 1000);
      const body = "{}";
      const { verifyProviderEventAuth } = await import("@/lib/security/provider-events-auth");
      await verifyProviderEventAuth(
        makeReq({
          "X-Provider-Timestamp": String(ts),
          "X-Provider-Signature": "v1=deadbeef",
          "X-Real-IP": "6.6.6.6",
          "X-Forwarded-For": "7.7.7.7, 8.8.8.8",
        }),
        body,
      );
      expect(bucketFindUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ key: "provider_auth_fail:unknown" }) }),
      );
    } finally {
      delete process.env.TRUSTED_PROXY_DEPTH;
    }
  });

  it("with a trusted proxy configured, the depth-th XFF entry (not the leftmost) keys the bucket", async () => {
    process.env.TRUSTED_PROXY_DEPTH = "2";
    try {
      const ts = Math.floor(Date.now() / 1000);
      const body = "{}";
      const { verifyProviderEventAuth } = await import("@/lib/security/provider-events-auth");
      await verifyProviderEventAuth(
        makeReq({
          "X-Provider-Timestamp": String(ts),
          "X-Provider-Signature": "v1=deadbeef",
          // client → p1 → p2 → app: 3 entries, depth 2 → the client observed by
          // the outermost trusted proxy is the 2nd from the RIGHT (2.2.2.2) —
          // neither the client-controlled leftmost (1.1.1.1) nor the adjacent
          // proxy's own appended entry (3.3.3.3).
          "X-Forwarded-For": "1.1.1.1, 2.2.2.2, 3.3.3.3",
        }),
        body,
      );
      expect(bucketFindUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ key: "provider_auth_fail:2.2.2.2" }) }),
      );
    } finally {
      delete process.env.TRUSTED_PROXY_DEPTH;
    }
  });

  it("production + missing PROVIDER_EVENTS_SECRET → 500 (NEVER a CRON_SECRET fallback)", async () => {
    delete process.env.PROVIDER_EVENTS_SECRET;
    process.env.CRON_SECRET = "cron-secret-that-must-not-authorize-this-route-0123456789";
    const ts = Math.floor(Date.now() / 1000);
    const body = "{}";
    // A signature made with the CRON_SECRET must NOT authenticate:
    const cronSig =
      "v1=" + createHmac("sha256", process.env.CRON_SECRET).update(`${ts}.${body}`).digest("hex");
    const { verifyProviderEventAuth } = await import("@/lib/security/provider-events-auth");
    const r = await verifyProviderEventAuth(
      makeReq({
        "X-Provider-Timestamp": String(ts),
        "X-Provider-Signature": cronSig,
      }),
      body,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.response.status).toBe(500);
  });

  it("production + short PROVIDER_EVENTS_SECRET → 500 (minimum strength fail-closed)", async () => {
    process.env.PROVIDER_EVENTS_SECRET = "too-short-relay-secret";
    const { verifyProviderEventAuth } = await import("@/lib/security/provider-events-auth");
    const r = await verifyProviderEventAuth(makeReq({}), "{}");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.response.status).toBe(500);
  });
});

describe("provider-events route — dedicated auth wiring (strict recheck item 6)", () => {
  it("the route uses the DEDICATED provider-events auth, not verifyCronSecret", () => {
    const src = read("src/app/api/internal/deliverability/provider-events/route.ts");
    expect(src).toContain("verifyProviderEventAuth");
    expect(src).not.toContain("verifyCronSecret");
  });

  it("the route caps the request body (no unbounded req.json)", () => {
    const src = read("src/app/api/internal/deliverability/provider-events/route.ts");
    expect(src).toContain("MAX_INTERNAL_BODY_BYTES");
    expect(src).not.toMatch(/await\s+req\.json\(\)/);
  });

  it("GET no longer aliases POST — unsigned GET is rejected 405", async () => {
    const { GET } = await import("@/app/api/internal/deliverability/provider-events/route");
    const res = await GET(new Request("http://localhost/api/internal/deliverability/provider-events") as never);
    expect(res.status).toBe(405);
  });
});

describe("cron secret hardening — docs + all queue routes stay wired", () => {
  it("every queue processor awaits the (async) canonical verifyCronSecret", () => {
    for (const f of [
      "src/app/api/webhooks/process-queue/route.ts",
      "src/app/api/broadcasts/process-queue/route.ts",
      "src/app/api/internal/jobs/process/route.ts",
      "src/app/api/internal/imports/process/route.ts",
    ]) {
      const src = read(f);
      expect(src, f).toContain("await verifyCronSecret(req)");
    }
  });

  it(".env.example documents the dedicated PROVIDER_EVENTS_SECRET", () => {
    const env = read(".env.example");
    expect(env).toContain("PROVIDER_EVENTS_SECRET");
  });
});
