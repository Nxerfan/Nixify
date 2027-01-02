import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * RE-AUDIT (theme cluster) — GET /api/admin/webhooks endpoint-listing cap.
 *
 * The endpoint findMany was UNCAPPED (only the nested deliveries were capped
 * at 20). This suite pins the parent-row take cap. ONLY the GET listing
 * branch is covered here — the POST/DELETE branches are untouched by this
 * fix and owned by their existing contract tests.
 *
 * Pure unit tests (prisma + auth mocked, no DB).
 */

const h = vi.hoisted(() => ({
  resolveThemesViewer: vi.fn(),
  findMany: vi.fn(),
}));

vi.mock("@/lib/themes-auth", () => ({
  resolveThemesViewer: (...a: unknown[]) => h.resolveThemesViewer(...a),
}));
vi.mock("@/lib/db", () => ({
  db: {
    webhookEndpoint: {
      findMany: (...a: unknown[]) => h.findMany(...a),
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

function endpointRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 1,
    userId: 7,
    url: "https://hooks.example.com/x",
    events: "message.sent",
    isActive: true,
    createdAt: new Date("2025-01-01"),
    createdBy: "user:7",
    deliveries: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  h.resolveThemesViewer.mockResolvedValue(USER_VIEWER);
});

describe("GET /api/admin/webhooks — endpoint listing cap", () => {
  it("caps the endpoint findMany at take:200 while keeping the deliveries take:20 window (fail-old: endpoints were uncapped)", async () => {
    h.findMany.mockResolvedValue(
      Array.from({ length: 200 }, (_, i) => endpointRow({ id: i + 1 })),
    );
    const res = await GET();
    expect(res.status).toBe(200);
    // fail-old: the pre-fix route called findMany WITHOUT a parent-row take.
    expect(h.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 200,
        include: {
          deliveries: {
            orderBy: { createdAt: "desc" },
            take: 20,
          },
        },
      }),
    );
    const body = await res.json();
    expect(body.endpoints).toHaveLength(200);
  });

  it("user listings stay scoped to their own endpoints (existing behavior preserved)", async () => {
    h.findMany.mockResolvedValue([]);
    await GET();
    expect(h.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 7 } }),
    );
  });
});
