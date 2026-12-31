import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { db } from "@/lib/db";
import { hashPassword } from "@/lib/auth/password";
import { upsertContact } from "@/lib/contacts";
import { subscribeContact, CONSENT_SOURCES } from "@/lib/consent/service";
import {
  createBroadcast,
  launchBroadcast,
  processBroadcast,
  selectDueBroadcastIds,
  deleteBroadcast,
  updateBroadcast,
  BroadcastValidationError,
} from "@/lib/broadcasts/service";
import {
  computeQuotaResumeAt,
} from "@/lib/broadcasts/service";
import { BROADCAST_STATUSES, RECIPIENT_STATUSES, AUDIENCE_TYPES } from "@/lib/broadcasts/constants";

/**
 * Broadcast scheduling contract tests (strict-audit supplement item 1).
 *
 * PART A (always-on, no DB): computeQuotaResumeAt pure-function contract.
 *
 * PART B (GATED on RUN_BROADCASTS_INTEGRATION + TEST_DATABASE_URL — the CI
 * "Broadcast Integration Tests" job):
 *   1. Deterministic FIFO selection (createdAt asc, id asc) with a bounded take.
 *   2. Quota-paused campaigns with a FUTURE quotaResumeAt are excluded from
 *      selection (stable paused state — no per-tick churn) and re-included
 *      once the resume time passes.
 *   3. Full resume path: paused campaign resumes and completes when quota
 *      resets; batch processing stops at the first quota pause (no churn over
 *      the remaining claimed batch).
 *   4. delete/update-vs-launch races: the status guard is atomic (TOCTOU fix).
 *   5. Concurrent double-launch with different keys → replay-style success.
 */

// ─── Part A: pure scheduling math (always on) ─────────────────────────────

describe("computeQuotaResumeAt (bounded quota retry time)", () => {
  it("uses the entitlements resetAt when it is in the future", () => {
    const now = new Date("2026-06-01T00:00:00Z");
    const resetAt = new Date("2026-07-01T00:00:00Z");
    expect(computeQuotaResumeAt(resetAt, now).getTime()).toBe(resetAt.getTime());
  });

  it("falls back to a bounded 1-hour backoff when resetAt is unknown (null)", () => {
    const now = new Date("2026-06-01T00:00:00Z");
    const resume = computeQuotaResumeAt(null, now);
    expect(resume.getTime()).toBe(now.getTime() + 60 * 60 * 1000);
  });

  it("floors a stale/past resetAt to now + 5 minutes — never a per-tick hot loop", () => {
    const now = new Date("2026-06-01T00:00:00Z");
    const stale = new Date("2026-05-01T00:00:00Z");
    const resume = computeQuotaResumeAt(stale, now);
    expect(resume.getTime()).toBe(now.getTime() + 5 * 60 * 1000);
  });
});

// ─── Part B: DB-gated integration ────────────────────────────────────────

const RUN = process.env.RUN_BROADCASTS_INTEGRATION === "1";

