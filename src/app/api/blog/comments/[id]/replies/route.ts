import { NextRequest } from "next/server";
import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { listReplies, REPLIES_MAX_FETCH } from "@/lib/blog/comments";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/blog/comments/[id]/replies?page=N
 * Public — list direct replies to a comment (one level, hidden excluded).
 *
 * deep-audit M-BI-2 — the silent REPLIES_MAX_FETCH cap is gone: the response
 * carries {replies, total, hasMore} and accepts a 1-based reply page so the
 * client can load the remaining replies (previously everything past the
 * first 50 was invisible forever).
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const parentId = Number(id);
  if (!Number.isInteger(parentId) || parentId <= 0) {
    return apiError(ERROR_CODES.VALIDATION_FAILED, "Invalid comment id.", 400);
  }
  const url = new URL(req.url);
  const pageRaw = url.searchParams.get("page");
  // Validate the page the same way the comments list route does: integer ≥ 1.
  const page = pageRaw === null ? 1 : Number(pageRaw);
  if (!Number.isFinite(page) || !Number.isInteger(page) || page < 1) {
    return apiError(
      ERROR_CODES.VALIDATION_FAILED,
      "page must be a positive integer.",
      400,
    );
  }
  const result = await listReplies(parentId, page);
  return apiOk({
    replies: result.replies,
    total: result.total,
    hasMore: result.hasMore,
    // Page size is fixed by the service bound — echoed for the client.
    pageSize: REPLIES_MAX_FETCH,
  });
}
