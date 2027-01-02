import { isLocalDevelopmentRuntime } from "@/lib/dx/runtime";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { verifySession, SESSION_COOKIE } from "@/lib/auth/jwt";
import { decodeAdminToken, ADMIN_COOKIE } from "@/lib/auth/admin-token";

/**
 * Page-level auth + role guard.
 *
 * ACCESS MODEL (revised):
 *
 * 1. User pages (/profile/*, /dashboard/*): require a user
 *    session cookie. Admins browsing the main app use the SAME user UI — they
 *    must sign in via /auth (user login) just like regular users. The admin
 *    cookie alone does NOT grant access to user pages.
 *
 * 2. Admin pages (/admin/*, except /admin/login): require the admin cookie.
 *    User sessions are NOT accepted. Admin pages are isolated from the public
 *    application.
 *
 * 3. Admin flow origin check: deep-links to /admin/* sub-pages are blocked
 *    unless the visitor has an `mg_admin_flow` cookie, which is set ONLY when
 *    the admin lands on /admin (the Admin Dashboard home). This enforces the
 *    "admin pages are only reachable through the Admin Dashboard" rule. Direct
 *    URL typing of /admin/analytics etc. redirects to /admin first.
 *
 * 4. /admin/login is public (the admin sign-in page).
 *
 * 5. Redirect stubs (/admin/email-themes, /admin/api-keys, etc.) accept either
 *    admin OR user session — they just forward to the new /dashboard/* user
 *    routes so old bookmarks don't break.
 *
 * NOTE: This is a UX guard. Every API route independently verifies auth
 * server-side (defense-in-depth). Runs on the Edge runtime — only imports
 * `jose` (edge-compatible).
 *
 * ─── LOCALE (Phase 12 — Persian Localization) ─────────────────────────────
 *
 * Locale is NOT resolved or redirected by this middleware. We chose a
 * centralized mechanism: locale is resolved SERVER-SIDE PER-REQUEST in
 * `src/app/layout.tsx` via `headers()` / `cookies()`, and passed to
 * `<html lang dir>` + `<LocaleProvider>` so the initial server-rendered
 * markup already has the correct `lang`/`dir`. The client provider receives
 * the same resolved locale as a prop (no client-side re-detection on first
 * paint — no hydration mismatch).
 *
 * The locale resolution precedence (see `src/lib/i18n/resolve.ts`):
 *   1. Authenticated user's `preferredLocale` (DB row).
 *   2. `?locale=fa` URL query param.
 *   3. `mg_locale` first-party cookie.
 *   4. Trusted Vercel `x-vercel-ip-country === "IR"` → `fa` (Geo hint).
 *   5. `Accept-Language` header.
 *   6. `en` fallback.
 *
 * We DO NOT use URL prefixing (`/en/...`, `/fa/...`) or locale redirects:
 *   - URL prefixing would require a full route-tree rewrite and risk breaking
 *     existing bookmarks, webhooks, and API contracts.
 *   - Locale redirects in middleware would cause redirect loops (the redirect
 *     target would itself trigger another redirect) and hydration mismatches
 *     (server and client would disagree about the locale until the redirect
 *     settled).
 *
 * The matcher EXCLUDES /api, /_next, static assets, favicon, robots/sitemap,
 * provider webhook routes, cron, unsubscribe machine endpoints. The current
 * matcher below is already safe (no API matching) — keep it. Do NOT add locale
 * redirects here.
 */
export const config = {
  // Match ALL routes (including /api, /robots.txt, /sitemap.xml, /unsubscribe)
  // EXCEPT Next.js internal static assets. This is REQUIRED so the legacy-host
  // redirect at the top of `middleware()` runs for every route — including
  // /api/*, /robots.txt, /sitemap.xml, and /unsubscribe/*. The redirect returns
  // early (308), so the locale/auth logic below it never executes for those
  // paths.
  //
  // The only excluded path prefix is `/_next/*` (Next.js build output —
  // static assets served directly by the runtime, never a route handler) and
  // the favicon file. Everything else is a real route that must honor the
  // legacy-host redirect.
  matcher: ["/((?!_next|favicon.ico).*)"],
};

