import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { checkRetainedAccess, retainedAccessDeniedResponse } from "@/lib/entitlements/retained";
import { FEATURE_KEYS } from "@/lib/entitlements/config";
import {
  subscribeContact,
  newIdempotencyKey,
  CONSENT_SOURCES,
  IdempotencyConflictError,
} from "@/lib/consent/service";
import { getContactById } from "@/lib/contacts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({
  reason: z.string().trim().max(200).optional(),
});

/**
 * POST /api/dashboard/contacts/:id/subscribe
 *
 * Explicitly subscribe a contact to marketing. This is the ONLY way a
 * Contact transitions to marketingStatus="subscribed" via the dashboard.
 *
 * Atomic side effects (per central consent service):
 *   - Contact.marketingStatus → "subscribed"
 *   - Contact.marketingConsentSource → "dashboard"
 *   - Contact.marketingConsentAt → now
 *   - If active suppression exists, it is lifted (active=false, liftedAt=now)
 *   - ContactConsentEvent(subscribed) appended
 *   - SuppressionEvent(lifted) appended (if suppression was lifted)
 *   - ContactEvent timeline "contact.subscribed"
 *
 * Idempotency: dashboard actions auto-generate a request key when the
 * caller doesn't supply one (each dashboard click is a distinct action).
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
  const contactId = Number(idStr);
  if (!Number.isInteger(contactId) || contactId <= 0) {
    return NextResponse.json(
      { error: { code: "validation_failed", message: "Invalid contact ID." } },
      { status: 400 },
    );
  }

  let body: z.infer<typeof bodySchema>;
  try {
    const json = await req.json().catch(() => ({}));
    const result = bodySchema.safeParse(json);
    if (!result.success) {
      const msg = result.error.issues.map((i) => i.message).join("; ");
      return NextResponse.json(
        { error: { code: "validation_failed", message: msg } },
        { status: 400 },
      );
    }
    body = result.data;
  } catch {
    body = {};
  }

  // Dashboard generates its own idempotency key per click. Caller doesn't need
  // to send one — each click is a distinct admin action.
  const idempotencyKey = newIdempotencyKey();

  // RE-AUDIT L3 (404 ownership BEFORE entitlement): read-only tenant-scoped
  // ownership probe runs BEFORE the CONTACTS plan gate — a foreign/unknown id
  // answers the uniform 404 contact_not_found; subscribeContact still returns
  // contactNotFound (404) on a race.
  const existing = await getContactById(user.id, contactId);
  if (!existing) {
    return NextResponse.json(
      { error: { code: "contact_not_found", message: "Contact not found." } },
      { status: 404 },
    );
  }

  const access = await checkRetainedAccess(user.id, FEATURE_KEYS.CONTACTS, "write");
  if (!access.allowed) {
    return retainedAccessDeniedResponse(access, "Contacts", "Contacts is not available on your current account.");
  }

  try {
    const result = await subscribeContact({
      userId: user.id,
      contactId,
      source: CONSENT_SOURCES.DASHBOARD,
      reason: body.reason,
      idempotencyKey,
      requestPayload: { reason: body.reason ?? null },
    });

    if (result.contactNotFound) {
      return NextResponse.json(
        { error: { code: "contact_not_found", message: "Contact not found." } },
        { status: 404 },
      );
    }

    return NextResponse.json({
      contact_id: contactId,
      marketing_status: result.newStatus,
      status: result.status,
      event_id: result.eventId,
    });
  } catch (err) {
    if (err instanceof IdempotencyConflictError) {
      return NextResponse.json(
        { error: { code: "idempotency_conflict", message: "Idempotency key reused with conflicting request payload." } },
        { status: 409 },
      );
    }
    // Safe error code only — never log raw exception messages.
    console.error("[dashboard/subscribe] safe_error_code: internal_error");
    return NextResponse.json(
      { error: { code: "internal_error", message: "Failed to subscribe contact." } },
      { status: 500 },
    );
  }
}
