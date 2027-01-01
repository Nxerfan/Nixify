import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { db } from "@/lib/db";
import { hashPassword } from "@/lib/auth/password";
import { adminSetUserPlan, isPaidTermActive } from "@/lib/billing/admin-plan";

/**
 * H16 (deep audit) — admin plan grant/revoke with an audit trail.
 *
 * Paid plans on this deployment are granted manually by the operator. This
 * pins the REAL upgrade path: an accountable admin API that persists WHO
 * changed the plan, WHEN, and WHY — and clears the term on revocation.
 *
 * GATED — RUN_BILLING_INTEGRATION=1 + TEST_DATABASE_URL (CI billing job).
 */

const RUN = process.env.RUN_BILLING_INTEGRATION === "1";

describe.skipIf(!RUN)("Admin plan grant/revoke — audit trail (H16)", () => {
  const userIds: number[] = [];
  const adminIds: number[] = [];

  /** The audit FK requires a REAL AdminUser row (same rule as review audit). */
  async function makeAdmin(prefix: string): Promise<number> {
    const { hashPassword } = await import("@/lib/auth/password");
    const a = await db.adminUser.create({
      data: {
        email: `h16-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@nixify-test.com`,
        passwordHash: await hashPassword("testpass123"),
      },
    });
    adminIds.push(a.id);
    return a.id;
  }

  async function makeUser(prefix: string, plan: string = "FREE"): Promise<number> {
    const u = await db.user.create({
      data: {
        email: `h16-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true,
        plan,
      },
    });
    userIds.push(u.id);
    return u.id;
  }

  beforeAll(async () => {
    await db.$queryRaw`SELECT 1`;
    const old = (await db.user.findMany({
      where: { email: { contains: "h16-" } },
      select: { id: true },
    })).map((u) => u.id);
    if (old.length > 0) await db.user.deleteMany({ where: { id: { in: old } } });
    await db.adminUser.deleteMany({ where: { email: { contains: "h16-" } } });
  });

  afterAll(async () => {
    if (userIds.length > 0) {
      await db.user.deleteMany({ where: { id: { in: userIds } } });
    }
    if (adminIds.length > 0) {
      await db.adminUser.deleteMany({ where: { id: { in: adminIds } } });
    }
    await db.$disconnect();
  });

  it("grants PRO monthly with the 30-day term and a persisted audit trail (who/when/why)", async () => {
    const userId = await makeUser("grant");
    const adminId = await makeAdmin("grant");
    const res = await adminSetUserPlan(adminId, userId, {
      plan: "PRO",
      interval: "monthly",
      reason: "Operator received bank transfer — invoice #42",
    });
    expect(res.ok).toBe(true);
    expect(res.user!.plan).toBe("PRO");
    const term = new Date(res.user!.planExpiresAt!).getTime() - Date.now();
    expect(term).toBeGreaterThan(29 * 24 * 60 * 60 * 1000);
    expect(term).toBeLessThan(31 * 24 * 60 * 60 * 1000);
    // The audit trail: WHO, WHEN, WHY — persisted ON the user row.
    const row = await db.user.findUnique({ where: { id: userId } });
    expect(row!.planChangedByAdminId).toBe(adminId);
    expect(row!.planChangedAt).toBeInstanceOf(Date);
    expect(row!.planChangeReason).toContain("invoice #42");
  });

  it("grants MAX yearly with the 365-day term", async () => {
    const userId = await makeUser("max");
    const adminId = await makeAdmin("max");
    const res = await adminSetUserPlan(adminId, userId, {
      plan: "MAX",
      interval: "yearly",
      reason: "Annual operator agreement",
    });
    expect(res.ok).toBe(true);
    expect(res.user!.plan).toBe("MAX");
    const term = new Date(res.user!.planExpiresAt!).getTime() - Date.now();
    expect(term).toBeGreaterThan(364 * 24 * 60 * 60 * 1000);
    expect(term).toBeLessThan(366 * 24 * 60 * 60 * 1000);
  });

  it("a FREE grant REVOKES the paid plan and clears the expiry (audit retained)", async () => {
    const userId = await makeUser("revoke", "PRO");
    await db.user.update({
      where: { id: userId },
      data: { planExpiresAt: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000) },
    });
    const adminId = await makeAdmin("revoke");
    const res = await adminSetUserPlan(adminId, userId, {
      plan: "FREE",
      reason: "Chargeback received — access revoked",
    });
    expect(res.ok).toBe(true);
    expect(res.user!.plan).toBe("FREE");
    expect(res.user!.planExpiresAt).toBeNull();
    const row = await db.user.findUnique({ where: { id: userId } });
    expect(row!.planExpiresAt).toBeNull();
    expect(row!.planChangedByAdminId).toBe(adminId);
    expect(row!.planChangeReason).toContain("Chargeback");
  });

  it("refuses invalid plans, paid grants without an interval, and too-short reasons (no write)", async () => {
    const userId = await makeUser("invalid", "FREE");
    const before = await db.user.findUnique({ where: { id: userId } });
    const adminId = await makeAdmin("invalid");
    const badPlan = await adminSetUserPlan(adminId, userId, {
      plan: "TEAM" as never,
      interval: "monthly",
      reason: "valid reason here",
    });
    expect(badPlan.ok).toBe(false);
    expect(badPlan.error).toBe("invalid_plan");
    const noInterval = await adminSetUserPlan(adminId, userId, {
      plan: "PRO",
      reason: "valid reason here",
    });
    expect(noInterval.ok).toBe(false);
    expect(noInterval.error).toBe("invalid_interval");
    const shortReason = await adminSetUserPlan(adminId, userId, {
      plan: "PRO",
      interval: "monthly",
      reason: "abc",
    });
    expect(shortReason.ok).toBe(false);
    expect(shortReason.error).toBe("invalid_reason");
    // Nothing was written.
    const after = await db.user.findUnique({ where: { id: userId } });
    expect(after!.plan).toBe(before!.plan);
    expect(after!.planChangedByAdminId).toBeNull();
  });

  it("unknown user → not_found", async () => {
    const adminId = await makeAdmin("notfound");
    const res = await adminSetUserPlan(adminId, 999_999_999, {
      plan: "PRO",
      interval: "monthly",
      reason: "valid reason here",
    });
    expect(res.ok).toBe(false);
    expect(res.error).toBe("not_found");
  });

  it("isPaidTermActive mirrors the lazy-expiry semantics", () => {
    expect(isPaidTermActive(new Date(Date.now() + 60_000))).toBe(true);
    expect(isPaidTermActive(new Date(Date.now() - 60_000))).toBe(false);
    expect(isPaidTermActive(null)).toBe(false);
  });
});
