"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Card, CardContent, CardDescription, CardHeader, CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import {
  generateSnippet,
  MASKED_API_KEY_PLACEHOLDER,
  type Language,
} from "@/lib/dx/code-snippets";
import {
  ArrowLeft, FlaskConical, Send, Copy, Clock, History, Loader2,
} from "lucide-react";
import { useTranslations } from "@/lib/i18n/LocaleProvider";

const ENDPOINTS = [
  {
    id: "send",
    label: "POST /api/v1/otp/send",
    method: "POST",
    path: "/api/v1/otp/send",
    template: JSON.stringify({ email: "user@example.com", purpose: "signup" }, null, 2),
    requiresIdempotencyKey: false,
  },
  {
    id: "verify",
    label: "POST /api/v1/otp/verify",
    method: "POST",
    path: "/api/v1/otp/verify",
    template: JSON.stringify({ email: "user@example.com", code: "123456", purpose: "signup" }, null, 2),
    requiresIdempotencyKey: false,
  },
  {
    id: "resend",
    label: "POST /api/v1/otp/resend",
    method: "POST",
    path: "/api/v1/otp/resend",
    template: JSON.stringify({ email: "user@example.com", purpose: "signup" }, null, 2),
    requiresIdempotencyKey: false,
  },
  {
    id: "messages-send",
    label: "POST /api/v1/messages/send",
    method: "POST",
    path: "/api/v1/messages/send",
    // The messaging API requires an Idempotency-Key header (8-128 chars).
    // The playground generates a fresh UUID per send — a real key, not a
    // placeholder — and surfaces it in the UI below.
    template: JSON.stringify(
      { to: "user@example.com", template_slug: "welcome", variables: { name: "Alice" } },
      null,
      2,
    ),
    requiresIdempotencyKey: true,
  },
] as const;

type EndpointId = (typeof ENDPOINTS)[number]["id"];
type Endpoint = (typeof ENDPOINTS)[number];
const LANGS: { id: Language; label: string }[] = [
  { id: "curl", label: "cURL" },
  { id: "javascript", label: "JavaScript" },
  { id: "python", label: "Python" },
  { id: "go", label: "Go" },
];

interface ResponseState {
  status: number | null;
  statusText: string;
  durationMs: number | null;
  headers: Record<string, string>;
  body: string;
  error?: string;
}

interface HistoryItem {
  id: number;
  endpointId: EndpointId;
  path: string;
  method: string;
  status: number | null;
  durationMs: number | null;
  body: string;
  ts: number;
}

/**
 * RE-AUDIT round 2 — bounded request window for playground sends (the fetch
 * AbortController aborts at this deadline; see the sendRequest comment).
 */
const PLAYGROUND_REQUEST_TIMEOUT_MS = 30_000;

