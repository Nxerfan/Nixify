import { createPrivateKey } from "crypto";

/**
 * Service-aware email provider architecture — canonical types + configuration.
 *
 * ─── Architecture overview ──────────────────────────────────────────────────
 *
 *   Service != Provider != SMTP Account
 *
 *   Service:
 *     otp | transactional | broadcast
 *     (the business workload)
 *
 *   Provider technology:
 *     smtp | (future: ses, resend, etc.)
 *     (how email is sent)
 *
 *   Provider account / credential:
 *     one concrete SMTP account/configuration
 *     (the actual host/port/user/pass/from)
 *
 *   Future OTP pools will contain multiple provider accounts under the OTP
 *   service policy. Business logic never selects credentials directly.
 *
 * ─── Phase 2 contract ─────────────────────────────────────────────────────
 *
 *   Each service MAY have its own service-specific SMTP configuration block.
 *   If no service-specific block is present, the legacy shared SMTP_*
 *   configuration is used as a fully backward-compatible fallback.
 *
 *   OTP           → OTP_SMTP_* if present, else SMTP_*
 *   Transactional → TRANSACTIONAL_SMTP_* if present, else SMTP_*
 *   Broadcast     → BROADCAST_SMTP_* if present, else SMTP_*
 *
 *   Block-level precedence: if ANY service-specific variable is set, the
 *   entire service-specific block is required (all core fields). Partial
 *   blocks fail closed — they do NOT fall back field-by-field to legacy.
 *
 *   No provider pool, no multiple accounts per service, no failover, no SES.
 *
 * ─── MAIL_TRANSPORT vs EMAIL_PROVIDER ──────────────────────────────────────
 *
 *   EMAIL_PROVIDER decides provider technology (smtp, future ses, etc.).
 *   MAIL_TRANSPORT is the low-level SMTP transport implementation selector
 *   (smtp=real SMTP, gmail=historical alias for SMTP, console=dev-only).
 *   Business services never select either directly — they resolve through
 *   the service-aware factory.
 */

/**
 * Canonical email service identifier. Represents the business workload, NOT
 * the concrete provider. Business logic uses this to resolve the correct
 * provider/configuration boundary.
 */
export type EmailService = "otp" | "transactional" | "broadcast";

/**
 * Explicit, validated SMTP account configuration. A concrete SMTP transport
 * is constructible from this object without reading global env vars — this is
 * required for the future OTP provider pool where multiple SMTP accounts
 * coexist in the same process.
 */
export interface SmtpAccountConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
  from: string;
  replyTo?: string;
  dkim?: {
    domainName: string;
    keySelector: string;
    privateKey: string;
  } | null;
}

/** The uppercase prefix for each service's env var block. */
const SERVICE_PREFIX: Record<EmailService, string> = {
  otp: "OTP",
  transactional: "TRANSACTIONAL",
  broadcast: "BROADCAST",
};

/**
 * Check whether ANY service-specific configuration variable is DEFINED for
 * the given service. Uses explicit existence semantics (`!== undefined`),
 * NOT truthiness — an empty string still activates the block.
 *
 * If at least one is present, the service-specific block is considered
 * "activated" and all core fields are required.
 */
function hasServiceSpecificConfig(service: EmailService): boolean {
  const p = SERVICE_PREFIX[service];
  const names = [
    `${p}_SMTP_HOST`,
    `${p}_SMTP_PORT`,
    `${p}_SMTP_USER`,
    `${p}_SMTP_PASS`,
    `${p}_SMTP_FROM`,
    `${p}_MAIL_REPLY_TO`,
    `${p}_DKIM_DOMAIN`,
    `${p}_DKIM_SELECTOR`,
    `${p}_DKIM_PRIVATE_KEY`,
  ];
  return names.some((name) => process.env[name] !== undefined);
}

/**
 * Load service-specific SMTP configuration. All core fields are required;
 * DKIM is an optional atomic group (all-or-nothing). Does NOT fall back
 * field-by-field to legacy env vars.
 */
function loadServiceSpecificConfig(service: EmailService): SmtpAccountConfig {
  const p = SERVICE_PREFIX[service];
  const host = required(`${p}_SMTP_HOST`);
  const portStr = required(`${p}_SMTP_PORT`);
  const port = validatePort(portStr, `${p}_SMTP_PORT`);
  const user = required(`${p}_SMTP_USER`);
  const pass = required(`${p}_SMTP_PASS`);
  const from = required(`${p}_SMTP_FROM`);
  // replyTo: service-specific only — do NOT inherit global MAIL_REPLY_TO.
  const replyTo = process.env[`${p}_MAIL_REPLY_TO`] || user;

  const dkimDomain = process.env[`${p}_DKIM_DOMAIN`];
  const dkimSelector = process.env[`${p}_DKIM_SELECTOR`];
  const dkimRawKey = process.env[`${p}_DKIM_PRIVATE_KEY`];
  const dkim = resolveServiceDkim(dkimDomain, dkimSelector, dkimRawKey);
  const config: SmtpAccountConfig = { host, port, user, pass, from, replyTo, dkim };
  assertDkimAlignment(config);
  return config;
}

