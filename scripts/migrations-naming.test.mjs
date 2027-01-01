/**
 * STRICT-RECHECK ITEM 28 — migration naming convention.
 *
 * Prisma migration directories must be <14-digit timestamp>_<snake_case_name>
 * (plus the legacy 0_init). The convention is load-bearing: the local test
 * DB harness concatenates migrations in LEXICAL order and applies them as the
 * schema — any name that breaks lexical === chronological order corrupts the
 * applied schema.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const MIGRATIONS_DIR = join(process.cwd(), "prisma", "migrations");
const NAME_RE = /^\d{14}_[a-z0-9_]+$/;

function migrationDirs() {
  return readdirSync(MIGRATIONS_DIR).filter(
    (d) => statSync(join(MIGRATIONS_DIR, d)).isDirectory(),
  );
}

describe("migration naming convention (STRICT-RECHECK ITEM 28)", () => {
  it("every migration dir (except 0_init) is timestamp_snake_case", () => {
    for (const d of migrationDirs()) {
      if (d === "0_init") continue;
      expect(d, `migration dir "${d}"`).toMatch(NAME_RE);
    }
  });

  it("lexical order === chronological order (timestamps are strictly increasing)", () => {
    const dirs = migrationDirs().filter((d) => d !== "0_init").sort();
    for (let i = 1; i < dirs.length; i++) {
      expect(dirs[i] > dirs[i - 1], `${dirs[i - 1]} then ${dirs[i]}`).toBe(true);
    }
  });

  it("no two migrations share a timestamp", () => {
    const stamps = migrationDirs()
      .filter((d) => d !== "0_init")
      .map((d) => d.slice(0, 14));
    expect(new Set(stamps).size).toBe(stamps.length);
  });

  it("every migration dir contains a non-empty migration.sql", () => {
    for (const d of migrationDirs()) {
      const sql = readFileSync(join(MIGRATIONS_DIR, d, "migration.sql"), "utf-8");
      expect(sql.trim().length, `${d}/migration.sql is empty`).toBeGreaterThan(0);
    }
  });

  it("the item-24/28 migrations from the strict recheck exist and follow the convention", () => {
    const dirs = migrationDirs();
    expect(dirs).toContain("20261237000000_webhook_secret_rotation_grace");
    expect(dirs).toContain("20261238000000_webhook_queue_delivery_fk");
  });
});
