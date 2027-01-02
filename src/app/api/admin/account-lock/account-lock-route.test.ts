import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * RE-AUDIT: admin lock CAS / false success — route contract.
 *
 * Pre-fix POST /api/admin/account-lock answered 200 "Account <email> locked."
 * even for a NONEXISTENT email (the updateMany {count} was ignored both in
 * the route and in adminLockAccount/adminUnlockAccount, and a false
 * account_locked_admin audit row was written). The fixed contract:
 *   - unknown email            → 404 not_found (mirrors GET's 404);
 *   - known email, state change → 200 with changed:true;
 *   - known email, no change    → 200 with changed:false (truthful no-op).
 * The exact bypass path (fail-old by construction): the old route never
 * returned 404 for any email and never emitted `changed` at all.
 */

const { updateMany, findUnique, apiKeyUpdateMany, getAdmin } = vi.hoisted(() => ({
  updateMany: vi.fn(),
  findUnique: vi.fn(),
  apiKeyUpdateMany: vi.fn(async () => ({ count: 0 })),
  getAdmin: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: { user: { updateMany, findUnique }, apiKey: { updateMany: apiKeyUpdateMany } },
}));

vi.mock("@/lib/auth/admin", () => ({ getAdmin: (...a: unknown[]) => getAdmin(...a) }));

vi.mock("@/lib/security/index", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/security/index")>();
  return { ...actual, logEvent: vi.fn() }; // swallow audit writes (no securityEvent mock)
});

import { POST } from "./route";

function post(body: unknown): Promise<Response> {
  return POST(new Request("http://localhost/api/admin/account-lock", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as any);
}

beforeEach(() => {
  vi.clearAllMocks();
  getAdmin.mockResolvedValue({ id: 1, role: "admin" });
  findUnique.mockResolvedValue(null);
});

describe("POST /api/admin/account-lock — false success removed", () => {
  it("unknown email → 404 (pre-fix: 200 'Account <email> locked.')", async () => {
    updateMany.mockResolvedValue({ count: 0 });
    const res = await post({ email: "ghost@test.com", action: "lock" });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe("not_found");
    // No H3 side effects for an account that does not exist.
    expect(apiKeyUpdateMany).not.toHaveBeenCalled();
  });

  it("unknown email on unlock → 404 (pre-fix: 200 'unlocked.')", async () => {
    updateMany.mockResolvedValue({ count: 0 });
    const res = await post({ email: "ghost@test.com", action: "unlock" });
    expect(res.status).toBe(404);
  });

  it("known email → 200 changed:true; H3 key revocation only for real changes", async () => {
    updateMany.mockResolvedValue({ count: 1 });
    findUnique.mockResolvedValue({ id: 7 });
    const res = await post({ email: "real@test.com", action: "lock" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.changed).toBe(true);
    // The H3 side-effect ran (key revocation) — it is skipped on 0-row updates.
    expect(apiKeyUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 7, revokedAt: null } }),
    );
  });

  it("known but already-locked email → 200 changed:false (truthful no-op, not a fake lock)", async () => {
    // updateMany matched 0 rows (no-downgrade/no-op), but the account exists.
    updateMany.mockResolvedValue({ count: 0 });
    findUnique.mockResolvedValue({ id: 7 });
    const res = await post({ email: "already@test.com", action: "lock" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.changed).toBe(false);
    // A no-op lock must NOT re-run the H3 revocation side effects.
    expect(apiKeyUpdateMany).not.toHaveBeenCalled();
  });
});
