import { describe, it, expect } from "vitest";
import {
  validateSeedPreconditions,
  validateAdminPasswordStrength,
  isProductionSeedContext,
  PLACEHOLDER_ADMIN_EMAILS,
  WEAK_ADMIN_PASSWORDS,
  MIN_ADMIN_PASSWORD_LENGTH,
} from "@/lib/db/seed-guard";

/**
 * Fail-closed seed guard (strict recheck item 2).
 *
 * The OLD prisma/seed.ts silently defaulted to `admin@mailguard.local /
 * admin1234` — a publicly-known credential in any database that ran the seed.
 * The new contract:
 *   - no credentials → refuse
 *   - placeholder email/password → refuse
 *   - weak password (< 12 chars, common, single class, derived from email) → refuse
 *   - production/preview runtime → refuse unless ALLOW_PRODUCTION_SEED=true
 */

const STRONG_PASSWORD = "correct-horse-battery-9";
const OPERATOR_EMAIL = "owner@nixify.ir";

function env(overrides: Record<string, string | undefined> = {}) {
  return {
    NODE_ENV: "development",
    ADMIN_EMAIL: OPERATOR_EMAIL,
    ADMIN_PASSWORD: STRONG_PASSWORD,
    ...overrides,
  };
}

describe("isProductionSeedContext", () => {
  it("treats NODE_ENV=production as production", () => {
    expect(isProductionSeedContext({ NODE_ENV: "production" })).toBe(true);
  });

  it("treats VERCEL_ENV=production and =preview as production (independent of NODE_ENV)", () => {
    expect(isProductionSeedContext({ NODE_ENV: "development", VERCEL_ENV: "production" })).toBe(true);
    expect(isProductionSeedContext({ NODE_ENV: "development", VERCEL_ENV: "preview" })).toBe(true);
    expect(isProductionSeedContext({ NODE_ENV: undefined, VERCEL_ENV: "PREVIEW" })).toBe(true);
  });

  it("local development is not production", () => {
    expect(isProductionSeedContext({ NODE_ENV: "development" })).toBe(false);
    expect(isProductionSeedContext({ NODE_ENV: "test" })).toBe(false);
  });

  it("M-Auth-2 fail-closed: unknown runtime context is production (a self-hosted server with NODE_ENV unset must not be seedable)", () => {
    // The pre-M-Auth-2 contract returned false for {} — the deep-audit fix
    // deliberately inverts it: ONLY an explicit "development"/"test" is
    // non-production; anything unknown/missing fails closed.
    expect(isProductionSeedContext({})).toBe(true);
    expect(isProductionSeedContext({ VERCEL_ENV: "" })).toBe(true);
    expect(isProductionSeedContext({ NODE_ENV: "staging" })).toBe(true);
  });
});

