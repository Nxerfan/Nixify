"use client";

import { useState, useEffect, useCallback } from "react";

/**
 * Widget management hook. Tracks which widgets are enabled + their order.
 * Persists to localStorage (server-side widget-config persistence is not a
 * product feature — layout is a client preference). Provides toggle + reorder
 * operations.
 *
 * Only REAL widgets are listed: the random-data Activity Heatmap, the fake
 * "live" event stream (SAMPLE_EVENTS with a pulsing badge), and the
 * announcements widget (no component ever existed — enabling it silently
 * rendered null) were removed with the mock-data cleanup.
 */

export interface WidgetConfig {
  id: string;
  name: string;
  description: string;
  icon: string; // lucide icon name
  enabled: boolean;
  order: number;
}

const DEFAULT_WIDGETS: WidgetConfig[] = [
  { id: "usage-chart", name: "Usage Chart", description: "Your OTP volume over the last 7 days", icon: "BarChart3", enabled: true, order: 0 },
  { id: "quick-actions", name: "Quick Actions", description: "Common tasks and shortcuts", icon: "Zap", enabled: true, order: 1 },
  { id: "recent-activity", name: "Recent Activity", description: "Latest sign-ins and signups", icon: "Activity", enabled: true, order: 2 },
  { id: "tip-of-the-day", name: "Tip of the Day", description: "Helpful usage suggestions", icon: "Lightbulb", enabled: true, order: 3 },
];

const STORAGE_KEY = "mg_dashboard_widgets";

export function useWidgets() {
  // Lazy initializer: reads from localStorage on the client (SSR-safe).
  const [widgets, setWidgets] = useState<WidgetConfig[]>(() => {
    if (typeof window === "undefined") return DEFAULT_WIDGETS;
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      return saved ? JSON.parse(saved) : DEFAULT_WIDGETS;
    } catch {
      return DEFAULT_WIDGETS;
    }
  });

  // Persist to localStorage whenever widgets change.
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(widgets));
    } catch {
      // ignore quota errors
    }
  }, [widgets]);

  const toggleWidget = useCallback((id: string) => {
    setWidgets((prev) => prev.map((w) => (w.id === id ? { ...w, enabled: !w.enabled } : w)));
  }, []);

  const reorderWidgets = useCallback((newOrder: WidgetConfig[]) => {
    setWidgets(newOrder.map((w, i) => ({ ...w, order: i })));
  }, []);

  const enabledWidgets = widgets.filter((w) => w.enabled).sort((a, b) => a.order - b.order);
  const availableWidgets = widgets.filter((w) => !w.enabled);

  return { widgets, enabledWidgets, availableWidgets, toggleWidget, reorderWidgets, loaded: true };
}
