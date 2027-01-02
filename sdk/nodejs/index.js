/**
 * Nixify Node.js SDK — send, verify, and resend one-time passwords over the
 * Nixify v1 REST API.
 *
 * CommonJS module — works without a build step. Requires Node 18+ (uses the
 * built-in global `fetch`, `AbortController`, and `crypto.randomUUID`).
 *
 * Availability: this SDK ships inside the Nixify repository
 * (https://github.com/Nxerfan/Nixify) under sdk/nodejs/. It is NOT published
 * to npm. To use it, copy the sdk/nodejs/ folder into your project or install
 * it from a local path (see sdk/nodejs/README.md).
 *
 * Quick start (local copy):
 *   // Assuming ./nixify-sdk points at the sdk/nodejs/ folder:
 *   const { Nixify, NixifyError } = require("./nixify-sdk");
 *   const nixify = new Nixify(process.env.NIXIFY_API_KEY);
 *   const { otp_request_id, expires_at } = await nixify.otp.send({ email: "user@example.com" });
 *   await nixify.otp.verify({ email: "user@example.com", code: "123456" });
 *
 * Retry semantics (CONSERVATIVE — OTP mutations are NOT retried on ambiguous
 * failures, because the server does NOT implement idempotency-key deduplication
 * on /otp/send or /otp/resend):
 *   - 429:           retried, honoring the Retry-After header (then backoff).
 *   - 4xx (non-429): never retried.
 *   - 5xx:           never retried automatically (an OTP send/resend may have
 *                    already side-effected server state).
 *   - network error: never retried (we cannot know if the request reached the
 *                    server, so retrying an OTP mutation is unsafe).
 *   - timeout:       never retried (same reason — ambiguous server state).
 *   - verify:        fails closed on any ambiguous failure (5xx / network /
 *                    timeout) by throwing NixifyError. It never silently
 *                    returns a "verified: false" on an ambiguous outcome.
 *
 * Errors: any non-2xx response throws a `NixifyError` with `code`, `status`,
 *   `requestId`, and `docUrl` populated from the API error shape:
 *   { error: { code, message, doc_url }, request_id }
 *   Network failures and timeouts surface as `NixifyError` with code
 *   `"network_error"` or `"timeout"` respectively.
 *   A 2xx response whose body is not valid JSON (wrong content-type or
 *   unparseable body) throws `NixifyError` with code `"invalid_response"`
 *   and the HTTP status set — it never silently resolves to `{}`.
 *   The configured `timeout` covers fetch AND body consumption: a server
 *   that stalls the body hits the timeout instead of hanging forever.
 */

"use strict";

// ---- Defaults ---------------------------------------------------------------

const DEFAULT_BASE_URL = "https://nixify.ir";
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 2;
const BACKOFF_MS = [500, 1_000, 2_000]; // fallback backoff when Retry-After is absent/invalid

// ---- Errors -----------------------------------------------------------------

/**
 * Error thrown for any non-2xx API response. Constructed from the API error
 * shape `{ error: { code, message, doc_url }, request_id }`. Network failures
 * and timeouts also surface as `NixifyError` with code `"network_error"` or
 * `"timeout"`.
 *
 * The API key is NEVER included in the error object or its properties.
 */
class NixifyError extends Error {
  /**
   * @param {string} message  Human-readable error message.
   * @param {object} opts
   * @param {string} [opts.code]      Machine-readable error code from the API.
   * @param {number} [opts.status]    HTTP status code (0 for network failures).
   * @param {string} [opts.requestId] The X-Request-Id / request_id from the response.
   * @param {string} [opts.docUrl]    Doc URL for the error code.
   */
  constructor(message, opts = {}) {
    super(message);
    this.name = "NixifyError";
    this.code = opts.code ?? "unknown_error";
    this.status = opts.status ?? 0;
    this.requestId = opts.requestId ?? null;
    this.docUrl = opts.docUrl ?? null;
  }
}

// ---- SDK --------------------------------------------------------------------

/**
 * Nixify SDK client.
 *
 * Options:
 *   - baseUrl:     API base URL (default: https://nixify.ir). MUST be https://;
 *                  plain http:// is allowed only for localhost/127.0.0.1/[::1]
 *                  (any port, local dev) — otherwise the constructor throws
 *                  `NixifyError` with code "invalid_base_url".
 *   - timeout:     per-request timeout in ms (default: 30000). Covers fetch
 *                  AND body consumption.
 *   - maxRetries:  number of retries on HTTP 429 only (default: 2). 5xx,
 *                  network errors, timeouts, and non-429 4xx are NEVER
 *                  retried automatically — see the file header for why.
 *   - logger:      { log, info, warn, error } or any function — receives one
 *                  object per request: { method, path, status, durationMs,
 *                  attempt, requestId?, error? }
 *                  The API key is NEVER included in log entries.
 */
