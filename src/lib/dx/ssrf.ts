/**
 * SSRF protection for webhook destinations (Phase 7, section 18).
 *
 * Webhook URLs are server-side outbound HTTP destinations. This module
 * validates that a URL is safe to fetch BEFORE any network call is made.
 *
 * Checks:
 *   - parse with URL
 *   - require HTTPS in production (HTTP allowed in dev for testing)
 *   - reject username/password credentials in URL
 *   - reject localhost, loopback, private, link-local, multicast, reserved
 *   - reject cloud metadata destinations (169.254.169.254, fd00:ec2::254)
 *   - reject IPv4-in-IPv6 tunneling forms (mapped / NAT64 / IPv4-compatible)
 *   - DNS-resolve hostnames and validate ALL returned A/AAAA addresses
 *   - disable redirect following (redirect: "error")
 *
 * This is a security boundary — never bypass it.
 */
import { lookup } from "dns/promises";
import { isIP } from "net";

export type SsrfCheckResult =
  | { ok: true }
  | { ok: false; code: string; message: string };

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
  if (parsed.protocol !== "https:") {
    if (process.env.NODE_ENV === "production") {
      return { ok: false, code: "http_not_allowed", message: "HTTPS is required in production." };
    }
    // Dev only: allow HTTP for local testing
    if (parsed.protocol !== "http:") {
      return { ok: false, code: "invalid_protocol", message: "Only HTTP/HTTPS protocols are allowed." };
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
      const addresses = await lookup(hostname, { all: true });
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
 * Rejects: loopback, private, link-local, multicast, reserved, cloud metadata,
 * and IPv4-in-IPv6 tunneling forms (mapped / NAT64 / IPv4-compatible).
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
    const lower = ip.toLowerCase();
    // ::1 — loopback
    if (lower === "::1" || lower === "0:0:0:0:0:0:0:1") return ssrfBlocked();
    // fe80::/10 — link-local
    if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) return ssrfBlocked();
    // fc00::/7 — unique local (private)
    if (lower.startsWith("fc") || lower.startsWith("fd")) return ssrfBlocked();
    // ff00::/8 — multicast
    if (lower.startsWith("ff")) return ssrfBlocked();
    // :: — unspecified
    if (lower === "::") return ssrfBlocked();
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
  const [_, a, b] = v4.map(Number) as number[];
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
  // 240.0.0.0/4 — reserved
  if (a >= 240) return ssrfBlocked();
  // 100.64.0.0/10 — CGNAT
  if (a === 100 && b >= 64 && b <= 127) return ssrfBlocked();
  // 198.18.0.0/15 — benchmarking (RFC 2544) — not globally routed
  if (a === 198 && (b === 18 || b === 19)) return ssrfBlocked();
  return { ok: true };
}

/**
 * If an IPv6 address embeds an IPv4 address, return that IPv4 in dotted form.
 * Covers (after normalization to eight 16-bit groups):
 *   - ::ffff:0:0/96  — IPv4-mapped (both dotted `::ffff:127.0.0.1` and hex
 *                      spellings `::ffff:a9fe:a9fe`)
 *   - 64:ff9b::/96   — NAT64 (well-known prefix)
 *   - ::/96          — deprecated IPv4-compatible form (`::127.0.0.1`)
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
 */
export function safeFetchOptions(): { redirect: "error"; signal: AbortSignal } {
  return {
    redirect: "error" as const,
    signal: AbortSignal.timeout(10_000), // 10s max, fresh per call
  };
}

function ssrfBlocked(): SsrfCheckResult {
  return { ok: false, code: "ssrf_blocked", message: "Private/internal destinations are not allowed." };
}