export default function PlaygroundPage() {
  const router = useRouter();
  const { toast } = useToast();
  const t = useTranslations();
  const [authChecked, setAuthChecked] = useState(false);
  const [endpointId, setEndpointId] = useState<EndpointId>("send");
  const [apiKey, setApiKey] = useState("");
  const [body, setBody] = useState(ENDPOINTS[0].template);
  const [sending, setSending] = useState(false);
  const [response, setResponse] = useState<ResponseState | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [lang, setLang] = useState<Language>("curl");
  const [historySeq, setHistorySeq] = useState(1);
  // Idempotency-Key for endpoints that require it (messages/send). A fresh
  // UUID per send — regenerated on each request so re-clicking Send is a NEW
  // request, exactly like a client retrying with a new key.
  const [idempotencyKey, setIdempotencyKey] = useState("");
  // STRICT-RECHECK ITEM 15 — the SNIPPET key is separate from the request
  // key: every snippet regeneration and every copy produces a FRESH UNUSED
  // key. Copying an example must never hand the user an already-consumed key.
  const [snippetKey, setSnippetKey] = useState("");
  useEffect(() => {
    setSnippetKey(
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : `pg-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
  }, [endpointId, lang, body, apiKey]);

  useEffect(() => {
    // Middleware already guards /admin/* — auth is guaranteed. Just render.
    setAuthChecked(true);
  }, []);

  const endpoint = useMemo(() => ENDPOINTS.find((e) => e.id === endpointId)!, [endpointId]);

  function selectEndpoint(id: EndpointId) {
    setEndpointId(id);
    const ep = ENDPOINTS.find((e) => e.id === id)!;
    setBody(ep.template);
  }

  async function sendRequest() {
    // deep-audit M-DUI-8 — no REAL request without explicit confirmation:
    // the send button performs a REAL API request that consumes plan quota.
    if (!window.confirm(t("dashboard.playground.confirmRealRequest"))) {
      return;
    }
    setSending(true);
    const start = Date.now();
    let parsedBody: Record<string, unknown> | null = null;
    try { parsedBody = body.trim() ? JSON.parse(body) : null; }
    catch {
      toast({ title: t("dashboard.playground.invalidJsonBody"), variant: "destructive" });
      setSending(false);
      return;
    }
    // Endpoints that require an Idempotency-Key get a fresh UUID for THIS
    // request (crypto.randomUUID() — browser-native, RFC 4122 v4).
    const requestIdempotencyKey = endpoint.requiresIdempotencyKey
      ? (typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `pg-${Date.now()}-${Math.random().toString(36).slice(2)}`)
      : null;
    if (requestIdempotencyKey) setIdempotencyKey(requestIdempotencyKey);
    // RE-AUDIT round 2 — SEND TIMEOUT/ABORT: the pre-fix fetch had NO
    // AbortController, so a stalled request hung the spinner forever
    // (`sending` never cleared; the form stayed disabled until reload).
    // Abort after PLAYGROUND_REQUEST_TIMEOUT_MS and surface a truthful
    // timeout error; the finally-block still releases the disabled state.
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), PLAYGROUND_REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(endpoint.path, {
        method: endpoint.method,
        headers: {
          "Content-Type": "application/json",
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          ...(requestIdempotencyKey ? { "Idempotency-Key": requestIdempotencyKey } : {}),
        },
        body: parsedBody ? JSON.stringify(parsedBody) : undefined,
        signal: controller.signal,
      });
      const text = await res.text();
      const durationMs = Date.now() - start;
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => { headers[k] = v; });
      let pretty = text;
      try { pretty = JSON.stringify(JSON.parse(text), null, 2); } catch { /* keep raw */ }
      setResponse({
        status: res.status,
        statusText: res.statusText,
        durationMs,
        headers,
        body: pretty,
      });
      setHistory((h) => [
        { id: historySeq, endpointId, path: endpoint.path, method: endpoint.method, status: res.status, durationMs, body, ts: Date.now() },
        ...h,
      ].slice(0, 5));
      setHistorySeq((n) => n + 1);
    } catch (err) {
      const durationMs = Date.now() - start;
      const aborted = err instanceof DOMException && err.name === "AbortError";
      setResponse({
        status: null,
        statusText: aborted ? t("dashboard.playground.requestTimeout") : t("dashboard.playground.networkError"),
        durationMs,
        headers: {},
        body: "",
        error: aborted ? t("dashboard.playground.requestTimeout") : err instanceof Error ? err.message : String(err),
      });
      toast({
        title: aborted ? t("dashboard.playground.requestTimeout") : t("dashboard.playground.requestFailed"),
        description: aborted ? t("dashboard.playground.requestTimeout") : err instanceof Error ? err.message : t("dashboard.playground.networkError"),
        variant: "destructive",
      });
    } finally {
      clearTimeout(abortTimer);
      setSending(false);
    }
  }

  function reRun(h: HistoryItem) {
    selectEndpoint(h.endpointId);
    setBody(h.body);
  }

  async function copy(text: string, label = t("dashboard.playground.copied")) {
    try { await navigator.clipboard.writeText(text); toast({ title: label }); }
    catch { toast({ title: t("dashboard.playground.copyFailed"), variant: "destructive" }); }
  }

  /** Copy the snippet AND rotate its Idempotency-Key: the NEXT snippet shown
   *  never reuses the key that was just handed out (strict recheck item 15).
   *
   *  deep-audit M-DUI-8 — the DISPLAYED snippet is masked (it contains
   *  mg_live_YOUR_API_KEY, never the real key). Only the CLIPBOARD text gets
   *  the real key substituted in, so the user can still copy a runnable
   *  snippet without the key ever being rendered on screen. */
  async function copySnippet() {
    const clipboardText = apiKey
      ? snippet.replaceAll(MASKED_API_KEY_PLACEHOLDER, apiKey)
      : snippet;
    await copy(clipboardText, t("dashboard.playground.snippetCopied").replace("{lang}", lang));
    if (endpoint.requiresIdempotencyKey) {
      setSnippetKey(
        typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID()
          : `pg-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      );
    }
  }

  const snippet = useMemo(() => {
    let parsed: Record<string, unknown> | null = null;
    try { parsed = body.trim() ? JSON.parse(body) : null; } catch { /* ignore */ }
    return generateSnippet({
      method: endpoint.method,
      path: endpoint.path,
      apiKey: apiKey || undefined,
      // deep-audit M-DUI-8 — the DISPLAYED snippet never contains the real
      // key: maskKey swaps it for the mg_live_YOUR_API_KEY placeholder (the
      // real key is substituted into the clipboard text on copy only).
      maskKey: true,
      body: parsed,
      language: lang,
      idempotencyKey: endpoint.requiresIdempotencyKey
        ? snippetKey || undefined
        : undefined,
    });
  }, [endpoint, apiKey, body, lang, snippetKey]);

  if (!authChecked) {
    return <div className="flex min-h-[60vh] items-center justify-center"><Skeleton className="h-8 w-8 rounded-full" /></div>;
  }

  return (
    <div className="container mx-auto max-w-7xl px-4 py-8">
      <div className="mb-6 flex items-center gap-3">
        <Button variant="ghost" size="sm" onClick={() => router.push("/dashboard")}><ArrowLeft className="mr-1 h-4 w-4" /> {t("dashboard.nav.dashboard")}</Button>
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold"><FlaskConical className="h-6 w-6 text-emerald-600" /> {t("dashboard.playground.title")}</h1>
          <p className="text-sm text-muted-foreground">{t("dashboard.playground.subtitle")}</p>
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        {/* Request panel */}
        <Card>
          <CardHeader>
            <CardTitle>{t("dashboard.playground.request")}</CardTitle>
            <CardDescription>{t("dashboard.playground.requestDescription")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="ep-select">{t("dashboard.playground.endpoint")}</Label>
              <Select value={endpointId} onValueChange={(v) => selectEndpoint(v as EndpointId)}>
                <SelectTrigger id="ep-select" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {ENDPOINTS.map((e) => <SelectItem key={e.id} value={e.id}>{e.label}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="api-key">{t("dashboard.playground.apiKey")}</Label>
              <Input id="api-key" type="password" placeholder="mg_live_xxxxxxxxxxxxxxxxxxxxxxxx" value={apiKey} onChange={(e) => setApiKey(e.target.value)} autoComplete="off" />
              <p className="text-xs text-muted-foreground">{t("dashboard.playground.apiKeyHelp").split("API Keys")[0]}<button className="underline hover:text-foreground" onClick={() => router.push("/dashboard/api-keys")}>{t("dashboard.apiKeys.title")}</button>{t("dashboard.playground.apiKeyHelp").split("API Keys")[1]}</p>
            </div>
            {endpoint.requiresIdempotencyKey && (
              <div className="space-y-1.5">
                <Label htmlFor="idem-key">{t("dashboard.playground.idempotencyKey")}</Label>
                <Input
                  id="idem-key"
                  readOnly
                  dir="ltr"
                  value={idempotencyKey || t("dashboard.playground.idempotencyKeyPending")}
                  className="font-mono text-xs"
                />
                <p className="text-xs text-muted-foreground">{t("dashboard.playground.idempotencyKeyHelp")}</p>
              </div>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="body">{t("dashboard.playground.bodyLabel")}</Label>
              <Textarea id="body" rows={10} value={body} onChange={(e) => setBody(e.target.value)} dir="ltr" className="font-mono text-xs" spellCheck={false} />
            </div>
            <Button onClick={sendRequest} disabled={sending} className="w-full">
              {sending ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> {t("dashboard.playground.sending")}</> : <><Send className="mr-2 h-4 w-4" /> {t("dashboard.playground.send")}</>}
            </Button>
          </CardContent>
        </Card>

        {/* Response panel */}
        <Card>
          <CardHeader>
            <CardTitle>{t("dashboard.playground.response")}</CardTitle>
            <CardDescription>{t("dashboard.playground.responseDescription")}</CardDescription>
          </CardHeader>
          <CardContent>
            {!response ? (
              <div className="rounded border border-dashed p-8 text-center text-sm text-muted-foreground">
                {t("dashboard.playground.sendRequestToSeeResponse")}
              </div>
            ) : (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center gap-3">
                  {response.status === null ? (
                    <Badge variant="destructive">{t("dashboard.playground.networkError")}</Badge>
                  ) : (
                    <Badge className={badgeClass(response.status)}>{response.status} {response.statusText}</Badge>
                  )}
                  {response.durationMs != null && (
                    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                      <Clock className="h-3 w-3" /> {response.durationMs}ms
                    </span>
                  )}
                </div>
                {response.error && <p className="text-sm text-rose-600">{response.error}</p>}
                <div>
                  <Label className="text-xs uppercase tracking-wide text-muted-foreground">{t("dashboard.playground.headers")}</Label>
                  <div className="mt-1 max-h-32 overflow-auto rounded border bg-muted/30 p-2">
                    <table className="w-full text-xs">
                      <tbody>
                        {Object.entries(response.headers).filter(([k]) => k.toLowerCase().startsWith("x-") || k.toLowerCase() === "content-type").map(([k, v]) => (
                          <tr key={k}><td dir="ltr" className="py-0.5 pr-3 font-mono text-muted-foreground">{k}</td><td dir="ltr" className="py-0.5 font-mono break-all">{v}</td></tr>
                        ))}
                        {Object.keys(response.headers).length === 0 && <tr><td className="text-muted-foreground">{t("dashboard.playground.noHeaders")}</td></tr>}
                      </tbody>
                    </table>
                  </div>
                </div>
                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <Label className="text-xs uppercase tracking-wide text-muted-foreground">{t("dashboard.playground.body")}</Label>
                    <Button size="sm" variant="ghost" className="h-6" onClick={() => copy(response.body, t("dashboard.playground.bodyCopied"))}><Copy className="h-3 w-3" /></Button>
                  </div>
                  <pre dir="ltr" className="max-h-80 overflow-auto rounded border bg-muted/30 p-2 text-xs">{response.body || "<empty>"}</pre>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Generated code */}
      <Card className="mt-6">
        <CardHeader>
          <CardTitle>{t("dashboard.playground.generatedCode")}</CardTitle>
          <CardDescription>{t("dashboard.playground.generatedCodeDescription")}</CardDescription>
        </CardHeader>
        <CardContent>
          <Tabs value={lang} onValueChange={(v) => setLang(v as Language)}>
            <TabsList className="mb-3">
              {LANGS.map((l) => <TabsTrigger key={l.id} value={l.id}>{l.label}</TabsTrigger>)}
            </TabsList>
            {LANGS.map((l) => (
              <TabsContent key={l.id} value={l.id}>
                <div className="relative">
                  <Button size="sm" variant="outline" className="absolute end-2 top-2 h-7" onClick={() => copySnippet()}>
                    <Copy className="mr-1 h-3 w-3" /> {t("dashboard.playground.copy")}
                  </Button>
                  <pre dir="ltr" className="max-h-80 overflow-auto rounded border bg-muted/30 p-3 pr-24 text-xs">{snippet}</pre>
                </div>
              </TabsContent>
            ))}
          </Tabs>
        </CardContent>
      </Card>

      {/* Coverage — explicit, no silent omissions */}
      <Card className="mt-6">
        <CardHeader>
          <CardTitle>{t("dashboard.playground.coverageTitle")}</CardTitle>
          <CardDescription>{t("dashboard.playground.coverageDescription")}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/5 p-4">
            <p className="mb-2 text-sm font-medium">{t("dashboard.playground.coverageSupported")}</p>
            <ul className="list-inside list-disc space-y-1 text-xs text-muted-foreground">
              <li dir="ltr">{t("dashboard.playground.coverageOtpSend")}</li>
              <li dir="ltr">{t("dashboard.playground.coverageOtpVerify")}</li>
              <li dir="ltr">{t("dashboard.playground.coverageOtpResend")}</li>
              <li dir="ltr">{t("dashboard.playground.coverageMessagesSend")}</li>
            </ul>
          </div>
          <div className="rounded-lg border border-border/60 bg-muted/30 p-4">
            <p className="mb-2 text-sm font-medium">{t("dashboard.playground.coverageNotSupported")}</p>
            <ul className="list-inside list-disc space-y-1 text-xs text-muted-foreground">
              <li>{t("dashboard.playground.coverageNoBroadcasts")}</li>
              <li>{t("dashboard.playground.coverageNoImports")}</li>
              <li>{t("dashboard.playground.coverageNoDestructive")}</li>
            </ul>
            <p className="mt-2 text-xs text-muted-foreground">{t("dashboard.playground.coverageUseDocsHint")}</p>
          </div>
        </CardContent>
      </Card>

      {/* History */}
      <Card className="mt-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><History className="h-5 w-5" /> {t("dashboard.playground.requestHistory")}</CardTitle>
          <CardDescription>{t("dashboard.playground.requestHistoryDescription")}</CardDescription>
        </CardHeader>
        <CardContent>
          {history.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("dashboard.playground.noRequestsYet")}</p>
          ) : (
            <div className="max-h-72 overflow-auto rounded border">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-muted/50 backdrop-blur">
                  <tr className="border-b text-left">
                    <th className="px-3 py-2 font-medium">{t("dashboard.playground.columnTime")}</th>
                    <th className="px-3 py-2 font-medium">{t("dashboard.playground.columnEndpoint")}</th>
                    <th className="px-3 py-2 font-medium">{t("dashboard.playground.columnStatus")}</th>
                    <th className="px-3 py-2 font-medium text-end">{t("dashboard.playground.columnDuration")}</th>
                    <th className="px-3 py-2 font-medium"></th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((h) => (
                    <tr key={h.id} className="cursor-pointer border-b last:border-0 hover:bg-muted/30" onClick={() => reRun(h)}>
                      <td className="px-3 py-2 text-xs text-muted-foreground">{new Date(h.ts).toLocaleTimeString()}</td>
                      <td dir="ltr" className="px-3 py-2 font-mono text-xs">{h.method} {h.path}</td>
                      <td className="px-3 py-2">
                        {h.status != null ? <Badge className={badgeClass(h.status)}>{h.status}</Badge> : <Badge variant="destructive">{t("dashboard.playground.err")}</Badge>}
                      </td>
                      <td dir="ltr" className="px-3 py-2 text-end font-mono text-xs">{h.durationMs}ms</td>
                      <td className="px-3 py-2 text-end">
                        <Button size="sm" variant="ghost" className="h-7"><History className="h-3.5 w-3.5" /></Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function badgeClass(status: number): string {
  if (status >= 200 && status < 300) return "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300";
  if (status >= 400 && status < 500) return "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300";
  if (status >= 500) return "bg-rose-100 text-rose-700 dark:bg-rose-950 dark:text-rose-300";
  return "bg-muted text-muted-foreground";
}
