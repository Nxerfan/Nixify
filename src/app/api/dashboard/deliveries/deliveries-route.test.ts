/**
 * deep-audit M-DUI-7 — /api/dashboard/deliveries pagination validation.
 *
 * The old check was Number.isFinite(page), so page=1.5 flowed into Prisma's
 * `skip: 0.5` → query error → HTTP 500. Corrected contract:
 *   - page / pageSize must be INTEGERS (fractional → 400 invalid_parameter);
 *   - page=1&pageSize=10 → 200 (the happy path keeps working);
 *   - defaults (no params) → 200 with page=1, pageSize=20.
 *
 * Mocks auth + entitlements + the deliverability service (no DB needed).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth/session", () => ({
  getAuthenticatedUser: vi.fn(async () => ({ id: 7, email: "me@example.com" })),
}));

vi.mock("@/lib/entitlements/engine", () => ({
  canAccess: vi.fn(async () => ({ allowed: true })),
}));

vi.mock("@/lib/deliverability/service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/deliverability/service")>();
  return {
    ...real,
    listDeliveries: vi.fn(async (
      _userId: number,
      opts: { page?: number; pageSize?: number },
    ) => ({
      deliveries: [],
      total: 0,
      page: opts.page ?? 1,
      pageSize: opts.pageSize ?? 20,
    })),
  };
});

import { GET } from "./route";
import { listDeliveries } from "@/lib/deliverability/service";

function makeRequest(query: string) {
  return new NextRequest(`http://localhost/api/dashboard/deliveries${query}`);
}

describe("GET /api/dashboard/deliveries — integer pagination validation (deep-audit M-DUI-7)", () => {
  beforeEach(() => {
    vi.mocked(listDeliveries).mockClear();
  });

  it("page=1.5 → 400 invalid_parameter (was a Prisma skip:0.5 → 500)", async () => {
    const res = await GET(makeRequest("?page=1.5"));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe("invalid_parameter");
    expect(listDeliveries).not.toHaveBeenCalled();
  });

  it("pageSize=10.5 → 400 invalid_parameter", async () => {
    const res = await GET(makeRequest("?page=1&pageSize=10.5"));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe("invalid_parameter");
    expect(listDeliveries).not.toHaveBeenCalled();
  });

  it("page=abc (non-numeric) → 400 invalid_parameter", async () => {
    const res = await GET(makeRequest("?page=abc"));
    expect(res.status).toBe(400);
    expect(listDeliveries).not.toHaveBeenCalled();
  });

  it("page=0 → 400 (positive integer required)", async () => {
    const res = await GET(makeRequest("?page=0"));
    expect(res.status).toBe(400);
  });

  it("pageSize=101 → 400 (max 100)", async () => {
    const res = await GET(makeRequest("?page=1&pageSize=101"));
    expect(res.status).toBe(400);
  });

  it("page=1&pageSize=10 → 200 (happy path intact)", async () => {
    const res = await GET(makeRequest("?page=1&pageSize=10"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ deliveries: [], total: 0, page: 1, page_size: 10 });
    expect(listDeliveries).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ page: 1, pageSize: 10 }),
    );
  });

  it("no params → defaults page=1, pageSize=20 → 200", async () => {
    const res = await GET(makeRequest(""));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.page).toBe(1);
    expect(body.page_size).toBe(20);
  });
});
