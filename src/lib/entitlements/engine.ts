import { db } from "@/lib/db";
import { rateLimit } from "@/lib/ratelimit";
import {
  FEATURE_LIMITS,
  NEVER_GATED,
  PLAN_RANK,
  type Plan,
  type FeatureKey,
  type FeatureLimit,
} from "./config";

/**
 * Core entitlement engine — two entry points:
 *
 *   canAccess(userId, featureKey) → boolean
 *     Is this feature available AT ALL on the user's plan? (access-gated)
 *
 *   checkUsage(userId, featureKey) → { allowed, remaining, resetAt }
 *     For volume-gated features: checks monthly quota + per-minute rate.
 *     Atomically increments the usage counter (race-condition safe).
 *
 * Fail-closed: if the DB query fails, checkUsage returns { allowed: false }.
 * canAccess returns false on DB error for non-core features (fail-closed),
 * but true for NEVER_GATED features (fail-open for security — you can always
 * reset your password even if the DB is down).
 */

// ─── Types ─────────────────────────────────────────────────────────────────

export interface AccessResult {
  allowed: boolean;
  plan: Plan;
  reason?: string;
}

export interface UsageResult {
  allowed: boolean;
  remaining: number | "unlimited";
  resetAt: Date | null;
  plan: Plan;
  reason?: string;
}

// ─── Plan resolution ──────────────────────────────────────────────────────

/**
 * Resolve the user's plan, applying LAZY expiry enforcement.
 *
 * A paid plan applied by a card-to-card payment carries a term
 * (`User.planExpiresAt`). Past the term the effective plan is FREE. The
 * downgrade is performed here (guarded, atomic — only this exact stale state
 * is rewritten) so every entitlement decision (canAccess / checkUsage /
 * peekUsage) observes the term without needing a separate cron sweep.
 *
 * The guarded `updateMany` (WHERE plan + planExpiresAt still equal the read
 * values) means a concurrent legitimate plan change (new payment confirmed,
 * admin grant) is NEVER clobbered by a stale expiry sweep.
 */
export async function getUserPlan(userId: number): Promise<Plan> {
  try {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { plan: true, planExpiresAt: true },
    });
    if (!user) return "FREE";
    const plan = user.plan as Plan;
    if (plan !== "FREE" && plan !== "PRO" && plan !== "MAX") return "FREE";
    // Lazy expiry: a paid plan past its term is effectively FREE.
    if (plan !== "FREE" && user.planExpiresAt && user.planExpiresAt.getTime() <= Date.now()) {
      const expiredState = { plan: user.plan, planExpiresAt: user.planExpiresAt };
      await db.user.updateMany({
        where: { id: userId, ...expiredState },
        data: { plan: "FREE", planExpiresAt: null },
      });
      return "FREE";
    }
    return plan;
  } catch {
    return "FREE"; // Fail-open for plan resolution (treat as FREE = most restrictive paid feature access, but core features still work)
  }
}

// ─── Access-gated check (binary) ──────────────────────────────────────────

export async function canAccess(userId: number, featureKey: string): Promise<AccessResult> {
  // Core security features are never gated — always allow, even on DB error.
  if (NEVER_GATED.has(featureKey)) {
    return { allowed: true, plan: "FREE" };
  }

  try {
    const plan = await getUserPlan(userId);
    const limits = getLimits(featureKey, plan);

    if (!limits) {
      // Feature not in config — fail-closed (deny) for safety.
      return { allowed: false, plan, reason: "feature_not_configured" };
    }

    return { allowed: limits.access, plan };
  } catch {
    // DB error on a non-core feature — fail-closed.
    return { allowed: false, plan: "FREE", reason: "db_error" };
  }
}

/** Synchronous access check when you already know the plan. */
export function canAccessWithPlan(plan: Plan, featureKey: string): boolean {
  if (NEVER_GATED.has(featureKey)) return true;
  const limits = getLimits(featureKey, plan);
  return limits?.access ?? false;
}

// ─── Volume-gated check (quota + rate) ─────────────────────────────────────

