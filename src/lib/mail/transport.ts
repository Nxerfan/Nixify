import nodemailer from "nodemailer";
import { createHash } from "crypto";
import type { Transporter, SendMailOptions } from "nodemailer";
import type { SmtpAccountConfig, EmailService } from "@/lib/messaging/providers/service-types";
import { loadSmtpConfig, assertSmtpConfig } from "@/lib/messaging/providers/service-types";

/**
 * Mail transport abstraction.
 *
 * The application only ever talks to the `MailTransport` interface. The
 * concrete implementation is selected by `createMailTransport()` /
 * `createMailTransportForService()` based on the `MAIL_TRANSPORT` env var:
 *
 *   - "smtp" (default, production): `SmtpMailTransport` — real SMTP delivery.
 *     Reads SMTP_HOST/PORT/USER/PASS/FROM so the exact same code targets
 *     any SMTP relay by changing env vars only.
 *   - "console" (dev only): `ConsoleMailTransport` — prints to stdout.
 *     Never runs in production.
 *
 * Tests inject a fake transport via dependency injection.
 *
 * ─── Architecture ──────────────────────────────────────────────────────────
 *
 *   EmailProvider (provider technology selector: smtp, future ses)
 *     └── SmtpEmailProvider (adapter to MailTransport)
 *          └── MailTransport (low-level SMTP implementation)
 *               └── SmtpMailTransport (concrete SMTP via nodemailer)
 *
 * ─── Deliverability ────────────────────────────────────────────────────────
 *
 * Every outgoing message includes:
 *   - Reply-To (defaults to SMTP_USER)
 *   - Auto-Submitted: auto-generated (RFC 3834)
 *   - X-Auto-Response-Suppress: All
 *
 * List-Unsubscribe headers are NOT set by default. RFC 8058's one-click
 * (`List-Unsubscribe-Post: List-Unsubscribe=One-Click`) requires an https:
 * URL — a mailto-only value paired with One-Click is invalid and mail clients
 * will never POST it. Per-recipient https one-click unsubscribe headers are
 * added ONLY by marketing sends (broadcast dispatch passes explicit
 * List-Unsubscribe + List-Unsubscribe-Post headers per recipient; marketing
 * automation mail embeds the unsubscribe link in the system footer). OTP and
 * service/transactional mail are not list mail — they carry no unsubscribe
 * headers at all.
 *
 * When DKIM_DOMAIN / DKIM_SELECTOR / DKIM_PRIVATE_KEY are set, messages are
 * DKIM-signed.
 */

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  headers?: Record<string, string>;
}

/**
 * Transport send result — deep-audit M-SMTP-2: nodemailer can resolve with
 * PER-RECIPIENT outcomes (info.accepted / info.rejected / info.rejectedErrors,
 * e.g. when a pooled session partially accepts a multi-recipient envelope).
 * Callers MUST honor these instead of treating any resolve as full success.
 */
export interface MailTransportResult {
  messageId: string;
  /** Recipients the relay accepted (normalized lowercase emails). */
  accepted: string[];
  /** Recipients the relay rejected, with the raw rejection reason. */
  rejected: Array<{ recipient: string; response?: string }>;
}

export interface MailTransport {
  send(message: MailMessage): Promise<MailTransportResult>;
  // (overload shape kept for callers using positional args)
}

export interface MailSender {
  send(to: string, subject: string, text: string, html: string): Promise<MailTransportResult>;
}

/**
 * Real SMTP transport. Constructible from an explicit `SmtpAccountConfig`
 * (required for future multi-account provider pools) or from env vars
 * (backward-compatible legacy path).
 *
 * Formerly named `GmailSmtpTransport` — renamed to `SmtpMailTransport`
 * because the implementation is ordinary SMTP, not Gmail-specific. A
 * compatibility alias is exported below.
 */
export class SmtpMailTransport implements MailTransport, MailSender {
  private transporter: Transporter;
  private readonly config: SmtpAccountConfig;

