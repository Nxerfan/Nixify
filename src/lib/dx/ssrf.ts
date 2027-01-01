/**
 * SSRF protection for webhook destinations (Phase 7, section 18;
 * strict-recheck item 4 hardening).
 *
 * Webhook URLs are server-side outbound HTTP destinations. This module
 * validates that a URL is safe to fetch BEFORE any network call is made.
 *
 * Checks:
 *   - parse with URL
 *   - require HTTPS in production (HTTP allowed in dev for testing)
 *   - restricted PORT allowlist (443/8443 for HTTPS; dev HTTP adds local ports)
 *   - reject username/password credentials in URL
 *   - reject localhost, loopback, private, link-local, multicast, reserved,
 *     documentation, benchmarking, CGNAT, 6to4-relay, and cloud metadata ranges
 *   - reject IPv4-in-IPv6 tunneling forms (mapped / NAT64 / NAT64-local /
 *     IPv4-compatible / Teredo / 6to4)
 *   - DNS-resolve hostnames and validate ALL returned A/AAAA addresses
 *   - never follow redirects (a 3xx is a failed attempt)
 *
 * ─── PINNED-IP DELIVERY (strict recheck item 4) ────────────────────────────
 *
 * Validation-then-fetch is a TOCTOU hole: DNS rebinding swaps the record
 * between the validation lookup and the fetch. `pinnedWebhookFetch()` closes
 * it: the hostname is resolved and validated ONCE per attempt, and the actual
 * HTTP(S) connection is made with a custom `lookup` that returns EXACTLY the
 * validated address — the OS resolver is never consulted for the connection.
 * TLS SNI and certificate hostname verification still use the original
 * hostname (servername + Host header are untouched), so a pinned connection
 * is indistinguishable from a normal one for the remote server.
 *
 * Every attempt (including retries) re-validates from scratch — a rebound
 * DNS record on a later attempt is rejected before any socket is opened.
 *
 * This is a security boundary — never bypass it.
 */
import { isProductionLikeRuntime } from "@/lib/dx/runtime";
import { lookup as dnsLookup } from "dns/promises";
import { isIP } from "net";
import * as https from "https";
import * as http from "http";

export type SsrfCheckResult =
  | { ok: true }
  | { ok: false; code: string; message: string };

/** Ports permitted for HTTPS webhook destinations. */
export const HTTPS_ALLOWED_PORTS: ReadonlySet<number> = new Set([443, 8443]);
/** Extra ports permitted for plain-HTTP destinations in development. */
export const DEV_HTTP_ALLOWED_PORTS: ReadonlySet<number> = new Set([
  80, 443, 3000, 5000, 8080, 8443,
]);

/**
 * Validate a webhook destination URL. Returns {ok: true} if safe, or
 * {ok: false, code, message} if the URL must be rejected.
 *
 * In production: requires HTTPS, rejects HTTP.
 * In development: allows HTTP for local testing (but still rejects private IPs).
 */
