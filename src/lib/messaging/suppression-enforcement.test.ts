import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { db } from "@/lib/db";
import { hashPassword } from "@/lib/auth/password";
import { createTemplate } from "@/lib/transactional-templates";
import { suppressEmail } from "@/lib/consent/service";
import {
  sendTransactionalEmail,
  MessagingValidationError,
  type SendRequest,
} from "@/lib/messaging/service";
import type { EmailProvider, ProviderSendInput, ProviderSendResult } from "@/lib/messaging/providers/provider";
import { ProviderError } from "@/lib/messaging/providers/provider";
import {
  DELIVERY_STATUSES,
} from "@/lib/deliverability/service";

/**
 * Suppression enforcement on transactional + automation (marketing) sends.
 *
 * GATED — runs when RUN_MESSAGING_INTEGRATION=1 AND TEST_DATABASE_URL is set
 * (the CI "Messaging Integration Tests" job).
 *
 * Product rule under test (docs/EMAIL-DELIVERABILITY.md §7):
 *   - service-class mail: blocked for active `hard_bounce` / `complaint`
 *     suppressions; `unsubscribe`/`manual` do NOT block service mail.
 *   - marketing-class mail (automation welcome): blocked for EVERY active
 *     suppression reason.
 *   - the check runs AFTER the idempotency claim check, so replaying a
 *     previously-succeeded send still returns the original result after the
 *     address got suppressed.
 *   - a synchronous SMTP 5xx hard reject creates the suppression automatically
 *     (bounce event → suppressEmailInTx) and the NEXT send is blocked.
 */

const RUN = process.env.RUN_MESSAGING_INTEGRATION === "1";

/** Fake provider that can simulate synchronous SMTP 5xx/4xx rejects. */
class FakeSmtpProvider implements EmailProvider {
  readonly calls: ProviderSendInput[] = [];
  mode: "success" | "hard_reject" | "soft_reject" = "success";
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
    if (this.mode === "hard_reject") {
      // Simulates nodemailer EENVELOPE 550 — classified as a hard bounce.
      throw new ProviderError("provider_error", "SMTP delivery failed", "hard");
    }
    if (this.mode === "soft_reject") {
      throw new ProviderError("provider_error", "SMTP delivery failed", "soft");
    }
    return {
      provider: "smtp",
      messageId: `fake-msg-${this.calls.length}`,
      accepted: true,
      responseClassification: "accepted",
    };
  }
}

