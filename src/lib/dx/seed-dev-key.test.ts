import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "fs";

/**
 * Dev API-key seeding gate regression tests (audit fix).
 *
 * The seeded key `mg_test_devkey_0000000000000000000000` is PUBLIC (SDK/CLI
 * docs, Postman collection). Seeding it into a production or preview
 * deployment would hand every reader a full-scope, unlimited-quota
 * credential. These tests prove the seed function is inert in every
 * non-local runtime — from BOTH the function's own guard and the
 * instrumentation wiring.
 *
 * Pure unit tests — NO database. They run in the generic CI job.
 */

const createMock = vi.fn();
const findUniqueMock = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    apiKey: {
      create: (...args: unknown[]) => createMock(...args),
      findUnique: (...args: unknown[]) => findUniqueMock(...args),
    },
  },
}));

import { seedDevApiKey, isProductionRuntime } from "@/lib/dx/seed-dev-key";

describe("isProductionRuntime", () => {
  it("treats NODE_ENV=production as production (Vercel prod + preview both set this)", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "");
    expect(isProductionRuntime()).toBe(true);
    vi.unstubAllEnvs();
  });

  it("treats VERCEL_ENV=production as production even if NODE_ENV is unset", () => {
    vi.stubEnv("NODE_ENV", "");
    vi.stubEnv("VERCEL_ENV", "production");
    expect(isProductionRuntime()).toBe(true);
    vi.unstubAllEnvs();
  });

  it("treats VERCEL_ENV=preview as non-local (preview URLs are public)", () => {
    vi.stubEnv("NODE_ENV", "");
    vi.stubEnv("VERCEL_ENV", "preview");
    expect(isProductionRuntime()).toBe(true);
    vi.unstubAllEnvs();
  });

  it("allows local development (NODE_ENV=development, no VERCEL_ENV)", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VERCEL_ENV", "");
    expect(isProductionRuntime()).toBe(false);
    vi.unstubAllEnvs();
  });
});

describe("seedDevApiKey production gate", () => {
  beforeEach(() => {
    createMock.mockReset();
    findUniqueMock.mockReset();
  });

  it("does NOT touch the database when NODE_ENV=production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    await seedDevApiKey();
    expect(findUniqueMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it("does NOT touch the database when VERCEL_ENV=preview", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VERCEL_ENV", "preview");
    await seedDevApiKey();
    expect(findUniqueMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it("seeds (idempotently) in local development", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VERCEL_ENV", "");
    findUniqueMock.mockResolvedValue(null); // not yet seeded
    createMock.mockResolvedValue({});
    await seedDevApiKey();
    expect(findUniqueMock).toHaveBeenCalledTimes(1);
    expect(createMock).toHaveBeenCalledTimes(1);
    const created = createMock.mock.calls[0][0] as { data: { environment: string; scopes: string } };
    expect(created.data.environment).toBe("development");
    expect(created.data.scopes).toBe("full");
    vi.unstubAllEnvs();
  });

  it("is a no-op when the dev key already exists (idempotent)", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VERCEL_ENV", "");
    findUniqueMock.mockResolvedValue({ id: 1 });
    await seedDevApiKey();
    expect(createMock).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// STRICT-RECHECK ITEM 5 — startup cleanup + verify-gate preview coverage
// ═══════════════════════════════════════════════════════════════════════════
// (The db mock above already covers create/findUnique; updateMany is added
// by re-registering the same module mock with the full shape — vitest hoists
// and dedupes vi.mock on the same path, the LAST registration wins.)

const updateManyMock = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    apiKey: {
      create: (...args: unknown[]) => createMock(...args),
      findUnique: (...args: unknown[]) => findUniqueMock(...args),
      updateMany: (...args: unknown[]) => updateManyMock(...args),
    },
  },
}));

import { cleanupDevApiKey, wellKnownDevKeyHash, WELL_KNOWN_DEV_KEY } from "@/lib/dx/seed-dev-key";

describe("cleanupDevApiKey (startup cleanup, strict recheck item 5)", () => {
  beforeEach(() => {
    updateManyMock.mockReset();
    // HERMETIC RUNTIME PIN: cleanup is gated on a production-like runtime.
    // Without this pin, a concurrently-loaded file on the same worker thread
    // that leaves NODE_ENV=development behind flips the gate and the cleanup
    // no-ops (order-dependent flake). The suite owns its runtime context.
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("revokes pre-existing dev-key rows by well-known hash AND instrumentation-seeded dev keys", async () => {
    updateManyMock.mockResolvedValue({ count: 1 });
    await cleanupDevApiKey();
    expect(updateManyMock).toHaveBeenCalledTimes(1);
    const arg = updateManyMock.mock.calls[0][0] as {
      where: { revokedAt: unknown; OR: unknown[] };
      data: { revokedAt: Date };
    };
    // Only still-active rows are touched (idempotent — already-revoked rows
    // keep their original revokedAt for the audit trail).
    expect(arg.where.revokedAt).toBeNull();
    expect(arg.data.revokedAt instanceof Date).toBe(true);
    const or = arg.where.OR as Array<Record<string, unknown>>;
    expect(or.some((c) => c.keyHash === wellKnownDevKeyHash())).toBe(true);
    expect(
      or.some(
        (c) => (c as { createdBy?: string }).createdBy === "instrumentation" &&
          (c as { environment?: string }).environment === "development",
      ),
    ).toBe(true);
  });

  it("never throws when the DB is unreachable (startup must not crash)", async () => {
    updateManyMock.mockRejectedValue(new Error("P1001 database unreachable"));
    await expect(cleanupDevApiKey()).resolves.toBeUndefined();
  });

  it("the well-known dev key is the documented public constant", () => {
    expect(WELL_KNOWN_DEV_KEY).toBe("mg_test_devkey_0000000000000000000000");
    expect(wellKnownDevKeyHash()).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("verifyApiKey dev-key gate: VERCEL_ENV=preview independent of NODE_ENV (strict recheck item 5)", () => {
  const src = readFileSync("src/lib/dx/api-keys.ts", "utf-8");

  it("uses the shared isProductionLikeRuntime gate (not a bare NODE_ENV check)", () => {
    expect(src).toContain("isProductionLikeRuntime()");
    expect(src).not.toMatch(/NODE_ENV\s*===\s*"production"/);
  });

  it("isProductionLikeRuntime covers VERCEL_ENV=preview with NODE_ENV=development", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VERCEL_ENV", "preview");
    expect(isProductionRuntime()).toBe(true);
    vi.unstubAllEnvs();
  });

  it("instrumentation runs the cleanup on production-like startup (not just skip-seed)", () => {
    const instr = readFileSync("src/instrumentation.ts", "utf-8");
    expect(instr).toContain("cleanupDevApiKey");
  });
});
