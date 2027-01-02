#!/usr/bin/env node
/**
 * Nixify — production database migration runner (Vercel build-time migrations).
 *
 * Runs INSIDE the Vercel production build, immediately before `next build`
 * (wired via the package.json `build` script and pinned by the
 * `buildCommand` in vercel.json). See DEPLOY.md § "Production migrations".
 *
 * ─── Contract ───────────────────────────────────────────────────────────────
 *
 * 1. GATING — the runner is a NO-OP unless `VERCEL_ENV === "production"`.
 *    Local builds, GitHub Actions CI, and Vercel PREVIEW builds never
 *    migrate (VERCEL_ENV is only "production" for Vercel production
 *    builds). CI/preview databases are never touched.
 *
 * 2. FAIL CLOSED — in a Vercel production build, a missing/empty
 *    DATABASE_URL exits non-zero BEFORE `next build`, failing the
 *    deployment. A production build never ships with unapplied migrations
 *    and never silently falls back to another credential source.
 *
 * 3. DIRECT-CONNECTION DERIVATION — `prisma migrate deploy` (DDL) must use
 *    a DIRECT (non-pooled) connection; Neon's transaction-mode pooler is
 *    incompatible with migration DDL. The direct string is DERIVED from the
 *    pooled production DATABASE_URL (the only place it exists — a
 *    write-only Vercel secret):
 *      Neon      : `ep-xxx-pooler.<region>.aws.neon.tech`
 *                   → `ep-xxx.<region>.aws.neon.tech` (strip "-pooler")
 *      Supabase  : `db.<ref>.pooler.supabase.com`
 *                   → `db.<ref>.supabase.com`;
 *                   shared `aws-N-<region>.pooler.supabase.com` with
 *                   username `postgres.<ref>` → `db.<ref>.supabase.com`;
 *                   port 6543 (transaction pooler) → 5432 and username
 *                   `postgres.<ref>` → `postgres`.
 *    These are the only transforms performed, and only when trivially
 *    safe. Unknown pooler patterns are left AS-IS — `prisma migrate
 *    deploy` then either works (e.g. session-mode poolers) or fails the
 *    build (still fail closed; never silently skipped).
 *
 * 4. SECRET HYGIENE — the connection string, host, username, password, or
 *    any credential fragment is NEVER printed. All of this script's own
 *    log lines are fixed strings, and ALL child-process output is redacted
 *    (connection strings and known hostnames) before being echoed.
 *
 * 5. POLICY — runs `prisma migrate deploy` ONLY (never `db push`,
 *    `migrate dev`, `migrate reset`, or seeding — see
 *    docs/engineering/reliability-protocol.md §6). This deliberately
 *    complements `scripts/db-safety-guard.sh`, which refuses the
 *    development db commands when `VERCEL_ENV=production`.
 *
 * ─── Why inside the build ───────────────────────────────────────────────────
 *
 * The production DATABASE_URL exists only as a write-only Vercel secret
 * (no GitHub mirror secret exists or can be populated), so migrations must
 * run where that variable already exists. The Vercel Git integration
 * deploys every push to `main`; `.github/workflows/cd.yml` only VERIFIES
 * the resulting deployment (no GitHub secrets required).
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SCRIPT_TAG = "[migrate-production]";

/** Gate: ONLY Vercel production builds run migrations. */
export function shouldRunMigrations(env = process.env) {
  return env.VERCEL_ENV === "production";
}

/**
 * Parse a connection string and validate it is a postgres URL. Throws a
 * fixed, credential-free Error message (never includes the input).
 */
function parsePostgresUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("DATABASE_URL is not a valid URL");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("DATABASE_URL is not a postgresql connection string");
  }
  return parsed;
}

/**
 * Neon pooled host → direct host: strip the "-pooler" suffix from the host
 * label (`ep-xxx-pooler.eu-central-1.aws.neon.tech` →
 * `ep-xxx.eu-central-1.aws.neon.tech`). Only applied on Neon domains.
 * Returns the direct host, or null when the host is not a Neon pooled host.
 */
function neonDirectHost(hostname) {
  if (!/\.neon\.(tech|build)$/i.test(hostname)) return null;
  if (!/-pooler\./i.test(hostname)) return null;
  return hostname.replace(/-pooler\./i, ".");
}

/**
 * Supabase pooler host → direct host, only when trivially derivable:
 *   - `db.<ref>.pooler.supabase.com` → `db.<ref>.supabase.com`
 *   - shared `aws-N-<region>.pooler.supabase.com` with username
 *     `postgres.<ref>` → `db.<ref>.supabase.com` (the project ref lives in
 *     the username; without it the transform is not derivable).
 * Returns the direct host, or null when not a derivable Supabase pooler.
 */
