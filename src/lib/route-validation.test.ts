import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * Route-boundary validation regression tests (audit fix):
 *
 *  1. POST /api/v1/broadcasts/:id/launch with a garbage `scheduledAt`
 *     previously produced an opaque 500 (`new Date("garbage")` → Invalid
 *     Date → Prisma throw). It must be a 400 validation_failed.
 *
 *  2. BrandKit.appName is interpolated into OTP email subjects; control
 *     characters (CR/LF) are now rejected at the zod boundary instead of
 *     relying on the transport's wire-level scrubbing.
 *
 * Pure unit tests — NO database. They run in the generic CI job.
 */

// ---- Mocks for the v1 launch route ----------------------------------------

const launchBroadcastMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/dx/request-context", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/dx/request-context")>();
  return {
    ...real,
    // withApiKey passes straight through with a user-owned production key.
    withApiKey:
      (_scope: string, handler: (ctx: unknown, req: NextRequest) => Promise<unknown>) =>
      async (req: NextRequest) =>
        handler(
          { requestId: "req-test", apiKey: { keyId: 1, userId: 7, environment: "production", scopes: "full" }, ip: "203.0.113.4" },
          req,
        ),
  };
});

vi.mock("@/lib/entitlements/engine", () => ({
  canAccess: vi.fn(async () => ({ allowed: true, plan: "PRO" })),
}));

vi.mock("@/lib/broadcasts/service", () => ({
  launchBroadcast: launchBroadcastMock,
  BroadcastValidationError: class BroadcastValidationError extends Error {},
  IdempotencyConflictError: class IdempotencyConflictError extends Error {},
}));

// ---- Mocks for the brand-kit route ---------------------------------------

vi.mock("@/lib/themes-auth", () => ({
  resolveThemesViewer: vi.fn(async () => ({
    ok: true,
    mode: "user",
    userId: 7,
    scope: { userId: 7 },
    canModify: (owner: number | null) => owner === 7,
  })),
}));

const brandKitUpsert = vi.hoisted(() => vi.fn());

vi.mock("@/lib/db", () => ({
  db: {
    brandKit: {
      findUnique: vi.fn(async () => ({ userId: 7, appName: "Old", primaryColor: "#000000" })),
      upsert: brandKitUpsert,
    },
    // RE-AUDIT L3: the v1 launch route now runs a tenant-scoped ownership
    // probe (db.broadcast.findFirst with broadcastId + userId) BEFORE the
    // plan gates — the probe must resolve an owned broadcast for the
    // launch-specific tests below to proceed past the gate.
    broadcast: {
      findFirst: vi.fn(async () => ({ id: 1 })),
    },
  },
}));

vi.mock("@/lib/entitlements/config", () => ({ FEATURE_KEYS: { BRAND_KIT: "brand_kit" } }));

import { POST as launchPost } from "@/app/api/v1/broadcasts/[broadcastId]/launch/route";
import { POST as brandKitPost } from "@/app/api/admin/brand-kit/route";

function makeReq(url: string, body: unknown, method: "POST" = "POST") {
  return new NextRequest(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as any;
}

describe("POST /api/v1/broadcasts/:id/launch — scheduledAt validation", () => {
  beforeEach(() => {
    launchBroadcastMock.mockReset();
  });

  it("garbage scheduledAt → 400 validation_failed (was an opaque 500)", async () => {
    const res = await launchPost(
      makeReq("https://nixify.ir/api/v1/broadcasts/bc_123/launch", { scheduledAt: "not-a-date" }),
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe("validation_failed");
    expect(launchBroadcastMock).not.toHaveBeenCalled();
  });

  it("a valid ISO scheduledAt passes through to launchBroadcast", async () => {
    launchBroadcastMock.mockResolvedValue({ ok: true, broadcastId: "bc_123", status: "queued" });
    const res = await launchPost(
      makeReq("https://nixify.ir/api/v1/broadcasts/bc_123/launch", {
        scheduledAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    );
    expect(res.status).toBe(200);
    expect(launchBroadcastMock).toHaveBeenCalledTimes(1);
    const arg = launchBroadcastMock.mock.calls[0][2];
    expect(arg.scheduledAt).toBeInstanceOf(Date);
    expect(Number.isNaN((arg.scheduledAt as Date).getTime())).toBe(false);
  });

  it("no scheduledAt (or null) is still fine", async () => {
    launchBroadcastMock.mockResolvedValue({ ok: true, broadcastId: "bc_123", status: "queued" });
    const res = await launchPost(
      makeReq("https://nixify.ir/api/v1/broadcasts/bc_123/launch", {}),
    );
    expect(res.status).toBe(200);
    expect(launchBroadcastMock.mock.calls[0][2].scheduledAt).toBeNull();
  });
});

describe("POST /api/admin/brand-kit — appName control-character gate", () => {
  beforeEach(() => {
    brandKitUpsert.mockReset();
    brandKitUpsert.mockResolvedValue({ userId: 7, appName: "x", primaryColor: "#000000" });
  });

  it("appName with CR/LF is rejected with 400 (email-subject injection)", async () => {
    const res = await brandKitPost(
      makeReq("https://nixify.ir/api/admin/brand-kit", {
        appName: "Nixify\r\nBcc: victim@example.com",
      }),
    );
    expect(res.status).toBe(400);
    expect(brandKitUpsert).not.toHaveBeenCalled();
  });

  it("appName with other control characters is rejected with 400", async () => {
    const res = await brandKitPost(
      makeReq("https://nixify.ir/api/admin/brand-kit", { appName: "Bad\u0000Name" }),
    );
    expect(res.status).toBe(400);
    expect(brandKitUpsert).not.toHaveBeenCalled();
  });

  it("a clean appName is accepted and persisted", async () => {
    const res = await brandKitPost(
      makeReq("https://nixify.ir/api/admin/brand-kit", { appName: "Nixify" }),
    );
    expect(res.status).toBe(200);
    expect(brandKitUpsert).toHaveBeenCalledTimes(1);
  });
});
