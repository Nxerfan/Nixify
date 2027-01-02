import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * RE-AUDIT (theme cluster) — /api/admin/themes/active route tests.
 *
 * Pins:
 *   1. GET pagination cap — the active-themes findMany was UNCAPPED; it must
 *      pass take:200 and report `total` + `truncated` truthfully.
 *   2. SYSTEM-THEME SCOPE (owner mode) — an owner-scoped activate can never
 *      touch a system theme (userId=null): the pre-flight canModify() rejects
 *      it, and the transaction's updateMany where-clauses are userId-scoped
 *      so even a pre-flight/drift race cannot flip a system row.
 *   3. L3 ordering pin — a nonexistent theme id 404s BEFORE the
 *      DYNAMIC_THEME_RULES gate (no gate-first 403 for a nonexistent id).
 *   4. Admin-mode activation semantics — documented global/system scope (no
 *      owner-targeted op exists in admin mode, so nothing to scope).
 *
 * Pure unit tests (prisma + auth + entitlements mocked, no DB).
 */

const h = vi.hoisted(() => ({
  resolveThemesViewer: vi.fn(),
  canAccess: vi.fn(),
  findUnique: vi.fn(),
  findMany: vi.fn(),
  count: vi.fn(),
  updateMany: vi.fn(),
  $transaction: vi.fn(),
}));

vi.mock("@/lib/themes-auth", () => ({
  resolveThemesViewer: (...a: unknown[]) => h.resolveThemesViewer(...a),
}));
vi.mock("@/lib/db", () => ({
  db: {
    emailTheme: {
      findUnique: (...a: unknown[]) => h.findUnique(...a),
      findMany: (...a: unknown[]) => h.findMany(...a),
      count: (...a: unknown[]) => h.count(...a),
      updateMany: (...a: unknown[]) => h.updateMany(...a),
    },
    $transaction: (...a: unknown[]) => h.$transaction(...a),
  },
}));
vi.mock("@/lib/entitlements/engine", () => ({
  canAccess: (...a: unknown[]) => h.canAccess(...a),
}));

import { GET, POST } from "./route";

const USER_VIEWER = {
  ok: true,
  mode: "user" as const,
  userId: 7,
  scope: { userId: 7 },
  canModify: (owner: number | null) => owner === 7,
};

const ADMIN_VIEWER = {
  ok: true,
  mode: "admin" as const,
  userId: null,
  scope: {},
  canModify: () => true, // admin can modify any theme (incl. system rows)
};

function themeRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 9,
    userId: 7,
    name: "My theme",
    templateId: "minimal",
    isPro: false,
    isActive: false,
    purpose: "signup",
    config: "{}",
    createdAt: new Date("2025-01-01"),
    updatedAt: new Date("2025-01-02"),
    ...overrides,
  };
}

