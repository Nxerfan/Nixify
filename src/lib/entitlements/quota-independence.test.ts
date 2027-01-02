import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { db } from "@/lib/db";
import { checkUsage, peekUsage, canAccess } from "@/lib/entitlements/engine";
import { FEATURE_KEYS } from "@/lib/entitlements/config";
import { hashPassword } from "@/lib/auth/password";

/**
 * Quota independence regression tests.
 *
 * Proves that OTP_EMAILS and MESSAGING_EMAILS are completely independent.
 * Consuming one must NEVER consume the other.
 *
 * Also proves that access-only feature keys (CONTACTS, AUTOMATIONS, etc.) are
 * NOT consumed as monthly usage — they use canAccess(), not checkUsage().
 *
 * These tests require a working database connection. If the DB isn't
 * reachable, the suite is SKIPPED — vitest reports each test as `skipped`,
 * NOT as failed.
 */

const SKIP = !process.env.DATABASE_URL || process.env.DATABASE_URL.includes("file:");

describe.skipIf(SKIP)("Quota Independence Tests", () => {
  let userId: number;

  beforeAll(async () => {
    // Clean up any previous test data
    await db.usageTracking.deleteMany({
      where: { featureKey: { in: ["otp_emails", "messaging_emails"] } },
    });

    // Create a test user with PRO plan (has access to both features)
    const user = await db.user.create({
      data: {
        email: "quota-test@nixify-test.com",
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true,
        plan: "PRO",
      },
    });
    userId = user.id;
  });

  afterAll(async () => {
    // Clean up
    if (userId) {
      await db.usageTracking.deleteMany({
        where: { userId, featureKey: { in: ["otp_emails", "messaging_emails"] } },
      });
      await db.user.delete({ where: { id: userId } }).catch(() => {});
    }
    await db.$disconnect();
  });

  it("consuming OTP_EMAILS does NOT change MESSAGING_EMAILS usage", async () => {
    // Snapshot both before
    const otpBefore = await peekUsage(userId, FEATURE_KEYS.OTP_EMAILS);
    const messagingBefore = await peekUsage(userId, FEATURE_KEYS.MESSAGING_EMAILS);

    // Consume one OTP_EMAILS unit
    const result = await checkUsage(userId, FEATURE_KEYS.OTP_EMAILS);
    expect(result.allowed).toBe(true);

    // Snapshot both after
    const otpAfter = await peekUsage(userId, FEATURE_KEYS.OTP_EMAILS);
    const messagingAfter = await peekUsage(userId, FEATURE_KEYS.MESSAGING_EMAILS);

    // OTP usage increased by 1
    expect(otpAfter.used).toBe(otpBefore.used + 1);

    // Messaging usage is UNCHANGED
    expect(messagingAfter.used).toBe(messagingBefore.used);
  });

  it("consuming MESSAGING_EMAILS does NOT change OTP_EMAILS usage", async () => {
    // Snapshot both before
    const otpBefore = await peekUsage(userId, FEATURE_KEYS.OTP_EMAILS);
    const messagingBefore = await peekUsage(userId, FEATURE_KEYS.MESSAGING_EMAILS);

    // Consume one MESSAGING_EMAILS unit
    const result = await checkUsage(userId, FEATURE_KEYS.MESSAGING_EMAILS);
    expect(result.allowed).toBe(true);

    // Snapshot both after
    const otpAfter = await peekUsage(userId, FEATURE_KEYS.OTP_EMAILS);
    const messagingAfter = await peekUsage(userId, FEATURE_KEYS.MESSAGING_EMAILS);

    // Messaging usage increased by 1
    expect(messagingAfter.used).toBe(messagingBefore.used + 1);

    // OTP usage is UNCHANGED
    expect(otpAfter.used).toBe(otpBefore.used);
  });

  it("there is no shared total_email_usage counter", async () => {
    // Verify that "total_email_usage" does NOT exist as a feature key
    const allKeys = Object.values(FEATURE_KEYS);
    expect(allKeys).not.toContain("total_email_usage");

    // Verify that consuming OTP_EMAILS creates a row with featureKey="otp_emails"
    // and consuming MESSAGING_EMAILS creates a row with featureKey="messaging_emails"
    // — they are separate rows, not a shared counter.
    const otpRows = await db.usageTracking.findMany({
      where: { userId, featureKey: "otp_emails" },
    });
    const messagingRows = await db.usageTracking.findMany({
      where: { userId, featureKey: "messaging_emails" },
    });

    expect(otpRows.length).toBeGreaterThan(0);
    expect(messagingRows.length).toBeGreaterThan(0);

    // They must be different rows (different featureKey values)
    const otpFeatureKey = otpRows[0].featureKey;
    const messagingFeatureKey = messagingRows[0].featureKey;
    expect(otpFeatureKey).toBe("otp_emails");
    expect(messagingFeatureKey).toBe("messaging_emails");
    expect(otpFeatureKey).not.toBe(messagingFeatureKey);
  });

  it("messaging access comes from canAccess, not user.plan string", async () => {
    // The usage endpoint must NOT check user.plan === "FREE" or user.plan !== "FREE".
    // It must call canAccess(userId, FEATURE_KEYS.MESSAGING_EMAILS).
    // This test verifies the entitlement engine returns the correct access result.
    const access = await canAccess(userId, FEATURE_KEYS.MESSAGING_EMAILS);
    // userId is a PRO user — MESSAGING_EMAILS has access: true on PRO
    expect(access.allowed).toBe(true);
    expect(access.plan).toBe("PRO");

    // If we had a FREE user, access would be false:
    // const freeAccess = await canAccess(freeUserId, FEATURE_KEYS.MESSAGING_EMAILS);
    // expect(freeAccess.allowed).toBe(false);
  });

  it("access-only feature keys do NOT create UsageTracking rows when accessed", async () => {
    // canAccess() is read-only — it does NOT consume quota or create UsageTracking rows.
    // This proves CONTACTS, AUTOMATIONS, GROUPS etc. are NOT treated as monthly usage.
    const beforeCount = await db.usageTracking.count({
      where: { userId, featureKey: "contacts" },
    });

    await canAccess(userId, FEATURE_KEYS.CONTACTS);

    const afterCount = await db.usageTracking.count({
      where: { userId, featureKey: "contacts" },
    });

    // No UsageTracking row was created — canAccess is read-only
    expect(afterCount).toBe(beforeCount);
    expect(afterCount).toBe(0); // No rows at all for access-only keys
  });

  // ─── STRICT-RECHECK ITEM 22 — refundUsage (precise deduct-refund) ────────

  it("refundUsage returns exactly one consumed unit", async () => {
    const { refundUsage } = await import("@/lib/entitlements/engine");
    const before = await peekUsage(userId, FEATURE_KEYS.MESSAGING_EMAILS);

    const consumed = await checkUsage(userId, FEATURE_KEYS.MESSAGING_EMAILS);
    expect(consumed.allowed).toBe(true);
    const mid = await peekUsage(userId, FEATURE_KEYS.MESSAGING_EMAILS);
    expect(mid.used).toBe(before.used + 1);

    const refunded = await refundUsage(userId, FEATURE_KEYS.MESSAGING_EMAILS);
    expect(refunded).toBe(true);
    const after = await peekUsage(userId, FEATURE_KEYS.MESSAGING_EMAILS);
    expect(after.used).toBe(before.used); // exactly back to baseline
  });

  it("refundUsage can NEVER push the count negative (guarded floor)", async () => {
    const { refundUsage } = await import("@/lib/entitlements/engine");
    // Force the current-period row to 0 consumed, then attempt a refund.
    const now = new Date();
    // Re-audit F-B3 — mirror the engine's UTC billing period exactly.
    const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    await db.usageTracking.upsert({
      where: { userId_featureKey_periodStart: { userId, featureKey: "otp_emails", periodStart } },
      create: { userId, featureKey: "otp_emails", count: 0, periodStart, periodEnd: new Date(now.getFullYear(), now.getMonth() + 1, 1) },
      update: { count: 0 },
    });
    const refunded = await refundUsage(userId, FEATURE_KEYS.OTP_EMAILS);
    expect(refunded).toBe(false); // nothing consumed this period — no-op
    const row = await db.usageTracking.findUnique({
      where: { userId_featureKey_periodStart: { userId, featureKey: "otp_emails", periodStart } },
    });
    expect(row!.count).toBe(0); // floor held — no negative count
  });

  it("refundUsage only touches its own featureKey (refund isolation)", async () => {
    const { refundUsage } = await import("@/lib/entitlements/engine");
    const otpBefore = await peekUsage(userId, FEATURE_KEYS.OTP_EMAILS);
    const msgBefore = await peekUsage(userId, FEATURE_KEYS.MESSAGING_EMAILS);

    // Consume + refund OTP_EMAILS; MESSAGING_EMAILS must be untouched.
    await checkUsage(userId, FEATURE_KEYS.OTP_EMAILS);
    await refundUsage(userId, FEATURE_KEYS.OTP_EMAILS);

    const otpAfter = await peekUsage(userId, FEATURE_KEYS.OTP_EMAILS);
    const msgAfter = await peekUsage(userId, FEATURE_KEYS.MESSAGING_EMAILS);
    expect(otpAfter.used).toBe(otpBefore.used);
    expect(msgAfter.used).toBe(msgBefore.used);
  });

  it("refundUsage for a feature with NO usage row is a safe no-op", async () => {
    const { refundUsage } = await import("@/lib/entitlements/engine");
    // Broadcast emails: nothing consumed in this suite — no row exists.
    const refunded = await refundUsage(userId, FEATURE_KEYS.BROADCAST_EMAILS);
    expect(refunded).toBe(false);
  });
});

