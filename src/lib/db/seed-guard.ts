/**
 * Fail-closed seed guard (strict recheck item 2 — security criticals).
 *
 * `prisma/seed.ts` MUST refuse to seed unless the admin bootstrap credentials
 * are explicitly provided, non-placeholder, and strong. There is NO default
 * admin (the old `admin@mailguard.local / admin1234` default created a
 * publicly-known credential in every database that ran `prisma db seed`).
 *
 * The guard also refuses to seed in production/preview runtimes unless the
 * operator sets ALLOW_PRODUCTION_SEED=true — seeding is a local/CI bootstrap
 * operation.
 *
 * This module is the CANONICAL guard (imported by prisma/seed.ts via a
 * relative path so BOTH invocation paths — `npm run seed` and
 * `prisma db seed` / the package.json `prisma.seed` config — run through the
 * same in-file checks; the guard cannot be bypassed by choosing a different
 * runner because it lives inside the seeded script itself).
 *
 * Pure functions only — no DB, no env access beyond what callers pass in —
 * so the matrix is fully unit-testable.
 */

/** Known placeholder emails that must never seed an admin. */
export const PLACEHOLDER_ADMIN_EMAILS: readonly string[] = [
  "admin@mailguard.local",
  "admin@nixify.dev",
  "admin@example.com",
  "admin@localhost",
  "user@example.com",
  "test@example.com",
  "admin@admin.com",
];

/** Common/weak admin passwords that must never seed an admin. */
export const WEAK_ADMIN_PASSWORDS: readonly string[] = [
  "admin1234",
  "admin123",
  "password",
  "password123",
  "password1234",
  "changeme",
  "change-me",
  "change_me",
  "12345678",
  "123456789",
  "1234567890",
  "qwerty123",
  "letmein123",
  "welcome123",
  "secret123",
  "admin@123",
  "administrator",
];

/** Common base words — a password CONTAINING one is dictionary-guessable
 *  regardless of trailing digits ("password12345", "admin2024x"). */
export const WEAK_PASSWORD_BASE_WORDS: readonly string[] = [
  "password",
  "passwd",
  "admin",
  "qwerty",
  "letmein",
  "welcome",
  "secret",
  "nixify",
  "mailguard",
  "iloveyou",
  "dragon",
  "monkey",
  "sunshine",
  "princess",
  "football",
  "baseball",
  "master",
];

export const MIN_ADMIN_PASSWORD_LENGTH = 12;

export type SeedGuardResult =
  | { ok: true }
  | { ok: false; code: string; message: string };

/**
 * True when the runtime context is a production or preview deployment.
 *
 * FAIL-CLOSED (deep-audit M-Auth-2): the ONLY non-production contexts are an
 * EXPLICIT NODE_ENV of "development" or "test". Anything else — including a
 * self-hosted server with NODE_ENV unset — is production, so seeding a
 * default-credential admin there fails closed.
 */