const ADMIN_FLOW_COOKIE = "mg_admin_flow";
const ADMIN_FLOW_TTL = 4 * 60 * 60; // 4 hours — refreshes each time admin visits /admin

/**
 * Coarse admin page-redirect guard (Edge runtime, NO Prisma). Uses the shared
 * edge-safe `decodeAdminToken` from src/lib/auth/admin-token.ts — the SAME
 * secret derivation + structural validation as server-side `getAdmin()`.
 *
 * Validates: signature, role === "admin", sub present, AND tokenVersion present
 * + valid non-negative integer. Does NOT compare tokenVersion to the DB —
 * that authoritative DB comparison is the job of server/API `getAdmin()`.
 * Middleware cannot query Prisma (Edge runtime has no DB access).
 *
 * Fail-closed: if JWT_SECRET is missing/insecure, decodeAdminToken returns
 * null and the admin is treated as unauthenticated.
 */
async function isAdminAuthed(req: NextRequest): Promise<boolean> {
  const token = req.cookies.get(ADMIN_COOKIE)?.value;
  const payload = await decodeAdminToken(token);
  return payload !== null;
}

function setAdminFlowCookie(res: NextResponse, requestHeaders: Headers): NextResponse {
  res.cookies.set(ADMIN_FLOW_COOKIE, "1", {
    httpOnly: true,
    secure: !isLocalDevelopmentRuntime(), // FAIL-CLOSED (M-Auth-2): Secure unless explicit dev/test runtime
    sameSite: "lax",
    path: "/",
    maxAge: ADMIN_FLOW_TTL,
  });
  return res;
}

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // ─── CSRF: same-origin check for cookie-authenticated mutating API calls ──
  // (deep-audit M-Auth-6 — previously the ONLY CSRF defense was
  // SameSite=Lax cookies.)
  //
  // For state-changing methods on cookie-authenticated app APIs, an Origin
  // (or Referer) header that names a DIFFERENT host is a cross-site request
  // → 403. Applies only when the request carries a cookie (the forgeable
  // credential surface): plain REST clients (SDK/CLI/curl) send no cookie
  // and are unaffected. API-key (Authorization), signed internal/cron, and
  // token-authenticated machine routes are excluded.
  //
  // RE-AUDIT round 2 (fail closed + configured origin):
  //   1. A request that carries a cookie but sends NEITHER Origin NOR Referer
  //      used to fall through ("legacy client"). That is exactly the shape of
  //      a cross-site request with the headers stripped (old browsers, custom
  //      agents, some proxies) — fail CLOSED now: cookie-carrying mutations
  //      without any origin header are denied.
  //   2. The comparison target used to be the request's Host header — which
  //      is attacker-influenceable in several reverse-proxy setups (host-header
  //      confusion: an attacker origin that matches the forged Host passed).
  //      The comparison is now against the CONFIGURED canonical origin
  //      (NEXT_PUBLIC_APP_URL, same source as src/lib/site/site-url.ts).
  //      Local development/test runtimes (where the var is often unset and
  //      the app runs on arbitrary localhost ports) keep the Host fallback.
  if (
    (req.method === "POST" || req.method === "PUT" || req.method === "PATCH" || req.method === "DELETE") &&
    isCsrfProtectedApiPath(pathname) &&
    hasCookieHeader(req)
  ) {
    const requestHost = normalizeHost(req.headers.get("host")) || normalizeHost(req.nextUrl.host);
    // Trusted anchor: the configured canonical origin when this is a real
    // deployment; the request Host only in explicit local dev/test (kept so
    // localhost dev servers and the unit suite keep working — the suite pins
    // both modes). NEXT_PUBLIC_* is inlined at build time, so this is Edge-safe.
    const configuredHost = isLocalDevelopmentRuntime()
      ? null
      : hostOfUrl(process.env.NEXT_PUBLIC_APP_URL ?? "");
    const trustedHost = configuredHost ?? requestHost;
    const origin = req.headers.get("origin");
    const referer = req.headers.get("referer");
    // Fail CLOSED when both are absent: a cookie-carrying mutation with no
    // origin header at all can no longer slip through on "legacy client"
    // grounds (SameSite=Lax remains as defense in depth, not the primary).
    if (origin === null && referer === null) {
      return csrfDenied(pathname);
    }
    // Origin wins when present (the stronger, spec-defined signal); Referer is
    // consulted only when Origin is absent. An UNPARSEABLE/opaque header or a
    // mismatch against the trusted host → deny.
    const headerValue = origin ?? referer;
    // (Unreachable after the both-absent fail-closed check, but a null here
    // must fail closed too, not crash the middleware.)
    if (headerValue === null) {
      return csrfDenied(pathname);
    }
    const headerHost = hostOfUrl(headerValue);
    if (headerHost === null || headerHost !== trustedHost) {
      return csrfDenied(pathname);
    }
  }

  // ─── Legacy production host redirect ───────────────────────────────────
  // The canonical production origin is https://nixify.ir. Requests that
  // arrive on the EXACT legacy host `nixify.vercel.app` are permanently
  // redirected to https://nixify.ir, preserving pathname and query string.
  //
  // Other *.vercel.app hosts (preview deployments) are NOT redirected — they
  // must remain usable for preview. Only the single legacy production host
  // is redirected, because it was previously the canonical origin and may
  // still be referenced by bookmarks, old links, and search indexes.
  const host = req.headers.get("host");
  if (host === "nixify.vercel.app") {
    // Build the redirect target, preserving pathname + query string.
    // We construct the URL string directly (rather than `new URL(path, origin)`)
    // because `new URL("/", origin)` produces a trailing slash and
    // `new URL("", origin)` throws — we want the bare origin for the root path
    // (matching absoluteUrl("/")).
    const path = req.nextUrl.pathname === "/" ? "" : req.nextUrl.pathname;
    const target = `https://nixify.ir${path}${req.nextUrl.search}`;
    // 308 preserves method (GET/POST) and is cacheable by browsers + CDNs.
    return NextResponse.redirect(target, 308);
  }

  // ─── Guard: skip locale/auth logic for non-page routes ───────────────
  // The legacy-host redirect above runs for ALL routes (including /api,
  // /robots.txt, /sitemap.xml, /unsubscribe). The locale header injection
  // and auth guards below are ONLY for page routes (the root layout reads
  // the locale header; the auth guard protects page routes). Machine routes
  // don't need them, and applying them would be wasted work.
  const isMachineOrStaticRoute =
    pathname.startsWith("/api/") ||
    pathname === "/robots.txt" ||
    pathname === "/sitemap.xml" ||
    pathname === "/favicon.ico" ||
    pathname.startsWith("/unsubscribe/");
  if (isMachineOrStaticRoute) {
    return NextResponse.next();
  }

  // ─── Phase 12 — Locale header (BLOCKER #3) ────────────────────────────
  // Read the `?locale=…` query param, validate it, and write a controlled
  // `x-nixify-url-locale` request header that the root layout reads. This
  // replaces the previous dependence on undocumented Next.js internal
  // headers (`x-url`, `x-invoke-path`, `x-invoke-query`).
  //
  // We ALWAYS overwrite any client-supplied `x-nixify-url-locale` header —
  // never trust an incoming copy. Only supported locales (`en`, `fa`) are
  // forwarded; unsupported values are dropped (the layout falls through to
  // cookie/Geo/Accept-Language/default).
  const rawLocale = req.nextUrl.searchParams.get("locale");
  const supportedLocale =
    rawLocale === "en" || rawLocale === "fa" ? rawLocale : null;

  // Build modified request headers containing the controlled locale value.
  // This is the standard Next.js pattern for passing data from middleware to
  // the page/layout: `NextResponse.next({ request: { headers } })` merges
  // these headers into the incoming request that the layout sees via
  // `headers()`. We NEVER trust an incoming client-supplied copy — the
  // middleware always overwrites or deletes it.
  const requestHeaders = new Headers(req.headers);
  if (supportedLocale) {
    requestHeaders.set("x-nixify-url-locale", supportedLocale);
  } else {
    requestHeaders.delete("x-nixify-url-locale");
  }

  // ─── Admin pages ────────────────────────────────────────────────────────
  if (pathname.startsWith("/admin")) {
    // /admin/login is the only public admin route.
    if (pathname === "/admin/login") return NextResponse.next({ request: { headers: requestHeaders } });

    // Redirect stubs: these old paths now redirect to /dashboard/* user
    // pages. They accept EITHER an admin cookie OR a user session, so old
    // bookmarks work for everyone. They are NOT subject to the admin flow
    // check (they just forward to the user UI).
    const REDIRECT_STUBS = [
      "/admin/email-themes",
      "/admin/api-keys",
      "/admin/webhooks",
      "/admin/playground",
      "/admin/logs",
      "/admin/errors",
      "/admin/docs",
    ];
    if (REDIRECT_STUBS.includes(pathname)) {
      const adminOk = await isAdminAuthed(req);
      const userToken = req.cookies.get(SESSION_COOKIE)?.value;
      const userSession = await verifySession(userToken);
      if (adminOk || userSession) return NextResponse.next({ request: { headers: requestHeaders } });
      // Not authed at all — send to user login.
      const url = req.nextUrl.clone();
      url.pathname = "/auth";
      return NextResponse.redirect(url);
    }

    // All other /admin/* routes require the admin cookie.
    if (!(await isAdminAuthed(req))) {
      const url = req.nextUrl.clone();
      url.pathname = "/admin/login";
      return NextResponse.redirect(url);
    }

    // Admin is authed. Enforce the flow-origin check for true admin sub-pages:
    // /admin itself (the dashboard home) is the entry point — visiting it
    // sets the flow cookie. Sub-pages require the flow cookie; without it,
    // the admin is redirected to /admin to "enter" the dashboard first.
    if (pathname === "/admin") {
      // Landing on the dashboard home — set/refresh the flow cookie.
      return setAdminFlowCookie(NextResponse.next({ request: { headers: requestHeaders } }), requestHeaders);
    }

    // True admin sub-page (e.g. /admin/analytics). Require the flow cookie.
    const flowCookie = req.cookies.get(ADMIN_FLOW_COOKIE)?.value;
    if (!flowCookie) {
      const url = req.nextUrl.clone();
      url.pathname = "/admin";
      return NextResponse.redirect(url);
    }

    return NextResponse.next({ request: { headers: requestHeaders } });
  }

  // ─── Phase 12 audit: auth scope MUST be path-scoped ──────────────────
  //
  // BLOCKER #1 fix: the catch-all matcher now matches ALL page routes (so we
  // can inject `x-nixify-url-locale` on every user-facing page). The auth
  // guard must therefore be EXPLICITLY scoped to protected user paths only —
  // /profile/* and /dashboard/*. Public pages (/, /auth, /login, /signup,
  // /forgot-password, /verify-email, /reset-password) must pass through with
  // the locale header but WITHOUT a login requirement.
  //
  // If we did NOT scope the auth check, anonymous visitors to /login would be
  // redirected to /auth, which itself matches the catch-all and would redirect
  // again — a self-redirect lockout of all public pages.
  if (!isProtectedUserPath(pathname)) {
    // Public page — inject the locale header and pass through. NO auth check.
    return NextResponse.next({ request: { headers: requestHeaders } });
  }

  // ─── Protected user pages (/profile/*, /dashboard/*) ──────────────────
  // Require a user session cookie. The admin cookie alone is NOT sufficient —
  // admins browsing the main app must sign in via /auth (user login) too.
  // This enforces "admins use the standard user experience by default."
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  const session = await verifySession(token);

  if (!session) {
    const loginUrl = req.nextUrl.clone();
    loginUrl.pathname = "/auth";
    loginUrl.searchParams.set("next", req.nextUrl.pathname);
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next({ request: { headers: requestHeaders } });
}