/**
 * Load legacy shared SMTP configuration (the existing SMTP_* variables).
 * This is the backward-compatible fallback when no service-specific block
 * is present.
 *
 * STRICT-RECHECK ITEM 23 — DKIM FAIL-LOUD (legacy partial config). The legacy
 * DKIM group used to be permissive: a PARTIAL group (e.g. DKIM_DOMAIN +
 * DKIM_PRIVATE_KEY set but DKIM_SELECTOR missing) silently disabled DKIM and
 * shipped UNSIGNED mail — fail-open, a deliverability hole (receivers score
 * unsigned mail, DMARC fails, spam folder). Now the group is atomic like the
 * service-specific one: all three set → DKIM enabled (key parse-validated);
 * ANY defined but incomplete → THROW; none defined → unsigned (optional).
 */
function loadLegacyConfig(): SmtpAccountConfig {
  const host = required("SMTP_HOST");
  const portStr = required("SMTP_PORT");
  const port = validatePort(portStr, "SMTP_PORT");
  const user = required("SMTP_USER");
  const pass = required("SMTP_PASS");
  const from = required("SMTP_FROM");
  const replyTo = process.env.MAIL_REPLY_TO || user || from;

  const dkimDomain = process.env.DKIM_DOMAIN;
  const dkimSelector = process.env.DKIM_SELECTOR;
  const dkimRawKey = process.env.DKIM_PRIVATE_KEY;
  const dkim = resolveLegacyDkim(dkimDomain, dkimSelector, dkimRawKey);
  const config: SmtpAccountConfig = { host, port, user, pass, from, replyTo, dkim };
  assertDkimAlignment(config);
  return config;
}

/**
 * Resolve DKIM for the LEGACY shared configuration (strict recheck item 23:
 * atomic group — fail LOUD on partial config, never silently unsigned).
 *   - none of the three defined → DKIM disabled (null, no throw);
 *   - all three non-empty → DKIM enabled (key parse-validated);
 *   - anything in between (partial or an empty value) → THROW.
 */
function resolveLegacyDkim(
  domain: string | undefined,
  selector: string | undefined,
  rawKey: string | undefined,
): SmtpAccountConfig["dkim"] {
  const anyDefined = domain !== undefined || selector !== undefined || rawKey !== undefined;
  if (!anyDefined) return null;
  if (!domain || !selector || !rawKey) {
    throw new Error(
      "Legacy DKIM configuration is partial — DKIM_DOMAIN, DKIM_SELECTOR, and DKIM_PRIVATE_KEY must ALL be set (non-empty) to sign mail, or all removed to send unsigned. Partial config previously shipped UNSIGNED mail silently (strict recheck item 23).",
    );
  }
  const privateKey = rawKey.includes("\\n")
    ? rawKey.replace(/\\n/g, "\n")
    : rawKey;
  assertDkimKeyParses(privateKey, "DKIM_PRIVATE_KEY");
  return { domainName: domain, keySelector: selector, privateKey };
}

/**
 * STRICT-RECHECK ITEM 23 — DKIM FAIL-LOUD (key validation). A DKIM private key
 * that does not parse as a PEM would previously be discovered only at FIRST
 * SEND (nodemailer signs lazily): every send of the period failed, and for
 * broadcast batches the failure repeated recipient-by-recipient. Now the key
 * is parse-validated at CONFIG-LOAD time (transport construction, startup
 * validation) — a broken key fails the deployment loudly with a secret-free
 * error before any recipient work starts. Accepted formats: RSA / EC / PKCS#8
 * PEM (including \n-escaped single-line values, which are unescaped first).
 */
function assertDkimKeyParses(privateKey: string, label: string): void {
  try {
    createPrivateKey(privateKey);
  } catch {
    throw new Error(
      `${label} is not a parseable private key (PEM). DKIM signing would fail on every send — refusing to start. Provide a valid PEM (-----BEGIN PRIVATE KEY----- or -----BEGIN RSA PRIVATE KEY-----) in the DKIM_PRIVATE_KEY variable.`,
    );
  }
}

/**
 * Resolve DKIM for a SERVICE-SPECIFIC configuration block.
 *
 * Two-phase contract (do NOT conflate these):
 *
 *   1. ACTIVATION — determined by PRESENCE (`!== undefined`):
 *        - none defined → DKIM disabled (return null, no throw);
 *        - at least one defined → DKIM group is activated.
 *
 *   2. VALIDITY — once activated, every value must be NON-EMPTY:
 *        - all three non-empty → DKIM enabled;
 *        - any activated value missing OR empty → fail closed (throws).
 *
 * An empty string ("") is DEFINED (activates the group) but is NOT valid.
 * This is stricter than the legacy shared DKIM (which is permissive) because
 * service-specific DKIM is an explicit, atomic operator choice.
 *
 * Does NOT borrow missing fields from the shared DKIM configuration.
 * Does NOT include any DKIM secret value in the error message.
 */