describe.skipIf(SKIP)("Unlimited-plan usage IS counted (re-audit — quota truth on MAX)", () => {
  let maxUserId: number;

  beforeAll(async () => {
    // MAX plan: OTP_EMAILS quota === Infinity — the old engine returned
    // before ANY write, so a MAX account's usage was never measured and
    // peekUsage always reported used: 0.
    const user = await db.user.create({
      data: {
        email: "quota-max-usage-test@nixify-test.com",
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true,
        plan: "MAX",
      },
    });
    maxUserId = user.id;
    await db.usageTracking.deleteMany({
      where: { userId: maxUserId, featureKey: "otp_emails" },
    });
  });

  afterAll(async () => {
    if (maxUserId) {
      await db.usageTracking.deleteMany({
        where: { userId: maxUserId, featureKey: "otp_emails" },
      });
      await db.user.delete({ where: { id: maxUserId } }).catch(() => {});
    }
    await db.$disconnect();
  });

  it("checkUsage on an unlimited plan still increments the usage row (never DENIED, never UNMEASURED)", async () => {
    const first = await checkUsage(maxUserId, FEATURE_KEYS.OTP_EMAILS);
    expect(first.allowed).toBe(true); // unlimited = never denied
    expect(first.remaining).toBe("unlimited");

    await checkUsage(maxUserId, FEATURE_KEYS.OTP_EMAILS);
    await checkUsage(maxUserId, FEATURE_KEYS.OTP_EMAILS);

    // DB truth: three real consumptions recorded for the billing period.
    const now = new Date();
    const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const row = await db.usageTracking.findUnique({
      where: {
        userId_featureKey_periodStart: {
          userId: maxUserId,
          featureKey: "otp_emails",
          periodStart,
        },
      },
    });
    expect(row).not.toBeNull();
    expect(row!.count).toBe(3);
  });

  it("peekUsage reports the REAL used count on an unlimited plan (the old code hard-coded used: 0)", async () => {
    const peek = await peekUsage(maxUserId, FEATURE_KEYS.OTP_EMAILS);
    expect(peek.quota).toBe("unlimited");
    expect(peek.remaining).toBe("unlimited");
    expect(peek.used).toBeGreaterThanOrEqual(3); // the consumptions above
  });
});