/**
 * Phase 12 audit — path-scoped auth guard.
 *
 * Returns true ONLY for actual protected user paths: /profile and /dashboard
 * (and their sub-paths). All other routes — including public pages (/, /auth,
 * /login, /signup, /forgot-password, /verify-email, /reset-password) — return
 * false and are handled as pass-through with locale header injection only.
 *
 * This prevents the catch-all matcher from accidentally requiring a session
 * on public pages.
 */
function isProtectedUserPath(pathname: string): boolean {
  return (
    pathname === "/profile" ||
    pathname.startsWith("/profile/") ||
    pathname === "/dashboard" ||
    pathname.startsWith("/dashboard/")
  );
}

// ─── CSRF helpers (deep-audit M-Auth-6; RE-AUDIT: all cookie mutations) ────

/** Cookie-authenticated app API surfaces whose state-changing calls are
 *  CSRF-checked (same-origin Origin/Referer + cookie presence).
 *
 *  RE-AUDIT: the pre-fix scope missed cookie-authenticated mutation surfaces
 *  outside the dashboard — account deletion (verify/confirm), onboarding key
 *  creation, payment intents, blog comment mutations, /api/locale, and the
 *  session-minting /api/auth/* POSTs (login CSRF / session fixation).
 *  The check only fires when a Cookie header is present, so plain REST
 *  clients and fresh unauthenticated browsers are unaffected; same-origin
 *  app pages always send a matching Origin. The dead /api/settings/ entry
 *  (no such route — the real one is /api/profile/settings) was removed. */