  constructor(config?: SmtpAccountConfig) {
    // If no explicit config is provided, resolve through the canonical
    // service-aware loader (which reads the same legacy SMTP_* env vars).
    this.config = config ?? loadSmtpConfig("transactional");
    // BOUNDED TIMEOUTS (audited fix): previously the transport had NO
    // connection/greeting/socket timeouts — a stalled SMTP relay could hang
    // a serverless invocation until the platform's own timeout killed it.
    // Defaults: 20s connect, 20s greeting, 60s socket (our mail is small;
    // large-attachment senders can raise SMTP_SOCKET_TIMEOUT_MS).
    const baseOptions = {
      host: this.config.host,
      port: this.config.port,
      secure: this.config.port === 465,
      auth: { user: this.config.user, pass: this.config.pass },
      requireTLS: true,
      connectionTimeout: smtpTimeoutMs("SMTP_CONNECTION_TIMEOUT_MS", 20_000),
      greetingTimeout: smtpTimeoutMs("SMTP_GREETING_TIMEOUT_MS", 20_000),
      socketTimeout: smtpTimeoutMs("SMTP_SOCKET_TIMEOUT_MS", 60_000),
    };
    // STRICT-RECHECK ITEM 23 — CONNECTION POOLING (was: a brand-new TCP+TLS
    // +AUTH handshake for EVERY message — a broadcast batch of 25 paid the
    // full handshake 25 times, throttling throughput and hammering the
    // relay). Pooled connections are reused up to SMTP_POOL_MAX_MESSAGES
    // messages before recycling; SMTP_POOL=false is an explicit escape
    // hatch (one fresh connection per message, the old behavior). Bounded
    // by SMTP_POOL_MAX_CONNECTIONS (default 3). The two createTransport
    // branches mirror nodemailer's pooled vs plain transport types.
    if (smtpPoolEnabled()) {
      this.transporter = nodemailer.createTransport({
        ...baseOptions,
        pool: true,
        maxConnections: smtpPoolBoundedInt("SMTP_POOL_MAX_CONNECTIONS", 3, 1, 10),
        maxMessages: smtpPoolBoundedInt("SMTP_POOL_MAX_MESSAGES", 100, 1, 1000),
      });
    } else {
      this.transporter = nodemailer.createTransport({ ...baseOptions });
    }
  }

  async send(arg: MailMessage | string, subject?: string, text?: string, html?: string) {
    const message: MailMessage =
      typeof arg === "string"
        ? { to: arg, subject: subject ?? "", text: text ?? "", html: html ?? "" }
        : arg;

    // Non-marketing default headers. List-Unsubscribe is deliberately NOT
    // included here: the default mail classes are OTP and service/transactional
    // mail (not list mail), and a mailto: URL combined with RFC 8058
    // List-Unsubscribe-Post would be an invalid one-click pair. Marketing
    // sends (broadcast dispatch, marketing automation) provide their own
    // per-recipient https unsubscribe headers/links.
    const defaultHeaders = {
      "Auto-Submitted": "auto-generated",
      "X-Auto-Response-Suppress": "All",
    };
    const mailOptions: SendMailOptions = {
      from: this.config.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      html: message.html,
      replyTo: this.config.replyTo ?? this.config.user,
      headers: { ...defaultHeaders, ...(message.headers ?? {}) },
    };

    if (this.config.dkim) {
      mailOptions.dkim = {
        domainName: this.config.dkim.domainName,
        keySelector: this.config.dkim.keySelector,
        privateKey: this.config.dkim.privateKey,
      };
    }

    const info = await this.transporter.sendMail(mailOptions);
    // M-SMTP-2: surface nodemailer's per-recipient outcomes. The values are
    // arrays of addresses (sometimes "Name <addr>" for accepted) — normalize
    // to bare lowercase emails.
    const stripAddr = (v: unknown): string => {
      const raw = typeof v === "string" ? v : String(v ?? "");
      const m = /<([^>]+)>/.exec(raw);
      return (m ? m[1] : raw).trim().toLowerCase();
    };
    const accepted: string[] = ((info as { accepted?: unknown[] }).accepted ?? [])
      .map(stripAddr)
      .filter(Boolean);
    const rejectedRaw = (info as { rejected?: unknown[]; rejectedErrors?: unknown[] }).rejected ?? [];
    const rejectedErrors = (info as { rejectedErrors?: unknown[] }).rejectedErrors ?? [];
    const rejected: Array<{ recipient: string; response?: string }> = rejectedRaw
      .map((r, i) => {
        const err = rejectedErrors[i];
        const response =
          err && typeof err === "object" && "message" in err
            ? String((err as { message?: unknown }).message).slice(0, 200)
            : undefined;
        return { recipient: stripAddr(r), response };
      })
      .filter((r) => r.recipient !== "");
    return { messageId: info.messageId, accepted, rejected };
  }

