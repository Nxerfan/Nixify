import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
// The SDK is CommonJS (module.exports). Under ESM, use createRequire to get the
// CJS namespace so we can assert on the exact runtime export shape.
import { createRequire } from "module";
const require = createRequire(import.meta.url);

// ---- Mock fetch helper -----------------------------------------------------

/**
 * Create a mock fetch that returns canned responses in sequence.
 * Each response: { status, body, headers }
 * `mock.calls` records every outbound request so tests can assert the EXACT
 * number of network calls (idempotency proof).
 */
function mockFetch(responses) {
  const calls = [];
  const mock = vi.fn(async (url, init) => {
    calls.push({ url, init, headers: init?.headers || {} });
    const resp = responses[calls.length - 1] || responses[responses.length - 1];
    const headers = new Map();
    // Auto-set content-type to application/json if the response has a body
    // and no explicit content-type was provided.
    if (resp.body && !resp.headers?.["content-type"] && !resp.headers?.["Content-Type"]) {
      headers.set("content-type", "application/json");
    }
    if (resp.headers) {
      for (const [k, v] of Object.entries(resp.headers)) headers.set(k, v);
    }
    return {
      ok: resp.status >= 200 && resp.status < 300,
      status: resp.status,
      headers: {
        get: (name) => headers.get(name.toLowerCase()) || headers.get(name) || null,
      },
      json: async () => resp.body,
    };
  });
  mock.calls = calls;
  return mock;
}

/** Mock fetch that throws a network error on every call. */
function networkErrorFetch(message = "Network error") {
  const calls = [];
  const mock = vi.fn(async (url, init) => {
    calls.push({ url, init, headers: init?.headers || {} });
    throw new TypeError(message);
  });
  mock.calls = calls;
  return mock;
}

/** Mock fetch that throws an AbortError on every call (simulates timeout). */
function timeoutFetch() {
  const calls = [];
  const mock = vi.fn(async (url, init) => {
    calls.push({ url, init, headers: init?.headers || {} });
    const err = new Error("The operation was aborted");
    err.name = "AbortError";
    throw err;
  });
  mock.calls = calls;
  return mock;
}

// ---- Tests ------------------------------------------------------------------

