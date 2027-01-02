import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * CORRECTION (audit item 3 — downgrade read-only/export layer) — regression
 * tests for the retained-resource read-only contract.
 *
 * The defect: after a downgrade (paid term elapsed → effective plan FREE),
 * the entitlement gates blocked EVERYTHING for the retained resource classes
 * — reads included. A FREE user was served 403 on GET/list of their own
 * contacts/groups/templates/broadcasts/webhooks, and the [id]-level webhook
 * mutation routes had NO entitlement gate at all (they relied on ownership
 * only), so a downgraded account could keep mutating retained endpoints.
 *
 * REQUIRED contract (this file pins it):
 *   - FREE user CAN read retained rows (GET/list → 200),
 *   - FREE user CANNOT mutate them (create/update/delete → 403
 *     feature_not_available with a truthful "retained but read-only" message),
 *   - a plan-resolution DB outage is surfaced truthfully (503 db outage
 *     mapping, never a fake empty list or a commercial denial).
 */

vi.mock("@/lib/auth/session", () => ({
  getAuthenticatedUser: vi.fn(),
}));

vi.mock("@/lib/entitlements/engine", () => ({
  getUserPlan: vi.fn(),
  canAccess: vi.fn(),
  checkUsage: vi.fn(),
  peekUsage: vi.fn(),
}));

vi.mock("@/lib/contacts", () => ({
  upsertContact: vi.fn(),
  listContacts: vi.fn(),
  getContactById: vi.fn(),
  updateContact: vi.fn(),
  deleteContact: vi.fn(),
  getContactTimeline: vi.fn(),
  ContactValidationError: class extends Error {},
  CONTACT_SOURCES: { API: "api", DASHBOARD: "dashboard", OTP_VERIFIED: "otp_verified", IMPORT: "import" },
  MAX_NAME_LENGTH: 200,
  isValidEmail: vi.fn(() => true),
  normalizeEmail: vi.fn((e: string) => e.trim().toLowerCase()),
}));

vi.mock("@/lib/groups", () => ({
  createGroup: vi.fn(),
  listGroups: vi.fn(),
  MAX_GROUP_NAME: 80,
  MAX_GROUP_DESCRIPTION: 300,
}));

vi.mock("@/lib/transactional-templates", () => ({
  createTemplate: vi.fn(),
  listTemplates: vi.fn(),
  createTemplateSchema: { safeParse: vi.fn(() => ({ success: true, data: { name: "t", subject: "s", html: "<p/>" } })) },
  TemplateValidationError: class extends Error {},
}));

vi.mock("@/lib/broadcasts/service", () => ({
  listBroadcasts: vi.fn(),
  createBroadcast: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    webhookEndpoint: {
      count: vi.fn(),
      findMany: vi.fn(),
    },
  },
}));

import { getAuthenticatedUser } from "@/lib/auth/session";
import { getUserPlan, canAccess } from "@/lib/entitlements/engine";
import { GET as contactsGET, POST as contactsPOST } from "@/app/api/dashboard/contacts/route";
import { GET as groupsGET, POST as groupsPOST } from "@/app/api/dashboard/groups/route";
import { GET as templatesGET, POST as templatesPOST } from "@/app/api/dashboard/templates/route";
import { GET as broadcastsGET, POST as broadcastsPOST } from "@/app/api/dashboard/broadcasts/route";
import { GET as webhooksGET, POST as webhooksPOST } from "@/app/api/dashboard/webhooks/route";
import { listContacts, upsertContact } from "@/lib/contacts";
import { listGroups, createGroup } from "@/lib/groups";
import { listTemplates, createTemplate } from "@/lib/transactional-templates";
import { listBroadcasts, createBroadcast } from "@/lib/broadcasts/service";
import { db } from "@/lib/db";

function req(url: string, opts?: { method?: string; body?: unknown }) {
  const method = opts?.method ?? "GET";
  const body = opts?.body ? JSON.stringify(opts.body) : undefined;
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body,
  });
}

function user(id = 7) {
  return { id, email: `u${id}@test.com`, plan: "FREE" } as any;
}

const CONTACTS_BODY = { email: "a@b.com" };
const TEMPLATES_BODY = { name: "t", subject: "s", html: "<p>hi</p>" };
const BROADCASTS_BODY = { name: "b", subject: "s", htmlContent: "<p>hi</p>", textContent: "hi", audienceType: "all_contacts" };
const WEBHOOKS_BODY = { url: "https://hooks.example.com/x", events: ["nixify.event.received"] };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAuthenticatedUser).mockResolvedValue(user());
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function expectReadWorks(getFn: any, url: string, serviceMock: any, serviceResult: any) {
  vi.mocked(getUserPlan).mockResolvedValue("FREE");
  vi.mocked(serviceMock).mockResolvedValue(serviceResult);
  const res = await getFn(req(url));
  expect(res.status).toBe(200); // CORRECTION: reads keep working after downgrade
  return res;
}

