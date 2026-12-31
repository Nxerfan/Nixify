"use client";

import { motion } from "framer-motion";
import { BarChart3 } from "lucide-react";
import { useTranslations, useLocale } from "@/lib/i18n/LocaleProvider";
import type { DailyOtpPoint } from "@/hooks/useDashboardData";

const EASE = [0.22, 1, 0.36, 1] as const;

/**
 * Usage Chart widget — 7-day OTP volume bar chart with pure CSS bars.
 *
 * REAL DATA: the series comes from /api/dashboard/stats (`dailyOtpSeries`) —
 * the user's actual OTP send volume per local calendar day. The previous
 * implementation rendered a hardcoded MOCK_DATA array (fabricated numbers on
 * a production dashboard).
 *
 * No recharts dependency needed; the bars animate in with staggered spring.
 */



interface UsageChartProps {
  series: DailyOtpPoint[];
  loading: boolean;
}

export function UsageChart({ series, loading }: UsageChartProps) {
  const t = useTranslations();
  const { locale } = useLocale();
  const max = Math.max(1, ...series.map((p) => p.count));
  // Locale-aware short weekday (fa-IR for Persian, en-US otherwise).
  const weekdayFormatter = new Intl.DateTimeFormat(
    locale === "fa" ? "fa-IR" : "en-US",
    { weekday: "short" },
  );

  return (
    <div className="rounded-xl border border-border/60 bg-muted/40 p-5 backdrop-blur-xl">
      <div className="mb-4 flex items-center gap-2">
        <BarChart3 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
        <h3 className="text-sm font-medium text-foreground">{t("dashboard.widgets.usageChart.title")}</h3>
      </div>

      <div className="flex h-32 items-end justify-between gap-2">
        {series.length === 0 && loading ? (
          <div className="h-full w-full animate-pulse rounded bg-border/30" />
        ) : series.map((point, i) => {
          const weekday = weekdayFormatter.format(new Date(`${point.date}T00:00:00`));
          return (
            <div key={point.date} className="group/bar flex flex-1 flex-col items-center gap-2">
              <div className="flex h-full w-full items-end justify-center">
                <motion.div
                  className="w-full max-w-[28px] rounded-t-md bg-gradient-to-t from-emerald-600/80 to-teal-400/80"
                  initial={{ height: 0 }}
                  animate={{ height: `${(point.count / max) * 100}%` }}
                  transition={{ delay: i * 0.08, type: "spring", stiffness: 100, damping: 15 }}
                  whileHover={{ backgroundColor: "rgba(52,211,153,1)" }}
                  title={`${point.date}: ${point.count === 1 ? t("dashboard.widgets.usageChart.otpCount").replace("{count}", String(point.count)) : t("dashboard.widgets.usageChart.otpCountPlural").replace("{count}", String(point.count))}`}
                />
              </div>
              <span className="text-xs text-muted-foreground/50">{weekday}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
