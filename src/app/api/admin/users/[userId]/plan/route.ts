import { NextRequest, NextResponse } from "next/server";
import { getAdmin } from "@/lib/auth/admin";
import { adminSetUserPlan, type GrantablePlan } from "@/lib/billing/admin-plan";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STATUS_BY_ERROR: Record<string, number> = {
  invalid_plan: 400,
  invalid_interval: 400,
  invalid_reason: 400,
  not_found: 404,
};

/**
 * H16 (deep audit) — POST /api/admin/users/[userId]/plan
 *
 * Admin plan grant/revoke with an audit trail: body
 * { plan: "FREE"|"PRO"|"MAX", interval?: "monthly"|"yearly", reason: string }.
 * - PRO/MAX require the interval (the SAME 30/365-day term semantics the
 *   Bank Melli confirm path applies);
 * - FREE clears the expiry (revocation);
 * - the acting admin id, timestamp, and reason are persisted on the user row.
 * This is the REAL upgrade path for the flag-OFF deployment — no fake
 * checkout anywhere.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ userId: string }> },
) {
  const admin = await getAdmin();
  if (!admin) {
    return NextResponse.json(
      { error: { code: "unauthorized", message: "Admin login required." } },
      { status: 401 },
    );
  }

  const { userId: userIdRaw } = await params;
  const userId = Number(userIdRaw);
  if (!Number.isInteger(userId) || userId <= 0) {
    return NextResponse.json(
      { error: { code: "validation_failed", message: "Invalid user id." } },
      { status: 400 },
    );
  }

  let body: { plan?: unknown; interval?: unknown; reason?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: { code: "validation_failed", message: "Invalid JSON body." } },
      { status: 400 },
    );
  }

  const plan = typeof body.plan === "string" ? (body.plan as GrantablePlan) : undefined;
  const interval =
    body.interval === "monthly" || body.interval === "yearly" ? body.interval : undefined;
  const reason = typeof body.reason === "string" ? body.reason : "";

  if (!plan) {
    return NextResponse.json(
      { error: { code: "validation_failed", message: "plan is required (FREE | PRO | MAX)." } },
      { status: 400 },
    );
  }

  const result = await adminSetUserPlan(Number(admin.sub), userId, {
    plan,
    interval,
    reason,
  });

  if (!result.ok) {
    const status = STATUS_BY_ERROR[result.error!] ?? 400;
    return NextResponse.json(
      { error: { code: result.error, message: `Plan change refused: ${result.error}.` } },
      { status },
    );
  }
  return NextResponse.json(result);
}