export async function validateWebhookDestination(
  urlString: string,
): Promise<SsrfCheckResult> {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    return { ok: false, code: "invalid_url", message: "Invalid URL format." };
  }

  // Protocol check
  const isHttps = parsed.protocol === "https:";
  if (!isHttps) {
    // FAIL-CLOSED (deep-audit M-Auth-2): non-HTTPS webhook destinations are
    // allowed ONLY in an explicit development/test runtime. A self-hosted
    // production server with NODE_ENV unset is production — HTTP is denied.
    if (isProductionLikeRuntime()) {
      return { ok: false, code: "http_not_allowed", message: "HTTPS is required in production." };
    }
    // Dev only: allow HTTP for local testing
    if (parsed.protocol !== "http:") {
      return { ok: false, code: "invalid_protocol", message: "Only HTTP/HTTPS protocols are allowed." };
    }
  }

  // Port allowlist — webhooks must not be deliverable to arbitrary ports.
  const port = parsed.port === "" ? (isHttps ? 443 : 80) : Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, code: "invalid_port", message: "Invalid destination port." };
  }
  if (isHttps) {
    if (!HTTPS_ALLOWED_PORTS.has(port)) {
      return {
        ok: false,
        code: "port_not_allowed",
        message: "HTTPS webhook destinations may only use port 443 or 8443.",
      };
    }
  } else {
    if (!DEV_HTTP_ALLOWED_PORTS.has(port)) {
      return {
        ok: false,
        code: "port_not_allowed",
        message: "HTTP webhook destinations may only use the standard ports (80, 443, 3000, 5000, 8080, 8443).",
      };
    }
  }

  // Reject credentials in URL
  if (parsed.username || parsed.password) {
    return { ok: false, code: "credentials_in_url", message: "URL must not contain credentials." };
  }

  const rawHostname = parsed.hostname;

  // Reject localhost / bare hostnames that resolve to loopback
  if (rawHostname === "localhost" || rawHostname.endsWith(".localhost")) {
    return { ok: false, code: "ssrf_blocked", message: "Localhost destinations are not allowed." };
  }

  // Strip IPv6 brackets — new URL("[::1]") returns hostname="[::1]", but
  // net.isIP needs the bare form "::1" to recognize it as IPv6.
  const hostname = rawHostname.startsWith("[") && rawHostname.endsWith("]")
    ? rawHostname.slice(1, -1)
    : rawHostname;

  // Check if the hostname is an IP literal
  const ipVersion = isIP(hostname);
  if (ipVersion > 0) {
    // It's an IP — validate it directly (isPublicIp covers IPv4, IPv6, and
    // IPv4-in-IPv6 tunneling spellings).
    const ipResult = isPublicIp(hostname);
    if (!ipResult.ok) return ipResult;
  } else {
    // It's a hostname — DNS-resolve and validate ALL returned addresses
    try {
      const addresses = await dnsLookup(hostname, { all: true });
      if (addresses.length === 0) {
        return { ok: false, code: "dns_unresolved", message: "Hostname did not resolve to any address." };
      }
      for (const addr of addresses) {
        const ipResult = isPublicIp(addr.address);
        if (!ipResult.ok) return ipResult;
      }
    } catch {
      return { ok: false, code: "dns_error", message: "DNS resolution failed." };
    }
  }

  return { ok: true };
}

/**
 * Check if an IP address is a public, non-internal address.
 * Rejects: loopback, private, link-local, multicast, reserved, documentation,
 * benchmarking, CGNAT, cloud metadata, and IPv4-in-IPv6 tunneling forms
 * (mapped / NAT64 / NAT64-local-use / IPv4-compatible / Teredo / 6to4).
 */
