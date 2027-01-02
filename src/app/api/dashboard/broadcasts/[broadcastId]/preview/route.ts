import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { checkRetainedAccess, retainedAccessDeniedResponse } from "@/lib/entitlements/retained";
import { FEATURE_KEYS } from "@/lib/entitlements/config";
import { previewBroadcast } from "@/lib/broadcasts/service";
import { db } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(_req: NextRequest, { params }: { params: Promise<{ broadcastId: string }> }) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: { code: "unauthorized", message: "Login required." } }, { status: 401 });

  const { broadcastId } = await params;

  // RE-AUDIT L3 (404 ownership BEFORE entitlement): the tenant-scoped
  // broadcast lookup (broadcastId + userId) runs BEFORE the CONTACTS /
  // BROADCAST_EMAILS plan gates — a foreign/unknown broadcastId must answer
  // the uniform 404 broadcast_not_found before any entitlement signal (403).
  // previewBroadcast still re-verifies the gate + ownership.
  const owned = await db.broadcast.findFirst({
    where: { broadcastId, userId: user.id },
    select: { id: true },
  });
  if (!owned) {
    return NextResponse.json(
      { error: { code: "broadcast_not_found", message: "Broadcast not found." } },
      { status: 404 },
    );
  }

  const access = await checkRetainedAccess(user.id, FEATURE_KEYS.CONTACTS, "read");
  if (!access.allowed) return retainedAccessDeniedResponse(access, "Contacts", "Broadcasts not available.");
  const bcastAccess = await checkRetainedAccess(user.id, FEATURE_KEYS.BROADCAST_EMAILS, "read");
  if (!bcastAccess.allowed) return retainedAccessDeniedResponse(bcastAccess, "Broadcasts", "Broadcasts not available.");

  const preview = await previewBroadcast(user.id, broadcastId);
  if (!preview) return NextResponse.json({ error: { code: "broadcast_not_found", message: "Broadcast not found." } }, { status: 404 });

  return NextResponse.json({
    total: preview.total,
    eligible: preview.eligible,
    unknown: preview.unknown,
    unsubscribed: preview.unsubscribed,
    suppressed: preview.suppressed,
    note: "Preview eligibility reflects current consent state. Consent is re-checked at send time.",
  });
}