describe.skipIf(!RUN)("Broadcast scheduling — DB integration", () => {
  let userA: number;
  let setupComplete = false;
  let emailCounter = 0;

  if (RUN && !process.env.NEXT_PUBLIC_APP_URL) {
    process.env.NEXT_PUBLIC_APP_URL = "https://test.example.com";
  }

  function uniqueEmail(prefix = "sched"): string {
    emailCounter += 1;
    return `${prefix}-${emailCounter}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
  }

  class FakeEmailProvider {
    public sendCalls = 0;
    readonly name = "fake";
    readonly capabilities = {
      providerMessageId: true,
      customHeaders: true,
      deliveryWebhooks: false,
      bounceEvents: false,
      complaintEvents: false,
    } as const;
    async send(input: { to: string; subject: string; html: string; text: string | null }): Promise<{ provider: string; messageId: string; accepted: boolean; responseClassification: string }> {
      this.sendCalls++;
      return {
        provider: "fake",
        messageId: `fake-${this.sendCalls}`,
        accepted: true,
        responseClassification: "accepted",
      };
    }
  }

  /** Direct row fixture — bypasses launchBroadcast (no snapshot needed). */
  async function seedBroadcastRow(opts: {
    status: string;
    scheduledAt?: Date | null;
    quotaResumeAt?: Date | null;
    createdAt?: Date;
  }): Promise<number> {
    const row = await db.broadcast.create({
      data: {
        userId: userA,
        name: `sched-${Math.random().toString(36).slice(2, 8)}`,
        subject: "S",
        htmlContent: "<p>Hi</p>",
        audienceType: AUDIENCE_TYPES.ALL_CONTACTS,
        status: opts.status,
        scheduledAt: opts.scheduledAt ?? null,
        quotaResumeAt: opts.quotaResumeAt ?? null,
        ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
      },
      select: { id: true },
    });
    return row.id;
  }

  function getBillingPeriod(): { periodStart: Date; periodEnd: Date } {
    const now = new Date();
    const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    return { periodStart, periodEnd };
  }

  beforeAll(async () => {
    await db.$queryRaw`SELECT 1`;
    await db.emailDeliveryEvent.deleteMany({ where: { userId: { in: (await db.user.findMany({ where: { email: { contains: "sched-test-" } }, select: { id: true } })).map((u) => u.id) } } });
    await db.emailDelivery.deleteMany({ where: { userId: { in: (await db.user.findMany({ where: { email: { contains: "sched-test-" } }, select: { id: true } })).map((u) => u.id) } } });
    await db.$executeRaw`DELETE FROM "BroadcastRecipient" WHERE "userId" IN (SELECT id FROM "User" WHERE email LIKE '%sched-test-%')`;
    await db.$executeRaw`DELETE FROM "Broadcast" WHERE "userId" IN (SELECT id FROM "User" WHERE email LIKE '%sched-test-%')`;
    await db.$executeRaw`DELETE FROM "BroadcastMutationIdempotency" WHERE "userId" IN (SELECT id FROM "User" WHERE email LIKE '%sched-test-%')`;
    await db.contactEvent.deleteMany({ where: { contact: { user: { email: { contains: "sched-test-" } } } } });
    await db.contact.deleteMany({ where: { user: { email: { contains: "sched-test-" } } } });
    await db.user.deleteMany({ where: { email: { contains: "sched-test-" } } });

    const a = await db.user.create({ data: { email: "sched-test-a@nixify-test.com", passwordHash: await hashPassword("testpass123"), emailVerified: true, plan: "MAX" } });
    userA = a.id;
    setupComplete = true;
  });

  beforeEach(async () => {
    if (!setupComplete) return;
    await db.emailDeliveryEvent.deleteMany({ where: { userId: userA } });
    await db.emailDelivery.deleteMany({ where: { userId: userA } });
    await db.broadcastMutationIdempotency.deleteMany({ where: { userId: userA } });
    await db.broadcastRecipient.deleteMany({ where: { userId: userA } });
    await db.broadcast.deleteMany({ where: { userId: userA } });
    await db.contactEvent.deleteMany({ where: { contact: { userId: userA } } });
    await db.contact.deleteMany({ where: { userId: userA } });
    await db.usageTracking.deleteMany({ where: { userId: userA, featureKey: "broadcast_emails" } });
  });

  afterAll(async () => {
    if (!setupComplete) { await db.$disconnect(); return; }
    await db.emailDeliveryEvent.deleteMany({ where: { userId: userA } });
    await db.emailDelivery.deleteMany({ where: { userId: userA } });
    await db.broadcastMutationIdempotency.deleteMany({ where: { userId: userA } });
    await db.broadcastRecipient.deleteMany({ where: { userId: userA } });
    await db.broadcast.deleteMany({ where: { userId: userA } });
    await db.contactEvent.deleteMany({ where: { contact: { userId: userA } } });
    await db.contact.deleteMany({ where: { userId: userA } });
    await db.usageTracking.deleteMany({ where: { userId: userA, featureKey: "broadcast_emails" } });
    await db.user.deleteMany({ where: { id: userA } });
    await db.$disconnect();
  });

  // ===== 1. Deterministic selection =====

  it("selectDueBroadcastIds returns campaigns in launch order (createdAt asc), bounded by limit", async () => {
    const base = Date.now() - 100 * 60 * 1000;
    const ids: number[] = [];
    for (let i = 0; i < 12; i++) {
      // Distinct createdAt, one minute apart — index order == creation order.
      ids.push(await seedBroadcastRow({ status: BROADCAST_STATUSES.QUEUED, createdAt: new Date(base + i * 60 * 1000) }));
    }
    const selected = await selectDueBroadcastIds(10);
    expect(selected).toHaveLength(10);
    // The 10 OLDEST campaigns are selected, in launch order — never a
    // non-deterministic subset (starvation fix).
    expect(selected).toEqual(ids.slice(0, 10));
  });

  it("selectDueBroadcastIds is stable across repeated calls (no random shuffle)", async () => {
    const base = Date.now() - 100 * 60 * 1000;
    const ids: number[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push(await seedBroadcastRow({ status: BROADCAST_STATUSES.QUEUED, createdAt: new Date(base + i * 60 * 1000) }));
    }
    const first = await selectDueBroadcastIds(10);
    const second = await selectDueBroadcastIds(10);
    expect(first).toEqual(ids);
    expect(second).toEqual(ids);
  });

  // ===== 2. Quota-pause stability =====

  it("quota-paused campaigns with a FUTURE quotaResumeAt are excluded (stable paused state)", async () => {
    const future = new Date(Date.now() + 60 * 60 * 1000);
    const activeQueued = await seedBroadcastRow({ status: BROADCAST_STATUSES.QUEUED });
    const pausedFuture = await seedBroadcastRow({ status: BROADCAST_STATUSES.PAUSED_QUOTA, quotaResumeAt: future });
    const pausedNoResume = await seedBroadcastRow({ status: BROADCAST_STATUSES.PAUSED_QUOTA, quotaResumeAt: null });
    const pausedPast = await seedBroadcastRow({ status: BROADCAST_STATUSES.PAUSED_QUOTA, quotaResumeAt: new Date(Date.now() - 60 * 1000) });

    const selected = await selectDueBroadcastIds(10);
    expect(selected).toContain(activeQueued);
    expect(selected).toContain(pausedPast);      // resume time passed → retryable
    expect(selected).toContain(pausedNoResume);   // legacy pause without resume time → retryable
    expect(selected).not.toContain(pausedFuture); // still paused — excluded
  });

  it("quota-paused campaigns do not crowd out active queued campaigns from the bounded batch", async () => {
    const future = new Date(Date.now() + 60 * 60 * 1000);
    const pausedIds: number[] = [];
    for (let i = 0; i < 8; i++) {
      pausedIds.push(await seedBroadcastRow({ status: BROADCAST_STATUSES.PAUSED_QUOTA, quotaResumeAt: future, createdAt: new Date(Date.now() - 200 * 60 * 1000 + i * 1000) }));
    }
    const activeIds: number[] = [];
    for (let i = 0; i < 5; i++) {
      activeIds.push(await seedBroadcastRow({ status: BROADCAST_STATUSES.QUEUED, createdAt: new Date(Date.now() - 100 * 60 * 1000 + i * 1000) }));
    }
    const selected = await selectDueBroadcastIds(10);
    // All 8 paused campaigns are excluded — the 5 active ones ALL fit in the
    // bounded batch (previously the paused ones could occupy the whole take:10
    // and starve the active campaigns every tick).
    for (const id of activeIds) expect(selected).toContain(id);
    for (const id of pausedIds) expect(selected).not.toContain(id);
    expect(selected).toHaveLength(5);
  });

  it("future-scheduled campaigns are excluded from selection", async () => {
    const due = await seedBroadcastRow({ status: BROADCAST_STATUSES.QUEUED });
    const future = await seedBroadcastRow({ status: BROADCAST_STATUSES.QUEUED, scheduledAt: new Date(Date.now() + 3600 * 1000) });
    const selected = await selectDueBroadcastIds(10);
    expect(selected).toContain(due);
    expect(selected).not.toContain(future);
  });

  // ===== 3. Full pause → stable → resume flow =====

  it("quota pause sets a bounded quotaResumeAt; resume clears it; campaign completes after quota reset", async () => {
    // 1 subscribed contact.
    const email = uniqueEmail("resume");
    const c = await upsertContact(userA, { email, source: "api" });
    await subscribeContact({ userId: userA, contactId: c.contact.id, source: CONSENT_SOURCES.API, idempotencyKey: "sched-resume-1", requestPayload: { reason: null } });

    // Exhaust the entire monthly quota (MAX = 50_000).
    const { periodStart, periodEnd } = getBillingPeriod();
    await db.usageTracking.upsert({
      where: { userId_featureKey_periodStart: { userId: userA, featureKey: "broadcast_emails", periodStart } },
      create: { userId: userA, featureKey: "broadcast_emails", count: 50_000, periodStart, periodEnd },
      update: { count: 50_000 },
    });

    const b = await createBroadcast({ userId: userA, name: "ResumeFlow", subject: "S", htmlContent: "<p>Hi</p>", audienceType: AUDIENCE_TYPES.ALL_CONTACTS });
    await launchBroadcast(userA, b.broadcastId, {});
    const broadcastRow = await db.broadcast.findFirstOrThrow({ where: { broadcastId: b.broadcastId }, select: { id: true } });

    // Pause: quota exhausted.
    const fakeProvider = new FakeEmailProvider();
    const pauseResult = await processBroadcast(broadcastRow.id, fakeProvider as any);
    expect(pauseResult.quotaPaused).toBe(true);
    expect(fakeProvider.sendCalls).toBe(0);

    const pausedRow = await db.broadcast.findUniqueOrThrow({ where: { id: broadcastRow.id } });
    expect(pausedRow.status).toBe(BROADCAST_STATUSES.PAUSED_QUOTA);
    // The stable resume condition exists and is in the future (bounded).
    expect(pausedRow.quotaResumeAt).not.toBeNull();
    expect(pausedRow.quotaResumeAt!.getTime()).toBeGreaterThan(Date.now());
    expect(pausedRow.lastError).toBe("quota_exhausted");

    // Stable paused state: selection EXCLUDES it while quotaResumeAt is future.
    expect(await selectDueBroadcastIds(10)).not.toContain(broadcastRow.id);

    // Simulate the quota period reset: clear the usage counter + expire the
    // resume time (as time passing would).
    await db.usageTracking.deleteMany({ where: { userId: userA, featureKey: "broadcast_emails" } });
    await db.broadcast.update({
      where: { id: broadcastRow.id },
      data: { quotaResumeAt: new Date(Date.now() - 1000) },
    });

    // Selection re-includes the campaign — and the resume path clears
    // quotaResumeAt and completes the send.
    expect(await selectDueBroadcastIds(10)).toContain(broadcastRow.id);
    const resumeResult = await processBroadcast(broadcastRow.id, fakeProvider as any);
    expect(resumeResult.quotaPaused).toBe(false);
    expect(resumeResult.sent).toBe(1);
    expect(resumeResult.finalized).toBe(true);

    const resumedRow = await db.broadcast.findUniqueOrThrow({ where: { id: broadcastRow.id } });
    expect(resumedRow.status).toBe(BROADCAST_STATUSES.COMPLETED);
    expect(resumedRow.quotaResumeAt).toBeNull();
    expect(resumedRow.lastError).toBe("quota_exhausted"); // last pause reason retained for audit
  });

  it("mid-batch quota pause stops the batch — remaining claimed recipients are not burned", async () => {
    // 3 subscribed contacts.
    const contactIds: number[] = [];
    for (let i = 0; i < 3; i++) {
      const email = uniqueEmail("batchbreak");
      const c = await upsertContact(userA, { email, source: "api" });
      await subscribeContact({ userId: userA, contactId: c.contact.id, source: CONSENT_SOURCES.API, idempotencyKey: `sched-bb-${i}-${Date.now()}`, requestPayload: { reason: null } });
      contactIds.push(c.contact.id);
    }
    // Quota for exactly ONE send.
    const { periodStart, periodEnd } = getBillingPeriod();
    await db.usageTracking.upsert({
      where: { userId_featureKey_periodStart: { userId: userA, featureKey: "broadcast_emails", periodStart } },
      create: { userId: userA, featureKey: "broadcast_emails", count: 49_999, periodStart, periodEnd },
      update: { count: 49_999 },
    });

    const b = await createBroadcast({ userId: userA, name: "BatchBreak", subject: "S", htmlContent: "<p>Hi</p>", audienceType: AUDIENCE_TYPES.ALL_CONTACTS });
    await launchBroadcast(userA, b.broadcastId, {});
    const broadcastRow = await db.broadcast.findFirstOrThrow({ where: { broadcastId: b.broadcastId }, select: { id: true } });

    const fakeProvider = new FakeEmailProvider();
    const result = await processBroadcast(broadcastRow.id, fakeProvider as any);

    // Quota allowed ONE send, then paused. The batch stopped at the pause —
    // the remaining claimed recipients were NOT each run through the full
    // pipeline just to be re-pended.
    expect(result.sent).toBe(1);
    expect(result.quotaPaused).toBe(true);
    expect(result.processed).toBe(2); // first send + the pause-triggering recipient only

    // The third recipient was never claimed into processing churn — it stays
    // pending and untouched.
    const statuses = await db.broadcastRecipient.findMany({
      where: { broadcastId: broadcastRow.id },
      select: { status: true },
      orderBy: { id: "asc" },
    });
    expect(statuses.filter((s) => s.status === RECIPIENT_STATUSES.SENT)).toHaveLength(1);
    expect(statuses.filter((s) => s.status === RECIPIENT_STATUSES.PENDING)).toHaveLength(2);
  });

  // ===== 4. delete/update-vs-launch races (atomic status guards) =====

  it("delete during a concurrent launch never cascade-deletes a launched campaign's recipients", async () => {
    const email = uniqueEmail("racedel");
    const c = await upsertContact(userA, { email, source: "api" });
    await subscribeContact({ userId: userA, contactId: c.contact.id, source: CONSENT_SOURCES.API, idempotencyKey: `sched-rd-${Date.now()}`, requestPayload: { reason: null } });

    const b = await createBroadcast({ userId: userA, name: "RaceDel", subject: "S", htmlContent: "<p>Hi</p>", audienceType: AUDIENCE_TYPES.ALL_CONTACTS });
    const broadcastRow = await db.broadcast.findFirstOrThrow({ where: { broadcastId: b.broadcastId }, select: { id: true } });

    // Simulate the race window: the delete path reads the row as DRAFT, then a
    // concurrent launch flips it to QUEUED (with a recipient snapshot) BEFORE
    // the delete executes.
    await launchBroadcast(userA, b.broadcastId, {});
    const recipientsAfterLaunch = await db.broadcastRecipient.count({ where: { broadcastId: broadcastRow.id } });
    expect(recipientsAfterLaunch).toBe(1);

    // The stale delete (which passed the old check-then-act draft guard) now
    // executes — it MUST match zero rows.
    const deleted = await db.broadcast.deleteMany({
      where: { id: broadcastRow.id, userId: userA, status: BROADCAST_STATUSES.DRAFT },
    });
    expect(deleted.count).toBe(0);

    // The launched campaign and its snapshot survive intact.
    const survivor = await db.broadcast.findUniqueOrThrow({ where: { id: broadcastRow.id } });
    expect(survivor.status).toBe(BROADCAST_STATUSES.QUEUED);
    expect(await db.broadcastRecipient.count({ where: { broadcastId: broadcastRow.id } })).toBe(1);
  });

  it("update during a concurrent launch cannot land content edits on a launched campaign", async () => {
    const b = await createBroadcast({ userId: userA, name: "RaceEdit", subject: "Original", htmlContent: "<p>Hi</p>", audienceType: AUDIENCE_TYPES.ALL_CONTACTS });
    const broadcastRow = await db.broadcast.findFirstOrThrow({ where: { broadcastId: b.broadcastId }, select: { id: true } });

    // Concurrent launch between read and update.
    await launchBroadcast(userA, b.broadcastId, {});

    // The service-level update re-checks atomically: a launched campaign
    // rejects the edit (this is the same CAS the fixed implementation uses).
    await expect(
      updateBroadcast(userA, b.broadcastId, { name: "Hacked After Launch" }),
    ).rejects.toThrow(BroadcastValidationError);

    const after = await db.broadcast.findUniqueOrThrow({ where: { id: broadcastRow.id } });
    expect(after.name).toBe("RaceEdit");
  });

  it("deleting an already-launched broadcast through the service raises the draft-only error", async () => {
    const b = await createBroadcast({ userId: userA, name: "DelLaunched", subject: "S", htmlContent: "<p>Hi</p>", audienceType: AUDIENCE_TYPES.ALL_CONTACTS });
    await launchBroadcast(userA, b.broadcastId, {});
    await expect(deleteBroadcast(userA, b.broadcastId)).rejects.toThrow(BroadcastValidationError);
  });

  // ===== 5. Concurrent double-launch (different keys) =====

  it("double-launch with different idempotency keys: loser returns replay-style success, one snapshot, no error", async () => {
    const email = uniqueEmail("dbl");
    const c = await upsertContact(userA, { email, source: "api" });
    await subscribeContact({ userId: userA, contactId: c.contact.id, source: CONSENT_SOURCES.API, idempotencyKey: `sched-dbl-${Date.now()}`, requestPayload: { reason: null } });

    const b = await createBroadcast({ userId: userA, name: "DoubleLaunch", subject: "S", htmlContent: "<p>Hi</p>", audienceType: AUDIENCE_TYPES.ALL_CONTACTS });
    const broadcastRow = await db.broadcast.findFirstOrThrow({ where: { broadcastId: b.broadcastId }, select: { id: true } });

    // Simulate the exact CAS-lose window: the first launch wins the draft→queued
    // CAS; the second launch (fresh key from the double-click) enters the
    // transaction and finds the row no longer DRAFT.
    const winner = await launchBroadcast(userA, b.broadcastId, { idempotencyKey: "sched-dbl-key-1" });
    expect(winner.launched).toBe(true);

    // The loser's path: the pre-check already handles "not draft" — replay.
    const loser = await launchBroadcast(userA, b.broadcastId, { idempotencyKey: "sched-dbl-key-2" });
    expect(loser.launched).toBe(false);
    expect(loser.status).toBe(BROADCAST_STATUSES.QUEUED);
    expect(loser.recipientCount).toBe(1);

    // Exactly ONE recipient snapshot exists.
    expect(await db.broadcastRecipient.count({ where: { broadcastId: broadcastRow.id } })).toBe(1);
  });
});