function isPublicIp(ip: string): SsrfCheckResult {
  // Cloud metadata endpoints
  if (ip === "169.254.169.254" || ip === "fd00:ec2::254") {
    return { ok: false, code: "ssrf_blocked", message: "Cloud metadata destinations are not allowed." };
  }

  // IPv4 literal
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) {
    return isPublicIpv4(ip);
  }

  // IPv6
  if (ip.includes(":")) {
    // IPv4-in-IPv6 tunneling: a dual-stack host connects to the EMBEDDED IPv4,
    // so the embedded address must pass the full IPv4 checks. This closes the
    // mapped (`::ffff:169.254.169.254`), hex-compressed (`::ffff:a9fe:a9fe`),
    // NAT64 (`64:ff9b::7f00:1`), and IPv4-compatible (`::127.0.0.1`) bypasses.
    const embedded = extractEmbeddedIpv4(ip);
    if (embedded) {
      return isPublicIpv4(embedded);
    }

    const groups = expandIpv6Groups(ip.toLowerCase().split("%")[0]);
    if (!groups) return ssrfBlocked();
    const [g0, g1, g2] = groups;

    // ::1 — loopback (any spelling: "::1", "0:0:0:0:0:0:0:1", "::0.0.0.1")
    if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return ssrfBlocked();
    // fe80::/10 — link-local
    if ((g0 & 0xffc0) === 0xfe80) return ssrfBlocked();
    // fc00::/7 — unique local (private)
    if ((g0 & 0xfe00) === 0xfc00) return ssrfBlocked();
    // ff00::/8 — multicast
    if ((g0 & 0xff00) === 0xff00) return ssrfBlocked();
    // :: — unspecified
    if (groups.every((g) => g === 0)) return ssrfBlocked();
    // 2001:0000::/32 — Teredo (transition tunneling; embedded v4 at the tail)
    if (g0 === 0x2001 && g1 === 0x0000) return ssrfBlocked();
    // 2002::/16 — 6to4 (embedded v4 in groups 2-3)
    if (g0 === 0x2002) return ssrfBlocked();
    // 2001:db8::/32 — documentation
    if (g0 === 0x2001 && g1 === 0x0db8) return ssrfBlocked();
    // 2001:10::/28 + 2001:20::/28 — ORCHID / ORCHIDv2
    if (g0 === 0x2001 && (g1 >= 0x0010 && g1 <= 0x001f)) return ssrfBlocked();
    if (g0 === 0x2001 && (g1 >= 0x0020 && g1 <= 0x002f)) return ssrfBlocked();
    // 64:ff9b:1::/48 — NAT64 local-use (NOT globally routed; distinct from the
    // well-known 64:ff9b::/96 prefix, which is handled by the embedded-v4 path)
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return ssrfBlocked();
    // 5f00::/16 — SRv6 legacy segment routing space
    if (g0 === 0x5f00) return ssrfBlocked();

    return { ok: true };
  }

  return { ok: false, code: "ssrf_blocked", message: "Unrecognized address format." };
}

/**
 * IPv4 public-address checks. Shared by plain IPv4 literals AND IPv4 addresses
 * tunneled inside IPv6 (see extractEmbeddedIpv4).
 */
function isPublicIpv4(ip: string): SsrfCheckResult {
  const v4 = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!v4) return ssrfBlocked();
  const [_, a, b, c] = v4.map(Number) as number[];
  // 0.0.0.0/8 — "this network"
  if (a === 0) return ssrfBlocked();
  // 10.0.0.0/8 — private
  if (a === 10) return ssrfBlocked();
  // 127.0.0.0/8 — loopback
  if (a === 127) return ssrfBlocked();
  // 169.254.0.0/16 — link-local (includes 169.254.169.254 metadata)
  if (a === 169 && b === 254) return ssrfBlocked();
  // 172.16.0.0/12 — private
  if (a === 172 && b >= 16 && b <= 31) return ssrfBlocked();
  // 192.168.0.0/16 — private
  if (a === 192 && b === 168) return ssrfBlocked();
  // 224.0.0.0/4 — multicast
  if (a >= 224 && a <= 239) return ssrfBlocked();
  // 240.0.0.0/4 — reserved (includes 255.255.255.255 broadcast)
  if (a >= 240) return ssrfBlocked();
  // 100.64.0.0/10 — CGNAT
  if (a === 100 && b >= 64 && b <= 127) return ssrfBlocked();
  // 198.18.0.0/15 — benchmarking (RFC 2544) — not globally routed
  if (a === 198 && (b === 18 || b === 19)) return ssrfBlocked();
  // 192.0.0.0/24 — IETF special purpose
  if (a === 192 && b === 0 && c === 0) return ssrfBlocked();
  // 192.0.2.0/24 — TEST-NET-1 (documentation)
  if (a === 192 && b === 0 && c === 2) return ssrfBlocked();
  // 198.51.100.0/24 — TEST-NET-2 (documentation)
  if (a === 198 && b === 51 && c === 100) return ssrfBlocked();
  // 203.0.113.0/24 — TEST-NET-3 (documentation)
  if (a === 203 && b === 0 && c === 113) return ssrfBlocked();
  // 192.88.99.0/24 — 6to4 relay anycast (deprecated)
  if (a === 192 && b === 88 && c === 99) return ssrfBlocked();
  return { ok: true };
}

