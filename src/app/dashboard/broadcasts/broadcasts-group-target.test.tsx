/**
 * @vitest-environment jsdom
 *
 * STRICT-RECHECK ITEM 11 — the broadcast create dialog REALLY targets groups.
 *
 * Proves (rendered component + mocked fetch):
 *   1. the user's groups are LOADED (GET /api/dashboard/groups) into a selector;
 *   2. choosing "Specific group" reveals the group selector;
 *   3. the Create button is DISABLED until a group is selected — submitting a
 *      group-targeted broadcast without a group is IMPOSSIBLE;
 *   4. the POST body carries the selected group's NUMERIC targetGroupId;
 *   5. "All contacts" submits targetGroupId null (no group needed).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import React from "react";
import BroadcastsPage from "./page";
import { LocaleProvider } from "@/lib/i18n/LocaleProvider";
import { ToastProvider } from "@/components/ui/toast";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => "/dashboard/broadcasts",
  useSearchParams: () => new URLSearchParams(),
}));

type FetchCall = { url: string; init?: RequestInit };

// Radix Select portals do not work under jsdom. Replace the SELECT PRIMITIVE
// with a native <select> (same value/onValueChange contract) so the REAL page
// component's state, guard logic, and POST body are fully exercised.
vi.mock("@/components/ui/select", async () => {
  const React = await import("react");
  const Select = ({ value, onValueChange, children }: {
    value?: string;
    onValueChange?: (v: string) => void;
    children: React.ReactNode;
  }) => (
    <select
      data-testid="native-select"
      value={value ?? ""}
      onChange={(e) => onValueChange?.(e.target.value)}
    >
      {children}
    </select>
  );
  const SelectTrigger = (_props: Record<string, unknown>) => null;
  const SelectValue = (_props: Record<string, unknown>) => null;
  const SelectContent = ({ children }: { children: React.ReactNode }) => <>{children}</>;
  const SelectItem = ({ value, children }: { value: string; children: React.ReactNode }) => (
    <option value={value}>{children}</option>
  );
  return { Select, SelectTrigger, SelectValue, SelectContent, SelectItem };
});

// framer-motion's viewport observer needs IntersectionObserver in jsdom.
class IntersectionObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
}
(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver =
  IntersectionObserverStub as unknown;
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver =
  ResizeObserverStub as unknown;

const postBodies: Array<Record<string, unknown>> = [];

describe("Broadcasts create dialog — group targeting (strict recheck item 11)", () => {
  let calls: FetchCall[];

  beforeEach(() => {
    calls = [];
    postBodies.length = 0;
    global.fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      calls.push({ url: u, init });
      if (u.startsWith("/api/dashboard/groups?")) {
        return new Response(
          JSON.stringify({
            groups: [
              { id: 11, name: "Product updates", member_count: 42 },
              { id: 12, name: "Newsletter", member_count: 7 },
            ],
            pagination: { page: 1, pageSize: 100, total: 2, totalPages: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "/api/dashboard/broadcasts" && init?.method === "POST") {
        postBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ broadcast: { broadcastId: "b1" } }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.startsWith("/api/dashboard/broadcasts?")) {
        return new Response(
          JSON.stringify({ broadcasts: [], page: 1, page_size: 20, total: 0 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
  });

  afterEach(cleanup);

  function renderPage() {
    return render(
      <LocaleProvider locale="en">
        <ToastProvider>
          <BroadcastsPage />
        </ToastProvider>
      </LocaleProvider>,
    );
  }

  async function openCreateDialog() {
    renderPage();
    const createBtn = await screen.findByRole("button", { name: /new broadcast/i });
    fireEvent.click(createBtn);
    await waitFor(() => expect(screen.getByLabelText(/name/i)).toBeTruthy());
  }

  it("loads the user's groups for the selector", async () => {
    renderPage();
    await waitFor(() =>
      expect(calls.some((c) => c.url.startsWith("/api/dashboard/groups?"))).toBe(true),
    );
  });

  it("Specific group without a group selected → Create is DISABLED (impossible to submit)", async () => {
    await openCreateDialog();
    // Fill the required fields.
    fireEvent.change(screen.getByLabelText(/name/i), { target: { value: "My campaign" } });
    fireEvent.change(screen.getByLabelText(/subject/i), { target: { value: "Hello" } });
    const create = screen.getByTestId("create-broadcast") as HTMLButtonElement;
    expect(create.disabled).toBe(false); // all_contacts needs no group

    // Switch to Specific group — the group selector appears and Create disables.
    const audienceSelect = document.querySelector("select") as HTMLSelectElement;
    expect(audienceSelect).toBeTruthy();
    fireEvent.change(audienceSelect, { target: { value: "group" } });
    await waitFor(() => expect(screen.getByTestId("group-selector")).toBeTruthy());
    expect((screen.getByTestId("create-broadcast") as HTMLButtonElement).disabled).toBe(true);
    // No POST ever fired.
    expect(postBodies).toHaveLength(0);
  });

  it("selecting a group enables Create and the POST carries the NUMERIC targetGroupId", async () => {
    await openCreateDialog();
    fireEvent.change(screen.getByLabelText(/name/i), { target: { value: "My campaign" } });
    fireEvent.change(screen.getByLabelText(/subject/i), { target: { value: "Hello" } });

    const audienceSelect = document.querySelector("select") as HTMLSelectElement;
    fireEvent.change(audienceSelect, { target: { value: "group" } });
    await waitFor(() => expect(screen.getByTestId("group-selector")).toBeTruthy());

    // Choose "Product updates" (numeric id 11) in the group selector.
    const groupSelect = document.querySelectorAll("select")[1] as HTMLSelectElement;
    expect(groupSelect).toBeTruthy();
    fireEvent.change(groupSelect, { target: { value: "11" } });

    const create = screen.getByTestId("create-broadcast") as HTMLButtonElement;
    await waitFor(() => expect(create.disabled).toBe(false));
    fireEvent.click(create);
    await waitFor(() => expect(postBodies).toHaveLength(1));
    expect(postBodies[0]).toMatchObject({
      audienceType: "group",
      targetGroupId: 11,
    });
  });

  it("All contacts submits targetGroupId null", async () => {
    await openCreateDialog();
    fireEvent.change(screen.getByLabelText(/name/i), { target: { value: "My campaign" } });
    fireEvent.change(screen.getByLabelText(/subject/i), { target: { value: "Hello" } });
    fireEvent.click(screen.getByTestId("create-broadcast"));
    await waitFor(() => expect(postBodies).toHaveLength(1));
    expect(postBodies[0]).toMatchObject({
      audienceType: "all_contacts",
      targetGroupId: null,
    });
  });
});
