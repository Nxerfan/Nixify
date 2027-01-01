import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { db } from "@/lib/db";
import { hashPassword } from "@/lib/auth/password";
import { canAccess, checkUsage } from "@/lib/entitlements/engine";
import { FEATURE_KEYS, FEATURE_LIMITS } from "@/lib/entitlements/config";

/**
 * Integration tests for the entitlement system.
 *
 * These tests verify that canAccess() and checkUsage() correctly gate
 * features based on the user's plan (FREE vs PRO vs MAX).
 *
 * They hit the real database — the test framework runs against the same DB the
 * app uses.
 *
 * NOTE: These tests require a working database connection. If the DB isn't
 * reachable (e.g. CI without Postgres), the entire suite is marked SKIPPED
 * via the `dbAvailable` flag — vitest reports each test as `skipped`, NOT as
 * failed. This keeps `bun run test` green in environments without a DB.
 */

describe("Entitlement Integration Tests", () => {
  let freeUserId: number;
  let proUserId: number;
  let dbAvailable = true;

  beforeAll(async () => {
    try {
      // Create a FREE user
      const freeUser = await db.user.create({
        data: {
          email: "ent-free-test@example.com",
          passwordHash: await hashPassword("testpass123"),
          emailVerified: true,
          plan: "FREE",
        },
      });
      freeUserId = freeUser.id;

      // Create a PRO user
      const proUser = await db.user.create({
        data: {
          email: "ent-pro-test@example.com",
          passwordHash: await hashPassword("testpass123"),
          emailVerified: true,
          plan: "PRO",
        },
      });
      proUserId = proUser.id;
    } catch (err) {
      console.warn(
        "[entitlements.test] DB unavailable — skipping suite. Error:",
        err instanceof Error ? err.message : String(err),
      );
      dbAvailable = false;
    }
  });

  beforeEach((ctx) => {
    if (!dbAvailable) {
      ctx.skip();
    }
  });

  afterAll(async () => {
    if (!dbAvailable) return;
    // Clean up test users
    await db.usageTracking.deleteMany({ where: { userId: { in: [freeUserId, proUserId] } } });
    await db.user.deleteMany({ where: { id: { in: [freeUserId, proUserId] } } });
    await db.$disconnect();
  });

  // ─── Brand Kit: FREE = blocked, PRO = allowed ───────────────────────────

  describe("Brand Kit entitlement", () => {
    it("FREE user is denied access to brand_kit (canAccess = false)", async () => {
      const result = await canAccess(freeUserId, FEATURE_KEYS.BRAND_KIT);
      expect(result.allowed).toBe(false);
      expect(result.plan).toBe("FREE");
    });

    it("PRO user is granted access to brand_kit (canAccess = true)", async () => {
      const result = await canAccess(proUserId, FEATURE_KEYS.BRAND_KIT);
      expect(result.allowed).toBe(true);
      expect(result.plan).toBe("PRO");
    });
  });

  // ─── Multi-Language: FREE = blocked, PRO = allowed ──────────────────────

  describe("Multi-Language entitlement", () => {
    it("FREE user is denied access to multi_language (canAccess = false)", async () => {
      const result = await canAccess(freeUserId, FEATURE_KEYS.MULTI_LANGUAGE);
      expect(result.allowed).toBe(false);
      expect(result.plan).toBe("FREE");
    });

    it("PRO user is granted access to multi_language (canAccess = true)", async () => {
      const result = await canAccess(proUserId, FEATURE_KEYS.MULTI_LANGUAGE);
      expect(result.allowed).toBe(true);
      expect(result.plan).toBe("PRO");
    });
  });

  // ─── Custom Branding: FREE = blocked, PRO = allowed ─────────────────────

  describe("Custom Branding entitlement", () => {
    it("FREE user is denied access to custom_branding", async () => {
      const result = await canAccess(freeUserId, FEATURE_KEYS.CUSTOM_BRANDING);
      expect(result.allowed).toBe(false);
    });

    it("PRO user is granted access to custom_branding", async () => {
      const result = await canAccess(proUserId, FEATURE_KEYS.CUSTOM_BRANDING);
      expect(result.allowed).toBe(true);
    });
  });

  // ─── Dynamic Theme Rules: FREE = blocked, PRO = allowed ─────────────────

  describe("Dynamic Theme Rules entitlement", () => {
    it("FREE user is denied access to dynamic_theme_rules", async () => {
      const result = await canAccess(freeUserId, FEATURE_KEYS.DYNAMIC_THEME_RULES);
      expect(result.allowed).toBe(false);
    });

    it("PRO user is granted access to dynamic_theme_rules", async () => {
      const result = await canAccess(proUserId, FEATURE_KEYS.DYNAMIC_THEME_RULES);
      expect(result.allowed).toBe(true);
    });
  });

  // ─── Webhook Endpoints: FREE = blocked, PRO = allowed ───────────────────

  describe("Webhook Endpoints entitlement", () => {
    it("FREE user is denied access to webhook_endpoints", async () => {
      const result = await canAccess(freeUserId, FEATURE_KEYS.WEBHOOK_ENDPOINTS);
      expect(result.allowed).toBe(false);
    });

    it("PRO user is granted access to webhook_endpoints", async () => {
      const result = await canAccess(proUserId, FEATURE_KEYS.WEBHOOK_ENDPOINTS);
      expect(result.allowed).toBe(true);
    });
  });

  // ─── API Messages: FREE = allowed with quota, PRO = allowed with higher quota ──

  describe("API Messages volume check", () => {
    it("FREE user can use api_messages (checkUsage = allowed)", async () => {
      const result = await checkUsage(freeUserId, FEATURE_KEYS.API_MESSAGES);
      expect(result.allowed).toBe(true);
      expect(result.remaining).not.toBe("unlimited"); // FREE has finite quota
    });

    it("PRO user can use api_messages (checkUsage = allowed)", async () => {
      const result = await checkUsage(proUserId, FEATURE_KEYS.API_MESSAGES);
      expect(result.allowed).toBe(true);
    });
  });

  // ─── Config values ───────────────────────────────────────────────────────

  describe("Config value verification", () => {
    it("api_keys FREE quota is 1 (not 2)", () => {
      expect(FEATURE_LIMITS.api_keys.FREE.quota).toBe(1);
      expect(FEATURE_LIMITS.api_keys.PRO.quota).toBe(5);
      expect(FEATURE_LIMITS.api_keys.MAX.quota).toBe(20);
    });

    it("dynamic_theme_rules PRO quota is 3 (not 5)", () => {
      expect(FEATURE_LIMITS.dynamic_theme_rules.PRO.quota).toBe(3);
      expect(FEATURE_LIMITS.dynamic_theme_rules.MAX.quota).toBe(3);
    });

    it("email_templates FREE has burst rate limit (not Infinity)", () => {
      expect(FEATURE_LIMITS.email_templates.FREE.ratePerMin).toBe(5);
      expect(FEATURE_LIMITS.email_templates.PRO.ratePerMin).toBe(10);
    });

    it("brand_kit PRO has burst rate limit (not Infinity)", () => {
      expect(FEATURE_LIMITS.brand_kit.PRO.ratePerMin).toBe(5);
    });
  });

  // ─── STRICT-RECHECK ITEM 24d — capacity race (concurrency-safe create) ───

  describe("Webhook endpoint capacity race (STRICT-RECHECK ITEM 24d)", () => {
    it("concurrent creates at the quota boundary → exactly ONE succeeds (row-lock serialization)", async () => {
      const { createResourceWithCapacity } = await import("@/lib/entitlements/resource-capacity");
      const email = `ent-race-${Date.now()}@example.com`;
      const u = await db.user.create({
        data: {
          email,
          passwordHash: await hashPassword("testpass123"),
          emailVerified: true,
          plan: "PRO",
        },
      });
      try {
        // PRO webhook_endpoints quota = 3. Fill to 2 with ACTIVE endpoints,
        // then race 2 concurrent creates — only ONE may win.
        for (let i = 0; i < 2; i++) {
          await db.webhookEndpoint.create({
            data: {
              userId: u.id,
              url: "https://example.com/hook",
              events: "otp.sent",
              secret: "race-test-secret",
              isActive: true,
            },
          });
        }
        const create = () =>
          createResourceWithCapacity(
            u.id,
            FEATURE_KEYS.WEBHOOK_ENDPOINTS,
            (tx) =>
              tx.webhookEndpoint.create({
                data: {
                  userId: u.id,
                  url: "https://example.com/hook-race",
                  events: "otp.sent",
                  secret: "race-test-secret",
                  isActive: true,
                },
              }),
          );
        const results = await Promise.allSettled([create(), create()]);
        const won = results.filter((r) => r.status === "fulfilled");
        const lost = results.filter((r) => r.status === "rejected");
        expect(won).toHaveLength(1);
        expect(lost).toHaveLength(1);
        expect((lost[0] as PromiseRejectedResult).reason.reason).toBe("quota_exhausted");
        // DB state: exactly quota (3) ACTIVE endpoints — the count-then-create
        // race (two concurrent reads of 2 → two creates → 4) is impossible.
        expect(
          await db.webhookEndpoint.count({ where: { userId: u.id, isActive: true } }),
        ).toBe(3);
      } finally {
        await db.webhookEndpoint.deleteMany({ where: { userId: u.id } });
        await db.user.delete({ where: { id: u.id } });
      }
    });

    it("soft-deleted (isActive=false) endpoints do NOT consume capacity", async () => {
      const email = `ent-soft-${Date.now()}@example.com`;
      const u = await db.user.create({
        data: {
          email,
          passwordHash: await hashPassword("testpass123"),
          emailVerified: true,
          plan: "PRO",
        },
      });
      try {
        for (let i = 0; i < 3; i++) {
          await db.webhookEndpoint.create({
            data: {
              userId: u.id,
              url: "https://example.com/hook",
              events: "otp.sent",
              secret: "soft-test-secret",
              isActive: i < 2, // third is soft-deleted
            },
          });
        }
        // 2 ACTIVE + 1 soft-deleted: capacity sees 2, one more create fits.
        const { createResourceWithCapacity } = await import("@/lib/entitlements/resource-capacity");
        const created = await createResourceWithCapacity(
          u.id,
          FEATURE_KEYS.WEBHOOK_ENDPOINTS,
          (tx) =>
            tx.webhookEndpoint.create({
              data: {
                userId: u.id,
                url: "https://example.com/hook-3",
                events: "otp.sent",
                secret: "soft-test-secret",
                isActive: true,
              },
            }),
        );
        expect(created).toBeTruthy();
        expect(
          await db.webhookEndpoint.count({ where: { userId: u.id, isActive: true } }),
        ).toBe(3); // at quota now
        // A fourth would be rejected.
        await expect(
          createResourceWithCapacity(
            u.id,
            FEATURE_KEYS.WEBHOOK_ENDPOINTS,
            (tx) =>
              tx.webhookEndpoint.create({
                data: {
                  userId: u.id,
                  url: "https://example.com/hook-4",
                  events: "otp.sent",
                  secret: "soft-test-secret",
                  isActive: true,
                },
              }),
          ),
        ).rejects.toMatchObject({ reason: "quota_exhausted" });
      } finally {
        await db.webhookEndpoint.deleteMany({ where: { userId: u.id } });
        await db.user.delete({ where: { id: u.id } });
      }
    });

    it("H15: an EXPIRED paid plan resolves to FREE capacity — expired MAX cannot create webhook endpoints", async () => {
      const email = `ent-h15-${Date.now()}@example.com`;
      const u = await db.user.create({
        data: {
          email,
          passwordHash: await hashPassword("testpass123"),
          emailVerified: true,
          plan: "MAX",
          // Paid term ALREADY EXPIRED — effectively FREE (lazy-expiry semantics).
          planExpiresAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
        },
      });
      try {
        const { checkResourceCapacity, createResourceWithCapacity } = await import("@/lib/entitlements/resource-capacity");
        const cap = await checkResourceCapacity(u.id, FEATURE_KEYS.WEBHOOK_ENDPOINTS);
        // The capacity decision uses the EFFECTIVE plan — FREE (access=false
        // for webhook endpoints), never the stale MAX row.
        expect(cap.plan).toBe("FREE");
        expect(cap.allowed).toBe(false);
        expect(cap.reason).toBe("not_available_on_plan");
        await expect(
          createResourceWithCapacity(
            u.id,
            FEATURE_KEYS.WEBHOOK_ENDPOINTS,
            (tx) =>
              tx.webhookEndpoint.create({
                data: {
                  userId: u.id,
                  url: "https://example.com/hook-expired",
                  events: "otp.sent",
                  secret: "h15-test-secret",
                  isActive: true,
                },
              }),
          ),
        ).rejects.toMatchObject({ reason: "not_available_on_plan" });
        // No resource was created.
        expect(
          await db.webhookEndpoint.count({ where: { userId: u.id } }),
        ).toBe(0);
      } finally {
        await db.webhookEndpoint.deleteMany({ where: { userId: u.id } });
        await db.user.delete({ where: { id: u.id } });
      }
    });

    it("H15 control: an ACTIVE MAX user still has MAX capacity (expiry-aware resolution unchanged)", async () => {
      const email = `ent-h15c-${Date.now()}@example.com`;
      const u = await db.user.create({
        data: {
          email,
          passwordHash: await hashPassword("testpass123"),
          emailVerified: true,
          plan: "MAX",
          planExpiresAt: new Date(Date.now() + 200 * 24 * 60 * 60 * 1000),
        },
      });
      try {
        const { checkResourceCapacity } = await import("@/lib/entitlements/resource-capacity");
        const cap = await checkResourceCapacity(u.id, FEATURE_KEYS.WEBHOOK_ENDPOINTS);
        expect(cap.plan).toBe("MAX");
        expect(cap.allowed).toBe(true);
        expect(cap.quota).toBe(25);
      } finally {
        await db.user.delete({ where: { id: u.id } });
      }
    });
  });
});