function post(body: unknown): Request {
  return new Request("https://app.test/api/admin/themes/active", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

// The route passes this tx object into db.$transaction's callback.
const TX = { emailTheme: { updateMany: h.updateMany } };

beforeEach(() => {
  // resetAllMocks (not clearAllMocks): the once-queues used by the rollback
  // test must not leak into subsequent cases.
  vi.resetAllMocks();
  h.resolveThemesViewer.mockResolvedValue(USER_VIEWER);
  h.canAccess.mockResolvedValue({ allowed: true, plan: "PRO" });
  h.updateMany.mockResolvedValue({ count: 1 });
  h.$transaction.mockImplementation(
    async (cb: (tx: unknown) => Promise<unknown>) => cb(TX),
  );
});

describe("POST /api/admin/themes/active — system themes cannot be touched owner-side (RE-AUDIT, test-only)", () => {
  it("owner activation of a SYSTEM theme (userId=null) → 403 and NO transaction (system row untouched)", async () => {
    h.findUnique.mockResolvedValue(themeRow({ id: 5, userId: null }));
    const res = await POST(post({ id: 5, purpose: "signup" }));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("forbidden");
    // The system row must be untouched: the activation transaction never ran.
    expect(h.$transaction).not.toHaveBeenCalled();
    expect(h.updateMany).not.toHaveBeenCalled();
    // fail-old: before the ownership pre-flight + scoped writes existed, this
    // request reached an UNSCOPED update({ where: { id } }) and flipped the
    // system theme for every recipient.
  });

  it("defense-in-depth: the activation where-clauses are userId-scoped so a drift race cannot hit system rows", async () => {
    // Pre-flight passes on an OWNED row; the transaction clauses themselves
    // must still be owner-scoped (fail-old: the pre-fix code wrote
    // update({ where: { id } }) / deactivated without an owner filter).
    h.findUnique.mockResolvedValue(themeRow({ id: 9, userId: 7 }));
    const res = await POST(post({ id: 9, purpose: "signup" }));
    expect(res.status).toBe(200);

    expect(h.updateMany).toHaveBeenCalledTimes(2);
    const [deactivate, activate] = h.updateMany.mock.calls.map(
      (c: unknown[]) => c[0] as { where: Record<string, unknown> },
    );
    // Deactivate-scope: this user's active themes only — a system theme
    // (userId=null) can never match `userId: 7`.
    expect(deactivate.where).toMatchObject({ purpose: "signup", isActive: true, userId: 7 });
    // Activate-scope: id AND owner — userId:null system rows can never match.
    expect(activate.where).toEqual({ id: 9, userId: 7 });
  });

  it("a vanished/not-owned row inside the transaction rolls back with 404 (existing atomicity pin)", async () => {
    h.findUnique.mockResolvedValue(themeRow({ id: 9, userId: 7 }));
    h.updateMany
      .mockResolvedValueOnce({ count: 1 }) // deactivate ok
      .mockResolvedValueOnce({ count: 0 }); // activate missed → rollback
    const res = await POST(post({ id: 9, purpose: "signup" }));
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("not_found");
  });

  it("admin activation stays GLOBAL/system-scoped BY DESIGN (no owner-targeted op to scope — RE-AUDIT 6 verdict: already safe)", async () => {
    h.resolveThemesViewer.mockResolvedValue(ADMIN_VIEWER);
    h.findUnique.mockResolvedValue(themeRow({ id: 5, userId: null })); // system theme
    const res = await POST(post({ id: 5, purpose: "signup" }));
    expect(res.status).toBe(200);
    const [deactivate, activate] = h.updateMany.mock.calls.map(
      (c: unknown[]) => c[0] as { where: Record<string, unknown> },
    );
    // Admin deactivates globally for the purpose and activates the selected
    // system row — documented admin semantics ("admin activations are global
    // system-theme activations by design"), NOT an owner-targeted side effect.
    expect(deactivate.where).toEqual({ purpose: "signup", isActive: true });
    expect(activate.where).toEqual({ id: 5 });
  });
});

describe("POST /api/admin/themes/active — ownership resolves before the plan gate (L3 pin)", () => {
  it("nonexistent id → 404 not_found even for a non-entitled user (never a gate-first 403)", async () => {
    h.findUnique.mockResolvedValue(null);
    h.canAccess.mockResolvedValue({ allowed: false, plan: "FREE" });
    const res = await POST(post({ id: 999, purpose: "signup" }));
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("not_found");
    // The gate never ran — ownership was proven first.
    expect(h.canAccess).not.toHaveBeenCalled();
  });

  it("entitlement gate still blocks a legitimately-owned theme for FREE users (response unchanged)", async () => {
    h.findUnique.mockResolvedValue(themeRow({ id: 9, userId: 7 }));
    h.canAccess.mockResolvedValue({ allowed: false, plan: "FREE" });
    const res = await POST(post({ id: 9, purpose: "signup" }));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("forbidden");
  });
});

describe("GET /api/admin/themes/active — pagination cap", () => {
  it("caps findMany at take:200 and reports truthful total/truncated (fail-old: no take was passed)", async () => {
    h.findMany.mockResolvedValue(
      Array.from({ length: 200 }, (_, i) => themeRow({ id: i + 1 })),
    );
    h.count.mockResolvedValue(260);
    const res = await GET();
    expect(res.status).toBe(200);
    // fail-old: the pre-fix route called findMany WITHOUT a take cap.
    expect(h.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 200 }),
    );
    const body = await res.json();
    expect(body.active).toHaveLength(200);
    expect(body.total).toBe(260);
    expect(body.truncated).toBe(true);
  });

  it("user listings stay scoped to own + system active themes (existing behavior preserved)", async () => {
    h.findMany.mockResolvedValue([]);
    h.count.mockResolvedValue(0);
    await GET();
    expect(h.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { isActive: true, OR: [{ userId: 7 }, { userId: null }] },
      }),
    );
    expect(h.count).toHaveBeenCalledWith({
      where: { isActive: true, OR: [{ userId: 7 }, { userId: null }] },
    });
  });
});
