import { NextRequest } from "next/server";
import { z } from "zod";
import {
  withApiKey,
  okResponse,
  errorResponse,
  type ApiContext,
} from "@/lib/dx/request-context";
import {
  getContactById,
  updateContact,
  deleteContact,
  getContactTimeline,
  MAX_NAME_LENGTH,
  ContactValidationError,
  ContactConflictError,
} from "@/lib/contacts";
import { canAccess } from "@/lib/entitlements/engine";
import { FEATURE_KEYS } from "@/lib/entitlements/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const updateSchema = z.object({
  name: z.string().trim().max(MAX_NAME_LENGTH).optional(),
  attributes: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Tenant-identity guard: system keys (userId=null) have no tenant to scope a
 * contact to. This is an AUTH guard (not a plan gate) and stays at the top of
 * every handler, before any resource lookup.
 */
async function requireOwner(ctx: ApiContext, req: NextRequest) {
  if (!ctx.apiKey.userId) {
    return errorResponse(
      ctx.requestId,
      403,
      "feature_not_available",
      "This API key cannot manage Contacts. Use a user-owned API key.",
      req,
      ctx.apiKey.keyId,
    );
  }
  return null;
}

/**
 * RE-AUDIT L3: the CONTACTS plan gate is applied AFTER the tenant-scoped
 * ownership lookup in every handler below (a foreign/unknown id must answer
 * the uniform 404 contact_not_found before any entitlement signal).
 */
async function checkPlanAccess(ctx: ApiContext, req: NextRequest) {
  const access = await canAccess(ctx.apiKey.userId!, FEATURE_KEYS.CONTACTS);
  if (!access.allowed) {
    return errorResponse(
      ctx.requestId,
      403,
      "feature_not_available",
      "Contacts is not available on your plan.",
      req,
      ctx.apiKey.keyId,
    );
  }
  return null;
}

/**
 * GET /api/v1/contacts/:id
 *
 * Get a single contact by ID. Returns 404 if the contact doesn't exist or
 * belongs to a different user (tenant-safe — no cross-tenant existence leak).
 */
export const GET = withApiKey("read", async (ctx: ApiContext, req: NextRequest) => {
  const ownerErr = await requireOwner(ctx, req);
  if (ownerErr) return ownerErr;

  const id = extractId(req);
  if (!id) {
    return errorResponse(ctx.requestId, 400, "validation_failed", "Invalid contact ID.", req, ctx.apiKey.keyId);
  }

  const contact = await getContactById(ctx.apiKey.userId!, id);
  if (!contact) {
    return errorResponse(ctx.requestId, 404, "contact_not_found", "Contact not found.", req, ctx.apiKey.keyId);
  }

  // RE-AUDIT L3: the plan gate fires only after a positively-owned resource.
  const accessErr = await checkPlanAccess(ctx, req);
  if (accessErr) return accessErr;

  const { events } = await getContactTimeline(ctx.apiKey.userId!, id, { limit: 10 });

  return okResponse(ctx.requestId, {
    id: contact.id,
    email: contact.email,
    name: contact.name,
    attributes: contact.attributes,
    source: contact.source,
    marketing_status: contact.marketingStatus,
    created_at: contact.createdAt.toISOString(),
    updated_at: contact.updatedAt.toISOString(),
    timeline: events.map((e) => ({
      type: e.type,
      detail: e.detail,
      created_at: e.createdAt.toISOString(),
    })),
  });
});

/**
 * PATCH /api/v1/contacts/:id
 */
