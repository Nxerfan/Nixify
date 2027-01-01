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

const findUniqueMock = vi.fn<(...args: unknown[]) => Promise<unknown>>();
// Deep-audit H3: verifyApiKey now also loads the OWNING user's lock state on
// every key request. Mock returns an unlocked owner by default; individual
// tests override it.
type OwnerLockState = { lockedReason: string | null; lockedUntil: Date | null };
const userFindUniqueMock = vi.fn(async (): Promise<OwnerLockState | null> => ({
  lockedReason: null,
  lockedUntil: null,
}));

vi.mock("@/lib/db", () => ({
  db: {
    apiKey: {
      findUnique: (...args: unknown[]) => findUniqueMock(...(args as [])),
      update: vi.fn(() => Promise.resolve({})),
    },
    user: {
      findUnique: (...args: unknown[]) => userFindUniqueMock(...(args as [])),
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
    userFindUniqueMock.mockReset();
    userFindUniqueMock.mockResolvedValue({ lockedReason: null, lockedUntil: null });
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

describe("verifyApiKey account-state enforcement (deep-audit H3)", () => {
  const baseKey = {
    id: 21,
    keyHash: hashKey(LIVE_KEY),
    prefix: LIVE_KEY.slice(0, 12),
    name: "owner key",
    environment: "production",
    scopes: "full",
    userId: 42,
    revokedAt: null,
    expiresAt: null,
    lastUsedAt: null,
    lastUsedIp: null,
    createdAt: new Date(),
  };

  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "production");
    findUniqueMock.mockReset();
    findUniqueMock.mockResolvedValue({ ...baseKey });
    userFindUniqueMock.mockReset();
    userFindUniqueMock.mockResolvedValue({ lockedReason: null, lockedUntil: null });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("allows the key when the owning account is unlocked", async () => {
    userFindUniqueMock.mockResolvedValue({ lockedReason: null, lockedUntil: null });
    const result = await verifyApiKey(LIVE_KEY, "1.2.3.4");
    expect(result.ok).toBe(true);
  });

  it("rejects the key when the owner is under an ACTIVE brute-force lock (temporary)", async () => {
    userFindUniqueMock.mockResolvedValue({
      lockedReason: "brute_force",
      lockedUntil: new Date(Date.now() + 15 * 60 * 1000),
    });
    const result = await verifyApiKey(LIVE_KEY, "1.2.3.4");
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("account_locked");
  });

  it("rejects the key when the owner has a PERMANENT admin lock (lockedUntil=null)", async () => {
    userFindUniqueMock.mockResolvedValue({
      lockedReason: "admin",
      lockedUntil: null,
    });
    const result = await verifyApiKey(LIVE_KEY, "1.2.3.4");
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("account_locked");
  });

  it("allows the key when an old brute-force lock has EXPIRED (auto-unlock semantics)", async () => {
    userFindUniqueMock.mockResolvedValue({
      lockedReason: "brute_force",
      lockedUntil: new Date(Date.now() - 1000),
    });
    const result = await verifyApiKey(LIVE_KEY, "1.2.3.4");
    expect(result.ok).toBe(true);
  });

  it("fails CLOSED when the owning user no longer exists (orphan credential → revoked)", async () => {
    userFindUniqueMock.mockResolvedValue(null);
    const result = await verifyApiKey(LIVE_KEY, "1.2.3.4");
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("revoked");
  });

  it("does NOT load owner state for ownerless system keys (userId=null)", async () => {
    findUniqueMock.mockResolvedValue({ ...baseKey, userId: null });
    const result = await verifyApiKey(LIVE_KEY, "1.2.3.4");
    expect(result.ok).toBe(true);
    expect(userFindUniqueMock).not.toHaveBeenCalled();
  });
});