  /**
   * Re-audit M5b — release the underlying (pooled) nodemailer transporter.
   * Evicted transports are closed so a config-rotation replacement does not
   * leak open SMTP sockets. Fire-and-forget with a guarded catch — a close
   * failure must never break the send path.
   */
  close(): void {
    try {
      const closed = (this.transporter as unknown as { close?: () => unknown }).close?.();
      if (closed && typeof (closed as Promise<void>).catch === "function") {
        (closed as Promise<void>).catch(() => {});
      }
    } catch {
      // Best-effort teardown only.
    }
  }
}

/**
 * Development-only transport. Writes a BOUNDED SUMMARY of the message to
 * stdout — NEVER the body. NEVER selected in production.
 *
 * deep-audit M-SMTP-3 — this transport used to print the FULL text/plain
 * body to stdout. For OTP mail that body contains the one-time code itself,
 * and dev-server stdout is captured by CI logs, terminal history and shared
 * tooling with far weaker access control than the recipient's mailbox.
 * Now only the envelope metadata is logged: to, subject, body LENGTHS and a
 * messageId-ish token — the text and html bodies are never printed.
 * (The production gate that refuses MAIL_TRANSPORT=console in production is
 * unchanged — this remains a dev-only transport.)
 */
export class ConsoleMailTransport implements MailTransport, MailSender {
  async send(arg: MailMessage | string, subject?: string, text?: string, html?: string) {
    const message: MailMessage =
      typeof arg === "string"
        ? { to: arg, subject: subject ?? "", text: text ?? "", html: html ?? "" }
        : arg;
    const messageId = `console-${Date.now()}`;
    // Bounded fields — even a hostile dev payload cannot blow up the log line.
    const bound = (s: string, max: number) =>
      s.length <= max ? s : `${s.slice(0, max)}…`;
    console.log(
      [
        "DEV MAIL (console transport) — body suppressed",
        `To: ${bound(message.to, 254)}`,
        `Subject: ${bound(message.subject, 200)}`,
        `Text: ${message.text.length} chars`,
        `Html: ${message.html.length} chars`,
        `MessageId: ${messageId}`,
      ].join(" | "),
    );
    // M-SMTP-2: the console transport "accepts" every recipient (nothing is
    // actually relayed) — the unified MailTransportResult shape.
    return { messageId, accepted: [String(message.to).toLowerCase()], rejected: [] };
  }
}

/** Compatibility alias for the renamed class (was GmailSmtpTransport). */
export const GmailSmtpTransport = SmtpMailTransport;

// ---- Service-aware transport cache ----------------------------------------

/**
 * STRICT-RECHECK ITEM 23 — CACHE INVALIDATION. The cache was previously keyed
 * by service ONLY and checked BEFORE reading MAIL_TRANSPORT, so a selector
 * change (tests, future runtime reconfiguration) kept serving the stale
 * transport forever — the module docs even CLAIMED "configuration is read at
 * call time". Now the cache key includes the selector VALUE: same selector
 * → cached instance reused (pooling preserved); changed selector → the new
 * transport is built and cached. No test hook required for correctness.
 *
 * Re-audit M5b — BOUNDED LRU: the cache used to be an UNBOUNDED Map, so
 * every config-rotation fingerprint (SMTP_PASS/DKIM key rotated repeatedly)
 * accumulated one pooled transporter per distinct key for the life of the
 * process — open sockets and TLS sessions leaked forever, and evicted-free
 * entries also never got closed. The cache is now a bounded LRU (max
 * TRANSPORT_CACHE_MAX_ENTRIES): a cache HIT refreshes recency (Map insertion
 * order), an OVERFLOW evicts the LEAST-recently-used entry and CLOSES its
 * transporter (duck-typed — ConsoleMailTransport has no close()).
 */
