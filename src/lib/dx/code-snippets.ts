/**
 * Code snippet generator — produces copy-ready examples for every endpoint in
 * 8 languages. Used by the API Playground + docs.
 *
 * STRICT-RECHECK ITEM 15 — the generated snippets must be EXECUTABLE as-is:
 *   - the request method is respected in every language (previously every
 *     snippet hardcoded POST even for GET endpoints);
 *   - escaping is correct per language: quotes, backticks, apostrophes,
 *     backslashes, and newlines never produce a broken literal
 *     (curl single-quote shell rules, Go string literals, Java/C# escapes,
 *     C# verbatim strings, Python triple-quoted JSON, PHP single quotes);
 *   - the Idempotency-Key header is included when the caller provides one
 *     (required by POST /api/v1/messages/send).
 */

export type Language =
  | "javascript"
  | "typescript"
  | "python"
  | "php"
  | "go"
  | "java"
  | "csharp"
  | "curl";

export interface SnippetParams {
  method: string;
  path: string;
  baseUrl?: string;
  apiKey?: string;
  body?: Record<string, unknown> | null;
  language: Language;
  /**
   * When set, the snippet also sends the Idempotency-Key header (required by
   * POST /api/v1/messages/send — see the messaging idempotency contract).
   */
  idempotencyKey?: string;
  /**
   * deep-audit M-DUI-8 — when true AND an apiKey is provided, the snippet
   * text uses the MASKED_API_KEY_PLACEHOLDER instead of the real key. The
   * API playground displays the MASKED snippet (the real key must never be
   * rendered in the UI) and substitutes the real key only into the
   * clipboard text when the user copies.
   */
  maskKey?: boolean;
}

// The canonical production origin is resolved at runtime via getSiteOrigin()
// so code examples never reference a fabricated or stale domain.
import { getSiteOrigin } from "@/lib/site/site-url";

const DEFAULT_BASE = getSiteOrigin();
const DEFAULT_KEY = "mg_live_xxxxxxxxxxxxxxxxxxxxxxxx";

/**
 * deep-audit M-DUI-8 — the placeholder substituted into DISPLAYED snippets
 * when a real API key is provided (maskKey: true). The playground's copy
 * handler replaces this placeholder with the real key in the CLIPBOARD text
 * only — the real key is never rendered on screen.
 */
export const MASKED_API_KEY_PLACEHOLDER = "mg_live_YOUR_API_KEY";

export function generateSnippet(params: SnippetParams): string {
  const base = params.baseUrl || DEFAULT_BASE;
  const key =
    params.maskKey && params.apiKey
      ? MASKED_API_KEY_PLACEHOLDER
      : params.apiKey || DEFAULT_KEY;
  const url = base + params.path;
  const method = (params.method || "POST").toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD" && params.body != null;
  const bodyJson = hasBody ? JSON.stringify(params.body, null, 2) : null;

  const idem = params.idempotencyKey;
  switch (params.language) {
    case "curl": return curlSnippet(url, method, key, bodyJson, idem);
    case "javascript": return jsSnippet(url, method, key, bodyJson, idem);
    case "typescript": return tsSnippet(url, method, key, bodyJson, idem);
    case "python": return pythonSnippet(url, method, key, bodyJson, idem);
    case "php": return phpSnippet(url, method, key, bodyJson, idem);
    case "go": return goSnippet(url, method, key, bodyJson, idem);
    case "java": return javaSnippet(url, method, key, bodyJson, idem);
    case "csharp": return csharpSnippet(url, method, key, bodyJson, idem);
    default: return "";
  }
}

/* ─── Escaping helpers (per-language, exact) ─────────────────────────────── */

