import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { checkRetainedAccess, retainedAccessDeniedResponse } from "@/lib/entitlements/retained";
import { FEATURE_KEYS } from "@/lib/entitlements/config";
import { scheduleReplayDelivery, resolveOwnedDelivery } from "@/lib/dx/webhooks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/dashboard/webhooks/:id/deliveries/:deliveryId/replay
 *
 * Schedule a manual replay of an existing delivery. The replay creates a NEW
 * auditable delivery record (with a fresh deliveryId, fresh signature using
 * the CURRENT endpoint secret, and a fresh timestamp). The original delivery
 * is NOT mutated.
 *
 * Tenant-scoped — a foreign delivery returns 404 (no existence leakage).
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; deliveryId: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json(
      { error: { code: "unauthorized", message: "Login required." } },
      { status: 401 },
    );
  }

  // RE-AUDIT L3: the WEBHOOK_ENDPOINTS plan gate moved BELOW the ownership
  // resolution — a foreign/unknown id must answer 404 (uniform contract)
  // before any entitlement signal (403) can leak the gate's existence.

  const { id: idStr, deliveryId } = await params;
  const endpointId = Number(idStr);
  if (!Number.isInteger(endpointId) || endpointId <= 0) {
    return NextResponse.json(
      { error: { code: "validation_failed", message: "Invalid endpoint ID." } },
      { status: 400 },
    );
  }
  if (!deliveryId || deliveryId.length > 100) {
    return NextResponse.json(
      { error: { code: "validation_failed", message: "Invalid delivery ID." } },
      { status: 400 },
    );
  }

  try {
    // RE-AUDIT L3 (404 ownership BEFORE entitlement) + L4 (bind replay
    // parent): the pre-fix route checked the WEBHOOK_ENDPOINTS plan gate
    // FIRST (any id → 403 feature_not_available, revealing the gate and
    // defeating the uniform-404 contract) and DROPPED the [id] param (a
    // delivery owned by endpoint 5 replayed under endpoint 999's URL).
    // Ownership + parent binding now resolve FIRST (any mismatch = the same
    // 404 delivery_not_found, no existence leak), THEN the plan gate.
    let owned: Awaited<ReturnType<typeof resolveOwnedDelivery>>;
    try {
      owned = await resolveOwnedDelivery(deliveryId, user.id, endpointId);
    } catch {
      return NextResponse.json(
        { error: { code: "delivery_not_found", message: "Delivery not found." } },
        { status: 404 },
      );
    }

    const access = await checkRetainedAccess(user.id, FEATURE_KEYS.WEBHOOK_ENDPOINTS, "write");
    if (!access.allowed) {
      return retainedAccessDeniedResponse(access, "Webhook endpoints", "Webhooks are not available on your current account.");
    }

    // scheduleReplayDelivery re-verifies ownership + the L4 parent binding
    // and enforces the M-Auth-7 operation limits.
    const result = await scheduleReplayDelivery(deliveryId, user.id, endpointId);
    return NextResponse.json(
      { delivery_id: result.deliveryId },
      { status: 202 },
    );
  } catch (e: any) {
    if (e?.message === "endpoint_missing") {
      return NextResponse.json(
        { error: { code: "delivery_not_found", message: "Delivery not found." } },
        { status: 404 },
      );
    }
    if (e?.message === "endpoint_inactive") {
      return NextResponse.json(
        { error: { code: "endpoint_inactive", message: "This endpoint is deactivated." } },
        { status: 409 },
      );
    }
    // M-Auth-7: user-initiated operation limits (rate + pending backlog).
    if (e instanceof Error && (e.message === "rate_limited" || e.message === "pending_backlog")) {
      const retryAfter = (e as any).retryAfter ?? 60;
      return NextResponse.json(
        { error: { code: "rate_limited", message: e.message === "pending_backlog" ? "This endpoint already has too many pending deliveries. Wait for the queue to drain." : "Too many webhook operations. Please slow down." } },
        { status: 429, headers: { "Retry-After": String(retryAfter) } },
      );
    }
    return NextResponse.json(
      { error: { code: "internal_error", message: "Failed to schedule replay." } },
      { status: 500 },
    );
  }
}
