/**
 * CSRF same-origin middleware enforcement (deep-audit M-Auth-6) — regression
 * tests.
 *
 * Before this fix, the ONLY CSRF defense on cookie-authenticated app APIs
 * (dashboard mutations, logout, admin actions, profile/settings changes) was
 * the `SameSite=Lax` cookie attribute. This suite pins the NEW contract:
 *
 *   - a MUTATING request (POST/PUT/PATCH/DELETE) carrying a cookie to a
 *     protected app API with a CROSS-SITE Origin (or Referer) → 403;
 *   - the SAME request with a same-origin Origin → passes through;
 *   - no cookie → passes through (nothing to forge; REST clients unaffected);
 *   - API-key/machine routes (/api/v1, /api/auth/login, /api/auth/signup,
 *     /api/internal, /api/webhooks, unsubscribe one-click) are NOT in scope;
 *   - GET requests are never blocked.
 *
 * Uses the REAL NextRequest + the real middleware (no DB — middleware is
 * Edge-safe; jwt/jose are mocked like src/lib/i18n/middleware.test.ts).
 */
import { describe, it, expect, vi, afterAll } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth/jwt", () => ({
  verifySession: vi.fn().mockResolvedValue(null),
  SESSION_COOKIE: "mg_session",
}));
vi.mock("@/lib/auth/admin-token", () => ({
  decodeAdminToken: vi.fn().mockResolvedValue(null),
  ADMIN_COOKIE: "mg_admin",
}));

import { middleware } from "@/middleware";

