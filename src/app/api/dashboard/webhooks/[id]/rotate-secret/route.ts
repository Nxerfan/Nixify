import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { FEATURE_KEYS } from "@/lib/entitlements/config";
import { checkRetainedAccess, retainedAccessDeniedResponse } from "@/lib/entitlements/retained";
import { rotateWebhookEndpointSecret } from "@/lib/dx/webhooks";
import { db } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/dashboard/webhooks/:id/rotate-secret
 *
 * Generate a new signing secret for the endpoint, replacing the previous one.
 * The NEW secret is returned EXACTLY ONCE in this response.
 *
 * After rotation:
 *   - All in-flight deliveries already in the queue use the OLD secret (they
 *     were signed at scheduling time). They will continue to be attempted with
 *     the old signature — the recipient may reject them.
 *   - All FUTURE scheduled deliveries (including manual replays of existing
 *     deliveries) are re-signed with the NEW secret. See scheduleReplayDelivery
 *     in src/lib/dx/webhooks.ts — it re-signs with the current secret.
 *
 * Tenant-scoped: cross-tenant = 404 (no existence leakage).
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
  const id = Number(idStr);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json(
      { error: { code: "validation_failed", message: "Invalid endpoint ID." } },
      { status: 400 },
    );
  }

  // Tenant-scoped: cross-tenant = 404.
  const existing = await db.webhookEndpoint.findFirst({
    where: { id, userId: user.id },
    select: { id: true },
  });
  if (!existing) {
    return NextResponse.json(
      { error: { code: "webhook_not_found", message: "Webhook endpoint not found." } },
      { status: 404 },
    );
  }

  // Retained-resource read-only layer (audit item 3): rotating a secret
  // mutates a retained webhook endpoint — denied for FREE (ownership was
  // already resolved above).
  const access = await checkRetainedAccess(user.id, FEATURE_KEYS.WEBHOOK_ENDPOINTS, "write");
  if (!access.allowed) {
    return retainedAccessDeniedResponse(access, "Webhook endpoints", "Webhook endpoints are not available on your current account.");
  }

  // STRICT-RECHECK ITEM 24c — rotation keeps the previous secret (encrypted
  // at rest) + timestamp so in-flight queue jobs stay verifiable for the
  // 24h grace window; the new secret is stored ENCRYPTED AT REST (item 24e).
  const { newSecret } = await rotateWebhookEndpointSecret(id);

  return NextResponse.json({
    id,
    secret: newSecret, // shown ONCE — replaces all previous secrets
  });
}