function supabaseDirectHost(hostname, username) {
  if (!/\.pooler\.supabase\.com$/i.test(hostname)) return null;
  if (/^db\.[a-z0-9-]+\.pooler\.supabase\.com$/i.test(hostname)) {
    return hostname.replace(/\.pooler\.supabase\.com$/i, ".supabase.com");
  }
  const ref = /^postgres\.([a-z0-9-]+)$/i.exec(username || "");
  if (!ref) return null;
  return `db.${ref[1]}.supabase.com`;
}

/**
 * Derive the direct (non-pooled) connection string from a pooled one.
 * Returns `{ url, changed, note }` where `note` is a credential-free
 * explanation. Throws only fixed, credential-free Error messages.
 * Passwords, query parameters, and database names are preserved as-is.
 */
export function deriveDirectDatabaseUrl(rawUrl) {
  const parsed = parsePostgresUrl(rawUrl);
  const hostname = parsed.hostname;
  const username = decodeURIComponent(parsed.username || "");

  const neonHost = neonDirectHost(hostname);
  if (neonHost !== null) {
    parsed.hostname = neonHost;
    return { url: parsed.toString(), changed: true, note: "neon-pooled-to-direct" };
  }

  const supabaseHost = supabaseDirectHost(hostname, username);
  if (supabaseHost !== null) {
    parsed.hostname = supabaseHost;
    // Transaction pooler port 6543 → direct port 5432 (session port 5432 and
    // empty ports are already direct-compatible).
    if (parsed.port === "6543") parsed.port = "5432";
    // Pooled routing username `postgres.<ref>` → direct username `postgres`.
    if (/^postgres\.[a-z0-9-]+$/i.test(username)) parsed.username = "postgres";
    return { url: parsed.toString(), changed: true, note: "supabase-pooled-to-direct" };
  }

  return { url: rawUrl, changed: false, note: "no-known-pooled-host" };
}

/**
 * Resolve what the runner must do for the given environment. PURE function
 * (unit-tested without any database): reads nothing but `env`, runs nothing.
 *
 *   skip — not a Vercel production build (no-op everywhere else)
 *   fail — production build without DATABASE_URL (fail closed)
 *   run  — production build; `url` is the (possibly derived direct) string
 *          to hand to `prisma migrate deploy`. Unparseable strings are
 *          used AS-IS (`prisma` itself is the final enforcer — if they are
 *          unusable, `prisma migrate deploy` fails and the build fails).
 */
export function resolveMigrationPlan(env) {
  if (!shouldRunMigrations(env)) {
    return { action: "skip" };
  }
  const raw = env.DATABASE_URL;
  if (typeof raw !== "string" || raw.trim() === "") {
    return { action: "fail", reason: "database_url_missing" };
  }
  try {
    const derived = deriveDirectDatabaseUrl(raw);
    return { action: "run", url: derived.url, changed: derived.changed, note: derived.note };
  } catch {
    // Prisma's URL parser is more lenient than `new URL()` (e.g. passwords
    // with unencoded special characters). Use the string as-is and let
    // `prisma migrate deploy` be the fail-closed enforcer.
    return { action: "run", url: raw, changed: false, note: "unparseable-used-as-is" };
  }
}

/**
 * Redact credential material from arbitrary child-process output before it
 * is echoed: full connection strings of any scheme, plus the known
 * hostnames (pooled and derived-direct) that Prisma error messages may
 * include (e.g. P1001 "Can't reach database server at `host`").
 */
