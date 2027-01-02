import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * RE-AUDIT round 2 — API-key scope allowlist + mandatory max expiry.
 *
 * Pre-fix, POST /api/admin/api-keys accepted ANY scopes string (stored
 * verbatim; free-form tokens are dead labels that LOOK privileged) and ANY
 * expiry — including none (never-expiring keys). The fixed contract:
 *   - every scope token must be in API_KEY_SCOPE_ALLOWLIST; "full"/
 *     "read_only" are standalone;
 *   - a created key ALWAYS has expiresAt: absent → exactly
 *     API_KEY_MAX_TENURE_DAYS; explicit beyond the max → 400 (route) /
 *     ApiKeyPolicyError (library);
 *   - pre-existing NULL-expiry keys are grandfathered by the
 *     20270102060000_api_key_expiry_grandfather migration (createdAt+365d,
 *     auditable SQL — asserted by the structural test below).
 */

const apiKeyCreate = vi.fn(async (args: { data: Record<string, unknown> }) => ({
  id: 1,
  ...args.data,
  environment: args.data.environment as string,
  name: args.data.name as string,
}));

vi.mock("@/lib/db", () => ({
  db: { apiKey: { create: (...a: unknown[]) => apiKeyCreate(...(a as [never])) } },
}));

import {
  createApiKey,
  validateApiKeyScopes,
  ApiKeyPolicyError,
  API_KEY_SCOPE_ALLOWLIST,
  API_KEY_MAX_TENURE_DAYS,
} from "@/lib/dx/api-keys";
import { readFileSync } from "node:fs";
import { join } from "node:path";

beforeEach(() => {
  apiKeyCreate.mockClear();
});

describe("scope allowlist", () => {
  it("accepts every allowlisted token (single and comma-separated)", () => {
    for (const t of API_KEY_SCOPE_ALLOWLIST) {
      expect(() => validateApiKeyScopes(t)).not.toThrow();
    }
    expect(() => validateApiKeyScopes("otp:send,otp:verify")).not.toThrow();
  });

  it("rejects unknown/dead-label scopes (fail-old: any string was stored verbatim)", () => {
    expect(() => validateApiKeyScopes("admin:everything")).toThrow(ApiKeyPolicyError);
    expect(() => validateApiKeyScopes("*")).toThrow(ApiKeyPolicyError);
    expect(() => validateApiKeyScopes("full,otp:send")).toThrow(/standalone/);
    expect(() => validateApiKeyScopes("read_only,otp:verify")).toThrow(/standalone/);
    expect(() => validateApiKeyScopes("")).toThrow(/at least one/);
  });
});

describe("mandatory max expiry", () => {
  it("absent expiresAt gets exactly the max tenure (never-expiring keys are uncreatable)", async () => {
    await createApiKey({ name: "k", environment: "production" });
    const arg = apiKeyCreate.mock.calls[0]![0] as { data: { expiresAt: Date } };
    const expected = Date.now() + API_KEY_MAX_TENURE_DAYS * 24 * 60 * 60 * 1000;
    // Within a minute of the exact policy horizon.
    expect(Math.abs(arg.data.expiresAt.getTime() - expected)).toBeLessThan(60_000);
  });

  it("an explicit expiry beyond the max is REJECTED, not clamped", async () => {
    const tooFar = new Date(Date.now() + (API_KEY_MAX_TENURE_DAYS + 1) * 24 * 60 * 60 * 1000);
    await expect(
      createApiKey({ name: "k", environment: "production", expiresAt: tooFar }),
    ).rejects.toBeInstanceOf(ApiKeyPolicyError);
    expect(apiKeyCreate).not.toHaveBeenCalled();
  });

  it("an explicit expiry within the max is honored", async () => {
    const soon = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await createApiKey({ name: "k", environment: "production", expiresAt: soon });
    const arg = apiKeyCreate.mock.calls[0]![0] as { data: { expiresAt: Date } };
    expect(arg.data.expiresAt).toBe(soon);
  });

  it("scope validation runs BEFORE any DB write", async () => {
    await expect(
      createApiKey({ name: "k", environment: "production", scopes: "root:all" }),
    ).rejects.toBeInstanceOf(ApiKeyPolicyError);
    expect(apiKeyCreate).not.toHaveBeenCalled();
  });
});

describe("grandfather migration is present and explicit", () => {
  it("20270102060000_api_key_expiry_grandfather backfills NULL expiry to createdAt+365d", () => {
    const sql = readFileSync(
      join(process.cwd(), "prisma", "migrations", "20270102060000_api_key_expiry_grandfather", "migration.sql"),
      "utf-8",
    );
    expect(sql).toMatch(/UPDATE "ApiKey"/);
    expect(sql).toMatch(/"expiresAt" IS NULL/);
    expect(sql).toMatch(/365 days/);
    // Explicit policy comment present (auditable intent).
    expect(sql).toMatch(/GRANDFATHERED/i);
  });
});