export const PATCH = withApiKey("full", async (ctx: ApiContext, req: NextRequest) => {
  const ownerErr = await requireOwner(ctx, req);
  if (ownerErr) return ownerErr;

  const id = extractId(req);
  if (!id) {
    return errorResponse(ctx.requestId, 400, "validation_failed", "Invalid contact ID.", req, ctx.apiKey.keyId);
  }

  let body: z.infer<typeof updateSchema>;
  try {
    const json = await req.json();
    const result = updateSchema.safeParse(json);
    if (!result.success) {
      const msg = result.error.issues.map((i) => i.message).join("; ");
      return errorResponse(ctx.requestId, 400, "validation_failed", msg, req, ctx.apiKey.keyId);
    }
    body = result.data;
  } catch {
    return errorResponse(ctx.requestId, 400, "validation_failed", "Invalid JSON body.", req, ctx.apiKey.keyId);
  }

  // RE-AUDIT L3 (404 ownership BEFORE entitlement): read-only tenant-scoped
  // ownership probe runs BEFORE the CONTACTS plan gate — a foreign/unknown id
  // answers the uniform 404; updateContact still re-checks ownership (404 on
  // a race).
  const existing = await getContactById(ctx.apiKey.userId!, id);
  if (!existing) {
    return errorResponse(ctx.requestId, 404, "contact_not_found", "Contact not found.", req, ctx.apiKey.keyId);
  }

  const accessErr = await checkPlanAccess(ctx, req);
  if (accessErr) return accessErr;

  try {
    const contact = await updateContact(ctx.apiKey.userId!, id, {
      name: body.name,
      attributes: body.attributes as Record<string, unknown> | undefined,
    });

    if (!contact) {
      return errorResponse(ctx.requestId, 404, "contact_not_found", "Contact not found.", req, ctx.apiKey.keyId);
    }

    return okResponse(ctx.requestId, {
      id: contact.id,
      email: contact.email,
      name: contact.name,
      attributes: contact.attributes,
      source: contact.source,
      marketing_status: contact.marketingStatus,
      created_at: contact.createdAt.toISOString(),
      updated_at: contact.updatedAt.toISOString(),
    });
  } catch (e) {
    if (e instanceof ContactValidationError) {
      return errorResponse(ctx.requestId, 400, "validation_failed", e.message, req, ctx.apiKey.keyId);
    }
    if (e instanceof ContactConflictError) {
      // CORRECTION (audit item 5 — lost-update guard): truthful conflict
      // instead of a silent last-writer-wins clobber (see updateContact).
      return errorResponse(ctx.requestId, 409, "conflict", "Contact was modified concurrently. Re-read and retry.", req, ctx.apiKey.keyId);
    }
    return errorResponse(ctx.requestId, 500, "internal_error", "Failed to update contact.", req, ctx.apiKey.keyId);
  }
});

/**
 * DELETE /api/v1/contacts/:id
 */
export const DELETE = withApiKey("full", async (ctx: ApiContext, req: NextRequest) => {
  const ownerErr = await requireOwner(ctx, req);
  if (ownerErr) return ownerErr;

  const id = extractId(req);
  if (!id) {
    return errorResponse(ctx.requestId, 400, "validation_failed", "Invalid contact ID.", req, ctx.apiKey.keyId);
  }

  // RE-AUDIT L3 (404 ownership BEFORE entitlement): read-only ownership probe
  // before the CONTACTS plan gate — deleteContact still re-checks ownership.
  const existing = await getContactById(ctx.apiKey.userId!, id);
  if (!existing) {
    return errorResponse(ctx.requestId, 404, "contact_not_found", "Contact not found.", req, ctx.apiKey.keyId);
  }

  const accessErr = await checkPlanAccess(ctx, req);
  if (accessErr) return accessErr;

  const deleted = await deleteContact(ctx.apiKey.userId!, id);
  if (!deleted) {
    return errorResponse(ctx.requestId, 404, "contact_not_found", "Contact not found.", req, ctx.apiKey.keyId);
  }

  return okResponse(ctx.requestId, { deleted: true });
});

function extractId(req: NextRequest): number | null {
  const url = new URL(req.url);
  const parts = url.pathname.split("/");
  const idStr = parts[parts.length - 1];
  const id = Number(idStr);
  return Number.isInteger(id) && id > 0 ? id : null;
}
