/**
 * Prisma seed script.
 *
 * ⚠️ FAIL-CLOSED (strict recheck item 2) — this script REFUSES to seed unless:
 *   1. ADMIN_EMAIL + ADMIN_PASSWORD are both explicitly set (never defaults),
 *      the email is not a known placeholder, and the password is strong
 *      (>= 12 chars, mixed letters + digits, not common, not derived from
 *      the email).
 *   2. The runtime is NOT production/preview — unless the operator sets
 *      ALLOW_PRODUCTION_SEED=true explicitly.
 *
 * The guard lives in src/lib/db/seed-guard.ts (canonical, unit-tested) and is
 * imported here with a RELATIVE path, so every invocation path
 * (`npm run seed`, `prisma db seed`, the package.json `prisma.seed` config)
 * runs through the same checks — there is no runner that bypasses the guard.
 *
 * Run with: bunx prisma db seed  (or: npm run seed)
 * Safe to run multiple times (idempotent — uses upsert).
 */

import { PrismaClient } from "@prisma/client";
import { hash } from "bcryptjs";
import {
  validateSeedPreconditions,
  type SeedGuardResult,
} from "../src/lib/db/seed-guard";

const prisma = new PrismaClient();

async function main() {
  // ---- FAIL-CLOSED GUARD (canonical, unit-tested in seed-guard.test.ts) ----
  const guard: SeedGuardResult = validateSeedPreconditions({
    NODE_ENV: process.env.NODE_ENV,
    VERCEL_ENV: process.env.VERCEL_ENV,
    ALLOW_PRODUCTION_SEED: process.env.ALLOW_PRODUCTION_SEED,
    ADMIN_EMAIL: process.env.ADMIN_EMAIL,
    ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
  });
  if (!guard.ok) {
    console.error(`❌ ${guard.message} (code: ${guard.code})`);
    // Non-zero exit: CI / db-safety-guard wrappers must see the refusal.
    process.exit(1);
  }

  const adminEmail = (process.env.ADMIN_EMAIL as string).trim();
  const adminPassword = process.env.ADMIN_PASSWORD as string;

  console.log("🌱 Seeding database...");

  // 1. Admin user (explicit, validated credentials only — never a default).
  const adminHash = await hash(adminPassword, 12);
  await prisma.adminUser.upsert({
    where: { email: adminEmail },
    update: {}, // never rotate an existing admin's password from a seed run
    create: { email: adminEmail, passwordHash: adminHash },
  });
  console.log(`  ✓ Admin user: ${adminEmail}`);

  // 2. Disposable email blocklist (seed if empty)
  const disposableCount = await prisma.disposableDomain.count();
  if (disposableCount === 0) {
    const domains = [
      "mailinator.com", "guerrillamail.com", "10minutemail.com", "tempmail.com",
      "yopmail.com", "getnada.com", "maildrop.cc", "throwawaymail.com",
    ];
    for (const domain of domains) {
      await prisma.disposableDomain.create({
        data: { domain, listType: "block", source: "seed" },
      }).catch(() => {});
    }
    console.log(`  ✓ Seeded ${domains.length} disposable domains`);
  }

  console.log("✅ Seed complete.");
}

main()
  .catch((e) => {
    console.error("❌ Seed failed:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
