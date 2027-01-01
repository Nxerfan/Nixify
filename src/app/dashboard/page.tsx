"use client";

import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { DashboardHeader } from "./components/DashboardHeader";
import { StatsGrid } from "./components/StatsGrid";
import { WidgetGrid } from "./components/WidgetGrid";
import { WidgetLibrary } from "./components/WidgetLibrary";
import { CommandPalette } from "./components/CommandPalette";
import { GettingStartedCard } from "./components/GettingStartedCard";
import { useDashboardData } from "@/hooks/useDashboardData";
import { useWidgets } from "@/hooks/useWidgets";
import { useTranslations } from "@/lib/i18n/LocaleProvider";

/**
 * Main dashboard page — assembles the header, stats grid, widget grid,
 * widget library panel, and command palette into a cohesive experience.
 *
 * Visible strings (overview title/subtitle, empty widget state, widget
 * count summary) are sourced from the translation dictionary via
 * `useTranslations()`.
 *
 * Keyboard shortcuts:
 *   Cmd+K / Ctrl+K → open command palette
 *   A              → open widget library (when palette is closed)
 */

export default function DashboardV2Page() {
  // deep-audit M-DUI-4 — the hook's error + authExpired flags are consumed:
  // a failed fetch renders a localized error banner with a Retry button
  // (no more silent zeros), and a 401/403 redirects to /auth.
  const { stats, activity, profile, loading, error, authExpired, refetch } = useDashboardData();
  const { enabledWidgets, availableWidgets, toggleWidget, reorderWidgets, loaded } = useWidgets();
  const [widgetLibOpen, setWidgetLibOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const t = useTranslations();
  const router = useRouter();

  // Session expired (401/403 on the dashboard endpoints) → re-authenticate.
  useEffect(() => {
    if (authExpired) router.push("/auth");
  }, [authExpired, router]);

  // Cmd+K shortcut
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  return (
    <div className="mx-auto max-w-6xl p-6 lg:p-8">
      <h1 className="sr-only">{t("dashboard.overview.title")}</h1>
      <DashboardHeader
        name={profile?.name ?? "User"}
        onAddWidget={() => setWidgetLibOpen(true)}
        onOpenPalette={() => setPaletteOpen(true)}
      />

      {/* deep-audit M-DUI-4 — fetch failure banner with Retry (localized). */}
      {error && (
        <div
          role="alert"
          className="mt-4 flex flex-col items-start justify-between gap-3 rounded-xl border border-red-500/30 bg-red-500/5 p-4 sm:flex-row sm:items-center"
        >
          <p className="text-sm text-red-600 dark:text-red-400">
            {t("dashboard.overview.loadError")}
          </p>
          <button
            type="button"
            onClick={() => refetch()}
            className="rounded-lg border border-red-500/30 px-3 py-1.5 text-sm font-medium text-red-600 transition-colors hover:bg-red-500/10 dark:text-red-400"
          >
            {t("dashboard.overview.retry")}
          </button>
        </div>
      )}

      {/* Getting Started card (only for users who haven't completed onboarding) */}
      <GettingStartedCard />

      {/* Stats grid */}
      <div className="mt-8">
        <StatsGrid stats={stats} loading={loading} />
      </div>

      {/* Section label */}
      <div className="mb-4 mt-10 flex items-center justify-between">
        <h2 className="text-sm font-medium text-muted-foreground">{t("dashboard.overview.yourWidgets")}</h2>
        <span className="text-xs text-muted-foreground/50">
          {enabledWidgets.length} {t("common.status.active")}
        </span>
      </div>

      {/* Widget grid */}
      {loaded && enabledWidgets.length > 0 ? (
        <WidgetGrid
          widgets={enabledWidgets}
          onReorder={reorderWidgets}
          activities={activity}
          loading={loading}
          dailyOtpSeries={stats?.dailyOtpSeries ?? []}
        />
      ) : (
        <div className="rounded-xl border border-border/60 bg-muted/40 p-12 text-center backdrop-blur-xl">
          <p className="text-sm text-muted-foreground/70">{t("dashboard.overview.noWidgets")}</p>
          <button
            onClick={() => setWidgetLibOpen(true)}
            className="mt-2 text-sm text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 dark:text-emerald-300"
          >
            {t("dashboard.overview.addFirstWidget")}
          </button>
        </div>
      )}

      {/* Widget library panel */}
      <WidgetLibrary
        open={widgetLibOpen}
        onClose={() => setWidgetLibOpen(false)}
        availableWidgets={availableWidgets}
        enabledWidgets={enabledWidgets}
        onToggle={toggleWidget}
      />

      {/* Command palette */}
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onAddWidget={() => setWidgetLibOpen(true)}
      />
    </div>
  );
}
