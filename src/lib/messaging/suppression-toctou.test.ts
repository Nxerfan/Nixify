/**
 * M-Messaging-3 + M-Messaging-4 (deep audit) — marketing compliance boundary
 * and the suppression TOCTOU recheck on the transactional send path.
 *
 * GATED — runs when RUN_MESSAGING_INTEGRATION=1 AND TEST_DATABASE_URL is set
 * (the CI "Messaging Integration Tests" job). Wired into `test:messaging`
 * together with suppression-enforcement.test.ts.
 *
 * M-Messaging-3: marketing-class mail WITHOUT a per-recipient unsubscribe URL
 * + token must FAIL CLOSED at the service boundary. The old footer builder
 * silently omitted the unsubscribe link when the caller supplied none —
 * a marketing email with a postal address but NO working unsubscribe
 * mechanism could be sent. (Postal-address fail-closed is covered by the
 * broadcast marketing-compliance suite; this pins the URL/token half.)
 *
 * M-Messaging-4: the step-3.5 suppression gate runs BEFORE the idempotency
 * claim + quota consumption + delivery-row creation — a complaint/hard-bounce
 * webhook committing in that window was ignored for this send. The recheck
 * (inside the claimed single-flight, immediately before the provider call)
 * must throw `recipient_suppressed`, never call the provider, and finalize
 * the claimed row/delivery/quota EXACTLY like a pre-acceptance failure —
 * no leaked pending claim, no consumed quota unit.
 *
 * The consent service is partially mocked so the mid-flight suppression
 * materialization is DETERMINISTIC (call-sequence based) instead of racing a
 * real webhook. Everything else in the consent module stays real.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { db } from "@/lib/db";
import { hashPassword } from "@/lib/auth/password";
import { createTemplate } from "@/lib/transactional-templates";
import { randomUUID } from "crypto";
import {
  sendTransactionalEmail,
  MessagingValidationError,
  type SendRequest,
} from "@/lib/messaging/service";
import type { EmailProvider, ProviderSendInput, ProviderSendResult } from "@/lib/messaging/providers/provider";

// ---- Consent-service partial mock (deterministic TOCTOU sequences) ---------

const consentControl = vi.hoisted(() => ({
  /** Per-call scripted responses for getActiveSuppressionByEmail. */
  suppressionSequence: null as Array<{ active: boolean; reason: string | null }> | null,
  /** Per-call scripted responses for getCrossTenantDeliverabilitySuppression. */
  crossSequence: null as Array<string | null> | null,
  calls: { suppression: 0, cross: 0 },
}));

vi.mock("@/lib/consent/service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/consent/service")>();
  return {
    ...real,
    getActiveSuppressionByEmail: vi.fn(async (userId: number, email: string) => {
      consentControl.calls.suppression += 1;
      if (consentControl.suppressionSequence) {
        const idx = Math.min(consentControl.calls.suppression - 1, consentControl.suppressionSequence.length - 1);
        return consentControl.suppressionSequence[idx];
      }
      return real.getActiveSuppressionByEmail(userId, email);
    }),
    getCrossTenantDeliverabilitySuppression: vi.fn(async (email: string) => {
      consentControl.calls.cross += 1;
      if (consentControl.crossSequence) {
        const idx = Math.min(consentControl.calls.cross - 1, consentControl.crossSequence.length - 1);
        return consentControl.crossSequence[idx];
      }
      return real.getCrossTenantDeliverabilitySuppression(email);
    }),
  };
});

const RUN = process.env.RUN_MESSAGING_INTEGRATION === "1";

// M-Messaging-3 marketing sends pass the postal fail-closed gate in this
// suite (the gate's refusal behavior is covered by the marketing-compliance
// suite) — the marker import below must exist even when skipped.
if (RUN && !process.env.MARKETING_POSTAL_ADDRESS) {
  process.env.MARKETING_POSTAL_ADDRESS = "Nixify Test HQ, 123 Test St, Tehran, Iran";
}

/** Fake provider — records whether the send reached the relay. */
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
      messageId: `fake-${this.calls.length}`,
      accepted: true,
      responseClassification: "accepted",
    };
  }
}