export function isProductionSeedContext(env: {
  NODE_ENV?: string;
  VERCEL_ENV?: string;
}): boolean {
  // VERCEL platform context wins FIRST: a preview/production deployment must
  // never be seedable, even if its build ran with NODE_ENV unset/development.
  const v = (env.VERCEL_ENV ?? "").trim().toLowerCase();
  if (v === "production" || v === "preview") return true;
  const nodeEnv = (env.NODE_ENV ?? "").trim().toLowerCase();
  if (nodeEnv === "development" || nodeEnv === "test") return false;
  if (nodeEnv === "production") return true;
  // Unknown/missing runtime context → assume production (fail closed).
  return true;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Validate the FULL seed preconditions: runtime context + admin credentials.
 * Fail closed — every rejection includes a bounded, non-enumerating message
 * safe to print to the operator console (never echoes the password).
 */
export function validateSeedPreconditions(env: {
  NODE_ENV?: string;
  VERCEL_ENV?: string;
  ALLOW_PRODUCTION_SEED?: string;
  ADMIN_EMAIL?: string;
  ADMIN_PASSWORD?: string;
}): SeedGuardResult {
  // 1. Runtime gate — production/preview must be explicit.
  if (isProductionSeedContext(env)) {
    if (env.ALLOW_PRODUCTION_SEED !== "true") {
      return {
        ok: false,
        code: "seed_refused_production",
        message:
          "Refusing to seed: production/preview runtime detected. Seeding is a " +
          "local/CI bootstrap operation. To seed a production/preview database " +
          "deliberately, set ALLOW_PRODUCTION_SEED=true alongside strong " +
          "ADMIN_EMAIL/ADMIN_PASSWORD values.",
      };
    }
  }

  // 2. Credentials must be EXPLICITLY provided — no defaults, ever.
  const email = (env.ADMIN_EMAIL ?? "").trim();
  const password = env.ADMIN_PASSWORD ?? "";
  if (!email || !password) {
    return {
      ok: false,
      code: "seed_refused_missing_credentials",
      message:
        "Refusing to seed: ADMIN_EMAIL and ADMIN_PASSWORD must both be set " +
        "explicitly. No default admin is ever created. The admin bootstrap in " +
        "src/lib/auth/admin.ts requires the same variables.",
    };
  }

  // 3. Email shape + placeholder rejection.
  if (!EMAIL_RE.test(email) || email.length > 254) {
    return {
      ok: false,
      code: "seed_refused_invalid_email",
      message: "Refusing to seed: ADMIN_EMAIL is not a valid email address.",
    };
  }
  if (PLACEHOLDER_ADMIN_EMAILS.includes(email.toLowerCase())) {
    return {
      ok: false,
      code: "seed_refused_placeholder_email",
      message:
        "Refusing to seed: ADMIN_EMAIL is a known placeholder value. Use a " +
        "real operator address.",
    };
  }

  // 4. Password strength — fail closed.
  const weak = validateAdminPasswordStrength(email, password);
  if (!weak.ok) return weak;

  return { ok: true };
}

/** Password-only strength check (also used directly by tests). */
export function validateAdminPasswordStrength(
  email: string,
  password: string,
): SeedGuardResult {
  if (password.length < MIN_ADMIN_PASSWORD_LENGTH) {
    return {
      ok: false,
      code: "seed_refused_weak_password",
      message: `Refusing to seed: ADMIN_PASSWORD must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters.`,
    };
  }
  const lower = password.toLowerCase();
  if (WEAK_ADMIN_PASSWORDS.includes(lower)) {
    return {
      ok: false,
      code: "seed_refused_weak_password",
      message:
        "Refusing to seed: ADMIN_PASSWORD is a commonly-used password.",
    };
  }
  if (!/[a-z]/i.test(password) || !/[0-9]/.test(password)) {
    return {
      ok: false,
      code: "seed_refused_weak_password",
      message:
        "Refusing to seed: ADMIN_PASSWORD must mix letters and digits.",
    };
  }
  // The password must not contain the email's local part (or the reverse).
  const localPart = email.split("@")[0]?.toLowerCase() ?? "";
  if (localPart.length >= 3) {
    if (lower.includes(localPart) || localPart.includes(lower)) {
      return {
        ok: false,
        code: "seed_refused_weak_password",
        message:
          "Refusing to seed: ADMIN_PASSWORD must not be derived from the admin email.",
      };
    }
  }
  // Low-entropy shapes: a long single-character run ("aaaaaaaaaaaa1") or a
  // password built entirely from one repeated character.
  if (/^(.)\1+$/.test(password) || /(.)\1{7,}/.test(password)) {
    return {
      ok: false,
      code: "seed_refused_weak_password",
      message: "Refusing to seed: ADMIN_PASSWORD is too predictable.",
    };
  }
  // Dictionary base words — "password12345" etc. stay guessable no matter
  // what digits are appended.
  if (WEAK_PASSWORD_BASE_WORDS.some((w) => lower.includes(w))) {
    return {
      ok: false,
      code: "seed_refused_weak_password",
      message: "Refusing to seed: ADMIN_PASSWORD is a commonly-used password.",
    };
  }
  return { ok: true };
}
