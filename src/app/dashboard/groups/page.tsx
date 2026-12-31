/* eslint-disable react-hooks/set-state-in-effect --
 * Pre-existing async data-fetch pattern: setState occurs inside async
 * callbacks (.then / await), not synchronously in the effect body.
 */
"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useRelativeTime } from "@/lib/i18n/relative-time";
import { toast } from "sonner";
import {
  Card, CardContent,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  UsersRound, Plus, Search, ChevronLeft, ChevronRight, Folder,
} from "lucide-react";
import { useTranslations } from "@/lib/i18n/LocaleProvider";
import { Ltr } from "@/lib/i18n/Ltr";

/**
 * /dashboard/groups — the real GROUPS LIST page (strict recheck item 10).
 *
 * Before this, the route rendered a broken copy of the group DETAIL page
 * (it read a `groupId` route param that does not exist on this route, so it
 * fetched `/api/dashboard/groups/undefined` and could never list anything).
 *
 * Now: list + search + pagination + create, backed by the EXISTING
 * GET/POST /api/dashboard/groups API. Detail lives at
 * /dashboard/groups/[groupId] (unchanged).
 */

interface GroupRow {
  id: number;
  group_id: string;
  name: string;
  description: string | null;
  member_count: number;
  created_at: string;
  updated_at: string;
}

interface Pagination {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export default function GroupsPage() {
  const t = useTranslations();
  const router = useRouter();
  const formatRelative = useRelativeTime();

  const [groups, setGroups] = useState<GroupRow[]>([]);
  const [pagination, setPagination] = useState<Pagination | null>(null);
  const [loading, setLoading] = useState(true);
  const [authChecked, setAuthChecked] = useState(false);
  const [entitled, setEntitled] = useState(true);
  const [notFound, setNotFound] = useState(false);

  // Filters.
  const [search, setSearch] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [page, setPage] = useState(1);

