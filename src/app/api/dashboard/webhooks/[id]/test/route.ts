import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { scheduleTestDelivery } from "@/lib/dx/webhooks";
import { FEATURE_KEYS } from "@/lib/entitlements/config";
import { checkRetainedAccess, retainedAccessDeniedResponse } from "@/lib/entitlements/retained";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/dashboard/webhooks/:id/test
 *
 * Schedule a test delivery to this endpoint. The test event type is
 * "nixify.webhook.test" and bypasses subscription matching — every test
 * reaches the endpoint regardless of subscribed events.
 *
 * This only CREATES a WebhookDelivery(pending) + WebhookQueue(pending) row.
 * The actual HTTP delivery happens asynchronously via the queue processor
 * (POST /api/webhooks/process-queue). Returns immediately with the deliveryId.
 *
 * Tenant-scoped: scheduleTestDelivery verifies endpoint ownership via
 * { id, userId }. Cross-tenant throws "endpoint_missing" — we map that
 * to 404 to avoid existence leakage.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json(
      { error: { code: "unauthorized", message: "Login required." } },
      { status: 401 },
    );
  }

  const { id: idStr } = await params;
  const endpointId = Number(idStr);
  if (!Number.isInteger(endpointId) || endpointId <= 0) {
    return NextResponse.json(
      { error: { code: "validation_failed", message: "Invalid endpoint ID." } },
      { status: 400 },
    );
  }

  // Retained-resource read-only layer (audit item 3): scheduling a test
  // delivery acts on a retained webhook endpoint — denied for FREE.
  const access = await checkRetainedAccess(user.id, FEATURE_KEYS.WEBHOOK_ENDPOINTS, "write");
  if (!access.allowed) {
    return retainedAccessDeniedResponse(access, "Webhook endpoints", "Webhook endpoints are not available on your current account.");
  }

  try {
    const { deliveryId } = await scheduleTestDelivery(endpointId, user.id);
    return NextResponse.json({ deliveryId }, { status: 201 });
  } catch (e) {
    // scheduleTestDelivery throws "endpoint_missing" for both not-found
    // and cross-tenant — same response (404) for both to avoid leakage.
    if (e instanceof Error && e.message === "endpoint_missing") {
      return NextResponse.json(
        { error: { code: "webhook_not_found", message: "Webhook endpoint not found." } },
        { status: 404 },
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
      { error: { code: "internal_error", message: "Failed to schedule test delivery." } },
      { status: 500 },
    );
  }
}
