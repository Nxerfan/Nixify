import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { z } from "zod";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { checkRetainedAccess, retainedAccessDeniedResponse } from "@/lib/entitlements/retained";
import { FEATURE_KEYS } from "@/lib/entitlements/config";
import { launchBroadcast, BroadcastValidationError, IdempotencyConflictError } from "@/lib/broadcasts/service";
import { db } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const launchSchema = z.object({
  scheduledAt: z.string().datetime().nullable().optional(),
});

export async function POST(req: NextRequest, { params }: { params: Promise<{ broadcastId: string }> }) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: { code: "unauthorized", message: "Login required." } }, { status: 401 });

  const { broadcastId } = await params;
  let body: z.infer<typeof launchSchema> = {};
  try {
    const json = await req.json().catch(() => ({}));
    const result = launchSchema.safeParse(json);
    if (result.success) body = result.data;
  } catch {
    /* empty body is fine */
  }

  // RE-AUDIT L3 (404 ownership BEFORE entitlement): the tenant-scoped
  // broadcast lookup (broadcastId + userId) runs BEFORE the CONTACTS /
  // BROADCAST_EMAILS plan gates — a foreign/unknown broadcastId must answer
  // the uniform 404 broadcast_not_found (the shape used by every other
  // broadcast route) instead of the entitlement 403 the gate-first order
  // produced. launchBroadcast still re-verifies the gate + ownership.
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
  const bcastAccess = await checkRetainedAccess(user.id, FEATURE_KEYS.BROADCAST_EMAILS, "write");
  if (!bcastAccess.allowed) return retainedAccessDeniedResponse(bcastAccess, "Broadcasts", "Broadcasts not available.");

  // Dashboard auto-generates the idempotency key for each launch click so the
  // same browser click is durable across retries.
  const idempotencyKey = randomUUID();

  try {
    const result = await launchBroadcast(user.id, broadcastId, {
      scheduledAt: body.scheduledAt ? new Date(body.scheduledAt) : null,
      idempotencyKey,
    });
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof IdempotencyConflictError) return NextResponse.json({ error: { code: "idempotency_conflict", message: err.message } }, { status: 409 });
    if (err instanceof BroadcastValidationError) {
      return NextResponse.json({ error: { code: "validation_failed", message: err.message } }, { status: 400 });
    }
    console.error("[dashboard/broadcasts/launch] safe_error_code: internal_error");
    return NextResponse.json({ error: { code: "internal_error", message: "Failed to launch broadcast." } }, { status: 500 });
  }
}