async function expectMutationBlocked(postFn: any, body: unknown) {
  vi.mocked(getUserPlan).mockResolvedValue("FREE");
  const res = await postFn(req("/x", { method: "POST", body }));
  expect(res.status).toBe(403);
  const data = await res.json();
  expect(data.error.code).toBe("feature_not_available");
  // The truthful message: the resource is retained but READ-ONLY.
  expect(data.error.message).toMatch(/retained but read-only/i);
  expect(data.error.message).toMatch(/upgrade/i);
  return res;
}

describe("Retained-resource read-only layer (downgrade contract)", () => {
  it("contacts — FREE user CAN list (200) but CANNOT create (403 retained read-only)", async () => {
    const res = await expectReadWorks(contactsGET, "/api/dashboard/contacts", listContacts, {
      contacts: [{ id: 1, email: "kept@x.com", name: null, source: "dashboard", marketingStatus: "subscribed", createdAt: new Date(), updatedAt: new Date() }],
      total: 1, page: 1, pageSize: 20,
    });
    const data = await res.json();
    expect(data.contacts).toHaveLength(1); // retained rows are returned, not hidden
    await expectMutationBlocked(contactsPOST, CONTACTS_BODY);
    expect(upsertContact).not.toHaveBeenCalled(); // no write slipped through
  });

  it("groups — FREE user CAN list (200) but CANNOT create (403 retained read-only)", async () => {
    await expectReadWorks(groupsGET, "/api/dashboard/groups", listGroups, {
      groups: [], total: 0, page: 1, pageSize: 20,
    });
    await expectMutationBlocked(groupsPOST, { name: "new group" });
    expect(createGroup).not.toHaveBeenCalled();
  });

  it("templates — FREE user CAN list (200) but CANNOT create (403 retained read-only)", async () => {
    await expectReadWorks(templatesGET, "/api/dashboard/templates", listTemplates, {
      templates: [], total: 0, page: 1, pageSize: 20,
    });
    await expectMutationBlocked(templatesPOST, TEMPLATES_BODY);
    expect(createTemplate).not.toHaveBeenCalled();
  });

  it("broadcasts — FREE user CAN list (200) but CANNOT create (403 retained read-only)", async () => {
    await expectReadWorks(broadcastsGET, "/api/dashboard/broadcasts", listBroadcasts, {
      broadcasts: [], total: 0, page: 1, pageSize: 20,
    });
    await expectMutationBlocked(broadcastsPOST, BROADCASTS_BODY);
    expect(createBroadcast).not.toHaveBeenCalled();
  });

  it("webhooks — FREE user CAN list (200) but CANNOT create (403 retained read-only)", async () => {
    vi.mocked(getUserPlan).mockResolvedValue("FREE");
    vi.mocked(db.webhookEndpoint.count).mockResolvedValue(2);
    vi.mocked(db.webhookEndpoint.findMany).mockResolvedValue([] as any);
    const res = await webhooksGET(req("/api/dashboard/webhooks"));
    expect(res.status).toBe(200); // reads keep working
    await expectMutationBlocked(webhooksPOST, WEBHOOKS_BODY);
  });

  it("PAID user mutations still obey the plan gate (canAccess denial → legacy 403, not the retained message)", async () => {
    // A PRO user: BROADCAST_EMAILS is not available on PRO (MAX-only) — the
    // commercial gate, NOT the read-only layer, must deny.
    vi.mocked(getUserPlan).mockResolvedValue("PRO");
    vi.mocked(canAccess).mockResolvedValue({ allowed: false, plan: "PRO" });
    const res = await broadcastsPOST(req("/x", { method: "POST", body: BROADCASTS_BODY }));
    expect(res.status).toBe(403);
    const data = await res.json();
    expect(data.error.code).toBe("feature_not_available");
    expect(data.error.message).toBe("Broadcasts not available."); // legacy message preserved
  });

  it("PAID user reads are unaffected (allowed without consulting canAccess on the read path)", async () => {
    vi.mocked(getUserPlan).mockResolvedValue("PRO");
    vi.mocked(listContacts).mockResolvedValue({ contacts: [], total: 0, page: 1, pageSize: 20 });
    const res = await contactsGET(req("/api/dashboard/contacts"));
    expect(res.status).toBe(200);
  });

  it("DB outage on the plan read → truthful 503 (reads fail closed, never a fake empty list)", async () => {
    vi.mocked(getUserPlan).mockRejectedValue(new Error("connection refused"));
    const res = await contactsGET(req("/api/dashboard/contacts"));
    expect(res.status).toBe(503);
    const data = await res.json();
    expect(data.error.code).toBe("service_unavailable");

    const res2 = await contactsPOST(req("/x", { method: "POST", body: CONTACTS_BODY }));
    expect(res2.status).toBe(503); // an outage is NOT a commercial 403
    expect(upsertContact).not.toHaveBeenCalled();
  });
});
