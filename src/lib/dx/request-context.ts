import { getClientIp } from "@/lib/security";
import { NextRequest, NextResponse } from "next/server";
import { createHash } from "crypto";
import { db } from "@/lib/db";
import { verifyApiKey, hasScope, newRequestId, type VerifiedKey } from "./api-keys";
import { logger } from "@/lib/logger";
import { safeErrorRep } from "@/lib/log-sanitizer";

/**
 * SYSTEM-KEY budgets (deep-audit M-Auth-5) — ownerless admin-managed keys
 * are bounded per key per time window (shared DB buckets) instead of being
 * truly unlimited. Generous enough for legit platform integrations, far
 * below "unbounded OTP mail".
 */
export const SYSTEM_KEY_PER_MINUTE = 300;
export const SYSTEM_KEY_PER_HOUR = 6_000;

/**
 * USER-KEY budgets (re-audit: API key rate). USER-owned keys previously had
 * NO per-key bucket at all — only per-IP limits + the monthly entitlement.
 * The monthly quota bounds VOLUME but not RATE: a leaked/stolen key (or a
 * runaway integration) could burn the owner's entire monthly allowance in
 * seconds and hammer downstream providers. Burst + hourly per-KEY buckets
 * via the same shared DB-backed limiter; env-tunable for heavy integrations
 * (garbage values fall back to the documented defaults — never throws).
 */
export const USER_KEY_PER_MINUTE = (() => {
  const n = Number(process.env.USER_KEY_PER_MINUTE);
  return Number.isInteger(n) && n > 0 ? n : 120;
})();
export const USER_KEY_PER_HOUR = (() => {
  const n = Number(process.env.USER_KEY_PER_HOUR);
  return Number.isInteger(n) && n > 0 ? n : 2_000;
})();

/**
 * v1 API request context — handles API key auth, request ID generation, and
 * request logging. Every v1 route handler wraps its logic in `withApiKey()`.
 */

export interface ApiContext {
  requestId: string;
  apiKey: VerifiedKey;
  ip: string;
}

export interface RateLimitInfo {
  limit: number;
  remaining: number;
  reset: number; // epoch seconds
}

/**
 * Security bucket selector (Phase 4, section 19).
 *
 *   - "otp_send"   → per-IP OTP send limiter (legacy default for non-otp:verify scopes)
 *   - "otp_verify" → per-IP OTP verify limiter (used by otp:verify routes)
 *   - "generic"    → IP-block check only, NO OTP-specific per-email/IP send limiter
 *
 * Existing OTP routes pass either "otp_send" or "otp_verify" (or rely on the
 * legacy default which treated any non-otp:verify scope as otp_send). Messaging
 * routes pass "generic" so they don't accidentally hit the OTP send limiter.
 *
 * BACKWARD COMPATIBILITY: when `opts` is omitted, the legacy behavior is
 * preserved exactly — `requiredScope === "otp:verify"` uses the verify limiter,
 * everything else uses the send limiter. This means no existing call site
 * changes behavior.
 */
type SecurityBucket = "otp_send" | "otp_verify" | "generic";