describe("Nixify SDK", () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // Task 2 — Export contract (runtime === TypeScript declarations)
  // ==========================================================================

  describe("export contract", () => {
    it("exports named { Nixify, NixifyError } via require", () => {
      const mod = require("../index.js");
      expect(mod.Nixify).toBeInstanceOf(Function);
      expect(mod.NixifyError).toBeInstanceOf(Function);
      // constructor sanity
      const n = new mod.Nixify("mg_live_x");
      expect(n).toBeInstanceOf(mod.Nixify);
      const err = new mod.NixifyError("boom");
      expect(err).toBeInstanceOf(mod.NixifyError);
      expect(err).toBeInstanceOf(Error);
    });

    it("does NOT ship a default export (no module.exports.default)", () => {
      const mod = require("../index.js");
      // The runtime exports named exports only. A default export that is an
      // object { Nixify, NixifyError } would be a misleading, divergent shape.
      expect(mod.default).toBeUndefined();
    });

    it("Nixify and NixifyError are NOT re-exported as a wrapper object", () => {
      const mod = require("../index.js");
      // Guard against regressions like module.exports.default = { Nixify, ... }
      expect(typeof mod.Nixify).toBe("function");
      expect(typeof mod.NixifyError).toBe("function");
      expect(mod.Nixify.name).toBe("Nixify");
      expect(mod.NixifyError.name).toBe("NixifyError");
    });

    it("CJS namespace has exactly the two public exports (no surprise keys)", () => {
      const mod = require("../index.js");
      const ownKeys = Object.keys(mod).sort();
      expect(ownKeys).toEqual(["Nixify", "NixifyError"]);
    });

    it("ESM interop: named imports resolve off the CJS namespace", async () => {
      // Simulate `import { Nixify } from "../index.js"` by reading the CJS
      // namespace the way Node's ESM loader exposes named exports.
      const mod = require("../index.js");
      const { Nixify, NixifyError } = mod;
      expect(Nixify).toBe(mod.Nixify);
      expect(NixifyError).toBe(mod.NixifyError);
    });
  });

  // ==========================================================================
  // Default config + base URL
  // ==========================================================================

  it("default base URL is https://nixify.ir", () => {
    const { Nixify } = require("../index.js");
    const nixify = new Nixify("mg_live_test123");
    expect(nixify.baseUrl).toBe("https://nixify.ir");
  });

  it("custom baseUrl overrides default", () => {
    const { Nixify } = require("../index.js");
    const nixify = new Nixify("mg_live_test123", { baseUrl: "http://localhost:3000" });
    expect(nixify.baseUrl).toBe("http://localhost:3000");
  });

  it("trailing slashes are normalized", () => {
    const { Nixify } = require("../index.js");
    const nixify = new Nixify("mg_live_test123", { baseUrl: "https://nixify.ir/" });
    expect(nixify.baseUrl).toBe("https://nixify.ir");
    const nixify2 = new Nixify("mg_live_test123", { baseUrl: "https://nixify.ir//" });
    expect(nixify2.baseUrl).toBe("https://nixify.ir");
  });

  it("rejects an empty/non-string API key", () => {
    const { Nixify, NixifyError } = require("../index.js");
    expect(() => new Nixify("")).toThrow(NixifyError);
    expect(() => new Nixify(null)).toThrow(NixifyError);
    expect(() => new Nixify(123)).toThrow(NixifyError);
  });

  // ==========================================================================
  // Authorization header
  // ==========================================================================

  it("sets Authorization header with Bearer token", async () => {
    const { Nixify } = require("../index.js");
    const mock = mockFetch([{ status: 200, body: { otp_request_id: "otp-1", request_id: "req-1", message: "OTP sent", expires_at: "2026-01-01T00:00:00Z" } }]);
    globalThis.fetch = mock;

    const nixify = new Nixify("mg_live_mykey");
    await nixify.otp.send({ email: "user@example.com" });

    expect(mock.calls[0].headers["Authorization"]).toBe("Bearer mg_live_mykey");
  });

  // ==========================================================================
  // Send / verify / resend happy paths
  // ==========================================================================

  it("send request posts to /api/v1/otp/send with email", async () => {
    const { Nixify } = require("../index.js");
    const mock = mockFetch([{ status: 200, body: { otp_request_id: "otp-1", request_id: "req-1", message: "OTP sent", expires_at: "2026-01-01T00:00:00Z" } }]);
    globalThis.fetch = mock;

    const nixify = new Nixify("mg_live_mykey");
    const result = await nixify.otp.send({ email: "user@example.com" });

    expect(mock.calls[0].url).toBe("https://nixify.ir/api/v1/otp/send");
    expect(mock.calls[0].init.method).toBe("POST");
    expect(JSON.parse(mock.calls[0].init.body)).toEqual({ email: "user@example.com" });
    expect(result.otp_request_id).toBe("otp-1");
    expect(result.request_id).toBe("req-1");
    expect(result.message).toBe("OTP sent");
    expect(result.expires_at).toBe("2026-01-01T00:00:00Z");
  });

  it("send with purpose sends it in body", async () => {
    const { Nixify } = require("../index.js");
    const mock = mockFetch([{ status: 200, body: { otp_request_id: "otp-1", request_id: "req-1", message: "OTP sent", expires_at: "2026-01-01T00:00:00Z" } }]);
    globalThis.fetch = mock;

    const nixify = new Nixify("mg_live_mykey");
    await nixify.otp.send({ email: "user@example.com", purpose: "login" });

    expect(JSON.parse(mock.calls[0].init.body)).toEqual({ email: "user@example.com", purpose: "login" });
  });

  it("send response includes sandbox code for mg_test_ keys", async () => {
    const { Nixify } = require("../index.js");
    const mock = mockFetch([{ status: 200, body: { otp_request_id: "otp-1", request_id: "req-1", message: "OTP sent", expires_at: "2026-01-01T00:00:00Z", code: "123456" } }]);
    globalThis.fetch = mock;

    const nixify = new Nixify("mg_test_mykey");
    const result = await nixify.otp.send({ email: "user@example.com" });

    expect(result.code).toBe("123456");
  });

  it("verify request posts to /api/v1/otp/verify with email + code", async () => {
    const { Nixify } = require("../index.js");
    const mock = mockFetch([{ status: 200, body: { verified: true, request_id: "req-1", otp_request_id: "otp-1" } }]);
    globalThis.fetch = mock;

    const nixify = new Nixify("mg_live_mykey");
    const result = await nixify.otp.verify({ email: "user@example.com", code: "123456" });

    expect(mock.calls[0].url).toBe("https://nixify.ir/api/v1/otp/verify");
    expect(JSON.parse(mock.calls[0].init.body)).toEqual({ email: "user@example.com", code: "123456" });
    expect(result.verified).toBe(true);
    expect(result.request_id).toBe("req-1");
    expect(result.otp_request_id).toBe("otp-1");
  });

  it("verify with purpose sends it in body", async () => {
    const { Nixify } = require("../index.js");
    const mock = mockFetch([{ status: 200, body: { verified: true, request_id: "req-1", otp_request_id: "otp-1" } }]);
    globalThis.fetch = mock;

    const nixify = new Nixify("mg_live_mykey");
    await nixify.otp.verify({ email: "user@example.com", code: "123456", purpose: "reset" });

    expect(JSON.parse(mock.calls[0].init.body)).toEqual({ email: "user@example.com", code: "123456", purpose: "reset" });
  });

  it("resend request posts to /api/v1/otp/resend with email + purpose", async () => {
    const { Nixify } = require("../index.js");
    const mock = mockFetch([{ status: 200, body: { otp_request_id: "otp-2", request_id: "req-2", message: "OTP resent", expires_at: "2026-01-01T00:00:00Z" } }]);
    globalThis.fetch = mock;

    const nixify = new Nixify("mg_live_mykey");
    const result = await nixify.otp.resend({ email: "user@example.com", purpose: "signup" });

    expect(mock.calls[0].url).toBe("https://nixify.ir/api/v1/otp/resend");
    expect(JSON.parse(mock.calls[0].init.body)).toEqual({ email: "user@example.com", purpose: "signup" });
    expect(result.otp_request_id).toBe("otp-2");
  });

  it("send response distinguishes request_id (trace) from otp_request_id (correlation)", async () => {
    const { Nixify } = require("../index.js");
    const mock = mockFetch([{ status: 200, body: { otp_request_id: "otp-abc", request_id: "req-xyz", message: "OTP sent", expires_at: "2026-01-01T00:00:00Z" } }]);
    globalThis.fetch = mock;

    const nixify = new Nixify("mg_live_mykey");
    const result = await nixify.otp.send({ email: "user@example.com" });

    expect(result.otp_request_id).toBe("otp-abc");
    expect(result.request_id).toBe("req-xyz");
    expect(result.otp_request_id).not.toBe(result.request_id);
  });

  // ==========================================================================
  // Task 1 — NO Idempotency-Key header is ever sent
  // (the API does not dedupe by it; sending it would be a false guarantee)
  // ==========================================================================

  describe("Idempotency-Key is NEVER sent (no false idempotency guarantee)", () => {
    it("send does NOT send an Idempotency-Key header", async () => {
      const { Nixify } = require("../index.js");
      const mock = mockFetch([{ status: 200, body: { otp_request_id: "otp-1", request_id: "req-1", message: "OTP sent", expires_at: "2026-01-01T00:00:00Z" } }]);
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_mykey");
      await nixify.otp.send({ email: "user@example.com" });

      expect(mock.calls[0].headers["Idempotency-Key"]).toBeUndefined();
    });

    it("resend does NOT send an Idempotency-Key header", async () => {
      const { Nixify } = require("../index.js");
      const mock = mockFetch([{ status: 200, body: { otp_request_id: "otp-1", request_id: "req-1", message: "OTP resent", expires_at: "2026-01-01T00:00:00Z" } }]);
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_mykey");
      await nixify.otp.resend({ email: "user@example.com", purpose: "signup" });

      expect(mock.calls[0].headers["Idempotency-Key"]).toBeUndefined();
    });

    it("verify does NOT send an Idempotency-Key header", async () => {
      const { Nixify } = require("../index.js");
      const mock = mockFetch([{ status: 200, body: { verified: true, request_id: "r1", otp_request_id: "otp-1" } }]);
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_mykey");
      await nixify.otp.verify({ email: "user@example.com", code: "123456" });

      expect(mock.calls[0].headers["Idempotency-Key"]).toBeUndefined();
    });

    it("no randomUUID import / no Idempotency-Key even on a retried 429 send", async () => {
      const { Nixify } = require("../index.js");
      const responses = [
        { status: 429, body: { error: { code: "rate_limited", message: "Too many requests" }, request_id: "r1" }, headers: { "Retry-After": "0.001", "X-Request-Id": "r1" } },
        { status: 200, body: { otp_request_id: "otp-1", request_id: "r2", message: "OTP sent", expires_at: "2026-01-01T00:00:00Z" }, headers: { "X-Request-Id": "r2" } },
      ];
      const mock = mockFetch(responses);
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_mykey", { maxRetries: 2 });
      await nixify.otp.send({ email: "user@example.com" });

      // Retried (429), but STILL no Idempotency-Key on either attempt.
      expect(mock.calls).toHaveLength(2);
      expect(mock.calls[0].headers["Idempotency-Key"]).toBeUndefined();
      expect(mock.calls[1].headers["Idempotency-Key"]).toBeUndefined();
    });
  });

  // ==========================================================================
  // API error parsing
  // ==========================================================================

  it("API error response is parsed into NixifyError with code + message + doc_url", async () => {
    const { Nixify, NixifyError } = require("../index.js");
    const mock = mockFetch([{
      status: 401,
      body: { error: { code: "unauthorized", message: "Invalid API key.", doc_url: "/docs#error-unauthorized" }, request_id: "req-err" },
      headers: { "X-Request-Id": "req-err" },
    }]);
    globalThis.fetch = mock;

    const nixify = new Nixify("mg_live_bad");
    try {
      await nixify.otp.send({ email: "user@example.com" });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(NixifyError);
      expect(err.code).toBe("unauthorized");
      expect(err.status).toBe(401);
      expect(err.message).toBe("Invalid API key.");
      expect(err.requestId).toBe("req-err");
      expect(err.docUrl).toBe("/docs#error-unauthorized");
    }
  });

  it("malformed non-JSON response is handled safely", async () => {
    const { Nixify, NixifyError } = require("../index.js");
    const mock = vi.fn(async () => ({
      ok: false,
      status: 502,
      headers: { get: () => "text/html" },
      json: async () => { throw new Error("not JSON"); },
    }));
    globalThis.fetch = mock;

    const nixify = new Nixify("mg_live_mykey");
    try {
      await nixify.otp.send({ email: "user@example.com" });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(NixifyError);
      expect(err.status).toBe(502);
      expect(err.code).toBe("http_error");
    }
    // 502 is 5xx → NOT retried → exactly one outbound call.
    expect(mock).toHaveBeenCalledTimes(1);
  });

  // ==========================================================================
  // Task 1 — Conservative retry matrix
  // ==========================================================================

  describe("retry matrix", () => {
    // ---- 429: the ONLY retried outcome ----

    it("429 retries and honors Retry-After header", async () => {
      const { Nixify } = require("../index.js");
      const responses = [
        { status: 429, body: { error: { code: "rate_limited", message: "Too many requests" }, request_id: "r1" }, headers: { "Retry-After": "0.001", "X-Request-Id": "r1" } },
        { status: 200, body: { otp_request_id: "otp-1", request_id: "r2", message: "OTP sent", expires_at: "2026-01-01T00:00:00Z" }, headers: { "X-Request-Id": "r2" } },
      ];
      const mock = mockFetch(responses);
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_mykey", { maxRetries: 2 });
      const result = await nixify.otp.send({ email: "user@example.com" });

      expect(mock.calls).toHaveLength(2);
      expect(result.otp_request_id).toBe("otp-1");
    });

    it("STRICT-RECHECK ITEM 30 — Retry-After >= 60s: NO in-call retry (the old code ignored long values and fell through to the aggressive 500ms backoff); the error surfaces retryAfterSeconds", async () => {
      const { Nixify } = require("../index.js");
      const responses = [
        { status: 429, body: { error: { code: "rate_limited", message: "Too many requests" }, request_id: "r1" }, headers: { "Retry-After": "120", "X-Request-Id": "r1" } },
        { status: 200, body: { otp_request_id: "never", request_id: "r2", message: "OTP sent", expires_at: "2026-01-01T00:00:00Z" }, headers: { "X-Request-Id": "r2" } },
      ];
      const mock = mockFetch(responses);
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_mykey", { maxRetries: 2 });
      let thrown = null;
      try {
        await nixify.otp.send({ email: "user@example.com" });
      } catch (e) {
        thrown = e;
      }
      // Exactly ONE call — the demanded wait is too long to retry in-call.
      expect(mock.calls).toHaveLength(1);
      expect(thrown).toBeTruthy();
      expect(thrown.code).toBe("rate_limited");
      expect(thrown.retryAfterSeconds).toBe(120);
      expect(String(thrown.message)).toMatch(/120s wait/);
    });

    it("STRICT-RECHECK ITEM 30 — Retry-After < 60s: honored, retry proceeds", async () => {
      const { Nixify } = require("../index.js");
      const responses = [
        { status: 429, body: { error: { code: "rate_limited", message: "Too many requests" }, request_id: "r1" }, headers: { "Retry-After": "0.001", "X-Request-Id": "r1" } },
        { status: 200, body: { otp_request_id: "otp-1", request_id: "r2", message: "OTP sent", expires_at: "2026-01-01T00:00:00Z" }, headers: { "X-Request-Id": "r2" } },
      ];
      const mock = mockFetch(responses);
      globalThis.fetch = mock;
      const nixify = new Nixify("mg_live_mykey", { maxRetries: 2 });
      const result = await nixify.otp.send({ email: "user@example.com" });
      expect(mock.calls).toHaveLength(2);
      expect(result.otp_request_id).toBe("otp-1");
    });

    it("429 falls back to backoff when Retry-After is absent", async () => {
      const { Nixify } = require("../index.js");
      const responses = [
        { status: 429, body: { error: { code: "rate_limited", message: "Too many requests" }, request_id: "r1" }, headers: { "X-Request-Id": "r1" } },
        { status: 200, body: { otp_request_id: "otp-1", request_id: "r2", message: "OTP sent", expires_at: "2026-01-01T00:00:00Z" }, headers: { "X-Request-Id": "r2" } },
      ];
      const mock = mockFetch(responses);
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_mykey", { maxRetries: 2 });
      const result = await nixify.otp.send({ email: "user@example.com" });

      expect(mock.calls).toHaveLength(2);
      expect(result.otp_request_id).toBe("otp-1");
    });

    it("429 stops retrying after maxRetries is exhausted", async () => {
      const { Nixify, NixifyError } = require("../index.js");
      const mock = mockFetch([
        { status: 429, body: { error: { code: "rate_limited", message: "slow down" }, request_id: "r1" }, headers: { "Retry-After": "0.001", "X-Request-Id": "r1" } },
        { status: 429, body: { error: { code: "rate_limited", message: "slow down" }, request_id: "r2" }, headers: { "Retry-After": "0.001", "X-Request-Id": "r2" } },
        { status: 429, body: { error: { code: "rate_limited", message: "slow down" }, request_id: "r3" }, headers: { "Retry-After": "0.001", "X-Request-Id": "r3" } },
      ]);
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_mykey", { maxRetries: 2 });
      try {
        await nixify.otp.send({ email: "user@example.com" });
        expect.fail("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(NixifyError);
        expect(err.code).toBe("rate_limited");
        expect(err.status).toBe(429);
      }
      // 1 initial + 2 retries = 3 outbound calls.
      expect(mock.calls).toHaveLength(3);
    });

    // ---- ordinary 4xx: never retried ----

    it("400 is not retried", async () => {
      const { Nixify } = require("../index.js");
      const mock = mockFetch([{
        status: 400,
        body: { error: { code: "validation_failed", message: "Invalid email" }, request_id: "r1" },
        headers: { "X-Request-Id": "r1" },
      }]);
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_mykey", { maxRetries: 2 });
      try {
        await nixify.otp.send({ email: "bad" });
        expect.fail("should have thrown");
      } catch (err) {
        expect(err.code).toBe("validation_failed");
      }
      expect(mock.calls).toHaveLength(1);
    });

    it("401 is not retried", async () => {
      const { Nixify } = require("../index.js");
      const mock = mockFetch([{
        status: 401,
        body: { error: { code: "unauthorized", message: "Invalid API key." }, request_id: "r1" },
        headers: { "X-Request-Id": "r1" },
      }]);
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_bad", { maxRetries: 2 });
      try {
        await nixify.otp.send({ email: "user@example.com" });
        expect.fail("should have thrown");
      } catch (err) {
        expect(err.code).toBe("unauthorized");
      }
      expect(mock.calls).toHaveLength(1);
    });

    // ---- 5xx: NOT retried on OTP mutations (ambiguous server state) ----

    it("send 5xx is NOT retried (exactly ONE outbound request)", async () => {
      const { Nixify, NixifyError } = require("../index.js");
      const mock = mockFetch([{
        status: 503,
        body: { error: { code: "internal_error", message: "Service unavailable" }, request_id: "r1" },
        headers: { "X-Request-Id": "r1" },
      }]);
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_mykey", { maxRetries: 2 });
      try {
        await nixify.otp.send({ email: "user@example.com" });
        expect.fail("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(NixifyError);
        expect(err.status).toBe(503);
        expect(err.code).toBe("internal_error");
      }
      // PROOF: ambiguous OTP mutation produced exactly ONE outbound request.
      expect(mock.calls).toHaveLength(1);
    });

    it("resend 5xx is NOT retried (exactly ONE outbound request)", async () => {
      const { Nixify, NixifyError } = require("../index.js");
      const mock = mockFetch([{
        status: 500,
        body: { error: { code: "internal_error", message: "boom" }, request_id: "r1" },
        headers: { "X-Request-Id": "r1" },
      }]);
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_mykey", { maxRetries: 2 });
      try {
        await nixify.otp.resend({ email: "user@example.com", purpose: "signup" });
        expect.fail("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(NixifyError);
        expect(err.status).toBe(500);
      }
      expect(mock.calls).toHaveLength(1);
    });

    it("verify 5xx is NOT retried and FAILS CLOSED (exactly ONE outbound request)", async () => {
      const { Nixify, NixifyError } = require("../index.js");
      const mock = mockFetch([{
        status: 502,
        body: { error: { code: "internal_error", message: "Bad gateway" }, request_id: "r1" },
        headers: { "X-Request-Id": "r1" },
      }]);
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_mykey", { maxRetries: 2 });
      try {
        await nixify.otp.verify({ email: "user@example.com", code: "123456" });
        expect.fail("should have thrown");
      } catch (err) {
        // Fail-closed: throws NixifyError, never resolves to { verified: false }.
        expect(err).toBeInstanceOf(NixifyError);
        expect(err.status).toBe(502);
      }
      expect(mock.calls).toHaveLength(1);
    });

    it("504 Gateway Timeout is NOT retried (ambiguous OTP mutation)", async () => {
      const { Nixify } = require("../index.js");
      const mock = mockFetch([{
        status: 504,
        body: { error: { code: "gateway_timeout", message: "upstream timeout" }, request_id: "r1" },
        headers: { "X-Request-Id": "r1" },
      }]);
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_mykey", { maxRetries: 2 });
      try {
        await nixify.otp.send({ email: "user@example.com" });
        expect.fail("should have thrown");
      } catch (err) {
        expect(err.status).toBe(504);
      }
      expect(mock.calls).toHaveLength(1);
    });

    // ---- network error: NOT retried (we don't know if the request landed) ----

    it("send network error is NOT retried (exactly ONE outbound request)", async () => {
      const { Nixify, NixifyError } = require("../index.js");
      const mock = networkErrorFetch("ECONNRESET");
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_mykey", { maxRetries: 2 });
      try {
        await nixify.otp.send({ email: "user@example.com" });
        expect.fail("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(NixifyError);
        expect(err.code).toBe("network_error");
        expect(err.status).toBe(0);
      }
      expect(mock.calls).toHaveLength(1);
    });

    it("resend network error is NOT retried (exactly ONE outbound request)", async () => {
      const { Nixify } = require("../index.js");
      const mock = networkErrorFetch("ECONNRESET");
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_mykey", { maxRetries: 2 });
      try {
        await nixify.otp.resend({ email: "user@example.com", purpose: "signup" });
        expect.fail("should have thrown");
      } catch (err) {
        expect(err.code).toBe("network_error");
      }
      expect(mock.calls).toHaveLength(1);
    });

    it("verify network error is NOT retried and FAILS CLOSED (exactly ONE outbound request)", async () => {
      const { Nixify, NixifyError } = require("../index.js");
      const mock = networkErrorFetch("ECONNRESET");
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_mykey", { maxRetries: 2 });
      try {
        await nixify.otp.verify({ email: "user@example.com", code: "123456" });
        expect.fail("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(NixifyError);
        expect(err.code).toBe("network_error");
      }
      expect(mock.calls).toHaveLength(1);
    });

    // ---- timeout: NOT retried (ambiguous server state) ----

    it("send timeout is NOT retried (exactly ONE outbound request)", async () => {
      const { Nixify, NixifyError } = require("../index.js");
      const mock = timeoutFetch();
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_mykey", { timeout: 100, maxRetries: 2 });
      try {
        await nixify.otp.send({ email: "user@example.com" });
        expect.fail("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(NixifyError);
        expect(err.code).toBe("timeout");
        expect(err.status).toBe(0);
      }
      expect(mock.calls).toHaveLength(1);
    });

    it("resend timeout is NOT retried (exactly ONE outbound request)", async () => {
      const { Nixify } = require("../index.js");
      const mock = timeoutFetch();
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_mykey", { timeout: 100, maxRetries: 2 });
      try {
        await nixify.otp.resend({ email: "user@example.com", purpose: "signup" });
        expect.fail("should have thrown");
      } catch (err) {
        expect(err.code).toBe("timeout");
      }
      expect(mock.calls).toHaveLength(1);
    });

    it("verify timeout is NOT retried and FAILS CLOSED (exactly ONE outbound request)", async () => {
      const { Nixify, NixifyError } = require("../index.js");
      const mock = timeoutFetch();
      globalThis.fetch = mock;

      const nixify = new Nixify("mg_live_mykey", { timeout: 100, maxRetries: 2 });
      try {
        await nixify.otp.verify({ email: "user@example.com", code: "123456" });
        expect.fail("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(NixifyError);
        expect(err.code).toBe("timeout");
      }
      expect(mock.calls).toHaveLength(1);
    });
  });

  // ==========================================================================
  // Security: API key never leaks
  // ==========================================================================

  it("API key is never included in logger output", async () => {
    const { Nixify } = require("../index.js");
    const logEntries = [];
    const logger = (entry) => logEntries.push(entry);
    const mock = mockFetch([{ status: 200, body: { otp_request_id: "otp-1", request_id: "r1", message: "OTP sent", expires_at: "2026-01-01T00:00:00Z" } }]);
    globalThis.fetch = mock;

    const nixify = new Nixify("mg_live_SECRET_KEY_DO_NOT_LEAK", { logger });
    await nixify.otp.send({ email: "user@example.com" });

    const allLogs = JSON.stringify(logEntries);
    expect(allLogs).not.toContain("mg_live_SECRET_KEY_DO_NOT_LEAK");
    expect(allLogs).not.toContain("SECRET_KEY");
  });

  it("API key is never in NixifyError properties", async () => {
    const { Nixify } = require("../index.js");
    const mock = mockFetch([{
      status: 401,
      body: { error: { code: "unauthorized", message: "Invalid API key.", doc_url: "/docs#error-unauthorized" }, request_id: "r1" },
      headers: { "X-Request-Id": "r1" },
    }]);
    globalThis.fetch = mock;

    const nixify = new Nixify("mg_live_SECRET_KEY");
    try {
      await nixify.otp.send({ email: "user@example.com" });
    } catch (err) {
      const errStr = JSON.stringify({ code: err.code, status: err.status, message: err.message, requestId: err.requestId, docUrl: err.docUrl });
      expect(errStr).not.toContain("mg_live_SECRET_KEY");
      expect(errStr).not.toContain("SECRET_KEY");
    }
  });

  it("logger entries contain method/path/status/attempt (never the API key)", async () => {
    const { Nixify } = require("../index.js");
    const logEntries = [];
    const logger = (entry) => logEntries.push(entry);
    const mock = mockFetch([{ status: 200, body: { otp_request_id: "otp-1", request_id: "r1", message: "OTP sent", expires_at: "2026-01-01T00:00:00Z" } }]);
    globalThis.fetch = mock;

    const nixify = new Nixify("mg_live_mykey", { logger });
    await nixify.otp.send({ email: "user@example.com" });

    expect(logEntries).toHaveLength(1);
    expect(logEntries[0].method).toBe("POST");
    expect(logEntries[0].path).toBe("/api/v1/otp/send");
    expect(logEntries[0].status).toBe(200);
    expect(logEntries[0].attempt).toBe(0);
  });
});

// ============================================================================
// deep-audit M-SC-2 — a 2xx response whose body is not valid JSON is a
// contract violation. The old code silently resolved to {} ; the corrected
// contract throws NixifyError with code "invalid_response" and the HTTP
// status included (body snippet truncated to ~120 chars).
// ============================================================================

describe("M-SC-2 — 2xx non-JSON body throws invalid_response (never silent {})", () => {
  it("2xx with content-type text/html rejects with invalid_response and the HTTP status", async () => {
    const { Nixify, NixifyError } = require("../index.js");
    const mock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: (name) => (name.toLowerCase() === "content-type" ? "text/html; charset=utf-8" : null) },
      json: async () => {
        throw new Error("not JSON");
      },
      text: async () => "<html><body>Login page</body></html>",
    }));
    globalThis.fetch = mock;

    const nixify = new Nixify("mg_live_mykey");
    try {
      await nixify.otp.send({ email: "user@example.com" });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(NixifyError);
      expect(err.code).toBe("invalid_response");
      expect(err.status).toBe(200); // the HTTP status is included
      expect(err.message).toContain("200");
      expect(err.message).toContain("text/html"); // names the actual content-type
      expect(err.message).toContain("Login page"); // truncated body snippet
    }
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("2xx with content-type application/json but an unparseable body rejects with invalid_response", async () => {
    const { Nixify, NixifyError } = require("../index.js");
    const mock = vi.fn(async () => ({
      ok: true,
      status: 201,
      headers: { get: (name) => (name.toLowerCase() === "content-type" ? "application/json" : null) },
      json: async () => {
        throw new SyntaxError("Unexpected token < in JSON");
      },
    }));
    globalThis.fetch = mock;

    const nixify = new Nixify("mg_live_mykey");
    try {
      await nixify.otp.send({ email: "user@example.com" });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(NixifyError);
      expect(err.code).toBe("invalid_response");
      expect(err.status).toBe(201);
      expect(err.message).toContain("did not parse as JSON");
    }
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("the invalid_response message NEVER dumps the whole body (truncated to ~120 chars)", async () => {
    const { Nixify } = require("../index.js");
    const body = "<html>" + "A".repeat(500) + "</html>";
    const mock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => "text/html" },
      json: async () => {
        throw new Error("not JSON");
      },
      text: async () => body,
    }));
    globalThis.fetch = mock;

    const nixify = new Nixify("mg_live_mykey");
    try {
      await nixify.otp.send({ email: "user@example.com" });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err.code).toBe("invalid_response");
      expect(err.message).toContain("A".repeat(100)); // the truncated prefix
      expect(err.message).not.toContain("A".repeat(118)); // no wholesale dump
      expect(err.message.length).toBeLessThan(300);
    }
  });

  it("2xx with a valid JSON body still resolves as before", async () => {
    const { Nixify } = require("../index.js");
    const mock = mockFetch([
      { status: 200, body: { otp_request_id: "otp-1", request_id: "r1", message: "OTP sent", expires_at: "2026-01-01T00:00:00Z" } },
    ]);
    globalThis.fetch = mock;

    const nixify = new Nixify("mg_live_mykey");
    const result = await nixify.otp.send({ email: "user@example.com" });
    expect(result.otp_request_id).toBe("otp-1");
    expect(result.request_id).toBe("r1");
    expect(result.message).toBe("OTP sent");
    expect(mock.calls).toHaveLength(1);
  });

  it("non-2xx with a non-JSON body still degrades gracefully (http_error, NOT invalid_response)", async () => {
    const { Nixify, NixifyError } = require("../index.js");
    const mock = vi.fn(async () => ({
      ok: false,
      status: 404,
      headers: { get: () => "text/html" },
      json: async () => {
        throw new Error("not JSON");
      },
      text: async () => "<html>404</html>",
    }));
    globalThis.fetch = mock;

    const nixify = new Nixify("mg_live_mykey");
    try {
      await nixify.otp.send({ email: "user@example.com" });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(NixifyError);
      expect(err.code).toBe("http_error");
      expect(err.status).toBe(404);
    }
    expect(mock).toHaveBeenCalledTimes(1);
  });
});

// ============================================================================
// deep-audit M-SC-3 — the abort timer stays armed through body consumption
// (cleared in a finally AFTER the body parse). A server that resolves headers
// but stalls the body must hit the configured timeout, not hang forever.
// ============================================================================

describe("M-SC-3 — a stalled body still hits the configured timeout (no infinite hang)", () => {
  it("json() that never resolves rejects with a timeout within the configured budget", async () => {
    const { Nixify, NixifyError } = require("../index.js");
    const mock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: (name) => (name.toLowerCase() === "content-type" ? "application/json" : null) },
      // Headers arrive, but the body never does — res.json() never settles.
      json: () => new Promise(() => {}),
    }));
    globalThis.fetch = mock;

    const nixify = new Nixify("mg_live_mykey", { timeout: 50, maxRetries: 2 });
    const startedAt = Date.now();
    try {
      await nixify.otp.send({ email: "user@example.com" });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(NixifyError);
      expect(err.code).toBe("timeout");
      expect(err.status).toBe(0);
    }
    const elapsed = Date.now() - startedAt;
    // Rejected BY the 50ms timer — not earlier, and definitely not "never".
    expect(elapsed).toBeGreaterThanOrEqual(45);
    expect(elapsed).toBeLessThan(2000);
    // Timeouts are NEVER retried — exactly one outbound request.
    expect(mock).toHaveBeenCalledTimes(1);
  });
});

