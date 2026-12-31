"use client";

import { useCallback, useEffect, useState } from "react";
import { AmbientBackground } from "@/app/auth/components/AmbientBackground";
import { Activity, ArrowLeft, RefreshCw, Loader2 } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "@/lib/i18n/LocaleProvider";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { CSSProperties } from "react";
import { UserPlus, LogIn, Mail, CheckCircle2, KeyRound } from "lucide-react";

/**
 * Activity page — the REAL activity feed.
 *
 * Wired to the real activity API (session-authenticated, tenant-scoped OTP
 * events). Replaces the previous placeholder card that pointed users at the
 * API "for real data" while the endpoint existed the whole time.
 */

interface ActivityItem {
  id: string;
  type: "signup" | "signin" | "otp_sent" | "otp_verified" | "password_reset";
  description: string;
  timestamp: string;
  email: string;
}

const TYPE_CONFIG: Record<ActivityItem["type"], { icon: React.ComponentType<{ className?: string; style?: CSSProperties }>; color: string }> = {
  signup: { icon: UserPlus, color: "#34d399" },
  signin: { icon: LogIn, color: "#2dd4bf" },
  otp_sent: { icon: Mail, color: "#6ee7b7" },
  otp_verified: { icon: CheckCircle2, color: "#14b8a6" },
  password_reset: { icon: KeyRound, color: "#5eead4" },
};

const TYPE_LABEL_KEYS: Record<ActivityItem["type"], string> = {
  signup: "dashboard.widgets.recentActivity.typeSignup",
  signin: "dashboard.widgets.recentActivity.typeSignin",
  otp_sent: "dashboard.widgets.recentActivity.typeOtpSent",
  otp_verified: "dashboard.widgets.recentActivity.typeOtpVerified",
  password_reset: "dashboard.widgets.recentActivity.typePasswordReset",
};

export default function ActivityPage() {
  const t = useTranslations();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activities, setActivities] = useState<ActivityItem[]>([]);

  const load = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      const res = await fetch(`/api/dashboard/activity?${params.toString()}`, {
        cache: "no-store",
      });
      if (res.status === 401) {
        window.location.href = "/auth?next=/dashboard/activity";
        return;
      }
      if (!res.ok) {
        setError(t("dashboard.activity.loadError"));
        return;
      }
      const json = (await res.json()) as { activities: ActivityItem[] };
      setActivities(json.activities ?? []);
      setError(null);
    } catch {
      setError(t("dashboard.activity.loadError"));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    const timer = setTimeout(() => load(), 0);
    return () => clearTimeout(timer);
  }, [load]);

  function timeAgo(iso: string): string {
    const mins = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
    if (mins < 1) return t("dashboard.widgets.recentActivity.justNow");
    if (mins < 60) return t("dashboard.widgets.recentActivity.minutesAgo").replace("{min}", String(mins));
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return t("dashboard.widgets.recentActivity.hoursAgo").replace("{hours}", String(hrs));
    return t("dashboard.widgets.recentActivity.daysAgo").replace("{days}", String(Math.floor(hrs / 24)));
  }

  return (
    <>
      <AmbientBackground />
      <div className="mx-auto max-w-4xl px-4 py-12">
        <Link href="/dashboard" className="mb-6 inline-flex items-center gap-1.5 text-sm text-muted-foreground/70 hover:text-muted-foreground">
          <ArrowLeft className="h-4 w-4" /> {t("dashboard.activity.backToDashboard")}
        </Link>
        <div className="flex items-center justify-between gap-4 mb-8">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-emerald-500/10 border border-emerald-500/15">
              <Activity className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
            </div>
            <div>
              <h1 className="text-2xl font-bold text-foreground">{t("dashboard.activity.title")}</h1>
              <p className="text-sm text-muted-foreground/70">{t("dashboard.activity.subtitle")}</p>
            </div>
          </div>
          <Button variant="outline" size="sm" onClick={() => { setLoading(true); load(); }} disabled={loading}>
            {loading ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-1 h-4 w-4" />}
            {t("dashboard.deliveries.refresh")}
          </Button>
        </div>

        {error ? (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/5 p-8 text-center backdrop-blur-xl">
            <p className="text-sm text-rose-600 dark:text-rose-400">{error}</p>
            <Button className="mt-4" size="sm" variant="outline" onClick={() => { setLoading(true); load(); }}>
              {t("dashboard.deliveries.refresh")}
            </Button>
          </div>
        ) : loading ? (
          <div className="space-y-2">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        ) : activities.length === 0 ? (
          <div className="rounded-xl border border-border/60 bg-muted/40 p-8 text-center backdrop-blur-xl">
            <p className="text-sm text-muted-foreground/70">{t("dashboard.activity.emptyReal")}</p>
          </div>
        ) : (
          <div className="rounded-xl border border-border/60 bg-muted/40 backdrop-blur-xl">
            <ul className="divide-y divide-border/60">
              {activities.map((act) => {
                const cfg = TYPE_CONFIG[act.type] ?? TYPE_CONFIG.otp_sent;
                const Icon = cfg.icon;
                return (
                  <li key={act.id} className="flex items-center gap-4 px-5 py-4">
                    <div
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
                      style={{ backgroundColor: `${cfg.color}15` }}
                    >
                      <Icon className="h-4 w-4" style={{ color: cfg.color }} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-foreground">
                        {t(TYPE_LABEL_KEYS[act.type]) || act.description}
                      </p>
                      <p dir="ltr" className="truncate text-xs text-muted-foreground/60">{act.email}</p>
                    </div>
                    <span className="shrink-0 text-xs text-muted-foreground/60">{timeAgo(act.timestamp)}</span>
                  </li>
                );
              })}
            </ul>
            <div className="border-t border-border/60 px-5 py-2">
              <Badge variant="secondary">{t("dashboard.activity.recent")}</Badge>
            </div>
          </div>
        )}
      </div>
    </>
  );
}
