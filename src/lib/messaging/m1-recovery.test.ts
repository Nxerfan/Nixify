import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { db } from "@/lib/db";
import { hashPassword } from "@/lib/auth/password";
import { createTemplate } from "@/lib/transactional-templates";
import {
  sendTransactionalEmail,
  REATTEMPTABLE_ERROR_CODES,
  MAX_SEND_ATTEMPTS,
  type SendRequest,
} from "@/lib/messaging/service";
import { __setDeliverabilityTestFault, __clearDeliverabilityTestFault } from "@/lib/deliverability/test-fault";
// Re-audit M1 — the pre-send pipeline exception is injected at the REAL
// function boundary (acquireDelivery) via the per-file vitest mock below, so
// the regression runs against the unmodified production pipeline. The mock
// defaults to a passthrough of the real implementation (wired in beforeAll
// via vi.importActual); tests that exercise the pipeline exception inject a
// one-shot rejection on top of the passthrough.
let realAcquireDelivery: ((
  input: Parameters<typeof acquireDelivery>[0],
) => ReturnType<typeof acquireDelivery>) | null = null;
vi.mock("@/lib/deliverability/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/deliverability/service")>();
  return {
    ...actual,
    acquireDelivery: vi.fn((input: Parameters<typeof actual.acquireDelivery>[0]) => {
      if (!realAcquireDelivery) throw new Error("M1 mock passthrough not wired");
      return realAcquireDelivery(input);
    }),
  };
});
import { acquireDelivery } from "@/lib/deliverability/service";
import { FEATURE_KEYS } from "@/lib/entitlements/config";
import { checkUsage } from "@/lib/entitlements/engine";
import type { EmailProvider, ProviderSendInput, ProviderSendResult } from "@/lib/messaging/providers/provider";

/**
 * Re-audit M1 — TELEMETRY-TRACKED CLAIMED-SEND RECOVERY (DB integration).
 *
 * GATED — runs when RUN_MESSAGING_INTEGRATION=1 AND TEST_DATABASE_URL is set
 * (the CI "Messaging Integration Tests" job).
 *
 * The defect (fail-old by construction): an unexpected exception between the
 * idempotency claim (EmailMessage created pending, MESSAGING_EMAILS unit
 * consumed) and the provider call used to escape sendTransactionalEmail,
 * leaving the claimed row stuck `pending` forever (202-pending replays until
 * the 10-minute stale takeover) with the consumed quota unit leaked and NO
 * telemetry. The old behavior is directly reproducible on the pre-fix
 * pipeline by making acquireDelivery (a REAL function boundary) reject: the
 * send rejects, the row stays pending, the counter stays consumed.
 *
 * The fix: a last-resort recovery net finalizes the claimed row (CAS
 * pending→failed, stage-derived truthful errorCode), refunds the unit when
 * nothing was sent (guarded decrement), contains the acquired delivery row,
 * and emits one structured telemetry line. A pre-send pipeline exception
 * persists "pipeline_retryable" — the EXISTING bounded single-flight re-claim
 * machinery (STRICT-RECHECK ITEM 21/22) then genuinely re-sends on a retry,
 * capped by MAX_SEND_ATTEMPTS.
 *
 * Also proves the re-claim SQL contract stays in sync with
 * REATTEMPTABLE_ERROR_CODES (every listed code must actually re-claim).
 */

const RUN = process.env.RUN_MESSAGING_INTEGRATION === "1";

class FakeProvider implements EmailProvider {
  readonly calls: ProviderSendInput[] = [];
  readonly name = "fake-smtp";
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
      provider: "fake-smtp",
      messageId: `fake-msg-${this.calls.length}-${Date.now()}`,
      accepted: true,
      responseClassification: "accepted",
    };
  }
}

