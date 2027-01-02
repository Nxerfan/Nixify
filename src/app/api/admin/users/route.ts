import { NextRequest, NextResponse } from "next/server";
import { getAdmin } from "@/lib/auth/admin";
import { db } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * RE-AUDIT HIGH (purchase UI / admin grant UI): GET /api/admin/users?email=
 *
 * The manual-activation contract (the pricing page truthfully states "Paid
 * plan activation is currently handled manually") previously had NO operator
 * surface: the only grant path was POST /api/admin/users/[userId]/plan —
 * which needs the numeric userId an admin had no way to look up without
 * direct DB access. This endpoint closes that gap for the admin dashboard:
 *
 *   - admin-cookie gated (same getAdmin contract as every other /api/admin
 *     surface; no enumeration concern — unauthenticated callers never reach
 *     the lookup);
 *   - bounded response: identity + plan state only (NO passwordHash, NO
 *     sessionVersion, NO lastActiveAt — plan-grant UI needs nothing else);
 *   - unknown email → 404 not_found (same shape as account-lock GET).
 */
export async function GET(req: NextRequest) {
  const admin = await getAdmin();
  if (!admin) {
    return NextResponse.json(
      { error: { code: "unauthorized", message: "Admin login required." } },
      { status: 401 },
    );
  }

  const email = req.nextUrl.searchParams.get("email")?.trim().toLowerCase() ?? "";
  if (!email || email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json(
      { error: { code: "validation_failed", message: "Missing or invalid ?email=." } },
      { status: 400 },
    );
  }

  const user = await db.user.findUnique({
    where: { email },
    select: {
      id: true,
      email: true,
      fullName: true,
      emailVerified: true,
      plan: true,
      planExpiresAt: true,
      planChangedByAdminId: true,
      planChangedAt: true,
      planChangeReason: true,
      lockedReason: true,
      lockedUntil: true,
      createdAt: true,
    },
  });
  if (!user) {
    return NextResponse.json(
      { error: { code: "not_found", message: "User not found." } },
      { status: 404 },
    );
  }

  const now = new Date();
  const planExpired = !!(user.planExpiresAt && user.planExpiresAt.getTime() <= now.getTime());
  return NextResponse.json({
    user: {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      emailVerified: user.emailVerified,
      plan: user.plan,
      planExpiresAt: user.planExpiresAt,
      planExpired,
      effectivePlan: user.plan === "FREE" || planExpired ? "FREE" : user.plan,
      planChangedByAdminId: user.planChangedByAdminId,
      planChangedAt: user.planChangedAt,
      planChangeReason: user.planChangeReason,
      locked: !!user.lockedReason && (!user.lockedUntil || user.lockedUntil.getTime() > now.getTime()),
      createdAt: user.createdAt,
    },
  });
}
