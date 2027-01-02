/**
 * Phase 7 Webhook system — secure, tenant-safe, durable.
 *
 * CRITICAL: Webhook delivery is at-least-once. Receivers SHOULD dedupe
 * using the stable Nixify-Delivery-Id header.
 *
 * Signing: signatures are generated at ATTEMPT time (not scheduling time)
 * using the current endpoint secret + a fresh timestamp + the exact raw
 * payload. This guarantees the timestamp belongs to the actual attempt,
 * not the scheduling time. The 5-minute verification tolerance is for
 * clock drift, NOT queue wait time.
 */
import { createHmac, randomBytes, randomUUID } from "crypto";
import { db } from "@/lib/db";
import { rateLimit } from "@/lib/ratelimit";
import { validateWebhookDestination, pinnedWebhookFetch, type SsrfCheckResult } from "@/lib/dx/ssrf";
import { logger } from "@/lib/logger";
import { safeErrorRep } from "@/lib/log-sanitizer";

// ---- Types -----------------------------------------------------------------

export interface WebhookEvent {
  type: string;             // envelope type: "nixify.event.received", "otp.sent", etc.
  requestId: string;
  email: string;
  timestamp: string;       // ISO 8601
  data: Record<string, unknown>;
}

export interface WebhookEndpointRow {
  id: number;
  userId: number | null;
  url: string;
  secret: string;
  events: string;
  isActive: boolean;
}

// ---- Constants -------------------------------------------------------------

export const STALE_LOCK_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
export const MAX_BATCH_SIZE = 25;
export const BACKOFF_BASE_MS = 10_000; // 10s, 30s, 90s

// ---- Secret + signing (preserved compatibility) ----------------------------

export function generateWebhookSecret(): string {
  return "mg_whsec_" + randomBytes(24).toString("base64url");
}

