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
 */

const EASE = [0.22, 1, 0.36, 1] as const;

interface ActivityResponse {
  activities?: Array<{ id: string; timestamp: string }>;
}

export function StatusBar() {
  const t = useTranslations();
  const [time, setTime] = useState(new Date());
  const [lastOtpAt, setLastOtpAt] = useState<string | null>(null);

  useEffect(() => {
    const interval = setInterval(() => setTime(new Date()), 1000);
    return () => clearInterval(interval);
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
        <span className="flex items-center gap-1.5">
          <span className="relative flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-50" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-400" />
          </span>
          {t("dashboard.widgets.statusBar.systemHealthy")}
        </span>
        <span className="hidden items-center gap-1.5 sm:flex">
          <CheckCircle2 className="h-3 w-3 text-emerald-600 dark:text-emerald-400/60" />
          {t("dashboard.widgets.statusBar.allServicesOperational")}
        </span>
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
