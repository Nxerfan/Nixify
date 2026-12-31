import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { db } from "@/lib/db";
import { getAdmin } from "@/lib/auth/admin";
import { isBankMelliPaymentsEnabled, expireStalePayments } from "@/lib/payments/bank-melli";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/admin/payments/bank-melli — manual receipt review list.
 * Admin-only. Shows matched (awaiting review), pending, and recently
 * terminal payments. NEVER exposes the SMS body — only the sanitized
 * smsReference. Feature flag OFF → 404.
 */
export async function GET() {
  if (!isBankMelliPaymentsEnabled()) {
    return apiError(ERROR_CODES.NOT_FOUND, "Not found.", 404);
  }
  const admin = await getAdmin();
  if (!admin) {
    return apiError(ERROR_CODES.UNAUTHORIZED, "Admin login required.", 401);
  }
  await expireStalePayments();
  const payments = await db.cardPayment.findMany({
    orderBy: [{ createdAt: "desc" }],
    take: 200,
    select: {
      id: true, userId: true, plan: true, interval: true,
      totalAmountMinor: true, status: true, expiresAt: true,
      matchedAt: true, smsReference: true, confirmedAt: true,
      rejectedAt: true, confirmedByAdminId: true, rejectedByAdminId: true,
      createdAt: true,
    },
  });
  // Review-first ordering: matched (awaiting review) first, then pending,
  // then terminal rows — newest within each group. A plain status sort puts
  // "matched" third alphabetically, which buries the review queue.
  const reviewOrder: Record<string, number> = { matched: 0, pending: 1 };
  payments.sort(
    (a, b) =>
      (reviewOrder[a.status] ?? 2) - (reviewOrder[b.status] ?? 2) ||
      (b.matchedAt?.getTime() ?? b.createdAt.getTime()) -
        (a.matchedAt?.getTime() ?? a.createdAt.getTime()),
  );
  return apiOk({ payments });
}
