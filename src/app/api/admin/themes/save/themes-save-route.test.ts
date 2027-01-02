import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * RE-AUDIT L3 — POST /api/admin/themes/save: ownership-404 BEFORE the
 * entitlement gates (behavioral route test; the structural contract is also
 * pinned in src/lib/security/l3-ownership-before-entitlement.test.ts).
 *
 * DEFECT (fail-old): the route ran the EMAIL_CONTENT/BRANDING_VISUAL gates
 * BEFORE the ownership probe, so a plan-gated user POSTing to a foreign or
 * nonexistent theme id got a gate-first 403 ("Custom branding is not
 * available on your plan") instead of the uniform ownership-404 / ownership
 * 403. The fix reorders ONLY — gate logic and the responses for
 * legitimately-owned non-entitled users are unchanged.
 *
 * Pure unit tests (prisma + auth + entitlements mocked, no DB).
 */

const h = vi.hoisted(() => ({
  resolveThemesViewer: vi.fn(),
  canAccess: vi.fn(),
  createResourceWithCapacity: vi.fn(),
  checkResourceCapacity: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
}));

vi.mock("@/lib/themes-auth", () => ({
  resolveThemesViewer: (...a: unknown[]) => h.resolveThemesViewer(...a),
}));
vi.mock("@/lib/db", () => ({
  db: {
    emailTheme: {
      findUnique: (...a: unknown[]) => h.findUnique(...a),
      update: (...a: unknown[]) => h.update(...a),
      create: (...a: unknown[]) => h.create(...a),
    },
  },
}));
vi.mock("@/lib/entitlements/engine", () => ({
  canAccess: (...a: unknown[]) => h.canAccess(...a),
}));
vi.mock("@/lib/entitlements/resource-capacity", () => ({
  createResourceWithCapacity: (...a: unknown[]) => h.createResourceWithCapacity(...a),
  checkResourceCapacity: (...a: unknown[]) => h.checkResourceCapacity(...a),
}));

import { POST } from "./route";

function viewer(userId: number | null) {
  return {
    ok: true,
    mode: userId === null ? ("admin" as const) : ("user" as const),
    userId,
    scope: userId === null ? {} : { userId },
    canModify: (owner: number | null) => userId === null || owner === userId,
  };
}

const STORED = {
  id: 42,
  userId: 7,
  name: "My theme",
  templateId: "minimal",
  isPro: false,
  isActive: false,
  purpose: "signup",
  config: JSON.stringify({ content: { title: "Old" } }),
  createdAt: new Date(),
  updatedAt: new Date(),
};

function saveReq(body: unknown): Request {
  return new Request("https://app.test/api/admin/themes/save", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

// A config that trips the BRANDING_VISUAL presence gate.
const BRANDING_CONFIG = { branding: { primaryColor: "#112233" } };

beforeEach(() => {
  // resetAllMocks (not clearAllMocks): the once-queues used by the gate
  // sequencing tests must not leak into the next case.
  vi.resetAllMocks();
  h.resolveThemesViewer.mockResolvedValue(viewer(7));
  h.canAccess.mockResolvedValue({ allowed: true, plan: "PRO" });
  h.update.mockResolvedValue({ id: 42, name: "My theme" });
});

describe("POST /api/admin/themes/save — ownership before entitlement (L3)", () => {
  it("nonexistent id + non-entitled user → 404 not_found, gates never run (fail-old: gate-first 403)", async () => {
    h.findUnique.mockResolvedValue(null);
    h.canAccess.mockResolvedValue({ allowed: false, plan: "FREE" });
    const res = await POST(
      saveReq({ id: 999, name: "X", templateId: "minimal", config: BRANDING_CONFIG }),
    );
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe("not_found");
    // Ownership was resolved first — the plan gate never executed.
    expect(h.canAccess).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it("foreign id + non-entitled user → ownership 403, not the gate 403 (fail-old: gate message leaked)", async () => {
    h.findUnique.mockResolvedValue({ ...STORED, userId: 999 }); // someone else's theme
    h.canAccess.mockResolvedValue({ allowed: false, plan: "FREE" });
    const res = await POST(
      saveReq({ id: 42, name: "X", templateId: "minimal", config: BRANDING_CONFIG }),
    );
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("forbidden");
    // The ownership message — NOT the pre-fix gate message
    // ("Custom branding is not available on your plan").
    expect(body.message).toBe("You do not own this theme.");
    expect(h.canAccess).not.toHaveBeenCalled();
  });

  it("owned id + non-entitled user → the SAME gate 403 as before (ordering only, gate logic untouched)", async () => {
    h.findUnique.mockResolvedValue(STORED);
    h.canAccess.mockResolvedValue({ allowed: false, plan: "FREE" });
    const res = await POST(
      saveReq({ id: 42, name: "X", templateId: "minimal", config: BRANDING_CONFIG }),
    );
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.message).toBe("Custom branding is not available on your plan.");
    expect(h.canAccess).toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it("owned id + non-entitled user + changed text content → the SAME content-gate 403 (unchanged)", async () => {
    h.findUnique.mockResolvedValue(STORED);
    h.canAccess
      .mockResolvedValueOnce({ allowed: false, plan: "FREE" }) // EMAIL_CONTENT
      .mockResolvedValueOnce({ allowed: false, plan: "FREE" }); // BRANDING_VISUAL (not reached)
    const res = await POST(
      saveReq({ id: 42, name: "X", templateId: "minimal", config: { content: { title: "New" } } }),
    );
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.message).toBe("Editing email content is not available on your plan.");
  });

  it("owned id + entitled user → update proceeds (happy path preserved)", async () => {
    h.findUnique.mockResolvedValue(STORED);
    const res = await POST(
      saveReq({ id: 42, name: "Renamed", templateId: "minimal", config: BRANDING_CONFIG }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.message).toBe("Theme updated");
    expect(h.update).toHaveBeenCalledTimes(1);
    // Config persisted is the SCHEMA-PARSED config (existing guarantee).
    expect(JSON.parse(h.update.mock.calls[0][0].data.config)).toEqual(BRANDING_CONFIG);
  });

  it("a corrupt stored config does not break the update path (guarded parse preserved)", async () => {
    h.findUnique.mockResolvedValue({ ...STORED, config: "{corrupt" });
    const res = await POST(
      saveReq({ id: 42, name: "X", templateId: "minimal", config: { content: { title: "New" } } }),
    );
    // existingConfig becomes null → any content copy counts as changed → the
    // content gate still fires (FREE) — but no 500.
    expect([200, 403]).toContain(res.status);
    expect(res.status).not.toBe(500);
  });
});
