import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { getAdmin } from "@/lib/auth/admin";
import { isBankMelliPaymentsEnabled, confirmCardPayment } from "@/lib/payments/bank-melli";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/admin/payments/bank-melli/[id]/confirm — manual receipt review.
 * Confirms a MATCHED payment and applies the plan to the user.
 * Only matched payments can be confirmed (CAS). Flag OFF → 404.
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
  const result = await confirmCardPayment(paymentId);
  if (!result.ok) {
    return apiError(
      ERROR_CODES.VALIDATION_FAILED,
      result.error === "not_found" ? "Payment not found." : "Payment is not awaiting confirmation.",
      result.error === "not_found" ? 404 : 409,
    );
  }
  return apiOk({ confirmed: true });
}
