/**
 * Admin auth hardening — executable runtime tests.
 *
 * Tests the REAL admin-token cryptography (fail-closed secret, mandatory
 * tokenVersion, structural rejection) against the shared helper
 * (src/lib/auth/admin-token.ts) with mocked DB/cookies where needed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync, readdirSync, statSync } from "fs";
import { resolve, join } from "path";

const ROOT = resolve(__dirname, "../../..");
function read(rel: string): string {
  return readFileSync(resolve(ROOT, rel), "utf-8");
}

// ---- Mocks -----------------------------------------------------------------

const mockCookieStore = {
  _cookie: undefined as string | undefined,
  get(name: string) {
    if (name === "mg_admin") {
      return this._cookie !== undefined ? { value: this._cookie } : undefined;
    }
    return undefined;
  },
  set(name: string, value: string, _opts: unknown) {
    if (name === "mg_admin") this._cookie = value;
  },
};
vi.mock("next/headers", () => ({
  cookies: async () => mockCookieStore,
}));

const mockAdminFindUnique = vi.fn();
const mockAdminUpdate = vi.fn(async () => ({ id: 1 }));
// RE-AUDIT round 2: password verification is mocked so the dummy-bcrypt
// parity test can assert HOW MUCH hash work each path performs without
// paying real bcrypt latency.
const mockVerifyPassword = vi.fn();
vi.mock("@/lib/auth/password", () => ({
  verifyPassword: (...args: unknown[]) => mockVerifyPassword(...(args as unknown as [string, string])),
  hashPassword: async (pw: string) => `hashed:${pw}`,
}));
vi.mock("@/lib/db", () => ({
  db: {
    adminUser: {
      findUnique: (...args: unknown[]) => mockAdminFindUnique(...args),
      // RE-AUDIT round 2: getAdmin throttled-refreshes lastActiveAt and login
      // starts the idle clock — both best-effort/thrown-away writes that the
      // older mock (findUnique only) would crash on.
      update: (...args: unknown[]) => mockAdminUpdate(...(args as unknown as [])),
    },
  },
}));

import {
  getAdminSecret,
  signAdminToken,
  decodeAdminToken,
  type AdminIssuancePayload,
} from "@/lib/auth/admin-token";
import { SignJWT } from "jose";
import { DUMMY_PASSWORD_HASH } from "@/lib/auth/login-throttle";

const TEST_SECRET = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

beforeEach(() => {
  process.env.JWT_SECRET = TEST_SECRET;
  (process.env as Record<string, string | undefined>).NODE_ENV = "test";
  mockCookieStore._cookie = undefined;
  mockAdminFindUnique.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function signAdmin(version: number): Promise<string> {
  const token = await signAdminToken({
    sub: "1",
    role: "admin",
    email: "admin@example.com",
    tokenVersion: version,
  } satisfies AdminIssuancePayload);
  if (!token) throw new Error("signAdminToken returned null");
  return token;
}

async function signMalformedAdmin(overrides: Record<string, unknown>): Promise<string> {
  const payload = { sub: "1", role: "admin", email: "admin@example.com", ...overrides };
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(payload.sub as string)
    .setIssuedAt()
    .setExpirationTime("8h")
    .sign(getAdminSecret()!);
}

// ---- Secret fail-closed ---------------------------------------------------

describe("admin secret fail-closed", () => {
  it("missing JWT_SECRET → getAdminSecret returns null", () => {
    delete process.env.JWT_SECRET;
    expect(getAdminSecret()).toBeNull();
  });

  it("missing JWT_SECRET → signAdminToken returns null", async () => {
    delete process.env.JWT_SECRET;
    const token = await signAdminToken({
      sub: "1", role: "admin", email: "a@b.com", tokenVersion: 0,
    } satisfies AdminIssuancePayload);
    expect(token).toBeNull();
  });

  it("missing JWT_SECRET → decodeAdminToken returns null", async () => {
    process.env.JWT_SECRET = TEST_SECRET;
    const token = await signAdmin(0);
    delete process.env.JWT_SECRET;
    expect(await decodeAdminToken(token)).toBeNull();
  });

  it("old known fallback 'insecure-admin-secret' cannot authenticate", () => {
    process.env.JWT_SECRET = "insecure-admin-secret";
    expect(getAdminSecret()).toBeNull();
  });

  it("old known fallback 'insecure' cannot authenticate", () => {
    process.env.JWT_SECRET = "insecure";
    expect(getAdminSecret()).toBeNull();
  });

  it("placeholder 'replace-with-32-char-hex-string' cannot authenticate", () => {
    process.env.JWT_SECRET = "replace-with-32-char-hex-string";
    expect(getAdminSecret()).toBeNull();
  });

  it("empty string JWT_SECRET cannot authenticate", () => {
    process.env.JWT_SECRET = "";
    expect(getAdminSecret()).toBeNull();
  });
});

// ---- tokenVersion structural validation ------------------------------------

describe("admin tokenVersion structural validation", () => {
  it("new admin JWT contains tokenVersion", async () => {
    const payload = await decodeAdminToken(await signAdmin(3));
    expect(payload).not.toBeNull();
    expect(payload!.tokenVersion).toBe(3);
  });

  it("token without tokenVersion is rejected (no legacy compat for admin)", async () => {
    expect(await decodeAdminToken(await signMalformedAdmin({}))).toBeNull();
  });

  it("string tokenVersion is rejected", async () => {
    expect(await decodeAdminToken(await signMalformedAdmin({ tokenVersion: "3" }))).toBeNull();
  });

  it("negative tokenVersion is rejected", async () => {
    expect(await decodeAdminToken(await signMalformedAdmin({ tokenVersion: -1 }))).toBeNull();
  });

  it("fractional tokenVersion is rejected", async () => {
    expect(await decodeAdminToken(await signMalformedAdmin({ tokenVersion: 3.5 }))).toBeNull();
  });

  it("NaN tokenVersion is rejected", async () => {
    expect(await decodeAdminToken(await signMalformedAdmin({ tokenVersion: NaN }))).toBeNull();
  });

  it("token with role !== 'admin' is rejected", async () => {
    const token = await new SignJWT({ role: "user", sub: "1", tokenVersion: 0 })
      .setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("8h").sign(getAdminSecret()!);
    expect(await decodeAdminToken(token)).toBeNull();
  });

  it("token with empty sub is rejected", async () => {
    const token = await new SignJWT({ role: "admin", sub: "", email: "a@b.com", tokenVersion: 0 })
      .setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("8h").sign(getAdminSecret()!);
    expect(await decodeAdminToken(token)).toBeNull();
  });
});

// ---- Authoritative getAdmin (DB tokenVersion comparison) ------------------

describe("getAdmin — authoritative DB tokenVersion comparison", () => {
  function mockAdmin(overrides: Partial<{ id: number; tokenVersion: number; lastActiveAt: Date | null }> = {}) {
    // RE-AUDIT round 2: lastActiveAt is now part of the authoritative row.
    // Default to "just now" so the idle window is open in these tests.
    mockAdminFindUnique.mockResolvedValue({ id: 1, tokenVersion: 0, lastActiveAt: new Date(), ...overrides });
  }

  it("matching JWT/DB version → authenticated", async () => {
    mockAdmin({ tokenVersion: 3 });
    mockCookieStore._cookie = await signAdmin(3);
    const { getAdmin } = await import("@/lib/auth/admin");
    const admin = await getAdmin();
    expect(admin).not.toBeNull();
    expect(admin?.tokenVersion).toBe(3);
  });

  it("mismatched version → rejected", async () => {
    mockAdmin({ tokenVersion: 3 });
    mockCookieStore._cookie = await signAdmin(2);
    const { getAdmin } = await import("@/lib/auth/admin");
    expect(await getAdmin()).toBeNull();
  });

  it("missing AdminUser (deleted) → rejected", async () => {
    mockAdminFindUnique.mockResolvedValue(null);
    mockCookieStore._cookie = await signAdmin(0);
    const { getAdmin } = await import("@/lib/auth/admin");
    expect(await getAdmin()).toBeNull();
  });

  it("valid matching JWT + DB version 0 → authenticated", async () => {
    mockAdmin({ tokenVersion: 0 });
    mockCookieStore._cookie = await signAdmin(0);
    const { getAdmin } = await import("@/lib/auth/admin");
    expect(await getAdmin()).not.toBeNull();
  });

  // ─── RE-AUDIT round 2: admin idle timeout ───
  it("RE-AUDIT round 2: session idle past ADMIN_IDLE_TIMEOUT_MS → rejected despite a valid unexpired JWT", async () => {
    // An admin logged in 2h ago and walked away: the 8h absolute TTL is still
    // open, but the idle window (default 60 min) has passed.
    mockAdmin({ tokenVersion: 0, lastActiveAt: new Date(Date.now() - 2 * 60 * 60 * 1000) });
    mockCookieStore._cookie = await signAdmin(0);
    const { getAdmin } = await import("@/lib/auth/admin");
    expect(await getAdmin()).toBeNull(); // pre-fix: full admin access for 8h
  });

  it("RE-AUDIT round 2: session idle WITHIN the window → authenticated", async () => {
    mockAdmin({ tokenVersion: 0, lastActiveAt: new Date(Date.now() - 30_000) });
    mockCookieStore._cookie = await signAdmin(0);
    const { getAdmin } = await import("@/lib/auth/admin");
    expect(await getAdmin()).not.toBeNull();
  });

  it("RE-AUDIT round 2: legacy NULL lastActiveAt starts the clock and allows the request (no lockout of pre-migration admins)", async () => {
    mockAdmin({ tokenVersion: 0, lastActiveAt: null });
    mockCookieStore._cookie = await signAdmin(0);
    const { getAdmin } = await import("@/lib/auth/admin");
    expect(await getAdmin()).not.toBeNull();
    expect(mockAdminUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 1 }, data: expect.objectContaining({ lastActiveAt: expect.any(Date) }) }),
    );
  });
});

// ---- RE-AUDIT round 2: admin login dummy-bcrypt timing parity ------------

describe("signInAdmin — unknown-email timing parity (dummy bcrypt)", () => {
  const signInAdmin = async () => (await import("@/lib/auth/admin")).signInAdmin;

  beforeEach(() => {
    mockVerifyPassword.mockReset();
    mockVerifyPassword.mockResolvedValue(false); // passwords never match
  });

  it("unknown admin email performs the SAME bcrypt verification work as the known-email path", async () => {
    mockAdminFindUnique.mockResolvedValue(null);
    const signIn = await signInAdmin();
    const result = await signIn("no-such-admin@test.com", "WhateverPassword123!");
    expect(result).toBe(false);
    // Pre-fix: returned false with ZERO verifyPassword calls (a timing oracle
    // for admin-email enumeration). Now exactly ONE compare runs — same shape
    // as the known-email wrong-password path.
    expect(mockVerifyPassword).toHaveBeenCalledTimes(1);
    const [pw, hash] = mockVerifyPassword.mock.calls[0]! as unknown as [string, string];
    expect(pw).toBe("WhateverPassword123!");
    // The compared hash is the shared DUMMY hash (bcrypt of 32 random bytes),
    // not any stored credential — it can never match a guess in practice.
    expect(hash).toBe(DUMMY_PASSWORD_HASH);
  });

  it("known admin + wrong password: still exactly one compare (shape parity)", async () => {
    mockAdminFindUnique.mockResolvedValue({ id: 1, email: "ops@test.com", passwordHash: "stored-hash", tokenVersion: 0 });
    const signIn = await signInAdmin();
    const result = await signIn("ops@test.com", "WrongPassword123!");
    expect(result).toBe(false);
    expect(mockVerifyPassword).toHaveBeenCalledTimes(1);
    const [, hash] = mockVerifyPassword.mock.calls[0]! as unknown as [string, string];
    expect(hash).toBe("stored-hash");
  });
})

// ---- Source inspection: admin login route --------------------------------

describe("admin login route — rate limit + generic error + safe logging", () => {
  it("admin login route has per-IP rate limit", () => {
    const src = read("src/app/api/admin/login/route.ts");
    expect(src).toMatch(/admin_login_ip:/);
    expect(src).toMatch(/rateLimit/);
  });

  it("admin login route has per-email rate limit", () => {
    const src = read("src/app/api/admin/login/route.ts");
    expect(src).toMatch(/admin_login_email:/);
  });

  it("rate limit runs BEFORE credential verification", () => {
    const src = read("src/app/api/admin/login/route.ts");
    const limitedCallIdx = src.indexOf("const limited = await checkAdminLoginRateLimit");
    const signInCallIdx = src.indexOf("const ok = await signInAdmin");
    expect(limitedCallIdx).toBeGreaterThan(-1);
    expect(signInCallIdx).toBeGreaterThan(-1);
    expect(limitedCallIdx).toBeLessThan(signInCallIdx);
  });

  it("throttled response includes Retry-After", () => {
    const src = read("src/app/api/admin/login/route.ts");
    expect(src).toMatch(/Retry-After/);
    expect(src).toMatch(/429/);
  });

  it("generic error for failed credentials (no admin existence leak)", () => {
    const src = read("src/app/api/admin/login/route.ts");
    expect(src).toMatch(/Invalid admin credentials/);
    expect(src).not.toMatch(/admin not found/i);
  });

  it("no raw err.message logging", () => {
    const src = read("src/app/api/admin/login/route.ts");
    expect(src).not.toMatch(/console\.error/);
    expect(src).toMatch(/logger\.error/);
    expect(src).toMatch(/safeErrorRep/);
  });
});

// ---- Source inspection: updateAdminPassword revocation -------------------

describe("updateAdminPassword — atomic revocation", () => {
  it("password update increments tokenVersion atomically", () => {
    const src = read("src/lib/auth/admin.ts");
    // Scope to the updateAdminPassword FUNCTION (deep-audit M-Auth-3 added a
    // second, equally-guarded adminUser.update in
    // disablePlaceholderAdminsIfPresent — a bare first-occurrence slice would
    // pick it up and make this scan order-dependent).
    const fnStart = src.indexOf("export async function updateAdminPassword");
    expect(fnStart).toBeGreaterThan(-1);
    const fnSrc = src.slice(fnStart, src.indexOf("\n}", fnStart));
    expect(fnSrc).toMatch(/passwordHash:\s*newHash/);
    expect(fnSrc).toMatch(/tokenVersion:\s*\{\s*increment:\s*1\s*\}/);
    // L11: the password change must enforce the policy gate.
    expect(fnSrc).toMatch(/rejectWeakAdminPassword/);
  });

  it("L11: updateAdminPassword enforces the admin password policy (rejectWeakAdminPassword)", () => {
    const src = read("src/lib/auth/admin.ts");
    expect(src).toMatch(/export function rejectWeakAdminPassword/);
    // Policy itself: min 12 chars + placeholder denylist + 2 char classes.
    const fnStart = src.indexOf("export function rejectWeakAdminPassword");
    const fnSrc = src.slice(fnStart, src.indexOf("\n}", fnStart));
    expect(fnSrc).toMatch(/length < 12/);
    expect(fnSrc).toMatch(/KNOWN_PLACEHOLDER_PASSWORDS/);
    expect(fnSrc).toMatch(/classes < 2/);
  });
});

// ---- Source inspection: admin login UI -----------------------------------

describe("admin login UI — no default credentials", () => {
  it("contains NO 'admin1234'", () => {
    expect(read("src/app/admin/login/page.tsx")).not.toContain("admin1234");
  });

  it("contains NO 'admin@nixify.local'", () => {
    expect(read("src/app/admin/login/page.tsx")).not.toContain("admin@nixify.local");
  });

  it("contains NO 'Default credentials' claim", () => {
    expect(read("src/app/admin/login/page.tsx")).not.toMatch(/Default credentials/i);
  });

  it("contains neutral security copy", () => {
    expect(read("src/app/admin/login/page.tsx")).toMatch(/Use your authorized administrator credentials/);
  });
});

// ---- Source inspection: seedAdmin safe logging ---------------------------

describe("seedAdmin — safe logging", () => {
  it("does NOT console.log the raw admin email", () => {
    const src = read("src/lib/auth/admin.ts");
    expect(src).not.toMatch(/console\.log.*email/);
    expect(src).not.toMatch(/Seeded admin user:/);
  });

  it("uses the canonical logger with bounded metadata", () => {
    const src = read("src/lib/auth/admin.ts");
    expect(src).toMatch(/logger\.info/);
    expect(src).toMatch(/admin_seeded/);
  });
});

// ---- Source inspection: admin API guard coverage ------------------------

describe("admin API guard coverage", () => {
  it("every privileged /api/admin/** route uses getAdmin (directly or via a shared helper)", () => {
    function findRoutes(dir: string): string[] {
      const results: string[] = [];
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) results.push(...findRoutes(full));
        else if (entry === "route.ts") results.push(full);
      }
      return results;
    }

    const routes = findRoutes(join(process.cwd(), "src/app/api/admin"));
    expect(routes.length).toBeGreaterThan(0);

    const ADMIN_AUTH_PATTERNS = ["getAdmin", "resolveAnalyticsRequester", "resolveThemesViewer"];
    const PUBLIC_EXCEPTIONS = ["login", "logout"];
    const missing: string[] = [];

    for (const route of routes) {
      if (PUBLIC_EXCEPTIONS.some((exc) => route.includes(`/admin/${exc}/`))) continue;
      const src = readFileSync(route, "utf-8");
      if (!ADMIN_AUTH_PATTERNS.some((p) => src.includes(p))) missing.push(route);
    }
    expect(missing, `privileged admin routes missing auth: ${JSON.stringify(missing)}`).toEqual([]);
  });
});

// ---- Source inspection: middleware uses shared helper -------------------

describe("middleware uses the shared admin-token helper", () => {
  it("imports decodeAdminToken (no independent secret derivation)", () => {
    const src = read("src/middleware.ts");
    expect(src).toMatch(/decodeAdminToken/);
    expect(src).toMatch(/admin-token/);
    expect(src).not.toMatch(/process\.env\.JWT_SECRET \?\? "insecure"/);
    expect(src).not.toMatch(/insecure-admin-secret/);
  });

  it("does NOT import Prisma or @/lib/db", () => {
    const src = read("src/middleware.ts");
    // Strip comment lines before checking — comments may mention "Prisma" in prose.
    const codeOnly = src.split("\n").filter((l) => !l.trim().startsWith("*") && !l.trim().startsWith("//")).join("\n");
    expect(codeOnly).not.toMatch(/from ["']@\/lib\/db["']/);
    expect(codeOnly).not.toMatch(/\bprisma\b/i);
  });
});

// ---- Source inspection: cookie contract ----------------------------------

describe("admin cookie contract", () => {
  it("admin cookie has httpOnly, sameSite=lax, path=/, bounded maxAge", () => {
    const src = read("src/lib/auth/admin.ts");
    expect(src).toMatch(/httpOnly:\s*true/);
    expect(src).toMatch(/sameSite:\s*"lax"/);
    expect(src).toMatch(/path:\s*"\/"/);
    expect(src).toMatch(/maxAge:\s*ADMIN_TTL/);
  });

  it("admin logout clears cookie with matching path/security (no tokenVersion bump)", () => {
    const src = read("src/lib/auth/admin.ts");
    // Extract only the signOutAdmin function body — stop at the JSDoc comment
    // for getAdmin (which mentions tokenVersion in prose).
    const fn = src.split("export async function signOutAdmin")[1]?.split("\n/**")[0] ?? "";
    expect(fn).toMatch(/\.\.\.ADMIN_COOKIE_OPTIONS/);
    expect(fn).toMatch(/maxAge:\s*0/);
    expect(fn).not.toMatch(/tokenVersion/);
    expect(fn).not.toMatch(/increment/);
  });
});

// ---- No schema migration needed ------------------------------------------

describe("no migration needed (AdminUser.tokenVersion already exists)", () => {
  it("AdminUser model already has tokenVersion Int @default(0)", () => {
    const schema = read("prisma/schema.prisma");
    const adminModel = schema.split("model AdminUser {")[1]?.split("}")[0] ?? "";
    expect(adminModel).toMatch(/tokenVersion\s+Int\s+@default\(0\)/);
  });
});

// ---- Executable bootstrap tests (placeholder rejection + idempotency) -----

describe("seedAdmin — placeholder rejection + idempotent bootstrap", () => {
  // Mock the DB create + findUnique so we can assert whether creation happened.
  const mockCreate = vi.fn();
  const mockFindUnique = vi.fn();

  beforeEach(() => {
    vi.resetModules();
    mockCreate.mockReset();
    mockFindUnique.mockReset();
    vi.doMock("@/lib/db", () => ({
      db: {
        adminUser: {
          findUnique: (...args: unknown[]) => mockFindUnique(...args),
          create: (...args: unknown[]) => mockCreate(...args),
        },
      },
    }));
  });

  afterEach(() => {
    vi.doUnmock("@/lib/db");
  });

  async function runSeedAdmin() {
    const mod = await import("@/lib/auth/admin");
    return mod.seedAdmin();
  }

  it("placeholder ADMIN_EMAIL (admin@nixify.dev) + real password → no AdminUser created", async () => {
    process.env.ADMIN_EMAIL = "admin@nixify.dev";
    process.env.ADMIN_PASSWORD = "correct-horse-battery-9";
    await expect(runSeedAdmin()).rejects.toThrow("admin_bootstrap_config_invalid");
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("real email + placeholder ADMIN_PASSWORD (change-this-strong-password) → no AdminUser created", async () => {
    process.env.ADMIN_EMAIL = "real-admin@example.com";
    process.env.ADMIN_PASSWORD = "change-this-strong-password";
    await expect(runSeedAdmin()).rejects.toThrow("admin_bootstrap_config_invalid");
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("both placeholder values → no AdminUser created", async () => {
    process.env.ADMIN_EMAIL = "admin@nixify.dev";
    process.env.ADMIN_PASSWORD = "change-this-strong-password";
    await expect(runSeedAdmin()).rejects.toThrow("admin_bootstrap_config_invalid");
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("whitespace ADMIN_EMAIL → no AdminUser created", async () => {
    process.env.ADMIN_EMAIL = "   ";
    process.env.ADMIN_PASSWORD = "correct-horse-battery-9";
    await expect(runSeedAdmin()).rejects.toThrow("admin_bootstrap_config_invalid");
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("empty ADMIN_PASSWORD → no AdminUser created", async () => {
    process.env.ADMIN_EMAIL = "real-admin@example.com";
    process.env.ADMIN_PASSWORD = "";
    await expect(runSeedAdmin()).rejects.toThrow("admin_bootstrap_config_invalid");
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("BOTH undefined → silent skip (no throw, no create)", async () => {
    delete process.env.ADMIN_EMAIL;
    delete process.env.ADMIN_PASSWORD;
    await runSeedAdmin();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("ADMIN_EMAIL missing + ADMIN_PASSWORD present → fail closed (throw, no create)", async () => {
    delete process.env.ADMIN_EMAIL;
    process.env.ADMIN_PASSWORD = "correct-horse-battery-9";
    await expect(runSeedAdmin()).rejects.toThrow("admin_bootstrap_config_invalid");
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("ADMIN_EMAIL present + ADMIN_PASSWORD missing → fail closed (throw, no create)", async () => {
    process.env.ADMIN_EMAIL = "real-admin@example.com";
    delete process.env.ADMIN_PASSWORD;
    await expect(runSeedAdmin()).rejects.toThrow("admin_bootstrap_config_invalid");
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("valid email + strong non-placeholder password → creates exactly once", async () => {
    process.env.ADMIN_EMAIL = "real-admin@example.com";
    process.env.ADMIN_PASSWORD = "correct-horse-battery-9";
    mockFindUnique.mockResolvedValue(null); // no existing admin
    mockCreate.mockResolvedValue({ id: 1 });
    await runSeedAdmin();
    expect(mockCreate).toHaveBeenCalledTimes(1);
    // Verify tokenVersion starts at 0.
    const createArgs = mockCreate.mock.calls[0][0];
    expect(createArgs.data.tokenVersion).toBe(0);
  });

  it("second call is idempotent (existing admin → no create)", async () => {
    process.env.ADMIN_EMAIL = "real-admin@example.com";
    process.env.ADMIN_PASSWORD = "correct-horse-battery-9";
    mockFindUnique.mockResolvedValue({ id: 1 }); // existing admin
    await runSeedAdmin();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("existing admin password is NEVER overwritten from env", async () => {
    process.env.ADMIN_EMAIL = "real-admin@example.com";
    process.env.ADMIN_PASSWORD = "fresh-stable-opal-44";
    mockFindUnique.mockResolvedValue({ id: 1 }); // existing admin
    await runSeedAdmin();
    expect(mockCreate).not.toHaveBeenCalled(); // no create
    // No update either — the mock DB only has create + findUnique.
  });
});

// ---- Login ordering: seedAdmin runs AFTER validation + rate limiting ------

describe("admin login ordering — seedAdmin runs after validation + rate limiting", () => {
  function read(rel: string): string {
    return readFileSync(resolve(ROOT, rel), "utf-8");
  }

  it("seedAdmin is called AFTER parseBody (not before)", () => {
    const src = read("src/app/api/admin/login/route.ts");
    const parseBodyIdx = src.indexOf("parseBody");
    const seedAdminIdx = src.indexOf("await seedAdmin()");
    expect(parseBodyIdx).toBeGreaterThan(-1);
    expect(seedAdminIdx).toBeGreaterThan(-1);
    expect(parseBodyIdx).toBeLessThan(seedAdminIdx);
  });

  it("seedAdmin is called AFTER checkAdminLoginRateLimit (not before)", () => {
    const src = read("src/app/api/admin/login/route.ts");
    const rateLimitIdx = src.indexOf("checkAdminLoginRateLimit");
    const seedAdminIdx = src.indexOf("await seedAdmin()");
    expect(rateLimitIdx).toBeGreaterThan(-1);
    expect(seedAdminIdx).toBeGreaterThan(-1);
    expect(rateLimitIdx).toBeLessThan(seedAdminIdx);
  });

  it("seedAdmin is called BEFORE signInAdmin (credential verification)", () => {
    const src = read("src/app/api/admin/login/route.ts");
    const seedAdminIdx = src.indexOf("await seedAdmin()");
    const signInIdx = src.indexOf("await signInAdmin");
    expect(seedAdminIdx).toBeGreaterThan(-1);
    expect(signInIdx).toBeGreaterThan(-1);
    expect(seedAdminIdx).toBeLessThan(signInIdx);
  });

  it("verify-build-config.sh guards against placeholder admin credentials", () => {
    const src = read("scripts/verify-build-config.sh");
    expect(src).toMatch(/admin@nixify\.dev/);
    expect(src).toMatch(/change-this-strong-password/);
  });
});

// ---- Executable login-route ordering tests (mocked dependencies) -----------
//
// These tests execute the REAL POST handler from
// src/app/api/admin/login/route.ts with mocked seedAdmin, signInAdmin,
// rateLimit, and parseBody — proving the actual execution order, not just
// source text ordering.

describe("admin login route — executable ordering with mocked dependencies", () => {
  const callOrder: string[] = [];
  const mockSeedAdmin = vi.fn(async () => { callOrder.push("seedAdmin"); });
  const mockSignInAdmin = vi.fn(async () => { callOrder.push("signInAdmin"); return true; });
  const mockRateLimit = vi.fn(async () => { callOrder.push("rateLimit"); return { allowed: true, count: 1, limit: 10, retryAfterSeconds: 0 }; });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mockParseBody = vi.fn(async (..._args: any[]) => { callOrder.push("parseBody"); return [{ email: "admin@example.com", password: "pass" }, null]; });

  beforeEach(() => {
    vi.resetModules();
    callOrder.length = 0;
    mockSeedAdmin.mockReset();
    mockSignInAdmin.mockReset();
    mockRateLimit.mockReset();
    mockParseBody.mockReset();
    // Re-apply default mocks.
    mockSeedAdmin.mockImplementation(async () => { callOrder.push("seedAdmin"); });
    mockSignInAdmin.mockImplementation(async () => { callOrder.push("signInAdmin"); return true; });
    mockRateLimit.mockImplementation(async () => { callOrder.push("rateLimit"); return { allowed: true, count: 1, limit: 10, retryAfterSeconds: 0 }; });
    mockParseBody.mockImplementation(async () => { callOrder.push("parseBody"); return [{ email: "admin@example.com", password: "pass" }, null]; });

    vi.doMock("@/lib/auth/admin", () => ({
      signInAdmin: (...args: any[]) => (mockSignInAdmin as any)(...args),
      seedAdmin: (...args: any[]) => (mockSeedAdmin as any)(...args),
    }));
    vi.doMock("@/lib/ratelimit", () => ({
      rateLimit: (...args: any[]) => (mockRateLimit as any)(...args),
    }));
    vi.doMock("@/lib/http", () => ({
      parseBody: (...args: any[]) => (mockParseBody as any)(...args),
    }));
    vi.doMock("@/lib/security", () => ({
      getClientIp: () => "127.0.0.1",
    }));
    // Suppress logger output during tests.
    vi.doMock("@/lib/logger", () => ({
      logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    }));
    vi.doMock("@/lib/log-sanitizer", () => ({
      safeErrorRep: vi.fn(() => ({ name: "Error", diagnostic: "error" })),
    }));
  });

  afterEach(() => {
    vi.doUnmock("@/lib/auth/admin");
    vi.doUnmock("@/lib/ratelimit");
    vi.doUnmock("@/lib/http");
    vi.doUnmock("@/lib/security");
    vi.doUnmock("@/lib/logger");
    vi.doUnmock("@/lib/log-sanitizer");
  });

  async function executeRoute() {
    const mod = await import("@/app/api/admin/login/route");
    const req = new Request("http://localhost/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "admin@example.com", password: "pass" }),
    });
    return mod.POST(req);
  }

  it("malformed request body → validation error, seedAdmin NOT invoked, signInAdmin NOT invoked", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockParseBody.mockImplementation(async (..._args: any[]) => {
      callOrder.push("parseBody");
      return [null, new Response(JSON.stringify({ error: { code: "validation_failed" } }), { status: 400 })] as any;
    });
    const res = await executeRoute();
    expect(res.status).toBe(400);
    expect(callOrder).not.toContain("seedAdmin");
    expect(callOrder).not.toContain("signInAdmin");
    expect(callOrder).not.toContain("rateLimit");
  });

  it("IP-throttled request → 429 + Retry-After, seedAdmin NOT invoked, signInAdmin NOT invoked", async () => {
    mockRateLimit.mockImplementation(async () => {
      callOrder.push("rateLimit");
      return { allowed: false, count: 11, limit: 10, retryAfterSeconds: 60 };
    });
    const res = await executeRoute();
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeTruthy();
    expect(callOrder).not.toContain("seedAdmin");
    expect(callOrder).not.toContain("signInAdmin");
  });

  it("identifier-throttled request → 429, seedAdmin NOT invoked, signInAdmin NOT invoked", async () => {
    // First call (per-IP) passes, second call (per-email) fails.
    let first = true;
    mockRateLimit.mockImplementation(async () => {
      callOrder.push("rateLimit");
      if (first) { first = false; return { allowed: true, count: 1, limit: 10, retryAfterSeconds: 0 }; }
      return { allowed: false, count: 11, limit: 10, retryAfterSeconds: 60 };
    });
    const res = await executeRoute();
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeTruthy();
    expect(callOrder).not.toContain("seedAdmin");
    expect(callOrder).not.toContain("signInAdmin");
  });

  it("allowed request → parseBody → rateLimit (per-IP) → rateLimit (per-email) → seedAdmin → signInAdmin (correct order)", async () => {
    const res = await executeRoute();
    expect(res.status).toBe(200);
    // The order: parseBody first, then rateLimit (per-IP), then rateLimit
    // (per-email), then seedAdmin, then signInAdmin.
    expect(callOrder).toEqual(["parseBody", "rateLimit", "rateLimit", "seedAdmin", "signInAdmin"]);
  });
});
