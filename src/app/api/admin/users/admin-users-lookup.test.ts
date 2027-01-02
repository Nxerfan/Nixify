import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * RE-AUDIT HIGH (purchase UI / admin grant UI): the manual-activation
 * contract ("Paid plan activation is currently handled manually" — disclosed
 * on /pricing in both locales) previously had NO operator surface: the only
 * grant path was POST /api/admin/users/[userId]/plan and an admin had no way
 * to resolve a userId from an email without direct DB access. This suite
 * pins the lookup endpoint contract that the admin Plan Management panel is
 * built on:
 *
 *   - admin-cookie gated (401 without);
 *   - ?email= validated (400 missing/invalid);
 *   - unknown email → 404 not_found;
 *   - response is BOUNDED: identity + plan state only — the raw select must
 *     never include passwordHash/sessionVersion/lastActiveAt (source-contract).
 */

const h = vi.hoisted(() => ({
  getAdmin: vi.fn(),
  findUnique: vi.fn(),
}));

vi.mock("@/lib/auth/admin", () => ({
  getAdmin: (...a: unknown[]) => h.getAdmin(...a),
}));
vi.mock("@/lib/db", () => ({
  db: { user: { findUnique: (...a: unknown[]) => h.findUnique(...a) } },
}));

import { GET } from "./route";

const OWNED = {
  id: 7,
  email: "user@example.com",
  fullName: "Test User",
  emailVerified: true,
  plan: "PRO",
  planExpiresAt: new Date(Date.now() + 86_400_000),
  planChangedByAdminId: 1,
  planChangedAt: new Date(),
  planChangeReason: "manual activation",
  lockedReason: null,
  lockedUntil: null,
  createdAt: new Date(),
};

function req(email: string | null): any {
  const url = new URL("https://app.test/api/admin/users");
  if (email !== null) url.searchParams.set("email", email);
  return { nextUrl: url };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.getAdmin.mockResolvedValue({ sub: "1", role: "admin" });
  h.findUnique.mockResolvedValue(OWNED);
});

describe("GET /api/admin/users?email= — admin plan-grant lookup", () => {
  it("401 without an admin session (enumeration-proof: lookup never runs)", async () => {
    h.getAdmin.mockResolvedValue(null);
    const res = await req("user@example.com") as any;
    const out = await GET(res);
    expect(out.status).toBe(401);
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it("400 on a missing/invalid ?email=", async () => {
    expect((await GET(req(null))).status).toBe(400);
    expect((await GET(req("not-an-email"))).status).toBe(400);
    expect((await GET(req("a".repeat(400) + "@x.com"))).status).toBe(400);
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it("unknown email → 404 not_found (same contract as account-lock GET)", async () => {
    h.findUnique.mockResolvedValue(null);
    const res = await GET(req("ghost@example.com"));
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error.code).toBe("not_found");
  });

  it("known email → bounded plan-state summary with an effective-plan resolution", async () => {
    const res = await GET(req("user@example.com"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.user.id).toBe(7);
    expect(body.user.effectivePlan).toBe("PRO");
    expect(body.user.planExpired).toBe(false);
    expect(JSON.stringify(body)).not.toContain("passwordHash");
    expect(JSON.stringify(body)).not.toContain("sessionVersion");
    expect(JSON.stringify(body)).not.toContain("lastActiveAt");
  });

  it("an EXPIRED paid plan reports effectivePlan FREE (truthful expiry visibility)", async () => {
    h.findUnique.mockResolvedValue({
      ...OWNED,
      planExpiresAt: new Date(Date.now() - 86_400_000),
    });
    const body = await (await GET(req("user@example.com"))).json();
    expect(body.user.planExpired).toBe(true);
    expect(body.user.effectivePlan).toBe("FREE");
  });

  it("SOURCE CONTRACT: the select must stay bounded (no credential/session fields)", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("src/app/api/admin/users/route.ts", "utf-8");
    expect(src).not.toMatch(/passwordHash:\s*true/);
    expect(src).not.toMatch(/sessionVersion:\s*true/);
    expect(src).not.toMatch(/lastActiveAt:\s*true/);
    // planChangedByAdminId/planChangedAt/planChangeReason surface the audit
    // trail (H16) — they must stay.
    expect(src).toMatch(/planChangedByAdminId:\s*true/);
  });
});
