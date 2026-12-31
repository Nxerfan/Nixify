import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { parseBody } from "@/lib/http";
import { z } from "zod";
import { isBankMelliPaymentsEnabled, processIncomingBankSms } from "@/lib/payments/bank-melli";
import { isInsecureSecretValue } from "@/lib/security/secret-strength";
import { rateLimit } from "@/lib/ratelimit";
import { getClientIp } from "@/lib/security";
import { logger } from "@/lib/logger";
import { safeErrorRep } from "@/lib/log-sanitizer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/payments/bank-melli/sms — authenticated SMS webhook.
 *
 * Auth: `Authorization: Bearer <SMS_WEBHOOK_SECRET>` or `x-sms-secret` header.
 * The secret must pass the platform-wide strength bar (fail closed on
 * placeholder OR short values — the feature flag enforces the same). The
 * comparison is constant-time. The webhook is rate-limited per IP to blunt
 * secret brute-force. Only the sanitized alphanumeric reference + the parsed
 * amount are ever persisted; the raw SMS body is NEVER stored or logged.
 *
 * Body: { amountMinor: number, reference: string }
 *
 * The bank reference is REQUIRED (strict recheck item 8): without one an
 * incoming SMS cannot be deduped, so it is refused (400) rather than
 * matched — a credit that cannot be made exactly-once must never be applied.
 *
 * Feature flag OFF → 404.
 */
const smsSchema = z.object({
  // Max total = price cap (2_000_000_000) + max suffix (999), rounded up —
  // an operator pricing at the cap must not create un-matchable payments.
  amountMinor: z.number().int().min(1).max(2_100_000_000),
  reference: z.string().min(1).max(128),
});

/** Webhook brute-force guard: 20 attempts per IP per minute. */
const SMS_WEBHOOK_RATE_LIMIT = 20;

/** Constant-time comparison for equal-length ASCII secrets. */
function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function smsSecretAuthorized(req: Request): Promise<boolean> {
  const secret = process.env.SMS_WEBHOOK_SECRET;
  // Fail closed on missing/placeholder/short secrets (same bar as the flag).
  if (!secret || isInsecureSecretValue(secret)) return false;
  const auth = req.headers.get("authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : null;
  const header = req.headers.get("x-sms-secret");
  const candidate = bearer ?? header;
  if (!candidate) return false;
  return timingSafeEqualString(candidate, secret);
}

export async function POST(req: Request) {
  if (!isBankMelliPaymentsEnabled()) {
    return apiError(ERROR_CODES.NOT_FOUND, "Not found.", 404);
  }

  // Rate-limit per IP BEFORE any secret comparison work (blunts brute-force).
  const ip = getClientIp(req as any);
  if (ip) {
    const rl = await rateLimit(
      `sms_webhook:${ip}`,
      SMS_WEBHOOK_RATE_LIMIT,
      60_000,
    );
    if (!rl.allowed) {
      return apiError(ERROR_CODES.RATE_LIMITED, "Too many requests.", 429);
    }
  }

  if (!(await smsSecretAuthorized(req))) {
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