class Nixify {
  /**
   * @param {string} apiKey  Nixify API key (mg_live_* or mg_test_*)
   * @param {object} [options]
   * @param {string} [options.baseUrl]     Default: https://nixify.ir (https://
   *     required; http:// allowed only for localhost/127.0.0.1/[::1]).
   * @param {number} [options.timeout]
   * @param {number} [options.maxRetries]
   * @param {object|function} [options.logger]
   */
  constructor(apiKey, options = {}) {
    if (!apiKey || typeof apiKey !== "string" || apiKey.trim() === "") {
      throw new NixifyError("API key is required. Pass a non-empty string (mg_live_* or mg_test_*).", {
        code: "invalid_api_key",
        status: 0,
      });
    }
    // Re-audit B-1.2 — store the key TRIMMED: a key pasted with a trailing
    // newline was previously sent verbatim in `Authorization: Bearer …`
    // (silent 401s that look like auth failures).
    this.apiKey = apiKey.trim();
    // Normalize trailing slash safely
    const baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
    // deep-audit M-SC-4 — validate the base URL BEFORE the first request can
    // send the Bearer key anywhere. https:// is required; plain http:// is
    // accepted only for local dev loops (localhost / 127.0.0.1 / [::1], any
    // port). Malformed URLs and other schemes are rejected up front.
    const baseCheck = validateBaseUrl(baseUrl);
    if (!baseCheck.ok) {
      throw new NixifyError(`Invalid baseUrl "${baseUrl}": ${baseCheck.error}`, {
        code: "invalid_base_url",
        status: 0,
      });
    }
    this.baseUrl = baseUrl;
    // RE-AUDIT round 2 — validate timeout/retries up front. The pre-fix
    // constructor stored them unvalidated: `maxRetries: Infinity` silently
    // armed an UNBOUNDED 429 retry loop, `timeout: Infinity`/NaN broke the
    // abort timer (never fires / fires immediately), and negatives made no
    // sense. Fail loudly at construction, never at request time.
    const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
    if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout < 1) {
      throw new NixifyError(
        `Invalid timeout: ${String(options.timeout)}. Use a finite number of milliseconds >= 1 (default ${DEFAULT_TIMEOUT_MS}).`,
        { code: "invalid_timeout", status: 0 },
      );
    }
    const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    if (typeof maxRetries !== "number" || !Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) {
      throw new NixifyError(
        `Invalid maxRetries: ${String(options.maxRetries)}. Use an integer between 0 and 10 (default ${DEFAULT_MAX_RETRIES}).`,
        { code: "invalid_max_retries", status: 0 },
      );
    }
    this.timeout = timeout;
    this.maxRetries = maxRetries;
    this.logger = normalizeLogger(options.logger);
  }

  /**
   * Internal request helper. Sets Authorization + Content-Type + User-Agent.
   *
   * NOTE: no Idempotency-Key header is sent. The Nixify OTP API does NOT
   * implement server-side deduplication for Idempotency-Key on /otp/send or
   * /otp/resend, so sending such a key would create a false guarantee.
   *
   * Retry policy (see file header for full rationale):
   *   - 429: retry, honoring Retry-After (fallback to backoff).
   *   - 4xx (non-429): never retry.
   *   - 5xx: never retry (OTP mutations may have already side-effected state).
   *   - network error / timeout: never retry (ambiguous server state).
   *
   * Timeout policy (deep-audit M-SC-3): the abort timer stays armed through
   * body consumption — a server that resolves headers but stalls the body
   * still hits the configured timeout.
   *
   * @param {string} method  HTTP method ("POST", "GET", ...)
   * @param {string} path    Path beginning with "/api/v1/..."
   * @param {object} [body]  JSON-serializable request body.
   * @returns {Promise<object>} Parsed JSON response.
   */
  async request(method, path, body) {
    const url = this.baseUrl + path;

    let lastError;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeout);
      const start = Date.now();

      const headers = {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": "@nixify/nodejs/1.0.0",
      };

      // deep-audit M-SC-3 — the abort timer stays armed through body
      // consumption and is cleared ONLY in the `finally` below, AFTER the
      // body parse completes (success, failure, or throw). The same total
      // timeout budget covers fetch + body: a server that stalls the body
      // (headers resolve, body never arrives) hits the configured timeout
      // instead of hanging forever.
      let result; // set on 2xx-with-valid-JSON success
      let retryDelayMs = null; // set when a 429 should be retried after the finally
      try {
        let res;
        try {
          res = await fetch(url, {
            method,
            headers,
            body: body !== undefined ? JSON.stringify(body) : undefined,
            signal: controller.signal,
          });
        } catch (err) {
          const isAbort = err && (err.name === "AbortError" || controller.signal.aborted);
          const errorObj = isAbort
            ? new NixifyError(`Request timed out after ${this.timeout}ms`, { code: "timeout", status: 0 })
            : new NixifyError(err && err.message ? err.message : "Network error", {
                code: "network_error",
                status: 0,
              });
          this._log({ method, path, status: 0, durationMs: Date.now() - start, attempt, error: errorObj });
          // Network errors and timeouts are NEVER retried. A timeout or network
          // failure means we do not know whether the request reached the server,
          // so retrying an OTP mutation (send/resend/verify) is unsafe — it could
          // issue a second OTP or consume a code that the first request already
          // consumed. Fail closed by throwing.
          throw errorObj;
        }

        const durationMs = Date.now() - start;
        const requestId = res.headers.get("X-Request-Id");
        const contentType = res.headers.get("content-type") || "";
        const isJsonContentType = contentType.includes("application/json");

        // Parse the body. The Nixify API always returns JSON. Every body read
        // is raced against the (still-armed) abort signal so a stalled body
        // cannot outlive the timeout (deep-audit M-SC-3).
        const abortBody = abortRejection(controller.signal);
        abortBody.catch(() => {}); // never an unhandled rejection on the loser
        let json = null;
        let jsonParsed = false;
        if (isJsonContentType) {
          try {
            json = await Promise.race([res.json(), abortBody]);
            jsonParsed = true;
          } catch (err) {
            if (err && (err.name === "AbortError" || controller.signal.aborted)) {
              const timeoutObj = new NixifyError(`Request timed out after ${this.timeout}ms`, {
                code: "timeout",
                status: 0,
              });
              this._log({
                method,
                path,
                status: 0,
                durationMs: Date.now() - start,
                attempt,
                error: timeoutObj,
              });
              throw timeoutObj;
            }
            jsonParsed = false;
            json = null;
          }
        }

        // 2xx — success REQUIRES a JSON body (deep-audit M-SC-2). A 2xx with
        // a non-JSON content-type or an unparseable body is a contract
        // violation and used to silently resolve to {} — it now throws
        // `invalid_response` with the HTTP status included. The body snippet
        // in the message is truncated so the whole body is never dumped.
        if (res.ok) {
          if (!jsonParsed) {
            let snippet = "";
            if (!isJsonContentType) {
              // The body was not consumed by res.json() — grab a short
              // snippet, still raced against the armed abort timer.
              try {
                const text = await Promise.race([res.text(), abortBody]);
                snippet = truncateBodySnippet(text);
              } catch {
                snippet = "";
              }
            }
            const reason = isJsonContentType
              ? "the body did not parse as JSON"
              : `content-type is ${contentType || "(none)"}`;
            const errorObj = new NixifyError(
              `Invalid response from the Nixify API: HTTP ${res.status} without a valid JSON body (${reason})${
                snippet ? ` — body: ${snippet}` : ""
              }`,
              { code: "invalid_response", status: res.status, requestId },
            );
            this._log({ method, path, status: res.status, durationMs, attempt, requestId, error: errorObj });
            throw errorObj;
          }
          this._log({ method, path, status: res.status, durationMs, attempt, requestId });
          // RE-AUDIT round 2 — a 2xx body that parses to a SCALAR (`123`,
          // `"ok"`, `true`) is not a valid Nixify API response. Treating it as
          // success made `sendOtp()` resolve `123` and `verifyOtp()` pass
          // verification on a garbage/proxy response. Require a non-null
          // plain OBJECT exactly like every real endpoint returns.
          if (json === null || typeof json !== "object" || Array.isArray(json)) {
            const errorObj = new NixifyError(
              `Invalid response from the Nixify API: HTTP ${res.status} with a non-object JSON body (got ${json === null ? "null" : Array.isArray(json) ? "array" : typeof json}).`,
              { code: "invalid_response", status: res.status, requestId },
            );
            this._log({ method, path, status: res.status, durationMs, attempt, requestId, error: errorObj });
            throw errorObj;
          }
          result = json;
        } else {
          // Build the error from the API error shape:
          // { error: { code, message, doc_url }, request_id }
          const errShape = (json && json.error) || {};
          const errorObj = new NixifyError(errShape.message || `HTTP ${res.status}`, {
            code: errShape.code || "http_error",
            status: res.status,
            requestId: requestId || (json && json.request_id) || null,
            docUrl: errShape.doc_url || null,
          });

          // Retry ONLY on 429 (and only if attempts remain). 5xx and non-429 4xx
          // are never retried — see file header. verify also fails closed here: on
          // any non-2xx it throws rather than returning a falsy result.
          const shouldRetry = res.status === 429 && attempt < this.maxRetries;
          this._log({
            method,
            path,
            status: res.status,
            durationMs,
            attempt,
            requestId,
            error: errorObj,
            willRetry: shouldRetry,
          });
          if (shouldRetry) {
            lastError = errorObj;
            // Honor Retry-After for 429s (seconds only — HTTP-date not supported).
            // STRICT-RECHECK ITEM 30 — a Retry-After of 60s or more means the
            // server is demanding a wait longer than any in-call retry should
            // block for. The old code IGNORED such values and fell through to the
            // aggressive 500ms fallback backoff — hammering a rate-limited server
            // that just said "wait a minute". Now: >= 60s → do NOT retry; surface
            // the demanded wait on the error so callers can schedule properly.
            const retryAfter = res.headers.get("Retry-After");
            if (retryAfter) {
              const retryMs = parseInt(retryAfter, 10) * 1000;
              if (!isNaN(retryMs) && retryMs >= 0) {
                if (retryMs >= 60_000) {
                  const waitSeconds = parseInt(retryAfter, 10);
                  const longWait = new NixifyError(
                    `Rate limited — server demands a ${waitSeconds}s wait; not retrying in-call`,
                    { code: "rate_limited", status: 429, requestId: requestId || null },
                  );
                  longWait.retryAfterSeconds = waitSeconds;
                  throw longWait;
                }
                retryDelayMs = retryMs;
              }
            }
            if (retryDelayMs === null) {
              retryDelayMs = BACKOFF_MS[attempt] ?? BACKOFF_MS[BACKOFF_MS.length - 1];
            }
          } else {
            throw errorObj;
          }
        }
      } finally {
        // deep-audit M-SC-3 — cleared only AFTER fetch + body parse complete.
        // The backoff sleep (if any) happens outside the armed-timer region.
        clearTimeout(timer);
      }

      if (result !== undefined) return result;
      if (retryDelayMs !== null) {
        await sleep(retryDelayMs);
        continue;
      }
    }

    // We only get here if all 429 retries were exhausted.
    throw lastError || new NixifyError("Request failed after retries", { code: "retries_exhausted", status: 0 });
  }

  /**
   * Log a request via the configured logger. Best-effort — never throws.
   * The log entry NEVER includes the API key.
   * @private
   */
  _log(entry) {
    try {
      this.logger(entry);
    } catch {
      /* swallow logger errors */
    }
  }

  /** OTP sub-resource: send / verify / resend. */
  get otp() {
    const self = this;
    return {
      /**
       * Send an OTP.
       * @param {object} params
       * @param {string} params.email     Recipient email.
       * @param {("signup"|"login"|"reset")} [params.purpose] Defaults to "signup".
       * @returns {Promise<object>} { otp_request_id, request_id, message, expires_at, code? }
       */
      send(params) {
        if (!params || typeof params !== "object") {
          throw new NixifyError("otp.send requires an object with at least `email`.", { code: "invalid_params", status: 0 });
        }
        // Re-audit B-1.2 — client-side FIELD validation: object-ness alone
        // let silent garbage-in reach the wire ({}, non-string email) and
        // turned typos into remote 400s. Synchronous invalid_params instead.
        assertNonEmptyString(params.email, "otp.send params.email");
        return self.request("POST", "/api/v1/otp/send", params);
      },

      /**
       * Verify an OTP code.
       *
       * FAILS CLOSED: on any ambiguous failure (5xx, network error, or
       * timeout) this throws a NixifyError. It never silently resolves to a
       * "not verified" outcome, because that could let a caller treat an
       * unknown server state as a legitimate verification failure.
       *
       * @param {object} params
       * @param {string} params.email
       * @param {string} params.code  6-digit code.
       * @param {("signup"|"login"|"reset")} [params.purpose] Defaults to "signup".
       * @returns {Promise<object>} { verified, request_id, otp_request_id }
       */
      verify(params) {
        if (!params || typeof params !== "object") {
          throw new NixifyError("otp.verify requires an object with `email` and `code`.", { code: "invalid_params", status: 0 });
        }
        assertNonEmptyString(params.email, "otp.verify params.email");
        assertNonEmptyString(params.code, "otp.verify params.code");
        return self.request("POST", "/api/v1/otp/verify", params);
      },

      /**
       * Resend an OTP.
       * @param {object} params
       * @param {string} params.email
       * @param {("signup"|"login"|"reset")} params.purpose  Required for resend.
       * @returns {Promise<object>} { otp_request_id, request_id, message, expires_at, code? }
       */
      resend(params) {
        if (!params || typeof params !== "object") {
          throw new NixifyError("otp.resend requires an object with `email` and `purpose`.", { code: "invalid_params", status: 0 });
        }
        assertNonEmptyString(params.email, "otp.resend params.email");
        if (!["signup", "login", "reset"].includes(params.purpose)) {
          throw new NixifyError("otp.resend params.purpose must be one of signup|login|reset.", { code: "invalid_params", status: 0 });
        }
        return self.request("POST", "/api/v1/otp/resend", params);
      },
    };
  }
}

