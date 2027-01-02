import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * CORRECTION (audit item 2b — plan-read fail-closed) — regression tests.
 *
 * The defect: getUserPlan wrapped its DB read in a catch that returned
 * "FREE". A DATABASE OUTAGE was therefore indistinguishable from a genuine
 * FREE plan: paid users silently lost their paid features (treated as FREE =
 * most restrictive) while every gate reported a plausible answer — the
 * outage was masked as a commercial state. A DB failure is not a plan value.
 *
 * REQUIRED contract (pinned here):
 *   - getUserPlan RETHROWS on DB failure (the sentinel is the thrown error),
 *   - canAccess translates it to { allowed: false, reason: "db_error" } —
 *     consumers surface the truthful 503/db_error path (never a FREE-allow),
 *   - checkUsage translates it to the same db_error shape,
 *   - a user row that does not EXIST remains a legitimate FREE resolution
 *     (deleted account ≠ outage).
 */

vi.mock("@/lib/db", () => ({
  db: {
    user: {
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
    usageTracking: {
      findUnique: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}));

vi.mock("@/lib/ratelimit", () => ({
  rateLimit: vi.fn(),
}));

import { db } from "@/lib/db";
import { getUserPlan, canAccess, checkUsage } from "@/lib/entitlements/engine";

describe("getUserPlan — DB failure is fail-closed, never a silent FREE", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("getUserPlan RETHROWS on a DB read failure (pre-fix: returned 'FREE')", async () => {
    vi.mocked(db.user.findUnique).mockRejectedValue(new Error("connection refused"));
    await expect(getUserPlan(42)).rejects.toThrow("connection refused");
  });

  it("canAccess reports reason 'db_error' — NOT allowed:false-as-FREE-allow semantics without the outage signal", async () => {
    vi.mocked(db.user.findUnique).mockRejectedValue(new Error("connection refused"));
    const res = await canAccess(42, "contacts");
    expect(res.allowed).toBe(false);
    expect(res.reason).toBe("db_error");
  });

  it("checkUsage reports reason 'db_error' (the F-B2 outage shape)", async () => {
    vi.mocked(db.user.findUnique).mockRejectedValue(new Error("connection refused"));
    const res = await checkUsage(42, "otp_emails");
    expect(res.allowed).toBe(false);
    expect(res.reason).toBe("db_error");
  });

  it("a NON-EXISTENT user row is still a legitimate FREE (not an outage signal)", async () => {
    vi.mocked(db.user.findUnique).mockResolvedValue(null);
    expect(await getUserPlan(999999)).toBe("FREE");
    const res = await canAccess(999999, "contacts");
    // Legitimate FREE read: denied by plan config, NOT by db_error.
    expect(res.plan).toBe("FREE");
    expect(res.reason).toBeUndefined();
  });

  it("lazy expiry still applies on a healthy read (paid plan past its term → FREE)", async () => {
    vi.mocked(db.user.findUnique).mockResolvedValue({
      plan: "PRO",
      planExpiresAt: new Date(Date.now() - 1000),
    } as never);
    vi.mocked(db.user.updateMany).mockResolvedValue({ count: 1 } as any);
    expect(await getUserPlan(42)).toBe("FREE");
    expect(db.user.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { plan: "FREE", planExpiresAt: null } }),
    );
  });
});
