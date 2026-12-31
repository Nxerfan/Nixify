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
});
