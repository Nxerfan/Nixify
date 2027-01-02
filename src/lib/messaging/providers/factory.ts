/**
 * Service-aware provider factory.
 *
 * Single source of truth for "which provider is active for this service?".
 * Routes and services MUST call `getEmailProviderForService(service)` —
 * they MUST NOT instantiate a concrete provider class directly.
 *
 * ─── Service-aware resolution ──────────────────────────────────────────────
 *
 *   getEmailProviderForService("transactional") → SmtpEmailProvider
 *   getEmailProviderForService("broadcast")     → SmtpEmailProvider
 *
 * OTP uses the MailTransport layer (createMailTransportForService("otp"))
 * during this phase — that's its mature path. Both layers resolve through
 * the same canonical service/config model.
 *
 * ─── MAIL_TRANSPORT vs EMAIL_PROVIDER ──────────────────────────────────────
 *
 *   EMAIL_PROVIDER decides provider technology (smtp, future ses, etc.).
 *   MAIL_TRANSPORT is the low-level SMTP transport implementation selector.
 *   Business services never select either directly.
 *
 * ─── Phase 1 behavior ─────────────────────────────────────────────────────
 *
 *   transactional → smtp (current SMTP credentials)
 *   broadcast     → smtp (current SMTP credentials)
 *   otp           → smtp transport (current SMTP credentials, via MailTransport)
 *
 * Unknown configured provider values fail closed. No silent fallback.
 *
 * ─── No module-load env freezing ──────────────────────────────────────────
 *
 * Configuration is read at call time (not module load time) so tests can
 * set env vars after import without hitting stale cached values. Cached
 * provider INSTANCES are fine (SMTP pool reuse), and the cache key now
 * includes the resolved CONFIG FINGERPRINT (re-audit SMTP-C2), so a config
 * rotation builds a fresh provider/transport instead of serving stale
 * credentials — the "resolved per-call" claim below is now actually true.
 */

import { SmtpEmailProvider } from "./smtp";
import type { EmailProvider } from "./provider";
import type { EmailService } from "./service-types";
import { smtpConfigFingerprint } from "@/lib/mail/transport";

const ALLOWED_PROVIDERS = new Set(["smtp"]);

// STRICT-RECHECK ITEM 23 — CACHE INVALIDATION. The cache was previously
// keyed by service ONLY and checked BEFORE reading EMAIL_PROVIDER, so a
// selector change kept serving the stale provider forever (the module doc
// even CLAIMED "the provider NAME ... [is] resolved per-call"). Now the
// cache key includes the selector VALUE: same selector → cached instance
// reused; changed selector → a new provider is built and cached. Correct
// without any test hook.
const providerCache = new Map<string, EmailProvider>();

/**
 * Returns the configured EmailProvider for the given service.
 * The same instance is reused per (service, EMAIL_PROVIDER) within a process.
 *
 * Throws if `EMAIL_PROVIDER` is set to an unknown value — fail-closed.
 */
export function getEmailProviderForService(service: EmailService): EmailProvider {
  // Read at call time — do NOT freeze at module load.
  const providerName = (process.env.EMAIL_PROVIDER ?? "smtp").toLowerCase();

  if (!ALLOWED_PROVIDERS.has(providerName)) {
    throw new Error(
      `Unknown EMAIL_PROVIDER='${providerName}'. Supported: smtp.`,
    );
  }

  // Cache keyed by (service, selector, CONFIG FINGERPRINT) — re-audit
  // SMTP-C2: the (service, selector) key caught only selector changes; the
  // provider instance froze the SMTP config inside its transport, so a
  // rotated SMTP_PASS / DKIM key had no effect until restart. The config
  // fingerprint (see transport.ts) invalidates on ANY resolved-config
  // change; unchanged config keeps instance reuse. The fingerprint is
  // computed ONLY when the transport will actually be SMTP — the console
  // (dev-only) transport involves no SMTP config, and eagerly loading one
  // would fail-closed console-mode environments that intentionally run
  // without SMTP_* env.
  const transportChoice = (process.env.MAIL_TRANSPORT ?? "smtp").toLowerCase();
  const cacheKey =
    transportChoice === "console"
      ? `${service}|${providerName}|console`
      : `${service}|${providerName}|smtp|${smtpConfigFingerprint(service)}`;
  const cached = providerCache.get(cacheKey);
  if (cached) return cached;

  let provider: EmailProvider;
  if (providerName === "smtp") {
    // Pass the service so SmtpEmailProvider resolves the correct
    // service-aware transport (not a hardcoded "transactional" default).
    provider = new SmtpEmailProvider(service);
  } else {
    // Unreachable — ALLOWED_PROVIDERS check rejects unknown values.
    throw new Error(`Provider '${providerName}' is not implemented.`);
  }

  providerCache.set(cacheKey, provider);
  return provider;
}

/**
 * Returns the configured provider NAME without instantiating.
 * Used by code paths that need the provider name for audit logging.
 */
export function getActiveProviderName(): string {
  const providerName = (process.env.EMAIL_PROVIDER ?? "smtp").toLowerCase();
  if (!ALLOWED_PROVIDERS.has(providerName)) {
    throw new Error(
      `Unknown EMAIL_PROVIDER='${providerName}'. Supported: smtp.`,
    );
  }
  return providerName;
}

/**
 * Legacy backward-compatible entry point. Delegates to
 * `getEmailProviderForService("transactional")` since the legacy callers
 * were all transactional/messaging paths.
 */
export function getEmailProvider(): EmailProvider {
  return getEmailProviderForService("transactional");
}

/** Test hook: reset the per-service provider cache. */
export function __resetProviderCacheForTests(): void {
  providerCache.clear();
}
