import { NextRequest, NextResponse } from "next/server";
import { getAdmin } from "@/lib/auth/admin";
import { getBroadcastReviewDetail } from "@/lib/broadcasts/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * H11 (deep audit) — admin review DETAIL endpoint. The review flow used to
 * expose only name/subject/audience/counts: an admin approved or rejected
 * campaigns they could not read. This returns the FULL content (the exact
 * html/text the dispatch will send), the resolved sender identity, the
 * schedule, the audience (incl. target group name), the owner tenant, and
 * bounded risk signals (link inventory).
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ broadcastId: string }> }) {
  const admin = await getAdmin();
  if (!admin) {
    return NextResponse.json({ error: { code: "unauthorized", message: "Admin login required." } }, { status: 401 });
  }

  const { broadcastId } = await params;
  const detail = await getBroadcastReviewDetail(broadcastId);
  if (!detail) {
    return NextResponse.json({ error: { code: "not_found", message: "Broadcast not found." } }, { status: 404 });
  }
  return NextResponse.json(detail);
}
