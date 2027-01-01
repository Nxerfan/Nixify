/**
 * deep-audit L9 — the comments list API must NOT return 200-empty during a
 * DB outage (that made the blog look like every article had zero comments).
 *
 * Corrected contract: a DB failure on GET /api/blog/comments returns
 * 503 { error: { code: "service_unavailable" } }.
 *
 * Mocks the comments service so listComments throws (a DB outage) — no DB
 * needed for this route-level contract.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/blog/comments", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/blog/comments")>();
  return {
    ...real,
    listComments: vi.fn(),
  };
});

import { GET } from "./route";
import { listComments } from "@/lib/blog/comments";

const SLUG = "welcome-to-nixify";

function makeRequest(extra = "") {
  return new NextRequest(
    `http://localhost/api/blog/comments?slug=${SLUG}&locale=en${extra}`,
  );
}

describe("GET /api/blog/comments — 503 on DB failure (deep-audit L9)", () => {
  beforeEach(() => {
    vi.mocked(listComments).mockReset();
  });

  it("a DB failure returns 503 service_unavailable — NOT 200 with an empty list", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(listComments).mockRejectedValue(new Error("connection refused"));

    const res = await GET(makeRequest());

    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toEqual({
      code: "service_unavailable",
      message: expect.any(String),
    });
    // Explicitly NOT the old degraded 200-empty shape:
    expect(body.comments).toBeUndefined();
    expect(body.totalVisibleCount).toBeUndefined();
    warn.mockRestore();
  });

  it("a successful list still returns 200 with the full payload", async () => {
    vi.mocked(listComments).mockResolvedValue({
      comments: [],
      topLevelCount: 0,
      totalVisibleCount: 0,
      hasMore: false,
    });
    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      comments: [],
      topLevelCount: 0,
      totalVisibleCount: 0,
      hasMore: false,
    });
  });

  it("validation errors are unchanged (400 for a bad locale)", async () => {
    const req = new NextRequest(
      `http://localhost/api/blog/comments?slug=${SLUG}&locale=xx`,
    );
    const res = await GET(req);
    expect(res.status).toBe(400);
    expect(listComments).not.toHaveBeenCalled();
  });
});
