/**
 * deep-audit M-DUI-6 — POST /api/dashboard/groups/:groupId/members accepts
 * {email} and resolves the contact WITHIN the tenant.
 *
 * Corrected contract:
 *   - {email} of a same-tenant contact → resolved by (userId, email) and
 *     added (201 {added:true});
 *   - {email} that belongs to ANOTHER tenant (or no contact at all) → 404
 *     contact_not_found — no cross-tenant leak, no existence oracle beyond
 *     "not your contact";
 *   - {contactId} keeps working (backward compatibility);
 *   - an invalid email shape → 400 validation_failed;
 *   - neither email nor contactId → 400.
 *
 * Mocks the groups service layer + auth + entitlements (no DB needed).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/groups", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/groups")>();
  return {
    ...real,
    getGroup: vi.fn(),
    getContactByEmail: vi.fn(),
    addContactToGroup: vi.fn(),
    bulkAddContactsToGroup: vi.fn(),
    listMembers: vi.fn(),
  };
});

vi.mock("@/lib/auth/session", () => ({
  getAuthenticatedUser: vi.fn(async () => ({ id: 42, email: "owner@example.com" })),
}));

vi.mock("@/lib/entitlements/engine", () => ({
  // Retained-resource read-only layer: mutation gates resolve the plan via
  // getUserPlan first (default paid plan → canAccess decides, as before).
  getUserPlan: vi.fn(async () => "PRO"),
  canAccess: vi.fn(async () => ({ allowed: true })),
}));

import { GET as _GET, POST } from "./route";
import { getGroup, getContactByEmail, addContactToGroup } from "@/lib/groups";

const GROUP_ID = "grp_123";

function makePostRequest(body: unknown) {
  return new NextRequest(`http://localhost/api/dashboard/groups/${GROUP_ID}/members`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/dashboard/groups/:groupId/members — email add (deep-audit M-DUI-6)", () => {
  beforeEach(() => {
    vi.mocked(getGroup).mockReset();
    vi.mocked(getContactByEmail).mockReset();
    vi.mocked(addContactToGroup).mockReset();
    vi.mocked(getGroup).mockResolvedValue({
      id: 1, groupId: GROUP_ID, userId: 42, name: "G", description: null,
      memberCount: 0, createdAt: new Date(), updatedAt: new Date(),
    });
  });

  it("adds a same-tenant contact by EMAIL (resolved by userId + email)", async () => {
    vi.mocked(getContactByEmail).mockResolvedValue({ id: 777 });
    vi.mocked(addContactToGroup).mockResolvedValue({ added: true });

    const res = await POST(makePostRequest({ email: "Member@Example.com" }), {
      params: Promise.resolve({ groupId: GROUP_ID }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toEqual({ added: true, skipped: false });
    // The lookup is tenant-scoped: (userId, email) — email normalized lowercase.
    expect(getContactByEmail).toHaveBeenCalledWith(42, "member@example.com");
    // The resolved contact id is what gets added.
    expect(addContactToGroup).toHaveBeenCalledWith(42, GROUP_ID, 777, "manual");
  });

  it("another tenant's email → 404 contact_not_found (no cross-tenant leak)", async () => {
    // getContactByEmail is (userId, email)-scoped: an email owned by a
    // DIFFERENT tenant resolves to null.
    vi.mocked(getContactByEmail).mockResolvedValue(null);

    const res = await POST(makePostRequest({ email: "someone@other-tenant.com" }), {
      params: Promise.resolve({ groupId: GROUP_ID }),
    });

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error.code).toBe("contact_not_found");
    // CRITICAL: nothing was added — no membership write for a foreign email.
    expect(addContactToGroup).not.toHaveBeenCalled();
  });

  it("{contactId} keeps working (backward compatibility)", async () => {
    vi.mocked(addContactToGroup).mockResolvedValue({ added: true });
    const res = await POST(makePostRequest({ contactId: 55 }), {
      params: Promise.resolve({ groupId: GROUP_ID }),
    });
    expect(res.status).toBe(201);
    expect(addContactToGroup).toHaveBeenCalledWith(42, GROUP_ID, 55, "manual");
    // The email path was never taken.
    expect(getContactByEmail).not.toHaveBeenCalled();
  });

  it("an already-member email is an idempotent success (skipped)", async () => {
    vi.mocked(getContactByEmail).mockResolvedValue({ id: 777 });
    vi.mocked(addContactToGroup).mockResolvedValue({ added: false });
    const res = await POST(makePostRequest({ email: "member@example.com" }), {
      params: Promise.resolve({ groupId: GROUP_ID }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ added: false, skipped: true });
  });

  it("a malformed email is rejected with 400 validation_failed", async () => {
    const res = await POST(makePostRequest({ email: "not-an-email" }), {
      params: Promise.resolve({ groupId: GROUP_ID }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe("validation_failed");
    expect(getContactByEmail).not.toHaveBeenCalled();
  });

  it("neither email nor contactId is rejected with 400", async () => {
    const res = await POST(makePostRequest({}), {
      params: Promise.resolve({ groupId: GROUP_ID }),
    });
    expect(res.status).toBe(400);
  });

  it("unknown group is still 404 group_not_found (checked before any contact work)", async () => {
    vi.mocked(getGroup).mockResolvedValue(null);
    const res = await POST(makePostRequest({ email: "member@example.com" }), {
      params: Promise.resolve({ groupId: "grp_missing" }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "group_not_found" } });
    expect(getContactByEmail).not.toHaveBeenCalled();
  });
});