  // Create dialog.
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: "10" });
      if (search) params.set("search", search);
      const res = await fetch(`/api/dashboard/groups?${params.toString()}`);
      if (res.status === 401) {
        router.push("/auth?next=/dashboard/groups");
        return;
      }
      if (res.status === 403) {
        setEntitled(false);
        setAuthChecked(true);
        setLoading(false);
        return;
      }
      if (res.status === 404) {
        setNotFound(true);
        setAuthChecked(true);
        setLoading(false);
        return;
      }
      if (!res.ok) {
        toast.error(t("dashboard.toasts.groupsLoadFailed"));
        return;
      }
      const data = await res.json();
      setGroups(data.groups ?? []);
      setPagination(data.pagination ?? null);
      setAuthChecked(true);
    } catch {
      toast.error(t("dashboard.toasts.groupsLoadFailed"));
    } finally {
      setLoading(false);
    }
  }, [page, search, router, toast, t]);

  useEffect(() => { load(); }, [load]);

  function submitSearch(e: React.FormEvent) {
    e.preventDefault();
    setPage(1);
    setSearch(searchInput.trim());
  }

  async function handleCreate() {
    const name = newName.trim();
    if (!name) {
      toast.error(t("dashboard.groups.nameRequired"));
      return;
    }
    setCreating(true);
    try {
      const res = await fetch("/api/dashboard/groups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          description: newDescription.trim() || undefined,
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        toast.error(t("dashboard.toasts.groupCreateFailed"), {
          description: d?.error?.message ?? "",
        });
        return;
      }
      toast.success(t("dashboard.toasts.groupCreated"));
      setNewName("");
      setNewDescription("");
      setCreateOpen(false);
      setPage(1);
      setSearch("");
      setSearchInput("");
      load();
    } catch {
      toast.error(t("dashboard.toasts.groupCreateFailed"));
    } finally {
      setCreating(false);
    }
  }

  const tr = (key: string) => t(`dashboard.groups.${key}`);

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-8">
      {/* Header */}
      <div className="mb-8 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-emerald-500/15 bg-emerald-500/10">
            <UsersRound className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-foreground">{tr("title")}</h1>
            <p className="text-sm text-muted-foreground/80">{tr("subtitle")}</p>
          </div>
        </div>
        <Button onClick={() => setCreateOpen(true)} className="gap-2">
          <Plus className="h-4 w-4" /> {tr("addGroup")}
        </Button>
      </div>

      {/* Search */}
      <form onSubmit={submitSearch} className="mb-6 flex gap-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-1/2 ltr:left-3 rtl:right-3 h-4 w-4 -translate-y-1/2 text-muted-foreground/60" />
          <Input
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder={tr("searchPlaceholder")}
            className="ltr:pl-9 rtl:pr-9"
            maxLength={200}
            aria-label={tr("searchPlaceholder")}
          />
        </div>
        <Button type="submit" variant="outline">{tr("search")}</Button>
      </form>

      {/* Loading */}
      {(loading || !authChecked) && (
        <div className="space-y-3">
          {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-16 w-full" />)}
        </div>
      )}

      {/* Not entitled */}
      {authChecked && !entitled && (
        <Card>
          <CardContent className="p-10 text-center">
            <p className="text-sm text-muted-foreground">{tr("notAvailable")}</p>
          </CardContent>
        </Card>
      )}

      {/* Not found */}
      {authChecked && entitled && notFound && (
        <Card>
          <CardContent className="p-10 text-center">
            <p className="text-sm text-muted-foreground">{tr("notFound")}</p>
          </CardContent>
        </Card>
      )}

      {/* Empty */}
      {authChecked && entitled && !notFound && !loading && groups.length === 0 && (
        <Card>
          <CardContent className="p-10 text-center">
            <Folder className="mx-auto mb-3 h-8 w-8 text-muted-foreground/50" />
            <p className="font-medium text-foreground">{tr("empty")}</p>
            <p className="mt-1 text-sm text-muted-foreground/80">{tr("emptyDescription")}</p>
          </CardContent>
        </Card>
      )}

      {/* List */}
      {authChecked && entitled && !notFound && groups.length > 0 && (
        <div className="space-y-3">
          {groups.map((g) => (
            <Link
              key={g.id}
              href={`/dashboard/groups/${g.group_id}`}
              className="block"
              aria-label={g.name}
            >
              <Card className="transition-colors hover:border-emerald-500/30">
                <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="truncate font-medium text-foreground">{g.name}</p>
                      <Badge variant="secondary" className="shrink-0">
                        {t("dashboard.groups.memberCount")}:{" "}
                        <Ltr>{g.member_count}</Ltr>
                      </Badge>
                    </div>
                    {g.description && (
                      <p className="mt-0.5 truncate text-sm text-muted-foreground/80">
                        {g.description}
                      </p>
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground/60">
                    <p>{tr("created")} {formatRelative(new Date(g.created_at))}</p>
                    <p>{tr("updated")} {formatRelative(new Date(g.updated_at))}</p>
                  </div>
                </CardContent>
              </Card>
            </Link>
          ))}
        </div>
      )}

      {/* Pagination */}
      {pagination && pagination.totalPages > 1 && (
        <div className="mt-6 flex items-center justify-between">
          <p className="text-sm text-muted-foreground">
            {t("dashboard.contacts.pageOf")
              .replace("{page}", String(pagination.page))
              .replace("{total}", String(pagination.totalPages))}
          </p>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={pagination.page <= 1}
              aria-label={t("dashboard.groups.prevPage")}
            >
              <ChevronLeft className="h-4 w-4 rtl:rotate-180" />
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPage((p) => p + 1)}
              disabled={pagination.page >= pagination.totalPages}
              aria-label={t("dashboard.groups.nextPage")}
            >
              <ChevronRight className="h-4 w-4 rtl:rotate-180" />
            </Button>
          </div>
        </div>
      )}

      {/* Create dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{tr("createGroupTitle")}</DialogTitle>
            <DialogDescription>{tr("createGroupDescription")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="group-name">{t("dashboard.groups.name")}</Label>
              <Input
                id="group-name"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                maxLength={100}
                placeholder={tr("namePlaceholder")}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="group-description">{tr("descriptionOptional")}</Label>
              <Textarea
                id="group-description"
                value={newDescription}
                onChange={(e) => setNewDescription(e.target.value)}
                rows={3}
                maxLength={500}
                placeholder={tr("descriptionPlaceholder")}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)} disabled={creating}>
              {t("dashboard.common.cancel")}
            </Button>
            <Button onClick={handleCreate} disabled={creating || !newName.trim()}>
              {creating ? t("dashboard.groups.creating") : tr("addGroup")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
