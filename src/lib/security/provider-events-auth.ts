/**
 * Provider-event ingestion authentication (strict recheck item 6).
 *
 * /api/internal/deliverability/provider-events is the authenticated relay
 * entry point that turns real provider bounce/complaint feedback into
 * EmailDelivery state + suppression rows. It MUST NOT share CRON_SECRET:
 *   - the queue processors are first-party (our own cron calls them);
 *   - the provider relay is a SEPARATE trust domain (an operator-run ESP
 *     bridge or a future native ESP webhook) — a shared secret would let a
 *     compromise of either side impersonate the other, and a replayed relay
 *     call could forge suppression events.
 *
 * Scheme (fail closed in production):
 *   - PROVIDER_EVENTS_SECRET: a DEDICATED secret (>= 32 chars, non-placeholder
 *     — the same strength policy as CRON_SECRET). Missing/weak in production
 *     → HTTP 500 configuration error, NEVER a fallback to CRON_SECRET.
 *   - Request authentication is an HMAC over the exact raw body with a
 *     mandatory timestamp:
 *       X-Provider-Timestamp: <unix seconds>
 *       X-Provider-Signature: v1=<hex(hmac_sha256(secret, `${t}.${rawBody}`))>
 *   - The timestamp must fall inside a ±5-minute replay window. A signature
 *     without a valid timestamp is rejected; a valid signature with a stale
 *     or future timestamp is rejected (replay).
 *
 * Constant-time comparison via crypto.timingSafeEqual. Never logs the secret,
 * the signature, or the body.
 */

import { createHmac, timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { rateLimit } from "@/lib/ratelimit";
import { logger } from "@/lib/logger";
import { getClientIp } from "./index";

/** Dedicated relay secret env var (NEVER CRON_SECRET). */
export const PROVIDER_EVENTS_SECRET_ENV = "PROVIDER_EVENTS_SECRET";
/** Minimum secret length (matches the hardened CRON_SECRET policy). */
export const MIN_PROVIDER_EVENTS_SECRET_LENGTH = 32;
/** Accepted clock-skew/replay window for the request timestamp. */
export const PROVIDER_EVENT_REPLAY_WINDOW_SECONDS = 5 * 60;
/** Failed-auth attempts per IP before throttling. */
export const PROVIDER_AUTH_FAIL_LIMIT = 30;
export const PROVIDER_AUTH_FAIL_WINDOW_MS = 10 * 60 * 1000;
/** Maximum accepted body for the provider-events route. */
export const MAX_PROVIDER_EVENTS_BODY_BYTES = 256 * 1024;

export type ProviderEventAuthResult =
  | { ok: true }
  | { ok: false; response: NextResponse };

/**
 * Config validation for the dedicated secret. In production: missing / empty /
 * placeholder / < 32 chars / < 8 distinct characters are ALL fatal.
 */
export function isWeakProviderEventsSecret(value: string): boolean {
  if (value.trim() === "") return true;
  if (value.length < MIN_PROVIDER_EVENTS_SECRET_LENGTH) return true;
  if (new Set(value).size < 8) return true;
  return false;
}

function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const ha = createHmac("sha256", "cmp").update(a).digest();
  const hb = createHmac("sha256", "cmp").update(b).digest();
  return timingSafeEqual(ha, hb);
}

/**
 * Verify a provider-events relay request.
 *
 * @param req the incoming Request (headers used: X-Provider-Timestamp,
 *            X-Provider-Signature, X-Forwarded-For).
 * @param rawBody the EXACT raw request body bytes the signature covers.
 */
export async function verifyProviderEventAuth(
  req: Request,
  rawBody: string,
): Promise<ProviderEventAuthResult> {
  const isProduction = process.env.NODE_ENV === "production";
  const secret = process.env[PROVIDER_EVENTS_SECRET_ENV];
  // RE-AUDIT (trusted-IP parity): this endpoint previously re-implemented IP
  // extraction inline — it took the LEFTMOST X-Forwarded-For entry (fully
  // client-controlled) and trusted x-real-ip unconditionally, so the IP
  // recorded for provider events (and shown on the admin review surface) was
  // spoofable independently of the rest of the platform. It now uses the ONE
  // canonical extractor (getClientIp, src/lib/security/index.ts): no
  // x-real-ip trust unless a trusted proxy is configured, right-most-by-depth
  // XFF selection, and "unknown" for short chains instead of the leftmost
  // entry — the same trusted-IP semantics as every rate limiter and lockout.
  const ip = getClientIp(req);

  // ---- Config validation (fail closed; NEVER falls back to CRON_SECRET). ----
  if (!secret || isWeakProviderEventsSecret(secret)) {
    if (isProduction) {
      logger.error("provider_events_secret_not_configured", {
        component: "provider-events-auth",
        diagnostic: secret
          ? secret.length < MIN_PROVIDER_EVENTS_SECRET_LENGTH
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
    // Dev escape hatch: without a dedicated secret in development the route
    // is unusable (there is no CRON_SECRET fallback BY DESIGN). Keep the
    // failure explicit so local testing sets a real value.
    logger.warn("provider_events_secret_missing_dev", {
      component: "provider-events-auth",
    });
    return {
      ok: false,
      response: NextResponse.json(
        {
          success: false,
          error:
            "Provider relay not configured: set PROVIDER_EVENTS_SECRET to authenticate this route.",
        },
        { status: 500 },
      ),
    };
  }

  // ---- Rate limit: bound brute-force attempts per IP (peek, no consumption). ----
  try {
    const bucket = await db.rateLimitBucket.findUnique({
      where: { key: `provider_auth_fail:${ip}` },
      select: { count: true, windowStart: true },
    });
    if (
      bucket &&
      bucket.count >= PROVIDER_AUTH_FAIL_LIMIT &&
      bucket.windowStart.getTime() + PROVIDER_AUTH_FAIL_WINDOW_MS > Date.now()
    ) {
      return {
        ok: false,
        response: NextResponse.json(
          { success: false, error: "Too many attempts. Please wait and try again." },
          { status: 429 },
        ),
      };
    }
  } catch {
    // Throttle check failure must not fail open the route OR break it —
    // continue to the cryptographic check.
  }

  // ---- Timestamp (mandatory, replay window). ----
  const tsHeader = req.headers.get("x-provider-timestamp") ?? "";
  const ts = Number(tsHeader);
  if (!/^-?\d+$/.test(tsHeader) || !Number.isFinite(ts)) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, error: "Missing or invalid X-Provider-Timestamp." },
        { status: 401 },
      ),
    };
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - ts) > PROVIDER_EVENT_REPLAY_WINDOW_SECONDS) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, error: "Request timestamp outside the accepted window." },
        { status: 401 },
      ),
    };
  }

  // ---- HMAC signature over `${timestamp}.${rawBody}`. ----
  const sigHeader = req.headers.get("x-provider-signature") ?? "";
  const match = sigHeader.match(/^v1=([0-9a-f]{64})$/i);
  if (!match) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, error: "Missing or malformed X-Provider-Signature." },
        { status: 401 },
      ),
    };
  }
  const provided = match[1].toLowerCase();
  const expected = createHmac("sha256", secret)
    .update(`${ts}.${rawBody}`)
    .digest("hex");

  if (provided.length !== expected.length || !timingSafeEqualString(provided, expected)) {
    // Count the failure (atomic increment).
    await rateLimit(
      `provider_auth_fail:${ip}`,
      PROVIDER_AUTH_FAIL_LIMIT,
      PROVIDER_AUTH_FAIL_WINDOW_MS,
    ).catch(() => {});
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
