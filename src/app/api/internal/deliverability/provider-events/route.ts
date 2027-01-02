import { NextResponse } from "next/server";
import { verifyProviderEventAuth } from "@/lib/security/provider-events-auth";
import { MAX_INTERNAL_BODY_BYTES } from "@/lib/security/cron-auth";
import { logger } from "@/lib/logger";
import {
  ingestProviderEventByMessageId,
  PROVIDER_EVENT_TYPES,
  BOUNCE_TYPES,
  type ProviderEventType,
  type BounceType,
} from "@/lib/deliverability/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/internal/deliverability/provider-events
 *
 * AUTHENTICATED provider bounce/complaint/delivery ingestion — the production
 * entry point that turns real provider feedback into EmailDelivery state
 * machine events and SuppressionEntry rows.
 *
 * AUTH (strict recheck item 6 — dedicated, NOT the shared CRON_SECRET):
 *   X-Provider-Timestamp: <unix seconds>         (±5-minute replay window)
 *   X-Provider-Signature: v1=<hex hmac-sha256(PROVIDER_EVENTS_SECRET,
 *                            `${timestamp}.${rawBody}`)>
 * The dedicated PROVIDER_EVENTS_SECRET must be configured (>= 32 chars,
 * non-placeholder — fail closed; there is NO CRON_SECRET fallback because the
 * relay is a separate trust domain from the first-party queue processors).
 * Failed attempts are rate-limited per IP; the body is hard-capped.
 *
 * Intended to be called by an operator-run relay (ESP webhook bridge, cron
 * job) — NOT public. The tenant is resolved from the delivery row by
 * (provider, providerMessageId) or public delivery UUID — the relay never
 * needs to know tenant ids.
 *
 * Body (strict validation, fail-closed, hard-capped at 256 KiB):
 * {
 *   "events": [
 *     {
 *       "provider": "smtp" | <string>,          // 1..32 chars
 *       "providerEventId": "<unique id>",       // 1..191 chars — dedupe key
 *       "type": "delivered" | "deferred" | "bounced" | "complained" | "rejected",
 *       "bounceType": "hard" | "soft",          // required iff type=bounce
 *       "providerMessageId": "<id>",            // EITHER this or deliveryId
 *       "deliveryId": "<public uuid>",
 *       "occurredAt": "<ISO 8601>",              // optional, default now
 *       "safeMetadata": { ... }                 // optional, JSONB-safe only
 *     }
 *   ]
 * }
 *
 * Max 50 events per call. Responses contain NO email addresses — only
 * per-event status + whether the state changed / suppression was applied.
 */

const MAX_EVENTS_PER_BATCH = 50;
const VALID_EVENT_TYPES: ReadonlySet<string> = new Set<string>(
  Object.values(PROVIDER_EVENT_TYPES) as string[],
);
const VALID_BOUNCE_TYPES: ReadonlySet<string> = new Set<string>(
  Object.values(BOUNCE_TYPES) as string[],
);

interface NormalizedEvent {
  index: number;
  provider: string;
  providerEventId: string;
  type: ProviderEventType;
  bounceType: BounceType | null;
  providerMessageId: string | null;
  deliveryId: string | null;
  occurredAt: Date;
  safeMetadata: Record<string, unknown> | null;
}

type ValidationOutcome =
  | { ok: true; event: NormalizedEvent }
  | { ok: false; error: string };

