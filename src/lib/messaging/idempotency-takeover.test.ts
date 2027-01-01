import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { db } from "@/lib/db";
import { hashPassword } from "@/lib/auth/password";
import { createTemplate } from "@/lib/transactional-templates";
import {
  sendTransactionalEmail,
  IdempotencyConflictError,
  PENDING_TAKEOVER_MS,
  type SendRequest,
} from "@/lib/messaging/service";
import type { EmailProvider, ProviderSendInput, ProviderSendResult } from "@/lib/messaging/providers/provider";
import { ProviderError } from "@/lib/messaging/providers/provider";

/**
 * Messaging idempotency — environment scoping + pending-takeover (audited fixes).
 *
 * GATED — runs when RUN_MESSAGING_INTEGRATION=1 AND TEST_DATABASE_URL is set
 * (the CI "Messaging Integration Tests" job).
 *
 * Coverage:
 * - Same Idempotency-Key + same body + DIFFERENT environment → 409 CONFLICT
 *   (never a silent cross-environment replay of a dev message).
 * - A pending claim row older than PENDING_TAKEOVER_MS is ADOPTED by the next
 *   replay: the send resumes on the SAME row (same message_id), the provider
 *   is called, and the row completes — no eternal 202-pending.
 * - A FRESH pending row (in-flight request) is still a replay (no takeover).
 * - Two concurrent replays of a stale pending row → exactly ONE provider call
 *   (the adoption heartbeat makes takeover single-flight).
 */

const RUN = process.env.RUN_MESSAGING_INTEGRATION === "1";

class FakeProvider implements EmailProvider {
  readonly calls: ProviderSendInput[] = [];
  readonly name = "smtp";
  readonly capabilities = {
    providerMessageId: true,
    customHeaders: true,
    deliveryWebhooks: false,
    bounceEvents: false,
    complaintEvents: false,
  } as const;
  async send(input: ProviderSendInput): Promise<ProviderSendResult> {
    this.calls.push(input);
    return {
      provider: "smtp",
      messageId: `fake-msg-${this.calls.length}`,
      accepted: true,
      responseClassification: "accepted",
    };
  }
}

