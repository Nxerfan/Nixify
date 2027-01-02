import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

/**
 * RE-AUDIT L3 + L4 — nested replay route contract.
 *
 * L4 (bind replay parent): the [id] URL param was accepted, validated, then
 * DROPPED — POST /api/dashboard/webhooks/999/deliveries/<deliveryId owned by
 * endpoint 5>/replay returned 202. The delivery must belong to EXACTLY the
 * endpoint in the URL.
 *
 * L3 (404 ownership BEFORE entitlement): the plan gate ran FIRST, so any id
 * for a plan-gated user answered 403 feature_not_available — revealing the
 * gate and defeating the uniform-404 contract. Ownership now resolves first;
 * the 403 can only fire after a positively-owned resource.
 *
 * EXACT BYPASS PATHS (fail-old by construction): the old route never
 * returned 404 for a parent-binding mismatch and always called canAccess
 * before any resource lookup.
 */

const h = vi.hoisted(() => ({
  getAuthenticatedUser: vi.fn(),
  // RE-AUDIT round 2 (retained read-only layer): the route now gates writes
  // through checkRetainedAccess instead of raw canAccess — mocks updated to
  // the new contract (mocking canAccess alone would leave the gate unmocked).
  checkRetainedAccess: vi.fn(),
  resolveOwnedDelivery: vi.fn(),
  scheduleReplayDelivery: vi.fn(),
}));

vi.mock("@/lib/auth/session", () => ({
  getAuthenticatedUser: (...a: unknown[]) => h.getAuthenticatedUser(...a),
}));
vi.mock("@/lib/entitlements/retained", () => ({
  checkRetainedAccess: (...a: unknown[]) => h.checkRetainedAccess(...a),
  retainedAccessDeniedResponse: (access: { reason?: string }, resource: string, fallbackMessage: string) =>
    // The real helper maps db_error → 503 and denial → 403; the mock mirrors
    // that truthfully for the denied case (plain Response is enough here).
    new Response(
      JSON.stringify({
        error: {
          code: access.reason === "db_error" ? "service_unavailable" : "retained_read_only",
          message: `${resource} are read-only on your current plan.`,
        },
      }),
      { status: access.reason === "db_error" ? 503 : 403, headers: { "content-type": "application/json" } },
    ),
}));
vi.mock("@/lib/entitlements/config", () => ({
  FEATURE_KEYS: { WEBHOOK_ENDPOINTS: "webhook_endpoints" },
}));
vi.mock("@/lib/dx/webhooks", () => ({
  resolveOwnedDelivery: (...a: unknown[]) => h.resolveOwnedDelivery(...a),
  scheduleReplayDelivery: (...a: unknown[]) => h.scheduleReplayDelivery(...a),
}));

import { POST } from "./route";

function makeReq(id: string, deliveryId: string): NextRequest {
  return new NextRequest(
    `https://app.test/api/dashboard/webhooks/${id}/deliveries/${deliveryId}/replay`,
    { method: "POST" },
  );
}

const params = (id: string, deliveryId: string) => ({ params: Promise.resolve({ id, deliveryId }) });

const OWNED = { endpointId: 5, endpoint: { userId: 1, isActive: true } };

beforeEach(() => {
  vi.clearAllMocks();
  h.getAuthenticatedUser.mockResolvedValue({ id: 1, email: "u@test.com" });
  h.resolveOwnedDelivery.mockResolvedValue(OWNED);
  h.checkRetainedAccess.mockResolvedValue({ allowed: true });
  h.scheduleReplayDelivery.mockResolvedValue({ deliveryId: "dlv_new" });
});

describe("POST /api/dashboard/webhooks/[id]/deliveries/[deliveryId]/replay", () => {
  it("L4: a delivery owned by endpoint 5 replayed under endpoint 999 → 404 (was 202)", async () => {
    h.resolveOwnedDelivery.mockRejectedValue(new Error("endpoint_missing"));
    const res = await POST(makeReq("999", "dlv_of_ep5"), params("999", "dlv_of_ep5") as any);
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error.code).toBe("delivery_not_found");
    // The binding check received the URL's endpoint id.
    expect(h.resolveOwnedDelivery).toHaveBeenCalledWith("dlv_of_ep5", 1, 999);
    // No plan-gate signal, no replay scheduled.
    expect(h.checkRetainedAccess).not.toHaveBeenCalled();
    expect(h.scheduleReplayDelivery).not.toHaveBeenCalled();
  });

  it("L3: plan-gated user + UNKNOWN delivery → 404 first (canAccess never consulted)", async () => {
    h.resolveOwnedDelivery.mockRejectedValue(new Error("endpoint_missing"));
    h.checkRetainedAccess.mockResolvedValue({ allowed: false });
    const res = await POST(makeReq("5", "unknown"), params("5", "unknown") as any);
    expect(res.status).toBe(404);
    expect(h.checkRetainedAccess).not.toHaveBeenCalled();
  });

  it("L3: owned delivery + plan gate denied → 403 (gate fires only after ownership)", async () => {
    h.checkRetainedAccess.mockResolvedValue({ allowed: false });
    const res = await POST(makeReq("5", "dlv1"), params("5", "dlv1") as any);
    expect(res.status).toBe(403);
    const order = h.checkRetainedAccess.mock.invocationCallOrder[0]!;
    const resolveOrder = h.resolveOwnedDelivery.mock.invocationCallOrder[0]!;
    expect(resolveOrder).toBeLessThan(order);
    expect(h.scheduleReplayDelivery).not.toHaveBeenCalled();
  });

  it("L4: happy path passes the URL endpoint id into the replay (parent bound)", async () => {
    const res = await POST(makeReq("5", "dlv1"), params("5", "dlv1") as any);
    expect(res.status).toBe(202);
    expect(h.scheduleReplayDelivery).toHaveBeenCalledWith("dlv1", 1, 5);
  });

  it("deactivated endpoint → 409 (owner-visible state, post-ownership)", async () => {
    h.scheduleReplayDelivery.mockRejectedValue(new Error("endpoint_inactive"));
    const res = await POST(makeReq("5", "dlv1"), params("5", "dlv1") as any);
    expect(res.status).toBe(409);
  });
});