function validateEvent(raw: unknown, index: number): ValidationOutcome {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "each event must be an object" };
  }
  const e = raw as Record<string, unknown>;

  const provider = typeof e.provider === "string" ? e.provider.trim() : "";
  if (provider.length < 1 || provider.length > 32) {
    return { ok: false, error: "event.provider must be 1-32 characters" };
  }

  const providerEventId =
    typeof e.providerEventId === "string" ? e.providerEventId.trim() : "";
  if (providerEventId.length < 1 || providerEventId.length > 191) {
    return { ok: false, error: "event.providerEventId must be 1-191 characters" };
  }

  const type = typeof e.type === "string" ? e.type : "";
  if (!VALID_EVENT_TYPES.has(type)) {
    return {
      ok: false,
      error:
        "event.type must be one of delivered, deferred, bounced, complained, rejected",
    };
  }

  let bounceType: BounceType | null = null;
  if (type === PROVIDER_EVENT_TYPES.BOUNCED) {
    const bt = typeof e.bounceType === "string" ? e.bounceType : "";
    if (!VALID_BOUNCE_TYPES.has(bt)) {
      return { ok: false, error: "event.bounceType must be hard or soft for bounce events" };
    }
    bounceType = bt as BounceType;
  } else if (e.bounceType !== undefined && e.bounceType !== null) {
    return { ok: false, error: "event.bounceType is only valid for bounce events" };
  }

  const providerMessageId =
    typeof e.providerMessageId === "string" && e.providerMessageId.trim().length > 0
      ? e.providerMessageId.trim()
      : null;
  const deliveryId =
    typeof e.deliveryId === "string" && e.deliveryId.trim().length > 0
      ? e.deliveryId.trim()
      : null;
  if (!providerMessageId && !deliveryId) {
    return {
      ok: false,
      error: "event requires providerMessageId or deliveryId to resolve the delivery",
    };
  }

  let occurredAt = new Date();
  if (e.occurredAt !== undefined && e.occurredAt !== null) {
    if (typeof e.occurredAt !== "string") {
      return { ok: false, error: "event.occurredAt must be an ISO 8601 string" };
    }
    const parsed = new Date(e.occurredAt);
    if (Number.isNaN(parsed.getTime())) {
      return { ok: false, error: "event.occurredAt is not a valid ISO 8601 date" };
    }
    // STRICT-RECHECK ITEM 17 — reject FUTURE timestamps: a provider event
    // cannot have occurred in the future. A small (+5 minute) skew is allowed
    // for clock drift between the relay and the platform; anything beyond it
    // is rejected (a forged future occurredAt would permanently block every
    // later legitimate event via the never-regress ordering rule).
    if (parsed.getTime() > Date.now() + 5 * 60 * 1000) {
      return { ok: false, error: "event.occurredAt is in the future" };
    }
    occurredAt = parsed;
  }

  let safeMetadata: Record<string, unknown> | null = null;
  if (e.safeMetadata !== undefined && e.safeMetadata !== null) {
    if (typeof e.safeMetadata !== "object" || Array.isArray(e.safeMetadata)) {
      return { ok: false, error: "event.safeMetadata must be an object" };
    }
    safeMetadata = e.safeMetadata as Record<string, unknown>;
  }

  return {
    ok: true,
    event: {
      index,
      provider,
      providerEventId,
      type: type as ProviderEventType,
      bounceType,
      providerMessageId,
      deliveryId,
      occurredAt,
      safeMetadata,
    },
  };
}