describe.skipIf(!RUN)("Messaging suppression enforcement — DB integration", () => {
  let userId: number;
  let setupComplete = false;
  const provider = new FakeSmtpProvider();
  const RECIPIENT = "suppressed-recipient@example.com";
  let keyCounter = 0;

  function buildSend(opts: Partial<SendRequest> = {}): SendRequest {
    keyCounter += 1;
    return {
      userId,
      to: opts.to ?? RECIPIENT,
      templateSlug: opts.templateSlug ?? "supp-welcome",
      templateVersion: opts.templateVersion,
      variables: opts.variables ?? { name: "Alice" },
      idempotencyKey: opts.idempotencyKey ?? `supp-key-${keyCounter}-${Date.now()}`,
      requestId: opts.requestId ?? "req-supp-1",
      source: opts.source ?? "api_v1",
      environment: opts.environment ?? "production",
      mailClass: opts.mailClass,
      marketingUnsubscribeUrl: opts.marketingUnsubscribeUrl,
      marketingUnsubscribeToken: opts.marketingUnsubscribeToken,
    };
  }

  beforeAll(async () => {
    await db.$queryRaw`SELECT 1`;
    const suppUserIds = (await db.user.findMany({ where: { email: { contains: "messaging-supp-test-" } }, select: { id: true } })).map((u) => u.id);
    await db.suppressionEvent.deleteMany({ where: { userId: { in: suppUserIds } } });
    await db.suppressionEntry.deleteMany({ where: { userId: { in: suppUserIds } } });
    await db.emailDeliveryEvent.deleteMany({
      where: { userId: { in: (await db.user.findMany({ where: { email: { contains: "messaging-supp-test-" } }, select: { id: true } })).map((u) => u.id) } },
    });
    await db.emailDelivery.deleteMany({
      where: { userId: { in: (await db.user.findMany({ where: { email: { contains: "messaging-supp-test-" } }, select: { id: true } })).map((u) => u.id) } },
    });
    await db.emailMessage.deleteMany({
      where: { user: { email: { contains: "messaging-supp-test-" } } },
    });
    await db.transactionalTemplateVersion.deleteMany({
      where: { template: { user: { email: { contains: "messaging-supp-test-" } } } },
    });
    await db.transactionalTemplate.deleteMany({
      where: { user: { email: { contains: "messaging-supp-test-" } } },
    });
    await db.user.deleteMany({ where: { email: { contains: "messaging-supp-test-" } } });

    const user = await db.user.create({
      data: {
        email: "messaging-supp-test-a@nixify-test.com",
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true,
        plan: "PRO",
      },
    });
    userId = user.id;

    await createTemplate(userId, {
      slug: "supp-welcome",
      name: "Supp Welcome",
      subject: "Hello {{name}}",
      html: "<p>Hi {{name}}</p>",
      text: "Hi {{name}}",
    });

    setupComplete = true;
  });

  beforeEach(async () => {
    if (!setupComplete) return;
    provider.mode = "success";
    provider.calls.length = 0;
    await db.suppressionEvent.deleteMany({ where: { userId } });
    await db.suppressionEntry.deleteMany({ where: { userId } });
    await db.emailDeliveryEvent.deleteMany({ where: { userId } });
    await db.emailDelivery.deleteMany({ where: { userId } });
    await db.emailMessage.deleteMany({ where: { userId } });
  });

  afterAll(async () => {
    if (!setupComplete) {
      await db.$disconnect();
      return;
    }
    await db.suppressionEvent.deleteMany({ where: { userId } });
    await db.suppressionEntry.deleteMany({ where: { userId } });
    await db.emailDeliveryEvent.deleteMany({ where: { userId } });
    await db.emailDelivery.deleteMany({ where: { userId } });
    await db.emailMessage.deleteMany({ where: { userId } });
    await db.transactionalTemplateVersion.deleteMany({ where: { template: { userId } } });
    await db.transactionalTemplate.deleteMany({ where: { userId } });
    await db.user.deleteMany({ where: { id: userId } });
    await db.$disconnect();
  });

  it("blocks a service-class send for an active hard_bounce suppression", async () => {
    await suppressEmail({
      userId,
      email: RECIPIENT,
      reason: "hard_bounce",
      source: "system",
    });
    const err = await sendTransactionalEmail(buildSend(), provider).catch((e) => e);
    expect(err).toBeInstanceOf(MessagingValidationError);
    expect((err as MessagingValidationError).code).toBe("recipient_suppressed");
    // Provider NEVER called — no provider call, no EmailMessage row.
    expect(provider.calls.length).toBe(0);
    const count = await db.emailMessage.count({ where: { userId } });
    expect(count).toBe(0);
  });

  it("blocks a service-class send for an active complaint suppression", async () => {
    await suppressEmail({
      userId,
      email: RECIPIENT,
      reason: "complaint",
      source: "system",
    });
    const err = await sendTransactionalEmail(buildSend(), provider).catch((e) => e);
    expect((err as MessagingValidationError).code).toBe("recipient_suppressed");
    expect(provider.calls.length).toBe(0);
  });

  it("does NOT block service-class mail for an unsubscribe suppression (service mail rule)", async () => {
    await suppressEmail({
      userId,
      email: RECIPIENT,
      reason: "unsubscribe",
      source: "unsubscribe",
    });
    const result = await sendTransactionalEmail(buildSend(), provider);
    expect(result.status).toBe("sent");
    expect(provider.calls.length).toBe(1);
  });

  it("does NOT block service-class mail for a manual suppression", async () => {
    await suppressEmail({
      userId,
      email: RECIPIENT,
      reason: "manual",
      source: "dashboard",
    });
    const result = await sendTransactionalEmail(buildSend(), provider);
    expect(result.status).toBe("sent");
  });

  it("blocks marketing-class (automation) mail for an unsubscribe suppression", async () => {
    await suppressEmail({
      userId,
      email: RECIPIENT,
      reason: "unsubscribe",
      source: "unsubscribe",
    });
    const err = await sendTransactionalEmail(
      buildSend({ mailClass: "marketing" }),
      provider,
    ).catch((e) => e);
    expect((err as MessagingValidationError).code).toBe("recipient_suppressed");
    expect(provider.calls.length).toBe(0);
  });

  it("blocks marketing-class (automation) mail for a manual suppression", async () => {
    await suppressEmail({
      userId,
      email: RECIPIENT,
      reason: "manual",
      source: "dashboard",
    });
    const err = await sendTransactionalEmail(
      buildSend({ mailClass: "marketing" }),
      provider,
    ).catch((e) => e);
    expect((err as MessagingValidationError).code).toBe("recipient_suppressed");
  });

  it("marketing-class send appends the system footer (postal address + unsubscribe)", async () => {
    const original = process.env.MARKETING_POSTAL_ADDRESS;
    process.env.MARKETING_POSTAL_ADDRESS = "10 Marketing Lane, Test City";
    try {
      const result = await sendTransactionalEmail(
        buildSend({
          mailClass: "marketing",
          // M-Messaging-3 (deep audit): marketing mail now requires BOTH the
          // URL and the token (fail closed) — a URL-only request throws
          // marketing_unsubscribe_required (covered by
          // suppression-toctou.test.ts).
          marketingUnsubscribeUrl: "https://app.example.com/unsubscribe?token=tok-1",
          marketingUnsubscribeToken: "tok-1",
        }),
        provider,
      );
      expect(result.status).toBe("sent");
      expect(provider.calls.length).toBe(1);
      const sentHtml = provider.calls[0].html;
      expect(sentHtml).toContain("Our mailing address: 10 Marketing Lane, Test City");
      expect(sentHtml).toContain("https://app.example.com/unsubscribe?token=tok-1");
      expect(provider.calls[0].text).toContain("Our mailing address: 10 Marketing Lane, Test City");
    } finally {
      if (original === undefined) {
        delete process.env.MARKETING_POSTAL_ADDRESS;
      } else {
        process.env.MARKETING_POSTAL_ADDRESS = original;
      }
    }
  });

  it("service-class send does NOT append the marketing footer", async () => {
    process.env.MARKETING_POSTAL_ADDRESS = "10 Marketing Lane, Test City";
    try {
      const result = await sendTransactionalEmail(buildSend(), provider);
      expect(result.status).toBe("sent");
      expect(provider.calls[0].html).not.toContain("mailing address");
    } finally {
      delete process.env.MARKETING_POSTAL_ADDRESS;
    }
  });

  it("suppression check runs AFTER the idempotency claim: a replay of a succeeded send is not blocked", async () => {
    const key = `replay-key-${Date.now()}`;
    const first = await sendTransactionalEmail(buildSend({ idempotencyKey: key }), provider);
    expect(first.status).toBe("sent");
    // Now the address becomes suppressed AFTER the first send succeeded.
    await suppressEmail({
      userId,
      email: RECIPIENT,
      reason: "hard_bounce",
      source: "system",
    });
    const replay = await sendTransactionalEmail(buildSend({ idempotencyKey: key }), provider);
    expect(replay.replay).toBe(true);
    expect(replay.status).toBe("sent");
    // Still exactly ONE provider call — the replay did not resend.
    expect(provider.calls.length).toBe(1);
  });

  it("a synchronous SMTP 5xx hard reject suppresses the address and blocks the next send", async () => {
    provider.mode = "hard_reject";
    const first = await sendTransactionalEmail(buildSend(), provider);
    expect(first.status).toBe("failed");
    expect(first.errorCode).toBe("bounce_hard");

    // The EmailDelivery row transitioned queued → bounced (NOT plain failed).
    const delivery = await db.emailDelivery.findFirst({
      where: { userId },
      orderBy: { id: "desc" },
      select: { currentStatus: true, lastErrorCode: true },
    });
    expect(delivery?.currentStatus).toBe(DELIVERY_STATUSES.BOUNCED);
    expect(delivery?.lastErrorCode).toBe("bounce_hard");

    // The recipient is now suppressed (hard_bounce) — proven by a blocked send.
    provider.mode = "success";
    const err = await sendTransactionalEmail(buildSend(), provider).catch((e) => e);
    expect((err as MessagingValidationError).code).toBe("recipient_suppressed");
    expect(provider.calls.length).toBe(1); // only the first (rejected) call

    // Deterministic event id — a retry of the same delivery cannot double-record.
    const events = await db.emailDeliveryEvent.count({
      where: { userId, provider: "smtp" },
    });
    expect(events).toBe(1);
  });

  it("a synchronous SMTP 4xx soft reject records a deferred event and does NOT suppress", async () => {
    provider.mode = "soft_reject";
    const first = await sendTransactionalEmail(buildSend(), provider);
    expect(first.status).toBe("failed");
    expect(first.errorCode).toBe("bounce_soft");

    const delivery = await db.emailDelivery.findFirst({
      where: { userId },
      orderBy: { id: "desc" },
      select: { currentStatus: true },
    });
    expect(delivery?.currentStatus).toBe(DELIVERY_STATUSES.DEFERRED);

    // No suppression was created — the next send goes through.
    provider.mode = "success";
    const second = await sendTransactionalEmail(buildSend(), provider);
    expect(second.status).toBe("sent");
  });
});