describe.skipIf(!RUN)("Messaging M1 — claimed-send recovery (DB)", () => {
  let userId: number;
  const provider = new FakeProvider();
  const RECIPIENT = "m1-recovery-recipient@example.com";
  const USER_EMAIL = "messaging-m1-recovery-a@nixify-test.com";
  let keyCounter = 0;

  function buildSend(opts: Partial<SendRequest> = {}): SendRequest {
    keyCounter += 1;
    return {
      userId,
      to: opts.to ?? RECIPIENT,
      templateSlug: opts.templateSlug ?? "m1-recovery-welcome",
      variables: opts.variables ?? { name: "Alice" },
      idempotencyKey: opts.idempotencyKey ?? `m1-key-${keyCounter}-${Date.now()}`,
      requestId: opts.requestId ?? "req-m1",
      source: opts.source ?? "api_v1",
      environment: opts.environment ?? "production",
    };
  }

  async function usageCount(): Promise<number> {
    // Mirrors the engine's private getBillingPeriod (1st of month, local time).
    const now = new Date();
    const periodStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const row = await db.usageTracking.findUnique({
      where: {
        userId_featureKey_periodStart: {
          userId,
          featureKey: FEATURE_KEYS.MESSAGING_EMAILS,
          periodStart,
        },
      },
    });
    return row?.count ?? 0;
  }

  beforeAll(async () => {
    // Wire the passthrough: the boundary mock delegates to the REAL
    // acquireDelivery unless a test injects a one-shot rejection.
    const actual = await vi.importActual<typeof import("@/lib/deliverability/service")>(
      "@/lib/deliverability/service",
    );
    realAcquireDelivery = actual.acquireDelivery;
    vi.mocked(acquireDelivery).mockImplementation(
      (input: Parameters<typeof actual.acquireDelivery>[0]) => {
        if (!realAcquireDelivery) throw new Error("M1 mock passthrough not wired");
        return realAcquireDelivery(input);
      },
    );

    await db.$queryRaw`SELECT 1`;
    const oldUserIds = (
      await db.user.findMany({ where: { email: { contains: "messaging-m1-recovery-" } }, select: { id: true } })
    ).map((u) => u.id);
    await db.emailDeliveryEvent.deleteMany({ where: { userId: { in: oldUserIds } } });
    await db.emailDelivery.deleteMany({ where: { userId: { in: oldUserIds } } });
    await db.emailMessage.deleteMany({ where: { userId: { in: oldUserIds } } });
    await db.usageTracking.deleteMany({ where: { userId: { in: oldUserIds } } });
    await db.transactionalTemplateVersion.deleteMany({
      where: { template: { user: { email: { contains: "messaging-m1-recovery-" } } } },
    });
    await db.transactionalTemplate.deleteMany({
      where: { user: { email: { contains: "messaging-m1-recovery-" } } },
    });
    await db.user.deleteMany({ where: { email: { contains: "messaging-m1-recovery-" } } });

    const user = await db.user.create({
      data: {
        email: USER_EMAIL,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true,
        plan: "PRO", // finite MESSAGING_EMAILS quota (10_000) — real counter assertions
      },
    });
    userId = user.id;

    await createTemplate(userId, {
      slug: "m1-recovery-welcome",
      name: "M1 Recovery Welcome",
      subject: "Hello {{name}}",
      html: "<p>Hi {{name}}</p>",
      text: "Hi {{name}}",
    });
  });

  beforeEach(() => {
    provider.calls.length = 0;
    // Restore the passthrough (mockRejectedValueOnce injections from the
    // previous test are consumed one-shot anyway, but keep this explicit).
    if (realAcquireDelivery) {
      const passthrough = realAcquireDelivery;
      vi.mocked(acquireDelivery).mockImplementation(
        (input: Parameters<typeof passthrough>[0]) => passthrough(input),
      );
    }
    __clearDeliverabilityTestFault();
  });

  afterAll(() => {
    __clearDeliverabilityTestFault();
    vi.restoreAllMocks();
  });

  it("pre-send pipeline exception: claimed row is finalized (pipeline_retryable), the unit is refunded, telemetry is emitted", async () => {
    const key = `m1-pipeline-${Date.now()}`;
    const telemetry = vi.spyOn(console, "error").mockImplementation(() => {});
    const usageBefore = await usageCount();

    // Inject the failure at the REAL boundary: the delivery-row acquire
    // rejects (e.g. a transient DB failure) AFTER the claim row exists and
    // the quota unit is consumed. The production pipeline must contain it.
    vi.mocked(acquireDelivery).mockRejectedValueOnce(new Error("transient acquire failure"));

    await expect(sendTransactionalEmail(buildSend({ idempotencyKey: key }), provider)).rejects.toThrow(
      "transient acquire failure",
    );

    // FAIL-OLD PROBE: the old pipeline left the row `pending` with the unit
    // consumed and no telemetry. The fix finalizes the claimed row with the
    // stage-derived provably-not-sent code.
    const row = await db.emailMessage.findFirstOrThrow({
      where: { userId, idempotencyKeyHash: (await import("@/lib/messaging/idempotency")).hashIdempotencyKey(key) },
    });
    expect(row.status).toBe("failed");
    expect(row.errorCode).toBe("pipeline_retryable");
    expect(row.attempts).toBe(1);

    // No quota leak: the consumed unit was refunded (guarded decrement).
    expect(await usageCount()).toBe(usageBefore);

    // Telemetry: the recovery emitted its structured line (safe fields only).
    const recoveryLines = telemetry.mock.calls.filter((c) =>
      String(c[0]).includes("claimed_send_recovered"),
    );
    expect(recoveryLines.length).toBe(1);
    const payload = recoveryLines[0][1] as Record<string, unknown>;
    expect(payload.stage).toBe("pre_send");
    expect(payload.finalizeCode).toBe("pipeline_retryable");
    expect(String(payload.messageId)).toBe(row.messageId);
    // No raw error text leaked into telemetry.
    expect(JSON.stringify(recoveryLines[0])).not.toContain("transient acquire failure");

    telemetry.mockRestore();
  });

  it("recovery on the SAME row: the retry re-claims the pipeline_retryable row and genuinely re-sends (no duplicate)", async () => {
    const key = `m1-retry-${Date.now()}`;
    const usageBefore = await usageCount();
    vi.mocked(acquireDelivery).mockRejectedValueOnce(new Error("transient acquire failure"));
    await expect(sendTransactionalEmail(buildSend({ idempotencyKey: key }), provider)).rejects.toThrow(
      "transient acquire failure",
    );
    const firstRow = await db.emailMessage.findFirstOrThrow({
      where: { userId, idempotencyKeyHash: (await import("@/lib/messaging/idempotency")).hashIdempotencyKey(key) },
    });

    // The retry (same key, same body) must re-claim the finalized row and
    // genuinely re-send it — one logical message, one row identity.
    const retry = await sendTransactionalEmail(buildSend({ idempotencyKey: key }), provider);
    // Diagnostics on mismatch: surfacing the persisted errorCode/errorMessage
    // makes a CI-only failure immediately attributable (rate limit, outage
    // finalize, re-claim CAS loser, ...).
    expect(retry.status, `retry errorCode=${retry.errorCode} msg=${retry.errorMessage}`).toBe("sent");
    expect(retry.messageId).toBe(firstRow.messageId);
    expect(provider.calls.length).toBe(1); // the provider REALLY ran again
    const after = await db.emailMessage.findFirstOrThrow({ where: { id: firstRow.id } });
    expect(after.status).toBe("sent");
    expect(after.attempts).toBe(2); // re-claim consumed attempt #2
    expect(
      await db.emailMessage.count({
        where: { userId, idempotencyKeyHash: firstRow.idempotencyKeyHash },
      }),
    ).toBe(1); // no duplicate row

    // Quota precision: refund on finalize, re-consumed on the genuine re-send
    // (net delta: exactly one unit for one logical message).
    expect(await usageCount()).toBe(usageBefore + 1);
  });

  it("post-provider persistence exception: finalized as persistence_error (never re-sent, NOT refunded)", async () => {
    const key = `m1-post-${Date.now()}`;
    const usageBefore = await usageCount();
    __setDeliverabilityTestFault("post-provider-emailmessage-persist-fail");

    await expect(sendTransactionalEmail(buildSend({ idempotencyKey: key }), provider)).rejects.toThrow(
      "post-provider-emailmessage-persist-fail",
    );

    __clearDeliverabilityTestFault();

    // The provider DID accept — the row must NOT be re-attemptable and the
    // consumed unit stays consumed (mail may have been delivered).
    const row = await db.emailMessage.findFirstOrThrow({
      where: { userId, idempotencyKeyHash: (await import("@/lib/messaging/idempotency")).hashIdempotencyKey(key) },
    });
    expect(row.status).toBe("failed");
    expect(row.errorCode).toBe("persistence_error");

    // The retry replays the terminal failure — no second provider call.
    const retry = await sendTransactionalEmail(buildSend({ idempotencyKey: key }), provider);
    expect(retry.replay).toBe(true);
    expect(retry.status).toBe("failed");
    expect(provider.calls.length).toBe(1);
    expect(await usageCount()).toBe(usageBefore + 1); // consumed, NOT refunded, never fabricated
  });

  it("REATTEMPTABLE_ERROR_CODES matches the re-claim SQL contract (every listed code genuinely re-claims)", async () => {
    const idem = await import("@/lib/messaging/idempotency");
    const template = await db.transactionalTemplate.findFirstOrThrow({
      where: { userId, slug: "m1-recovery-welcome" },
      select: { id: true },
    });

    for (const code of REATTEMPTABLE_ERROR_CODES) {
      const key = `m1-sync-${code}-${Date.now()}`;
      const fingerprint = idem.computeRequestFingerprint({
        to: RECIPIENT,
        templateSlug: "m1-recovery-welcome",
        variables: { name: "Alice" },
        environment: "production",
        mailClass: null,
        source: "api_v1",
      });
      await db.emailMessage.create({
        data: {
          userId,
          templateId: template.id,
          toEmail: RECIPIENT,
          subject: "s",
          status: "failed",
          errorCode: code,
          attempts: 1,
          source: "api_v1",
          environment: "production",
          idempotencyKeyHash: idem.hashIdempotencyKey(key),
          requestFingerprint: fingerprint,
        },
      });

      const result = await sendTransactionalEmail(buildSend({ idempotencyKey: key }), provider);
      expect(result.status, `code ${code} must re-claim and re-send`).toBe("sent");
      expect(result.messageId, `code ${code} keeps the SAME row identity`).toBe(
        (await db.emailMessage.findFirstOrThrow({
          where: { userId, idempotencyKeyHash: idem.hashIdempotencyKey(key) },
        })).messageId,
      );
      expect(
        await db.emailMessage.count({
          where: { userId, idempotencyKeyHash: idem.hashIdempotencyKey(key) },
        }),
        `code ${code} must not duplicate the row`,
      ).toBe(1);
    }
  });

  it("the attempts cap bounds pipeline recovery too: a capped pipeline_retryable row is terminal", async () => {
    const idem = await import("@/lib/messaging/idempotency");
    const key = `m1-capped-${Date.now()}`;
    const template = await db.transactionalTemplate.findFirstOrThrow({
      where: { userId, slug: "m1-recovery-welcome" },
      select: { id: true },
    });
    await db.emailMessage.create({
      data: {
        userId,
        templateId: template.id,
        toEmail: RECIPIENT,
        subject: "s",
        status: "failed",
        errorCode: "pipeline_retryable",
        attempts: MAX_SEND_ATTEMPTS,
        source: "api_v1",
        environment: "production",
        idempotencyKeyHash: idem.hashIdempotencyKey(key),
        requestFingerprint: idem.computeRequestFingerprint({
          to: RECIPIENT,
          templateSlug: "m1-recovery-welcome",
          variables: { name: "Alice" },
          environment: "production",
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

  // ---- Re-audit A8a — QUOTA/RATE-REJECTED ROWS ARE RE-CLAIMABLE -------------

  it("A8a sync — a quota-REJECTED row is re-claimed by the replay and genuinely re-sends; a provider-refused rejected row stays terminal", async () => {
    const idem = await import("@/lib/messaging/idempotency");
    const template = await db.transactionalTemplate.findFirstOrThrow({
      where: { userId, slug: "m1-recovery-welcome" },
      select: { id: true },
    });
    const fingerprint = idem.computeRequestFingerprint({
      to: RECIPIENT,
      templateSlug: "m1-recovery-welcome",
      variables: { name: "Alice" },
      environment: "production",
      mailClass: null,
      source: "api_v1",
    });

    // Arm 1: quota-rejected row → the replay re-claims it and REALLY sends.
    // FAIL-OLD: the old re-claim SQL required status='failed', so the replay
    // of a rejected row hit the plain replay branch and returned the stored
    // rejection forever (no genuine re-send even after quota recovered).
    const quotaKey = `m1-a8a-quota-${Date.now()}`;
    await db.emailMessage.create({
      data: {
        userId,
        templateId: template.id,
        toEmail: RECIPIENT,
        subject: "s",
        status: "rejected",
        errorCode: "quota_exhausted",
        attempts: 1,
        source: "api_v1",
        environment: "production",
        idempotencyKeyHash: idem.hashIdempotencyKey(quotaKey),
        requestFingerprint: fingerprint,
      },
    });
    const quotaReplay = await sendTransactionalEmail(buildSend({ idempotencyKey: quotaKey }), provider);
    expect(quotaReplay.status).toBe("sent");
    expect(quotaReplay.replay).toBe(false); // the re-claimed send REALLY ran
    expect(provider.calls.length).toBe(1);
    const quotaRow = await db.emailMessage.findFirstOrThrow({
      where: { userId, idempotencyKeyHash: idem.hashIdempotencyKey(quotaKey) },
    });
    expect(quotaRow.status).toBe("sent");
    expect(quotaRow.attempts).toBe(2); // the re-claim consumed attempt #2

    // Arm 2 (the safety boundary): a PROVIDER-refused rejection
    // (provider_error classification) must stay terminal — never re-claimed.
    const refusedKey = `m1-a8a-refused-${Date.now()}`;
    await db.emailMessage.create({
      data: {
        userId,
        templateId: template.id,
        toEmail: RECIPIENT,
        subject: "s",
        status: "rejected",
        errorCode: "provider_error",
        attempts: 1,
        source: "api_v1",
        environment: "production",
        idempotencyKeyHash: idem.hashIdempotencyKey(refusedKey),
        requestFingerprint: fingerprint,
      },
    });
    const refusedReplay = await sendTransactionalEmail(buildSend({ idempotencyKey: refusedKey }), provider);
    expect(refusedReplay.replay).toBe(true);
    expect(refusedReplay.status).toBe("rejected");
    expect(refusedReplay.errorCode).toBe("provider_error"); // A8a: surfaced on replays
    expect(provider.calls.length).toBe(1); // NO second provider call
  });

  // ---- Re-audit M2 — ADOPTED-ROW PRE-SEND RECOVERY --------------------------

  it("M2: a template DELETED between claim and adoption finalizes the adopted row (template_not_found) and refunds the unit — never stuck pending", async () => {
    const idem = await import("@/lib/messaging/idempotency");
    const key = `m1-m2-deleted-${Date.now()}`;
    const template = await db.transactionalTemplate.findFirstOrThrow({
      where: { userId, slug: "m1-recovery-welcome" },
      select: { id: true },
    });
    // Simulate the original attempt: claimed (pending, stale — adoptable) and
    // one quota unit consumed, then the process died before the provider call.
    const consumed = await checkUsage(userId, FEATURE_KEYS.MESSAGING_EMAILS);
    expect(consumed.allowed).toBe(true);
    const usageAfterOriginalConsume = await usageCount();
    await db.emailMessage.create({
      data: {
        userId,
        templateId: template.id,
        toEmail: RECIPIENT,
        subject: "s",
        status: "pending",
        attempts: 1,
        source: "api_v1",
        environment: "production",
        idempotencyKeyHash: idem.hashIdempotencyKey(key),
        requestFingerprint: idem.computeRequestFingerprint({
          to: RECIPIENT,
          templateSlug: "m1-recovery-welcome",
          variables: { name: "Alice" },
          environment: "production",
          mailClass: null,
          source: "api_v1",
        }),
        updatedAt: new Date(Date.now() - 11 * 60 * 1000), // stale — adoptable
      },
    });

    // The template is DELETED before the replay adopts the row. The row
    // survives (templateId is onDelete: SetNull) — the pre-send template
    // resolve (by slug) now fails inside the ADOPTED send.
    await db.transactionalTemplate.deleteMany({ where: { userId, slug: "m1-recovery-welcome" } });

    const telemetry = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(sendTransactionalEmail(buildSend({ idempotencyKey: key }), provider)).rejects.toThrow();
    const recoveryLines = telemetry.mock.calls.filter((c) =>
      String(c[0]).includes("claimed_send_recovered"),
    );
    telemetry.mockRestore();

    // FAIL-OLD PROBE: the pre-fix pipeline escaped with the adopted row still
    // `pending` (stuck until the next 10-minute stale window) and the
    // ORIGINAL attempt's consumed unit leaked. The fix finalizes truthfully.
    const row = await db.emailMessage.findFirstOrThrow({
      where: { userId, idempotencyKeyHash: idem.hashIdempotencyKey(key) },
    });
    expect(row.status).toBe("failed");
    expect(row.errorCode).toBe("template_not_found"); // truthful, terminal (not re-claimable)
    // The consumed unit is refunded (guarded decrement).
    expect(await usageCount()).toBe(usageAfterOriginalConsume - 1);
    expect(recoveryLines.length).toBe(1);

    // Restore the shared template for the sibling tests below.
    await createTemplate(userId, {
      slug: "m1-recovery-welcome",
      name: "M1 Recovery Welcome",
      subject: "Hello {{name}}",
      html: "<p>Hi {{name}}</p>",
      text: "Hi {{name}}",
    });
  });

  it("M2: an UNEXPECTED pre-send exception on an ADOPTED row finalizes pipeline_retryable and refunds the unit", async () => {
    const idem = await import("@/lib/messaging/idempotency");
    const key = `m1-m2-unexpected-${Date.now()}`;
    const template = await db.transactionalTemplate.findFirstOrThrow({
      where: { userId, slug: "m1-recovery-welcome" },
      select: { id: true },
    });
    const consumed = await checkUsage(userId, FEATURE_KEYS.MESSAGING_EMAILS);
    expect(consumed.allowed).toBe(true);
    const usageAfterOriginalConsume = await usageCount();
    await db.emailMessage.create({
      data: {
        userId,
        templateId: template.id,
        toEmail: RECIPIENT,
        subject: "s",
        status: "pending",
        attempts: 1,
        source: "api_v1",
        environment: "production",
        idempotencyKeyHash: idem.hashIdempotencyKey(key),
        requestFingerprint: idem.computeRequestFingerprint({
          to: RECIPIENT,
          templateSlug: "m1-recovery-welcome",
          variables: { name: "Alice" },
          environment: "production",
          mailClass: null,
          source: "api_v1",
        }),
        updatedAt: new Date(Date.now() - 11 * 60 * 1000), // stale — adoptable
      },
    });

    // Inject the post-adopt exception at a REAL boundary: the template lookup
    // (getTemplateBySlug) hits the DB — a one-shot rejection simulates any
    // transient infrastructure failure inside the pre-send pipeline.
    const findUniqueSpy = vi.spyOn(db.transactionalTemplate, "findUnique").mockRejectedValueOnce(
      new Error("transient pre-send failure"),
    );
    const telemetry = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(sendTransactionalEmail(buildSend({ idempotencyKey: key }), provider)).rejects.toThrow(
      "transient pre-send failure",
    );
    findUniqueSpy.mockRestore();

    // FAIL-OLD PROBE: the pre-fix pipeline escaped with the adopted row still
    // `pending` and no recovery telemetry. The fix finalizes it truthfully.
    const row = await db.emailMessage.findFirstOrThrow({
      where: { userId, idempotencyKeyHash: idem.hashIdempotencyKey(key) },
    });
    expect(row.status).toBe("failed");
    expect(row.errorCode).toBe("pipeline_retryable"); // provably not sent — re-claimable
    expect(await usageCount()).toBe(usageAfterOriginalConsume - 1); // refunded

    // Telemetry: one structured recovery line, safe fields only (read BEFORE
    // the spy is restored — mockRestore clears the call history).
    const recoveryLines = telemetry.mock.calls.filter((c) =>
      String(c[0]).includes("claimed_send_recovered"),
    );
    expect(recoveryLines.length).toBe(1);
    expect((recoveryLines[0][1] as Record<string, unknown>).stage).toBe("pre_send");
    expect(JSON.stringify(recoveryLines[0])).not.toContain("transient pre-send failure");
    telemetry.mockRestore();
  });

  // ---- Re-audit M1-2 — RECOVERY REFUND IS CAS-GATED -------------------------

  it("M1-2: a recovery CAS LOSER does NOT refund (no double-refund on the winner side)", async () => {
    const idem = await import("@/lib/messaging/idempotency");
    const key = `m1-m12-caslost-${Date.now()}`;
    const template = await db.transactionalTemplate.findFirstOrThrow({
      where: { userId, slug: "m1-recovery-welcome" },
      select: { id: true },
    });
    const staleRow = await db.emailMessage.create({
      data: {
        userId,
        templateId: template.id,
        toEmail: RECIPIENT,
        subject: "s",
        status: "pending",
        attempts: 1,
        source: "api_v1",
        environment: "production",
        idempotencyKeyHash: idem.hashIdempotencyKey(key),
        requestFingerprint: idem.computeRequestFingerprint({
          to: RECIPIENT,
          templateSlug: "m1-recovery-welcome",
          variables: { name: "Alice" },
          environment: "production",
          mailClass: null,
          source: "api_v1",
        }),
        updatedAt: new Date(Date.now() - 11 * 60 * 1000), // stale — adoptable
      },
    });

    const usageBaseline = await usageCount();

    // Simulate the RECOVERY RACE at the REAL boundary: by the time this
    // worker's exception reaches the net, a concurrent recovery has ALREADY
    // won the finalize CAS (row pending → failed/pipeline_retryable). The
    // loser's own step-9 consumption (one unit) is the only consumption in
    // this scenario; the winner already did its own accounting.
    const passthrough = realAcquireDelivery;
    vi.mocked(acquireDelivery).mockImplementationOnce(async (input) => {
      await db.emailMessage.updateMany({
        where: { id: staleRow.id, status: "pending" },
        data: {
          status: "failed",
          failedAt: new Date(),
          errorCode: "pipeline_retryable",
        },
      });
      throw new Error("transient acquire failure");
    });
    const telemetry = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(sendTransactionalEmail(buildSend({ idempotencyKey: key }), provider)).rejects.toThrow(
      "transient acquire failure",
    );
    const casLostLines = telemetry.mock.calls.filter((c) =>
      String(c[0]).includes("claimed_send_recovery_cas_lost"),
    );
    telemetry.mockRestore();
    if (passthrough) {
      vi.mocked(acquireDelivery).mockImplementation(
        (input: Parameters<typeof passthrough>[0]) => passthrough(input),
      );
    }

    // The loser logged the CAS loss truthfully...
    expect(casLostLines.length).toBe(1);

    // ...and did NOT refund: the net counter must be baseline + 1 (exactly the
    // loser's own step-9 consumption, kept — the safe direction). FAIL-OLD:
    // the old net refunded UNCONDITIONALLY even when finalized.count === 0,
    // so the CAS loser refunded a unit the WINNER's accounting already
    // handled — the counter would land at the BASELINE (a fabricated refund
    // / double refund on the race).
    expect(await usageCount()).toBe(usageBaseline + 1);

    // The winner's terminal state was preserved (the loser never touched it).
    const after = await db.emailMessage.findUniqueOrThrow({ where: { id: staleRow.id } });
    expect(after.status).toBe("failed");
    expect(after.errorCode).toBe("pipeline_retryable");
  });
});
