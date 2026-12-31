"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Card, CardContent, CardDescription, CardHeader, CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { GuideBanner } from "@/components/guide/GuideBanner";
import {
  ArrowLeft, Inbox, RefreshCw, ChevronLeft, ChevronRight, Loader2, Search,
} from "lucide-react";
import { useTranslations } from "@/lib/i18n/LocaleProvider";

/**
 * Deliveries page — the REAL delivery monitoring UI.
 *
 * Wired to GET /api/dashboard/deliveries (session-authenticated, tenant-scoped):
 * list + status column + every filter the API supports (sourceType, status,
 * provider) + pagination (page/pageSize, total-driven). The table renders
 * exactly what the API returns — real rows only.
 */

const PAGE_SIZE = 20;

const SOURCE_TYPES = ["broadcast", "transactional", "otp"] as const;
const STATUSES = [
  "queued", "provider_accepted", "delivered", "deferred",
  "bounced", "complained", "rejected", "failed",
] as const;

interface DeliveryRow {
  id: number;
  deliveryId: string;
  sourceType: string;
  sourceId: string | null;
  provider: string;
  providerMessageId: string | null;
  currentStatus: string;
  lastErrorCode: string | null;
  createdAt: string;
  updatedAt: string;
}

interface DeliveriesState {
  deliveries: DeliveryRow[];
  total: number;
  page: number;
  page_size: number;
}

interface DeliveryEventRow {
  id: number;
  eventType: string;
  occurredAt: string;
  metadataJson: string | null;
}

interface DeliveryDetail {
  deliveryId: string;
  sourceType: string;
  sourceId: string | null;
  provider: string;
  providerMessageId: string | null;
  currentStatus: string;
  lastErrorCode: string | null;
  createdAt: string;
  updatedAt: string;
  events: DeliveryEventRow[];
}

