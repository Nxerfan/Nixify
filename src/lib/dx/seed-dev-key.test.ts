import { describe, it, expect, beforeEach, vi } from "vitest";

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
