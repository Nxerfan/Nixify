import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * RE-AUDIT (theme cluster) — POST /api/admin/brand-kit defaultFont boundary.
 *
 * DEFECT: `defaultFont` was `z.string().optional()` — ANY string was persisted
 * and later flowed into the email renderer's font-family CSS. The fix
 * constrains it with the SAME FONT_FAMILY_RE allowlist the email-themes
 * schema enforces for branding.defaultFont (imported, not duplicated).
 *
 * These are pure unit tests (prisma + auth + entitlements mocked, no DB).
 */

const h = vi.hoisted(() => ({
  resolveThemesViewer: vi.fn(),
  canAccess: vi.fn(),
  findUnique: vi.fn(),
  create: vi.fn(),
  upsert: vi.fn(),
}));

vi.mock("@/lib/themes-auth", () => ({
  resolveThemesViewer: (...a: unknown[]) => h.resolveThemesViewer(...a),
}));
vi.mock("@/lib/db", () => ({
  db: {
    brandKit: {
      findUnique: (...a: unknown[]) => h.findUnique(...a),
      create: (...a: unknown[]) => h.create(...a),
      upsert: (...a: unknown[]) => h.upsert(...a),
    },
  },
}));
vi.mock("@/lib/entitlements/engine", () => ({
  canAccess: (...a: unknown[]) => h.canAccess(...a),
}));

import { POST } from "./route";

const USER_VIEWER = {
  ok: true,
  mode: "user" as const,
  userId: 7,
  scope: { userId: 7 },
  canModify: (owner: number | null) => owner === 7,
};

const KIT = {
  id: 1,
  userId: 7,
  appName: "Acme",
  primaryColor: "#059669",
  secondaryColor: "#0f172a",
  accentColor: "#f59e0b",
  defaultFont: "Inter",
};

function post(body: unknown): Request {
  return new Request("https://app.test/api/admin/brand-kit", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.resolveThemesViewer.mockResolvedValue(USER_VIEWER);
  h.canAccess.mockResolvedValue({ allowed: true, plan: "PRO" });
  h.upsert.mockImplementation(async ({ create }: { create: Record<string, unknown> }) => ({
    ...KIT,
    ...create,
  }));
});

describe("POST /api/admin/brand-kit — defaultFont font allowlist", () => {
  it("accepts a valid font name and persists it", async () => {
    const res = await POST(post({ appName: "Acme", defaultFont: "Inter" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.brandKit.defaultFont).toBe("Inter");
    expect(h.upsert).toHaveBeenCalledTimes(1);
  });

  it("accepts a real multi-token font stack (regex allows commas)", async () => {
    const res = await POST(post({ defaultFont: "Inter, sans-serif" }));
    expect(res.status).toBe(200);
  });

  it("rejects a CSS-injection payload with 400 (fail-old: unbounded z.string() stored it)", async () => {
    const res = await POST(post({ defaultFont: 'Comic Sans";drop' }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("validation_failed");
    // Rejected at the boundary — nothing persisted.
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it("rejects an oversized font (>80) and an empty string", async () => {
    expect((await POST(post({ defaultFont: "a".repeat(81) }))).status).toBe(400);
    expect((await POST(post({ defaultFont: "" }))).status).toBe(400);
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it("accepts an absent defaultFont (schema marks it optional — route defaults to Inter on create)", async () => {
    const res = await POST(post({ appName: "Acme" }));
    expect(res.status).toBe(200);
    expect(h.upsert).toHaveBeenCalledTimes(1);
  });

  it("still enforces the PRO+ BRAND_KIT entitlement before parsing (403 for FREE)", async () => {
    h.canAccess.mockResolvedValue({ allowed: false, plan: "FREE" });
    const res = await POST(post({ defaultFont: "Inter" }));
    expect(res.status).toBe(403);
    expect(h.upsert).not.toHaveBeenCalled();
  });
});