function makeReq(
  pathname: string,
  opts: {
    method?: string;
    cookies?: Record<string, string>;
    origin?: string;
    referer?: string;
    host?: string;
  } = {},
): NextRequest {
  const url = new URL(`https://${opts.host ?? "app.nixify.test"}${pathname}`);
  const headers: Record<string, string> = {};
  const cookieHeader = Object.entries(opts.cookies ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
  if (cookieHeader) headers["cookie"] = cookieHeader;
  if (opts.origin) headers["origin"] = opts.origin;
  if (opts.referer) headers["referer"] = opts.referer;
  return new NextRequest(url, { method: opts.method ?? "GET", headers });
}

describe("CSRF same-origin enforcement (M-Auth-6)", () => {
  it("POST /api/dashboard/* with a cookie + CROSS-SITE Origin → 403 csrf_origin_mismatch", async () => {
    const res = await middleware(makeReq("/api/dashboard/contacts", {
      method: "POST",
      cookies: { mg_session: "session-jwt" },
      origin: "https://evil.example",
    }));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error.code).toBe("csrf_origin_mismatch");
  });

  it("POST /api/dashboard/* with a cookie + same-origin Origin → passes through (not 403)", async () => {
    const res = await middleware(makeReq("/api/dashboard/contacts", {
      method: "POST",
      cookies: { mg_session: "session-jwt" },
      origin: "https://app.nixify.test",
    }));
    expect(res.status).not.toBe(403);
  });

  it("cross-site Referer (no Origin) is also rejected", async () => {
    const res = await middleware(makeReq("/api/admin/broadcasts/1/approve", {
      method: "POST",
      cookies: { mg_admin: "admin-jwt" },
      referer: "https://attacker.example/iframe",
    }));
    expect(res.status).toBe(403);
  });

  it("same-origin Referer (no Origin) passes", async () => {
    const res = await middleware(makeReq("/api/admin/broadcasts/1/approve", {
      method: "POST",
      cookies: { mg_admin: "admin-jwt" },
      referer: "https://app.nixify.test/admin/broadcasts",
    }));
    expect(res.status).not.toBe(403);
  });

  it("no cookie → not blocked (REST clients unaffected)", async () => {
    const res = await middleware(makeReq("/api/dashboard/contacts", {
      method: "POST",
      origin: "https://evil.example",
    }));
    expect(res.status).not.toBe(403);
  });

  // RE-AUDIT ROUND-2 CORRECTION (the old assertion cemented the fail-open as
  // intended behavior): a cookie-carrying mutation with NEITHER Origin NOR
  // Referer is exactly the shape of a cross-site request with the origin
  // headers stripped — it is now DENIED (fail closed), not waved through.
  it("no Origin and no Referer → 403 (fail closed; pre-fix: allowed)", async () => {
    const res = await middleware(makeReq("/api/dashboard/contacts", {
      method: "POST",
      cookies: { mg_session: "session-jwt" },
    }));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error.code).toBe("csrf_origin_mismatch");
  });

  it("Referer-only requests (no Origin) are checked against the same trusted host", async () => {
    const ok = await middleware(makeReq("/api/dashboard/contacts", {
      method: "POST",
      cookies: { mg_session: "session-jwt" },
      referer: "https://app.nixify.test/dashboard",
    }));
    expect(ok.status).not.toBe(403);
    const bad = await middleware(makeReq("/api/dashboard/contacts", {
      method: "POST",
      cookies: { mg_session: "session-jwt" },
      referer: "https://evil.example/dashboard",
    }));
    expect(bad.status).toBe(403);
  });

  it("opaque Origin 'null' is treated as cross-site → 403", async () => {
    const res = await middleware(makeReq("/api/dashboard/webhooks/1/test", {
      method: "POST",
      cookies: { mg_session: "session-jwt" },
      origin: "null",
    }));
    expect(res.status).toBe(403);
  });

  it("GET requests are never CSRF-blocked", async () => {
    const res = await middleware(makeReq("/api/dashboard/contacts", {
      method: "GET",
      cookies: { mg_session: "session-jwt" },
      origin: "https://evil.example",
    }));
    expect(res.status).not.toBe(403);
  });

  // RE-AUDIT ROUND-2 CORRECTION: /api/admin/login minted the admin session
  // cookie while being explicitly EXEMPT from the origin check — a login-CSRF
  // hole exactly like the /api/auth/* ones fixed in the previous round. It is
  // now in scope: with a cookie present, a cross-site Origin (or NO origin
  // header at all) is denied; a fresh unauthenticated browser (no cookie) and
  // REST clients are unaffected.
  it("RE-AUDIT round 2: /api/admin/login is CSRF-checked when a cookie is present", async () => {
    const cross = await middleware(makeReq("/api/admin/login", {
      method: "POST",
      cookies: { leftover: "1" },
      origin: "https://evil.example",
    }));
    expect(cross.status).toBe(403);
    const absent = await middleware(makeReq("/api/admin/login", {
      method: "POST",
      cookies: { leftover: "1" },
    }));
    expect(absent.status).toBe(403);
    // Same-origin passes (the admin login page always matches).
    const ok = await middleware(makeReq("/api/admin/login", {
      method: "POST",
      cookies: { leftover: "1" },
      origin: "https://app.nixify.test",
    }));
    expect(ok.status).not.toBe(403);
    // No cookie → nothing to forge, unaffected (REST clients / fresh browsers).
    const noCookie = await middleware(makeReq("/api/admin/login", {
      method: "POST",
      origin: "https://evil.example",
    }));
    expect(noCookie.status).not.toBe(403);
  });

  it("machine/token surfaces remain NOT in CSRF scope (v1, unsubscribe one-click, signed internal/cron)", async () => {
    for (const p of [
      "/api/v1/otp/send",
      "/api/unsubscribe/one-click",
      "/api/internal/jobs/process",
      "/api/webhooks/provider",
    ]) {
      const res = await middleware(makeReq(p, {
        method: "POST",
        cookies: { anything: "1" },
        origin: "https://evil.example",
      }));
      expect(res.status, `${p} must not be CSRF-blocked`).not.toBe(403);
    }
  });

  // ─── RE-AUDIT round 2: configured-origin comparison (production mode) ───
  // In production-like runtimes the trusted anchor is NEXT_PUBLIC_APP_URL,
  // NOT the request's Host header — a proxy-confused/attacker-set Host that
  // merely echoes the attacker's own origin must not authenticate a mutation.
  describe("configured-origin comparison (production-like runtime)", () => {
    const ORIGINAL_ENV = { ...process.env };

    const useProdRuntime = () => {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      process.env.NEXT_PUBLIC_APP_URL = "https://nixify.ir";
    };

    afterAll(() => {
      (process.env as Record<string, string | undefined>).NODE_ENV = ORIGINAL_ENV.NODE_ENV;
      process.env.NEXT_PUBLIC_APP_URL = ORIGINAL_ENV.NEXT_PUBLIC_APP_URL;
    });

    it("Origin matching the CONFIGURED origin passes even when the request Host differs", async () => {
      useProdRuntime();
      const res = await middleware(makeReq("/api/dashboard/contacts", {
        method: "POST",
        host: "internal-host.invalid", // Host ≠ configured origin
        cookies: { mg_session: "session-jwt" },
        origin: "https://nixify.ir",
      }));
      expect(res.status).not.toBe(403);
    });

    it("Origin matching the request Host but NOT the configured origin → 403 (host-header confusion closed)", async () => {
      useProdRuntime();
      // Pre-fix: trustedHost was the request Host (internal-host.invalid), so
      // this attacker pair passed. Now the comparison is against nixify.ir.
      const res = await middleware(makeReq("/api/dashboard/contacts", {
        method: "POST",
        host: "internal-host.invalid",
        cookies: { mg_session: "session-jwt" },
        origin: "https://internal-host.invalid",
      }));
      expect(res.status).toBe(403);
    });

    it("cross-site Origin → 403 in production mode (unchanged)", async () => {
      useProdRuntime();
      const res = await middleware(makeReq("/api/dashboard/contacts", {
        method: "POST",
        host: "nixify.ir",
        cookies: { mg_session: "session-jwt" },
        origin: "https://evil.example",
      }));
      expect(res.status).toBe(403);
    });

    it("production runtime with NO configured origin falls back to the request Host (documented escape for misconfigured self-hosts)", async () => {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      delete process.env.NEXT_PUBLIC_APP_URL;
      const res = await middleware(makeReq("/api/dashboard/contacts", {
        method: "POST",
        cookies: { mg_session: "session-jwt" },
        origin: "https://app.nixify.test",
      }));
      expect(res.status).not.toBe(403);
    });
  });

  // RE-AUDIT CORRECTION (the old assertion cemented the CSRF gaps as intended
  // behavior): /api/auth/* session-minting POSTs ARE cookie mutations — with
  // any cookie present they are now origin-checked (login CSRF / session
  // fixation). A fresh browser with NO cookie is unaffected.
  it("RE-AUDIT: session-minting /api/auth/* POSTs are CSRF-checked when a cookie is present", async () => {
    for (const p of [
      "/api/auth/login",
      "/api/auth/signup",
      "/api/auth/forgot-password",
      "/api/auth/login-otp",
      "/api/auth/verify-email",
      "/api/auth/reset-password",
    ]) {
      const res = await middleware(makeReq(p, {
        method: "POST",
        cookies: { mg_session: "stale-or-not" },
        origin: "https://evil.example",
      }));
      expect(res.status, `${p} must be CSRF-blocked`).toBe(403);
      // Same-origin passes (the app's own auth pages always match).
      const ok = await middleware(makeReq(p, {
        method: "POST",
        cookies: { mg_session: "stale-or-not" },
        origin: "https://app.nixify.test",
      }));
      expect(ok.status, `${p} same-origin must pass`).not.toBe(403);
    }
  });

  it("RE-AUDIT: the previously-missed cookie mutation surfaces are CSRF-checked", async () => {
    for (const p of [
      "/api/account/deletion/confirm",
      "/api/account/deletion/verify",
      "/api/onboarding/create-key",
      "/api/payments/bank-melli/request",
      "/api/blog/comments",
      "/api/blog/comments/12",
      "/api/locale",
    ]) {
      const res = await middleware(makeReq(p, {
        method: "POST",
        cookies: { mg_session: "session-jwt" },
        origin: "https://evil.example",
      }));
      expect(res.status, `${p} must be CSRF-blocked`).toBe(403);
      const ok = await middleware(makeReq(p, {
        method: "POST",
        cookies: { mg_session: "session-jwt" },
        origin: "https://app.nixify.test",
      }));
      expect(ok.status, `${p} same-origin must pass`).not.toBe(403);
    }
  });

  it("logout is protected (cross-site logout CSRF)", async () => {
    const res = await middleware(makeReq("/api/auth/logout", {
      method: "POST",
      cookies: { mg_session: "session-jwt" },
      origin: "https://evil.example",
    }));
    expect(res.status).toBe(403);
  });

  it("default ports are normalized (https://host:443 == host)", async () => {
    const res = await middleware(makeReq("/api/dashboard/contacts", {
      method: "POST",
      cookies: { mg_session: "session-jwt" },
      origin: "https://app.nixify.test:443",
    }));
    expect(res.status).not.toBe(403);
  });

  it("PUT and DELETE are covered too", async () => {
    for (const method of ["PUT", "DELETE", "PATCH"]) {
      const res = await middleware(makeReq("/api/dashboard/contacts/12", {
        method,
        cookies: { mg_session: "session-jwt" },
        origin: "https://evil.example",
      }));
      expect(res.status, `${method} must be CSRF-checked`).toBe(403);
    }
  });
});