describe.skipIf(SKIP)("Concurrent first use — P2002 savepoint race (DB proof)", () => {
  // Re-audit F-B1 follow-up: the find-or-create P2002 handling inside the
  // interactive transaction had NO database-level proof. This test fires
  // TRULY concurrent first consumptions against a real Postgres so the
  // unique-constraint race (both transactions see no row → both create →
  // the loser must catch P2002, re-read, and fall through to the guarded
  // increment) is exercised against the real constraint, not a mock.
  let freshUserId: number;

  beforeAll(async () => {
    const user = await db.user.create({
      data: {
        email: "quota-p2002-race-test@nixify-test.com",
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true,
        plan: "PRO",
      },
    });
    freshUserId = user.id;
    await db.usageTracking.deleteMany({
      where: { userId: freshUserId, featureKey: "messaging_emails" },
    });
  });

  afterAll(async () => {
    if (freshUserId) {
      await db.usageTracking.deleteMany({
        where: { userId: freshUserId, featureKey: "messaging_emails" },
      });
      await db.user.delete({ where: { id: freshUserId } }).catch(() => {});
    }
    await db.$disconnect();
  });

  it("N concurrent first consumeQuota calls on a fresh (user, feature): ALL succeed, exactly one row, no spurious db_error", async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        checkUsage(freshUserId, FEATURE_KEYS.MESSAGING_EMAILS),
      ),
    );

    // No spurious "db_error" denial for a legitimate first use.
    const dbErrors = results.filter((r) => r.reason === "db_error");
    expect(dbErrors).toHaveLength(0);

    // Every concurrent caller was admitted (quota 10_000 ≫ 6) and consumed.
    const allowed = results.filter((r) => r.allowed);
    expect(allowed).toHaveLength(6);

    // DB truth: EXACTLY ONE usage row for the period, count === 6.
    const now = new Date();
    const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const rows = await db.usageTracking.findMany({
      where: { userId: freshUserId, featureKey: "messaging_emails" },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].count).toBe(6);
    expect(rows[0].periodStart.getTime()).toBe(periodStart.getTime());
  });
});