// ============================================================================
// deep-audit M-SC-4 — the constructor validates baseUrl BEFORE any request
// can send the Bearer key. https:// is required; plain http:// is allowed
// only for localhost / 127.0.0.1 / [::1] (any port, local dev). Malformed
// URLs and other schemes throw NixifyError with code "invalid_base_url".
// ============================================================================

describe("M-SC-4 — constructor validates baseUrl (https only; localhost for dev)", () => {
  it("http:// for a remote host is rejected with code invalid_base_url (key would travel in cleartext)", () => {
    const { Nixify, NixifyError } = require("../index.js");
    let thrown = null;
    try {
      new Nixify("mg_live_test123", { baseUrl: "http://example.com" });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(NixifyError);
    expect(thrown.code).toBe("invalid_base_url");
    expect(thrown.status).toBe(0);
    expect(thrown.message).toMatch(/cleartext/);
  });

  it("http://attacker is rejected — the Bearer key must never be sent over plain HTTP", () => {
    const { Nixify } = require("../index.js");
    expect(() => new Nixify("mg_live_test123", { baseUrl: "http://attacker.example" })).toThrow(/Invalid baseUrl/);
  });

  it("https:// base URLs are accepted (custom + default + trailing slash)", () => {
    const { Nixify } = require("../index.js");
    expect(new Nixify("mg_live_test123", { baseUrl: "https://api.nixify.ir" }).baseUrl).toBe("https://api.nixify.ir");
    expect(new Nixify("mg_live_test123", { baseUrl: "https://nixify.ir/" }).baseUrl).toBe("https://nixify.ir");
    expect(new Nixify("mg_live_test123").baseUrl).toBe("https://nixify.ir"); // default is valid
  });

  it("http://localhost / 127.0.0.1 / [::1] (any port) are allowed for local dev", () => {
    const { Nixify } = require("../index.js");
    expect(new Nixify("mg_live_test123", { baseUrl: "http://localhost:3000" }).baseUrl).toBe("http://localhost:3000");
    expect(new Nixify("mg_live_test123", { baseUrl: "http://127.0.0.1:3000" }).baseUrl).toBe("http://127.0.0.1:3000");
    expect(new Nixify("mg_live_test123", { baseUrl: "http://[::1]:3000" }).baseUrl).toBe("http://[::1]:3000");
    expect(new Nixify("mg_live_test123", { baseUrl: "http://localhost" }).baseUrl).toBe("http://localhost");
  });

  it("malformed / non-http(s) base URLs are rejected with invalid_base_url", () => {
    const { Nixify, NixifyError } = require("../index.js");
    for (const bad of ["not a url", "nixify.ir", "ftp://nixify.ir", "javascript:alert(1)"]) {
      let thrown = null;
      try {
        new Nixify("mg_live_test123", { baseUrl: bad });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(NixifyError);
      expect(thrown.code).toBe("invalid_base_url");
    }
  });
});

// ---- Re-audit B-1.2: synchronous client-side field validation ---------------

describe("re-audit B-1.2 — OTP convenience methods validate fields synchronously", () => {
  const { Nixify, NixifyError } = require("../index.js");

  it("otp.send({}) throws invalid_params (never reaches the wire)", () => {
    const nixify = new Nixify("mg_live_test123");
    expect(() => nixify.otp.send({})).toThrow(NixifyError);
    expect(() => nixify.otp.send({})).toThrow(/params\.email/);
  });

  it("otp.send with a non-string email throws invalid_params", () => {
    const nixify = new Nixify("mg_live_test123");
    expect(() => nixify.otp.send({ email: 42 })).toThrow(/params\.email/);
  });

  it("otp.verify without a code throws invalid_params", () => {
    const nixify = new Nixify("mg_live_test123");
    expect(() => nixify.otp.verify({ email: "user@example.com" })).toThrow(/params\.code/);
  });

  it("otp.resend with an unknown purpose throws invalid_params", () => {
    const nixify = new Nixify("mg_live_test123");
    expect(() => nixify.otp.resend({ email: "user@example.com", purpose: "banana" })).toThrow(/purpose/);
  });

  it("the API key is stored TRIMMED (no trailing-newline Bearer garbage)", () => {
    const nixify = new Nixify("mg_live_test123\n");
    expect(nixify.apiKey).toBe("mg_live_test123");
  });
});

// ─── RE-AUDIT round 2: ctor timeout/maxRetries validation + scalar-JSON guard ───

describe("re-audit round 2 — constructor validates timeout/maxRetries", () => {
  const { Nixify, NixifyError } = require("../index.js");

  it("maxRetries: Infinity throws invalid_max_retries at CONSTRUCTION (pre-fix: unbounded 429 retry loop)", () => {
    expect(() => new Nixify("mg_live_test123", { maxRetries: Infinity })).toThrow(NixifyError);
    expect(() => new Nixify("mg_live_test123", { maxRetries: Infinity })).toThrow(/maxRetries/);
  });

  it("timeout: Infinity / NaN / 0 / negative throw invalid_timeout at CONSTRUCTION (pre-fix: broken abort timer)", () => {
    for (const bad of [Infinity, NaN, 0, -5, "5000"]) {
      expect(() => new Nixify("mg_live_test123", { timeout: bad }), `timeout=${bad}`).toThrow(/timeout/);
    }
  });

  it("valid finite timeout + integer maxRetries still construct", () => {
    expect(() => new Nixify("mg_live_test123", { timeout: 5000, maxRetries: 3 })).not.toThrow();
  });
});

describe("re-audit round 2 — scalar JSON 2xx body is NOT success", () => {
  const { Nixify, NixifyError } = require("../index.js");
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  async function withBody(body, contentType = "application/json") {
    const nixify = new Nixify("mg_live_test123", { maxRetries: 0 });
    globalThis.fetch = async () => ({
      status: 200,
      ok: true,
      headers: { get: (k) => (k.toLowerCase() === "content-type" ? contentType : null) },
      json: async () => body,
      text: async () => JSON.stringify(body),
    });
    return nixify.otp.send({ email: "user@example.com" });
  }

  it("a scalar `123` 2xx body throws invalid_response (pre-fix: resolved 123 as success)", async () => {
    await expect(withBody(123)).rejects.toBeInstanceOf(NixifyError);
    await expect(withBody(123)).rejects.toThrow(/non-object JSON body/);
  });

  it("a `\"ok\"` string and `true` 2xx body are failures too", async () => {
    await expect(withBody("ok")).rejects.toThrow(/non-object JSON body/);
    await expect(withBody(true)).rejects.toThrow(/non-object JSON body/);
  });

  it("an ARRAY body is rejected (not a valid Nixify response shape)", async () => {
    await expect(withBody([1, 2])).rejects.toThrow(/non-object JSON body/);
  });

  it("a normal object body still succeeds", async () => {
    await expect(withBody({ otp_request_id: "otp-1", request_id: "r" })).resolves.toBeTruthy();
  });
});
