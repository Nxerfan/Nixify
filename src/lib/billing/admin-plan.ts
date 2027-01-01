/**
 * H16 (deep audit) — admin plan grant/revoke with an audit trail.
 *
 * Paid plans on this deployment are granted MANUALLY by the operator (Bank
 * Melli receipt confirm, or an explicit admin grant). Self-service billing
 * does not exist and the Bank Melli feature flag is OFF — there must never be
 * a fake checkout. What the audit demanded:
 *   - a REAL, accountable upgrade path: an admin API that sets a user's plan
 *     + term, persisting WHO changed it, WHEN, and WHY;
 *   - expiry visibility (the user sees their plan + expiry truthfully).
 *
 * The service is the logic home; the route is a thin adapter. All writes run
 * in a transaction with a row lock (SELECT FOR UPDATE) so concurrent grants
 * serialize, and the audit fields commit atomically with the plan change.
 */
import { db } from "@/lib/db";
import { PLAN_INTERVAL_MS, type CardPaymentInterval } from "@/lib/payments/bank-melli";

export type GrantablePlan = "FREE" | "PRO" | "MAX";

const GRANTABLE_PLANS: readonly string[] = ["FREE", "PRO", "MAX"];

export interface AdminSetPlanInput {
  /** The target plan. */
  plan: GrantablePlan;
  /**
   * The term for a PAID plan: monthly (30 days) or yearly (365 days) — the
   * SAME interval semantics the Bank Melli confirm path applies. Required
   * for PRO/MAX; a grant of FREE always clears the expiry.
   */
  interval?: CardPaymentInterval;
  /** Why the plan changed (persisted for the audit trail). */
  reason: string;
}

export interface AdminSetPlanResult {
  ok: boolean;
  error?: "not_found" | "invalid_plan" | "invalid_interval" | "invalid_reason";
  user?: {
    id: number;
    email: string;
    plan: string;
    planExpiresAt: string | null;
    planChangedAt: string | null;
    planChangeReason: string | null;
  };
}

/** True when the paid term is still live (lazy-expiry semantics). */
export function isPaidTermActive(planExpiresAt: Date | null): boolean {
  return !!planExpiresAt && planExpiresAt.getTime() > Date.now();
}

export async function adminSetUserPlan(
  adminId: number,
  userId: number,
  input: AdminSetPlanInput,
): Promise<AdminSetPlanResult> {
  if (!GRANTABLE_PLANS.includes(input.plan)) {
    return { ok: false, error: "invalid_plan" };
  }
  if (input.plan !== "FREE" && input.interval !== "monthly" && input.interval !== "yearly") {
    return { ok: false, error: "invalid_interval" };
  }
  const reason = (input.reason ?? "").trim();
  if (reason.length < 5 || reason.length > 500) {
    return { ok: false, error: "invalid_reason" };
  }

  return db.$transaction(async (tx) => {
    // Serialize concurrent plan mutations for this user.
    await tx.$executeRaw`SELECT * FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, plan: true, planExpiresAt: true },
    });
    if (!user) return { ok: false, error: "not_found" as const };

    const now = new Date();
    // Term math: a paid grant ALWAYS starts at now (an admin grant is a fresh
    // decision, not a renewal credit — the Bank Melli confirm path owns the
    // extend-from-current-expiry semantics). A FREE grant clears the term.
    const planExpiresAt =
      input.plan === "FREE"
        ? null
        : new Date(now.getTime() + PLAN_INTERVAL_MS[input.interval!]);

    const updated = await tx.user.update({
      where: { id: userId },
      data: {
        plan: input.plan,
        planExpiresAt,
        // Audit trail — who, when, why.
        planChangedByAdminId: adminId,
        planChangedAt: now,
        planChangeReason: reason.slice(0, 500),
      },
      select: {
        id: true,
        email: true,
        plan: true,
        planExpiresAt: true,
        planChangedAt: true,
        planChangeReason: true,
      },
    });

    return {
      ok: true,
      user: {
        id: updated.id,
        email: updated.email,
        plan: updated.plan,
        planExpiresAt: updated.planExpiresAt?.toISOString() ?? null,
        planChangedAt: updated.planChangedAt?.toISOString() ?? null,
        planChangeReason: updated.planChangeReason,
      },
    };
  });
}
