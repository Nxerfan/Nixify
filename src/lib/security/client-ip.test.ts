/**
 * TRUSTED-PROXY-AWARE client-IP extraction (deep-audit M-Auth-4) — pure unit
 * tests.
 *
 * The OLD rule took the LEFT-most X-Forwarded-For entry, which a client can
 * freely forge. Behind any appending proxy (Vercel, the old Caddyfile
 * pattern, a self-hosted reverse proxy), a spoofed left-most entry minted a
 * fresh per-IP rate-limit bucket per request (bypassing login/OTP limits)
 * and poisoned audit logs + the v1 IP block list.
 *
 * The NEW rule: platform `x-real-ip` first, then the RIGHT-most
 * non-private XFF hop (appending proxies add the real connecting client
 * AFTER the client-controlled prefix — the last public hop is
 * proxy-observed and unforgeable).
 */
import { describe, it, expect } from "vitest";
import { getClientIp } from "./index";

function reqWith(headers: Record<string, string>): Request {
  return new Request("https://example.com/api", { headers });
}

describe("getClientIp — trusted-proxy-aware extraction (M-Auth-4)", () => {
  it("spoofed left-most XFF is IGNORED when the proxy appended the real client", () => {
    // Attacker sends "X-Forwarded-For: 1.2.3.4"; the appending proxy adds the
    // attacker's REAL address after it. The right-most public hop is real.
    const ip = getClientIp(reqWith({ "x-forwarded-for": "1.2.3.4, 203.0.113.9" }));
    expect(ip).toBe("203.0.113.9");
  });

  it("skips internal proxy hops when picking the right-most public entry", () => {
    // Vercel/self-hosted chains append an internal hop after the client.
    const ip = getClientIp(reqWith({ "x-forwarded-for": "1.2.3.4, 10.0.0.5" }));
    expect(ip).toBe("1.2.3.4");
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
    // fe80:: (link-local) is skipped as an internal hop.
    expect(ip).toBe("2001:db8:dead:beef::99");
  });

  it("an attacker CANNOT mint fresh buckets by rotating a forged XFF prefix", () => {
    // All of these produce the SAME right-most public hop (the proxy-observed
    // client) — the old left-most rule would have produced a different
    // bucket per request.
    const a = getClientIp(reqWith({ "x-forwarded-for": "1.1.1.1, 203.0.113.9" }));
    const b = getClientIp(reqWith({ "x-forwarded-for": "2.2.2.2, 203.0.113.9" }));
    const c = getClientIp(reqWith({ "x-forwarded-for": "3.3.3.3, 203.0.113.9" }));
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(a).toBe("203.0.113.9");
  });
});