/**
 * If an IPv6 address embeds an IPv4 address, return that IPv4 in dotted form.
 * Covers (after normalization to eight 16-bit groups):
 *   - ::ffff:0:0/96  — IPv4-mapped (both dotted `::ffff:127.0.0.1` and hex
 *                      spellings `::ffff:a9fe:a9fe`)
 *   - 64:ff9b::/96   — NAT64 (well-known prefix)
 *   - ::/96          — deprecated IPv4-compatible form (`::127.0.0.1`)
 * (Teredo 2001:0000::/32 and 6to4 2002::/16 embed an IPv4 too — they are
 * blocked whole-prefix above instead of extracting.)
 * Returns null for non-embedding IPv6 addresses (and anything unparseable).
 */
function extractEmbeddedIpv4(ip: string): string | null {
  let lower = ip.toLowerCase();
  if (!lower.includes(":")) return null;
  // Drop a zone index (e.g. fe80::1%eth0).
  const zoneIdx = lower.indexOf("%");
  if (zoneIdx >= 0) lower = lower.slice(0, zoneIdx);

  const groups = expandIpv6Groups(lower);
  if (!groups) return null;

  const isMapped =
    groups[0] === 0 && groups[1] === 0 && groups[2] === 0 &&
    groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff;
  const isNat64 =
    groups[0] === 0x64 && groups[1] === 0xff9b &&
    groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0;
  const isIpv4Compatible =
    groups[0] === 0 && groups[1] === 0 && groups[2] === 0 &&
    groups[3] === 0 && groups[4] === 0 && groups[5] === 0 &&
    (groups[6] !== 0 || groups[7] !== 0); // "::" itself is blocked elsewhere

  if (!isMapped && !isNat64 && !isIpv4Compatible) return null;

  const a = (groups[6] >> 8) & 0xff;
  const b = groups[6] & 0xff;
  const c = (groups[7] >> 8) & 0xff;
  const d = groups[7] & 0xff;
  return `${a}.${b}.${c}.${d}`;
}

/** Expand an IPv6 string (dotted-quad tail allowed) to eight 16-bit groups. */
function expandIpv6Groups(ip: string): number[] | null {
  if (!ip.includes(":")) return null;
  const halves = ip.split("::");
  if (halves.length > 2) return null; // more than one "::" — invalid

  const parseGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const pieces = part.split(":");
    const out: number[] = [];
    for (const piece of pieces) {
      // Embedded dotted quad (e.g. ::ffff:127.0.0.1) — only valid as the last piece.
      if (piece.includes(".")) {
        const m = piece.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
        if (!m) return null;
        const octets = piece.split(".").map((n) => Number(n));
        if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        out.push((octets[0] << 8) | octets[1]);
        out.push((octets[2] << 8) | octets[3]);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
      out.push(parseInt(piece, 16));
    }
    return out;
  };

  const head = parseGroups(halves[0]);
  if (head === null) return null;
  const tail = halves.length === 2 ? parseGroups(halves[1]) : [];
  if (tail === null) return null;

  if (halves.length === 1) {
    return head.length === 8 ? head : null; // full (unabbreviated) form
  }
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return null; // too many groups
  return [...head, ...new Array(missing).fill(0), ...tail];
}

// ─── PINNED-IP WEBHOOK DELIVERY (strict recheck item 4) ─────────────────────

/**
 * Fetch options for safe webhook delivery — PER-CALL factory.
 * Disables redirect following — a 3xx response must NOT allow the server
 * to be redirected into a private network.
 *
 * The timeout signal is created FRESH on every call (10s max, section 19):
 * `AbortSignal.timeout()` starts its countdown at CREATION, so a
 * module-level shared const would already be ABORTED on any warm serverless
 * instance older than 10 seconds — every webhook delivery from a warm
 * function would fail instantly as a spurious timeout, exhaust its
 * retries, and be permanently marked failed despite a healthy endpoint.
 *
 * (Kept for compatibility; pinnedWebhookFetch is the canonical delivery path
 * and applies the same 10s bound internally.)
 */