export function signWebhook(secret: string, payload: string, timestamp: number = Date.now()): string {
  const signedPayload = `${timestamp}.${payload}`;
  const mac = createHmac("sha256", secret).update(signedPayload).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

export function verifyWebhookSignature(
  secret: string,
  payload: string,
  signatureHeader: string,
  toleranceMs: number = 5 * 60 * 1000,
): boolean {
  const parts = Object.fromEntries(signatureHeader.split(",").map((p) => p.split("=")));
  const t = Number(parts.t);
  const v1 = parts.v1;
  if (!t || !v1) return false;
  if (Math.abs(Date.now() - t) > toleranceMs) return false;
  const signedPayload = `${t}.${payload}`;
  const expected = createHmac("sha256", secret).update(signedPayload).digest("hex");
  if (expected.length !== v1.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ v1.charCodeAt(i);
  return diff === 0;
}

// ---- Event subscription matching (section 6) -------------------------------

/** Normalize comma-separated event subscriptions. Returns a trimmed array. */
export function normalizeSubscriptions(events: string): string[] {
  return events.split(",").map((s) => s.trim()).filter(Boolean);
}

/** Check if an endpoint subscribes to a given event type. */
export function endpointMatchesEvent(endpointEvents: string, eventType: string): boolean {
  const subs = normalizeSubscriptions(endpointEvents);
  return subs.includes(eventType) || subs.includes("*");
}

// ---- Safe error classification (section 20) --------------------------------

export type WebhookError =
  | "network_error" | "timeout" | "http_4xx" | "http_5xx"
  | "ssrf_blocked" | "endpoint_missing" | "configuration_error"
  | "max_attempts_exceeded";

export function classifyFetchError(err: unknown, httpStatus: number | null): WebhookError {
  if (httpStatus !== null) {
    if (httpStatus >= 400 && httpStatus < 500) return "http_4xx";
    if (httpStatus >= 500) return "http_5xx";
    if (httpStatus >= 300 && httpStatus < 400) return "network_error"; // redirects are never followed
  }
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    if (msg.includes("timeout") || msg.includes("timed out") || msg.includes("abort")) return "timeout";
    if (msg.includes("redirect")) return "network_error";
    if (msg.includes("ssrf") || msg.includes("private") || msg.includes("blocked")) return "ssrf_blocked";
  }
  // SSRF validation results (SsrfCheckResult objects from pinnedWebhookFetch).
  if (err && typeof err === "object" && "code" in (err as Record<string, unknown>)) {
    const code = String((err as Record<string, unknown>).code);
    if (code === "ssrf_blocked" || code === "port_not_allowed" || code === "http_not_allowed") {
      return "ssrf_blocked";
    }
  }
  return "network_error";
}

// ---- Durable scheduling (section 11) ----------------------------------------
// ALL deliveries enter the queue BEFORE network delivery. No inline fetch.
//
// NOTE on persisted signature fields: the scheduling-time `signature` stored
// in WebhookDelivery.signature and WebhookQueue.signature is LEGACY/AUDIT
// compatibility data. It represents the scheduling-time signature, NOT the
// signature used for actual network delivery. The worker (processOneJob)
// generates a FRESH signature at attempt time using the current endpoint
// secret + a fresh timestamp + the exact payload. This guarantees the
// signature timestamp belongs to the actual HTTP attempt, not the scheduling
// time. Do NOT use the persisted scheduling-time signature for delivery.
// No schema migration is needed — the columns are retained for audit but
// are not used for wire delivery.

/**
 * Schedule webhook deliveries for a USER event (section 3).
 * Targets ONLY active endpoints where WebhookEndpoint.userId === userId.
 * Never another tenant. Never userId=null (system endpoints).
 *
 * Creates WebhookDelivery(pending) + WebhookQueue(pending) records.
 * Does NOT make any network call — the processor handles delivery.
 */
export async function scheduleUserWebhookDeliveries(
  userId: number,
  event: WebhookEvent,
  dedupeKeyPrefix?: string,
): Promise<{ scheduled: number }> {
  const endpoints = await db.webhookEndpoint.findMany({
    where: { userId, isActive: true },
  });
  const matching = endpoints.filter((ep) => endpointMatchesEvent(ep.events, event.type));
  let scheduled = 0;

  const { decryptWebhookSecret } = await import("@/lib/dx/webhook-secret-crypto");
  for (const ep of matching) {
    const payload = JSON.stringify(event);
    const signature = signWebhook(decryptWebhookSecret(ep.secret), payload);
    const deliveryId = randomUUID();
    const dedupeKey = dedupeKeyPrefix
      ? `${dedupeKeyPrefix}:endpoint:${ep.id}`
      : null;

    // Create delivery record (pending) + queue job (pending) — atomically.
    // dedupeKey is DB-enforced unique — P2002 means a concurrent request
    // already scheduled this delivery (idempotent — skip).
    // The retry ceiling is resolved BEFORE the transaction: getMaxRetriesForEndpoint
    // reads through the GLOBAL client, and a global-db read inside an interactive
    // transaction violates the transaction-boundary rule resource-capacity.ts
    // enforces (and deadlocks single-lane serialized databases like PGlite).
    try {
      const maxRetries = await getMaxRetriesForEndpoint(ep.id);
      await db.$transaction(async (tx) => {
        const delivery = await tx.webhookDelivery.create({
          data: {
            deliveryId,
            endpointId: ep.id,
            eventId: event.type,
            requestId: event.requestId,
            payload,
            signature,
            status: "pending",
            attempts: 0,
            dedupeKey,
          },
        });
        await tx.webhookQueue.create({
          data: {
            endpointId: ep.id,
            deliveryId: delivery.id,
            payload,
            signature,
            eventType: event.type,
            attempts: 0,
            maxRetries,
            nextRetryAt: new Date(), // immediately available
            status: "pending",
          },
        });
      });
      scheduled++;
    } catch (e: any) {
      // P2002 on dedupeKey → already scheduled by a concurrent request — idempotent skip.
      if (e?.code !== "P2002") throw e;
    }
  }

  return { scheduled };
}

/**
 * Schedule webhook deliveries for a SYSTEM event (section 3).
 * Targets ONLY explicit system endpoints where WebhookEndpoint.userId === null.
 * Never tenant endpoints.
 */
export async function scheduleSystemWebhookDeliveries(
  event: WebhookEvent,
): Promise<{ scheduled: number }> {
  const endpoints = await db.webhookEndpoint.findMany({
    where: { userId: null, isActive: true },
  });
  const matching = endpoints.filter((ep) => endpointMatchesEvent(ep.events, event.type));

  const { decryptWebhookSecret } = await import("@/lib/dx/webhook-secret-crypto");
  for (const ep of matching) {
    const payload = JSON.stringify(event);
    const signature = signWebhook(decryptWebhookSecret(ep.secret), payload);
    const deliveryId = randomUUID();

    // Retry ceiling BEFORE the transaction (see scheduleUserWebhookDeliveries).
    const maxRetries = await getMaxRetriesForEndpoint(ep.id);
    await db.$transaction(async (tx) => {
      const delivery = await tx.webhookDelivery.create({
        data: {
          deliveryId,
          endpointId: ep.id,
          eventId: event.type,
          requestId: event.requestId,
          payload,
          signature,
          status: "pending",
          attempts: 0,
        },
      });
      await tx.webhookQueue.create({
        data: {
          endpointId: ep.id,
          deliveryId: delivery.id,
          payload,
          signature,
          eventType: event.type,
          attempts: 0,
          maxRetries,
          nextRetryAt: new Date(),
          status: "pending",
        },
      });
    });
  }

  return { scheduled: matching.length };
}

/**
 * Rate + backlog limits for user-initiated webhook operations (test +
 * replay) — deep-audit M-Auth-7. Previously these dashboard routes had NO
 * rate limit: an authenticated user could enqueue unbounded pending
 * deliveries to their own endpoints (queue/DB flood + outbound HTTP
 * amplification). The worker already serializes per-batch; these caps
 * bound the user's ability to create work at all.
 *
 * Throws Error("rate_limited") (with .retryAfterSeconds) or
 * Error("pending_backlog") — routes map both to 429.
 */
export const WEBHOOK_TEST_PER_USER_PER_MIN = 30;
export const WEBHOOK_REPLAY_PER_USER_PER_MIN = 20;
export const WEBHOOK_OPS_PER_ENDPOINT_PER_MIN = 10;
export const WEBHOOK_PENDING_BACKLOG_CAP = 100;

async function enforceWebhookOperationLimits(params: {
  userId: number;
  endpointId?: number;
  kind: "test" | "replay";
}): Promise<void> {
  const perUser = await rateLimit(
    `wh_ops_${params.kind}:${params.userId}`,
    params.kind === "test" ? WEBHOOK_TEST_PER_USER_PER_MIN : WEBHOOK_REPLAY_PER_USER_PER_MIN,
    60_000,
  );
  if (!perUser.allowed) {
    const err = new Error("rate_limited");
    (err as any).retryAfter = perUser.retryAfterSeconds ?? 60;
    throw err;
  }
  if (params.endpointId !== undefined) {
    const perEndpoint = await rateLimit(
      `wh_ops_ep:${params.endpointId}`,
      WEBHOOK_OPS_PER_ENDPOINT_PER_MIN,
      60_000,
    );
    if (!perEndpoint.allowed) {
      const err = new Error("rate_limited");
      (err as any).retryAfter = perEndpoint.retryAfterSeconds ?? 60;
      throw err;
    }
    const pending = await db.webhookDelivery.count({
      where: { endpointId: params.endpointId, status: "pending" },
    });
    if (pending >= WEBHOOK_PENDING_BACKLOG_CAP) {
      throw new Error("pending_backlog");
    }
  }
}

/**
 * Schedule a test delivery to a specific endpoint (section 23).
 * Uses "nixify.webhook.test" event type, bypasses subscription matching.
 */
export async function scheduleTestDelivery(
  endpointId: number,
  userId: number,
): Promise<{ deliveryId: string }> {
  // Verify ownership (tenant-scoped). STRICT-RECHECK ITEM 24b — a TEST
  // delivery to a deactivated endpoint is refused (the queue worker refuses
  // inactive endpoints at attempt time; scheduling must not bypass that).
  const ep = await db.webhookEndpoint.findFirst({
    where: { id: endpointId, userId, isActive: true },
  });
  if (!ep) throw new Error("endpoint_missing");

  // M-Auth-7: per-user/per-endpoint rate limit + pending backlog cap.
  await enforceWebhookOperationLimits({ userId, endpointId: ep.id, kind: "test" });

  const event: WebhookEvent = {
    type: "nixify.webhook.test",
    requestId: `test_${randomUUID()}`,
    email: "test@nixify.local",
    timestamp: new Date().toISOString(),
    data: { message: "Test webhook delivery from Nixify dashboard" },
  };
  const payload = JSON.stringify(event);
  const { decryptWebhookSecret } = await import("@/lib/dx/webhook-secret-crypto");
  const signature = signWebhook(decryptWebhookSecret(ep.secret), payload);
  const deliveryId = randomUUID();

  // Retry ceiling BEFORE the transaction (see scheduleUserWebhookDeliveries).
  const maxRetries = await getMaxRetriesForEndpoint(ep.id);
  await db.$transaction(async (tx) => {
    const delivery = await tx.webhookDelivery.create({
      data: {
        deliveryId,
        endpointId: ep.id,
        eventId: event.type,
        requestId: event.requestId,
        payload,
        signature,
        status: "pending",
        attempts: 0,
      },
    });
    await tx.webhookQueue.create({
      data: {
        endpointId: ep.id,
        deliveryId: delivery.id,
        payload,
        signature,
        eventType: event.type,
        attempts: 0,
        maxRetries,
        nextRetryAt: new Date(),
        status: "pending",
      },
    });
  });

  return { deliveryId };
}

/**
 * Resolve a delivery for replay, verifying ownership through its endpoint.
 *
 * RE-AUDIT L4 (bind replay parent): the [id] nested route accepted the
 * endpoint id, validated it, then DROPPED it —
 * POST /api/dashboard/webhooks/999/deliveries/<deliveryId-owned-by-endpoint-5>/replay
 * replayed successfully with a URL that owns nothing. When
 * `expectedEndpointId` is provided the delivery must belong to EXACTLY that
 * endpoint; any mismatch is the same safe "endpoint_missing" (404, no leak).
 */
export async function resolveOwnedDelivery(
  originalDeliveryId: string,
  userId: number,
  expectedEndpointId?: number,
) {
  const original = await db.webhookDelivery.findUnique({
    where: { deliveryId: originalDeliveryId },
    include: { endpoint: true },
  });
  if (!original || !original.endpoint) throw new Error("endpoint_missing");
  if (original.endpoint.userId !== userId) throw new Error("endpoint_missing"); // cross-tenant = not found
  if (expectedEndpointId !== undefined && original.endpointId !== expectedEndpointId) {
    // Parent-binding mismatch: the URL's endpoint id does not own this
    // delivery — indistinguishable from a missing delivery (no leak).
    throw new Error("endpoint_missing");
  }
  return original;
}

/**
 * Schedule a manual replay of an existing delivery (section 24).
 * Creates a NEW auditable delivery with a fresh signature (current secret + fresh timestamp).
 * Does NOT mutate the original delivery.
 */
export async function scheduleReplayDelivery(
  originalDeliveryId: string,
  userId: number,
  expectedEndpointId?: number,
): Promise<{ deliveryId: string }> {
  // Fetch the original delivery, verifying ownership through the endpoint
  // (+ the L4 parent binding when the URL carries an endpoint id).
  const original = await resolveOwnedDelivery(originalDeliveryId, userId, expectedEndpointId);
  // STRICT-RECHECK ITEM 24b — replays are refused for deactivated endpoints
  // (same guard the queue worker enforces at attempt time).
  if (!original.endpoint.isActive) throw new Error("endpoint_inactive");

  // M-Auth-7: per-user/per-endpoint rate limit + pending backlog cap.
  await enforceWebhookOperationLimits({ userId, endpointId: original.endpointId, kind: "replay" });

  // Re-sign with the CURRENT secret + fresh timestamp.
  const payload = original.payload; // same payload
  const { decryptWebhookSecret } = await import("@/lib/dx/webhook-secret-crypto");
  const signature = signWebhook(decryptWebhookSecret(original.endpoint.secret), payload);
  const deliveryId = randomUUID();

  // Retry ceiling BEFORE the transaction (see scheduleUserWebhookDeliveries).
  const maxRetries = await getMaxRetriesForEndpoint(original.endpointId);
  await db.$transaction(async (tx) => {
    const delivery = await tx.webhookDelivery.create({
      data: {
        deliveryId,
        endpointId: original.endpointId,
        eventId: original.eventId,
        requestId: original.requestId,
        payload,
        signature,
        status: "pending",
        attempts: 0,
        replayOfId: original.id,
      },
    });
    await tx.webhookQueue.create({
      data: {
        endpointId: original.endpointId,
        deliveryId: delivery.id,
        payload,
        signature,
        eventType: original.eventId,
        attempts: 0,
        maxRetries,
        nextRetryAt: new Date(),
        status: "pending",
      },
    });
  });

  return { deliveryId };
}

// ---- Queue processor (sections 12, 13, 14) ---------------------------------

/** Bounded outcome for a single processed job. */
export type JobOutcome = "delivered" | "retried" | "failed" | "superseded";

/**
 * Process pending webhook queue jobs. Atomic claiming via updateMany
 * WHERE status='pending' AND nextRetryAt <= NOW(). Stale-lock recovery
 * via 5-minute timeout. Bounded batch.
 *
 * Metrics reflect REAL committed state transitions — not just code intent.
 */
export async function processWebhookQueue(): Promise<{
  processed: number; delivered: number; failed: number; retried: number; recovered: number;
}> {
  const result = { processed: 0, delivered: 0, failed: 0, retried: 0, recovered: 0 };

  // 1. Recover stale locks (workers that died after claiming).
  const staleResult = await recoverStaleLocks();
  result.recovered = staleResult.recovered;
  result.failed += staleResult.failed; // include terminal failures from stale recovery

  // 2. Claim a bounded batch of pending jobs.
  const workerId = randomUUID();
  const jobs = await claimPendingJobs(MAX_BATCH_SIZE, workerId);

  for (const job of jobs) {
    result.processed++;
    // Re-audit WH-A1 — PER-JOB ERROR ISOLATION (parity with the automation
    // processor and the broadcast tick, which already contained per-job
    // failures). processOneJob's persist helpers deliberately re-throw on
    // DB-persist failure, and decryptWebhookSecret throws LOUD on a
    // tampered/undecryptable secret envelope — an uncaught throw used to
    // abort the WHOLE batch (route 500, remaining claimed jobs stalled ~5
    // minutes until stale recovery, and a poison endpoint made EVERY cron
    // pass 500 forever). The batch now contains the failure per job.
    try {
      const outcome = await processOneJob(job, workerId);
      if (outcome === "delivered") result.delivered++;
      else if (outcome === "failed") result.failed++;
      else if (outcome === "retried") result.retried++;
      // "superseded" is not counted in delivered/failed/retried.
      // Re-audit WH-A4 — one structured line per job outcome (durable state
      // already lives on WebhookQueue/WebhookDelivery rows; this is the
      // operator-visible per-delivery telemetry).
      logger.info("webhook_job_processed", {
        component: "webhook-queue",
        jobId: job.id,
        endpointId: job.endpointId,
        outcome,
        attempt: job.attempts,
      });
    } catch (jobErr) {
      // An in-process exception escaped processOneJob. Contain it, log it
      // with safe classification only, and CAS-guarded on lockedBy=workerId —
      // a superseded/stale job is untouched. Either way THE BATCH CONTINUES.
      //
      // Re-audit WH-A2 — TRANSIENT-VS-POISON CLASSIFICATION. The old catch
      // TERMINAL-FAILED every escaped exception with code
      // "configuration_error", so a TRANSIENT DB outage (Prisma connection
      // class — P1001 unreachable / P1008 timeout / P1017 closed connection /
      // P2024 pool timeout) that interrupted a persist helper rethrow was
      // permanently failed mid-incident: the job died with a LIE in
      // lastError and a dead delivery row. Now transient DB errors keep the
      // job claimable (retryable with backoff, safe "database_error" code);
      // everything else — notably the LOUD decrypt failure of a tampered
      // secret envelope (the poison job) and unknown throws — stays
      // terminal-failed exactly as the WH-A1 poison regression pins.
      const transientDb = isTransientDbError(jobErr);
      logger.error("webhook_job_processing_failed", {
        component: "webhook-queue",
        jobId: job.id,
        endpointId: job.endpointId,
        error: safeErrorRep(jobErr, transientDb ? "database_error" : "internal_error"),
        transientDb,
      });
      try {
        if (transientDb) {
          const requeued = await markJobRetryableCAS(job, workerId, job.attempts);
          if (requeued) result.retried++;
        } else {
          const terminated = await markJobFailedCAS(job, workerId, "configuration_error", job.attempts, null);
          if (terminated) result.failed++;
        }
      } catch (termErr) {
        logger.error("webhook_job_terminate_failed", {
          component: "webhook-queue",
          jobId: job.id,
          error: safeErrorRep(termErr, "database_error"),
        });
      }
    }
  }

  return result;
}

/** Claim pending jobs atomically. Only one worker can win each job. */
async function claimPendingJobs(batchSize: number, workerId: string) {
  const now = new Date();
  // Find candidates
  const candidates = await db.webhookQueue.findMany({
    where: { status: "pending", nextRetryAt: { lte: now } },
    orderBy: { nextRetryAt: "asc" },
    take: batchSize,
  });

  const claimed: typeof candidates = [];
  for (const candidate of candidates) {
    // Atomic claim: updateMany WHERE status='pending' → only one worker succeeds.
    const updateResult = await db.webhookQueue.updateMany({
      where: { id: candidate.id, status: "pending", nextRetryAt: { lte: now } },
      data: {
        status: "processing",
        lockedAt: now,
        lockedBy: workerId,
        attempts: { increment: 1 },
      },
    });
    if (updateResult.count === 1) {
      const fresh = await db.webhookQueue.findUnique({ where: { id: candidate.id } });
      if (fresh) claimed.push(fresh);
    }
  }
  return claimed;
}

/** Result of stale-lock recovery: committed outcomes. */
interface StaleRecoveryResult {
  recovered: number;
  failed: number;
}

/** Recover stale locks: jobs in 'processing' with lockedAt older than 5 min. */
async function recoverStaleLocks(): Promise<StaleRecoveryResult> {
  const cutoff = new Date(Date.now() - STALE_LOCK_TIMEOUT_MS);
  const result: StaleRecoveryResult = { recovered: 0, failed: 0 };

  // Find stale processing jobs whose lockedAt is older than the timeout.
  const stale = await db.webhookQueue.findMany({
    where: { status: "processing", lockedAt: { lt: cutoff } },
    select: { id: true, attempts: true, maxRetries: true, deliveryId: true, lockedAt: true },
  });

  for (const job of stale) {
    if (job.attempts >= job.maxRetries) {
      // Exhausted retries — mark queue job AND delivery as failed atomically.
      // Persist truthful attempts count on the delivery audit row.
      await db.$transaction(async (tx) => {
        const updated = await tx.webhookQueue.updateMany({
          where: {
            id: job.id,
            status: "processing",
            lockedAt: { lt: cutoff },
          },
          data: {
            status: "failed",
            failedAt: new Date(),
            lastError: "max_attempts_exceeded",
            lockedAt: null,
            lockedBy: null,
          },
        });
        if (updated.count === 0) return; // CAS lost — skip
        await tx.webhookDelivery.updateMany({
          where: { id: job.deliveryId },
          data: {
            status: "failed",
            lastError: "max_attempts_exceeded",
            attempts: job.attempts, // truthful final attempt count
            responseCode: null, // no HTTP response for stale recovery
          },
        });
        result.failed++; // count committed terminal failure
      });
    } else {
      // Reset to pending with exponential backoff for retry.
      const backoff = Math.min(BACKOFF_BASE_MS * Math.pow(3, job.attempts - 1), 90_000);
      const updated = await db.webhookQueue.updateMany({
        where: {
          id: job.id,
          status: "processing",
          lockedAt: { lt: cutoff },
        },
        data: {
          status: "pending",
          lockedAt: null,
          lockedBy: null,
          nextRetryAt: new Date(Date.now() + backoff),
        },
      });
      if (updated.count === 1) {
        result.recovered++;
      }
    }
  }
  return result;
}

/**
 * Process a single claimed job. Returns a bounded outcome.
 *
 * Stale-worker CAS: the final queue mutation includes `lockedBy: workerId`
 * in the WHERE clause. If the worker no longer owns the claim (e.g. the lock
 * was recovered by another worker), the update affects 0 rows and the job
 * is returned as "superseded" — no contradictory delivery mutation occurs.
 *
 * Sign at attempt time: the signature is generated immediately before the
 * HTTP request using the CURRENT endpoint secret + a fresh timestamp + the
 * exact raw payload. The stored scheduling-time signature is NOT used.
 */
async function processOneJob(job: {
  id: number; endpointId: number; deliveryId: number; payload: string;
  signature: string; eventType: string; attempts: number; maxRetries: number;
  createdAt?: Date | null;
}, workerId: string): Promise<JobOutcome> {
  const endpoint = await db.webhookEndpoint.findUnique({
    where: { id: job.endpointId },
  });
  if (!endpoint || !endpoint.isActive) {
    return await markJobFailedCAS(job, workerId, "endpoint_missing", job.attempts, null);
  }

  // SSRF validation BEFORE every network call (section 18).
  const ssrfResult = await validateWebhookDestination(endpoint.url);
  if (!ssrfResult.ok) {
    return await markJobFailedCAS(job, workerId, "ssrf_blocked", job.attempts, null);
  }

  // Load the delivery to get the public UUID for the Nixify-Delivery-Id header.
  const delivery = await db.webhookDelivery.findUnique({
    where: { id: job.deliveryId },
    select: { deliveryId: true },
  });
  if (!delivery) {
    // Delivery row was deleted — mark queue job failed.
    return await markJobFailedCAS(job, workerId, "endpoint_missing", job.attempts, null);
  }

  // Sign at attempt time: fresh timestamp, exact payload.
  // STRICT-RECHECK ITEM 24c — ROTATION GRACE: if the endpoint's secret was
  // rotated AFTER this job was scheduled and within the grace window, the
  // job keeps being signed with the PREVIOUS secret (the receiver may not
  // have rotated yet; the rotate route has always documented this contract,
  // but the worker previously re-signed with the new secret, breaking
  // in-flight deliveries mid-rotation). Jobs scheduled after the rotation,
  // and any job once the grace window lapses, use the CURRENT secret.
  const { decryptWebhookSecret } = await import("@/lib/dx/webhook-secret-crypto");
  let signingSecret = decryptWebhookSecret(endpoint.secret);
  const rotatedAt = endpoint.secretRotatedAt;
  const scheduledAt = job.createdAt ?? null;
  if (
    rotatedAt &&
    endpoint.previousSecret &&
    scheduledAt &&
    scheduledAt.getTime() <= rotatedAt.getTime() &&
    Date.now() - rotatedAt.getTime() < WEBHOOK_SECRET_ROTATION_GRACE_MS
  ) {
    signingSecret = decryptWebhookSecret(endpoint.previousSecret);
  }
  const freshSignature = signWebhook(signingSecret, job.payload);

  // Single HTTP attempt with safe fetch options (redirect: error, 10s timeout).
  // Send Nixify-Delivery-Id (public UUID, stable across retries).
  const fetchResult = await singleAttempt(
    endpoint.url, job.payload, freshSignature, job.eventType, delivery.deliveryId,
  );

  if (fetchResult.ok) {
    // Success — atomically transition queue → done + delivery → delivered.
    // CAS: only update if lockedBy still matches this worker.
    try {
      const updated = await db.$transaction(async (tx) => {
        const queueResult = await tx.webhookQueue.updateMany({
          where: { id: job.id, status: "processing", lockedBy: workerId },
          data: {
            status: "done",
            completedAt: new Date(),
            lastError: null,
            updatedAt: new Date(),
          },
        });
        if (queueResult.count === 0) return false; // superseded
        await tx.webhookDelivery.update({
          where: { id: job.deliveryId },
          data: {
            status: "delivered",
            responseCode: fetchResult.status,
            attempts: job.attempts,
            deliveredAt: new Date(),
            lastError: null,
          },
        });
        return true;
      });
      return updated ? "delivered" : "superseded";
    } catch (err) {
      // DB transaction failure — do NOT swallow. Log bounded diagnostics.
      logger.error("webhook_delivery_persist_failed", {
        component: "webhook-queue",
        operation: "delivered",
        jobId: job.id,
        error: safeErrorRep(err, "database_error"),
      });
      throw err; // let the worker invocation fail safely
    }
  } else {
    // Failure — classify the error safely.
    const errorClass = classifyFetchError(fetchResult.error, fetchResult.status);
    const isLast = job.attempts >= job.maxRetries;

    if (isLast) {
      // Terminal failure following an HTTP attempt — persist truthful attempts
      // and the final HTTP response code.
      return await markJobFailedCAS(job, workerId, "max_attempts_exceeded", job.attempts, fetchResult.status);
    } else {
      // Schedule next retry with backoff — atomically transition queue + delivery.
      const backoff = Math.min(BACKOFF_BASE_MS * Math.pow(3, job.attempts - 1), 90_000);
      try {
        const updated = await db.$transaction(async (tx) => {
          const queueResult = await tx.webhookQueue.updateMany({
            where: { id: job.id, status: "processing", lockedBy: workerId },
            data: {
              status: "pending",
              nextRetryAt: new Date(Date.now() + backoff),
              lastError: errorClass,
              lockedAt: null,
              lockedBy: null,
              updatedAt: new Date(),
            },
          });
          if (queueResult.count === 0) return false; // superseded
          await tx.webhookDelivery.update({
            where: { id: job.deliveryId },
            data: {
              status: "pending",
              responseCode: fetchResult.status || null,
              attempts: job.attempts,
              lastError: errorClass,
            },
          });
          return true;
        });
        return updated ? "retried" : "superseded";
      } catch (err) {
        logger.error("webhook_delivery_persist_failed", {
          component: "webhook-queue",
          operation: "retried",
          jobId: job.id,
          error: safeErrorRep(err, "database_error"),
        });
        throw err;
      }
    }
  }
}

/** Mark a job + delivery as failed atomically with stale-worker CAS.
 *  Persists truthful final-attempt metadata (attempts count, responseCode). */
async function markJobFailedCAS(
  job: { id: number; deliveryId: number; attempts?: number },
  workerId: string,
  error: WebhookError,
  attempts: number,
  responseCode: number | null,
): Promise<JobOutcome> {
  try {
    const updated = await db.$transaction(async (tx) => {
      const queueResult = await tx.webhookQueue.updateMany({
        where: { id: job.id, status: "processing", lockedBy: workerId },
        data: {
          status: "failed",
          failedAt: new Date(),
          lastError: error,
          lockedAt: null,
          lockedBy: null,
        },
      });
      if (queueResult.count === 0) return false; // superseded
      await tx.webhookDelivery.updateMany({
        where: { id: job.deliveryId },
        data: {
          status: "failed",
          lastError: error,
          attempts: attempts, // truthful final attempt count
          responseCode: responseCode, // final HTTP status (null for pre-network failures)
        },
      });
      return true;
    });
    return updated ? "failed" : "superseded";
  } catch (err) {
    logger.error("webhook_delivery_persist_failed", {
      component: "webhook-queue",
      operation: "failed",
      jobId: job.id,
      error: safeErrorRep(err, "database_error"),
    });
    throw err;
  }
}

/**
 * Re-audit WH-A2 — TRANSIENT DB ERROR DETECTION (bounded, no raw-text leak).
 *
 * Recognizes the Prisma connection-class failures that make a job's persist
 * step fail without ANY information loss (the job can simply be retried):
 * known request-error codes P1001 (can't reach DB), P1002 (timed out
 * fetching), P1008 (operation timeout), P1009 (db does not exist is NOT here
 * — that is config), P1017 (server closed the connection), P2024 (pool
 * timeout), plus the initialization error class and a narrow set of
 * connection-refused/reset messages surfaced by the driver. A decrypt
 * failure of a tampered secret envelope NEVER matches (it throws a plain
 * Error with an auth-tag message) — poison stays terminal.
 */
const TRANSIENT_PRISMA_ERROR_CODES = new Set([
  "P1001", // can't reach the database server
  "P1002", // timed out fetching a new connection / db connection
  "P1008", // operation timed out
  "P1017", // server closed the connection unexpectedly
  "P2024", // timed out fetching a new connection from the pool
]);

function isTransientDbError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === "string" && TRANSIENT_PRISMA_ERROR_CODES.has(code)) return true;
  const name = (err as { name?: unknown }).name;
  if (name === "PrismaClientInitializationError") return true;
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return (
      msg.includes("can't reach database server") ||
      msg.includes("timed out fetching a new connection") ||
      msg.includes("too many database connections") ||
      msg.includes("connection terminated unexpectedly") ||
      msg.includes("server closed the connection")
    );
  }
  return false;
}

