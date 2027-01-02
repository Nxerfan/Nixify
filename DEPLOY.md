# Nixify — Production Deployment Guide

This guide describes the **current** production deployment architecture and the
**migration-safe** operator procedure. It reflects the repository as it exists
today — not legacy instructions.

## Current architecture (source of truth)

| Layer | Technology |
| --- | --- |
| Framework | Next.js 16 (App Router) |
| Runtime / package manager | Bun 1.3.14 |
| ORM | Prisma 6 |
| Database provider | PostgreSQL (the schema is already `provider = "postgresql"` — there is no SQLite path) |
| Production database | Neon (PostgreSQL) |
| Production hosting | Vercel |
| Production migrations | `prisma migrate deploy` inside the Vercel production build (`scripts/migrate-production.mjs`) |
| Canonical production origin | `https://nixify.ir` |
| Email delivery | SMTP via Nodemailer (configurable provider) |
| Rate limiting | DB-backed buckets (serverless-safe — no Redis required) |
| Scheduled jobs | **External cron service** (e.g. cron-job.org) hitting `POST /api/webhooks/process-queue` AND `POST /api/broadcasts/process-queue` every 1–2 minutes (all internal cron routes authenticate with `CRON_SECRET` via `verifyCronSecret` — `Authorization: Bearer <CRON_SECRET>` or `x-cron-secret`). **Import jobs**: the queued-imports DRAIN rides the same external scheduler — the 1–2-minute tick should also hit `POST /api/internal/jobs/process` (same `CRON_SECRET` auth), which now drains a bounded batch of the imports queue in addition to the automation queue (`imports_processed` in the response). The daily `GET /api/internal/imports/purge` at 03:00 UTC (purges stale staged import PII — `purgeStaleImportRows`) is declared as a **Vercel Cron** in `vercel.json` → `crons` (daily — compatible with the Hobby plan's cron limits; the earlier every-2-minute process cron was REMOVED because it rejected every deployment at config validation on Hobby). Vercel Cron injects `Authorization: Bearer CRON_SECRET` automatically when the `CRON_SECRET` env var is configured; self-hosted deployments without Vercel Cron must schedule the purge path with their external cron service instead (POST works identically). |

The Prisma schema (`prisma/schema.prisma`) is PostgreSQL-only. The repository
ships committed Prisma migrations under `prisma/migrations/` — these are the
**only** production schema-evolution path.

## Production schema evolution — `prisma migrate deploy` ONLY

Production schema changes must use committed Prisma migrations:

```bash
DATABASE_URL='<Neon direct connection string>' bunx prisma migrate deploy
```

The following commands are **forbidden against production** (see
`docs/engineering/reliability-protocol.md` §6):

```text
prisma db push         # schema drift, no migration record
prisma migrate reset    # destroys all data
prisma migrate dev      # interactive migration creation (dev-only)
prisma db seed          # no automatic production seeding
```

The `db:push`, `db:reset`, `db:migrate`, `db:seed`, and `seed` npm scripts are
guarded by `scripts/db-safety-guard.sh`: they **refuse to run** when
`NODE_ENV=production` or `VERCEL_ENV=production`, failing closed with a clear
message. They remain usable for ordinary local development.

## Pre-flight validation (no database contact)

Before deploying, run the preparation helper. It validates configuration
**without touching any database** — it never runs `db push`, `migrate reset`, or
the seed script:

```bash
chmod +x scripts/prepare-vercel.sh
./scripts/prepare-vercel.sh
```

It verifies: the PostgreSQL provider, that committed migrations exist, runs
`prisma generate` (safe), validates env-var documentation, and prints the exact
operator procedure.

## Production migrations

Migrations run **exactly once per deployment, automatically, inside the
Vercel production build** — not during every serverless function startup and
not in GitHub Actions.

### How it works

1. Push to `main` — the **Vercel Git integration** starts a production build.
2. The `package.json` `build` script runs `node scripts/migrate-production.mjs`
   **before** `next build`. The `buildCommand` in `vercel.json`
   (`npm run build`) pins this authoritatively for Vercel deploys and takes
   precedence over any dashboard override.
3. `scripts/migrate-production.mjs`:
   - is a **no-op unless `VERCEL_ENV=production`** — local builds, GitHub
     Actions CI, and Vercel **preview** builds never touch any database;
   - **fails closed** when `DATABASE_URL` is missing in a production build —
     the deployment stops before `next build` and never ships with unapplied
     migrations;
   - derives the **direct (non-pooled) connection string** from the pooled
     production `DATABASE_URL` (Neon: strips the `-pooler` host suffix;
     Supabase: de-pools `*.pooler.supabase.com` hosts — `db.<ref>.pooler…` →
     `db.<ref>.supabase.com`, shared regional poolers via the `postgres.<ref>`
     username — with port 6543 → 5432 and username `postgres.<ref>` →
     `postgres`). DDL (migration) execution is incompatible with
     transaction-mode poolers, so `prisma migrate deploy` always runs against
     the direct string;
   - runs **`prisma migrate deploy` ONLY** — never `db push`, `migrate dev`,
     `migrate reset`, or seeding;
   - **never prints** the connection string, host, username, or password —
     its own log lines are fixed strings and all Prisma output is redacted
     before being echoed;
   - a failed migration **fails the build**.

Unit coverage lives in `scripts/migrate-production.test.mjs` (gating,
fail-closed matrix, pooled→direct derivation, redaction, and build wiring —
no database required) and runs in CI; the wiring is additionally asserted by
`scripts/verify-build-config.sh` (`bun run verify:config`).

### Why not GitHub Actions CD migrations?

The production `DATABASE_URL` is a **write-only Vercel secret** — no GitHub
mirror secret (`PRODUCTION_DATABASE_URL`) exists or can be populated (its
source Neon account/project cannot be located). Migrations therefore run
where the credential already exists: **inside the Vercel production build**.

### Manual migration (explicit operator procedure)

Manual migration is an **explicit emergency/operator procedure**, not an
automatic fallback — the standard pipeline never needs it.

Run migrations locally with the production `DATABASE_URL` **before** (or at)
deploy time:

```bash
DATABASE_URL='<Neon direct connection string>' bunx prisma migrate deploy
```

Never run `prisma migrate dev`, `prisma db push`, or `prisma migrate reset`
with a production `DATABASE_URL`.

## No automatic production seeding

Production deployment **never** seeds. The seed script (`prisma/seed.ts`) creates
an admin user and reference data — appropriate for local/test only. The
`db:seed` / `seed` scripts are guarded by `scripts/db-safety-guard.sh` and
refuse to run when production signals are present. Do **not** create default
production admin credentials as part of a deployment.

To seed a **local/dev** database explicitly:

```bash
# Local/dev only — the guard refuses this in production.
bun run db:seed
```

## Environment variables

Set these in Vercel (Project → Settings → Environment Variables → Production).
The full list with example values is in `.env.example`.

| Variable | Notes |
| --- | --- |
| `DATABASE_URL` | Neon **pooled** connection string (runtime). |
| `JWT_SECRET` | `openssl rand -hex 32` |
| `OTP_PEPPER` | `openssl rand -hex 32` (different from `JWT_SECRET`) |
| `CRON_SECRET` | `openssl rand -hex 32` (authenticates the external cron job) |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | Your SMTP provider |
| `MAIL_TRANSPORT` | `smtp` |

Generate secrets locally:

```bash
openssl rand -hex 32  # → JWT_SECRET
openssl rand -hex 32  # → OTP_PEPPER
openssl rand -hex 32  # → CRON_SECRET
```

## Deploy

Push to `main` — the **Vercel Git integration** builds and deploys production
(the build applies migrations first, as above). No GitHub secrets are
involved in deploying.

```bash
# Direct deploy (bypasses the Git integration, e.g. for hotfixes):
vercel --prod
```

`.github/workflows/cd.yml` (`Deploy Verification`) is a **verification-only**
workflow: on every push to `main` it polls the GitHub Deployment that the
Vercel integration creates for that commit and confirms it reached a terminal
**Ready** state. It requires no repository secrets — only the default
read-only `GITHUB_TOKEN`. A failed production build — including a failed
`prisma migrate deploy` — fails this check.

## Scheduled jobs — truth

`vercel.json` contains exactly one key — `buildCommand` (`npm run build`),
which pins production builds to the `package.json` `build` script so the
build-time migration runner always executes (see *Production migrations*).
**Vercel Cron is not used** and no cron configuration must ever be added to
`vercel.json`.

The repository requires TWO external scheduled workers, both invoked by an
**external** cron service (e.g. cron-job.org):

### 1. Webhook-queue processor

- **Route:** `POST /api/webhooks/process-queue`
- **Method:** POST (GET alias supported for compatibility)
- **Auth:** `CRON_SECRET` via `Authorization: Bearer <CRON_SECRET>` **or**
  `x-cron-secret: <CRON_SECRET>` header (constant-time compared)
- **Schedule:** every 1 minute (configured in the external cron service)

### 2. Broadcast processor

- **Route:** `POST /api/broadcasts/process-queue`
- **Method:** POST (GET alias supported for compatibility)
- **Auth:** same `CRON_SECRET` (same canonical cron-auth helper)
- **Schedule:** every 1 minute (configured in the external cron service)

Both routes use the shared canonical cron-auth helper
(`src/lib/security/cron-auth.ts`). Production fails closed (HTTP 500) if
`CRON_SECRET` is missing, empty, or a known placeholder. Development allows
without a secret for local convenience.

In production, `CRON_SECRET` **must** be set — the routes refuse requests with
`500` when the secret is unset in production (they allow requests in dev for
local convenience). Do not add `vercel.json` cron configuration — the
external-cron contract is the current, intentional design.

**Operator action required:** the external cron service must be configured
externally by the operator (it is NOT configured by the repository or Vercel).
Both jobs should be configured to hit their respective routes at the desired
cadence. The repository does NOT verify that the external schedule is active —
that is an operator responsibility.

## Health, liveness, readiness — semantics

The repository exposes several endpoints with distinct meanings. Do **not**
conflate them.

| Endpoint | Meaning | What it checks |
| --- | --- | --- |
| `GET /api/healthz` | **Process liveness** | Returns 200 if the process is up. No DB, no SMTP, no I/O. Cheapest check. |
| `GET /api/readyz` | **DB readiness** | Returns 200 (with `database: "ok"`) if `SELECT 1` succeeds; 503 otherwise. Does not check SMTP. |
| `GET /api/health` | **Application/service health** | DB (`SELECT 1`), SMTP **config presence** (not an SMTP transaction), Redis (if configured — see below). 503 only if DB is down. Redis degraded → 200 (Redis is non-critical). |
| `GET /api/sandbox/health` | **Email renderer sandbox** | Verifies the server-side email renderer loads + renders a sample template to valid HTML. Not a DB/SMTP health check. |

Notes:
- **Redis is optional.** Nixify's rate limiting is DB-backed; Redis is not a
  required dependency. If Redis is not configured (`UPSTASH_REDIS_REST_URL` +
  `UPSTASH_REDIS_REST_TOKEN` both absent), `/api/health` omits `services.redis`
  and overall health is NOT degraded. If only one of the two is configured,
  Redis is reported as `degraded` with a bounded `redis_config_incomplete`
  diagnostic — no network request is made (it would send an invalid token).
- **Configured Redis is operational only after a successful authenticated
  PING.** The health probe sends `GET <UPSTASH_REDIS_REST_URL>/ping` with a
  `Bearer` token. Redis is `operational` ONLY when the HTTP response is 2xx
  AND the body is `{ "result": "PONG" }`. A 401/429/5xx or non-PONG response
  is `degraded` with a bounded diagnostic (`redis_auth_failed`,
  `redis_rate_limited`, `redis_upstream_error`, `redis_invalid_response`).
  Network failures (timeout, DNS, fetch rejection) are `degraded` with
  `redis_timeout` or `redis_unreachable`. Redis degradation does NOT cause
  HTTP 503 because Redis is not currently a critical dependency.
- `/api/health` SMTP check verifies **configuration values only** (`SMTP_USER`,
  `SMTP_PASS` are set AND are not known placeholder/example values) — it does
  **not** perform an SMTP transaction or prove real email-provider
  reachability. Placeholder SMTP passwords (`your_16_char_app_password`,
  `your-16-char-app-password`) and placeholder SMTP users
  (`your-email@gmail.com`) are detected and reported as `degraded` with a
  bounded `SMTP_USER placeholder` / `SMTP_PASS placeholder` diagnostic.
- `/api/health` and `/api/readyz` DB errors are sanitized to a bounded
  diagnostic category (`database_unreachable`, `database_connection_failed`,
  `database_auth_failed`, `database_error`) — the raw Prisma exception text is
  **never** exposed in the public response AND is **never** shipped through the
  application logger (which may forward to a remote logging provider). Only the
  bounded diagnostic category, an optional safe Prisma error code (e.g.
  `P1001`), and a route/component identifier are logged. This prevents leaking
  hostnames, connection-string fragments, or credential-adjacent text to either
  the public response or the logs.
- Redis health failures are logged with bounded diagnostics only — the Redis
  REST token, Authorization header, raw upstream response body, raw fetch error
  message, and full URL are NEVER in the public response OR the logger metadata.
- Public health responses use bounded, safe diagnostics. Server logs retain
  only bounded operational metadata (diagnostic category, safe Prisma error
  code, component/route) and never print secrets, raw exception messages, or
  stack traces.

## Post-deployment verification checklist

Run these **non-destructive** checks against the canonical production origin
(`https://nixify.ir`). Do **not** send a real production OTP as part of
deployment verification — that remains an explicit operator action.

```bash
# Homepage responds
curl -sI https://nixify.ir/ | head -1

# Process liveness (cheapest)
curl -s https://nixify.ir/api/healthz

# DB readiness
curl -s https://nixify.ir/api/readyz

# robots.txt (crawl policy)
curl -s https://nixify.ir/robots.txt | head -3

# sitemap.xml (resolves + is valid XML)
curl -sI https://nixify.ir/sitemap.xml | head -1

# Public docs render
curl -sI https://nixify.ir/docs | head -1
```

A real OTP smoke test (send → verify) is an **explicit operator action**, not
part of automated deployment verification.

## Rollback

### Application rollback

Redeploy a known-good application commit/deployment:

```bash
# Revert the commit on main — the Vercel Git integration rebuilds and
# redeploys automatically — OR:
vercel --prod [previous-deployment-url]
```

### Database rollback

Do **not** attempt destructive automatic migration rollback. Prisma migrations
should be **forward-fixed** using a new committed migration unless the operator
has a separately validated database recovery procedure (e.g. a Neon
point-in-time restore performed by an operator with DBA authority).

Never use these as normal rollback mechanisms:

```text
prisma migrate reset
deleting production migration history
blindly reversing SQL
```

## Production safety guard

`scripts/db-safety-guard.sh` refuses destructive/dev Prisma commands when
production signals are present (`NODE_ENV=production` or
`VERCEL_ENV=production`). It is sourced by the `db:push`, `db:reset`,
`db:migrate`, `db:seed`, and `seed` npm scripts. It deliberately does **not**
infer production from the `DATABASE_URL` hostname (Neon is also used for
development/test databases). Local development is unaffected.

## Notes

- No Redis required — rate limiting uses DB-backed buckets.
- No long-running processes — all state is in PostgreSQL.
- Vercel free-tier limits and Neon free-tier storage are **pricing**, not
  permanent architecture facts — verify current quotas with the providers.

## Secret rotation runbook (deep-audit M-Auth-1)

All cryptographic secrets fail closed on missing/placeholder/short values at
every use (`src/lib/security/secret-strength.ts` is the single source of
truth). Rotation is always **forward-only** — old tokens never become valid
again.

| Secret | What it protects | Rotation impact | How to rotate |
| --- | --- | --- | --- |
| `JWT_SECRET` | User session JWTs **and** the admin token (`:admin` suffix) + signup-flow cookie HMAC | Rotating invalidates ALL user sessions, ALL admin sessions, and in-flight signup verifications simultaneously | Set the new value in the Vercel project → redeploy. Users/admins simply log in again |
| `OTP_PEPPER` | OTP code hashes | Rotating invalidates every outstanding OTP — everyone must request a fresh code (codes are 10-min TTL anyway) | Set the new value → redeploy |
| `CRON_SECRET` | Queue/cron endpoints (`/api/webhooks/process-queue`, `/api/broadcasts/process-queue`, …) | Zero user impact; only cron callers need the new value | Set the new value → update the Vercel cron / external scheduler in the same change window |
| `WEBHOOK_SECRET_ENCRYPTION_KEY` | Webhook endpoint secrets at rest | Rotating makes previously stored endpoint secrets undecryptable — existing webhook signatures keep working ONLY if the key is rotated back; prefer rotating endpoint secrets via the dashboard rotate-secret flow instead | Generate a new 32-byte hex value only during initial setup or a full endpoint-secret re-enrollment |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Bootstrap admin (instrumentation `seedAdmin`) | No effect on existing admins (bootstrap never overwrites) | Change the values → redeploy; the new admin is created only if absent |

Rules:

- Every value must be ≥ 16 characters (32+ recommended, hex) — short
  non-placeholder values fail closed exactly like placeholders.
- Never rotate by editing `.env.example` — that file documents placeholders
  only and its values are rejected in production.
- After rotating `JWT_SECRET`, expect a one-time spike of 401s — that is the
  revocation working as intended.
