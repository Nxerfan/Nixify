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
    orderBy: [{ status: "asc" }, { matchedAt: "desc" }, { createdAt: "desc" }],
    take: 200,
    select: {
      id: true, userId: true, plan: true, interval: true,
      totalAmountMinor: true, status: true, expiresAt: true,
      matchedAt: true, smsReference: true, confirmedAt: true,
      rejectedAt: true, createdAt: true,
    },
  });
  return apiOk({ payments });
}
