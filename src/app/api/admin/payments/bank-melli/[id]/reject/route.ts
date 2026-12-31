import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { getAdmin } from "@/lib/auth/admin";
import { isBankMelliPaymentsEnabled, rejectCardPayment } from "@/lib/payments/bank-melli";
import { logger } from "@/lib/logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/admin/payments/bank-melli/[id]/reject — manual receipt review.
 * Rejects a MATCHED payment. Never changes the user's plan. The acting admin
 * is persisted on the payment (rejectedByAdminId) and logged — audit trail.
 * Flag OFF → 404.
 */
export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!isBankMelliPaymentsEnabled()) {
    return apiError(ERROR_CODES.NOT_FOUND, "Not found.", 404);
  }
  const admin = await getAdmin();
  if (!admin) {
    return apiError(ERROR_CODES.UNAUTHORIZED, "Admin login required.", 401);
  }
  const { id } = await params;
  const paymentId = Number(id);
  if (!Number.isInteger(paymentId) || paymentId < 1) {
    return apiError(ERROR_CODES.VALIDATION_FAILED, "Invalid payment id.", 400);
  }
  const adminId = Number(admin.sub);
  const result = await rejectCardPayment(paymentId, adminId);
  if (!result.ok) {
    return apiError(
      ERROR_CODES.VALIDATION_FAILED,
      result.error === "not_found" ? "Payment not found." : "Payment is not awaiting review.",
      result.error === "not_found" ? 404 : 409,
    );
  }
  logger.info("bank_melli_payment_rejected", {
    component: "payments",
    paymentId,
    adminId,
    route: "/api/admin/payments/bank-melli/[id]/reject",
  });
  return apiOk({ rejected: true });
}