/**
 * Re-audit WH-A2 — put a batch-escaped TRANSIENT failure back on the retry
 * schedule instead of terminal-failing it. Same stale-worker CAS discipline
 * as markJobFailedCAS: the queue row is reset to pending with exponential
 * backoff and the delivery row stays pending/claimable (never `failed`).
 */
async function markJobRetryableCAS(
  job: { id: number; deliveryId: number; attempts?: number },
  workerId: string,
  attempts: number,
): Promise<JobOutcome> {
  const backoff = Math.min(BACKOFF_BASE_MS * Math.pow(3, Math.max(attempts, 1) - 1), 90_000);
  try {
    const updated = await db.$transaction(async (tx) => {
      const queueResult = await tx.webhookQueue.updateMany({
        where: { id: job.id, status: "processing", lockedBy: workerId },
        data: {
          status: "pending",
          nextRetryAt: new Date(Date.now() + backoff),
          lastError: "database_error",
          lockedAt: null,
          lockedBy: null,
        },
      });
      if (queueResult.count === 0) return false; // superseded
      await tx.webhookDelivery.updateMany({
        where: { id: job.deliveryId },
        data: {
          status: "pending",
          attempts: attempts, // truthful attempt count for this attempt
          lastError: "database_error",
        },
      });
      return true;
    });
    return updated ? "retried" : "superseded";
  } catch (err) {
    // The rollback itself failed (DB likely still degraded) — rethrow so the
    // 5-minute stale-lock recovery remains the bounded safety net.
    logger.error("webhook_delivery_persist_failed", {
      component: "webhook-queue",
      operation: "retryable",
      jobId: job.id,
      error: safeErrorRep(err, "database_error"),
    });
    throw err;
  }
}