const TRANSPORT_CACHE_MAX_ENTRIES = 16;
const transportCache = new Map<string, MailTransport>();

/** Refresh recency for an existing entry (Map iteration order = LRU order). */
function touchTransportCacheEntry(key: string): void {
  const entry = transportCache.get(key);
  if (entry !== undefined) {
    transportCache.delete(key);
    transportCache.set(key, entry);
  }
}

/** Duck-typed best-effort close for evicted transports. */
function closeTransportQuietly(transport: MailTransport): void {
  try {
    const closer = (transport as { close?: unknown }).close;
    if (typeof closer === "function") {
      (closer as () => unknown).call(transport);
    }
  } catch {
    // Never let cache bookkeeping break the send path.
  }
}

/** Evict least-recently-used entries (closing them) until within the bound. */
function evictTransportCacheOverflow(): void {
  while (transportCache.size > TRANSPORT_CACHE_MAX_ENTRIES) {
    const oldestKey = transportCache.keys().next().value as string | undefined;
    if (oldestKey === undefined) break;
    const evicted = transportCache.get(oldestKey);
    transportCache.delete(oldestKey);
    if (evicted) closeTransportQuietly(evicted);
  }
}

/** TEST-ONLY introspection: the number of live cached transports. */
export function __getMailTransportCacheSizeForTests(): number {
  return transportCache.size;
}

/**
 * Valid MAIL_TRANSPORT values. Anything else fails closed.
 *   - unset/default → smtp (real SMTP)
 *   - "smtp" → real SMTP (explicit, matches .env.example)
 *   - "gmail" → real SMTP (historical compatibility alias)
 *   - "console" → dev-only ConsoleMailTransport (throws in production)
 */
const VALID_MAIL_TRANSPORTS = new Set(["smtp", "gmail", "console"]);

/**
 * Re-audit SMTP-C2 — a short hash of the RESOLVED service SMTP config's
 * material fields (credentials included, but ONLY as hash input — the
 * fingerprint is never logged or persisted). Exported for the provider
 * factory so both caches invalidate on config change.
 */
