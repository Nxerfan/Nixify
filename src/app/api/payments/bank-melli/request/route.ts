import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { parseBody } from "@/lib/http";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { isBankMelliPaymentsEnabled, createCardPaymentRequest } from "@/lib/payments/bank-melli";
import { logger } from "@/lib/logger";
import { safeErrorRep } from "@/lib/log-sanitizer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/payments/bank-melli/request — { plan, interval }
 * Authenticated user requests a card-to-card payment: returns the merchant
 * Bank Melli card number + the EXACT unique amount to transfer + expiry.
 *
 * Feature flag OFF → 404 (the endpoint does not exist). Fails closed.
 */
export async function POST(req: Request) {
  if (!isBankMelliPaymentsEnabled()) {
    return apiError(ERROR_CODES.NOT_FOUND, "Not found.", 404);
  }
  try {
    const user = await getAuthenticatedUser();
    if (!user) {
      return apiError(ERROR_CODES.UNAUTHORIZED, "Login required.", 401);
    }

    const url = new URL(req.url);
    const plan = url.searchParams.get("plan") ?? "";
    const interval = url.searchParams.get("interval") ?? "";
    // plan/interval are validated inside the lib against the price table.
    const result = await createCardPaymentRequest(user.id, plan, interval);
    if (!result.ok) {
      const status =
        result.error === "feature_disabled" ? 404 :
        result.error === "invalid_plan" ? 400 :
        result.error === "active_payment_exists" ? 409 :
        429; // cooldown_active
      return apiError(
        ERROR_CODES.VALIDATION_FAILED,
        result.error === "active_payment_exists"
          ? "You already have an active payment request."
          : result.error === "cooldown_active"
            ? "Please wait before requesting a new payment."
            : "Invalid plan or interval.",
        status,
      );
    }
    const p = result.payment!;
    return apiOk({
      cardNumber: p.cardNumber,
      totalAmountMinor: p.totalAmountMinor,
      expiresAt: p.expiresAt,
      plan: p.plan,
      interval: p.interval,
    });
  } catch (err) {
    logger.error("bank_melli_request_failed", {
      component: "payments",
      route: "/api/payments/bank-melli/request",
      error: safeErrorRep(err),
    });
    return apiError(ERROR_CODES.INTERNAL, "Something went wrong.", 500);
  }
}