/** Extract the bearer token from the Authorization header. */
export function extractBearer(req: NextRequest): string | null {
  const h = req.headers.get("authorization");
  if (!h) return null;
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

export /**
 * TRUSTED-PROXY-AWARE v1 IP extraction (deep-audit M-Auth-4) — delegates to
 * the shared parser (right-most non-private XFF hop / platform x-real-ip).
 * The old left-most rule let clients forge a fresh per-IP bucket and poison
 * the v1 request logs + IP block list.
 */
function getClientIpV1(req: NextRequest): string {
  return getClientIp(req as unknown as Request);
}

/**
 * Extract the request pathname without throwing. `new URL(req.url)` can throw
 * on malformed URLs in edge cases; the path is used for logging (safe metadata)
 * and must never break the request.
 */
function safePath(req: NextRequest): string {
  try {
    return new URL(req.url).pathname;
  } catch {
    return "/unknown";
  }
}

/**
 * Wraps a v1 route handler with API key auth + request ID + request logging.
 * Returns a NextResponse (error) if auth fails, or calls the handler with the
 * verified context.
 *
 * `opts.securityBucket` (Phase 4) controls which per-IP rate limiter applies.
 * Defaults to legacy behavior (otp:verify → verify limiter; else send limiter)
 * so existing call sites are unchanged. Messaging routes pass "generic".
 */
export function withApiKey(
  requiredScope: string,
  handler: (ctx: ApiContext, req: NextRequest) => Promise<NextResponse>,
  opts?: { securityBucket?: SecurityBucket },
): (req: NextRequest) => Promise<NextResponse> {
  return async (req: NextRequest) => {
    const start = Date.now();
    const requestId = newRequestId();
    const ip = getClientIpV1(req);

    // Auth.
    const token = extractBearer(req);
    if (!token) {
      return errorResponse(requestId, 401, "unauthorized", "Missing Authorization header. Use: Bearer mg_live_xxx", req);
    }
    const apiKey = await verifyApiKey(token, ip);
    if (!apiKey.ok) {
      const code = apiKey.reason === "revoked" ? "key_revoked"
        : apiKey.reason === "expired" ? "key_expired"
        : apiKey.reason === "env_mismatch" ? "live_key_required"
        : "unauthorized";
      const msg = apiKey.reason === "revoked" ? "API key has been revoked."
        : apiKey.reason === "expired" ? "API key has expired."
        : apiKey.reason === "env_mismatch"
          ? "Development API keys cannot be used against this environment. Use a production (mg_live_) key."
          : "Invalid API key.";
      return errorResponse(requestId, 401, code, msg, req, apiKey.keyId);
    }

    // Scope check.
    if (!hasScope(apiKey.scopes!, requiredScope)) {
      return errorResponse(requestId, 403, "insufficient_scope", `This action requires the '${requiredScope}' scope.`, req, apiKey.keyId);
    }

    // Entitlement check — verify the API key owner's plan allows this request.
    // Uses the entitlement engine to check both access and volume quota.
    // When the key has no owning user (system/dev key, userId=null) we SKIP the
    // entitlement check — these keys are admin-managed and not bound to a plan.
    // (Resolving a plan would require a fallback user; using MAX by default
    // would silently grant unlimited quota to system keys, which is unsafe.)
    const { checkUsage } = await import("@/lib/entitlements/engine");
    const { FEATURE_KEYS } = await import("@/lib/entitlements/config");
    let entitlement: {
      allowed: boolean;
      remaining?: number | "unlimited";
      resetAt?: Date | null;
      reason?: string;
    };
    if (apiKey.userId) {
      // RE-AUDIT (API key rate): per-KEY budget for user-owned keys — the
      // monthly entitlement bounds volume, not rate. A leaked key or runaway
      // integration could previously drain the owner's monthly allowance in
      // seconds (per-IP limits do not constrain a fixed-source attacker and
      // are shared with legitimate traffic from the same NAT). Burst +
      // hourly DB-backed buckets keyed by the key id, mirroring the M-Auth-5
      // system-key contract.
      const { rateLimit } = await import("@/lib/ratelimit");
      const burst = await rateLimit(`userkey_min:${apiKey.keyId}`, USER_KEY_PER_MINUTE, 60_000);
      if (!burst.allowed) {
        logger.warn("user_key_rate_limited", { component: "dx", keyId: apiKey.keyId, window: "minute" });
        const res = errorResponse(
          requestId,
          429,
          "rate_limited",
          "API key rate limit exceeded. Please slow down.",
          req,
          apiKey.keyId,
        );
        res.headers.set("Retry-After", String(burst.retryAfterSeconds ?? 60));
        return res;
      }
      const hourly = await rateLimit(`userkey_hour:${apiKey.keyId}`, USER_KEY_PER_HOUR, 3_600_000);
      if (!hourly.allowed) {
        logger.warn("user_key_rate_limited", { component: "dx", keyId: apiKey.keyId, window: "hour" });
        const res = errorResponse(
          requestId,
          429,
          "rate_limited",
          "API key hourly rate limit exceeded.",
          req,
          apiKey.keyId,
        );
        res.headers.set("Retry-After", String(hourly.retryAfterSeconds ?? 60));
        return res;
      }
      if (apiKey.environment === "development") {
        // Re-audit OTP-B2 — SANDBOX REQUESTS DO NOT CONSUME REAL QUOTA. A
        // dev (mg_test_) key runs the documented sandbox surface ("without
        // sending real emails or consuming real quotas" — src/lib/dx/
        // sandbox.ts), yet its requests consumed the owner's monthly
        // API_MESSAGES counter exactly like live traffic: sandbox testing
        // burned real quota. Dev keys are structurally confined to
        // non-production runtimes (verifyApiKey env gate), so exempting them
        // here cannot leak production volume. The per-KEY burst + hourly
        // buckets above still bound sandbox request rate/volume — sandbox
        // OTP rows are additionally capped by the dedicated sandbox
        // issuance limits (enforceOtpSandboxLimits).
        entitlement = { allowed: true, remaining: "unlimited", resetAt: null };
      } else {
        entitlement = await checkUsage(apiKey.userId, FEATURE_KEYS.API_MESSAGES);
      }
    } else {
      // SYSTEM KEY (no owner) — M-Auth-5 (deep audit): previously these keys
      // were TRULY unlimited (no plan, no quota, no per-key budget) — an
      // admin-created platform key could send unbounded OTP mail up to the
      // per-IP limiter. Least-privilege fix: a bounded per-KEY budget
      // (burst + hourly ceiling via the shared DB-backed rate limiter, shared
      // across serverless invocations) + distinct audit logging. Per-email
      // OTP limits and lockouts still apply downstream.
      const { rateLimit } = await import("@/lib/ratelimit");
      const burst = await rateLimit(`syskey_min:${apiKey.keyId}`, SYSTEM_KEY_PER_MINUTE, 60_000);
      if (!burst.allowed) {
        logger.warn("system_key_rate_limited", { component: "dx", keyId: apiKey.keyId, window: "minute" });
        return errorResponse(
          requestId,
          429,
          "rate_limited",
          "System key rate limit exceeded. Please slow down.",
          req,
          apiKey.keyId,
        );
      }
      const hourly = await rateLimit(`syskey_hour:${apiKey.keyId}`, SYSTEM_KEY_PER_HOUR, 3_600_000);
      if (!hourly.allowed) {
        logger.warn("system_key_rate_limited", { component: "dx", keyId: apiKey.keyId, window: "hour" });
        return errorResponse(
          requestId,
          429,
          "rate_limited",
          "System key hourly limit exceeded.",
          req,
          apiKey.keyId,
        );
      }
      // Bounded budget consumed — entitlement surfaces as allowed with the
      // rate headers below carrying the live limits.
      entitlement = { allowed: true };
    }
    if (!entitlement.allowed) {
      // Re-audit F-B2 — the engine's fail-closed OUTAGE signal ("db_error")
      // used to surface as 402 feature_not_available ("not available on your
      // current plan" — implying an upgrade would fix a DATABASE OUTAGE).
      // Outages are 503 service_unavailable; only genuine commercial gates
      // are 402/429.
      const isOutage = entitlement.reason === "db_error";
      const status = isOutage ? 503 : entitlement.reason === "rate_limited" ? 429 : 402;
      const code = isOutage ? "service_unavailable"
        : entitlement.reason === "rate_limited" ? "rate_limited"
        : entitlement.reason === "quota_exhausted" ? "quota_exceeded"
        : "feature_not_available";
      const msg = isOutage
        ? "Service temporarily unavailable. Please retry shortly."
        : entitlement.reason === "rate_limited"
        ? "Rate limit exceeded. Please slow down."
        : entitlement.reason === "quota_exhausted"
          ? `Monthly quota exceeded. Resets on ${entitlement.resetAt?.toLocaleDateString() ?? "next billing cycle"}.`
          : "This feature is not available on your current plan.";
      const res = errorResponse(requestId, status, code, msg, req, apiKey.keyId);
      if (entitlement.resetAt) {
        res.headers.set("X-RateLimit-Reset", String(Math.floor(entitlement.resetAt.getTime() / 1000)));
      }
      res.headers.set("X-Quota-Remaining", entitlement.remaining === "unlimited" ? "unlimited" : String(entitlement.remaining));
      return res;
    }

    // Security gate (Fix 14): IP-block + per-IP rate limit. These checks are
    // shared with the web-auth routes via lib/security, but we run them inline
    // here because v1 routes use ApiContext (not the preflight gate). We do NOT
    // run disposable-email or VPN/proxy checks — API users send to their own
    // users (not disposable inboxes they're testing) and traffic is
    // server-to-server (datacenter IPs are normal for API callers).
    if (ip && ip !== "unknown") {
      const { isIpBlocked, enforceIpSendLimit, enforceIpVerifyLimit } =
        await import("@/lib/security");
      const ipBlocked = await isIpBlocked(ip);
      if (ipBlocked.blocked) {
        return errorResponse(
          requestId,
          403,
          "ip_blocked",
          "Access from your IP has been temporarily suspended.",
          req,
          apiKey.keyId,
        );
      }
      // Per-IP rate limit — choose the bucket based on the securityBucket option.
      // Phase 4 adds "generic" so messaging routes skip the OTP-specific send limiter.
      // Legacy default preserves the original behavior: otp:verify → verify limiter,
      // everything else → send limiter.
      const bucket: SecurityBucket = opts?.securityBucket
        ?? (requiredScope === "otp:verify" ? "otp_verify" : "otp_send");
      let ipDecision;
      if (bucket === "otp_verify") {
        ipDecision = await enforceIpVerifyLimit(ip);
      } else if (bucket === "otp_send") {
        ipDecision = await enforceIpSendLimit(ip);
      } else {
        // generic — IP-block check only (already done above), no per-email OTP limiter.
        ipDecision = { allowed: true } as const;
      }
      if (!ipDecision.allowed) {
        const res = errorResponse(
          requestId,
          ipDecision.code === "ip_blocked" ? 403 : 429,
          ipDecision.code === "ip_blocked" ? "ip_blocked" : "rate_limited",
          ipDecision.message,
          req,
          apiKey.keyId,
        );
        if (ipDecision.retryAfterSeconds) {
          res.headers.set("Retry-After", String(ipDecision.retryAfterSeconds));
        }
        return res;
      }
    }

    // Call the handler.
    let res: NextResponse;
    try {
      res = await handler({ requestId, apiKey, ip }, req);
    } catch (err) {
      // SECURITY: use the centralized logger with a bounded safe error
      // representation — NEVER raw err.message, stack, host, or credentials.
      // The shared safeErrorRep exposes only the safe class name, a bounded
      // diagnostic category, and an optional safe Prisma code.
      logger.error("v1_request_failed", {
        component: "v1_api",
        requestId,
        method: req.method,
        path: safePath(req),
        apiKeyId: apiKey.keyId,
        // The API-key environment (production/development) is DISTINCT from the
        // logger's canonical runtime `environment` (process.env.NODE_ENV). Use
        // `apiEnvironment` so a development/sandbox API key does NOT overwrite
        // the runtime environment in the log entry.
        apiEnvironment: apiKey.environment ?? null,
        error: safeErrorRep(err),
      });
      res = errorResponse(requestId, 500, "internal_error", "An unexpected error occurred.", req, apiKey.keyId);
    }

    // Inject standard headers.
    res.headers.set("X-Request-Id", requestId);
    res.headers.set("X-Api-Version", "1");
    // Quota headers on successful responses.
    if (res.status < 400 && entitlement.remaining !== undefined) {
      res.headers.set("X-Quota-Remaining", entitlement.remaining === "unlimited" ? "unlimited" : String(entitlement.remaining));
    }

    // Log the request (best-effort). Telemetry persistence failure must NEVER
    // break the customer request, but it must NOT be silently swallowed with
    // no observability. Emit ONE bounded safe warning (no raw DB exception
    // text, no recursive logging loop — the warning itself does not touch the
    // DB).
    const durationMs = Date.now() - start;
    const requestPath = safePath(req);
    db.requestLog.create({
      data: {
        requestId,
        apiKeyId: apiKey.keyId,
        // Phase 7: explicit tenant ownership + environment on every v1 request.
        userId: apiKey.userId ?? null,
        environment: apiKey.environment ?? null,
        method: req.method,
        path: requestPath,
        status: res.status,
        durationMs,
        ip,
        userAgent: req.headers.get("user-agent") ?? null,
        error: res.status >= 400 ? "error" : null,
      },
    }).catch((persistErr: unknown) => {
      // Bounded safe warning only. Never include the raw DB exception text.
      // The safeErrorRep utility returns only {name, diagnostic, prismaCode?}.
      // This is a known DB operation (RequestLog persistence) — pass an explicit
      // "database_error" fallback so an unclassified DB failure here is labeled
      // as a database_error (NOT a generic application error). Generic
      // application errors elsewhere are NOT mislabeled because they don't pass
      // this fallback.
      logger.warn("requestlog_persist_failed", {
        component: "v1_api",
        requestId,
        method: req.method,
        path: requestPath,
        apiKeyId: apiKey.keyId,
        status: res.status,
        error: safeErrorRep(persistErr, "database_error"),
      });
    });

    return res;
  };
}

/** Build a standard error response with the consistent shape. */
export function errorResponse(
  requestId: string,
  status: number,
  code: string,
  message: string,
  _req: NextRequest,
  apiKeyId?: number,
): NextResponse {
  const body = {
    // doc_url points to the PUBLIC docs error catalog (no login required) so
    // API consumers can always resolve an error code. Per-code anchors use the
    // `error-<code>` id rendered by the public /docs Error Codes section.
    error: { code, message, doc_url: `/docs#error-${code}` },
    request_id: requestId,
  };
  const res = NextResponse.json(body, { status });
  res.headers.set("X-Request-Id", requestId);
  res.headers.set("X-Api-Version", "1");
  return res;
}

/** Build a standard success response with request ID. */
export function okResponse(requestId: string, data: unknown, status = 200): NextResponse {
  const body = { ...(data as Record<string, unknown>), request_id: requestId };
  const res = NextResponse.json(body, { status });
  res.headers.set("X-Request-Id", requestId);
  res.headers.set("X-Api-Version", "1");
  return res;
}

/** Add rate-limit headers to a response. */
export function withRateLimitHeaders(res: NextResponse, info: RateLimitInfo): NextResponse {
  res.headers.set("X-RateLimit-Limit", String(info.limit));
  res.headers.set("X-RateLimit-Remaining", String(info.remaining));
  res.headers.set("X-RateLimit-Reset", String(info.reset));
  return res;
}

/** Idempotency: hash the Idempotency-Key + body to detect replays. */
export function idempotencyKey(req: NextRequest, body: unknown): string | null {
  const key = req.headers.get("idempotency-key");
  if (!key) return null;
  return createHash("sha256").update(key + JSON.stringify(body)).digest("hex");
}