export async function checkUsage(
  userId: number,
  featureKey: string,
): Promise<UsageResult> {
  // Core security features bypass all limits.
  if (NEVER_GATED.has(featureKey)) {
    return { allowed: true, remaining: "unlimited", resetAt: null, plan: "FREE" };
  }

  try {
    const plan = await getUserPlan(userId);
    const limits = getLimits(featureKey, plan);

    if (!limits) {
      return { allowed: false, remaining: 0, resetAt: null, plan, reason: "feature_not_configured" };
    }

    if (!limits.access) {
      return { allowed: false, remaining: 0, resetAt: null, plan, reason: "not_available_on_plan" };
    }

    // Check per-minute rate limit (uses existing atomic rateLimit from ratelimit.ts).
    if (limits.ratePerMin !== Infinity) {
      const rateResult = await rateLimit(
        `entitlement_rate:${featureKey}:${userId}`,
        limits.ratePerMin,
        60_000,
      );
      if (!rateResult.allowed) {
        return {
          allowed: false,
          remaining: 0,
          resetAt: new Date(Date.now() + rateResult.retryAfterSeconds * 1000),
          plan,
          reason: "rate_limited",
        };
      }
    }

    // Unlimited quota — allow immediately (no DB write needed).
    if (limits.quota === Infinity) {
      return { allowed: true, remaining: "unlimited", resetAt: null, plan };
    }

    // Finite quota — atomically increment and check.
    const result = await consumeQuota(userId, featureKey, limits.quota);

    return {
      allowed: result.allowed,
      remaining: result.remaining,
      resetAt: result.resetAt,
      plan,
      reason: result.allowed ? undefined : "quota_exhausted",
    };
  } catch {
    // DB error on a usage-tracked feature — fail-closed.
    return { allowed: false, remaining: 0, resetAt: null, plan: "FREE", reason: "db_error" };
  }
}

// ─── Atomic quota consume (follows the OTP single-use pattern) ─────────────

/**
 * Atomically increments the usage counter and checks against the quota.
 * Uses a transaction + conditional update to prevent race conditions:
 *
 *   1. Find or create the usage row for this billing period.
 *   2. Check if count < quota.
 *   3. Atomically increment (updateMany WHERE count < quota).
 *   4. If updateMany affected 0 rows → quota exhausted.
 *
 * This is the same pattern as the OTP single-use consume in otp/verifier.ts:
 * a guarded write that only succeeds if the precondition (count < quota) holds.
 */
async function consumeQuota(
  userId: number,
  featureKey: string,
  quota: number,
): Promise<{ allowed: boolean; remaining: number; resetAt: Date }> {
  const { periodStart, periodEnd } = getBillingPeriod();

  return db.$transaction(async (tx) => {
    // Find or create the usage row.
    //
    // Re-audit F-B1 — the find-or-create had NO P2002 handling: two
    // concurrent FIRST consumptions of the same (user, feature, period) both
    // saw no row, both created, the loser hit the unique constraint, the
    // interactive transaction aborted, and checkUsage reported a SPURIOUS
    // "db_error" denial for a legitimate first use. The loser now catches
    // P2002, re-reads the winner's row, and falls through to the guarded
    // increment below (which admits it if quota remains).
    let usage = await tx.usageTracking.findUnique({
      where: {
        userId_featureKey_periodStart: {
          userId,
          featureKey,
          periodStart,
        },
      },
    });

    if (!usage) {
      try {
        // Create the row for this billing period.
        usage = await tx.usageTracking.create({
          data: {
            userId,
            featureKey,
            count: 0,
            periodStart,
            periodEnd,
          },
        });
      } catch (err) {
        if ((err as { code?: string }).code === "P2002") {
          // A concurrent creator won — re-read and continue with the guarded
          // increment (which re-checks the cap atomically).
          usage = await tx.usageTracking.findUniqueOrThrow({
            where: {
              userId_featureKey_periodStart: {
                userId,
                featureKey,
                periodStart,
              },
            },
          });
        } else {
          throw err;
        }
      }
    }

    // Check if quota already exhausted.
    if (usage.count >= quota) {
      return { allowed: false, remaining: 0, resetAt: periodEnd };
    }

    // Atomically increment ONLY if count < quota.
    // This is the race-condition guard: concurrent requests that both read
    // count=999 (quota=1000) will both try to increment, but only one
    // updateMany will succeed because the WHERE clause checks count < quota.
    const updated = await tx.usageTracking.updateMany({
      where: {
        userId,
        featureKey,
        periodStart,
        count: { lt: quota },
      },
      data: { count: { increment: 1 } },
    });

    if (updated.count === 0) {
      // Another request consumed the last slot between our read and write.
      return { allowed: false, remaining: 0, resetAt: periodEnd };
    }

    const remaining = quota - (usage.count + 1);
    return { allowed: true, remaining: Math.max(0, remaining), resetAt: periodEnd };
  });
}