// ─── RE-AUDIT round 2: refund period-of-consumption + idempotency ledger ───
// (DB-backed: the ledger's unique-token claim, the P2002 race and the
// month-boundary attribution are exactly what mocks cannot prove)

describe.skipIf(SKIP)("refundUsage — period-of-consumption + idempotency ledger (DB)", () => {
  const EMAIL = "refund-ledger@test.com";
  let uid: number;
  const FEATURE = "messaging_emails";

  const periodOf = (at: Date) => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));

  beforeAll(async () => {
    const { db } = await import("@/lib/db");
    uid = (await db.user.create({ data: { email: EMAIL, passwordHash: "x" } })).id;
  });

  afterAll(async () => {
    const { db } = await import("@/lib/db");
    await db.refundLedger.deleteMany({ where: { userId: uid } });
    await db.usageTracking.deleteMany({ where: { userId: uid } });
    await db.user.deleteMany({ where: { id: uid } });
    await db.$disconnect();
  });

  beforeEach(async () => {
    const { db } = await import("@/lib/db");
    await db.refundLedger.deleteMany({ where: { userId: uid } });
    await db.usageTracking.deleteMany({ where: { userId: uid } });
  });

  it("a refund attributes to the period OF CONSUMPTION, not the period of the refund call", async () => {
    const { db } = await import("@/lib/db");
    const { refundUsage } = await import("@/lib/entitlements/engine");

    // Consumption happened LAST month (the month-boundary case: a unit
    // consumed 23:59 on the last day, refunded after the calendar rolled).
    const consumedAt = new Date();
    consumedAt.setUTCMonth(consumedAt.getUTCMonth() - 1, 15); // mid-previous-month
    const prevPeriod = periodOf(consumedAt);
    const currPeriod = periodOf(new Date());
    await db.usageTracking.create({
      data: { userId: uid, featureKey: FEATURE, count: 5, periodStart: prevPeriod, periodEnd: new Date(prevPeriod.getTime() + 31 * 24 * 3600 * 1000) },
    });
    // A current-period row exists too — the refund must NOT touch it.
    await db.usageTracking.create({
      data: { userId: uid, featureKey: FEATURE, count: 3, periodStart: currPeriod, periodEnd: new Date(currPeriod.getTime() + 31 * 24 * 3600 * 1000) },
    });

    const refunded = await refundUsage(uid, FEATURE, { consumedAt, refundToken: "t-period" });
    expect(refunded).toBe(true);

    const prev = await db.usageTracking.findUnique({ where: { userId_featureKey_periodStart: { userId: uid, featureKey: FEATURE, periodStart: prevPeriod } } });
    const curr = await db.usageTracking.findUnique({ where: { userId_featureKey_periodStart: { userId: uid, featureKey: FEATURE, periodStart: currPeriod } } });
    expect(prev!.count).toBe(4); // the OLD period's quota was given back
    expect(curr!.count).toBe(3); // the current period untouched
    // The ledger records the consumption period.
    const entry = await db.refundLedger.findUnique({ where: { token: "t-period" } });
    expect(entry!.periodStart.getTime()).toBe(prevPeriod.getTime());
  });

  it("the same refundToken refunds EXACTLY once (duplicate → truthful false, no second decrement)", async () => {
    const { db } = await import("@/lib/db");
    const { refundUsage } = await import("@/lib/entitlements/engine");
    const periodStart = periodOf(new Date());
    await db.usageTracking.create({
      data: { userId: uid, featureKey: FEATURE, count: 2, periodStart, periodEnd: new Date(periodStart.getTime() + 31 * 24 * 3600 * 1000) },
    });

    expect(await refundUsage(uid, FEATURE, { refundToken: "t-once" })).toBe(true);
    expect(await refundUsage(uid, FEATURE, { refundToken: "t-once" })).toBe(false);
    const row = await db.usageTracking.findUnique({ where: { userId_featureKey_periodStart: { userId: uid, featureKey: FEATURE, periodStart } } });
    expect(row!.count).toBe(1); // decremented once, not twice
  });

  it("CONCURRENT refunds with the same token: exactly one wins (unique-index claim, real Postgres)", async () => {
    const { db } = await import("@/lib/db");
    const { refundUsage } = await import("@/lib/entitlements/engine");
    const periodStart = periodOf(new Date());
    await db.usageTracking.create({
      data: { userId: uid, featureKey: FEATURE, count: 3, periodStart, periodEnd: new Date(periodStart.getTime() + 31 * 24 * 3600 * 1000) },
    });

    const results = await Promise.all([
      refundUsage(uid, FEATURE, { refundToken: "t-race" }),
      refundUsage(uid, FEATURE, { refundToken: "t-race" }),
      refundUsage(uid, FEATURE, { refundToken: "t-race" }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1); // exactly one refund
    const row = await db.usageTracking.findUnique({ where: { userId_featureKey_periodStart: { userId: uid, featureKey: FEATURE, periodStart } } });
    expect(row!.count).toBe(2); // one decrement total
  });

  it("a claimed token is RELEASED when the decrement finds nothing (corrected retry not blocked)", async () => {
    const { db } = await import("@/lib/db");
    const { refundUsage } = await import("@/lib/entitlements/engine");
    // No usage row at all → the refund cannot decrement.
    expect(await refundUsage(uid, FEATURE, { refundToken: "t-release" })).toBe(false);
    const claim = await db.refundLedger.findUnique({ where: { token: "t-release" } });
    expect(claim).toBeNull(); // released — a corrected retry (right consumedAt) can claim it again
  });

  it("no-token refunds keep the legacy guarded-decrement contract (no ledger rows)", async () => {
    const { db } = await import("@/lib/db");
    const { refundUsage } = await import("@/lib/entitlements/engine");
    const periodStart = periodOf(new Date());
    await db.usageTracking.create({
      data: { userId: uid, featureKey: FEATURE, count: 1, periodStart, periodEnd: new Date(periodStart.getTime() + 31 * 24 * 3600 * 1000) },
    });
    expect(await refundUsage(uid, FEATURE)).toBe(true);
    expect(await refundUsage(uid, FEATURE)).toBe(false); // guarded decrement: nothing left
    expect(await db.refundLedger.count({ where: { userId: uid } })).toBe(0);
  });
});
