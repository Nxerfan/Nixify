/**
 * @vitest-environment jsdom
 *
 * deep-audit M-DUI-1 — widget reorder must MERGE, never replace.
 *
 * The drag-and-drop grid passes only the ENABLED widgets it reorders. The
 * old implementation replaced the whole state with that subset, permanently
 * losing every disabled widget — after one reorder, a disabled widget could
 * never be re-enabled from the widget library (it no longer existed).
 *
 * These tests pin the corrected contract:
 *   - the pure merge helper reorders the passed-in list and RETAINS every
 *     previous widget not in it (enabled:false preserved);
 *   - the real hook (renderHook + jsdom localStorage) keeps disabled widgets
 *     available after a reorder with a subset.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import {
  useWidgets,
  mergeWidgetOrder,
  DEFAULT_WIDGETS,
  type WidgetConfig,
} from "@/hooks/useWidgets";

const allIds = (list: WidgetConfig[]) => list.map((w) => w.id).sort();

describe("mergeWidgetOrder (pure) — deep-audit M-DUI-1", () => {
  const usageChart = DEFAULT_WIDGETS[0];
  const quickActions = DEFAULT_WIDGETS[1];
  const recentActivity = DEFAULT_WIDGETS[2];
  const tipOfTheDay = DEFAULT_WIDGETS[3];

  it("reorders the passed-in subset and retains disabled widgets (enabled:false preserved)", () => {
    // previous state: all four, tip-of-the-day disabled.
    const previous: WidgetConfig[] = DEFAULT_WIDGETS.map((w) =>
      w.id === "tip-of-the-day" ? { ...w, enabled: false } : w,
    );
    // the drag grid passes ONLY the three enabled widgets, in a new order.
    const subset = [recentActivity, usageChart, quickActions];

    const merged = mergeWidgetOrder(previous, subset);

    // The disabled widget is RETAINED — nothing is lost.
    expect(allIds(merged)).toEqual(allIds(previous));
    const retainedTip = merged.find((w) => w.id === "tip-of-the-day")!;
    expect(retainedTip.enabled).toBe(false);

    // The reordered subset keeps its new order (re-indexed from 0).
    expect(merged.slice(0, 3).map((w) => w.id)).toEqual([
      "recent-activity",
      "usage-chart",
      "quick-actions",
    ]);
    expect(merged.slice(0, 3).map((w) => w.order)).toEqual([0, 1, 2]);
  });

  it("retention works even when EVERY passed-in widget is enabled and others are disabled", () => {
    const previous: WidgetConfig[] = [
      { id: "a", name: "A", description: "A", icon: "A", enabled: true, order: 0 },
      { id: "b", name: "B", description: "B", icon: "B", enabled: false, order: 1 },
      { id: "c", name: "C", description: "C", icon: "C", enabled: false, order: 2 },
    ];
    const merged = mergeWidgetOrder(previous, [previous[0]]);
    expect(allIds(merged)).toEqual(["a", "b", "c"]);
    expect(merged.find((w) => w.id === "b")!.enabled).toBe(false);
    expect(merged.find((w) => w.id === "c")!.enabled).toBe(false);
  });

  it("reordering the full set is unchanged from the old contract (all widgets present, new order)", () => {
    const merged = mergeWidgetOrder(DEFAULT_WIDGETS, [tipOfTheDay, recentActivity, quickActions, usageChart]);
    expect(allIds(merged)).toEqual(allIds(DEFAULT_WIDGETS));
    expect(merged.map((w) => w.id)).toEqual([
      "tip-of-the-day",
      "recent-activity",
      "quick-actions",
      "usage-chart",
    ]);
    expect(merged.map((w) => w.order)).toEqual([0, 1, 2, 3]);
  });

  it("a widget already in the passed-in list is never appended again from the previous state", () => {
    const previous: WidgetConfig[] = [
      { id: "a", name: "A", description: "A", icon: "A", enabled: true, order: 0 },
      { id: "b", name: "B", description: "B", icon: "B", enabled: false, order: 1 },
    ];
    const merged = mergeWidgetOrder(previous, [previous[0]]);
    // "a" appears exactly once (reordered head, NOT appended again from previous).
    expect(merged.filter((w) => w.id === "a")).toHaveLength(1);
    // "b" (not in the passed-in list) is retained exactly once.
    expect(merged.filter((w) => w.id === "b")).toHaveLength(1);
    expect(merged.map((w) => w.id)).toEqual(["a", "b"]);
  });
});

describe("useWidgets hook — reorder with a subset retains disabled widgets (deep-audit M-DUI-1)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("reorderWidgets(enabledSubset) keeps disabled widgets toggleable afterwards", async () => {
    const { result } = renderHook(() => useWidgets());

    // Start from defaults, disable one widget (as the library toggle does).
    act(() => {
      result.current.toggleWidget("tip-of-the-day");
    });
    expect(result.current.availableWidgets.map((w) => w.id)).toEqual(["tip-of-the-day"]);

    // The drag grid reorders ONLY the enabled widgets (a subset).
    act(() => {
      result.current.reorderWidgets(
        result.current.enabledWidgets.slice().reverse(),
      );
    });

    // REGRESSION: the disabled widget must still exist so it can be re-enabled.
    expect(result.current.widgets.map((w) => w.id).sort()).toEqual(
      allIds(DEFAULT_WIDGETS),
    );
    const disabled = result.current.widgets.find((w) => w.id === "tip-of-the-day");
    expect(disabled).toBeDefined();
    expect(disabled!.enabled).toBe(false);

    // And the retained widget can actually be re-enabled afterwards.
    act(() => {
      result.current.toggleWidget("tip-of-the-day");
    });
    expect(result.current.widgets.find((w) => w.id === "tip-of-the-day")!.enabled).toBe(true);
  });
});
