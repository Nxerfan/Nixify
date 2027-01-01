/**
 * Canonical cron authentication — the ONE shared helper for all production
 * scheduled-worker routes. Used by:
 *   - /api/webhooks/process-queue
 *   - /api/broadcasts/process-queue
 *   - /api/internal/jobs/process
 *   - /api/internal/imports/process
 *
 * ─── Fail-closed secret (strict recheck item 6) ────────────────────────────
 *
 * Production must reject requests if `CRON_SECRET` is:
 *   - missing (undefined);
 *   - empty/whitespace;
 *   - a known repository placeholder;
 *   - SHORTER than 32 characters (minimum strength, fail closed);
 *   - low-entropy (a single repeated character / fewer than 8 distinct
 *     characters — "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" is not a secret).
 *
 * Development (NODE_ENV !== "production") may preserve a no-secret convenience.
 *
 * ─── Rate limit (strict recheck item 6) ─────────────────────────────────────
 *
 * Every unauthorized attempt is rate-limited per client IP against a
 * DB-backed bucket (10 failures / 10 minutes → 429). The check runs BEFORE
 * the constant-time comparison, so brute-forcing the secret is bounded.
 *
 * ─── Credential inputs ─────────────────────────────────────────────────────
 *
 * Accepts EITHER:
 *   - `Authorization: Bearer <CRON_SECRET>`
 *   - `x-cron-secret: <CRON_SECRET>`
 *
 * Uses constant-time comparison. Never logs the secret, the supplied value,
 * or the Authorization header.
 *
 * ─── Error responses ──────────────────────────────────────────────────────
 *
 * Unauthorized → HTTP 401 (generic, no indication of which credential failed).
 * Too many attempts → HTTP 429 with Retry-After.
 * Missing/invalid production config → HTTP 500 (bounded internal config error).
 */

import { NextResponse } from "next/server";
import { getClientIp } from "./index";
import { isProductionLikeRuntime } from "@/lib/dx/runtime";
import { db } from "@/lib/db";
import { rateLimit } from "@/lib/ratelimit";
import { logger } from "@/lib/logger";

/**
 * Known placeholder/insecure CRON_SECRET values that MUST be rejected in
 * production. M-Auth-1 (deep audit): seeded from the CANONICAL
 * secret-strength placeholder list (one source of truth) plus cron-specific
 * placeholder spellings — no more private divergent copies.
 */
import { KNOWN_INSECURE_SECRETS as CANONICAL_PLACEHOLDERS } from "@/lib/security/secret-strength";
const KNOWN_PLACEHOLDER_SECRETS: readonly string[] = [
  ...CANONICAL_PLACEHOLDERS,
  "xxx",
  "change-me",
  "changeme",
];

/** Minimum CRON_SECRET length in production (strict recheck item 6). */
export const MIN_CRON_SECRET_LENGTH = 32;
/** Failed-auth attempts per IP before throttling (10 min window). */
export const CRON_AUTH_FAIL_LIMIT = 10;
export const CRON_AUTH_FAIL_WINDOW_MS = 10 * 60 * 1000;

/** Result of a cron-auth check. */
export type CronAuthResult =
  | { ok: true }
  | { ok: false; response: NextResponse };

/**
 * True when the runtime context requires a fully-configured cron secret.
 *
 * FAIL-CLOSED (deep-audit M-Auth-2): mirrors dx/runtime's classification —
 * an explicit development/test runtime is the ONLY context that may keep the
 * no-secret convenience; a self-hosted server with NODE_ENV unset is
 * production and MUST have CRON_SECRET configured.
 */
function requiresConfiguredSecret(): boolean {
  return isProductionLikeRuntime();
}

/** True when a configured secret value is too weak for production use. */
export function isWeakCronSecret(value: string): boolean {
  if (KNOWN_PLACEHOLDER_SECRETS.includes(value.trim())) return true;
  if (value.length < MIN_CRON_SECRET_LENGTH) return true;
  // Entropy floor: a 32+ char secret with < 8 distinct characters is a
  // repeated/sequential pattern, not a secret.
  if (new Set(value).size < 8) return true;
  return false;
}

/** Extract the client IP for rate limiting (best-effort, bounded).
 *  TRUSTED-PROXY-AWARE (deep-audit M-Auth-4): delegates to the shared
 *  right-most-non-private parser — a spoofed left-most XFF entry must not
 *  mint fresh cron-auth rate-limit buckets. */
function clientIpOf(req: Request): string {
  return getClientIp(req);
}

/** True when the caller's IP has exhausted its failed-auth budget. Read-only. */
async function isCronAuthThrottled(
  ip: string,
): Promise<{ throttled: boolean; retryAfterSeconds: number }> {
  try {
    const bucket = await db.rateLimitBucket.findUnique({
      where: { key: `cron_auth_fail:${ip}` },
      select: { count: true, windowStart: true },
    });
    if (!bucket) return { throttled: false, retryAfterSeconds: 0 };
    const windowEnd =
      bucket.windowStart.getTime() + CRON_AUTH_FAIL_WINDOW_MS;
    if (bucket.count >= CRON_AUTH_FAIL_LIMIT && windowEnd > Date.now()) {
      return {
        throttled: true,
        retryAfterSeconds: Math.ceil((windowEnd - Date.now()) / 1000),
      };
    }
    return { throttled: false, retryAfterSeconds: 0 };
  } catch {
    // If the throttle check itself fails, fall through to auth (never fail
    // open on infrastructure error — the secret check is still enforced).
    return { throttled: false, retryAfterSeconds: 0 };
  }
}

