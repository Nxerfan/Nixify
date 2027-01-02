/**
 * Unit tests for scripts/migrate-production.mjs — NO database is contacted.
 *
 * Covers the two safety-critical behaviors required by the production
 * deployment contract:
 *   1. VERCEL_ENV gating — ONLY Vercel production builds migrate;
 *      local/CI/preview builds are strict no-ops.
 *   2. Pooled → direct connection-string derivation (Neon, Supabase) and
 *      the fail-closed production behavior when DATABASE_URL is missing.
 *
 * Also guards the build wiring (package.json `build` script, vercel.json
 * `buildCommand`) so a regression cannot silently remove build-time
 * migrations from the production pipeline.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  deriveDirectDatabaseUrl,
  redactConnectionDetails,
  resolveMigrationPlan,
  shouldRunMigrations,
} from "./migrate-production.mjs";

// ─── 1. VERCEL_ENV gating ────────────────────────────────────────────────────

describe("shouldRunMigrations — VERCEL_ENV gating", () => {
  it("runs ONLY when VERCEL_ENV is exactly 'production'", () => {
    expect.hasAssertions();
    expect(shouldRunMigrations({ VERCEL_ENV: "production" })).toBe(true);
  });

  it("does not run for Vercel preview builds", () => {
    expect.hasAssertions();
    expect(shouldRunMigrations({ VERCEL_ENV: "preview" })).toBe(false);
  });

  it("does not run for Vercel development builds", () => {
    expect.hasAssertions();
    expect(shouldRunMigrations({ VERCEL_ENV: "development" })).toBe(false);
  });

  it("does not run when VERCEL_ENV is unset (local builds, GitHub Actions CI)", () => {
    expect.hasAssertions();
    expect(shouldRunMigrations({})).toBe(false);
    expect(shouldRunMigrations({ VERCEL_ENV: undefined })).toBe(false);
  });

  it("does not run for case-variant or arbitrary values (exact match only)", () => {
    expect.hasAssertions();
    expect(shouldRunMigrations({ VERCEL_ENV: "Production" })).toBe(false);
    expect(shouldRunMigrations({ VERCEL_ENV: "production " })).toBe(false);
    expect(shouldRunMigrations({ VERCEL_ENV: "staging" })).toBe(false);
  });

  it("gates even when a real pooled DATABASE_URL is present (preview/CI never migrate)", () => {
    expect.hasAssertions();
    expect(
      resolveMigrationPlan({
        VERCEL_ENV: "preview",
        DATABASE_URL: "postgresql://user:secret@ep-abc-pooler.eu-central-1.aws.neon.tech/db",
      }).action,
    ).toBe("skip");
  });
});

// ─── 2. Fail-closed production behavior ──────────────────────────────────────

describe("resolveMigrationPlan — fail closed in production", () => {
  it("fails closed when DATABASE_URL is missing in a Vercel production build", () => {
    expect.hasAssertions();
    const plan = resolveMigrationPlan({ VERCEL_ENV: "production" });
    expect(plan.action).toBe("fail");
    expect(plan.url).toBeUndefined(); // never carries a URL when failing
  });

  it("fails closed when DATABASE_URL is an empty string", () => {
    expect.hasAssertions();
    expect(resolveMigrationPlan({ VERCEL_ENV: "production", DATABASE_URL: "" }).action).toBe("fail");
  });

  it("fails closed when DATABASE_URL is only whitespace", () => {
    expect.hasAssertions();
    expect(resolveMigrationPlan({ VERCEL_ENV: "production", DATABASE_URL: "   " }).action).toBe("fail");
  });

  it("runs with a derived direct URL for a Neon pooled production DATABASE_URL", () => {
    expect.hasAssertions();
    const plan = resolveMigrationPlan({
      VERCEL_ENV: "production",
      DATABASE_URL: "postgresql://user:secret@ep-abc-pooler.eu-central-1.aws.neon.tech/appdb",
    });
    expect(plan.action).toBe("run");
    expect(plan.changed).toBe(true);
    expect(plan.url).toBe("postgresql://user:secret@ep-abc.eu-central-1.aws.neon.tech/appdb");
  });

  it("keeps a password containing '@' on a non-pooled host COMPLETELY as-is", () => {
    expect.hasAssertions();
    // The WHATWG parser treats the LAST '@' as the authority separator, so
    // this parses fine — no pooler pattern means the raw string is returned
    // byte-for-byte (no re-encoding of the user's password).
    const raw = "postgresql://user:p@ss!@host/db";
    const plan = resolveMigrationPlan({
      VERCEL_ENV: "production",
      DATABASE_URL: raw,
    });
    expect(plan.action).toBe("run");
    expect(plan.url).toBe(raw);
    expect(plan.changed).toBe(false);
    expect(plan.note).toBe("no-known-pooled-host");
  });

  it("uses a URL the parser rejects AS-IS and lets prisma be the fail-closed enforcer", () => {
    expect.hasAssertions();
    // Port 70000 is rejected by the WHATWG parser; Prisma's own parser is
    // more lenient, so the runner must still attempt the string rather than
    // skip or crash.
    const raw = "postgresql://user:pass@host:70000/db";
    const plan = resolveMigrationPlan({
      VERCEL_ENV: "production",
      DATABASE_URL: raw,
    });
    expect(plan.action).toBe("run");
    expect(plan.url).toBe(raw);
    expect(plan.changed).toBe(false);
    expect(plan.note).toBe("unparseable-used-as-is");
  });

  it("passes a non-postgres URL through as-is (prisma rejects it, build fails closed)", () => {
    expect.hasAssertions();
    const plan = resolveMigrationPlan({
      VERCEL_ENV: "production",
      DATABASE_URL: "file:./test.db",
    });
    expect(plan.action).toBe("run");
    expect(plan.url).toBe("file:./test.db");
  });
});

// ─── 3. Pooled → direct derivation — Neon ────────────────────────────────────

describe("deriveDirectDatabaseUrl — Neon", () => {
  it("strips the '-pooler' host suffix and preserves user, password, db, and query params", () => {
    expect.hasAssertions();
    const derived = deriveDirectDatabaseUrl(
      "postgresql://user:p%40ss@ep-abc123-pooler.eu-central-1.aws.neon.tech/appdb?sslmode=require",
    );
    expect(derived.changed).toBe(true);
    expect(derived.note).toBe("neon-pooled-to-direct");
    expect(derived.url).toBe(
      "postgresql://user:p%40ss@ep-abc123.eu-central-1.aws.neon.tech/appdb?sslmode=require",
    );
  });

  it("handles .neon.build pooled domains", () => {
    expect.hasAssertions();
    const derived = deriveDirectDatabaseUrl(
      "postgres://u:pw@ep-old-pooler.eu-west-2.aws.neon.build/db",
    );
    expect(derived.changed).toBe(true);
    expect(derived.url).toBe("postgres://u:pw@ep-old.eu-west-2.aws.neon.build/db");
  });

  it("only strips the '-pooler' label suffix, not endpoints that merely contain 'pooler'", () => {
    expect.hasAssertions();
    const derived = deriveDirectDatabaseUrl(
      "postgresql://u:pw@ep-pooler-team-pooler.eu-central-1.aws.neon.tech/db",
    );
    expect(derived.url).toBe("postgresql://u:pw@ep-pooler-team.eu-central-1.aws.neon.tech/db");
  });

  it("leaves a Neon DIRECT string unchanged", () => {
    expect.hasAssertions();
    const direct = "postgresql://u:pw@ep-abc123.eu-central-1.aws.neon.tech/appdb";
    const derived = deriveDirectDatabaseUrl(direct);
    expect(derived.changed).toBe(false);
    expect(derived.url).toBe(direct);
  });

  it("does NOT touch '-pooler' hosts on non-Neon domains (unknown provider)", () => {
    expect.hasAssertions();
    const unknown = "postgresql://u:pw@ep-abc-pooler.example.com/db";
    const derived = deriveDirectDatabaseUrl(unknown);
    expect(derived.changed).toBe(false);
    expect(derived.url).toBe(unknown);
  });
});

// ─── 4. Pooled → direct derivation — Supabase ────────────────────────────────

describe("deriveDirectDatabaseUrl — Supabase", () => {
  it("db.<ref>.pooler.supabase.com (transaction pooler): de-pools host, 6543→5432, postgres.<ref>→postgres", () => {
    expect.hasAssertions();
    const derived = deriveDirectDatabaseUrl(
      "postgresql://postgres.abcdefghij:secret@db.abcdefghij.pooler.supabase.com:6543/postgres",
    );
    expect(derived.changed).toBe(true);
    expect(derived.note).toBe("supabase-pooled-to-direct");
    expect(derived.url).toBe(
      "postgresql://postgres:secret@db.abcdefghij.supabase.com:5432/postgres",
    );
  });

  it("db.<ref>.pooler.supabase.com (session pooler, port 5432): de-pools host, keeps 5432", () => {
    expect.hasAssertions();
    const derived = deriveDirectDatabaseUrl(
      "postgresql://postgres.abcdefghij:secret@db.abcdefghij.pooler.supabase.com:5432/postgres",
    );
    expect(derived.url).toBe(
      "postgresql://postgres:secret@db.abcdefghij.supabase.com:5432/postgres",
    );
  });

  it("shared regional pooler: host becomes db.<ref>.supabase.com with the ref taken from the username", () => {
    expect.hasAssertions();
    const derived = deriveDirectDatabaseUrl(
      "postgresql://postgres.abcdefghij:secret@aws-0-eu-central-1.pooler.supabase.com:6543/postgres",
    );
    expect(derived.changed).toBe(true);
    expect(derived.url).toBe(
      "postgresql://postgres:secret@db.abcdefghij.supabase.com:5432/postgres",
    );
  });

  it("shared regional pooler WITHOUT a postgres.<ref> username is left as-is (not trivially derivable)", () => {
    expect.hasAssertions();
    const notDerivable =
      "postgresql://service_role:secret@aws-0-eu-central-1.pooler.supabase.com:6543/postgres";
    const derived = deriveDirectDatabaseUrl(notDerivable);
    expect(derived.changed).toBe(false);
    expect(derived.url).toBe(notDerivable);
  });

  it("preserves database name and query params on a Supabase transform", () => {
    expect.hasAssertions();
    const derived = deriveDirectDatabaseUrl(
      "postgresql://postgres.abcdefghij:secret@db.abcdefghij.pooler.supabase.com:6543/otherdb?pgbouncer=false",
    );
    expect(derived.url).toBe(
      "postgresql://postgres:secret@db.abcdefghij.supabase.com:5432/otherdb?pgbouncer=false",
    );
  });
});

// ─── 5. Derivation input validation ──────────────────────────────────────────

describe("deriveDirectDatabaseUrl — invalid inputs", () => {
  it("throws a credential-free error for a non-URL string", () => {
    expect.hasAssertions();
    expect(() => deriveDirectDatabaseUrl("not a url")).toThrow(
      "DATABASE_URL is not a valid URL",
    );
  });

  it("throws a credential-free error for a non-postgres scheme", () => {
    expect.hasAssertions();
    expect(() => deriveDirectDatabaseUrl("https://user:pass@example.com/db")).toThrow(
      "DATABASE_URL is not a postgresql connection string",
    );
    expect(() => deriveDirectDatabaseUrl("mysql://user:pass@example.com/db")).toThrow(
      "DATABASE_URL is not a postgresql connection string",
    );
  });
});

// ─── 6. Secret redaction of child-process output ─────────────────────────────

describe("redactConnectionDetails — never leak secrets", () => {
  it("redacts full connection strings (both postgres schemes)", () => {
    expect.hasAssertions();
    const out = redactConnectionDetails(
      "connecting to postgres://user:secret@ep-abc-pooler.eu-central-1.aws.neon.tech/db failed",
    );
    expect(out).not.toContain("secret");
    expect(out).not.toContain("ep-abc-pooler");
    expect(out).toContain("postgresql://[REDACTED]");
  });

  it("redacts the known hostnames Prisma error messages may include", () => {
    expect.hasAssertions();
    const out = redactConnectionDetails(
      "Error: P1001: Can't reach database server at `ep-abc.eu-central-1.aws.neon.tech:5432` after 5 attempts",
      ["ep-abc.eu-central-1.aws.neon.tech"],
    );
    expect(out).not.toContain("ep-abc");
    expect(out).toContain("[REDACTED-HOST]");
  });

  it("redacts both the pooled and the derived-direct hostname when both are supplied", () => {
    expect.hasAssertions();
    const out = redactConnectionDetails(
      "pooled host ep-abc-pooler.eu-central-1.aws.neon.tech, direct host ep-abc.eu-central-1.aws.neon.tech",
      ["ep-abc-pooler.eu-central-1.aws.neon.tech", "ep-abc.eu-central-1.aws.neon.tech"],
    );
    expect(out).not.toContain("ep-abc");
    expect(out).toContain("[REDACTED-HOST]");
  });

  it("leaves ordinary migration output untouched", () => {
    expect.hasAssertions();
    const normal = "3 migrations found. Applying migration `20260101000000_init`.";
    expect(redactConnectionDetails(normal, [])).toBe(normal);
  });
});

// ─── 7. Build wiring regression guard ────────────────────────────────────────

describe("build wiring — production migrations must stay wired into the build", () => {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));

  const readJson = (relativePath) =>
    JSON.parse(readFileSync(`${repoRoot}/${relativePath}`, "utf8"));

  it("package.json 'build' runs scripts/migrate-production.mjs BEFORE next build", () => {
    expect.hasAssertions();
    const build = readJson("package.json").scripts.build;
    const migrateAt = build.indexOf("node scripts/migrate-production.mjs");
    const nextAt = build.indexOf("next build");
    expect(migrateAt).toBeGreaterThanOrEqual(0);
    expect(nextAt).toBeGreaterThan(migrateAt);
  });

  it("vercel.json pins buildCommand to the npm build script (authoritative on Vercel)", () => {
    expect.hasAssertions();
    expect(readJson("vercel.json").buildCommand).toBe("npm run build");
  });

  // RE-AUDIT ROUND-2 CORRECTION (old assertion encoded the defect): crons for
  // the import process/purge paths are now REQUIRED in vercel.json (staged
  // import PII previously had no scheduler); buildCommand stays the ONLY
  // other key.
  it("vercel.json contains buildCommand + the DAILY purge cron (nothing else)", () => {
    // CORRECTION (round 2 CI): the every-2-minute process cron rejected every
    // deployment on the Hobby plan's daily-only cron limits; the imports
    // drain rides /api/internal/jobs/process instead.
    expect.hasAssertions();
    const vj = readJson("vercel.json");
    expect(Object.keys(vj).sort()).toEqual(["buildCommand", "crons"]);
    expect(vj.buildCommand).toBe("npm run build");
    expect(vj.crons).toHaveLength(1);
    expect(vj.crons[0].schedule).toBe("0 3 * * *");
  });
});