export function smtpConfigFingerprint(service: EmailService): string {
  const config = loadSmtpConfig(service);
  const material = [
    config.host,
    String(config.port),
    config.user,
    config.pass,
    config.from,
    config.replyTo ?? "",
    config.dkim?.domainName ?? "",
    config.dkim?.keySelector ?? "",
    config.dkim?.privateKey ?? "",
  ].join("\u0000");
  return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

/**
 * Returns the application mail transport for a specific email service.
 *
 * The cache is keyed by EmailService so future service-specific configuration
 * (OTP provider pool, etc.) can coexist without one service's cache
 * leaking to another.
 *
 * Phase 1: all services resolve to the same SMTP config via the canonical
 * `loadSmtpConfig(service)` path, but the cache is still per-service to
 * preserve the isolation boundary.
 */
export function createMailTransportForService(service: EmailService): MailTransport {
  const choice = (process.env.MAIL_TRANSPORT ?? "smtp").toLowerCase();
  if (!VALID_MAIL_TRANSPORTS.has(choice)) {
    throw new Error(
      `Unknown MAIL_TRANSPORT='${choice}'. Supported: smtp, gmail, console.`,
    );
  }
  // Re-audit SMTP-C2 — the cache key includes a CONFIG FINGERPRINT. The
  // (service, selector) key caught only SELECTOR changes; the resolved
  // SMTP config (host/port/user/pass/from/replyTo/DKIM material) was frozen
  // inside the cached instance for the life of the process — a rotated
  // SMTP_PASS or DKIM key had NO effect until restart, while assertMailConfig()
  // (re-read per OTP issue) validated the NEW env: "valid" config, sends
  // authenticating with the OLD password (EAUTH on every send). The
  // fingerprint (hashed, never logged) makes any config-value change build
  // and cache a fresh transport; unchanged config keeps pooling. This also
  // makes the (previously aspirational) "resolved per-call" factory doc
  // TRUE. Fail-closed for free: an invalid config now throws on every call
  // instead of silently reusing a stale transport.
  const cacheKey =
    choice === "console"
      ? `${service}|${choice}`
      : `${service}|${choice}|${smtpConfigFingerprint(service)}`;
  const cached = transportCache.get(cacheKey);
  if (cached !== undefined) {
    // LRU touch — a hit refreshes recency so a hot transport is never the
    // one evicted.
    touchTransportCacheEntry(cacheKey);
    return cached;
  }

  let transport: MailTransport;
  if (choice === "console") {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "MAIL_TRANSPORT=console is not permitted in production. Set SMTP_* and use the smtp transport.",
      );
    }
    transport = new ConsoleMailTransport();
  } else {
    // "smtp" or "gmail" (historical alias) → real SMTP.
    // Resolve configuration through the canonical service-aware loader.
    const config = loadSmtpConfig(service);
    transport = new SmtpMailTransport(config);
  }

  transportCache.set(cacheKey, transport);
  // Re-audit M5b — enforce the bound and close whatever fell out.
  evictTransportCacheOverflow();
  return transport;
}

/**
 * Legacy entry point — resolves to the default (non-service-aware) transport.
 * Preserved for backward compatibility with existing call sites that don't
 * yet pass a service. Internally delegates to `createMailTransportForService`
 * with "transactional" (the legacy default for messaging paths).
 */
export function createMailTransport(): MailTransport {
  return createMailTransportForService("transactional");
}

/**
 * Validate ALL required mail env vars without constructing the transport.
 * Called before any DB writes in issueOtp() so that missing env vars are
 * detected early — before orphaned OTP rows are created.
 * Uses the canonical assertSmtpConfig so validation and actual transport
 * resolution share the same configuration contract.
 */
export function assertMailConfig(): void {
  assertSmtpConfig("otp");
}

/** Test/utility hook to reset the cached transport (used by tests). */
export function __resetMailTransportCacheForTests() {
  transportCache.clear();
}

// ---- Helpers ---------------------------------------------------------------
// (extractEmail was removed with the default mailto List-Unsubscribe header —
// no remaining call sites.)

/**
 * Read a bounded SMTP timeout in milliseconds from an env var with a safe
 * default. Values below 1s or non-numeric input fall back to the default —
 // a misconfigured timeout must never disable the bound entirely.
 */
export function smtpTimeoutMs(envName: string, defaultMs: number): number {
  const raw = process.env[envName];
  if (!raw) return defaultMs;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1000) return defaultMs;
  return Math.min(parsed, 10 * 60 * 1000); // capped at 10 minutes
}

/**
 * STRICT-RECHECK ITEM 23 — pooling master switch. Pooling is ON by default
 * (the defect was its absence); SMTP_POOL=false (any case) is the explicit
 * operator escape hatch. Any other value keeps pooling enabled.
 */
export function smtpPoolEnabled(): boolean {
  const raw = (process.env.SMTP_POOL ?? "").trim().toLowerCase();
  return raw !== "false";
}

/**
 * STRICT-RECHECK ITEM 23 — bounded pooling knob (SMTP_POOL_MAX_CONNECTIONS /
 * SMTP_POOL_MAX_MESSAGES). Invalid, non-numeric, or out-of-range values fall
 * back to the default — a misconfigured knob can never disable the bound or
 * open an unbounded pool.
 */
export function smtpPoolBoundedInt(envName: string, defaultVal: number, min: number, max: number): number {
  const raw = process.env[envName];
  if (!raw) return defaultVal;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return defaultVal;
  return parsed;
}