/** Make a single HTTP delivery attempt. Does NOT touch the DB.
 *  Sends Nixify-Delivery-Id (public UUID, stable across retries).
 *
 *  STRICT-RECHECK ITEM 4: delivery goes through pinnedWebhookFetch — the URL
 *  is validated (structure + port allowlist), the hostname is resolved and
 *  EVERY address validated, and the connection is made with a custom lookup
 *  PINNED to the validated address (DNS rebinding between validation and
 *  connection cannot move the target). TLS SNI + certificate hostname
 *  verification keep the original hostname. Each attempt re-validates. */
async function singleAttempt(
  url: string,
  payload: string,
  signature: string,
  eventType: string,
  deliveryUuid: string,
): Promise<{ ok: boolean; status: number | null; error: unknown | null }> {
  try {
    return await pinnedWebhookFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Nixify-Signature": signature,
        "Nixify-Event": eventType,
        "Nixify-Delivery-Id": deliveryUuid,
      },
      body: payload,
      timeoutMs: 10_000, // 10s max, fresh per attempt
    });
  } catch (err) {
    return { ok: false, status: null, error: err };
  }
}



// ---- Backward-compatible wrapper (section 3 fix) ---------------------------
// OLD callers used deliverWebhook(event, userId?) where undefined meant
// "all endpoints". The NEW behavior:
//   - userId provided → scheduleUserWebhookDeliveries (only that user's endpoints)
//   - userId undefined/null → scheduleSystemWebhookDeliveries (only system endpoints)
// NEVER fan out to all endpoints.
//
// This is fire-and-forget (returns void, catches internally) to preserve
// the existing OTP call pattern of deliverWebhook(...).catch(() => {}).

