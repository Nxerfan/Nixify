#!/usr/bin/env node
/**
 * STRICT-RECHECK ITEM 27 — schema drift guard.
 *
 * Production databases are built from prisma/migrations (migrate deploy);
 * schema.prisma is the source prisma generate uses for the CLIENT. When the
 * two drift apart silently, the client and the real database disagree
 * (exactly how PR #70's partial-unique-index trap went unnoticed locally:
 * a schema-datamodel-only test DB silently lacked the migration-only
 * constraints).
 *
 * This guard fails CI when the drift between migrations and schema.prisma
 * contains anything outside the DOCUMENTED allowlist below. Every allowed
 * statement must carry a reason — allowlist entries are reviewed in CI
 * failures, so keep them exact and explained.
 *
 * Usage: SHADOW_DATABASE_URL=postgres://… node scripts/schema-drift-guard.mjs
 * (the shadow database must exist and be empty; prisma fills and diffs it)
 */
import { execFileSync } from "node:child_process";

if (!process.env.SHADOW_DATABASE_URL) {
  console.error("FAIL CLOSED: SHADOW_DATABASE_URL is required (empty scratch database).");
  process.exit(1);
}

const ALLOWED_DRIFT = [
  {
    reason:
      "0_init/20260918 created WebhookDelivery.deliveryId with a server-side DEFAULT (gen_random_uuid()); the app supplies deliveryId client-side, so prisma's canonical schema drops the redundant DB default. No behavior change.",
    match: (s) =>
      s === 'ALTER TABLE "WebhookDelivery" ALTER COLUMN "deliveryId" DROP DEFAULT;',
  },
  {
    reason:
      "Migration 20260922 uses compact FK constraint names (EmailDelivery_brOwnerUserId_…/emOwnerUserId_…) that differ from prisma's canonical composite names. Migration names stay authoritative in production; prisma only renames in its model. No structural change.",
    match: (s) =>
      /^ALTER TABLE "EmailDelivery" RENAME CONSTRAINT "EmailDelivery_(brOwnerUserId_broadcastRecipientId_fkey|emOwnerUserId_emailMessageId_fkey)" TO "EmailDelivery_[A-Za-z0-9_]+_fkey";$/.test(s),
  },
  {
    reason:
      "Broadcast/ConsentMutationIdempotency indexes were created in migrations with compact bmi_/cmi_ names; schema.prisma's @@index names are the long prisma-canonical ones. Name-only difference, identical structure — the migration names remain in production.",
    match: (s) => /^ALTER INDEX "(bmi|cmi)_[A-Za-z0-9_]+" RENAME TO "[A-Za-z0-9_]+";$/.test(s),
  },
];

let sql = "";
try {
  sql = execFileSync(
    "bunx",
    [
      "prisma", "migrate", "diff",
      "--from-migrations", "prisma/migrations",
      "--to-schema-datamodel", "prisma/schema.prisma",
      "--shadow-database-url", process.env.SHADOW_DATABASE_URL,
      "--script",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
} catch (e) {
  console.error("FAIL: prisma migrate diff failed:\n" + (e.stderr || e.message));
  process.exit(1);
}

const statements = sql
  .split(";\n")
  .map((s) => s.replace(/--[^\n]*/g, "").trim())
  .filter((s) => s.length > 0 && s !== ";");

const violations = [];
for (const raw of statements) {
  const s = raw.endsWith(";") ? raw : raw + ";";
  const allowed = ALLOWED_DRIFT.find((a) => a.match(s));
  if (!allowed) violations.push(s);
}

if (violations.length > 0) {
  console.error(
    "SCHEMA DRIFT: migrations and schema.prisma disagree beyond the documented allowlist (" +
      violations.length + " statement(s)):\n",
  );
  for (const v of violations) console.error("  " + v);
  console.error(
    "\nEither add the missing structure to schema.prisma (preferred) or add a NEW migration — " +
      "then document any prisma-inexpressible statement in ALLOWED_DRIFT with a reason.",
  );
  process.exit(1);
}

console.log(
  "schema drift guard: OK — " + statements.length +
    " statement(s) of drift, all inside the documented allowlist " +
    "(partial-unique/CHECK structures live in migrations by design).",
);