describe.skipIf(!RUN)("Messaging idempotency — env scoping + pending takeover (DB)", () => {
  let userId: number;
  let setupComplete = false;
  const provider = new FakeProvider();
  const RECIPIENT = "takeover-recipient@example.com";
  let keyCounter = 0;

  function buildSend(opts: Partial<SendRequest> = {}): SendRequest {
    keyCounter += 1;
    return {
      userId,
      to: opts.to ?? RECIPIENT,
      templateSlug: opts.templateSlug ?? "takeover-welcome",
      templateVersion: opts.templateVersion,
      variables: opts.variables ?? { name: "Alice" },
      idempotencyKey: opts.idempotencyKey ?? `takeover-key-${keyCounter}-${Date.now()}`,
      requestId: opts.requestId ?? "req-takeover",
      source: opts.source ?? "api_v1",
      environment: opts.environment ?? "production",
      mailClass: opts.mailClass,
    };
  }

  beforeAll(async () => {
    await db.$queryRaw`SELECT 1`;
    await db.emailDeliveryEvent.deleteMany({
      where: { userId: { in: (await db.user.findMany({ where: { email: { contains: "messaging-takeover-" } }, select: { id: true } })).map((u) => u.id) } },
    });
    await db.emailDelivery.deleteMany({
      where: { userId: { in: (await db.user.findMany({ where: { email: { contains: "messaging-takeover-" } }, select: { id: true } })).map((u) => u.id) } },
    });
    await db.emailMessage.deleteMany({
      where: { user: { email: { contains: "messaging-takeover-" } } },
    });
    await db.contactEvent.deleteMany({
      where: { contact: { user: { email: { contains: "messaging-takeover-" } } } },
    });
    await db.contact.deleteMany({
      where: { user: { email: { contains: "messaging-takeover-" } } },
    });
    await db.transactionalTemplateVersion.deleteMany({
      where: { template: { user: { email: { contains: "messaging-takeover-" } } } },
    });
    await db.transactionalTemplate.deleteMany({
      where: { user: { email: { contains: "messaging-takeover-" } } },
    });
    await db.user.deleteMany({ where: { email: { contains: "messaging-takeover-" } } });

    const user = await db.user.create({
      data: {
        email: "messaging-takeover-a@nixify-test.com",
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true,
        plan: "PRO",
      },
    });
    userId = user.id;

    await createTemplate(userId, {
      slug: "takeover-welcome",
      name: "Takeover Welcome",
      subject: "Hello {{name}}",
      html: "<p>Hi {{name}}</p>",
      text: "Hi {{name}}",
    });

    setupComplete = true;
  });

  beforeEach(async () => {
    if (!setupComplete) return;
    provider.calls.length = 0;
    await db.emailDeliveryEvent.deleteMany({ where: { userId } });
    await db.emailDelivery.deleteMany({ where: { userId } });
    await db.emailMessage.deleteMany({ where: { userId } });
  });

  afterAll(async () => {
    if (!setupComplete) {
      await db.$disconnect();
      return;
    }
    await db.emailDeliveryEvent.deleteMany({ where: { userId } });
    await db.emailDelivery.deleteMany({ where: { userId } });
    await db.emailMessage.deleteMany({ where: { userId } });
    await db.contactEvent.deleteMany({ where: { contact: { userId } } });
    await db.contact.deleteMany({ where: { userId } });
    await db.transactionalTemplateVersion.deleteMany({ where: { template: { userId } } });
    await db.transactionalTemplate.deleteMany({ where: { userId } });
    await db.user.deleteMany({ where: { id: userId } });
    await db.$disconnect();
  });

  it("same key + same body + different environment → 409 conflict, never cross-env replay", async () => {
    const key = `env-key-${Date.now()}`;
    // Dev send succeeds first.
    const dev = await sendTransactionalEmail(
      buildSend({ idempotencyKey: key, environment: "development" }),
      provider,
    );
    expect(dev.status).toBe("sent");

    // The SAME key with a LIVE key and identical body must NOT replay the dev
    // message — it is a conflict.
    const err = await sendTransactionalEmail(
      buildSend({ idempotencyKey: key, environment: "production" }),
      provider,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(IdempotencyConflictError);
    expect(provider.calls.length).toBe(1); // only the dev send
  });

  it("same key + same body but DIFFERENT mailClass → 409 conflict, never a cross-class replay (M-Messaging-5)", async () => {
    const key = `mailclass-key-${Date.now()}`;
    // Service-class send succeeds first.
    const first = await sendTransactionalEmail(
      buildSend({ idempotencyKey: key }),
      provider,
    );
    expect(first.status).toBe("sent");

    // The SAME key with the identical body but MARKETING class must NOT
    // silently replay the service send — marketing mail has materially
    // different suppression/footer/RFC 8058 semantics. It is a conflict.
    const err = await sendTransactionalEmail(
      buildSend({ idempotencyKey: key, mailClass: "marketing" }),
      provider,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(IdempotencyConflictError);
    expect(provider.calls.length).toBe(1); // only the first (service) send
  });

  it("same key + same body + same mailClass → still a replay (no regression)", async () => {
    const key = `same-mailclass-key-${Date.now()}`;
    const first = await sendTransactionalEmail(
      buildSend({ idempotencyKey: key, mailClass: "service" }),
      provider,
    );
    expect(first.status).toBe("sent");
    const replay = await sendTransactionalEmail(
      buildSend({ idempotencyKey: key, mailClass: "service" }),
      provider,
    );
    expect(replay.replay).toBe(true);
    expect(replay.status).toBe("sent");
    expect(provider.calls.length).toBe(1);
  });

  it("same key + same body + same environment → still a replay (no regression)", async () => {
    const key = `same-env-key-${Date.now()}`;
    const first = await sendTransactionalEmail(buildSend({ idempotencyKey: key }), provider);
    expect(first.status).toBe("sent");
    const replay = await sendTransactionalEmail(buildSend({ idempotencyKey: key }), provider);
    expect(replay.replay).toBe(true);
    expect(replay.status).toBe("sent");
    expect(replay.messageId).toBe(first.messageId);
    expect(provider.calls.length).toBe(1);
  });

  it("a STALE pending row is adopted: replay resumes the send on the same row", async () => {
    const key = `stale-key-${Date.now()}`;
    // Simulate a request that crashed after creating the pending claim:
    // insert the row directly with a stale updatedAt.
    const template = await db.transactionalTemplate.findFirstOrThrow({
      where: { userId, slug: "takeover-welcome" },
      select: { id: true, currentVersion: true },
    });
    const staleRow = await db.emailMessage.create({
      data: {
        userId,
        templateId: template.id,
        templateVersion: 1,
        toEmail: RECIPIENT,
        subject: "Hello Alice",
        status: "pending",
        source: "api_v1",
        environment: "production",
        requestId: "req-original-crashed",
        idempotencyKeyHash: (
          await import("@/lib/messaging/idempotency")
        ).hashIdempotencyKey(key),
        requestFingerprint: (
          await import("@/lib/messaging/idempotency")
        ).computeRequestFingerprint({
          to: RECIPIENT,
          templateSlug: "takeover-welcome",
          variables: { name: "Alice" },
          environment: "production",
          // deep-audit M-Messaging-5 — corrected contract: the fingerprint is
          // now scoped by mailClass + source (buildSend defaults: mailClass
          // undefined → null, source "api_v1").
          mailClass: null,
          source: "api_v1",
        }),
        updatedAt: new Date(Date.now() - PENDING_TAKEOVER_MS - 60 * 1000),
      },
    });

    // The replay ADOPTS the stale row and completes the send.
    const result = await sendTransactionalEmail(buildSend({ idempotencyKey: key }), provider);
    expect(result.status).toBe("sent");
    expect(result.messageId).toBe(staleRow.messageId); // SAME message identity
    expect(result.created).toBe(true);
    expect(provider.calls.length).toBe(1);

    // Exactly one row — no second claim row created.
    const rows = await db.emailMessage.count({
      where: { userId, idempotencyKeyHash: staleRow.idempotencyKeyHash },
    });
    expect(rows).toBe(1);
    const final = await db.emailMessage.findUniqueOrThrow({ where: { id: staleRow.id } });
    expect(final.status).toBe("sent");
  });

  it("a FRESH pending row is still a replay (in-flight request, no takeover)", async () => {
    const key = `fresh-key-${Date.now()}`;
    const template = await db.transactionalTemplate.findFirstOrThrow({
      where: { userId, slug: "takeover-welcome" },
      select: { id: true },
    });
    await db.emailMessage.create({
      data: {
        userId,
        templateId: template.id,
        toEmail: RECIPIENT,
        subject: "s",
        status: "pending",
        source: "api_v1",
        environment: "production",
        idempotencyKeyHash: (
          await import("@/lib/messaging/idempotency")
        ).hashIdempotencyKey(key),
        requestFingerprint: (
          await import("@/lib/messaging/idempotency")
        ).computeRequestFingerprint({
          to: RECIPIENT,
          templateSlug: "takeover-welcome",
          variables: { name: "Alice" },
          environment: "production",
          // deep-audit M-Messaging-5 — corrected contract: the fingerprint is
          // now scoped by mailClass + source (buildSend defaults: mailClass
          // undefined → null, source "api_v1").
          mailClass: null,
          source: "api_v1",
        }),
      },
    });

    const result = await sendTransactionalEmail(buildSend({ idempotencyKey: key }), provider);
    expect(result.status).toBe("pending");
    expect(result.replay).toBe(true);
    expect(provider.calls.length).toBe(0); // in-flight — no takeover, no send
  });

  it("concurrent replays of a stale pending row → exactly ONE provider call (single-flight)", async () => {
    const key = `concurrent-key-${Date.now()}`;
    const template = await db.transactionalTemplate.findFirstOrThrow({
      where: { userId, slug: "takeover-welcome" },
      select: { id: true },
    });
    await db.emailMessage.create({
      data: {
        userId,
        templateId: template.id,
        toEmail: RECIPIENT,
        subject: "s",
        status: "pending",
        source: "api_v1",
        environment: "production",
        idempotencyKeyHash: (
          await import("@/lib/messaging/idempotency")
        ).hashIdempotencyKey(key),
        requestFingerprint: (
          await import("@/lib/messaging/idempotency")
        ).computeRequestFingerprint({
          to: RECIPIENT,
          templateSlug: "takeover-welcome",
          variables: { name: "Alice" },
          environment: "production",
          // deep-audit M-Messaging-5 — corrected contract: the fingerprint is
          // now scoped by mailClass + source (buildSend defaults: mailClass
          // undefined → null, source "api_v1").
          mailClass: null,
          source: "api_v1",
        }),
        updatedAt: new Date(Date.now() - PENDING_TAKEOVER_MS - 60 * 1000),
      },
    });

    const [a, b] = await Promise.all([
      sendTransactionalEmail(buildSend({ idempotencyKey: key }), provider),
      sendTransactionalEmail(buildSend({ idempotencyKey: key }), provider),
    ]);
    // ONE adopted and sent; the other lost the single-flight adoption race and
    // replayed the canonical state (202 pending while the adopter is in
    // flight, or sent if the adopter already finished — either is correct).
    const adopted = [a, b].filter((r) => r.created);
    const loser = [a, b].filter((r) => !r.created);
    expect(adopted).toHaveLength(1);
    expect(adopted[0].status).toBe("sent");
    expect(loser).toHaveLength(1);
    expect(loser[0].replay).toBe(true);
    expect(["pending", "sent"]).toContain(loser[0].status);
    expect(provider.calls.length).toBe(1); // single-flight — exactly ONE send
    expect(await db.emailMessage.count({ where: { userId, status: "sent" } })).toBe(1);
  });

  // ─── STRICT-RECHECK ITEMS 21 + 22 — bounded re-attempt of failed rows ────

  it("a provably-not-sent FAILED row is re-claimed on retry: the send GENUINELY re-runs on the same row", async () => {
    const key = `reclaim-key-${Date.now()}`;
    // Fail once with a retryable (provably-not-sent) provider error, then succeed.
    const flaky = new FlakyProvider([
      () => Promise.reject(new ProviderError("provider_error", "SMTP delivery failed", undefined, true)),
    ]);
    const first = await sendTransactionalEmail(buildSend({ idempotencyKey: key }), flaky);
    expect(first.status).toBe("failed");
    expect(first.errorCode).toBe("provider_retryable");
    expect(flaky.calls.length).toBe(1);
    const rowAfterFailure = await db.emailMessage.findFirstOrThrow({
      where: { userId, idempotencyKeyHash: (await import("@/lib/messaging/idempotency")).hashIdempotencyKey(key) },
    });
    expect(rowAfterFailure.status).toBe("failed");
    expect(rowAfterFailure.attempts).toBe(1);
    expect(rowAfterFailure.errorCode).toBe("provider_retryable");

    // The retry — same key, same body — RE-CLAIMS the failed row and genuinely
    // re-sends (the old behavior replayed the failure and the welcome email
    // was silently lost).
    const second = await sendTransactionalEmail(buildSend({ idempotencyKey: key }), flaky);
    expect(second.status).toBe("sent");
    expect(second.messageId).toBe(rowAfterFailure.messageId); // SAME row identity
    expect(flaky.calls.length).toBe(2); // the provider REALLY ran again
    const rowAfterRetry = await db.emailMessage.findFirstOrThrow({
      where: { id: rowAfterFailure.id },
    });
    expect(rowAfterRetry.status).toBe("sent");
    expect(rowAfterRetry.attempts).toBe(2); // re-claim consumed attempt #2
    expect(await db.emailMessage.count({ where: { userId, idempotencyKeyHash: rowAfterFailure.idempotencyKeyHash } })).toBe(1);
  });

  it("an AMBIGUOUS failure (provider_error, not retryable) is NEVER re-sent — retry replays the failure", async () => {
    const key = `ambiguous-key-${Date.now()}`;
    const flaky = new FlakyProvider([
      // retryable=false → mid-session ambiguity → persisted as provider_error
      () => Promise.reject(new ProviderError("provider_error", "SMTP delivery failed", undefined, false)),
    ]);
    const first = await sendTransactionalEmail(buildSend({ idempotencyKey: key }), flaky);
    expect(first.status).toBe("failed");
    expect(first.errorCode).toBe("provider_error"); // ambiguous, NOT provider_retryable

    const second = await sendTransactionalEmail(buildSend({ idempotencyKey: key }), flaky);
    expect(second.replay).toBe(true);
    expect(second.status).toBe("failed"); // replayed failure
    expect(flaky.calls.length).toBe(1); // NO second provider call — never re-sent
  });

  it("the attempts cap (MAX_SEND_ATTEMPTS=5) is terminal: a capped row is never re-sent", async () => {
    const key = `capped-key-${Date.now()}`;
    const idem = await import("@/lib/messaging/idempotency");
    const template = await db.transactionalTemplate.findFirstOrThrow({
      where: { userId, slug: "takeover-welcome" },
      select: { id: true },
    });
    // A row that already exhausted its attempts on retryable failures.
    await db.emailMessage.create({
      data: {
        userId,
        templateId: template.id,
        toEmail: RECIPIENT,
        subject: "s",
        status: "failed",
        errorCode: "provider_retryable",
        attempts: 5,
        source: "api_v1",
        environment: "production",
        idempotencyKeyHash: idem.hashIdempotencyKey(key),
        requestFingerprint: idem.computeRequestFingerprint({
          to: RECIPIENT,
          templateSlug: "takeover-welcome",
          variables: { name: "Alice" },
          environment: "production",
          // deep-audit M-Messaging-5 — corrected contract (see above).
          mailClass: null,
          source: "api_v1",
        }),
      },
    });

    const result = await sendTransactionalEmail(buildSend({ idempotencyKey: key }), provider);
    expect(result.replay).toBe(true);
    expect(result.status).toBe("failed"); // capped — replays the terminal failure
    expect(provider.calls.length).toBe(0); // NO provider call at the cap
  });

  it("TRUE-PARALLEL retries of a failed-transient row → exactly ONE re-send wins the CAS (maxAttempts=5 bound)", async () => {
    const key = `parallel-reclaim-key-${Date.now()}`;
    // First attempt fails transiently (provably not sent).
    const flaky1 = new FlakyProvider([
      () => Promise.reject(new ProviderError("provider_error", "SMTP delivery failed", undefined, true)),
    ]);
    const first = await sendTransactionalEmail(buildSend({ idempotencyKey: key }), flaky1);
    expect(first.status).toBe("failed");
    expect(first.errorCode).toBe("provider_retryable");

    // 8 TRULY-concurrent retries with the same key: the failed→pending
    // re-claim CAS must admit exactly ONE winner (which genuinely re-sends);
    // the other 7 lose the CAS and replay the canonical state. No second
    // provider call, no duplicate row, no lost update.
    const okProvider = new FlakyProvider([]); // succeeds immediately
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        sendTransactionalEmail(buildSend({ idempotencyKey: key }), okProvider),
      ),
    );
    const winners = results.filter((r) => r.created);
    const losers = results.filter((r) => !r.created);
    expect(winners).toHaveLength(1);
    expect(winners[0].status).toBe("sent");
    expect(losers).toHaveLength(7);
    for (const l of losers) expect(l.replay).toBe(true);
    expect(okProvider.calls.length).toBe(1); // exactly ONE re-send
    const row = await db.emailMessage.findFirstOrThrow({
      where: { userId, idempotencyKeyHash: (await import("@/lib/messaging/idempotency")).hashIdempotencyKey(key) },
    });
    expect(row.status).toBe("sent");
    expect(row.attempts).toBe(2); // first failed attempt + the single re-claim
    expect(await db.emailMessage.count({ where: { userId, idempotencyKeyHash: row.idempotencyKeyHash } })).toBe(1);
  });

  it("environment stays in scope for re-attempts: failed row + same key + DIFFERENT env → 409 (never cross-env re-send)", async () => {
    const key = `reclaim-env-key-${Date.now()}`;
    const flaky = new FlakyProvider([
      () => Promise.reject(new ProviderError("provider_error", "SMTP delivery failed", undefined, true)),
    ]);
    const first = await sendTransactionalEmail(buildSend({ idempotencyKey: key, environment: "production" }), flaky);
    expect(first.status).toBe("failed");
    expect(first.errorCode).toBe("provider_retryable");

    // A dev-key retry with the same body is a CONFLICT — the re-attempt can
    // never re-send the production message under a dev key.
    const err = await sendTransactionalEmail(
      buildSend({ idempotencyKey: key, environment: "development" }),
      provider,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(IdempotencyConflictError);
    expect(provider.calls.length).toBe(0);
  });

  it("STRICT-RECHECK ITEM 22 — quota refund: a provably-not-sent failure returns the consumed MESSAGING_EMAILS unit", async () => {
    const key = `refund-key-${Date.now()}`;
    const { FEATURE_KEYS } = await import("@/lib/entitlements/config");
    const usageBefore = await db.usageTracking.findFirst({
      where: { userId, featureKey: FEATURE_KEYS.MESSAGING_EMAILS },
      select: { count: true },
    });
    const baseline = usageBefore?.count ?? 0;

    // A retryable (provably-not-sent) failure consumes one unit at step 9
    // and refunds it in the failure path.
    const flaky = new FlakyProvider([
      () => Promise.reject(new ProviderError("provider_error", "SMTP delivery failed", undefined, true)),
    ]);
    const first = await sendTransactionalEmail(buildSend({ idempotencyKey: key }), flaky);
    expect(first.status).toBe("failed");

    const usageAfterFailure = await db.usageTracking.findFirst({
      where: { userId, featureKey: FEATURE_KEYS.MESSAGING_EMAILS },
      select: { count: true },
    });
    expect(usageAfterFailure?.count ?? 0).toBe(baseline); // REFUNDED — net zero

    // The successful re-attempt consumes (and keeps) exactly one unit.
    const second = await sendTransactionalEmail(buildSend({ idempotencyKey: key }), flaky);
    expect(second.status).toBe("sent");
    const usageAfterSuccess = await db.usageTracking.findFirst({
      where: { userId, featureKey: FEATURE_KEYS.MESSAGING_EMAILS },
      select: { count: true },
    });
    expect(usageAfterSuccess?.count ?? 0).toBe(baseline + 1); // one delivered email
  });

  it("an ambiguous failure (provider_error, not retryable) is NOT refunded (mail may have been sent)", async () => {
    const key = `no-refund-key-${Date.now()}`;
    const { FEATURE_KEYS } = await import("@/lib/entitlements/config");
    const usageBefore = await db.usageTracking.findFirst({
      where: { userId, featureKey: FEATURE_KEYS.MESSAGING_EMAILS },
      select: { count: true },
    });
    const baseline = usageBefore?.count ?? 0;

    const flaky = new FlakyProvider([
      () => Promise.reject(new ProviderError("provider_error", "SMTP delivery failed", undefined, false)),
    ]);
    const first = await sendTransactionalEmail(buildSend({ idempotencyKey: key }), flaky);
    expect(first.status).toBe("failed");
    expect(first.errorCode).toBe("provider_error");

    const usageAfter = await db.usageTracking.findFirst({
      where: { userId, featureKey: FEATURE_KEYS.MESSAGING_EMAILS },
      select: { count: true },
    });
    expect(usageAfter?.count ?? 0).toBe(baseline + 1); // NOT refunded
  });
});

/** Test provider whose first N calls throw the supplied factories' errors, then succeeds. */
class FlakyProvider implements EmailProvider {
  readonly calls: ProviderSendInput[] = [];
  readonly name = "smtp";
  readonly capabilities = {
    providerMessageId: true,
    customHeaders: true,
    deliveryWebhooks: false,
    bounceEvents: false,
    complaintEvents: false,
  } as const;
  private failures: Array<() => Promise<never>>;
  constructor(failures: Array<() => Promise<never>>) {
    this.failures = [...failures];
  }
  async send(input: ProviderSendInput): Promise<ProviderSendResult> {
    this.calls.push(input);
    const fail = this.failures.shift();
    if (fail) return fail();
    return {
      provider: "smtp",
      messageId: `flaky-msg-${this.calls.length}`,
      accepted: true,
      responseClassification: "accepted",
    };
  }
}
