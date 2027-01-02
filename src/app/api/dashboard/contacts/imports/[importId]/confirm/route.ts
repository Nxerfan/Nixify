import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { checkRetainedAccess, retainedAccessDeniedResponse } from "@/lib/entitlements/retained";
import { FEATURE_KEYS } from "@/lib/entitlements/config";
import { confirmImport, getImport } from "@/lib/imports";
import { getGroup } from "@/lib/groups";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const confirmSchema = z.object({
  targetGroupId: z.string().trim().min(1, "targetGroupId must be non-empty").optional(),
  // Audit item 4b — update-existing-contacts mode: when true, staged rows
  // whose email matches an EXISTING contact UPDATE that contact's name and
  // attributes during processing (instead of being skipped as duplicates).
  updateExisting: z.boolean().optional(),
});

/**
 * POST /api/dashboard/contacts/imports/:importId/confirm
 *
 * Atomically transition an import from `preview_ready` → `queued`.
 * The processor (invoked separately via /api/internal/imports/process)
 * claims queued imports and writes the actual Contact rows.
 *
 * Optional body:
 *   { "targetGroupId": "<uuid>" }  — override the target group set at upload
 *
 * Validation:
 *   - Import must exist and belong to the user (404 otherwise).
 *   - Import must be in `preview_ready` state (409 otherwise).
 *   - If targetGroupId is provided (at confirm OR was set at upload),
 *     GROUPS access is also required.
 *
 * Idempotent: returns 409 `invalid_state` if the import was not in
 * preview_ready state (already confirmed, cancelled, etc).
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ importId: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json(
      { error: { code: "unauthorized", message: "Login required." } },
      { status: 401 },
    );
  }

  const { importId } = await params;
  if (!importId) {
    return NextResponse.json(
      { error: { code: "validation_failed", message: "importId is required." } },
      { status: 400 },
    );
  }

  // ---- Body parse (optional) ----
  let body: z.infer<typeof confirmSchema>;
  try {
    const text = await req.text();
    if (text.trim().length === 0) {
      body = {};
    } else {
      const json = JSON.parse(text);
      const result = confirmSchema.safeParse(json);
      if (!result.success) {
        const msg = result.error.issues.map((i) => i.message).join("; ");
        return NextResponse.json(
          { error: { code: "validation_failed", message: msg } },
          { status: 400 },
        );
      }
      body = result.data;
    }
  } catch {
    return NextResponse.json(
      { error: { code: "validation_failed", message: "Invalid JSON body." } },
      { status: 400 },
    );
  }

  // ---- Ownership check ----
  // RE-AUDIT L3 (404 ownership BEFORE entitlement): the CONTACT_IMPORT plan
  // gate moved BELOW this tenant-scoped ownership check — a foreign/unknown
  // importId must answer the uniform 404 import_not_found before any
  // entitlement signal (403).
  const existing = await getImport(user.id, importId);
  if (!existing) {
    return NextResponse.json(
      { error: { code: "import_not_found", message: "Import not found." } },
      { status: 404 },
    );
  }

  const access = await checkRetainedAccess(user.id, FEATURE_KEYS.CONTACT_IMPORT, "write");
  if (!access.allowed) {
    return retainedAccessDeniedResponse(access, "Contact imports", "Contact Import is not available on your current account.");
  }

  // ---- Target group resolution ----
  // `undefined` → preserve existing value; `null` → clear; `number` → set.
  let targetGroupIdInt: number | null | undefined = undefined;

  if (body.targetGroupId !== undefined) {
    // Explicit override at confirm time — requires GROUPS access + group must exist.
    // RE-AUDIT L3: the GROUPS gate also runs after the tenant-scoped group
    // lookup so a foreign/unknown targetGroupId answers the uniform 404
    // group_not_found before the GROUPS entitlement signal (403).
    const targetGroup = await getGroup(user.id, body.targetGroupId);
    if (!targetGroup) {
      return NextResponse.json(
        { error: { code: "group_not_found", message: "Target group not found." } },
        { status: 404 },
      );
    }

    const groupsAccess = await checkRetainedAccess(user.id, FEATURE_KEYS.GROUPS, "read");
    if (!groupsAccess.allowed) {
      return retainedAccessDeniedResponse(groupsAccess, "Groups", "Groups is not available on your current account — cannot target a group.");
    }
    targetGroupIdInt = targetGroup.id;
  } else if (existing.targetGroupId) {
    // Inheriting the upload-time group — also requires GROUPS access.
    const groupsAccess = await checkRetainedAccess(user.id, FEATURE_KEYS.GROUPS, "read");
    if (!groupsAccess.allowed) {
      // User lost GROUPS access between upload and confirm — clear the target.
      targetGroupIdInt = null;
    }
    // Otherwise preserve the existing value (targetGroupIdInt stays undefined).
    // The Group's existence is enforced by the FK; if it was deleted, the
    // ContactImport.targetGroupId column would already be NULL (ON DELETE SET NULL).
  }

  // ---- Atomic conditional state transition (preview_ready → queued) ----
  const result = await confirmImport(user.id, importId, targetGroupIdInt, body.updateExisting === true);

  if (!result.confirmed) {
    return NextResponse.json(
      { error: { code: "invalid_state", message: `Cannot confirm an import in state '${existing.status}'.` } },
      { status: 409 },
    );
  }

  return NextResponse.json({ confirmed: true, import_id: result.importId });
}
