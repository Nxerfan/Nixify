import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/**
 * SSRF validation — pure unit tests (Phase 7, section 18).
 *
 * This file is a PURE UNIT TEST — no DB, no network. All DNS resolution is
 * mocked via vi.mock("dns/promises", ...). It runs in the generic CI job.
 *
 * Coverage (per task spec):
 * - reject localhost, 127.0.0.1, 0.0.0.0
 * - reject private IPv4: 10.0.0.1, 172.16.0.1, 192.168.1.1, 100.64.0.1 (CGNAT)
 * - reject 169.254.169.254 (cloud metadata)
 * - reject IPv6 ::1 (loopback), fe80::1 (link-local), fc00::1 (ULA), ff00::1 (multicast)
 * - reject URL with credentials (user:pass@host)
 * - reject HTTP in production (NODE_ENV=production)
 * - allow HTTP in development (NODE_ENV=development for local testing)
 * - allow public HTTPS URL (e.g. https://hook.example.com)
 * - allow public IP (e.g. https://1.1.1.1)
 * - hostname resolving to private IP → rejected (mock dns.lookup)
 * - hostname resolving to public IP → allowed (mock dns.lookup)
 * - invalid URL format → rejected
 *
 * The mock dns.lookup returns controllable A/AAAA records per-test. This
 * ensures the test never makes a real DNS query (which would be flaky and
 * could leak internal-network info to an external resolver).
 */

// ---- Mocks (must come BEFORE the import) ---------------------------------

// Mock dns/promises so hostname-resolving tests are deterministic. The mock
// defaults to "no addresses" — each test can override via
// `mockDns.setAddresses([...])` to simulate the resolution it wants.
const dnsState = {
  addresses: [] as { address: string; family: number }[],
  throws: null as Error | null,
};

vi.mock("dns/promises", () => ({
  lookup: vi.fn(async (_hostname: string, _opts: unknown) => {
    if (dnsState.throws) throw dnsState.throws;
    // dns.lookup with {all: true} returns the array; without it returns the
    // first address. The SSRF helper uses {all: true}, so we return the array.
    return dnsState.addresses;
  }),
}));

import {
  validateWebhookDestination,
  pinnedWebhookFetch,
  buildPinnedLookup,
} from "@/lib/dx/ssrf";

/** Helper: program the mock dns.lookup to return these addresses. */
function setAddresses(addrs: string[]): void {
  dnsState.addresses = addrs.map((address) => ({
    address,
    family: address.includes(":") ? 6 : 4,
  }));
  dnsState.throws = null;
}

/** Helper: program the mock dns.lookup to throw. */
function setDnsThrow(err: Error): void {
  dnsState.throws = err;
  dnsState.addresses = [];
}

/** Helper: reset the mock to the default empty state. */
function resetDns(): void {
  dnsState.addresses = [];
  dnsState.throws = null;
}

// ---- Test suite ------------------------------------------------------------