// ---- Helpers ----------------------------------------------------------------

/**
 * Re-audit B-1.2 — synchronous client-side field validation for the OTP
 * convenience methods. Throws NixifyError{code:"invalid_params"} for
 * missing/non-string/empty values so typos fail at the call site, not as
 * remote 400s.
 */
function assertNonEmptyString(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new NixifyError(`${field} must be a non-empty string.`, {
      code: "invalid_params",
      status: 0,
    });
  }
}

/**
 * deep-audit M-SC-4 — validate the API base URL. The API key is sent as a
 * Bearer token on every request, so a plain-HTTP remote base URL would leak
 * it in cleartext. https:// is required; http:// is allowed ONLY for local
 * dev loops (localhost / 127.0.0.1 / [::1], any port).
 * @returns {{ ok: boolean, error?: string }}
 */
const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function validateBaseUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, error: "not a valid absolute URL (expected https://host[:port])" };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    return { ok: false, error: `unsupported protocol ${u.protocol} — use https://` };
  }
  if (u.protocol === "http:" && !LOCAL_HOSTNAMES.has(u.hostname)) {
    return {
      ok: false,
      error: "plain http:// would send your API key in cleartext — use https:// (http:// is allowed only for localhost, 127.0.0.1, or [::1])",
    };
  }
  return { ok: true };
}