export function redactConnectionDetails(text, hosts = []) {
  let out = String(text);
  out = out.replace(/postgres(ql)?:\/\/[^\s'"`]+/gi, "postgresql://[REDACTED]");
  // Re-audit B5 — the URL regex only covers full connection strings; prisma
  // error text can name the USER alone (Supabase shared-pooler usernames
  // embed the project ref). Redact user@host fragments too.
  out = out.replace(/(?:user\s+)?[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+\.[A-Za-z]{2,}/g, "[REDACTED-USER]");
  for (const host of hosts) {
    if (!host) continue;
    out = out.split(host).join("[REDACTED-HOST]");
  }
  return out;
}

/** Collect hostnames (for redaction) from the original and derived strings. */
function redactionHosts(env, plan) {
  const hosts = [];
  for (const candidate of [env.DATABASE_URL, plan.url]) {
    if (typeof candidate !== "string" || candidate === "") continue;
    try {
      hosts.push(new URL(candidate).hostname.toLowerCase());
    } catch {
      /* unparseable — the URL-level redaction above still applies */
    }
  }
  return [...new Set(hosts)];
}

/**
 * Spawn `prisma migrate deploy` with the given connection string mapped to
 * DATABASE_URL (what prisma/schema.prisma reads). Tries the locally
 * installed prisma CLI first, then `bunx`, then `npx`. Returns the first
 * spawn that actually ran (its exit status IS the verdict), or
 * `{ spawnFailed: true }` if no candidate could even be invoked.
 */
function runMigrateDeploy(databaseUrl) {
  const env = { ...process.env, DATABASE_URL: databaseUrl };
  const require = createRequire(import.meta.url);
  const attempts = [];
  try {
    attempts.push({ cmd: process.execPath, args: [require.resolve("prisma/build/index.js"), "migrate", "deploy"] });
  } catch {
    /* prisma not installed here — fall through to the package managers */
  }
  // Re-audit B3 — the package-manager fallbacks are PINNED to the locked
  // prisma version: unpinned `bunx prisma` / `npx prisma` fetched LATEST from
  // npm and ran it against the PRODUCTION database (a newer major could
  // change migrate behavior). If the exact pinned version cannot resolve,
  // the runner fails closed instead of executing an unknown tool.
  attempts.push({ cmd: "bunx", args: ["prisma@6.19.3", "migrate", "deploy"] });
  attempts.push({ cmd: "npx", args: ["-y", "prisma@6.19.3", "migrate", "deploy"] });

  for (const attempt of attempts) {
    // Re-audit B4 — BOUNDED runtime: a hung `prisma migrate deploy` (advisory
    // lock held elsewhere, network black hole) used to block the production
    // build until the platform build ceiling (an extended no-new-deploy
    // window). 15 minutes is far above any real migration; the kill is
    // surfaced as a failure (result.signal), never as success.
    const result = spawnSync(attempt.cmd, attempt.args, {
      env,
      encoding: "utf8",
      timeout: 15 * 60 * 1000,
      killSignal: "SIGKILL",
    });
    if (result.error) continue; // command not available — try the next candidate
    return result;
  }
  return { spawnFailed: true };
}

/** Execute the runner. Returns the process exit code. */
function main() {
  const plan = resolveMigrationPlan(process.env);

  if (plan.action === "skip") {
    // Every non-production build (local, CI, Vercel preview) lands here and
    // NEVER touches any database.
    console.log(
      `${SCRIPT_TAG} Skipping — not a Vercel production build. Migrations run only when VERCEL_ENV=production.`,
    );
    return 0;
  }

  if (plan.action === "fail") {
    // Fail closed: production builds must not ship without migrations.
    console.error(
      `${SCRIPT_TAG} FAIL CLOSED — DATABASE_URL is not set in the Vercel production environment.`,
    );
    console.error(
      `${SCRIPT_TAG} The production build applies 'prisma migrate deploy' before 'next build' and cannot continue without a production DATABASE_URL.`,
    );
    return 1;
  }

  console.log(
    `${SCRIPT_TAG} Vercel production build detected — applying committed Prisma migrations (prisma migrate deploy).`,
  );
  console.log(
    plan.changed
      ? `${SCRIPT_TAG} Connection: derived direct (non-pooled) string from DATABASE_URL (${plan.note}).`
      : `${SCRIPT_TAG} Connection: using DATABASE_URL as-is (${plan.note}).`,
  );

  const hosts = redactionHosts(process.env, plan);
  const result = runMigrateDeploy(plan.url);

  if (result.spawnFailed) {
    console.error(
      `${SCRIPT_TAG} FAIL CLOSED — could not invoke the Prisma CLI (tried the local install, bunx, and npx).`,
    );
    return 1;
  }

  // Relay prisma output ONLY after redacting connection strings and hosts.
  const stdout = redactConnectionDetails(result.stdout ?? "", hosts);
  const stderr = redactConnectionDetails(result.stderr ?? "", hosts);
  if (stdout.trim()) console.log(stdout.trimEnd());
  if (stderr.trim()) console.error(stderr.trimEnd());

  if (result.status !== 0) {
    console.error(
      `${SCRIPT_TAG} FAIL CLOSED — 'prisma migrate deploy' exited with status ${result.status}. The production build will not continue.`,
    );
    return result.status ?? 1;
  }

  console.log(
    `${SCRIPT_TAG} Prisma migrations applied successfully (or none were pending). Proceeding to 'next build'.`,
  );
  return 0;
}

// Run only when executed directly (node scripts/migrate-production.mjs),
// never when imported (e.g. by the vitest suite).
const invokedDirectly =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  process.exit(main());
}