export async function deliverWebhook(event: WebhookEvent, userId?: number | null): Promise<void> {
  try {
    if (userId != null) {
      await scheduleUserWebhookDeliveries(userId, event);
    } else {
      await scheduleSystemWebhookDeliveries(event);
    }
  } catch (err) {
    // Fire-and-forget — OTP/webhook callers must not fail if scheduling errors.
    // But do NOT silently swallow with zero observability — log a bounded
    // safe diagnostic. Never log the event email, data payload, endpoint
    // secret, or raw exception.
    logger.warn("webhook_scheduling_failed", {
      component: "webhook-queue",
      operation: "schedule",
      eventType: event.type,
      error: safeErrorRep(err),
    });
  }
}

// ---- Helpers ---------------------------------------------------------------

/**
 * STRICT-RECHECK ITEM 24a — resolve the per-plan WEBHOOK_RETRIES ceiling for an
 * endpoint's owner.
 *
 *   - FREE has quota 0 = ZERO retries: a failed delivery is terminal, never
 *     re-attempted. (The old `limits.quota || 3` coerced FREE's 0 to 3 —
 *     free-tier endpoints silently burned 3 retry HTTP calls each.)
 *   - Plan/DB resolution failure fails CLOSED (0 retries) and logs a safe
 *     code — a capacity boundary must never fail open to retries.
 *   - System endpoints (userId null) keep the platform default of 3.
 */