const CSRF_PROTECTED_EXACT = new Set([
  "/api/auth/logout",
  "/api/auth/logout-all",
  "/api/locale",
]);
const CSRF_PROTECTED_PREFIXES = [
  "/api/dashboard/",
  "/api/profile/",
  "/api/admin/",
  "/api/account/",
  "/api/onboarding/",
  "/api/payments/",
  "/api/blog/",
  "/api/auth/",
];
/** Admin login is an UNAUTHENTICATED credential endpoint — excluded. */
// RE-AUDIT round 2: /api/admin/login is NO LONGER excluded — it MINTS the
// admin session cookie (a login-CSRF target exactly like /api/auth/login),
// and the check only fires when a Cookie header is present, so fresh
// unauthenticated browsers and REST clients are unaffected. There are no
// excluded prefixes left.
const CSRF_EXCLUDED_PREFIXES: string[] = [];

function isCsrfProtectedApiPath(pathname: string): boolean {
  if (CSRF_EXCLUDED_PREFIXES.some((p) => pathname.startsWith(p))) return false;
  if (CSRF_PROTECTED_EXACT.has(pathname)) return true;
  return CSRF_PROTECTED_PREFIXES.some((p) => pathname.startsWith(p));
}

function hasCookieHeader(req: NextRequest): boolean {
  const c = req.headers.get("cookie");
  return c !== null && c.trim() !== "";
}

/** Normalize a Host header value (lowercase, strip default ports). */
function normalizeHost(host: string | null): string {
  if (!host) return "";
  const h = host.trim().toLowerCase();
  return h.replace(/:80$/, "").replace(/:443$/, "");
}

/** Extract + normalize the host[:port] of an absolute URL (Origin/Referer). */
function hostOfUrl(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null; // "null"/opaque origins
    return normalizeHost(u.host);
  } catch {
    return null;
  }
}

function csrfDenied(pathname: string): NextResponse {
  return NextResponse.json(
    {
      error: {
        code: "csrf_origin_mismatch",
        message: "Cross-site requests are not allowed for this action.",
      },
    },
    { status: 403, headers: { "Cache-Control": "no-store" } },
  );
}
