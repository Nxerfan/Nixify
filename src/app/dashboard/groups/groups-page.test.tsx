/**
 * @vitest-environment jsdom
 *
 * STRICT-RECHECK ITEM 10 — /dashboard/groups is a REAL list page.
 *
 * Before the fix, this route rendered a broken copy of the group DETAIL page
 * (it read a `groupId` param that does not exist on the route and fetched
 * `/api/dashboard/groups/undefined`). These tests render the REAL page
 * component and prove:
 *   - it fetches GET /api/dashboard/groups with list params (page, pageSize,
 *     search) — NOT the detail endpoint;
 *   - it renders the fetched groups (name, member count) from the API payload;
 *   - each row links to the real detail route /dashboard/groups/[groupId]
 *     (navigation target present in the DOM);
 *   - search submits the `search` query parameter;
 *   - pagination controls appear for multi-page results;
 *   - the create dialog POSTs { name, description } to the API.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import React from "react";
import GroupsPage from "./page";
import { LocaleProvider } from "@/lib/i18n/LocaleProvider";

// ---- Mocks -----------------------------------------------------------------

const pushMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, replace: vi.fn(), back: vi.fn() }),
  usePathname: () => "/dashboard/groups",
  useSearchParams: () => new URLSearchParams(),
}));

const toastMock = vi.fn();
const toastErrorMock = vi.fn();
const toastSuccessMock = vi.fn();
vi.mock("sonner", () => ({
  toast: Object.assign((...args: unknown[]) => toastMock(...args), {
    error: (...args: unknown[]) => toastErrorMock(...args),
    success: (...args: unknown[]) => toastSuccessMock(...args),
  }),
}));

type FetchCall = { url: string; init?: RequestInit };

describe("Groups list page (strict recheck item 10)", () => {
  let calls: FetchCall[];

  function page1Response() {
    return {
      groups: [
        {
          id: 1,
          group_id: "grp_111",
          name: "Product updates",
          description: "People who want release notes",
          member_count: 42,
          created_at: new Date(Date.now() - 86_400_000).toISOString(),
          updated_at: new Date(Date.now() - 3_600_000).toISOString(),
        },
        {
          id: 2,
          group_id: "grp_222",
          name: "Newsletter",
          description: null,
          member_count: 7,
          created_at: new Date(Date.now() - 86_400_000).toISOString(),
          updated_at: new Date(Date.now() - 3_600_000).toISOString(),
        },
      ],
      pagination: { page: 1, pageSize: 10, total: 24, totalPages: 3 },
    };
  }

  beforeEach(() => {
    calls = [];
    pushMock.mockReset();
    toastMock.mockReset();
    toastErrorMock.mockReset();
    toastSuccessMock.mockReset();
    global.fetch = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      const u = String(url);
      if (u.startsWith("/api/dashboard/groups?")) {
        return new Response(JSON.stringify(page1Response()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u === "/api/dashboard/groups" && init?.method === "POST") {
        return new Response(JSON.stringify({ group: { id: 3, group_id: "grp_333" } }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    cleanup();
  });

  function renderPage() {
    return render(
      <LocaleProvider locale="en">
        <GroupsPage />
      </LocaleProvider>,
    );
  }

  it("fetches the LIST endpoint with list params (never the detail endpoint)", async () => {
    renderPage();
    await waitFor(() =>
      expect(calls.some((c) => c.url.startsWith("/api/dashboard/groups?"))).toBe(true),
    );
    const listCall = calls.find((c) => c.url.startsWith("/api/dashboard/groups?"))!;
    expect(listCall.url).toContain("page=1");
    expect(listCall.url).toContain("pageSize=10");
    // The broken predecessor fetched /api/dashboard/groups/<undefined>.
    expect(calls.some((c) => /groups\/(undefined|null)$/.test(c.url))).toBe(false);
  });

  it("renders the fetched groups (names + member counts)", async () => {
    renderPage();
    expect(await screen.findByText("Product updates")).toBeTruthy();
    expect(await screen.findByText("Newsletter")).toBeTruthy();
    expect(screen.getByText(/42/)).toBeTruthy();
  });

  it("links every row to the real detail route (navigation)", async () => {
    const { container } = renderPage();
    await screen.findByText("Product updates");
    const links = Array.from(container.querySelectorAll("a")).map((a) =>
      a.getAttribute("href"),
    );
    expect(links).toContain("/dashboard/groups/grp_111");
    expect(links).toContain("/dashboard/groups/grp_222");
  });

  it("search submits the search parameter", async () => {
    renderPage();
    await screen.findByText("Product updates");
    const input = screen.getByLabelText(/search groups by name/i) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "product" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() =>
      expect(
        calls.some((c) => c.url.includes("search=product")),
      ).toBe(true),
    );
  });

  it("shows pagination controls for multi-page results and requests the next page", async () => {
    renderPage();
    const next = await screen.findByLabelText(/next/i);
    expect(next).toBeTruthy();
    fireEvent.click(next);
    await waitFor(() =>
      expect(calls.some((c) => c.url.includes("page=2"))).toBe(true),
    );
  });

  it("the create dialog POSTs { name, description } to the groups API", async () => {
    renderPage();
    await screen.findByText("Product updates");
    fireEvent.click(screen.getByRole("button", { name: /create group/i }));
    const nameInput = (await screen.findByLabelText(/^name$/i)) as HTMLInputElement;
    const descInput = screen.getByLabelText(/description \(optional\)/i) as HTMLTextAreaElement;
    fireEvent.change(nameInput, { target: { value: "Beta testers" } });
    fireEvent.change(descInput, { target: { value: "Beta channel" } });
    fireEvent.click(screen.getByRole("button", { name: /^create group$/i }));
    await waitFor(() => {
      const post = calls.find((c) => c.init?.method === "POST");
      expect(post).toBeTruthy();
      expect(JSON.parse(String(post!.init!.body))).toEqual({
        name: "Beta testers",
        description: "Beta channel",
      });
    });
  });

  it("sidebar exposes the groups link (structural contract)", async () => {
    // Import the REAL sidebar source and assert the nav item exists.
    const { readFileSync } = await import("fs");
    const src = readFileSync(
      "src/app/dashboard/components/Sidebar.tsx",
      "utf-8",
    );
    expect(src).toContain('href: "/dashboard/groups"');
  });
});