export const WEBHOOK_RETRY_DEFAULT_SYSTEM = 3;

async function getMaxRetriesForEndpoint(endpointId: number): Promise<number> {
  try {
    const { FEATURE_LIMITS, FEATURE_KEYS } = await import("@/lib/entitlements/config");
    const { getUserPlan } = await import("@/lib/entitlements/engine");
    const endpoint = await db.webhookEndpoint.findUnique({
      where: { id: endpointId },
      select: { userId: true },
    });
    if (!endpoint || !endpoint.userId) return WEBHOOK_RETRY_DEFAULT_SYSTEM; // system endpoint default
    const plan = await getUserPlan(endpoint.userId);
    const limits = FEATURE_LIMITS[FEATURE_KEYS.WEBHOOK_RETRIES][plan];
    if (!limits || !limits.access) return 0; // plan without access (FREE/downgraded) — zero retries
    return limits.quota; // quota respected AS-IS — including 0
  } catch (err) {
    logger.error("webhook_retry_resolution_failed", {
      component: "webhook-queue",
      operation: "retry-resolution",
      error: safeErrorRep(err),
    });
    return 0; // FAIL CLOSED — never default to retries on resolution failure
  }
}

/**
 * STRICT-RECHECK ITEM 24c — rotation grace window. Queue jobs scheduled BEFORE
 * a secret rotation keep being signed with the OLD secret for this long, so
 * receivers can verify in-flight deliveries while they rotate their side.
 */
export const WEBHOOK_SECRET_ROTATION_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * STRICT-RECHECK ITEM 24c — rotate an endpoint's signing secret, KEEPING the
 * previous secret (encrypted at rest) + the rotation timestamp for the grace
 * window. Tenant-scoped by the caller. Returns the plaintext secret exactly
 * once (the caller returns it to the user a single time).
 */
export async function rotateWebhookEndpointSecret(
  endpointId: number,
): Promise<{ newSecret: string }> {
  const existing = await db.webhookEndpoint.findUnique({
    where: { id: endpointId },
    select: { id: true, secret: true },
  });
  if (!existing) throw new Error("endpoint_missing");
  const newSecret = generateWebhookSecret();
  const { encryptWebhookSecret } = await import("@/lib/dx/webhook-secret-crypto");
  await db.webhookEndpoint.update({
    where: { id: endpointId },
    data: {
      // Keep the OLD secret (encrypted at rest like the new one) so in-flight
      // queue jobs scheduled before the rotation stay verifiable for the
      // grace window — exactly what the rotate route has always documented.
      previousSecret: encryptWebhookSecret(existing.secret),
      secret: encryptWebhookSecret(newSecret),
      secretRotatedAt: new Date(),
    },
  });
  return { newSecret };
}
