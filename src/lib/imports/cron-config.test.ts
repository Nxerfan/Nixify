import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";

/**
 * CORRECTION (audit item 4d — in-repo cron for process/purge) — structural
 * regression tests.
 *
 * The defect: purgeStaleImportRows() ran ONLY via the manual admin cleanup
 * route — nothing scheduled it, so abandoned staged import PII lived in the
 * database forever unless an admin intervened; and the import processor had
 * no declared schedule either (deployments had to wire it by hand). vercel.json
 * carried only buildCommand.
 *
 * REQUIRED contract (pinned here — structural, no DB):
 *   - vercel.json declares crons for BOTH import jobs,
 *   - both cron routes authenticate with the CANONICAL verifyCronSecret
 *     helper (CRON_SECRET — constant-time, fail-closed in production),
 *   - DEPLOY.md documents the schedules (the repo documents schedules there).
 */

const ROOT = resolve(__dirname, "../../..");

function readRepoFile(rel: string): string {
  return readFileSync(resolve(ROOT, rel), "utf8");
}

describe("Import cron configuration (vercel.json + routes + DEPLOY.md)", () => {
  const vercelConfig = JSON.parse(readRepoFile("vercel.json"));

  it("vercel.json declares a crons array with the imports process + purge jobs", () => {
    expect(Array.isArray(vercelConfig.crons)).toBe(true);
    const paths = vercelConfig.crons.map((c: any) => c.path);
    expect(paths).toContain("/api/internal/imports/process");
    expect(paths).toContain("/api/internal/imports/purge");
  });

  it("cron schedules are valid 5-field cron expressions", () => {
    for (const cron of vercelConfig.crons) {
      expect(typeof cron.schedule).toBe("string");
      expect(cron.schedule.trim().split(/\s+/)).toHaveLength(5);
    }
  });

  it("both cron routes authenticate with the canonical CRON_SECRET helper", () => {
    for (const route of [
      "src/app/api/internal/imports/process/route.ts",
      "src/app/api/internal/imports/purge/route.ts",
    ]) {
      const src = readRepoFile(route);
      expect(src).toContain('verifyCronSecret');
      expect(src).toContain("@/lib/security/cron-auth");
    }
  });

  it("the purge route actually invokes purgeStaleImportRows (no orphan schedule)", () => {
    const src = readRepoFile("src/app/api/internal/imports/purge/route.ts");
    expect(src).toContain("purgeStaleImportRows");
  });

  it("DEPLOY.md documents the import cron schedules (cron paths present)", () => {
    const deploy = readRepoFile("DEPLOY.md");
    expect(deploy).toContain("/api/internal/imports/process");
    expect(deploy).toContain("/api/internal/imports/purge");
    expect(deploy).toContain("CRON_SECRET");
  });
});