function resolveServiceDkim(
  domain: string | undefined,
  selector: string | undefined,
  rawKey: string | undefined,
): SmtpAccountConfig["dkim"] {
  const anyDefined =
    domain !== undefined || selector !== undefined || rawKey !== undefined;
  if (!anyDefined) return null;

  if (!domain || !selector || !rawKey) {
    throw new Error(
      "Service-specific DKIM configuration is partial or contains empty values — all service-specific DKIM variables must be set to non-empty values, or all must be absent.",
    );
  }

  const privateKey = rawKey.includes("\\n")
    ? rawKey.replace(/\\n/g, "\n")
    : rawKey;
  // STRICT-RECHECK ITEM 23 — key parse-validated at config time, not at
  // first send.
  assertDkimKeyParses(privateKey, "Service-specific DKIM_PRIVATE_KEY");
  return { domainName: domain, keySelector: selector, privateKey };
}


/**
 * Extract the domain from a From header value ("Name <user@domain>" or
 * "user@domain"). Returns null when no domain is parseable.
 */
export function extractFromDomain(from: string): string | null {
  const match = from.match(/<([^<>\s]+@[^<>\s]+)>/);
  const addr = match ? match[1] : from.trim();
  const at = addr.lastIndexOf("@");
  if (at <= 0 || at === addr.length - 1) return null;
  return addr.slice(at + 1).toLowerCase();
}

/**
 * DMARC-RELAXED alignment check between the From domain and the DKIM domain:
 * aligned when equal, or when one is a subdomain of the other. A misaligned
 * pair (e.g. From alice@sendgrid.net signed with d=example.com) fails DMARC
 * for every recipient — the signature is useless, so shipping it is a config
 * error, not a degraded mode.
 */
export function isDkimAligned(fromDomain: string, dkimDomain: string): boolean {
  const a = fromDomain.toLowerCase();
  const b = dkimDomain.toLowerCase();
  if (a === b) return true;
  return a.endsWith("." + b) || b.endsWith("." + a);
}

/**
 * Fail-closed DKIM alignment validation. When DKIM is configured, the From
 * header domain and the DKIM d= domain must be DMARC-aligned (relaxed
 * alignment: equal or subdomain). Misaligned DKIM silently ships mail that
 * fails DMARC at every receiver — the audited defect — so it throws with a
 * clear, secret-free error naming only the two domains.
 */
export function assertDkimAlignment(config: SmtpAccountConfig): void {
  if (!config.dkim) return;
  const fromDomain = extractFromDomain(config.from);
  if (!fromDomain) {
    throw new Error(
      "SMTP_FROM is not a parseable email address — DKIM alignment cannot be validated.",
    );
  }
  if (!isDkimAligned(fromDomain, config.dkim.domainName)) {
    throw new Error(
      `DKIM misalignment: the From domain (${fromDomain}) is not aligned with the DKIM domain (${config.dkim.domainName}). Aligned mail requires the domains to match (or be subdomains of each other) — otherwise every signed message fails DMARC. Fix SMTP_FROM or the DKIM_DOMAIN pair.`,
    );
  }
}

/**
 * Validate that a port string is a valid TCP port.
 * Rejects non-numeric, NaN, zero, negative, and >65535 values.
 * Error messages name the env var but NEVER its value.
 */
function validatePort(portStr: string, envVarName: string): number {
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `Invalid SMTP port in ${envVarName}: must be an integer between 1 and 65535.`,
    );
  }
  return port;
}

/**
 * Load SMTP configuration for a specific email service.
 *
 * Resolution order (block-level precedence, NOT field-by-field mixing):
 *   1. If ANY service-specific env var exists for this service → load the
 *      complete service-specific block (all core fields required, fail
 *      closed if partial).
 *   2. Otherwise → load the legacy shared SMTP_* configuration.
 *
 * This is the SINGLE authoritative configuration resolver. Business code
 * must not read service-specific SMTP env vars directly.
 *
 * Throws if required env vars are missing or invalid (fail-closed).
 */
export function loadSmtpConfig(service: EmailService): SmtpAccountConfig {
  if (hasServiceSpecificConfig(service)) {
    return loadServiceSpecificConfig(service);
  }
  return loadLegacyConfig();
}

/**
 * Validate that the SMTP configuration for the given service is usable.
 * Delegates to the SAME canonical `loadSmtpConfig(service)` used by real
 * transport construction — so validation and sending can NEVER diverge.
 *
 * Called before OTP DB mutations to prevent orphan rows. Does not construct
 * a transport; only resolves + discards the config (which throws on missing
 * required env vars).
 */
export function assertSmtpConfig(service: EmailService): void {
  loadSmtpConfig(service);
}

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}
