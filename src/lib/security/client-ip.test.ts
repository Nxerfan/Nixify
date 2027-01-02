/**
 * TRUSTED-PROXY-AWARE client-IP extraction (deep-audit M-Auth-4; RE-AUDIT:
 * explicit TRUSTED_PROXY_DEPTH config) — pure unit tests.
 *
 * The OLD rule took the LEFT-most X-Forwarded-For entry, which a client can
 * freely forge. The M-Auth-4 fix took the right-most NON-PRIVATE hop plus an
 * UNCONDITIONALLY trusted x-real-ip — better, but with no way to DECLARE the
 * proxy topology: on a direct-exposure deployment the client itself sets
 * x-real-ip, and the private-hop skip let a spoofed PUBLIC prefix outrank
 * the real proxy-observed PRIVATE client address.
 *
 * The RE-AUDIT rule: TRUSTED_PROXY_DEPTH (default 1). D=0 trusts no header
 * (→ "unknown"). D>=1 trusts x-real-ip (adjacent proxy overwrites it) and
 * picks the D-th entry from the RIGHT of XFF as the client — everything
 * further left is the client-controlled prefix.
 */
import { describe, it, expect, afterEach } from "vitest";
import { getClientIp, getTrustedProxyDepth } from "./index";

function reqWith(headers: Record<string, string>): Request {
  return new Request("https://example.com/api", { headers });
}

const ENV = process.env.TRUSTED_PROXY_DEPTH;
afterEach(() => {
  if (ENV === undefined) delete process.env.TRUSTED_PROXY_DEPTH;
  else process.env.TRUSTED_PROXY_DEPTH = ENV;
});

