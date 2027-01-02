import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { db } from "@/lib/db";
import { hashPassword } from "@/lib/auth/password";
import { SignJWT } from "jose";

/**
 * HTTP-level integration tests for the entitlement system.
 *
 * These tests call the ACTUAL API routes via fetch() against a RUNNING app
 * server (http://localhost:3000). They prove that route handlers genuinely
 * call canAccess() — not just that the library functions work.
 *
 * ─── Current auth architecture (deep-audit H18 rewrite) ───────────────────
 * Brand Kit and email themes are per-USER resources resolved through
 * `resolveThemesViewer()`: admin cookie first (AdminUser.id is NOT a
 * User.id — admin owns nothing), then the USER session (mg_session). The
 * entitlement gates therefore run against the signed-in USER's plan. This
 * suite signs USER session JWTs ({sub, email, emailVerified, sessionVersion})
 * exactly as src/lib/auth/jwt.ts issues them — the previous revision signed
 * admin JWTs keyed by User.id, a contract that no longer exists (that
 * mismatch was invisible because the suite was never wired into CI — H18).
 *
 * ─── Wiring semantics (fail-loud) ─────────────────────────────────────────
 * The suite is SKIPPED only when TEST_DATABASE_URL is unset (plain `bun run
 * test` without infrastructure). When TEST_DATABASE_URL is set — the CI /
 * `test:entitlements-http` path — the suite MUST run: an unreachable DB
 * fails beforeAll, an unreachable server fails every fetch, and either
 * makes the workflow RED. There is deliberately NO try/catch skip.
 *
 * Server bootstrap: start the app with `next dev -p 3000` (DATABASE_URL,
 * JWT_SECRET, OTP_PEPPER set) before running this suite.
 */

const BASE = process.env.ENTITLEMENTS_HTTP_BASE ?? "http://localhost:3000";

/**
 * Sign a USER session JWT exactly as src/lib/auth/jwt.ts issues them AND
 * persist the matching UserSession row.
 *
 * RE-AUDIT round 2 (no-sid sunset): verifySession rejects sid-less JWTs (they
 * cannot be individually revoked and shared one idle clock), so the hand-minted
 * legacy-style token can no longer authenticate. A real session is a sid
 * claim + a live UserSession registry row — the helper now creates both (the
 * user row deletion in afterAll cascades the session rows).
 */
async function signUserSession(userId: number, email: string, sessionVersion = 0): Promise<string> {
  const { db } = await import("@/lib/db");
  const { randomUUID } = await import("crypto");
  const sid = randomUUID();
  const secret = new TextEncoder().encode(process.env.JWT_SECRET ?? "test");
  const token = await new SignJWT({ sub: userId.toString(), email, emailVerified: true, sessionVersion, sid })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(secret);
  await db.userSession.create({ data: { userId, sid } });
  return token;
}

function sessionCookie(token: string): string {
  return `mg_session=${token}`;
}