export function safeFetchOptions(): { redirect: "error"; signal: AbortSignal } {
  return {
    redirect: "error" as const,
    signal: AbortSignal.timeout(10_000), // 10s max, fresh per call
  };
}

/** Default DNS resolver: dns/promises lookup (all addresses). */
export type DnsResolver = (hostname: string) => Promise<string[]>;

async function defaultResolver(hostname: string): Promise<string[]> {
  const addresses = await dnsLookup(hostname, { all: true });
  return addresses.map((a) => a.address);
}

/** Transport executor seam (tests inject a spy; production uses node http/s). */
export type PinnedTransport = (
  options: PinnedRequestOptions,
) => Promise<{ status: number; body: string }>;

export interface PinnedRequestOptions {
  protocol: "https:" | "http:";
  hostname: string;
  port: number;
  path: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  /** Custom `lookup` that returns EXACTLY the validated IP (never re-resolves). */
  lookup: (
    hostname: string,
    options: unknown,
    callback: (err: Error | null, address: string, family: number) => void,
  ) => void;
  /** TLS SNI / certificate-hostname (the ORIGINAL hostname, never the IP). */
  servername: string | null;
  timeoutMs: number;
}

export interface PinnedFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  /** Test seam — custom DNS resolver. */
  resolver?: DnsResolver;
  /** Test seam — transport executor. */
  transport?: PinnedTransport;
}

export interface PinnedFetchResult {
  ok: boolean;
  status: number | null;
  error: unknown | null;
}

/** Maximum response body bytes read from a webhook endpoint (status only matters). */
const MAX_RESPONSE_BODY_BYTES = 16 * 1024;

/**
 * Build the custom `lookup` for a validated IP. The closure NEVER consults
 * DNS — it returns the validated address for every call, so a DNS record
 * change between validation and connection cannot redirect the request.
 */
export function buildPinnedLookup(
  validatedIp: string,
  family: number,
): PinnedRequestOptions["lookup"] {
  return (
    _hostname: string,
    _options: unknown,
    callback: (err: Error | null, address: string, family: number) => void,
  ) => {
    process.nextTick(() => callback(null, validatedIp, family));
  };
}

/**
 * SSRF-safe webhook delivery with PINNED validated IPs.
 *
 * 1. Validates the URL (structure, protocol, PORT ALLOWLIST, credentials).
 * 2. Resolves the hostname ONCE and validates EVERY returned address.
 * 3. Performs the request over node http/https with a custom `lookup` pinned
 *    to the validated address — the connection CANNOT be moved by a rebound
 *    DNS record, while `servername` + Host header keep TLS SNI and
 *    certificate hostname verification on the real hostname.
 * 4. Treats 3xx as failure (redirects are never followed).
 *
 * Call this for EVERY attempt (retries included) — each call re-validates.
 */
