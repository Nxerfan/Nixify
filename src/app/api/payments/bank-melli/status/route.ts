import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { db } from "@/lib/db";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { isBankMelliPaymentsEnabled, expireStalePaymentsForUser } from "@/lib/payments/bank-melli";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/payments/bank-melli/status — the caller's own payments (flag-gated). */
export async function GET() {
  if (!isBankMelliPaymentsEnabled()) {
    return apiError(ERROR_CODES.NOT_FOUND, "Not found.", 404);
  }
  const user = await getAuthenticatedUser();
  if (!user) {
    return apiError(ERROR_CODES.UNAUTHORIZED, "Login required.", 401);
  }
  await expireStalePaymentsForUser(user.id);
  const payments = await db.cardPayment.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: "desc" },
    take: 10,
    select: {
      id: true, plan: true, interval: true,
      totalAmountMinor: true, status: true, expiresAt: true,
      matchedAt: true, confirmedAt: true, rejectedAt: true, createdAt: true,
    },
  });
  return apiOk({ payments });
}