describe("SSRF validation (Phase 7, section 18)", () => {
  beforeEach(() => {
    resetDns();
    // Default to development so HTTP-allowed tests don't need to set NODE_ENV.
    vi.stubEnv("NODE_ENV", "development");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  // ---- Loopback / localhost ----------------------------------------------

  it("rejects 'localhost' hostname", async () => {
    const r = await validateWebhookDestination("https://localhost/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects subdomain of localhost (e.g. api.localhost)", async () => {
    const r = await validateWebhookDestination("https://api.localhost/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects 127.0.0.1 (IPv4 loopback)", async () => {
    const r = await validateWebhookDestination("https://127.0.0.1/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects 0.0.0.0 (this network)", async () => {
    const r = await validateWebhookDestination("https://0.0.0.0/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects entire 127.0.0.0/8 (e.g. 127.99.99.99)", async () => {
    const r = await validateWebhookDestination("https://127.99.99.99/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  // ---- Private IPv4 ranges ----------------------------------------------

  it("rejects 10.0.0.1 (private 10/8)", async () => {
    const r = await validateWebhookDestination("https://10.0.0.1/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects 172.16.0.1 (private 172.16/12)", async () => {
    const r = await validateWebhookDestination("https://172.16.0.1/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects 172.31.255.255 (top of 172.16/12)", async () => {
    const r = await validateWebhookDestination("https://172.31.255.255/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("allows 172.32.0.1 (just outside 172.16/12 — NOT private)", async () => {
    const r = await validateWebhookDestination("https://172.32.0.1/hook");
    expect(r.ok).toBe(true);
  });

  it("rejects 192.168.1.1 (private 192.168/16)", async () => {
    const r = await validateWebhookDestination("https://192.168.1.1/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects 100.64.0.1 (CGNAT 100.64/10)", async () => {
    const r = await validateWebhookDestination("https://100.64.0.1/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects 100.127.255.255 (top of CGNAT 100.64/10)", async () => {
    const r = await validateWebhookDestination("https://100.127.255.255/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("allows 100.63.255.255 (just below CGNAT — NOT private)", async () => {
    const r = await validateWebhookDestination("https://100.63.255.255/hook");
    expect(r.ok).toBe(true);
  });

  // ---- Cloud metadata / link-local --------------------------------------

  it("rejects 169.254.169.254 (AWS/GCP/Azure cloud metadata)", async () => {
    const r = await validateWebhookDestination("https://169.254.169.254/latest/meta-data/");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects 169.254.0.1 (link-local)", async () => {
    const r = await validateWebhookDestination("https://169.254.0.1/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  // ---- Multicast / reserved ---------------------------------------------

  it("rejects 224.0.0.1 (multicast 224/4)", async () => {
    const r = await validateWebhookDestination("https://224.0.0.1/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects 240.0.0.1 (reserved 240/4)", async () => {
    const r = await validateWebhookDestination("https://240.0.0.1/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  // ---- IPv6 special addresses -------------------------------------------

  it("rejects ::1 (IPv6 loopback)", async () => {
    const r = await validateWebhookDestination("https://[::1]/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects fe80::1 (IPv6 link-local)", async () => {
    const r = await validateWebhookDestination("https://[fe80::1]/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects fc00::1 (IPv6 unique-local address)", async () => {
    const r = await validateWebhookDestination("https://[fc00::1]/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects fd00::1 (IPv6 unique-local address)", async () => {
    const r = await validateWebhookDestination("https://[fd00::1]/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects ff00::1 (IPv6 multicast)", async () => {
    const r = await validateWebhookDestination("https://[ff00::1]/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects :: (IPv6 unspecified)", async () => {
    const r = await validateWebhookDestination("https://[::]/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  // ---- Credentials in URL -----------------------------------------------

  it("rejects URL with credentials (user:pass@host)", async () => {
    const r = await validateWebhookDestination("https://user:pass@hook.example.com/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("credentials_in_url");
  });

  it("rejects URL with only username (user@host)", async () => {
    const r = await validateWebhookDestination("https://user@hook.example.com/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("credentials_in_url");
  });

  // ---- HTTP / HTTPS protocol gating -------------------------------------

  it("rejects HTTP in production (NODE_ENV=production)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    setAddresses(["1.2.3.4"]); // public IP, so SSRF would otherwise pass
    const r = await validateWebhookDestination("http://hook.example.com/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("http_not_allowed");
  });

  it("allows HTTP in development (NODE_ENV=development)", async () => {
    vi.stubEnv("NODE_ENV", "development");
    setAddresses(["1.2.3.4"]); // public IP
    const r = await validateWebhookDestination("http://hook.example.com/hook");
    expect(r.ok).toBe(true);
  });

  it("rejects non-HTTP protocols (e.g. file://) in dev", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const r = await validateWebhookDestination("file:///etc/passwd");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("invalid_protocol");
  });

  // ---- Public HTTPS URLs / public IPs -----------------------------------

  it("allows public HTTPS URL (https://hook.example.com)", async () => {
    setAddresses(["1.2.3.4"]); // public IP
    const r = await validateWebhookDestination("https://hook.example.com/hook");
    expect(r.ok).toBe(true);
  });

  it("allows public IPv4 literal (https://1.1.1.1)", async () => {
    const r = await validateWebhookDestination("https://1.1.1.1/hook");
    expect(r.ok).toBe(true);
  });

  it("allows public IPv6 literal (https://[2606:4700:4700::1111])", async () => {
    const r = await validateWebhookDestination("https://[2606:4700:4700::1111]/hook");
    expect(r.ok).toBe(true);
  });

  // ---- DNS resolution outcomes ------------------------------------------

  it("hostname resolving to a private IP → rejected", async () => {
    // hook.example.com resolves to 10.0.0.5 — internal. Must reject.
    setAddresses(["10.0.0.5"]);
    const r = await validateWebhookDestination("https://hook.example.com/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("hostname resolving to a public IP → allowed", async () => {
    setAddresses(["1.2.3.4"]);
    const r = await validateWebhookDestination("https://hook.example.com/hook");
    expect(r.ok).toBe(true);
  });

  it("hostname resolving to MIXED public+private → rejected (private taints)", async () => {
    // A hostname that resolves to BOTH a public and a private IP must be
    // rejected — DNS rebinding defense. Any private address in the set fails.
    setAddresses(["1.2.3.4", "169.254.169.254"]);
    const r = await validateWebhookDestination("https://hook.example.com/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("hostname resolving to no addresses → dns_unresolved", async () => {
    setAddresses([]);
    const r = await validateWebhookDestination("https://hook.example.com/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("dns_unresolved");
  });

  it("DNS lookup throws → dns_error", async () => {
    setDnsThrow(new Error("ENOTFOUND"));
    const r = await validateWebhookDestination("https://hook.example.com/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("dns_error");
  });

  // ---- IPv4-in-IPv6 tunneling (audit fix) ---------------------------------

  it("rejects ::ffff:127.0.0.1 (IPv4-mapped loopback)", async () => {
    const r = await validateWebhookDestination("https://[::ffff:127.0.0.1]/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects ::ffff:169.254.169.254 (IPv4-mapped cloud metadata)", async () => {
    const r = await validateWebhookDestination("https://[::ffff:169.254.169.254]/latest/meta-data/");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects ::ffff:a9fe:a9fe (hex-compressed form of the metadata IP)", async () => {
    const r = await validateWebhookDestination("https://[::ffff:a9fe:a9fe]/latest/meta-data/");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects ::ffff:10.0.0.5 (IPv4-mapped RFC1918)", async () => {
    const r = await validateWebhookDestination("https://[::ffff:10.0.0.5]/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects ::ffff:192.168.1.1 (IPv4-mapped RFC1918, dotted form)", async () => {
    const r = await validateWebhookDestination("https://[::ffff:192.168.1.1]/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects 64:ff9b::7f00:1 (NAT64 of 127.0.0.1)", async () => {
    const r = await validateWebhookDestination("https://[64:ff9b::7f00:1]/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects ::127.0.0.1 (deprecated IPv4-compatible form)", async () => {
    const r = await validateWebhookDestination("https://[::127.0.0.1]/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects 198.18.0.5 (RFC 2544 benchmarking range)", async () => {
    const r = await validateWebhookDestination("https://198.18.0.5/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("allows a PUBLIC IPv4-mapped IPv6 (::ffff:1.1.1.1)", async () => {
    const r = await validateWebhookDestination("https://[::ffff:1.1.1.1]/hook");
    expect(r.ok).toBe(true);
  });

  it("rejects hostname resolving to an IPv4-mapped private IPv6 (::ffff:10.0.0.5)", async () => {
    setAddresses(["::ffff:10.0.0.5"]);
    const r = await validateWebhookDestination("https://hook.example.com/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  // ---- Invalid URL format -----------------------------------------------

  it("rejects an empty string", async () => {
    const r = await validateWebhookDestination("");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("invalid_url");
  });

  it("rejects a bare string (no protocol)", async () => {
    const r = await validateWebhookDestination("not a url");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("invalid_url");
  });

  it("rejects malformed URL with spaces", async () => {
    const r = await validateWebhookDestination("https://hook example.com/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("invalid_url");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// STRICT-RECHECK ITEM 4 — special ranges, port allowlist, PINNED-IP delivery
// ═══════════════════════════════════════════════════════════════════════════

describe("SSRF — remaining special ranges (strict recheck item 4)", () => {
  it("rejects 2001:0000::/32 (Teredo tunneling prefix)", async () => {
    const r = await validateWebhookDestination("https://[2001:0000:4136:e378:8000:67bf:2e3a:1234]/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects 2002::/16 (6to4 tunneling prefix)", async () => {
    const r = await validateWebhookDestination("https://[2002:c000:0230:1:2:3:4:5]/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects 2001:db8::/32 (documentation prefix)", async () => {
    const r = await validateWebhookDestination("https://[2001:db8::1]/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("rejects 2001:10::/28 (ORCHID) and 2001:20::/28 (ORCHIDv2)", async () => {
    expect((await validateWebhookDestination("https://[2001:10::1]/hook")).ok).toBe(false);
    expect((await validateWebhookDestination("https://[2001:20::1]/hook")).ok).toBe(false);
  });

  it("rejects 64:ff9b:1::/48 (NAT64 local-use — distinct from well-known 64:ff9b::/96)", async () => {
    const r = await validateWebhookDestination("https://[64:ff9b:1::c000:0230]/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });

  it("allows the well-known NAT64 prefix with a PUBLIC embedded IPv4 (64:ff9b::1.1.1.1)", async () => {
    const r = await validateWebhookDestination("https://[64:ff9b::101:101]/hook");
    expect(r.ok).toBe(true);
  });

  it("rejects IPv4 documentation ranges (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24)", async () => {
    expect((await validateWebhookDestination("https://192.0.2.1/hook")).ok).toBe(false);
    expect((await validateWebhookDestination("https://198.51.100.7/hook")).ok).toBe(false);
    expect((await validateWebhookDestination("https://203.0.113.9/hook")).ok).toBe(false);
  });

  it("rejects 192.0.0.0/24 (IETF special purpose) and 192.88.99.0/24 (6to4 relay anycast)", async () => {
    expect((await validateWebhookDestination("https://192.0.0.9/hook")).ok).toBe(false);
    expect((await validateWebhookDestination("https://192.88.99.1/hook")).ok).toBe(false);
  });

  it("rejects 255.255.255.255 (broadcast)", async () => {
    expect((await validateWebhookDestination("https://255.255.255.255/hook")).ok).toBe(false);
  });

  it("hostname resolving to a Teredo/6to4 address → rejected (no private taint slips through)", async () => {
    setAddresses(["2001:0000:4136:e378:8000:67bf:2e3a:1234"]);
    const r = await validateWebhookDestination("https://hook.example.com/hook");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ssrf_blocked");
  });
});

describe("SSRF — port allowlist (strict recheck item 4)", () => {
  it("allows default HTTPS port (443, implicit and explicit)", async () => {
    setAddresses(["1.2.3.4"]);
    expect((await validateWebhookDestination("https://hook.example.com/hook")).ok).toBe(true);
    expect((await validateWebhookDestination("https://hook.example.com:443/hook")).ok).toBe(true);
  });

  it("allows 8443 for HTTPS", async () => {
    setAddresses(["1.2.3.4"]);
    expect((await validateWebhookDestination("https://hook.example.com:8443/hook")).ok).toBe(true);
  });

  it("rejects non-allowlisted HTTPS ports (e.g. 9443, 8081, 10443)", async () => {
    setAddresses(["1.2.3.4"]);
    expect((await validateWebhookDestination("https://hook.example.com:9443/hook")).ok).toBe(false);
    expect((await validateWebhookDestination("https://hook.example.com:8081/hook")).ok).toBe(false);
    expect((await validateWebhookDestination("https://hook.example.com:10443/hook")).ok).toBe(false);
  });

  it("rejects the cloud metadata endpoint on an odd port (169.254.169.254:8080 in prod-HTTPS form)", async () => {
    expect((await validateWebhookDestination("https://169.254.169.254:8443/hook")).ok).toBe(false);
  });

  it("dev HTTP allowlist: 80/3000/8080 allowed, others rejected", async () => {
    vi.stubEnv("NODE_ENV", "development");
    setAddresses(["1.2.3.4"]);
    expect((await validateWebhookDestination("http://hook.example.com:80/hook")).ok).toBe(true);
    expect((await validateWebhookDestination("http://hook.example.com:3000/hook")).ok).toBe(true);
    expect((await validateWebhookDestination("http://hook.example.com:8080/hook")).ok).toBe(true);
  });

  it("rejects arbitrary high ports on HTTP in dev (e.g. 9999, 12345)", async () => {
    vi.stubEnv("NODE_ENV", "development");
    setAddresses(["1.2.3.4"]);
    expect((await validateWebhookDestination("http://hook.example.com:9999/hook")).ok).toBe(false);
    expect((await validateWebhookDestination("http://hook.example.com:12345/hook")).ok).toBe(false);
  });
});

// ─── PINNED-IP DELIVERY (strict recheck item 4) ─────────────────────────────

describe("pinnedWebhookFetch — pinning + DNS-rebinding resistance", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "development");
  });

  it("transport receives EXACTLY the validated IP via the pinned lookup (never re-resolves)", async () => {
    const transport = vi.fn(async (options: {
      lookup: (
        h: string,
        o: unknown,
        cb: (e: Error | null, addr: string, fam: number) => void,
      ) => void;
    }) => {
      // Invoke the lookup the way node would — the pinned address must come
      // back regardless of the hostname passed in.
      return await new Promise<{ status: number; body: string }>((resolve) => {
        options.lookup("evil.rebind.example", {}, (_err, addr, fam) => {
          expect(addr).toBe("93.184.216.34"); // the VALIDATED address
          expect(fam).toBe(4);
          resolve({ status: 200, body: "ok" });
        });
      });
    });
    const resolver = vi.fn(async () => ["93.184.216.34", "1.1.1.1"]);
    const r = await pinnedWebhookFetch("https://hook.example.com/hook", {
      method: "POST",
      headers: { "X-Test": "1" },
      body: "{\"a\":1}",
      resolver,
      transport: transport as never,
    });
    expect(r.ok).toBe(true);
    expect(r.status).toBe(200);
    expect(resolver).toHaveBeenCalledWith("hook.example.com");
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("DNS REBINDING: a resolver that flips to a private IP on the next resolution is rejected before any transport call", async () => {
    // Attempt 1 resolves public → validated + pinned. Attempt 2 (a RETRY, or a
    // rebinding DNS server) resolves the SAME hostname to the cloud metadata
    // IP — re-validation happens on EVERY attempt, so the second attempt is
    // rejected and NO socket is ever opened to the rebound address.
    const resolutions = [["93.184.216.34"], ["169.254.169.254"]];
    let call = 0;
    const resolver = vi.fn(async () => resolutions[Math.min(call++, 1)] as string[]);
    const transport = vi.fn(async () => ({ status: 200, body: "ok" }));

    // Attempt 1: public address → delivered via the pinned IP.
    const r1 = await pinnedWebhookFetch("https://hook.example.com/hook", {
      resolver,
      transport: transport as never,
    });
    expect(r1.ok).toBe(true);

    // Attempt 2 (retry): re-validation sees the private record → refused,
    // transport never invoked for the rebound address.
    const r2 = await pinnedWebhookFetch("https://hook.example.com/hook", {
      resolver,
      transport: transport as never,
    });
    expect(r2.ok).toBe(false);
    expect(transport).toHaveBeenCalledTimes(1); // only the FIRST attempt connected
  });

  it("DNS REBINDING: the connection lookup is pinned and CANNOT be changed by a mid-flight resolution change", async () => {
    // Even if the OS resolver is consulted AGAIN (simulating the window the
    // pinned lookup closes), buildPinnedLookup returns the validated address.
    const pinned = buildPinnedLookup("93.184.216.34", 4);
    const results: string[] = [];
    for (let i = 0; i < 3; i++) {
      await new Promise<void>((resolve) => {
        pinned("whatever.attacker.controls", {}, (err, addr) => {
          expect(err).toBeNull();
          results.push(addr);
          resolve();
        });
      });
    }
    // Every single callback got the EXACT validated IP.
    expect(results).toEqual(["93.184.216.34", "93.184.216.34", "93.184.216.34"]);
  });

  it("TLS SNI/cert hostname preserved: servername is the ORIGINAL hostname, not the IP", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const transport = vi.fn(async (options: Record<string, unknown>) => {
      seen.push(options);
      return { status: 200, body: "" };
    });
    await pinnedWebhookFetch("https://hook.example.com:8443/hook", {
      resolver: async () => ["93.184.216.34"],
      transport: transport as never,
    });
    const options = seen[0] as {
      hostname: string; servername: string | null;
      lookup: unknown; headers: Record<string, string>;
    };
    expect(options.hostname).toBe("hook.example.com"); // SNI origin
    expect(options.servername).toBe("hook.example.com"); // TLS SNI + cert check target
    expect(options.headers.Host).toBe("hook.example.com:8443"); // HTTP layer
    expect(typeof options.lookup).toBe("function"); // the pin itself
  });

  it("default port URLs keep a clean Host header (no explicit :443)", async () => {
    const transport = vi.fn(async () => ({ status: 200, body: "" }));
    await pinnedWebhookFetch("https://hook.example.com/hook", {
      resolver: async () => ["93.184.216.34"],
      transport: transport as never,
    });
    const options = (transport as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0] as { headers: Record<string, string> };
    expect(options.headers.Host).toBe("hook.example.com");
  });

  it("a 3xx response is treated as a FAILURE (redirects never followed)", async () => {
    const transport = vi.fn(async () => ({ status: 302, body: "" }));
    const r = await pinnedWebhookFetch("https://hook.example.com/hook", {
      resolver: async () => ["93.184.216.34"],
      transport: transport as never,
    });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(302);
  });

  it("port-allowlist violations are refused BEFORE any transport call", async () => {
    const transport = vi.fn(async () => ({ status: 200, body: "" }));
    const r = await pinnedWebhookFetch("https://hook.example.com:9443/hook", {
      resolver: async () => ["93.184.216.34"],
      transport: transport as never,
    });
    expect(r.ok).toBe(false);
    expect(transport).not.toHaveBeenCalled();
  });

  it("IP-literal destinations skip resolution entirely (nothing to rebind)", async () => {
    const resolver = vi.fn(async () => {
      throw new Error("resolver must not be called for IP literals");
    });
    const transport = vi.fn(async (options: { lookup: (h: string, o: unknown, cb: (e: Error | null, a: string, f: number) => void) => void }) => {
      await new Promise<void>((resolve) => {
        options.lookup("ignored", {}, (_e, addr) => {
          expect(addr).toBe("1.1.1.1"); // the literal itself
          resolve();
        });
      });
      return { status: 200, body: "" };
    });
    const r = await pinnedWebhookFetch("https://1.1.1.1/hook", {
      resolver,
      transport: transport as never,
    });
    expect(r.ok).toBe(true);
    expect(resolver).not.toHaveBeenCalled();
  });

  it("mixed public+private DNS answers refuse the delivery (no partial pin)", async () => {
    const transport = vi.fn(async () => ({ status: 200, body: "" }));
    const r = await pinnedWebhookFetch("https://hook.example.com/hook", {
      resolver: async () => ["93.184.216.34", "10.0.0.9"],
      transport: transport as never,
    });
    expect(r.ok).toBe(false);
    expect(transport).not.toHaveBeenCalled();
  });
});
