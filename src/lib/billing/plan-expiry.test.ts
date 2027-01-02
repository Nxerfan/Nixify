import { describe, it, expect, beforeEach, vi } from "vitest";

/**
 * PLAN EXPIRY lazy enforcement regression tests (audit fix).
 *
 * A confirmed card-to-card payment now applies `User.planExpiresAt` (30d
 * monthly / 365d yearly). Without enforcement a monthly buyer kept the plan
 * forever. Both resolution points enforce the term lazily — no cron needed:
 *
 *   - getUserPlan (entitlements engine): every canAccess/checkUsage/peekUsage
 *     call resolves the EFFECTIVE plan and downgrades expired paid plans
 *     atomically (guarded so a concurrent legitimate plan change is never
 *     clobbered).
 *   - getAuthenticatedUser (session auth): every session-authenticated route
 *     observes the effective plan.
 *
 * Pure unit tests with a mocked db — they run in the generic CI job.
 */

const userRow = vi.hoisted(() => ({
  id: 42,
  email: "buyer@example.com",
  passwordHash: "x",
  emailVerified: true,
  profileCompleted: true,
  plan: "PRO",
  planExpiresAt: null as Date | null,
  fullName: null,
  phoneNumber: null,
  createdAt: new Date(),
  trialStartedAt: null,
  trialExpiresAt: null,
  lockedReason: null,
  lockedUntil: null,
  lockedAt: null,
  preferredLocale: "en",
  sessionVersion: 0,
}));

const updateManyCalls = vi.hoisted(() => [] as Array<Record<string, unknown>>);

// RE-AUDIT round 2 (no-sid sunset): the session minted below MUST carry a sid
// backed by a live UserSession row — sid-less tokens are rejected by
// verifySession (sunset), so the pre-sid mock shape can no longer authenticate.
const SID = vi.hoisted(() => "test-sid-plan-expiry-0123456789");

vi.mock("@/lib/db", () => ({
  db: {
    user: {
      findUnique: vi.fn(async () => ({ ...userRow })),
      // L12 (deep audit): getAuthenticatedUser's throttled lastActiveAt
      // refresh writes through user.update — the mock must accept it.
      update: vi.fn(async () => ({ id: 1 })),
      updateMany: vi.fn(async (args: Record<string, unknown>) => {
        updateManyCalls.push(args);
        return { count: 1 };
      }),
    },
    userSession: {
      // RE-AUDIT round 2: the sid row is authoritative for every session.
      findUnique: vi.fn(async () => ({
        sid: SID,
        userId: 42,
        revokedAt: null,
        lastSeenAt: new Date(), // fresh — idle window open
      })),
      update: vi.fn(async () => ({ id: 1 })),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
  },
}));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({ get: () => undefined })),
}));

import { getUserPlan } from "@/lib/entitlements/engine";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { signSession } from "@/lib/auth/jwt";
import { db } from "@/lib/db";

const JWT_SECRET = "ci-vitest-jwt-secret-a1b2c3d4e5f6-not-for-production";

describe("getUserPlan — lazy expiry enforcement", () => {
  beforeEach(() => {
    userRow.plan = "PRO";
    userRow.planExpiresAt = null;
    updateManyCalls.length = 0;
    (db.user.updateMany as ReturnType<typeof vi.fn>).mockClear();
    (db.user.findUnique as ReturnType<typeof vi.fn>).mockClear();
    process.env.JWT_SECRET = JWT_SECRET;
    vi.stubEnv("NODE_ENV", "test");
  });

  it("an UNEXPIRED paid plan is returned as-is", async () => {
    userRow.plan = "PRO";
    userRow.planExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // tomorrow
    expect(await getUserPlan(42)).toBe("PRO");
  });

  it("a plan with NO term never expires (manual grants keep working)", async () => {
    userRow.plan = "MAX";
    userRow.planExpiresAt = null;
    expect(await getUserPlan(42)).toBe("MAX");
    expect(updateManyCalls).toHaveLength(0);
  });

  it("an EXPIRED paid plan resolves as FREE and is downgraded atomically", async () => {
    userRow.plan = "PRO";
    userRow.planExpiresAt = new Date(Date.now() - 60_000); // a minute ago
    expect(await getUserPlan(42)).toBe("FREE");
    expect(updateManyCalls).toHaveLength(1);
    const call = updateManyCalls[0];
    // Guarded downgrade: WHERE still holds the stale state (never clobbers a
    // concurrent legitimate plan change).
    expect(call.where).toEqual({ id: 42, plan: "PRO", planExpiresAt: userRow.planExpiresAt });
    expect(call.data).toEqual({ plan: "FREE", planExpiresAt: null });
  });

  it("FREE never triggers a downgrade write", async () => {
    userRow.plan = "FREE";
    userRow.planExpiresAt = new Date(Date.now() - 60_000); // stale term on FREE
    expect(await getUserPlan(42)).toBe("FREE");
    expect(updateManyCalls).toHaveLength(0);
  });
});

describe("getAuthenticatedUser — session sees the effective plan", () => {
  beforeEach(async () => {
    userRow.plan = "PRO";
    userRow.planExpiresAt = null;
    updateManyCalls.length = 0;
    (db.user.updateMany as ReturnType<typeof vi.fn>).mockClear();
    (db.user.findUnique as ReturnType<typeof vi.fn>).mockClear();
    process.env.JWT_SECRET = JWT_SECRET;
    vi.stubEnv("NODE_ENV", "test");
    // Inject a valid session cookie value for user 42 (version 0).
    // RE-AUDIT round 2: the token carries a sid AND a live UserSession row
    // exists in the mock — sid-less tokens are sunset (rejected).
    const token = await signSession({
      sub: "42",
      email: userRow.email,
      emailVerified: true,
      sessionVersion: 0,
      sid: SID,
    });
    const { cookies } = await import("next/headers");
    (cookies as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      get: () => ({ value: token }),
    });
  });

  it("an expired paid plan is downgraded and surfaced as FREE to the route", async () => {
    userRow.plan = "PRO";
    userRow.planExpiresAt = new Date(Date.now() - 1000);
    const user = await getAuthenticatedUser();
    expect(user).not.toBeNull();
    expect(user!.plan).toBe("FREE");
    expect(user!.planExpiresAt).toBeNull();
    expect(updateManyCalls).toHaveLength(1);
  });

  it("an active paid plan passes through unchanged", async () => {
    userRow.plan = "MAX";
    userRow.planExpiresAt = new Date(Date.now() + 60_000);
    const user = await getAuthenticatedUser();
    expect(user!.plan).toBe("MAX");
    expect(updateManyCalls).toHaveLength(0);
  });

  it("the downgrade is guarded (concurrent plan change is not clobbered)", async () => {
    userRow.plan = "PRO";
    userRow.planExpiresAt = new Date(Date.now() - 1000);
    await getAuthenticatedUser();
    expect(updateManyCalls[0].where).toMatchObject({ id: 42, plan: "PRO" });
    expect(db.user.updateMany).toHaveBeenCalledTimes(1);
  });
});