/**
 * deep-audit M-SC-3 — a promise that rejects with an AbortError as soon as the
 * given AbortSignal fires. Body reads are raced against it so a server that
 * stalls the body cannot outlive the request timeout.
 */
function abortRejection(signal) {
  return new Promise((_, reject) => {
    const onAbort = () => {
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      reject(err);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * deep-audit M-SC-2 — collapse a response body into a short (<= ~120 chars)
 * single-line snippet for error messages. The full body is NEVER dumped.
 */
function truncateBodySnippet(body, max = 120) {
  const s = String(body == null ? "" : body).replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…`;
}

/** Coerce the user-provided logger option into a single function. */
function normalizeLogger(logger) {
  if (typeof logger === "function") return logger;
  if (logger && typeof logger === "object") {
    const fn = logger.info || logger.log || logger.debug;
    if (typeof fn === "function") return (entry) => fn.call(logger, entry);
  }
  return () => {}; // noop
}

/** Promise-based sleep. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---- Exports ----------------------------------------------------------------
//
// Single, truthful public contract: CommonJS named exports only.
//
//   const { Nixify, NixifyError } = require("./nixify-sdk");
//
// There is intentionally NO `module.exports.default`. A default export that
// differs between the CJS runtime and the TypeScript declarations (one being
// the class, the other being a wrapper object) is a known source of interop
// bugs, so we ship named exports only and keep index.d.ts in lock-step.

module.exports = { Nixify, NixifyError };
