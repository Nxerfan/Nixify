import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * RE-AUDIT (theme cluster) — GET /api/admin/themes/list route tests.
 *
 * Pins two fixes:
 *   1. GUARDED PARSE — th.config was parsed with a BARE JSON.parse: one
 *      corrupt row 500'd the entire listing. The route must contain the
 *      failure truthfully (row stays listed, config:null + configCorrupt).
 *   2. PAGINATION CAP — the findMany was UNCAPPED; it must pass take:200 and
 *      report `total` + `truncated` truthfully.
 *
 * Pure unit tests (prisma + auth mocked, no DB).
 */

const h = vi.hoisted(() => ({
  resolveThemesViewer: vi.fn(),
  findMany: vi.fn(),
  count: vi.fn(),
}));

vi.mock("@/lib/themes-auth", () => ({
  resolveThemesViewer: (...a: unknown[]) => h.resolveThemesViewer(...a),
}));
vi.mock("@/lib/db", () => ({
  db: {
    emailTheme: {
      findMany: (...a: unknown[]) => h.findMany(...a),
      count: (...a: unknown[]) => h.count(...a),
    },
  },
}));

import { GET } from "./route";

const USER_VIEWER = {
  ok: true,
  mode: "user" as const,
  userId: 7,
  scope: { userId: 7 },
  canModify: (owner: number | null) => owner === 7,
};

function row(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 1,
    userId: 7,
    name: "My theme",
    templateId: "minimal",
    isPro: false,
    isActive: false,
    purpose: "signup",
    config: JSON.stringify({ branding: { primaryColor: "#112233" } }),
    createdAt: new Date("2025-01-01"),
    updatedAt: new Date("2025-01-02"),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.resolveThemesViewer.mockResolvedValue(USER_VIEWER);
  h.count.mockResolvedValue(1);
});

describe("GET /api/admin/themes/list — guarded config parse", () => {
  it("does NOT 500 on a corrupt config row — flags it truthfully (fail-old: bare JSON.parse threw)", async () => {
    h.findMany.mockResolvedValue([row({ config: '{"header":{"backgroundColor":' })]);
    const res = await GET();
    // fail-old: the pre-fix route threw a SyntaxError out of GET (unhandled
    // → 500). The fixed route resolves with a truthful guarded response.
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.themes).toHaveLength(1);
    expect(body.themes[0].config).toBeNull();
    expect(body.themes[0].configCorrupt).toBe(true);
    // The row's identity is still visible so an operator can locate it.
    expect(body.themes[0].id).toBe(1);
    expect(body.themes[0].name).toBe("My theme");
  });

  it("parses valid configs exactly as before (existing behavior preserved)", async () => {
    h.findMany.mockResolvedValue([row()]);
    const body = await (await GET()).json();
    expect(body.themes[0].config).toEqual({ branding: { primaryColor: "#112233" } });
    expect(body.themes[0]).not.toHaveProperty("configCorrupt");
    expect(body.themes[0].canModify).toBe(true);
  });
});

describe("GET /api/admin/themes/list — pagination cap", () => {
  it("caps findMany at take:200 and reports a truthful truncated indicator (fail-old: no take was passed)", async () => {
    // Simulate a table with 350 rows: the DB (respecting take) returns 200.
    h.findMany.mockResolvedValue(
      Array.from({ length: 200 }, (_, i) => row({ id: i + 1 })),
    );
    h.count.mockResolvedValue(350);
    const res = await GET();
    expect(res.status).toBe(200);
    // fail-old: the pre-fix route called findMany WITHOUT a take cap.
    expect(h.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 200 }),
    );
    const body = await res.json();
    expect(body.themes).toHaveLength(200);
    expect(body.total).toBe(350);
    expect(body.truncated).toBe(true);
  });

  it("reports truncated:false when everything fits", async () => {
    h.findMany.mockResolvedValue([row()]);
    h.count.mockResolvedValue(1);
    const body = await (await GET()).json();
    expect(body.total).toBe(1);
    expect(body.truncated).toBe(false);
  });

  it("scopes user listings to own + system themes (existing behavior preserved)", async () => {
    h.findMany.mockResolvedValue([]);
    await GET();
    expect(h.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { OR: [{ userId: 7 }, { userId: null }] },
      }),
    );
  });
});
