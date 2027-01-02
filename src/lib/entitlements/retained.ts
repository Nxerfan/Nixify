/**
 * RETAINED-RESOURCE READ-ONLY LAYER (downgrade semantics).
 *
 * When a paid subscription ends (lazy-expiry → effective plan FREE), the
 * user's existing contacts, groups, templates, broadcasts and webhook
 * endpoints are RETAINED — the platform never deletes data on downgrade —
 * but the account becomes READ-ONLY for those resources:
 *
 *   - GET / list / export endpoints keep working (the user can still
 *     retrieve their retained data — for example to migrate it elsewhere),
 *   - mutation endpoints (create/update/delete) answer 403
 *     `feature_not_available` with a truthful message: the data is retained
 *     but read-only, upgrading restores write access.
 *
 * This is the downgrade gate the audit required. Before this layer only
 * NEW webhook endpoint creation was blocked on FREE (via the resource
 * capacity check, config.ts WEBHOOK_ENDPOINTS FREE access=false) while
 * reads of retained rows were ALSO blocked (the entitlement gates denied
 * GETs too — hiding data the user still owns was the defect), and the
 * [id]-level webhook mutation routes had NO entitlement gate at all.
 *
 * ─── Export endpoints ────────────────────────────────────────────────────
 * Retained resources are exportable through their EXISTING paginated list
 * APIs (all read-only, all keep working on FREE):
 *   - contacts  → GET /api/dashboard/contacts          (+ search/pageSize)
 *                 GET /api/dashboard/contacts/:id      (+ timeline events)
 *                 GET /api/dashboard/contacts/imports/:id/rows
 *   - groups    → GET /api/dashboard/groups            (+ members listing)
 *                 GET /api/dashboard/groups/:groupId/members
 *   - templates → GET /api/dashboard/templates         (+ versions)
 *                 GET /api/dashboard/templates/:id/versions
 *   - broadcasts→ GET /api/dashboard/broadcasts        (+ per-broadcast)
 *                 GET /api/dashboard/broadcasts/:broadcastId/recipients
 *   - webhooks  → GET /api/dashboard/webhooks          (+ per-endpoint)
 *                 GET /api/dashboard/webhooks/:id/deliveries
 * A dedicated CSV/JSON export endpoint per resource is NOT added here on
 * purpose: the list APIs above already return complete row data (JSON),
 * are tenant-scoped, and remain available to FREE accounts — an export
 * route would duplicate them. If a bulk-download format is ever required,
 * it should wrap these same service functions.
 */

import { NextResponse } from "next/server";
import { FEATURE_KEYS } from "./config";
import { canAccess, getUserPlan, type AccessResult } from "./engine";

/**
 * Feature keys whose DATA is retained after a downgrade. Reads of that data
 * must keep working on FREE; mutations are blocked by the read-only layer.
 *
 * MESSAGING_EMAILS is listed because the dashboard template routes use it as
 * their non-consuming access gate — the retained resource is the user's
 * transactional templates. CONTACT_IMPORT rows (import history) are part of
 * the contacts data class.
 */
export const RETAINED_FEATURE_KEYS: ReadonlySet<string> = new Set([
  FEATURE_KEYS.CONTACTS,
  FEATURE_KEYS.GROUPS,
  FEATURE_KEYS.MESSAGING_EMAILS,
  FEATURE_KEYS.BROADCAST_EMAILS,
  FEATURE_KEYS.WEBHOOK_ENDPOINTS,
  FEATURE_KEYS.CONTACT_IMPORT,
]);

export type RetainedIntent = "read" | "write";

export interface RetainedAccessResult extends AccessResult {
  /** True when the effective plan is FREE: retained rows are readable but not mutable. */
  readOnly?: boolean;
}

/**
 * Resolve access for a retained resource.
 *
 *   read  → ALWAYS allowed (any plan): the read-only layer guarantees the
 *           user can still list/export their retained rows. DB failures stay
 *           fail-closed (`db_error` → the route maps to 503) — an outage must
 *           not be papered over with a fake empty list.
 *   write → FREE plan: denied with `retained_read_only` (the truthful
 *           downgrade signal). Paid plans: delegated to canAccess(featureKey).
 *
 * Non-retained keys (anything outside RETAINED_FEATURE_KEYS) fall through to
 * plain canAccess for BOTH intents — this helper never widens access for a
 * feature that is not part of the retained-data contract.
 */
export async function checkRetainedAccess(
  userId: number,
  featureKey: string,
  intent: RetainedIntent,
): Promise<RetainedAccessResult> {
  if (!RETAINED_FEATURE_KEYS.has(featureKey)) {
    const access = await canAccess(userId, featureKey);
    return { ...access, readOnly: false };
  }

  let plan: Awaited<ReturnType<typeof getUserPlan>>;
  try {
    plan = await getUserPlan(userId);
  } catch {
    // Plan resolution failed (DB outage) — fail CLOSED on both intents.
    // Reporting allowed:true here would fabricate readable data out of an
    // outage; reporting FREE-write-denied would misreport it as a downgrade.
    return { allowed: false, plan: "FREE", reason: "db_error" };
  }

  if (intent === "read") {
    // Retained reads are always available — that is the entire point of the
    // layer (export/migrate your data after downgrade).
    return { allowed: true, plan, readOnly: plan === "FREE" };
  }

  if (plan === "FREE") {
    return {
      allowed: false,
      plan: "FREE",
      reason: "retained_read_only",
      readOnly: true,
    };
  }

  const access = await canAccess(userId, featureKey);
  return { ...access, plan: access.plan ?? plan, readOnly: false };
}

/** Truthful downgrade denial message (surfaced by mutation endpoints). */
export function retainedReadOnlyMessage(resourceLabel: string): string {
  return (
    `${resourceLabel} are retained but read-only on the FREE plan. ` +
    `Reads and exports still work; upgrade to PRO or MAX to make changes.`
  );
}

/**
 * Map a checkRetainedAccess denial to the truthful HTTP response:
 *   - db_error (outage)            → 503 service_unavailable (never 403 —
 *     an outage is not a commercial gate; same contract as the v1 wrapper's
 *     F-B2 mapping in request-context.ts)
 *   - retained_read_only (FREE)    → 403 feature_not_available + retained
 *     read-only message
 *   - any other denial (e.g. not_available_on_plan for a paid plan) → the
 *     route's legacy 403 feature_not_available message.
 */
export function retainedAccessDeniedResponse(
  result: RetainedAccessResult,
  resourceLabel: string,
  legacyMessage: string,
): NextResponse {
  if (result.reason === "db_error") {
    return NextResponse.json(
      {
        error: {
          code: "service_unavailable",
          message: "Service temporarily unavailable. Please retry shortly.",
        },
      },
      { status: 503 },
    );
  }
  if (result.reason === "retained_read_only") {
    return NextResponse.json(
      {
        error: {
          code: "feature_not_available",
          message: retainedReadOnlyMessage(resourceLabel),
        },
      },
      { status: 403 },
    );
  }
  return NextResponse.json(
    { error: { code: "feature_not_available", message: legacyMessage } },
    { status: 403 },
  );
}
