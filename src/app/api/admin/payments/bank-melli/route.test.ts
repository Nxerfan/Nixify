import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/**
 * CORRECTION (audit — admin list sorts AFTER truncation) — route regression
 * tests for GET /api/admin/payments/bank-melli.
 *
 * The route had ZERO tests. The defect: the query took the newest 200 rows by
 * createdAt and applied the review-first ordering in memory AFTER the take,
 * so once ≥200 terminal rows existed, older MATCHED (awaiting review) rows
 * were truncated out before the sort could promote them — the review queue
 * silently lost exactly the rows the admin must act on. The fix orders
 * review-first IN THE DATABASE (matched/pending/terminal fetched
 * independently) so matched rows surface regardless of terminal volume.
 */

vi.mock("@/lib/db", () => ({
  db: {
    cardPayment: {
      findMany: vi.fn(),
    },
  },
}));

vi.mock("@/lib/auth/admin", () => ({
  getAdmin: vi.fn(),
}));

vi.mock("@/lib/payments/bank-melli", () => ({
  isBankMelliPaymentsEnabled: vi.fn(() => true),
  expireStalePayments: vi.fn(async () => 0),
}));

import { GET } from "@/app/api/admin/payments/bank-melli/route";
import { db } from "@/lib/db";
import { getAdmin } from "@/lib/auth/admin";
import { isBankMelliPaymentsEnabled } from "@/lib/payments/bank-melli";

const mockedFindMany = vi.mocked(db.cardPayment.findMany);
const mockedGetAdmin = vi.mocked(getAdmin);
const mockedFlag = vi.mocked(isBankMelliPaymentsEnabled);

function row(id: number, status: string, createdAt: Date, matchedAt: Date | null = null) {
  return {
    id,
    userId: 1,
    plan: "PRO",
    interval: "monthly",
    totalAmountMinor: 200000 + id,
    status,
    expiresAt: new Date("2026-01-01T00:00:00Z"),
    matchedAt,
    smsReference: `REF-${id}`,
    confirmedAt: null,
    rejectedAt: null,
    confirmedByAdminId: null,
    rejectedByAdminId: null,
    createdAt,
  };
}

describe("GET /api/admin/payments/bank-melli — review-first ordering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedGetAdmin.mockResolvedValue({ id: 1, email: "admin@test.com" } as any);
    mockedFlag.mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("feature disabled → 404 (fail closed)", async () => {
    mockedFlag.mockReturnValue(false);
    const res = await GET();
    expect(res.status).toBe(404);
  });

  it("admin not logged in → 401", async () => {
    mockedGetAdmin.mockResolvedValue(null);
    const res = await GET();
    expect(res.status).toBe(401);
  });

  it("matched rows are surfaced even when outside the newest-200 window (DB-side review-first ordering)", async () => {
    // Simulate the DB: 250 terminal rows newer than a stale matched row.
    // The DEFECTIVE query (single findMany, orderBy createdAt desc, take 200)
    // would return ONLY terminal rows; the fixed query fetches each review
    // class separately — the matched row MUST be in the response, first.
    const oldMatched = row(1, "matched", new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:05:00Z"));
    const newestTerminal = Array.from({ length: 250 }, (_, i) =>
      row(1000 + i, "confirmed", new Date(Date.parse("2026-02-01T00:00:00Z") + i * 1000)),
    );

    mockedFindMany.mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      if (where.status === "matched") return [oldMatched];
      if (where.status === "pending") return [];
      // terminal slice: newest 200 of the 250 confirmed rows
      return newestTerminal.slice(-200);
    }) as never);

    const res = await GET();
    expect(res.status).toBe(200);
    const data = await res.json();

    // The stale matched row (created ~1 month before 250 newer terminal rows)
    // MUST be present — pre-fix it was cut by take:200 before the sort.
    const matchedRows = data.payments.filter((p: any) => p.status === "matched");
    expect(matchedRows).toHaveLength(1);
    expect(matchedRows[0].id).toBe(oldMatched.id);

    // And the review queue comes FIRST (review-first ordering preserved).
    expect(data.payments[0].status).toBe("matched");

    // The three review classes were queried independently (the fix), not one
    // createdAt-ordered take-200 window (the defect).
    expect(mockedFindMany).toHaveBeenCalledTimes(3);
    expect(mockedFindMany.mock.calls[0][0]).toMatchObject({ where: { status: "matched" } });
    expect(mockedFindMany.mock.calls[1][0]).toMatchObject({ where: { status: "pending" } });
    expect(mockedFindMany.mock.calls[2][0]).toMatchObject({
      where: { status: { notIn: ["matched", "pending"] } },
    });
  });

  it("matched rows are ordered newest-matched-first within the review queue", async () => {
    const older = row(2, "matched", new Date("2026-01-02T00:00:00Z"), new Date("2026-01-02T00:00:00Z"));
    const newer = row(3, "matched", new Date("2026-01-03T00:00:00Z"), new Date("2026-01-03T00:00:00Z"));
    const pendingRow = row(4, "pending", new Date("2026-01-04T00:00:00Z"));
    const confirmedRow = row(5, "confirmed", new Date("2026-01-05T00:00:00Z"));

    mockedFindMany.mockImplementation((async (args: any) => {
      if (args?.where?.status === "matched") return [newer, older];
      if (args?.where?.status === "pending") return [pendingRow];
      return [confirmedRow];
    }) as never);

    const res = await GET();
    const data = await res.json();
    expect(data.payments.map((p: any) => p.id)).toEqual([3, 2, 4, 5]);
  });
});
