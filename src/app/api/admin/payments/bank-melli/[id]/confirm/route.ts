import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { getAdmin } from "@/lib/auth/admin";
import { isBankMelliPaymentsEnabled, confirmCardPayment } from "@/lib/payments/bank-melli";
import { logger } from "@/lib/logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/admin/payments/bank-melli/[id]/confirm — manual receipt review.
 * Confirms a MATCHED payment and applies the plan (+ its expiry term) to the
 * user, transactionally. Only matched payments can be confirmed (CAS).
 * The acting admin is persisted on the payment (confirmedByAdminId) and
 * logged — a money-moving action requires an audit trail. Flag OFF → 404.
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
  const result = await confirmCardPayment(paymentId, adminId);
  if (!result.ok) {
    // STRICT-RECHECK ITEM 9: a payment whose plan cannot be applied (outside
    // the creditable set) fails closed — it stays `matched` for out-of-band
    // resolution and can NEVER settle without applying a plan.
    if (result.error === "invalid_plan") {
      return apiError(
        ERROR_CODES.VALIDATION_FAILED,
        "Payment plan cannot be applied. Resolve this payment out of band (refund or adjust).",
        409,
      );
    }
    return apiError(
      ERROR_CODES.VALIDATION_FAILED,
      result.error === "not_found" ? "Payment not found." : "Payment is not awaiting confirmation.",
      result.error === "not_found" ? 404 : 409,
    );
  }
  logger.info("bank_melli_payment_confirmed", {
    component: "payments",
    paymentId,
    adminId,
    route: "/api/admin/payments/bank-melli/[id]/confirm",
  });
  return apiOk({ confirmed: true });
}
