import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { checkRetainedAccess, retainedAccessDeniedResponse } from "@/lib/entitlements/retained";
import { FEATURE_KEYS } from "@/lib/entitlements/config";
import {
  listVersions,
  TEMPLATE_VERSIONS_MAX_PAGE,
} from "@/lib/transactional-templates";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/dashboard/templates/:id/versions?page=N
 *
 * List a template's immutable versions, newest first, ONE PAGE at a time
 * (page size 20, page 1..50 — deep-audit M-Messaging-7; previously this
 * returned the ENTIRE version history in one unbounded response).
 * Tenant-scoped: returns 404 if the template is not owned.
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
      { error: { code: "validation_failed", message: "Invalid template ID." } },
      { status: 400 },
    );
  }

  // deep-audit M-Messaging-7 — ?page= is validated (integer 1..50).
  const pageParam = new URL(req.url).searchParams.get("page");
  let page = 1;
  if (pageParam !== null) {
    const parsed = Number(pageParam);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > TEMPLATE_VERSIONS_MAX_PAGE) {
      return NextResponse.json(
        {
          error: {
            code: "validation_failed",
            message: `page must be an integer between 1 and ${TEMPLATE_VERSIONS_MAX_PAGE}.`,
          },
        },
        { status: 400 },
      );
    }
    page = parsed;
  }

  // RE-AUDIT L3 (404 ownership BEFORE entitlement): the MESSAGING_EMAILS plan
  // gate moved below the tenant-scoped lookup — a foreign/unknown id must
  // answer the uniform 404 template_not_found before any entitlement signal.
  const result = await listVersions(user.id, id, { page });
  if (result === null) {
    return NextResponse.json(
      { error: { code: "template_not_found", message: "Template not found." } },
      { status: 404 },
    );
  }

  const access = await checkRetainedAccess(user.id, FEATURE_KEYS.MESSAGING_EMAILS, "read");
  if (!access.allowed) {
    return retainedAccessDeniedResponse(access, "Transactional templates", "Transactional templates are not available on your current account.");
  }

  return NextResponse.json({
    versions: result.versions.map((v) => ({
      version: v.version,
      subject: v.subject,
      variables: v.variables,
      created_at: v.createdAt.toISOString(),
    })),
    // deep-audit M-Messaging-7 — pagination metadata.
    total: result.total,
    page: result.page,
    page_size: result.pageSize,
  });
}
