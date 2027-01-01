/**
 * @vitest-environment jsdom
 *
 * deep-audit M-DUI-2 — CommandPalette commands must DO something real.
 *
 * The old palette had goto-dashboard/goto-activity/goto-settings entries
 * whose action ONLY closed the palette (no navigation), plus fake
 * send-test/export-data no-ops that did nothing at all. Corrected contract:
 *   - every goto-* command navigates via router.push to its dashboard route;
 *   - add-widget opens the widget library;
 *   - the fake send-test / export-data entries no longer exist.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import React from "react";
import { CommandPalette } from "./CommandPalette";

const pushMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, replace: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/dashboard",
  useSearchParams: () => new URLSearchParams(),
}));

describe("CommandPalette — every command is a real action (deep-audit M-DUI-2)", () => {
  const onAddWidget = vi.fn();
  const onClose = vi.fn();

  beforeEach(() => {
    pushMock.mockClear();
    onAddWidget.mockClear();
    onClose.mockClear();
  });
  afterEach(cleanup);

  function renderPalette() {
    return render(
      React.createElement(CommandPalette, { open: true, onClose, onAddWidget }),
    );
  }

  it("goto-dashboard navigates to /dashboard and closes the palette", () => {
    renderPalette();
    fireEvent.click(screen.getByRole("button", { name: /Go to Dashboard/i }));
    expect(pushMock).toHaveBeenCalledWith("/dashboard");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("goto-activity navigates to /dashboard/activity and closes the palette", () => {
    renderPalette();
    fireEvent.click(screen.getByRole("button", { name: /View Activity/i }));
    expect(pushMock).toHaveBeenCalledWith("/dashboard/activity");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("goto-settings navigates to /dashboard/settings and closes the palette", () => {
    renderPalette();
    fireEvent.click(screen.getByRole("button", { name: /Go to Settings/i }));
    expect(pushMock).toHaveBeenCalledWith("/dashboard/settings");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("add-widget opens the widget library (no navigation)", () => {
    renderPalette();
    fireEvent.click(screen.getByRole("button", { name: /Add Widget/i }));
    expect(onAddWidget).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(pushMock).not.toHaveBeenCalled();
  });

  it("Enter on the selected command navigates (keyboard path works)", () => {
    renderPalette();
    // First command is selected by default (selectedIndex=0 → goto-dashboard).
    fireEvent.keyDown(window, { key: "Enter" });
    expect(pushMock).toHaveBeenCalledWith("/dashboard");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("the removed fake no-op commands (send test OTP / export data) are gone", () => {
    renderPalette();
    expect(screen.queryByRole("button", { name: /Send Test OTP/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Export Data/i })).toBeNull();
    expect(screen.queryByText(/Send Test OTP/i)).toBeNull();
    expect(screen.queryByText(/Export Data/i)).toBeNull();
  });

  it("exactly four commands remain (three navigations + the widget library)", () => {
    renderPalette();
    const buttons = screen.getAllByRole("button").filter(
      (b) => b.closest("div.max-h-72") !== null,
    );
    expect(buttons).toHaveLength(4);
  });
});