// ─── Refund (give back a consumed unit) ────────────────────────────────────

/**
 * STRICT-RECHECK ITEMS 20 + 22 ("quota refund" / "OTP quota precise
 * deduct-refund") — refund ONE consumed unit of a finite quota.
 *
 * Callers MUST invoke this exactly once per attempt whose unit was consumed
 * by `checkUsage()` but which provably produced no email (the provider threw
 * before acceptance, or the provider explicitly rejected the message).
 * Refund is intentionally NOT issued for ambiguous outcomes (mid-session
 * socket death — the mail may have been delivered) or for real delivery
 * attempts that the recipient's server rejected (4xx/5xx bounces).
 *
 * Semantics:
 *   - Atomic guarded decrement: `count = count - 1 WHERE count > 0` on the
 *     CURRENT billing period row. It can never go negative and never
 *     over-refund past what was actually consumed this period.
 *   - No row for the period (nothing was ever consumed) → no-op, returns false.
 *   - Rate-limit buckets are NOT refunded — even failed attempts are real
 *     work and MUST count against abuse limits (documented choice).
 *
 * Best-effort contract: callers should log (structured, safe) when this
 * returns false unexpectedly, but a refund failure must never mask the
 * original send outcome — the caller's send result stands on its own.
 */
export async function refundUsage(
  userId: number,
  featureKey: string,
): Promise<boolean> {
  // No plan lookup is needed: the guarded decrement can only ever return a
  // unit that was actually consumed this billing period (a feature whose
  // quota is unlimited or never-gated has no finite-consumption row to match,
  // so the update is a no-op returning false).
  const { periodStart } = getBillingPeriod();
  try {
    const updated = await db.usageTracking.updateMany({
      where: {
        userId,
        featureKey,
        periodStart,
        count: { gt: 0 },
      },
      data: { count: { decrement: 1 } },
    });
    return updated.count === 1;
  } catch {
    // DB error — the unit stays consumed (the safe direction for the
    // platform; the alternative would be fabricating quota). Caller logs.
    return false;
  }
}

// ─── Peek (check without consuming) ────────────────────────────────────────

/**
 * Check remaining quota WITHOUT consuming. Useful for dashboard display.
 * Does NOT increment the counter.
 */
export async function peekUsage(
  userId: number,
  featureKey: string,
): Promise<{ remaining: number | "unlimited"; quota: number | "unlimited"; used: number; resetAt: Date | null }> {
  const plan = await getUserPlan(userId);
  const limits = getLimits(featureKey, plan);

  if (!limits || !limits.access) {
    return { remaining: 0, quota: 0, used: 0, resetAt: null };
  }

  if (limits.quota === Infinity) {
    return { remaining: "unlimited", quota: "unlimited", used: 0, resetAt: null };
  }

  const { periodStart, periodEnd } = getBillingPeriod();
  const usage = await db.usageTracking.findUnique({
    where: {
      userId_featureKey_periodStart: {
        userId,
        featureKey,
        periodStart,
      },
    },
  });

  const used = usage?.count ?? 0;
  return {
    remaining: Math.max(0, limits.quota - used),
    quota: limits.quota,
    used,
    resetAt: periodEnd,
  };
}

// ─── Helpers ───────────────────────────────────────────────────────────────

function getLimits(featureKey: string, plan: Plan): FeatureLimit | null {
  const config = FEATURE_LIMITS[featureKey as FeatureKey];
  if (!config) return null;
  return config[plan];
}

/** Returns the current billing period (1st of month → 1st of next month). */
function getBillingPeriod(): { periodStart: Date; periodEnd: Date } {
  // Re-audit F-B3 — computed in UTC. The local-time version made periodStart
  // depend on the SERVER's timezone: a deploy that changed TZ (or a self-host
  // with TZ set) shifted the month boundary mid-period, orphaning the old
  // usage row and silently granting a FRESH quota from the switch point.
  // UTC is stable across deploys/hosts.
  const now = new Date();
  const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return { periodStart, periodEnd };
}