export async function pinnedWebhookFetch(
  urlString: string,
  init: PinnedFetchInit = {},
): Promise<PinnedFetchResult> {
  const resolver = init.resolver ?? defaultResolver;
  const transport = init.transport ?? nodeTransport;
  const timeoutMs = init.timeoutMs ?? 10_000;

  // 1. Structural validation (protocol + port + credentials + IP-literal form).
  const structural = await validateWebhookDestination(urlString);
  if (!structural.ok) return { ok: false, status: null, error: structural };

  const parsed = new URL(urlString);
  const isHttps = parsed.protocol === "https:";
  const port =
    parsed.port === "" ? (isHttps ? 443 : 80) : Number(parsed.port);
  const rawHostname = parsed.hostname;
  const hostname =
    rawHostname.startsWith("[") && rawHostname.endsWith("]")
      ? rawHostname.slice(1, -1)
      : rawHostname;

  // 2. Resolve + validate (fresh per attempt). For IP literals the address is
  //    already validated above; no resolution step exists to rebind.
  let pinnedIp = hostname;
  let family = isIP(hostname) || 4;
  const ipVersion = isIP(hostname);
  if (ipVersion === 0) {
    let addresses: string[];
    try {
      addresses = await resolver(hostname);
    } catch {
      return {
        ok: false,
        status: null,
        error: { ok: false, code: "dns_error", message: "DNS resolution failed." },
      };
    }
    if (addresses.length === 0) {
      return {
        ok: false,
        status: null,
        error: { ok: false, code: "dns_unresolved", message: "Hostname did not resolve to any address." },
      };
    }
    // Validate EVERY returned address; pin the first validated one.
    for (const addr of addresses) {
      const check = isPublicIp(addr);
      if (!check.ok) return { ok: false, status: null, error: check };
    }
    pinnedIp = addresses[0];
    family = pinnedIp.includes(":") ? 6 : 4;
  }

  // 3. Build the request with the pinned lookup. Host header + servername
  //    keep the ORIGINAL hostname (SNI + cert verification unaffected).
  const hostHeader =
    parsed.port === "" || (isHttps && port === 443) || (!isHttps && port === 80)
      ? rawHostname
      : `${rawHostname}:${parsed.port}`;
  const headers: Record<string, string> = {
    Host: hostHeader,
    ...(init.headers ?? {}),
  };

  const pathAndQuery =
    parsed.pathname + (parsed.search || "");

  const options: PinnedRequestOptions = {
    protocol: isHttps ? "https:" : "http:",
    hostname,
    port,
    path: pathAndQuery,
    method: init.method ?? "GET",
    headers,
    body: init.body ?? null,
    lookup: buildPinnedLookup(pinnedIp, family),
    // servername is only meaningful for TLS; for IP-literal HTTPS hosts Node
    // would refuse SNI anyway, so keep it null there.
    servername: ipVersion === 0 ? hostname : null,
    timeoutMs,
  };

  // 4. Execute.
  try {
    const res = await transport(options);
    if (res.status >= 300 && res.status < 400) {
      // Redirects are NEVER followed (equivalent of fetch redirect: "error").
      return {
        ok: false,
        status: res.status,
        error: { code: "redirect", message: "Redirect responses are not followed." },
      };
    }
    return { ok: res.status >= 200 && res.status < 300, status: res.status, error: null };
  } catch (err) {
    return { ok: false, status: null, error: err };
  }
}

/**
 * Default transport: node http/https request with the pinned lookup,
 * servername SNI, 10s timeout, and a bounded response-body read.
 */
const nodeTransport: PinnedTransport = (options) =>
  new Promise((resolve, reject) => {
    const lib = options.protocol === "https:" ? https : http;
    const reqOptions: https.RequestOptions = {
      hostname: options.hostname,
      port: options.port,
      path: options.path,
      method: options.method,
      headers: options.headers,
      // The pinned lookup — the connection target is EXACTLY the validated IP.
      lookup: options.lookup as never,
      timeout: options.timeoutMs,
    };
    if (options.protocol === "https:" && options.servername) {
      // TLS SNI + certificate hostname verification use the real hostname.
      reqOptions.servername = options.servername;
    }
    const req = lib.request(reqOptions, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= MAX_RESPONSE_BODY_BYTES) chunks.push(chunk);
      });
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
      );
      res.on("error", reject);
    });
    req.on("timeout", () => {
      req.destroy(new Error("webhook_request_timeout"));
    });
    req.on("error", reject);
    if (options.body !== null) req.write(options.body);
    req.end();
  });

function ssrfBlocked(): SsrfCheckResult {
  return { ok: false, code: "ssrf_blocked", message: "Private/internal destinations are not allowed." };
}
