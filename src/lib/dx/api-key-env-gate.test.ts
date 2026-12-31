import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/**
 * API-key ENVIRONMENT GATE regression tests (audit fix).
 *
 * Proves that `verifyApiKey` REJECTS development-environment keys whenever
 * the server runs in production — regardless of how such a row ended up in
 * the database (stale seed, import, admin mistake). The well-known seeded dev
 * key (`mg_test_devkey_…`, scopes=full, userId=null → unlimited entitlement)
 * would otherwise be a standing public credential on every production
 * deployment, putting the OTP API into sandbox mode (plaintext codes).
 *
 * Pure unit tests — NO database. They run in the generic CI job.
 */

const findUniqueMock = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    apiKey: {
      findUnique: (...args: unknown[]) => findUniqueMock(...args),
      update: vi.fn(() => Promise.resolve({})),
    },
  },
}));

import { verifyApiKey, hashKey } from "@/lib/dx/api-keys";

const DEV_KEY = "mg_test_devkey_0000000000000000000000";
const LIVE_KEY = "mg_live_abcdefghij0123456789";

describe("verifyApiKey environment gate", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    findUniqueMock.mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects a development key when NODE_ENV=production (reason env_mismatch)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    findUniqueMock.mockResolvedValue({
      id: 7,
      keyHash: hashKey(DEV_KEY),
      prefix: DEV_KEY.slice(0, 12),
      name: "Dev SDK key (seeded)",
      environment: "development",
      scopes: "full",
      userId: null,
      revokedAt: null,
      expiresAt: null,
      lastUsedAt: null,
      lastUsedIp: null,
      createdAt: new Date(),
    });
    const result = await verifyApiKey(DEV_KEY, "1.2.3.4");
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("env_mismatch");
  });

  it("allows the SAME development key when NODE_ENV=development (local sandbox intact)", async () => {
    vi.stubEnv("NODE_ENV", "development");
    findUniqueMock.mockResolvedValue({
      id: 7,
      keyHash: hashKey(DEV_KEY),
      prefix: DEV_KEY.slice(0, 12),
      name: "Dev SDK key (seeded)",
      environment: "development",
      scopes: "full",
      userId: 42,
      revokedAt: null,
      expiresAt: null,
      lastUsedAt: null,
      lastUsedIp: null,
      createdAt: new Date(),
    });
    const result = await verifyApiKey(DEV_KEY, "1.2.3.4");
    expect(result.ok).toBe(true);
    expect(result.environment).toBe("development");
  });

  it("allows a production key when NODE_ENV=production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    findUniqueMock.mockResolvedValue({
      id: 8,
      keyHash: hashKey(LIVE_KEY),
      prefix: LIVE_KEY.slice(0, 12),
      name: "prod key",
      environment: "production",
      scopes: "full",
      userId: 42,
      revokedAt: null,
      expiresAt: null,
      lastUsedAt: null,
      lastUsedIp: null,
      createdAt: new Date(),
    });
    const result = await verifyApiKey(LIVE_KEY, "1.2.3.4");
    expect(result.ok).toBe(true);
  });

  it("checks the env gate AFTER revocation/expiry (revoked dev key still reports key_revoked)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    findUniqueMock.mockResolvedValue({
      id: 9,
      keyHash: hashKey(DEV_KEY),
      prefix: DEV_KEY.slice(0, 12),
      name: "revoked dev key",
      environment: "development",
      scopes: "full",
      userId: null,
      revokedAt: new Date(),
      expiresAt: null,
      lastUsedAt: null,
      lastUsedIp: null,
      createdAt: new Date(),
    });
    const result = await verifyApiKey(DEV_KEY, "1.2.3.4");
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("revoked");
  });
});