describe("getClientIp — trusted-proxy-aware extraction (M-Auth-4)", () => {
  it("spoofed left-most XFF is IGNORED when the proxy appended the real client", () => {
    // Attacker sends "X-Forwarded-For: 1.2.3.4"; the appending proxy adds the
    // attacker's REAL address after it. Depth 1 → the proxy-observed client.
    const ip = getClientIp(reqWith({ "x-forwarded-for": "1.2.3.4, 203.0.113.9" }));
    expect(ip).toBe("203.0.113.9");
  });

  // RE-AUDIT CORRECTION (the old assertion encoded the missing-config defect):
  // the pre-fix rule SKIPPED private hops, so a spoofed PUBLIC prefix beat
  // the real proxy-observed PRIVATE client address ("attackerPrefix,
  // 10.0.0.5" resolved to attackerPrefix). Under explicit depth semantics the
  // adjacent trusted proxy's observation WINS; a two-proxy chain declares
  // TRUSTED_PROXY_DEPTH=2 to see the outer client.
  it("depth 1 trusts the ADJACENT proxy's observation — a spoofed public prefix cannot outrank it", () => {
    // Attacker forges a public prefix; the adjacent proxy appends the real
    // (private) peer address. Depth 1 → the proxy-observed entry.
    const ip = getClientIp(reqWith({ "x-forwarded-for": "6.6.6.6, 10.0.0.5" }));
    expect(ip).toBe("10.0.0.5");
  });

  it("a two-proxy chain resolves the OUTER client with TRUSTED_PROXY_DEPTH=2", () => {
    process.env.TRUSTED_PROXY_DEPTH = "2";
    // client → p1 → p2 → app: XFF = [client, p1]; depth 2 → entries[len-2].
    const ip = getClientIp(reqWith({ "x-forwarded-for": "1.2.3.4, 10.0.0.5" }));
    expect(ip).toBe("1.2.3.4");
  });

  it("TRUSTED_PROXY_DEPTH=0 trusts NO header (direct-exposure hardening)", () => {
    process.env.TRUSTED_PROXY_DEPTH = "0";
    // Everything below is CLIENT-CONTROLLED on a direct-exposure deployment —
    // the pre-fix code trusted x-real-ip unconditionally (spoofable).
    expect(getClientIp(reqWith({ "x-real-ip": "198.51.100.23" }))).toBe("unknown");
    expect(getClientIp(reqWith({ "x-forwarded-for": "203.0.113.9" }))).toBe("unknown");
  });

  it("garbage TRUSTED_PROXY_DEPTH falls back to the documented default 1", () => {
    process.env.TRUSTED_PROXY_DEPTH = "not-a-number";
    expect(getTrustedProxyDepth()).toBe(1);
    process.env.TRUSTED_PROXY_DEPTH = "-1";
    expect(getTrustedProxyDepth()).toBe(1);
    process.env.TRUSTED_PROXY_DEPTH = "99";
    expect(getTrustedProxyDepth()).toBe(1);
  });

  it("x-real-ip (platform-set, overwriting) wins over a forged XFF", () => {
    const ip = getClientIp(reqWith({
      "x-forwarded-for": "6.6.6.6, 7.7.7.7",
      "x-real-ip": "198.51.100.23",
    }));
    expect(ip).toBe("198.51.100.23");
  });

  it("a single-entry XFF (replacing proxy) returns that entry", () => {
    const ip = getClientIp(reqWith({ "x-forwarded-for": "203.0.113.77" }));
    expect(ip).toBe("203.0.113.77");
  });

  it("all-private XFF falls back to the right-most VALID entry (not 'unknown')", () => {
    const ip = getClientIp(reqWith({ "x-forwarded-for": "10.0.0.1, 192.168.1.4" }));
    expect(ip).toBe("192.168.1.4");
  });

  it("invalid XFF entries are skipped, not returned", () => {
    const ip = getClientIp(reqWith({ "x-forwarded-for": "not-an-ip, 203.0.113.5" }));
    expect(ip).toBe("203.0.113.5");
  });

  it("no headers → 'unknown'", () => {
    expect(getClientIp(reqWith({}))).toBe("unknown");
  });

  it("fully-invalid XFF and x-real-ip → 'unknown'", () => {
    expect(getClientIp(reqWith({ "x-forwarded-for": "garbage", "x-real-ip": "also garbage" }))).toBe("unknown");
  });

  it("IPv6 literals are honored", () => {
    const ip = getClientIp(reqWith({
      "x-forwarded-for": "2001:db8::1, fe80::1, 2001:db8:dead:beef::99",
    }));
    expect(ip).toBe("2001:db8:dead:beef::99");
  });

  it("an attacker CANNOT mint fresh buckets by rotating a forged XFF prefix", () => {
    // All of these produce the SAME proxy-observed client entry — the old
    // left-most rule would have produced a different bucket per request.
    const a = getClientIp(reqWith({ "x-forwarded-for": "1.1.1.1, 203.0.113.9" }));
    const b = getClientIp(reqWith({ "x-forwarded-for": "2.2.2.2, 203.0.113.9" }));
    const c = getClientIp(reqWith({ "x-forwarded-for": "3.3.3.3, 203.0.113.9" }));
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(a).toBe("203.0.113.9");
  });

  // RE-AUDIT ROUND-2 CORRECTION (the old assertion cemented the spoof as
  // intended behavior): a chain SHORTER than the declared depth used to fall
  // back to the left-most entry — the one entry that is ALWAYS
  // client-controlled. A client could send a single forged XFF entry behind a
  // depth-3 deployment and have the spoof selected as the rate-limit/lockout
  // identity. A short chain means the request never traversed the full
  // trusted path, so no entry can be attributed: the honest answer is
  // "unknown" (shared, visible, rate-limited bucket).
  it("a chain shorter than the declared depth yields 'unknown' — never the client-controlled left-most entry", () => {
    process.env.TRUSTED_PROXY_DEPTH = "3";
    const ip = getClientIp(reqWith({ "x-forwarded-for": "203.0.113.42" }));
    expect(ip).toBe("unknown");
    // Exactly-depth chains still resolve to the depth-th entry from the right.
    process.env.TRUSTED_PROXY_DEPTH = "3";
    const full = getClientIp(reqWith({ "x-forwarded-for": "203.0.113.42, 10.0.0.1, 10.0.0.2" }));
    expect(full).toBe("203.0.113.42");
  });
});