/**
 * Verify the CRON_SECRET for a production scheduled-worker request.
 * Returns `{ ok: true }` if authorized, or `{ ok: false, response }` with
 * the appropriate HTTP error response. ASYNC (rate limiting + safe logging).
 *
 * NOTE on the failure budget: only FAILED attempts consume the bucket
 * (peek-then-count). Successful cron invocations never accumulate toward
 * the limit, so a legitimate every-minute cron schedule cannot lock itself
 * out.
 */
export async function verifyCronSecret(req: Request): Promise<CronAuthResult> {
  const expected = process.env.CRON_SECRET;
  const isProduction = requiresConfiguredSecret();
  const ip = clientIpOf(req);

  // ---- Rate limit: bound brute-force attempts per IP (BEFORE comparison,
  //      without consuming budget for successful calls). ----
  const throttle = await isCronAuthThrottled(ip);
  if (throttle.throttled) {
    logger.warn("cron_auth_rate_limited", {
      component: "cron-auth",
      retryAfterSeconds: throttle.retryAfterSeconds,
    });
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, error: "Too many attempts. Please wait and try again." },
        {
          status: 429,
          headers: {
            "Retry-After": String(Math.max(1, throttle.retryAfterSeconds)),
          },
        },
      ),
    };
  }

  // ---- Config validation (fail closed in production). ----
  if (!expected || expected.trim() === "" || isWeakCronSecret(expected)) {
    if (isProduction) {
      // Fail closed — production requires a valid, strong secret.
      logger.error("cron_secret_not_configured", {
        component: "cron-auth",
        diagnostic: expected
          ? KNOWN_PLACEHOLDER_SECRETS.includes(expected.trim())
            ? "placeholder_secret"
            : expected.length < MIN_CRON_SECRET_LENGTH
              ? "secret_too_short"
              : "low_entropy_secret"
          : "missing_secret",
      });
      return {
        ok: false,
        response: NextResponse.json(
          { success: false, error: "Server configuration error" },
          { status: 500 },
        ),
      };
    }
    // Dev escape hatch — allow without secret in development.
    return { ok: true };
  }

  // ---- Extract the supplied secret from either supported header. ----
  const authHeader = req.headers.get("authorization") ?? "";
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  const bearerToken = bearerMatch ? bearerMatch[1].trim() : "";
  const customHeader = req.headers.get("x-cron-secret") ?? "";
  const provided = bearerToken || customHeader;

  // Constant-time comparison.
  if (
    provided.length !== expected.length ||
    !timingSafeEqualString(provided, expected)
  ) {
    // Count this FAILURE against the IP bucket (atomic increment — racing
    // attempts cannot bypass the budget).
    await rateLimit(
      `cron_auth_fail:${ip}`,
      CRON_AUTH_FAIL_LIMIT,
      CRON_AUTH_FAIL_WINDOW_MS,
    ).catch(() => {
      // Throttle bookkeeping must never break the 401 path.
    });
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, error: "Unauthorized" },
        { status: 401 },
      ),
    };
  }

  return { ok: true };
}

/** Constant-time string comparison (safe for ASCII secrets). */
function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Maximum accepted request body for an authenticated internal route. */
export const MAX_INTERNAL_BODY_BYTES = 256 * 1024; // 256 KiB

/**
 * Read a JSON request body with a hard size cap (strict recheck item 6).
 * Returns the parsed value, or a NextResponse (413/400) the caller must
 * return directly. Never lets an unbounded `req.json()` allocate freely.
 */
export async function readJsonBodyCapped(
  req: Request,
  maxBytes: number = MAX_INTERNAL_BODY_BYTES,
): Promise<{ ok: true; body: unknown } | { ok: false; response: NextResponse }> {
  // Content-Length pre-check (when present) refuses the request before
  // any body bytes are read.
  const declaredLength = req.headers.get("content-length");
  if (declaredLength !== null) {
    const n = Number(declaredLength);
    if (Number.isFinite(n) && n > maxBytes) {
      return {
        ok: false,
        response: NextResponse.json(
          { success: false, error: "Request body too large." },
          { status: 413 },
        ),
      };
    }
  }
  let raw: string;
  try {
    raw = await req.text();
  } catch {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, error: "Invalid request body." },
        { status: 400 },
      ),
    };
  }
  if (Buffer.byteLength(raw, "utf8") > maxBytes) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, error: "Request body too large." },
        { status: 413 },
      ),
    };
  }
  try {
    return { ok: true, body: JSON.parse(raw) };
  } catch {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, error: "Invalid JSON body." },
        { status: 400 },
      ),
    };
  }
}
