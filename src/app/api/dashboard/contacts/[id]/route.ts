import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { checkRetainedAccess, retainedAccessDeniedResponse } from "@/lib/entitlements/retained";
import { FEATURE_KEYS } from "@/lib/entitlements/config";
import {
  getContactById,
  updateContact,
  deleteContact,
  getContactTimeline,
  MAX_NAME_LENGTH,
  ContactValidationError,
  ContactConflictError,
} from "@/lib/contacts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const updateSchema = z.object({
  name: z.string().trim().max(MAX_NAME_LENGTH).optional(),
  attributes: z.record(z.string(), z.unknown()).optional(),
});

/**
 * GET /api/dashboard/contacts/:id
 *
 * Get a single contact with recent timeline events.
 * Tenant-scoped: returns 404 if the contact belongs to another user.
 */
export async function GET(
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
      { error: { code: "validation_failed", message: "Invalid contact ID." } },
      { status: 400 },
    );
  }

  // RE-AUDIT L3 (404 ownership BEFORE entitlement): the CONTACTS plan gate
  // moved below the tenant-scoped lookup — a foreign/unknown id must answer
  // the uniform 404 before any entitlement signal (403) can fire.
  const contact = await getContactById(user.id, id);
  if (!contact) {
    return NextResponse.json(
      { error: { code: "contact_not_found", message: "Contact not found." } },
      { status: 404 },
    );
  }

  const access = await checkRetainedAccess(user.id, FEATURE_KEYS.CONTACTS, "read");
  if (!access.allowed) {
    return retainedAccessDeniedResponse(access, "Contacts", "Contacts is not available on your current account.");
  }

  const { events } = await getContactTimeline(user.id, id, { limit: 20 });

  return NextResponse.json({
    id: contact.id,
    email: contact.email,
    name: contact.name,
    source: contact.source,
    attributes: contact.attributes,
    marketing_status: contact.marketingStatus,
    created_at: contact.createdAt.toISOString(),
    updated_at: contact.updatedAt.toISOString(),
    timeline: events.map((e) => ({
      type: e.type,
      detail: e.detail,
      created_at: e.createdAt.toISOString(),
    })),
  });
}

/**
 * PATCH /api/dashboard/contacts/:id
 *
 * Update contact name and/or attributes.
 * Does NOT allow modifying email, userId, source, or marketing fields.
 */
export async function PATCH(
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
      { error: { code: "validation_failed", message: "Invalid contact ID." } },
      { status: 400 },
    );
  }

  let body: z.infer<typeof updateSchema>;
  try {
    const json = await req.json();
    const result = updateSchema.safeParse(json);
    if (!result.success) {
      const msg = result.error.issues.map((i: any) => i.message).join("; ");
      return NextResponse.json(
        { error: { code: "validation_failed", message: msg } },
        { status: 400 },
      );
    }
    body = result.data;
  } catch {
    return NextResponse.json(
      { error: { code: "validation_failed", message: "Invalid JSON body." } },
      { status: 400 },
    );
  }

  // RE-AUDIT L3 (404 ownership BEFORE entitlement): a read-only tenant-scoped
  // ownership probe runs BEFORE the CONTACTS plan gate so a foreign/unknown id
  // answers the uniform 404; updateContact still re-checks ownership (404 on
  // a race).
  const existing = await getContactById(user.id, id);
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
    const contact = await updateContact(user.id, id, {
      name: body.name,
      attributes: body.attributes as Record<string, unknown> | undefined,
    });

    if (!contact) {
      return NextResponse.json(
        { error: { code: "contact_not_found", message: "Contact not found." } },
        { status: 404 },
      );
    }

    return NextResponse.json({
      id: contact.id,
      email: contact.email,
      name: contact.name,
      source: contact.source,
      attributes: contact.attributes,
      marketing_status: contact.marketingStatus,
      created_at: contact.createdAt.toISOString(),
      updated_at: contact.updatedAt.toISOString(),
    });
  } catch (e) {
    if (e instanceof ContactValidationError) {
      return NextResponse.json(
        { error: { code: "validation_failed", message: e.message } },
        { status: 400 },
      );
    }
    if (e instanceof ContactConflictError) {
      // CORRECTION (audit item 5 — lost-update guard): a concurrent PATCH won
      // between this request's read and its CAS write. Truthful 409 — the
      // client re-reads and retries; the alternative (pre-fix) silently
      // clobbered the concurrent write.
      return NextResponse.json(
        { error: { code: "conflict", message: "Contact was modified concurrently. Re-read and retry." } },
        { status: 409 },
      );
    }
    return NextResponse.json(
      { error: { code: "internal_error", message: "Failed to update contact." } },
      { status: 500 },
    );
  }
}

/**
 * DELETE /api/dashboard/contacts/:id
 *
 * Delete a contact. Returns 404 if not found or belongs to another user.
 */
export async function DELETE(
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
      { error: { code: "validation_failed", message: "Invalid contact ID." } },
      { status: 400 },
    );
  }

  // RE-AUDIT L3 (404 ownership BEFORE entitlement): read-only ownership probe
  // before the CONTACTS plan gate — deleteContact still re-checks ownership.
  const existing = await getContactById(user.id, id);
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

  const deleted = await deleteContact(user.id, id);
  if (!deleted) {
    return NextResponse.json(
      { error: { code: "contact_not_found", message: "Contact not found." } },
      { status: 404 },
    );
  }

  return NextResponse.json({ deleted: true });
}
