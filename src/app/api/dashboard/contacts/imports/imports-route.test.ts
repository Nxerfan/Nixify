import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * CORRECTION (audit items 4a + 4c) — route regression tests for the import
 * upload path. The route had ZERO tests.
 *
 *   4a — the POST create path had NO rate limit: a compromised session could
 *        hammer an expensive endpoint (parse + staged PII writes) unbounded.
 *        Over-limit uploads now answer 429 with Retry-After.
 *   4c — chunked/absent-length bodies were fully buffered by formData()
 *        BEFORE the per-file cap fired. The stream-scan cap now aborts at
 *        the cap mid-stream with a truthful 413 (no full-buffer of an
 *        oversized chunked body).
 */

vi.mock("@/lib/auth/session", () => ({
  getAuthenticatedUser: vi.fn(),
}));

vi.mock("@/lib/entitlements/engine", () => ({
  getUserPlan: vi.fn(),
  canAccess: vi.fn(),
  peekUsage: vi.fn(),
  checkUsage: vi.fn(),
}));

vi.mock("@/lib/ratelimit", () => ({
  rateLimit: vi.fn(),
}));

vi.mock("@/lib/imports", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/imports")>();
  return {
    ...real,
    createImport: vi.fn(),
    listImports: vi.fn(),
  };
});

vi.mock("@/lib/groups", () => ({
  getGroup: vi.fn(),
}));

import { getAuthenticatedUser } from "@/lib/auth/session";
import { getUserPlan, canAccess } from "@/lib/entitlements/engine";
import { rateLimit } from "@/lib/ratelimit";
import { createImport, MAX_UPLOAD_SIZE } from "@/lib/imports";
import { POST } from "@/app/api/dashboard/contacts/imports/route";

const { getGroup } = await import("@/lib/groups");

async function multipartBytes(filename = "contacts.txt", content = "alice@example.com\nbob@example.com\n") {
  const form = new FormData();
  form.append("file", new File([content], filename, { type: "text/plain" }));
  const probe = new Request("http://localhost/x", { method: "POST", body: form });
  const contentType = probe.headers.get("content-type")!;
  const bytes = new Uint8Array(await probe.arrayBuffer());
  return { bytes, contentType };
}

function reqFromBytes(url: string, bytes: Uint8Array, contentType: string, opts: { withContentLength?: boolean } = {}) {
  // Build the request from a STREAM (no automatic content-length) so we
  // control the declared length explicitly.
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  const headers: Record<string, string> = { "content-type": contentType };
  if (opts.withContentLength) headers["content-length"] = String(bytes.byteLength);
  return new NextRequest(`http://localhost${url}`, {
    method: "POST",
    headers,
    body: stream,
    duplex: "half",
  } as any);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAuthenticatedUser).mockResolvedValue({ id: 9, email: "u9@test.com", plan: "PRO" } as any);
  vi.mocked(getUserPlan).mockResolvedValue("PRO");
  vi.mocked(canAccess).mockResolvedValue({ allowed: true, plan: "PRO" });
  vi.mocked(rateLimit).mockResolvedValue({ allowed: true, remaining: 19, resetAt: new Date(Date.now() + 3_600_000) } as any);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /api/dashboard/contacts/imports — upload guards", () => {
  it("unauthenticated upload → 401", async () => {
    vi.mocked(getAuthenticatedUser).mockResolvedValue(null);
    const { bytes, contentType } = await multipartBytes();
    const res = await POST(reqFromBytes("/api/dashboard/contacts/imports", bytes, contentType));
    expect(res.status).toBe(401);
  });

  it("CORRECTION (4a): over-limit upload → 429 rate_limited with Retry-After (no rate limit existed)", async () => {
    vi.mocked(rateLimit).mockResolvedValue({ allowed: false, remaining: 0, retryAfterSeconds: 3600, resetAt: new Date(Date.now() + 3_600_000) } as any);
    const { bytes, contentType } = await multipartBytes();
    const res = await POST(reqFromBytes("/api/dashboard/contacts/imports", bytes, contentType));
    expect(res.status).toBe(429);
    const data = await res.json();
    expect(data.error.code).toBe("rate_limited");
    expect(res.headers.get("retry-after")).toBe("3600");
    // The rate limit is keyed PER USER and consumed BEFORE any parse work.
    expect(rateLimit).toHaveBeenCalledWith("imports_upload:9", expect.any(Number), expect.any(Number));
    expect(createImport).not.toHaveBeenCalled();
  });

  it("CORRECTION (4c): oversized CHUNKED body (no content-length) → truthful 413 mid-stream, never fully buffered", async () => {
    // Build an oversized payload (> MAX_UPLOAD_SIZE + 64 KiB overhead) and
    // send it WITHOUT a content-length header (chunked). Pre-fix, formData()
    // buffered the ENTIRE body before the file-size cap could fire.
    const big = new Uint8Array(MAX_UPLOAD_SIZE + 128 * 1024);
    const form = new FormData();
    form.append("file", new File([new Uint8Array(0)], "big.txt", { type: "text/plain" }));
    const probe = new Request("http://localhost/x", { method: "POST", body: form });
    const contentType = probe.headers.get("content-type")!;
    const filler = new TextEncoder().encode("A".repeat(64 * 1024));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < (big.byteLength / filler.length); i++) {
          controller.enqueue(filler);
        }
        controller.close();
      },
    });
    const req = new NextRequest("http://localhost/api/dashboard/contacts/imports", {
      method: "POST",
      headers: { "content-type": contentType }, // NO content-length → chunked
      body: stream,
      duplex: "half",
    } as any);

    const res = await POST(req);
    expect(res.status).toBe(413);
    const data = await res.json();
    expect(data.error.code).toBe("file_too_large");
    expect(createImport).not.toHaveBeenCalled();
  });

  it("chunked body WITHIN the cap parses normally → 201 staged", async () => {
    const { bytes, contentType } = await multipartBytes();
    vi.mocked(createImport).mockResolvedValue({
      importId: "imp_123",
      status: "preview_ready",
      format: "txt",
      totalRows: 2,
      validRows: 2,
      invalidRows: 0,
      duplicateRows: 0,
      existingRows: 0,
      importedRows: 0,
      failedRows: 0,
      newContacts: 2,
      existingContacts: 0,
      targetGroupId: null,
      createdAt: new Date(),
      confirmedAt: null,
      completedAt: null,
    });
    const res = await POST(reqFromBytes("/api/dashboard/contacts/imports", bytes, contentType));
    expect(res.status).toBe(201);
    expect(createImport).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 9, format: "txt" }),
    );
  });
});
