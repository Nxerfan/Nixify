/**
 * Idempotency (Phase 4, sections 13-14).
 *
 * The Idempotency-Key header is hashed (SHA-256) — never stored plaintext. A
 * separate request fingerprint (also SHA-256) is computed over the canonicalized
 * semantic request so we can detect same-key-different-body conflicts.
 *
 * Canonicalization is deterministic: keys are sorted, recipient is normalized
 * (lowercased/trimmed), and the variable map is sorted by key. This means two
 * requests with the same semantic content but different key orders in JSON
 * produce the same fingerprint (and so are treated as replays, not conflicts).
 */
import { createHash } from "crypto";

/**
 * Canonicalize the request for fingerprinting. Deterministic ordering.
 *
 * ENVIRONMENT SCOPING: the API-key environment ("development" | "production")
 * is part of the fingerprint — the same Idempotency-Key used with a dev key
 * and then a live key is a CONFLICT (409), never a silent cross-environment
 * replay of the dev message. Mirrors the events service fingerprint contract.
 *
 * deep-audit M-Messaging-5 — MAIL-CLASS + SOURCE SCOPING. The fingerprint
 * previously hashed {to, slug, version, vars, environment} but NOT the
 * mailClass (service vs marketing — materially different suppression,
 * footer and RFC 8058 behavior) or the source (api_v1 vs dashboard_test).
 * Two requests with the same key + recipient + template + variables but
 * different mailClass produced the SAME fingerprint, so the second one was
 * silently treated as a replay of the first — replaying a service-class send
 * for a marketing send (or vice versa) without ever sending it.
 *
 * ONE-TIME FINGERPRINT MIGRATION: including mailClass/source changes the
 * fingerprint for every NEW request. Existing stored fingerprints are then
 * looked up with the new hash → all misses → the request is treated as a
 * NEW send. That is the SAFE direction of a fingerprint migration: we never
 * replay a stored send across a different mailClass/source, and a same-key
 * mismatch still fails safe through the existing 409 conflict path. No
 * stored data is rewritten.
 */
export function canonicalizeRequest(input: {
  to: string;
  templateSlug: string;
  templateVersion?: number;
  variables: Record<string, unknown>;
  environment?: string | null;
  /** Mail class — material to suppression/footer/RFC 8058 semantics (M-Messaging-5). */
  mailClass?: string | null;
  /** Request origin — "api_v1" | "dashboard_test" (M-Messaging-5). */
  source?: string | null;
}): string {
  const normalizedTo = (input.to || "").trim().toLowerCase();
  const slug = input.templateSlug;
  const version = input.templateVersion ?? null;
  // Sort variable keys for stable fingerprinting.
  const sortedVars: Record<string, unknown> = {};
  for (const k of Object.keys(input.variables).sort()) {
    sortedVars[k] = input.variables[k];
  }
  return JSON.stringify({
    to: normalizedTo,
    slug,
    version,
    vars: sortedVars,
    environment: input.environment ?? null,
    // deep-audit M-Messaging-5 — material fields that were missing from the
    // fingerprint (see the migration note above).
    mailClass: input.mailClass ?? null,
    source: input.source ?? null,
  });
}

/** SHA-256 of the raw Idempotency-Key header value (NEVER store plaintext). */
export function hashIdempotencyKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/** SHA-256 of the canonicalized request (for conflict detection). */
export function computeRequestFingerprint(input: {
  to: string;
  templateSlug: string;
  templateVersion?: number;
  variables: Record<string, unknown>;
  environment?: string | null;
  /** Mail class — material to suppression/footer/RFC 8058 semantics (M-Messaging-5). */
  mailClass?: string | null;
  /** Request origin — "api_v1" | "dashboard_test" (M-Messaging-5). */
  source?: string | null;
}): string {
  return createHash("sha256").update(canonicalizeRequest(input)).digest("hex");
}
