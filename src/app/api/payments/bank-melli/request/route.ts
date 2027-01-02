import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { parseBody } from "@/lib/http";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { isBankMelliPaymentsEnabled, createCardPaymentRequest } from "@/lib/payments/bank-melli";
import { rateLimit } from "@/lib/ratelimit";
import { logger } from "@/lib/logger";
import { safeErrorRep } from "@/lib/log-sanitizer";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const requestBodySchema = z.object({
  plan: z.string().trim().min(1).max(32),
  interval: z.string().trim().min(1).max(16),
});

/**
 * POST /api/payments/bank-melli/request — { plan, interval }
 * Authenticated user requests a card-to-card payment: returns the merchant
 * Bank Melli card number + the EXACT unique amount to transfer + expiry.
 *
 * Re-audit F-A1 — per-user rate limit (5/min): the endpoint had NO limiter
 * at all; every call costs multiple DB reads and was unbounded per session
 * (the one-pending + cooldown gates reject AFTER the reads). Re-audit F-A2 —
 * the docblock documents a JSON body `{ plan, interval }` but the handler
 * read URL searchParams (body ignored → 400 invalid_plan for the documented
 * call shape). The handler now parses the documented JSON body contract.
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

    // Re-audit F-A1 — per-user rate limit before any DB work.
    const rl = await rateLimit(`bm_request:${user.id}`, 5, 60_000);
    if (!rl.allowed) {
      const res = apiError(
        ERROR_CODES.VALIDATION_FAILED,
        "Too many payment requests. Please slow down.",
        429,
      );
      res.headers.set("Retry-After", String(rl.retryAfterSeconds));
      return res;
    }

    // Re-audit F-A2 — the documented JSON body contract ({ plan, interval }).
    const [body, bodyError] = await parseBody(req as never, requestBodySchema);
    if (bodyError) return bodyError;
    const { plan, interval } = body;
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