describe("validateSeedPreconditions (credentials)", () => {
  it("accepts explicit strong credentials in a local runtime", () => {
    expect(validateSeedPreconditions(env())).toEqual({ ok: true });
  });

  it("refuses when credentials are missing entirely (no defaults, ever)", () => {
    const r = validateSeedPreconditions({ NODE_ENV: "development" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("seed_refused_missing_credentials");
      expect(r.message).not.toContain(STRONG_PASSWORD);
    }
  });

  it("refuses an empty-string email or password", () => {
    expect(validateSeedPreconditions(env({ ADMIN_EMAIL: "  " })).ok).toBe(false);
    expect(validateSeedPreconditions(env({ ADMIN_PASSWORD: "" })).ok).toBe(false);
  });

  it("refuses every known placeholder email", () => {
    for (const email of PLACEHOLDER_ADMIN_EMAILS) {
      const r = validateSeedPreconditions(env({ ADMIN_EMAIL: email }));
      expect(r.ok, `placeholder email must be refused: ${email}`).toBe(false);
    }
  });

  it("refuses an invalid email shape", () => {
    expect(validateSeedPreconditions(env({ ADMIN_EMAIL: "not-an-email" })).ok).toBe(false);
    expect(validateSeedPreconditions(env({ ADMIN_EMAIL: "a@b" })).ok).toBe(false);
  });

  it("refuses the historical default pair admin@mailguard.local/admin1234", () => {
    const r = validateSeedPreconditions({
      NODE_ENV: "development",
      ADMIN_EMAIL: "admin@mailguard.local",
      ADMIN_PASSWORD: "admin1234",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("seed_refused_placeholder_email");
  });
});

describe("validateAdminPasswordStrength", () => {
  it("accepts a long mixed-class password", () => {
    expect(validateAdminPasswordStrength(OPERATOR_EMAIL, STRONG_PASSWORD)).toEqual({ ok: true });
  });

  it(`refuses passwords shorter than ${MIN_ADMIN_PASSWORD_LENGTH} chars`, () => {
    expect(validateAdminPasswordStrength(OPERATOR_EMAIL, "a1b2c3d4e5").ok).toBe(false); // 10
    expect(validateAdminPasswordStrength(OPERATOR_EMAIL, "a1b2c3d4e5f").ok).toBe(false); // 11
    expect(validateAdminPasswordStrength(OPERATOR_EMAIL, "a1b2c3d4e5f6").ok).toBe(true); // 12
  });

  it("refuses every commonly-used password regardless of length", () => {
    for (const pw of WEAK_ADMIN_PASSWORDS) {
      const r = validateAdminPasswordStrength(OPERATOR_EMAIL, pw);
      expect(r.ok, `common password must be refused: ${pw}`).toBe(false);
    }
    // even a padded variant of a common password shape stays refused by length
    expect(validateAdminPasswordStrength(OPERATOR_EMAIL, "password12345").ok).toBe(false);
  });

  it("refuses single-class passwords (letters only / digits only)", () => {
    expect(validateAdminPasswordStrength(OPERATOR_EMAIL, "onlylettershere").ok).toBe(false);
    expect(validateAdminPasswordStrength(OPERATOR_EMAIL, "12345678901234").ok).toBe(false);
  });

  it("refuses passwords derived from the admin email (both directions)", () => {
    expect(validateAdminPasswordStrength("owner@nixify.ir", "owner2024x9").ok).toBe(false);
  });

  it("refuses a single repeated character run", () => {
    expect(validateAdminPasswordStrength(OPERATOR_EMAIL, "aaaaaaaaaaaa1").ok).toBe(false);
  });

  it("messages never leak the password value", () => {
    const r = validateAdminPasswordStrength(OPERATOR_EMAIL, "super-secret-99");
    if (!r.ok) expect(r.message).not.toContain("super-secret-99");
  });
});

describe("validateSeedPreconditions (production gate)", () => {
  it("refuses NODE_ENV=production even with strong credentials", () => {
    const r = validateSeedPreconditions(env({ NODE_ENV: "production" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("seed_refused_production");
  });

  it("refuses VERCEL_ENV=preview even when NODE_ENV is not production", () => {
    const r = validateSeedPreconditions(env({ NODE_ENV: "development", VERCEL_ENV: "preview" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("seed_refused_production");
  });

  it("ALLOW_PRODUCTION_SEED=true is the only explicit override", () => {
    expect(
      validateSeedPreconditions(
        env({ NODE_ENV: "production", ALLOW_PRODUCTION_SEED: "true" }),
      ),
    ).toEqual({ ok: true });
    // truthy-looking but not exactly "true" still refuses
    expect(
      validateSeedPreconditions(
        env({ NODE_ENV: "production", ALLOW_PRODUCTION_SEED: "1" }),
      ).ok,
    ).toBe(false);
    expect(
      validateSeedPreconditions(
        env({ NODE_ENV: "production", ALLOW_PRODUCTION_SEED: "TRUE" }),
      ).ok,
    ).toBe(false);
  });

  it("the production override does NOT relax credential strength", () => {
    const r = validateSeedPreconditions(
      env({ NODE_ENV: "production", ALLOW_PRODUCTION_SEED: "true", ADMIN_PASSWORD: "admin1234" }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("seed_refused_weak_password");
  });
});
