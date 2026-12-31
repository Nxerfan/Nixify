import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { parseBody } from "@/lib/http";
import { z } from "zod";
import { isBankMelliPaymentsEnabled, processIncomingBankSms } from "@/lib/payments/bank-melli";
import { isKnownInsecureSecret } from "@/lib/security/secret-strength";
import { logger } from "@/lib/logger";
import { safeErrorRep } from "@/lib/log-sanitizer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/payments/bank-melli/sms — authenticated SMS webhook.
 *
 * Auth: `Authorization: Bearer <SMS_WEBHOOK_SECRET>` or `x-sms-secret` header.
 * The secret must NOT be a known placeholder (fail closed). The raw SMS body
 * is accepted for parsing context but is NEVER stored or logged — only the
 * sanitized alphanumeric reference + the parsed amount are used.
 *
 * Body: { amountMinor: number, reference?: string }
 *
 * Feature flag OFF → 404.
 */
const smsSchema = z.object({
  amountMinor: z.number().int().min(1).max(2_000_000_000),
  reference: z.string().max(128).optional(),
});

function smsSecretAuthorized(req: Request): boolean {
  const secret = process.env.SMS_WEBHOOK_SECRET;
  if (!secret || isKnownInsecureSecret(secret)) return false; // fail closed
  const auth = req.headers.get("authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : null;
  const header = req.headers.get("x-sms-secret");
  return bearer === secret || header === secret;
}

export async function POST(req: Request) {
  if (!isBankMelliPaymentsEnabled()) {
    return apiError(ERROR_CODES.NOT_FOUND, "Not found.", 404);
  }
  if (!smsSecretAuthorized(req)) {
    return apiError(ERROR_CODES.UNAUTHORIZED, "Unauthorized.", 401);
  }
  try {
    const [data, err] = await parseBody(req as any, smsSchema);
    if (err) return err;

    const result = await processIncomingBankSms(data.amountMinor, data.reference);
    // Uniform 200 for matched AND duplicate-SMS (no-match reveals nothing
    // about which amounts are pending — the webhook caller is trusted, but we
    // still keep the response minimal + secret-free).
    return apiOk({
      matched: result.ok,
      paymentId: result.matched?.paymentId ?? null,
    });
  } catch (err) {
    logger.error("bank_melli_sms_failed", {
      component: "payments",
      route: "/api/payments/bank-melli/sms",
      error: safeErrorRep(err),
    });
    return apiError(ERROR_CODES.INTERNAL, "Something went wrong.", 500);
  }
}