export default function DeliveriesPage() {
  const router = useRouter();
  const t = useTranslations();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notAvailable, setNotAvailable] = useState(false);
  const [data, setData] = useState<DeliveriesState | null>(null);
  const [page, setPage] = useState(1);
  const [sourceType, setSourceType] = useState<string>("");
  const [status, setStatus] = useState<string>("");
  const [provider, setProvider] = useState<string>("");
  // STRICT-RECHECK ITEM 12 — expandable row detail + event history.
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [detailCache, setDetailCache] = useState<Record<string, DeliveryDetail>>({});
  const [detailLoading, setDetailLoading] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);

  async function toggleExpanded(deliveryId: string) {
    if (expandedId === deliveryId) {
      setExpandedId(null);
      return;
    }
    setExpandedId(deliveryId);
    if (detailCache[deliveryId]) return; // already loaded
    setDetailLoading(deliveryId);
    setDetailError(null);
    try {
      const res = await fetch(`/api/dashboard/deliveries/${encodeURIComponent(deliveryId)}`);
      if (!res.ok) {
        setDetailError(t("dashboard.deliveries.detailFailed"));
        return;
      }
      const json = (await res.json()) as { delivery: DeliveryDetail };
      setDetailCache((prev) => ({ ...prev, [deliveryId]: json.delivery }));
    } catch {
      setDetailError(t("dashboard.deliveries.detailFailed"));
    } finally {
      setDetailLoading(null);
    }
  }

  const fetchDeliveries = useCallback(async () => {
    setLoading(true);
    setError(null);
    setNotAvailable(false);
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
      if (sourceType) params.set("sourceType", sourceType);
      if (status) params.set("status", status);
      if (provider.trim()) params.set("provider", provider.trim());
      const res = await fetch(`/api/dashboard/deliveries?${params.toString()}`);
      if (res.status === 401) { router.push("/auth?next=/dashboard/deliveries"); return; }
      if (res.status === 403) { setNotAvailable(true); return; }
      if (!res.ok) { setError(t("dashboard.deliveries.loadError")); return; }
      const json = (await res.json()) as DeliveriesState;
      setData(json);
    } catch {
      setError(t("dashboard.deliveries.loadError"));
    } finally {
      setLoading(false);
    }
  }, [page, sourceType, status, provider, router, t]);

  // Defer the fetch off the effect body (react-hooks/set-state-in-effect):
  // the state transitions inside fetchDeliveries run in a timer callback,
  // not synchronously during the effect.
  useEffect(() => {
    const timer = setTimeout(() => fetchDeliveries(), 0);
    return () => clearTimeout(timer);
  }, [fetchDeliveries]);

  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1;

  function applyFiltersAndReset(next: {
    sourceType?: string;
    status?: string;
    provider?: string;
  }) {
    if (next.sourceType !== undefined) setSourceType(next.sourceType);
    if (next.status !== undefined) setStatus(next.status);
    if (next.provider !== undefined) setProvider(next.provider);
    if (page !== 1) setPage(1);
  }

  return (
    <>
      <div className="container mx-auto max-w-7xl px-4 py-8">
        <div className="mb-6 flex items-center gap-3">
          <Button variant="ghost" size="sm" onClick={() => router.push("/dashboard")}>
            <ArrowLeft className="mr-1 h-4 w-4" /> {t("dashboard.deliveries.backToDashboard")}
          </Button>
          <div>
            <h1 className="flex items-center gap-2 text-2xl font-bold">
              <Inbox className="h-6 w-6 text-emerald-600" /> {t("dashboard.deliveries.title")}
            </h1>
            <p className="text-sm text-muted-foreground">{t("dashboard.deliveries.subtitle")}</p>
          </div>
        </div>

        {/* Filters — exactly the ones the API supports */}
        <Card className="mb-4">
          <CardHeader className="pb-3">
            <CardTitle className="text-base">{t("dashboard.deliveries.filters")}</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-muted-foreground" htmlFor="flt-source">
                {t("dashboard.deliveries.filterSource")}
              </label>
              <Select
                value={sourceType || "all"}
                onValueChange={(v) => applyFiltersAndReset({ sourceType: v === "all" ? "" : v })}
              >
                <SelectTrigger id="flt-source" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t("dashboard.deliveries.filterAll")}</SelectItem>
                  {SOURCE_TYPES.map((s) => (
                    <SelectItem key={s} value={s}>{t(`dashboard.deliveries.source_${s}`) || s}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-muted-foreground" htmlFor="flt-status">
                {t("dashboard.deliveries.filterStatus")}
              </label>
              <Select
                value={status || "all"}
                onValueChange={(v) => applyFiltersAndReset({ status: v === "all" ? "" : v })}
              >
                <SelectTrigger id="flt-status" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t("dashboard.deliveries.filterAll")}</SelectItem>
                  {STATUSES.map((s) => (
                    <SelectItem key={s} value={s}>{t(`dashboard.deliveries.status_${s}`) || s}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-muted-foreground" htmlFor="flt-provider">
                {t("dashboard.deliveries.filterProvider")}
              </label>
              <div className="flex gap-2">
                <Input
                  id="flt-provider"
                  value={provider}
                  onChange={(e) => setProvider(e.target.value)}
                  placeholder="smtp"
                  dir="ltr"
                  className="font-mono text-xs"
                />
                <Button
                  variant="outline"
                  size="icon"
                  aria-label={t("dashboard.deliveries.applyProviderFilter")}
                  onClick={() => applyFiltersAndReset({ provider })}
                >
                  <Search className="h-4 w-4" />
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* List */}
        <Card>
          <CardHeader className="pb-3">
            <div className="flex items-center justify-between">
              <div>
                <CardTitle className="text-base">{t("dashboard.deliveries.listTitle")}</CardTitle>
                <CardDescription>
                  {data
                    ? t("dashboard.deliveries.resultCount").replace("{count}", String(data.total))
                    : t("dashboard.deliveries.loading")}
                </CardDescription>
              </div>
              <Button variant="outline" size="sm" onClick={() => fetchDeliveries()} disabled={loading}>
                {loading ? (
                  <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                ) : (
                  <RefreshCw className="mr-1 h-4 w-4" />
                )}
                {t("dashboard.deliveries.refresh")}
              </Button>
            </div>
          </CardHeader>
          <CardContent>
            {notAvailable ? (
              <div className="rounded-xl border border-border/60 bg-muted/40 p-8 text-center">
                <p className="text-sm text-muted-foreground">
                  {t("dashboard.deliveries.notAvailable")}
                </p>
                <Button className="mt-4" size="sm" onClick={() => router.push("/pricing")}>
                  {t("dashboard.deliveries.viewPlans")}
                </Button>
              </div>
            ) : loading && !data ? (
              <div className="space-y-2">
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-10 w-full" />
              </div>
            ) : error ? (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/5 p-8 text-center">
                <p className="text-sm text-rose-600 dark:text-rose-400">{error}</p>
                <Button className="mt-4" size="sm" variant="outline" onClick={() => fetchDeliveries()}>
                  {t("dashboard.deliveries.refresh")}
                </Button>
              </div>
            ) : !data || data.deliveries.length === 0 ? (
              <div className="rounded-xl border border-border/60 bg-muted/40 p-8 text-center">
                <p className="text-sm text-muted-foreground">{t("dashboard.deliveries.empty")}</p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b text-left">
                      <th className="px-3 py-2 font-medium">{t("dashboard.deliveries.columnStatus")}</th>
                      <th className="px-3 py-2 font-medium">{t("dashboard.deliveries.columnSource")}</th>
                      <th className="px-3 py-2 font-medium">{t("dashboard.deliveries.columnProvider")}</th>
                      <th className="px-3 py-2 font-medium">{t("dashboard.deliveries.columnMessageId")}</th>
                      <th className="px-3 py-2 font-medium">{t("dashboard.deliveries.columnError")}</th>
                      <th className="px-3 py-2 font-medium">{t("dashboard.deliveries.columnCreatedAt")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.deliveries.map((d) => (
                      <RowGroup
                        key={d.deliveryId}
                        row={d}
                        expanded={expandedId === d.deliveryId}
                        detail={detailCache[d.deliveryId] ?? null}
                        detailLoading={detailLoading === d.deliveryId}
                        detailError={expandedId === d.deliveryId ? detailError : null}
                        onToggle={() => toggleExpanded(d.deliveryId)}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* Pagination */}
            {data && data.total > data.page_size && (
              <div className="mt-4 flex items-center justify-between">
                <p className="text-xs text-muted-foreground">
                  {t("dashboard.deliveries.pageIndicator")
                    .replace("{page}", String(data.page))
                    .replace("{total}", String(totalPages))}
                </p>
                <div className="flex gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={page <= 1 || loading}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                  >
                    <ChevronLeft className="mr-1 h-4 w-4" /> {t("dashboard.deliveries.prevPage")}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={page >= totalPages || loading}
                    onClick={() => setPage((p) => p + 1)}
                  >
                    {t("dashboard.deliveries.nextPage")} <ChevronRight className="ml-1 h-4 w-4" />
                  </Button>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
      <GuideBanner guideSlug="emails" />
    </>
  );
}

/** A delivery row + its expandable detail/event-history row (strict recheck item 12). */
function RowGroup({
  row,
  expanded,
  detail,
  detailLoading,
  detailError,
  onToggle,
}: {
  row: DeliveryRow;
  expanded: boolean;
  detail: DeliveryDetail | null;
  detailLoading: boolean;
  detailError: string | null;
  onToggle: () => void;
}) {
  const t = useTranslations();
  return (
    <>
      <tr
        className={`cursor-pointer border-b last:border-0 hover:bg-muted/30 ${expanded ? "bg-muted/40" : ""}`}
        onClick={onToggle}
        aria-expanded={expanded}
        data-testid={`delivery-row-${row.deliveryId}`}
      >
        <td className="px-3 py-2">
          <span className="inline-flex items-center gap-1">
            <ChevronRight
              className={`h-3.5 w-3.5 text-muted-foreground/60 transition-transform ${expanded ? "rotate-90" : ""}`}
              aria-hidden
            />
            <StatusBadge
              status={row.currentStatus}
              label={t(`dashboard.deliveries.status_${row.currentStatus}`) || row.currentStatus}
            />
          </span>
        </td>
        <td className="px-3 py-2">{t(`dashboard.deliveries.source_${row.sourceType}`) || row.sourceType}</td>
        <td className="px-3 py-2 font-mono text-xs">{row.provider}</td>
        <td dir="ltr" className="max-w-40 truncate px-3 py-2 font-mono text-xs text-muted-foreground" title={row.providerMessageId ?? undefined}>
          {row.providerMessageId ?? "—"}
        </td>
        <td dir="ltr" className="max-w-32 truncate px-3 py-2 font-mono text-xs text-muted-foreground" title={row.lastErrorCode ?? undefined}>
          {row.lastErrorCode ?? "—"}
        </td>
        <td className="px-3 py-2 text-xs text-muted-foreground">
          {new Date(row.createdAt).toLocaleString()}
        </td>
      </tr>
      {expanded && (
        <tr className="border-b bg-muted/20">
          <td colSpan={6} className="px-4 py-4">
            <div className="grid gap-3 lg:grid-cols-[2fr_3fr]">
              {/* Delivery detail */}
              <div className="space-y-1.5 text-xs">
                <p className="font-semibold text-foreground">{t("dashboard.deliveries.detailTitle")}</p>
                <DetailLine label={t("dashboard.deliveries.deliveryIdLabel")} value={row.deliveryId} mono />
                <DetailLine label={t("dashboard.deliveries.sourceIdLabel")} value={row.sourceId ?? "—"} mono />
                <DetailLine
                  label={t("dashboard.deliveries.columnMessageId")}
                  value={row.providerMessageId ?? "—"}
                  mono
                />
                <DetailLine
                  label={t("dashboard.deliveries.columnError")}
                  value={row.lastErrorCode ?? "—"}
                  mono
                />
              </div>
              {/* Event history */}
              <div className="space-y-1.5 text-xs">
                <p className="font-semibold text-foreground">{t("dashboard.deliveries.eventHistory")}</p>
                {detailLoading ? (
                  <p className="text-muted-foreground">{t("dashboard.deliveries.loadingDetail")}</p>
                ) : detailError ? (
                  <p className="text-rose-600 dark:text-rose-400">{detailError}</p>
                ) : !detail ? (
                  <p className="text-muted-foreground">{t("dashboard.deliveries.loadingDetail")}</p>
                ) : detail.events.length === 0 ? (
                  <p className="text-muted-foreground">{t("dashboard.deliveries.noEvents")}</p>
                ) : (
                  <ol className="space-y-1">
                    {detail.events.map((e) => (
                      <li
                        key={e.id}
                        className="flex items-center justify-between gap-2 rounded-md border border-border/50 bg-background/60 px-2 py-1"
                      >
                        <span dir="ltr" className="font-mono text-[11px] text-foreground">
                          {e.eventType}
                        </span>
                        <span dir="ltr" className="text-[11px] text-muted-foreground">
                          {new Date(e.occurredAt).toLocaleString()}
                        </span>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

function DetailLine({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <p className="flex items-baseline justify-between gap-2">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span dir="ltr" className={`truncate text-right text-foreground ${mono ? "font-mono text-[11px]" : ""}`}>
        {value}
      </span>
    </p>
  );
}

function StatusBadge({ status, label }: { status: string; label: string }) {
  if (status === "delivered") {
    return <Badge className="bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">{label}</Badge>;
  }
  if (status === "bounced" || status === "complained") {
    return <Badge className="bg-rose-100 text-rose-700 dark:bg-rose-950 dark:text-rose-300">{label}</Badge>;
  }
  if (status === "failed" || status === "rejected") {
    return <Badge variant="destructive">{label}</Badge>;
  }
  if (status === "deferred") {
    return <Badge className="bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300">{label}</Badge>;
  }
  return <Badge variant="secondary">{label}</Badge>;
}