describe.skipIf(!RUN)("Messaging M-Messaging-3/4 — marketing boundary + suppression TOCTOU", () => {
  let userId: number;
  let setupComplete = false;
  const provider = new FakeProvider();
  let keyCounter = 0;

  function buildSend(opts: Partial<SendRequest> = {}): SendRequest {
    keyCounter += 1;
    return {
      userId,
      to: opts.to ?? "toctou-recipient@example.com",
      templateSlug: opts.templateSlug ?? "toctou-welcome",
      variables: opts.variables ?? { name: "Alice" },
      idempotencyKey: opts.idempotencyKey ?? `toctou-key-${keyCounter}-${randomUUID()}`,
      source: opts.source ?? "api_v1",
      environment: opts.environment ?? "production",
      mailClass: opts.mailClass,
      marketingUnsubscribeUrl: opts.marketingUnsubscribeUrl,
      marketingUnsubscribeToken: opts.marketingUnsubscribeToken,
    };
  }

  beforeAll(async () => {
    await db.$queryRaw`SELECT 1`;
    const oldUserIds = (await db.user.findMany({
      where: { email: { contains: "messaging-toctou-test-" } },
      select: { id: true },
    })).map((u) => u.id);
    if (oldUserIds.length > 0) {
      await db.emailDeliveryEvent.deleteMany({ where: { userId: { in: oldUserIds } } });
      await db.emailDelivery.deleteMany({ where: { userId: { in: oldUserIds } } });
    }
    await db.emailMessage.deleteMany({ where: { user: { email: { contains: "messaging-toctou-test-" } } } });
    await db.usageTracking.deleteMany({ where: { user: { email: { contains: "messaging-toctou-test-" } } } });
    await db.suppressionEvent.deleteMany({ where: { userId: { in: oldUserIds } } });
    await db.suppressionEntry.deleteMany({ where: { userId: { in: oldUserIds } } });
    await db.transactionalTemplateVersion.deleteMany({
      where: { template: { user: { email: { contains: "messaging-toctou-test-" } } } },
    });
    await db.transactionalTemplate.deleteMany({
      where: { user: { email: { contains: "messaging-toctou-test-" } } },
    });
    await db.user.deleteMany({ where: { email: { contains: "messaging-toctou-test-" } } });

    const user = await db.user.create({
      data: {
        email: "messaging-toctou-test-a@nixify-test.com",
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true,
        plan: "PRO",
      },
    });
    userId = user.id;

    await createTemplate(userId, {
      slug: "toctou-welcome",
      name: "Toctou Welcome",
      subject: "Hello {{name}}",
      html: "<p>Hi {{name}}</p>",
      text: "Hi {{name}}",
    });

    setupComplete = true;
  });

  beforeEach(async () => {
    if (!setupComplete) return;
    provider.calls.length = 0;
    consentControl.suppressionSequence = null;
    consentControl.crossSequence = null;
    consentControl.calls = { suppression: 0, cross: 0 };
    await db.emailDeliveryEvent.deleteMany({ where: { userId } });
    await db.emailDelivery.deleteMany({ where: { userId } });
    await db.emailMessage.deleteMany({ where: { userId } });
    await db.usageTracking.deleteMany({ where: { userId, featureKey: "MESSAGING_EMAILS" } });
    await db.suppressionEvent.deleteMany({ where: { userId } });
    await db.suppressionEntry.deleteMany({ where: { userId } });
  });

  afterAll(async () => {
    if (!setupComplete) {
      await db.$disconnect();
      return;
    }
    await db.emailDeliveryEvent.deleteMany({ where: { userId } });
    await db.emailDelivery.deleteMany({ where: { userId } });
    await db.emailMessage.deleteMany({ where: { userId } });
    await db.usageTracking.deleteMany({ where: { userId } });
    await db.suppressionEvent.deleteMany({ where: { userId } });
    await db.suppressionEntry.deleteMany({ where: { userId } });
    await db.transactionalTemplateVersion.deleteMany({ where: { template: { userId } } });
    await db.transactionalTemplate.deleteMany({ where: { userId } });
    await db.user.deleteMany({ where: { id: userId } });
    await db.$disconnect();
  });

  // ---- M-Messaging-3: marketing unsubscribe fail-closed --------------------

  it("M-Messaging-3: marketing send WITHOUT unsubscribe URL/token fails closed (marketing_unsubscribe_required), provider never called", async () => {
    const req = buildSend({ mailClass: "marketing" });
    // No marketingUnsubscribeUrl / marketingUnsubscribeToken at all.
    const err = await sendTransactionalEmail(req, provider).catch((e) => e);
    expect(err).toBeInstanceOf(MessagingValidationError);
    expect((err as MessagingValidationError).code).toBe("marketing_unsubscribe_required");
    // The gate sits BEFORE the idempotency claim: no EmailMessage row, no
    // provider call, no delivery row.
    expect(provider.calls.length).toBe(0);
    expect(await db.emailMessage.count({ where: { userId } })).toBe(0);
    expect(await db.emailDelivery.count({ where: { userId } })).toBe(0);
  });

  it("M-Messaging-3: marketing send with a URL but NO token fails closed (the link alone is not a working one-click mechanism)", async () => {
    const req = buildSend({
      mailClass: "marketing",
      marketingUnsubscribeUrl: "https://test.example.com/unsubscribe?token=abc",
    });
    const err = await sendTransactionalEmail(req, provider).catch((e) => e);
    expect(err).toBeInstanceOf(MessagingValidationError);
    expect((err as MessagingValidationError).code).toBe("marketing_unsubscribe_required");
    expect(provider.calls.length).toBe(0);
  });

  it("M-Messaging-3: marketing send WITH url+token passes the gate and carries the RFC 8058 one-click headers", async () => {
    const req = buildSend({
      mailClass: "marketing",
      marketingUnsubscribeUrl: "https://test.example.com/unsubscribe?token=abc",
      marketingUnsubscribeToken: "abc",
    });
    const result = await sendTransactionalEmail(req, provider);
    expect(result.status).toBe("sent");
    expect(provider.calls.length).toBe(1);
    const headers = provider.calls[0].headers ?? {};
    expect(headers["List-Unsubscribe"]).toContain("one-click");
    expect(headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    // The rendered footer carries the unsubscribe link (the old silent-omit
    // bug made this conditional).
    expect(provider.calls[0].html).toContain("/unsubscribe?");
    expect(provider.calls[0].text).toContain("/unsubscribe?");
  });

  it("M-Messaging-3: service-class mail is NOT required to carry unsubscribe machinery (control)", async () => {
    const result = await sendTransactionalEmail(buildSend({ mailClass: "service" }), provider);
    expect(result.status).toBe("sent");
    expect(provider.calls.length).toBe(1);
  });

  // ---- M-Messaging-4: suppression TOCTOU recheck ---------------------------

  it("M-Messaging-4: a hard-bounce suppression materializing mid-flight is caught by the post-claim recheck (service class)", async () => {
    // Call 1 = the step-3.5 gate (before the claim): no suppression yet.
    // Call 2 = the post-claim recheck (before the provider call): a complaint
    // webhook committed in the claim window.
    consentControl.suppressionSequence = [
      { active: false, reason: null },
      { active: true, reason: "hard_bounce" },
    ];

    const usageBefore = await db.usageTracking.findUnique({
      where: { userId_featureKey_periodStart: { userId, featureKey: "MESSAGING_EMAILS", periodStart: usagePeriodStart() } },
      select: { count: true },
    });

    const err = await sendTransactionalEmail(buildSend({ mailClass: "service" }), provider).catch((e) => e);
    expect(err).toBeInstanceOf(MessagingValidationError);
    expect((err as MessagingValidationError).code).toBe("recipient_suppressed");

    // The provider NEVER saw the message.
    expect(provider.calls.length).toBe(0);

    // No leaked pending claim: the EmailMessage row was finalized FAILED.
    const msg = await db.emailMessage.findFirst({ where: { userId } });
    expect(msg).not.toBeNull();
    expect(msg!.status).toBe("failed");
    expect(msg!.errorCode).toBe("recipient_suppressed");

    // The queued delivery row created by the claimed attempt is finalized too.
    const delivery = await db.emailDelivery.findFirst({ where: { userId } });
    expect(delivery).not.toBeNull();
    expect(delivery!.currentStatus).toBe("failed");
    expect(delivery!.lastErrorCode).toBe("recipient_suppressed");

    // The consumed quota unit was refunded (usage counter back to baseline).
    const usageAfter = await db.usageTracking.findUnique({
      where: { userId_featureKey_periodStart: { userId, featureKey: "MESSAGING_EMAILS", periodStart: usagePeriodStart() } },
      select: { count: true },
    });
    expect((usageAfter?.count ?? 0)).toBe(usageBefore?.count ?? 0);
  });

  it("M-Messaging-4: a marketing send whose recipient unsubscribes mid-flight is blocked by the recheck (marketing class)", async () => {
    consentControl.suppressionSequence = [
      { active: false, reason: null },
      { active: true, reason: "unsubscribe" },
    ];
    const err = await sendTransactionalEmail(
      buildSend({
        mailClass: "marketing",
        marketingUnsubscribeUrl: "https://test.example.com/unsubscribe?token=abc",
        marketingUnsubscribeToken: "abc",
      }),
      provider,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(MessagingValidationError);
    expect((err as MessagingValidationError).code).toBe("recipient_suppressed");
    expect(provider.calls.length).toBe(0);
    const msg = await db.emailMessage.findFirst({ where: { userId } });
    expect(msg!.status).toBe("failed");
  });

  it("M-Messaging-4: a cross-tenant complaint materializing mid-flight blocks a marketing send (shared sending domain)", async () => {
    consentControl.suppressionSequence = [
      { active: false, reason: null },
      { active: false, reason: null },
    ];
    consentControl.crossSequence = [null, "complaint"];
    const err = await sendTransactionalEmail(
      buildSend({
        mailClass: "marketing",
        marketingUnsubscribeUrl: "https://test.example.com/unsubscribe?token=abc",
        marketingUnsubscribeToken: "abc",
      }),
      provider,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(MessagingValidationError);
    expect((err as MessagingValidationError).code).toBe("recipient_suppressed");
    expect(provider.calls.length).toBe(0);
  });

  it("M-Messaging-4: control — a send with NO mid-flight suppression still succeeds (the recheck does not false-positive)", async () => {
    consentControl.suppressionSequence = [
      { active: false, reason: null },
      { active: false, reason: null },
    ];
    const result = await sendTransactionalEmail(buildSend({ mailClass: "service" }), provider);
    expect(result.status).toBe("sent");
    expect(provider.calls.length).toBe(1);
    const msg = await db.emailMessage.findFirst({ where: { userId } });
    expect(msg!.status).toBe("sent");
  });
});

/** Current billing period start for the usage counter (engine semantics).
 *  Mirrors getBillingPeriod(): LOCAL-time 1st of month (the engine is not
 *  exported, so the mirror must use the identical local-time constructor). */
function usagePeriodStart(): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), 1);
}
