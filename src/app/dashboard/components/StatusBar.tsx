"use client";

import { useEffect, useState } from "react";
import { motion } from "framer-motion";
import { Activity, CheckCircle2 } from "lucide-react";
import { useTranslations } from "@/lib/i18n/LocaleProvider";

/**
 * Status bar — bottom-fixed bar showing the live clock + system status.
 *
 * The "Last OTP" segment shows the REAL timestamp of the latest activity
 * (fetched once from /api/dashboard/activity) — the previous implementation
 * randomized fake "just now / N min ago" values, which was neither localized
 * nor truthful. If the fetch fails or there is no activity yet, the segment
 * is simply not rendered.
 *
 * deep-audit M-DUI-3 — the system-health segment is REAL: it polls
 * GET /api/health every 30s (immediately on mount) instead of rendering a
 * hardcoded "system healthy" + emerald dot. States: ok → green dot +
 * systemHealthy label; degraded → amber dot + .degraded label; down (or
 * HTTP error / fetch error) → red dot + .down label; initial/loading →
 * gray dot + .checking label. The interval is cleared on unmount and no
 * state is set after unmount (cancelled flag).
 */

type HealthState = "checking" | "ok" | "degraded" | "down";

interface HealthResponse {
  data?: { status?: string };
}

const EASE = [0.22, 1, 0.36, 1] as const;

interface ActivityResponse {
  activities?: Array<{ id: string; timestamp: string }>;
}

export function StatusBar() {
  const t = useTranslations();
  const [time, setTime] = useState(new Date());
  const [lastOtpAt, setLastOtpAt] = useState<string | null>(null);
  const [health, setHealth] = useState<HealthState>("checking");

  useEffect(() => {
    const interval = setInterval(() => setTime(new Date()), 1000);
    return () => clearInterval(interval);
  }, []);

  // deep-audit M-DUI-3 — poll the REAL health endpoint every 30s.
  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      try {
        const res = await fetch("/api/health", { cache: "no-store" });
        if (cancelled) return;
        if (!res.ok) {
          // /api/health returns 503 when a CRITICAL service is down.
          setHealth("down");
          return;
        }
        const json: HealthResponse | null = await res.json().catch(() => null);
        if (cancelled) return;
        const status = json?.data?.status;
        setHealth(
          status === "operational"
            ? "ok"
            : status === "degraded"
              ? "degraded"
              : "down",
        );
      } catch {
        if (!cancelled) setHealth("down");
      }
    };
    check();
    const interval = setInterval(check, 30_000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/dashboard/activity?limit=1", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: ActivityResponse | null) => {
        if (cancelled || !json || !json.activities || json.activities.length === 0) return;
        setLastOtpAt(json.activities[0].timestamp);
      })
      .catch(() => {
        /* no activity segment rendered on failure */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  function relativeTime(iso: string): string {
    const mins = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
    if (mins < 1) return t("dashboard.widgets.statusBar.justNow");
    if (mins < 60) return t("dashboard.widgets.statusBar.minutesAgo").replace("{min}", String(mins));
    const hours = Math.floor(mins / 60);
    if (hours < 24) return t("dashboard.widgets.statusBar.hoursAgo").replace("{hours}", String(hours));
    return t("dashboard.widgets.statusBar.daysAgo").replace("{days}", String(Math.floor(hours / 24)));
  }

  return (
    <motion.div
      className="flex items-center justify-between border-t border-border/60 px-4 py-2 text-xs text-muted-foreground/70"

      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: 0.5, duration: 0.4, ease: EASE }}
    >
      <div className="flex items-center gap-4">
        <span className="flex items-center gap-1.5" role="status">
          <span className="relative flex h-2 w-2">
            {health === "ok" && (
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-50" />
            )}
            {health === "degraded" && (
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-50" />
            )}
            {health === "down" && (
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-400 opacity-50" />
            )}
            <span
              className={`relative inline-flex h-2 w-2 rounded-full ${
                health === "ok"
                  ? "bg-emerald-400"
                  : health === "degraded"
                    ? "bg-amber-400"
                    : health === "down"
                      ? "bg-red-400"
                      : "bg-muted-foreground/40"
              }`}
            />
          </span>
          {health === "ok" && t("dashboard.widgets.statusBar.systemHealthy")}
          {health === "degraded" && t("dashboard.widgets.statusBar.degraded")}
          {health === "down" && t("dashboard.widgets.statusBar.down")}
          {health === "checking" && t("dashboard.widgets.statusBar.checking")}
        </span>
        {health === "ok" && (
          <span className="hidden items-center gap-1.5 sm:flex">
            <CheckCircle2 className="h-3 w-3 text-emerald-600 dark:text-emerald-400/60" />
            {t("dashboard.widgets.statusBar.allServicesOperational")}
          </span>
        )}
      </div>
      <div className="flex items-center gap-4">
        {lastOtpAt && (
          <span className="hidden items-center gap-1.5 md:flex">
            <Activity className="h-3 w-3 text-emerald-600 dark:text-emerald-400/60" />
            {t("dashboard.widgets.statusBar.lastOtp")}: {relativeTime(lastOtpAt)}
          </span>
        )}
        <span className="font-mono tabular-nums">
          {time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
        </span>
      </div>
    </motion.div>
  );
}
