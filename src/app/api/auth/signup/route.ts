import { randomUUID } from "crypto";
import { db } from "@/lib/db";
import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { parseBody } from "@/lib/http";
import { signupSchema } from "@/lib/validation";
import { hashPassword } from "@/lib/auth/password";
import { issueOtp } from "@/lib/otp/verifier";
import { resolveRequestUserLocale } from "@/lib/i18n/resolve";
import { preflightOtpSend } from "@/lib/security/gate";
import { getClientIp } from "@/lib/security";
import { logger } from "@/lib/logger";
import { safeErrorRep } from "@/lib/log-sanitizer";
import {
  applySignupFlowCookie,
  storeSignupFlow,
  unusablePlaceholderHash,
} from "@/lib/auth/signup-flow";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/auth/signup — { email, password, fullName? }
 *
 * First-party signup with SAFE CLAIMING (deep-audit H1 — pre-hijacking fix):
 *
 *   form (fullName, email, real password)
 *     → /api/auth/signup ONCE
 *     → user row created/kept UNVERIFIED with NO signup-submitted password
 *       (fresh accounts get a per-row random unusable hash — login requires
 *       emailVerified, so it can never be used)
 *     → the submitted credentials are stored in a per-signup
 *       SignupFlowCredential record keyed by the OTP requestId issued for
 *       THIS signup, and an httpOnly `signup_flow` cookie is set on the
 *       submitting browser
 *     → /api/auth/verify-email consumes the signup OTP (proves inbox
 *       control) and applies the flow credentials ONLY when the verify
 *       request carries that cookie → marks verified + establishes session
 *     → success/dashboard
 *
 * Why (threat model — OWASP account pre-hijacking):
 *   - ATTACKER-FIRST: an attacker signs up victim@x with an attacker
 *     password. Nothing attacker-controlled ever reaches User.passwordHash;
 *     if the victim verifies (with or without a cookie), the attacker's
 *     credentials are never applied.
 *   - ATTACKER-SUPERSEDES: the victim signs up (T1), the attacker re-signs
 *     up the same address (T2). T2 only stores a NEW per-signup record on
 *     the attacker's browser — it cannot erase or replace the victim's T1
 *     record. The victim's verification (their inbox + their browser)
 *     applies THEIR credentials.
 *   - Verification without the cookie is activation-only (the account is
 *     verified; real credentials are set via the existing forgot-password
 *     flow).
 *
 * Security invariants:
 *   - If the email belongs to an ALREADY VERIFIED user, respond UNIFORMLY
 *     with the same 201 the fresh-signup path returns (no enumeration).
 *     Never overwrite a verified account's password via /signup.
 *   - An UNVERIFIED account's passwordHash / fullName are NEVER modified by
 *     /signup (both first creation and re-signup).
 *   - The OTP contract (6 ASCII digits, 10-min TTL, max 5 attempts, HMAC,
 *     single-use, purpose="signup") is unchanged.
 */
