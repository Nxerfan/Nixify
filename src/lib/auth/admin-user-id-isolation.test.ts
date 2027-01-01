import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "fs";
import { resolve, join, dirname } from "path";

/**
 * AdminUser.id / User.id ISOLATION regression guard (audit fix).
 *
 * CRITICAL RULE (src/lib/auth/owner.ts): AdminUser.id is NOT User.id. Admin
 * is an authorization context, not a tenant. Several "admin OR user" routes
 * previously used `Number(admin.sub)` (an AdminUser id) as if it were a
 * User id — silently binding admin-created resources to whichever User row
 * happened to share that numeric id (cross-tenant ownership corruption) and
 * resolving plan/retention lookups against the wrong (or a nonexistent) user.
 *
 * Legitimate AdminUser-id uses REMAIN ALLOWED: audit call sites that pass
 * AdminUser.id as the ACTING ADMIN identity (hiddenByAdminId via
 * hideComment/unhideComment, reviewedByAdminId via approve/rejectBroadcast) —
 * those record WHO acted, not WHO owns a tenant resource.
 *
 * These are structural source assertions (the repo's established pattern —
 * see phase-17-behavior.test.ts) that keep the known-bad call sites from
 * regressing. They run in the generic CI job.
 */

const REPO_ROOT = resolve(__dirname, "../../..");
const readSrc = (rel: string) => readFileSync(resolve(REPO_ROOT, rel), "utf-8");

/** Strip block + line comments so structural assertions match CODE, not the
 * explanatory comments that document the historical bug. */
const stripComments = (src: string) =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
const readCode = (rel: string) => stripComments(readSrc(rel));

describe("AdminUser.id is never used as a User.id (tenant ownership)", () => {
  // Resolvers that MUST return userId=null in admin mode.
  it("themes-auth resolver returns userId null for admin (not the AdminUser id)", () => {
    const src = readCode("src/lib/themes-auth.ts");
    expect(src).not.toContain("Number(admin.sub)");
    expect(src).toMatch(/mode: "admin",\s*\n\s*userId: null/);
  });

  it("analytics-auth resolver returns userId null for admin (not the AdminUser id)", () => {
    const src = readCode("src/lib/analytics-auth.ts");
    expect(src).not.toContain("Number(admin.sub)");
    expect(src).toMatch(/mode: "admin", userId: null/);
  });

  it("admin api-keys resolver never binds admin-created keys to a User", () => {
    const src = readCode("src/app/api/admin/api-keys/route.ts");
    expect(src).not.toContain("userId: Number(admin.sub)");
    // Admin-created keys are SYSTEM keys.
    expect(src).toContain("userId: null");
  });

  it("admin webhooks route never binds admin-created endpoints to a User, hides system endpoints from users, and validates SSRF", () => {
    const src = readCode("src/app/api/admin/webhooks/route.ts");
    expect(src).not.toContain("userId: Number(admin.sub)");
    expect(src).not.toContain("OR: [{ userId: auth.userId }, { userId: null }]");
    expect(src).toContain("validateWebhookDestination");
  });

  it("brand-kit route rejects admin mode instead of corrupting an unrelated user's kit", () => {
    const src = readCode("src/app/api/admin/brand-kit/route.ts");
    expect(src).not.toContain("userId: Number(admin.sub)");
    expect(src).toContain("per-account resource");
  });

  it("themes save/active/preview never resolve a plan from an AdminUser id", () => {
    for (const rel of [
      "src/app/api/admin/themes/save/route.ts",
      "src/app/api/admin/themes/active/route.ts",
      "src/app/api/admin/themes/preview/route.ts",
    ]) {
      const src = readCode(rel);
      expect(src, rel).not.toContain("canAccess(Number(admin.sub)");
      expect(src, rel).not.toContain("userId: Number(admin.sub)");
    }
  });

  it("admin events / request-logs / analytics activity never peek a plan via AdminUser id", () => {
    for (const rel of [
      "src/app/api/admin/events/route.ts",
      "src/app/api/admin/request-logs/route.ts",
      "src/app/api/admin/analytics/activity/route.ts",
    ]) {
      const src = readCode(rel);
      expect(src, rel).not.toContain("peekUsage(Number(admin.sub)");
      expect(src, rel).not.toContain("peekUsage(auth.userId ?? 0)");
    }
  });

  it("remaining AdminUser-id usages in /api/admin are ACTING-ADMIN audit call sites only", () => {
    // Walk every /api/admin route file; the only permitted call sites are the
    // audit flows that pass AdminUser.id as the ACTING-ADMIN identity:
    //   - blog-comment moderation (hiddenByAdminId via hideComment/unhideComment)
    //   - broadcast review (reviewedByAdminId via approve/rejectBroadcast)
    //   - Bank Melli receipt review (confirmedByAdminId/rejectedByAdminId via
    //     confirm/rejectCardPayment)
    // These record WHO acted — never who owns a tenant resource.
    const adminDir = join(REPO_ROOT, "src/app/api/admin");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name === "route.ts") {
          const src = stripComments(readFileSync(full, "utf-8"));
          if (src.includes("Number(admin.sub)")) {
            const rel = full.slice(REPO_ROOT.length + 1);
            // H16 adds one legitimate acting-admin site: the admin plan
            // grant/revoke route passes AdminUser.id as `adminId` (the
            // audit-trail identity persisted on the user row) —
            // adminSetUserPlan(adminId, userId, ...) never resolves a tenant
            // resource from it. Allowlisted by EXACT path (not a directory
            // prefix) so future users/* routes stay guarded.
            const actingAdminSites = new Set([
              "src/app/api/admin/users/[userId]/plan/route.ts",
            ]);
            const isAuditSite =
              rel.includes("comments") ||
              rel.includes("broadcasts") ||
              rel.includes("payments") ||
              actingAdminSites.has(rel);
            if (!isAuditSite) offenders.push(rel);
          }
        }
      }
    };
    walk(adminDir);
    expect(offenders).toEqual([]);
  });
});