describe.skipIf(!process.env.TEST_DATABASE_URL)("Entitlement HTTP Integration Tests", () => {
  let freeUserId: number;
  let proUserId: number;
  let freeCookie: string;
  let proCookie: string;
  let freeThemeId: number;

  beforeAll(async () => {
    // Deliberately NOT wrapped in try/catch: when TEST_DATABASE_URL is set,
    // a broken database must FAIL the suite, never silently skip it (H18).
    const freeUser = await db.user.create({
      data: {
        email: "http-free-test@example.com",
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true,
        plan: "FREE",
        lastActiveAt: new Date(),
      },
    });
    freeUserId = freeUser.id;

    const proUser = await db.user.create({
      data: {
        email: "http-pro-test@example.com",
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true,
        plan: "PRO",
        lastActiveAt: new Date(),
      },
    });
    proUserId = proUser.id;

    // A theme OWNED by the FREE user (created directly in the DB — creation
    // through the API would itself be entitlement-gated) so the activate
    // route's DYNAMIC_THEME_RULES gate can be exercised end-to-end.
    const theme = await db.emailTheme.create({
      data: {
        userId: freeUserId,
        name: "H18 activate gate theme",
        templateId: "minimal",
        purpose: "signup",
        isActive: false,
        config: JSON.stringify({}),
      },
    });
    freeThemeId = theme.id;

    freeCookie = sessionCookie(await signUserSession(freeUserId, freeUser.email));
    proCookie = sessionCookie(await signUserSession(proUserId, proUser.email));
  });

  afterAll(async () => {
    // Cleanup must be failure-tolerant so the users/rows never leak between runs.
    await db.emailTheme.deleteMany({ where: { userId: { in: [freeUserId, proUserId] } } }).catch(() => {});
    await db.brandKit.deleteMany({ where: { userId: { in: [freeUserId, proUserId] } } }).catch(() => {});
    await db.usageTracking.deleteMany({ where: { userId: { in: [freeUserId, proUserId] } } }).catch(() => {});
    await db.user.deleteMany({ where: { id: { in: [freeUserId, proUserId] } } }).catch(() => {});
    await db.$disconnect();
  });

  // ─── Brand Kit: FREE gets 403, PRO gets 200 ────────────────────────────

  it("FREE user receives 403 on POST /api/admin/brand-kit (BRAND_KIT gate)", async () => {
    const res = await fetch(`${BASE}/api/admin/brand-kit`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: freeCookie,
        // RE-AUDIT round 2: the CSRF layer is fail-closed for cookie mutations without origin headers — a real same-origin browser always sends Origin; the suite models that.
        Origin: BASE,
      },
      body: JSON.stringify({ appName: "Test", primaryColor: "#059669" }),
    });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("forbidden");
    expect(body.message).toContain("Brand Kit is not available");
  });

  it("PRO user receives 200 (not 403) on POST /api/admin/brand-kit", async () => {
    const res = await fetch(`${BASE}/api/admin/brand-kit`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: proCookie,
        // RE-AUDIT round 2: the CSRF layer is fail-closed for cookie mutations without origin headers — a real same-origin browser always sends Origin; the suite models that.
        Origin: BASE,
      },
      body: JSON.stringify({ appName: "Test Pro", primaryColor: "#059669" }),
    });

    // Should NOT be 403 — either 200 (success) or another non-403 error.
    expect(res.status).not.toBe(403);
    if (res.status === 200) {
      const body = await res.json();
      expect(body.brandKit?.appName).toBe("Test Pro");
    }
  });

  // ─── Themes preview: MULTI_LANGUAGE gate ────────────────────────────────

  it("FREE user receives 403 on POST /api/admin/themes/preview with lang=fa (MULTI_LANGUAGE gate)", async () => {
    const res = await fetch(`${BASE}/api/admin/themes/preview`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: freeCookie,
        // RE-AUDIT round 2: the CSRF layer is fail-closed for cookie mutations without origin headers — a real same-origin browser always sends Origin; the suite models that.
        Origin: BASE,
      },
      body: JSON.stringify({ templateId: "minimal", language: "fa" }),
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.message).toContain("Multi-language templates are not available");
  });

  it("FREE user receives 200 on POST /api/admin/themes/preview with lang=en (default)", async () => {
    const res = await fetch(`${BASE}/api/admin/themes/preview`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: freeCookie,
        // RE-AUDIT round 2: the CSRF layer is fail-closed for cookie mutations without origin headers — a real same-origin browser always sends Origin; the suite models that.
        Origin: BASE,
      },
      body: JSON.stringify({ templateId: "minimal" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.html === "string" || body.data?.html !== undefined || typeof body === "string").toBe(true);
  });

  // ─── Themes save: BRANDING_VISUAL gate ─────────────────────────────────

  it("FREE user receives 403 on POST /api/admin/themes/save with visual branding (BRANDING_VISUAL gate)", async () => {
    const res = await fetch(`${BASE}/api/admin/themes/save`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: freeCookie,
        // RE-AUDIT round 2: the CSRF layer is fail-closed for cookie mutations without origin headers — a real same-origin browser always sends Origin; the suite models that.
        Origin: BASE,
      },
      body: JSON.stringify({
        name: "H18 free branding attempt",
        templateId: "minimal",
        purpose: "signup",
        config: { branding: { primaryColor: "#112233" } },
      }),
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.message).toContain("Custom branding is not available");
  });

  // ─── Themes activate: DYNAMIC_THEME_RULES gate ─────────────────────────

  it("FREE user receives 403 on POST /api/admin/themes/active (DYNAMIC_THEME_RULES gate)", async () => {
    const res = await fetch(`${BASE}/api/admin/themes/active`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: freeCookie,
        // RE-AUDIT round 2: the CSRF layer is fail-closed for cookie mutations without origin headers — a real same-origin browser always sends Origin; the suite models that.
        Origin: BASE,
      },
      body: JSON.stringify({ id: freeThemeId, purpose: "signup" }),
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.message).toContain("Dynamic theme rules are not available");
  });
});