export async function POST(req: Request) {
  try {

    const [data, err] = await parseBody(req as any, signupSchema);
    if (err) return err;

    const { email, password, fullName } = data;
    const ip = getClientIp(req as any);

    // Security gate (§4 IP, §5 device, §6 VPN, §7 disposable)
    const blocked = await preflightOtpSend(req as any, email);
    if (blocked) return blocked;

    // Explicit `select` — we only need id + emailVerified here.
    const existing = await db.user.findUnique({
      where: { email },
      select: { id: true, emailVerified: true },
    });
    // SECURITY INVARIANT: a verified user's password is NEVER overwritten via
    // /signup. This prevents account-takeover via the signup endpoint.
    //
    // ENUMERATION RESISTANCE (strict recheck item 3): a verified email gets
    // the EXACT SAME 201 response as a fresh signup — the endpoint must not
    // confirm whether an address has an account. No user row is touched and
    // no OTP email is sent on this path; the response body, status, and
    // shape are byte-identical to the happy path.
    if (existing && existing.emailVerified) {
      // Equalize CPU work with the real path (one bcrypt hash) so timing
      // does not trivially distinguish the branches.
      await hashPassword(password);
      // RE-AUDIT round 2 (cookie parity): the pre-fix branch returned the
      // identical 201 body WITHOUT the signup_flow Set-Cookie that the fresh
      // path always sends — the response header itself was the enumeration
      // channel (a probe could tell "address exists" from the missing
      // Set-Cookie without parsing anything). Mint a flow cookie here too:
      // a fresh random requestId signed with the flow key, NO flow record
      // (there is nothing to claim — no OTP is issued and no credentials are
      // stored on this path), so verify-email can never apply it. Byte-level
      // response parity restored.
      const res = apiOk({ message: "Verification code sent. Check your inbox." }, 201);
      const decoyRequestId = randomUUID();
      applySignupFlowCookie(res as unknown as import("next/server").NextResponse, decoyRequestId);
      return res;
    }

    let user: { id: number };
    if (existing && !existing.emailVerified) {
      // SAFE CLAIMING (deep-audit H1): a re-signup NEVER touches the live
      // passwordHash/fullName of the existing (unverified) account. The new
      // credentials live in a per-signup flow record and are applied only at
      // verification, bound to the submitting browser's cookie.
      user = existing;
    } else {
      // New user: create with a per-row RANDOM unusable hash — never the
      // signup-submitted password (login is gated on emailVerified, so this
      // placeholder cannot be used by anyone). emailVerified starts false —
      // OTP verification flips it and applies the flow credentials.
      const created = await db.user.create({
        data: {
          email,
          passwordHash: await unusablePlaceholderHash(),
          emailVerified: false,
        },
        select: { id: true },
      });
      user = created;
    }

    let requestId: string;
    try {
      // Phase 13: resolve locale for localized OTP email.
      const locale = await resolveRequestUserLocale({ request: req, userId: user.id });
      const issued = await issueOtp({ email, purpose: "signup", userId: user.id, ip, locale, environment: null });
      requestId = issued.requestId;
    } catch (e: any) {
      if (e?.message === "rate_limited") {
        return apiError(
          ERROR_CODES.RATE_LIMITED,
          "Too many codes requested. Please wait a minute and try again.",
          429,
        );
      }
      if (e?.message === "locked") {
        return apiError(
          ERROR_CODES.LOCKED,
          "Too many attempts. Please try again later.",
          423,
        );
      }
      // Detect missing SMTP env vars — common on Vercel Preview
    if (e instanceof Error && e.message.includes("Missing required env var: SMTP_")) {
      logger.error("auth_signup_smtp_config_missing", {
        component: "auth",
        route: "/api/auth/signup",
        error: safeErrorRep(e, "config_error"),
      });
      return apiError(ERROR_CODES.MAIL_CONFIG_MISSING, "Email delivery is not configured on this deployment. Contact the administrator.", 503);
    }
    logger.error("auth_signup_issue_otp_failed", {
      component: "auth",
      route: "/api/auth/signup",
      error: safeErrorRep(e),
    });
      return apiError(
        ERROR_CODES.INTERNAL,
        "Could not send verification email. Check SMTP configuration.",
        500,
      );
    }

    // SAFE CLAIMING: persist this signup's submitted credentials keyed by
    // the OTP requestId issued above, and bind the browser with the
    // httpOnly flow cookie. Applied at verify-email only when the same
    // browser presents the cookie AND a valid OTP is consumed.
    const passwordHash = await hashPassword(password);
    await storeSignupFlow({
      requestId,
      userId: user.id,
      passwordHash,
      fullName: fullName !== undefined ? fullName : undefined,
    });

    const res = apiOk({ message: "Verification code sent. Check your inbox." }, 201);
    // SAFE CLAIMING: bind the submitting browser — httpOnly, SameSite=Lax,
    // scoped to /api/auth, TTL = the apply window.
    applySignupFlowCookie(res as unknown as import("next/server").NextResponse, requestId);
    return res;

  } catch (err) {
    logger.error("auth_signup_failed", {
      component: "auth",
      route: "/api/auth/signup",
      error: safeErrorRep(err),
    });
    return apiError(ERROR_CODES.INTERNAL, "Something went wrong. Please try again.", 500);
  }
}
