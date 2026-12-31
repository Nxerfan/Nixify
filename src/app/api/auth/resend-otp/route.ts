import { db } from "@/lib/db";
import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { parseBody } from "@/lib/http";
import { resendOtpSchema } from "@/lib/validation";
import { issueOtp } from "@/lib/otp/verifier";
import { resolveRequestUserLocale } from "@/lib/i18n/resolve";
import { preflightOtpSend } from "@/lib/security/gate";
import { getClientIp } from "@/lib/security";
import { logger } from "@/lib/logger";
import { safeErrorRep } from "@/lib/log-sanitizer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/auth/resend-otp — { email, purpose }
 * Re-issues an OTP for the given purpose. For signup/login we require an account
 * to exist (so we can attach the userId); for reset we still send if the account
 * exists (handled the same way here). Rate-limited via issueOtp.
 */
export async function POST(req: Request) {
  try {

    const [data, err] = await parseBody(req as any, resendOtpSchema);
    if (err) return err;

    const { email, purpose } = data;
    const ip = getClientIp(req as any);

    // Security gate (§4 IP, §5 device, §6 VPN, §7 disposable)
    const blocked = await preflightOtpSend(req as any, email);
    if (blocked) return blocked;

    const user = await db.user.findUnique({
      where: { email },
      select: { id: true, emailVerified: true },
    });

    // For signup resend: an unverified user may legitimately not exist yet if they
    // never completed signup — but our flow always creates the user first, so a
    // missing user means nothing to resend to. Return a soft 200 to avoid leaking.
    if (!user) {
      return apiOk({ message: "If an account exists, a new code was sent." });
    }

    // For login/reset we also require an account (handled above). For signup we
    // only resend if the account is not yet verified.
    //
    // ENUMERATION RESISTANCE: a verified account returns the SAME soft 200 as
    // a nonexistent one. Telling the caller "already verified — log in" would
    // leak that the address has a VERIFIED account (a strictly stronger oracle
    // than existence). Verified users have the login-otp path.
    if (purpose === "signup" && user.emailVerified) {
      return apiOk({ message: "If an account exists, a new code was sent." });
    }

    // ─── Login eligibility (enumeration resistance) ───────────────────────
    //
    // A login OTP authenticates an EXISTING VERIFIED account. An unverified
    // account can never legitimately authenticate via a login OTP — issuing
    // one would be a waste and would leak that the account exists + is
    // unverified (the OTP email would be sent, which is distinguishable from
    // the soft-200 nonexistent path).
    //
    // Return the SAME soft 200 as the nonexistent path so the caller cannot
    // distinguish nonexistent / unverified / verified-but-no-OTP-sent.
    // issueOtp() is NOT called for unverified login requests.
    if (purpose === "login" && !user.emailVerified) {
      return apiOk({ message: "If an account exists, a new code was sent." });
    }

    try {
      // Phase 13: resolve locale for localized OTP email.
      const locale = await resolveRequestUserLocale({ request: req, userId: user.id });
      await issueOtp({ email, purpose, userId: user.id, isResend: true, ip, locale, environment: null });
    } catch (e: any) {
      if (e?.message === "recipient_complained") {
        return apiError(
          ERROR_CODES.FORBIDDEN,
          "This address has filed a spam complaint and cannot receive email, including login codes.",
          403,
        );
      }
      if (e?.message === "rate_limited") {
        return apiError(
          ERROR_CODES.RATE_LIMITED,
          "Too many codes requested. Please wait a minute and try again.",
          429,
        );
      }
      if (e?.message === "locked") {
        return apiError(ERROR_CODES.LOCKED, "Too many attempts. Please try again later.", 423);
      }
      // Detect missing env vars — log a BOUNDED diagnostic, return a generic
      // message to the client (do NOT leak env var names).
      if (e instanceof Error && e.message.includes("Missing required env var:")) {
        logger.error("auth_resend_otp_config_missing", {
          component: "auth",
          route: "/api/auth/resend-otp",
          error: safeErrorRep(e, "config_error"),
        });
        return apiError(ERROR_CODES.MAIL_CONFIG_MISSING, "Email delivery is not configured. Contact the administrator.", 503);
      }
      logger.error("auth_resend_otp_issue_failed", {
        component: "auth",
        route: "/api/auth/resend-otp",
        error: safeErrorRep(e),
      });
      return apiError(ERROR_CODES.INTERNAL, "Could not send verification email.", 500);
    }

    // ENUMERATION RESISTANCE (audited fix): the success path used to return a
    // DIFFERENT message ("A new code was sent to your inbox.") than the
    // nonexistent/unverified/verified paths ("If an account exists, a new code
    // was sent."). Since this branch is only reachable for addresses with a
    // matching account state, the distinct text was an existence oracle for:
    // purpose=reset with any existing account, purpose=signup with an existing
    // unverified account, and purpose=login with a verified account. All
    // branches now return the identical soft response.
    return apiOk({ message: "If an account exists, a new code was sent." });

  } catch (err) {
    // Safe logging: bounded safeErrorRep — never raw err.message or stack.
    logger.error("auth_resend_otp_failed", {
      component: "auth",
      route: "/api/auth/resend-otp",
      error: safeErrorRep(err),
    });
    return apiError(ERROR_CODES.INTERNAL, "Something went wrong. Please try again.", 500);
  }
}