/** Shell-single-quote safe: wrap in '...' with every embedded ' as '\''. */
function shellSingleQuoted(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Escape a JSON string for a Go INTERPRETED string literal ("..."). */
function goQuoted(json: string): string {
  // " → \" and \ → \\ first; control chars → escapes. JSON never contains
  // raw control characters (JSON.stringify escapes them), so quotes and
  // backslashes are the only characters that need doubling.
  return `"${json.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}

/** Escape for a Java string literal. */
function javaQuoted(json: string): string {
  return json
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

/** Escape for a C# VERBATIM string literal (@"..."): every " doubles. */
function csharpVerbatim(json: string): string {
  return json.replace(/"/g, '""');
}

/** Escape for a PHP single-quoted string: ' → \', \ → \\. */
function phpSingleQuoted(json: string): string {
  return json.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

/* ─── Per-language generators ─────────────────────────────────────────────── */

function curlSnippet(url: string, method: string, key: string, body: string | null, idem?: string): string {
  const lines = [`curl -X ${method} ${shellSingleQuoted(url)} \\`];
  lines.push(`  -H ${shellSingleQuoted(`Authorization: Bearer ${key}`)} \\`);
  if (idem) lines.push(`  -H ${shellSingleQuoted(`Idempotency-Key: ${idem}`)} \\`);
  lines.push(`  -H ${shellSingleQuoted("Content-Type: application/json")}`);
  if (body) {
    lines[lines.length - 1] += " \\";
    lines.push(`  -d ${shellSingleQuoted(body.replace(/\n/g, ""))}`);
  }
  return lines.join("\n");
}

function jsSnippet(url: string, method: string, key: string, body: string | null, idem?: string): string {
  return `const res = await fetch('${url}', {
  method: '${method}',
  headers: {
    'Authorization': 'Bearer ${key}',
    'Content-Type': 'application/json',${idem ? `\n    'Idempotency-Key': '${idem}',` : ""}
  },${body ? `\n  body: JSON.stringify(${body}),` : ""}
});
const data = await res.json();
console.log(data);`;
}

function tsSnippet(url: string, method: string, key: string, body: string | null, idem?: string): string {
  return jsSnippet(url, method, key, body, idem);
}

function pythonSnippet(url: string, method: string, key: string, body: string | null, idem?: string): string {
  const headerLines = [
    `        'Authorization': 'Bearer ${key}',`,
    "        'Content-Type': 'application/json',",
  ];
  if (idem) headerLines.splice(1, 0, `        'Idempotency-Key': '${idem}',`);
  // The payload is embedded as a TRIPLE-QUOTED JSON string and parsed with
  // json.loads — the previous approach (rewriting " to ') produced invalid
  // Python dict literals for ordinary JSON.
  const payloadPart = body
    ? `

payload = json.loads("""${body.replace(/\\/g, "\\\\").replace(/"""/g, '\\"\\"\\"')}""")`
    : "";
  return `import json
import requests${payloadPart}

res = requests.${method.toLowerCase()}(
    '${url}',
    headers={
${headerLines.join("\n")}
    },${body ? `\n    json=payload,` : ""}
)
print(res.json())`;
}

function phpSnippet(url: string, method: string, key: string, body: string | null, idem?: string): string {
  const headerLines = [
    `    'Authorization: Bearer ${key}',`,
    "    'Content-Type: application/json',",
  ];
  if (idem) headerLines.splice(1, 0, `    'Idempotency-Key: ${idem}',`);
  const isPost = method === "POST";
  return `<?php
$ch = curl_init('${url}');
${isPost
? `curl_setopt($ch, CURLOPT_POST, true);`
: `curl_setopt($ch, CURLOPT_CUSTOMREQUEST, '${method}');`}
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
curl_setopt($ch, CURLOPT_HTTPHEADER, [
${headerLines.join("\n")}
]);${body ? `\ncurl_setopt($ch, CURLOPT_POSTFIELDS, '${phpSingleQuoted(body.replace(/\n/g, ""))}');` : ""}
$res = curl_exec($ch);
echo $res;`;
}

function goSnippet(url: string, method: string, key: string, body: string | null, idem?: string): string {
  return `package main

import (
        "bytes"
        "fmt"
        "io"
        "net/http"
)

func main() {${body ? `
        body := []byte(${goQuoted(body)})\n` : ""}
        req, _ := http.NewRequest("${method}", "${url}", ${body ? "bytes.NewBuffer(body)" : "nil"})
        req.Header.Set("Authorization", "Bearer ${key}")
        req.Header.Set("Content-Type", "application/json")${idem ? `
        req.Header.Set("Idempotency-Key", "${idem}")` : ""}
        res, _ := http.DefaultClient.Do(req)
        defer res.Body.Close()
        out, _ := io.ReadAll(res.Body)
        fmt.Println(string(out))
}`;
}

function javaSnippet(url: string, method: string, key: string, body: string | null, idem?: string): string {
  return `import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;

var client = HttpClient.newHttpClient();
var request = HttpRequest.newBuilder()
    .uri(URI.create("${url}"))
    .header("Authorization", "Bearer ${key}")
    .header("Content-Type", "application/json")${idem ? `
    .header("Idempotency-Key", "${idem}")` : ""}${body ? `\n    .method("${method}", HttpRequest.BodyPublishers.ofString("${javaQuoted(body.replace(/\n/g, ""))}"))` : `\n    .method("${method}", HttpRequest.BodyPublishers.noBody())`}
    .build();
var response = client.send(request, HttpResponse.BodyHandlers.ofString());
System.out.println(response.body());`;
}

function csharpSnippet(url: string, method: string, key: string, body: string | null, idem?: string): string {
  return `using var client = new HttpClient();
using var request = new HttpRequestMessage(HttpMethod.${method === "GET" ? "Get" : method === "POST" ? "Post" : method === "PUT" ? "Put" : method === "DELETE" ? "Delete" : method === "PATCH" ? "Patch" : "Post"}, "${url}");
request.Headers.Add("Authorization", "Bearer ${key}");${idem ? `\nrequest.Headers.Add("Idempotency-Key", "${idem}");` : ""}
${body ? `request.Content = new StringContent(
    @"${csharpVerbatim(body)}",
    System.Text.Encoding.UTF8,
    "application/json");` : "// no request body"}
var res = await client.SendAsync(request);
var body = await res.Content.ReadAsStringAsync();
Console.WriteLine(body);`;
}