export async function POST(req: Request) {
  // ---- Body read with a HARD SIZE CAP (strict recheck item 6). ----
  // The signature covers the EXACT raw body, so we read it once (capped) and
  // authenticate that exact byte sequence.
  const raw = await readCappedRawBody(req);
  if (typeof raw !== "string") return raw; // 413/400 response

  // ---- Dedicated provider-event authentication (timestamp + HMAC). ----
  const auth = await verifyProviderEventAuth(req, raw);
  if (!auth.ok) return auth.response;

  // ---- Body parse (the capped raw string, not an unbounded req.json()). ----
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json(
      { success: false, error: "Invalid JSON body." },
      { status: 400 },
    );
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json(
      { success: false, error: "Body must be an object with an events array." },
      { status: 400 },
    );
  }
  const eventsRaw = (body as Record<string, unknown>).events;
  if (!Array.isArray(eventsRaw) || eventsRaw.length < 1 || eventsRaw.length > MAX_EVENTS_PER_BATCH) {
    return NextResponse.json(
      {
        success: false,
        error: `events must be an array of 1-${MAX_EVENTS_PER_BATCH} events.`,
      },
      { status: 400 },
    );
  }

  // ---- Strict per-event validation (fail closed BEFORE any DB call). ----
  const normalized: NormalizedEvent[] = [];
  for (let i = 0; i < eventsRaw.length; i++) {
    const outcome = validateEvent(eventsRaw[i], i);
    if (!outcome.ok) {
      return NextResponse.json(
        { success: false, error: `events[${i}]: ${outcome.error}` },
        { status: 400 },
      );
    }
    normalized.push(outcome.event);
  }

  // ---- Ingest each event. Failures are reported per-event, never abort the
  // whole batch on a single event's DB error (each event is independent). ----
  const results: Array<{
    index: number;
    status: string;
    stateChanged?: boolean;
    newStatus?: string | null;
    suppressionApplied?: boolean;
  }> = [];
  for (const event of normalized) {
    try {
      const result = await ingestProviderEventByMessageId({
        provider: event.provider,
        providerMessageId: event.providerMessageId,
        deliveryId: event.deliveryId,
        providerEventId: event.providerEventId,
        type: event.type,
        bounceType: event.bounceType,
        occurredAt: event.occurredAt,
        safeMetadata: event.safeMetadata,
      });
      results.push({
        index: event.index,
        status: result.status,
        stateChanged: result.stateChanged,
        newStatus: result.newStatus,
        suppressionApplied: result.suppressionApplied,
        // NOTE: the suppressed email address is intentionally NOT echoed —
        // this endpoint's caller only needs the outcome, not tenant PII.
      });
    } catch (err) {
      // Safe structured logging — no raw error text, no secrets.
      logger.error("provider_event_ingest_error", {
        component: "provider-events-route",
        index: event.index,
        provider: event.provider,
        errorClass: err instanceof Error ? err.constructor.name : "unknown",
      });
      results.push({ index: event.index, status: "error" });
    }
  }

  // Re-audit WH-B — TRUTHFUL TOP-LEVEL SUCCESS. The old response hardcoded
  // success:true regardless of per-event outcomes, so a relay that trusted
  // the top-level flag never re-sent the events that errored (they were
  // reported only in the per-event results array). success is now DERIVED:
  // any event-level error → success:false with a truthful succeeded/failed
  // summary. Still HTTP 200 (per-event reporting is the contract; the relay
  // inspects the body), with the results array unchanged.
  const errorCount = results.filter((r) => r.status === "error").length;
  return NextResponse.json({
    success: errorCount === 0,
    processed: results.length,
    succeeded: results.length - errorCount,
    failed: errorCount,
    results,
  });
}

export async function GET(req: Request) {
  // Provider events REQUIRE a signed POST body — a GET cannot carry a valid
  // signature (strict recheck item 6). The old GET alias is gone BY DESIGN.
  return NextResponse.json(
    { success: false, error: "Method not allowed. POST a signed body (X-Provider-Timestamp + X-Provider-Signature)." },
    { status: 405 },
  );
}

/** Read the raw body with the canonical size cap; returns a Response on failure. */
async function readCappedRawBody(
  req: Request,
): Promise<string | NextResponse> {
  const declaredLength = req.headers.get("content-length");
  if (declaredLength !== null) {
    const n = Number(declaredLength);
    if (Number.isFinite(n) && n > MAX_INTERNAL_BODY_BYTES) {
      return NextResponse.json(
        { success: false, error: "Request body too large." },
        { status: 413 },
      );
    }
  }
  let raw: string;
  try {
    raw = await req.text();
  } catch {
    return NextResponse.json(
      { success: false, error: "Invalid request body." },
      { status: 400 },
    );
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_INTERNAL_BODY_BYTES) {
    return NextResponse.json(
      { success: false, error: "Request body too large." },
      { status: 413 },
    );
  }
  return raw;
}
