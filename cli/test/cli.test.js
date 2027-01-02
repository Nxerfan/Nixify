/**
 * Nixify CLI tests (no network — global fetch is stubbed; config goes to a
 * temp HOME).
 *
 * Pins the audited CLI contract:
 *   - Branding says Nixify (bin, version, UA, config dir ~/.nixify).
 *   - Default base URL is https://nixify.ir.
 *   - verify-otp supports --purpose.
 *   - Idempotency-Key is honored END TO END: --idempotency-key flag >
 *     NIXIFY_IDEMPOTENCY_KEY env var > fresh UUID per call — and it is
 *     forwarded to the API on every send (send-otp, send-message).
 *   - send-message parses --var key=value pairs and sends {to, template_slug,
 *     variables}.
 *   - --help documents the Idempotency-Key resolution order.
 *   - M-SC-5: `login <api-key>` warns (stderr) that argv leaks the key and
 *     NEVER echoes it; interactive key entry uses a muted (no-echo) prompt
 *     (asterisk echo + backspace on a TTY; plain readline fallback otherwise).
 *   - M-SC-6: the config file is symlink-safe on read AND write (refusal, no
 *     write through symlinks; parent dirs checked up to the home root) and
 *     every save chmods the file to 0o600.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
import { createRequire } from "module";
import { PassThrough } from "stream";

// The CLI is intentionally CommonJS (no build step) — load it via createRequire.
const require2 = createRequire(import.meta.url);
const cli = require2("../index.js");

const CLI_PATH = path.join(__dirname, "..", "index.js");

// ---- Temp HOME so config writes never touch the real user config -----------

let tempHome;

beforeEach(() => {
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "nixify-cli-test-"));
  process.env.HOME = tempHome;
  delete process.env.NIXIFY_IDEMPOTENCY_KEY;
});

afterEach(() => {
  fs.rmSync(tempHome, { recursive: true, force: true });
});

// ---- fetch stub --------------------------------------------------------------

let lastFetch;

function stubFetch(impl) {
  lastFetch = null;
  globalThis.fetch = async (url, init) => {
    lastFetch = { url, init };
    if (impl) return impl(url, init);
    return {
      ok: true,
      status: 200,
      headers: new Map([["content-type", "application/json"]]),
      json: async () => ({ ok: true, request_id: "req_test" }),
    };
  };
}

beforeEach(() => stubFetch());

function headersOf(init) {
  return init && init.headers ? init.headers : {};
}

// ---- STRICT-RECHECK ITEM 25 — baseUrl validation / key env / unknown flags --

describe("STRICT-RECHECK ITEM 25 — CLI hardening", () => {
  it("validateBaseUrl accepts https and rejects http for remote hosts", () => {
    expect(cli.validateBaseUrl("https://nixify.ir").ok).toBe(true);
    expect(cli.validateBaseUrl("https://api.example.com/v1").ok).toBe(true);
    const http = cli.validateBaseUrl("http://nixify.ir");
    expect(http.ok).toBe(false);
    expect(http.error).toMatch(/cleartext/);
  });

  it("validateBaseUrl allows http ONLY for localhost dev loops", () => {
    expect(cli.validateBaseUrl("http://localhost:3000").ok).toBe(true);
    expect(cli.validateBaseUrl("http://127.0.0.1:3000").ok).toBe(true);
    expect(cli.validateBaseUrl("http://192.168.1.5:3000").ok).toBe(false);
  });

  it("validateBaseUrl rejects garbage and non-http(s) schemes", () => {
    expect(cli.validateBaseUrl("not a url").ok).toBe(false);
    expect(cli.validateBaseUrl("ftp://nixify.ir").ok).toBe(false);
    expect(cli.validateBaseUrl("nixify.ir").ok).toBe(false);
  });

  it("resolveApiKey: NIXIFY_API_KEY env wins over the saved config", () => {
    expect(cli.resolveApiKey({ apiKey: "mg_test_saved" })).toBe("mg_test_saved");
    process.env.NIXIFY_API_KEY = "mg_test_from_env";
    try {
      expect(cli.resolveApiKey({ apiKey: "mg_test_saved" })).toBe("mg_test_from_env");
      expect(cli.resolveApiKey(null)).toBe("mg_test_from_env");
    } finally {
      delete process.env.NIXIFY_API_KEY;
    }
    expect(cli.resolveApiKey(null)).toBe(null);
  });

  it("config set baseUrl REJECTS a plain-HTTP remote URL (key would leak)", async () => {
    const code = cli.cmdConfig(["set", "baseUrl", "http://evil.example.com"]);
    expect(code).toBe(1);
    // Nothing was persisted.
    const cfg = cli.loadConfig();
    expect(cfg && cfg.baseUrl ? cfg.baseUrl : undefined).toBeUndefined();
  });

  it("unknown --flags are rejected instead of silently ignored (send-otp)", async () => {
    const code = await cli.cmdSendOtp(["a@b.com", "--purpsoe", "login"]);
    expect(code).toBe(1);
  });

  it("unknown --flags rejected on verify-otp and send-message", async () => {
    expect(await cli.cmdVerifyOtp(["a@b.com", "123456", "--flarg"])).toBe(1);
    expect(await cli.cmdSendMessage(["a@b.com", "welcome", "--vars", "k=v"])).toBe(1);
  });

  it("verify-otp sends `purpose` EXPLICITLY (default signup) — never relies on the server default", async () => {
    await cli.cmdLogin(["mg_live_testkey_1234567890"]);
    await cli.cmdVerifyOtp(["a@b.com", "123456"]);
    expect(JSON.parse(lastFetch.init.body).purpose).toBe("signup");
    await cli.cmdVerifyOtp(["a@b.com", "123456", "--purpose", "login"]);
    expect(JSON.parse(lastFetch.init.body).purpose).toBe("login");
  });

  it("apiRequest refuses to send when the STORED base URL is invalid", async () => {
    cli.saveConfig({ apiKey: "mg_test_x".padEnd(40, "x"), baseUrl: "http://remote.example.com" });
    const code = await cli.cmdSendOtp(["a@b.com"]);
    expect(code).toBe(1);
  });

  it("NIXIFY_API_KEY works without any saved config (key never touches disk)", async () => {
    process.env.NIXIFY_API_KEY = "mg_test_env_key_" + "e".repeat(30);
    try {
      const code = await cli.cmdSendOtp(["a@b.com"]);
      expect(code).toBe(0);
      expect(headersOf(lastFetch.init).Authorization).toBe(`Bearer ${process.env.NIXIFY_API_KEY}`);
      expect(cli.loadConfig()).toBe(null); // still nothing on disk
    } finally {
      delete process.env.NIXIFY_API_KEY;
    }
  });
});

// ---- Branding + defaults ------------------------------------------------------

describe("Nixify CLI branding + defaults", () => {
  it("version string says nixify", () => {
    expect(cli.VERSION).toMatch(/^nixify-cli v/);
    expect(cli.VERSION).not.toMatch(/mailguard/i);
  });

  it("default base URL is https://nixify.ir (production origin)", () => {
    expect(cli.DEFAULT_BASE_URL).toBe("https://nixify.ir");
  });

  it("config dir is ~/.nixify", () => {
    expect(cli.getConfigDir()).toBe(path.join(tempHome, ".nixify"));
  });

  it("help output brands nixify and documents Idempotency-Key resolution", () => {
    const code = cli.cmdHelp();
    expect(code).toBe(0);
    // Captured via execFileSync for the real stdout path.
    const out = execFileSync("node", [CLI_PATH, "help"], { encoding: "utf-8" });
    expect(out).toContain("Usage: nixify");
    expect(out).toContain("--idempotency-key");
    expect(out).toContain("NIXIFY_IDEMPOTENCY_KEY");
    expect(out).not.toMatch(/mailguard/i);
  });

  it("package.json names @nixify/cli with bin nixify", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf-8"));
    expect(pkg.name).toBe("@nixify/cli");
    expect(pkg.bin).toHaveProperty("nixify");
    expect(pkg.bin).not.toHaveProperty("mailguard");
  });
});

// ---- Config file --------------------------------------------------------------

describe("config file operations", () => {
  it("login saves the key (redacted on print) and the default base URL", async () => {
    const code = await cli.cmdLogin(["mg_live_testkey_1234567890"]);
    expect(code).toBe(0);
    const cfg = cli.loadConfig();
    expect(cfg.apiKey).toBe("mg_live_testkey_1234567890");
    expect(cfg.baseUrl).toBe("https://nixify.ir");
  });

  it("config set baseUrl persists", async () => {
    await cli.cmdLogin(["mg_live_testkey_1234567890"]);
    const code = cli.cmdConfig(["set", "baseUrl", "http://localhost:3000"]);
    expect(code).toBe(0);
    expect(cli.loadConfig().baseUrl).toBe("http://localhost:3000");
  });
});

// ---- Idempotency-Key resolution ------------------------------------------------

describe("Idempotency-Key resolution (flag > env > UUID)", () => {
  it("explicit flag wins", () => {
    expect(cli.resolveIdempotencyKey("my-key")).toBe("my-key");
  });

  it("env var used when no flag", () => {
    process.env.NIXIFY_IDEMPOTENCY_KEY = "env-key";
    expect(cli.resolveIdempotencyKey(undefined)).toBe("env-key");
  });

  it("flag wins over env", () => {
    process.env.NIXIFY_IDEMPOTENCY_KEY = "env-key";
    expect(cli.resolveIdempotencyKey("flag-key")).toBe("flag-key");
  });

  it("falls back to a fresh UUID per call when neither is set", () => {
    const a = cli.resolveIdempotencyKey(undefined);
    const b = cli.resolveIdempotencyKey(undefined);
    expect(a).toMatch(/^[0-9a-f-]{36}$/i);
    expect(b).toMatch(/^[0-9a-f-]{36}$/i);
    expect(a).not.toBe(b);
  });

  it("parseIdempotencyKeyArg supports both --key <v> and --key=<v> forms", () => {
    expect(cli.parseIdempotencyKeyArg(["--idempotency-key", "abc"])).toBe("abc");
    expect(cli.parseIdempotencyKeyArg(["--idempotency-key=abc"])).toBe("abc");
    expect(cli.parseIdempotencyKeyArg(["--var", "x=1"])).toBeNull();
  });
});

// ---- send-otp -----------------------------------------------------------------

describe("send-otp", () => {
  it("forwards email + purpose and the Idempotency-Key header", async () => {
    await cli.cmdLogin(["mg_live_testkey_1234567890"]);
    const code = await cli.cmdSendOtp(["alice@example.com", "--purpose", "login", "--idempotency-key", "k-1"]);
    expect(code).toBe(0);
    expect(lastFetch.url).toBe("https://nixify.ir/api/v1/otp/send");
    expect(JSON.parse(lastFetch.init.body)).toEqual({ email: "alice@example.com", purpose: "login" });
    expect(headersOf(lastFetch.init)["Idempotency-Key"]).toBe("k-1");
    expect(headersOf(lastFetch.init)["Authorization"]).toBe("Bearer mg_live_testkey_1234567890");
  });

  it("uses NIXIFY_IDEMPOTENCY_KEY from the environment when no flag", async () => {
    process.env.NIXIFY_IDEMPOTENCY_KEY = "env-key-2";
    await cli.cmdLogin(["mg_live_testkey_1234567890"]);
    await cli.cmdSendOtp(["alice@example.com"]);
    expect(headersOf(lastFetch.init)["Idempotency-Key"]).toBe("env-key-2");
  });

  it("generates a fresh UUID key when neither flag nor env is set", async () => {
    await cli.cmdLogin(["mg_live_testkey_1234567890"]);
    await cli.cmdSendOtp(["alice@example.com"]);
    const key1 = headersOf(lastFetch.init)["Idempotency-Key"];
    await cli.cmdSendOtp(["alice@example.com"]);
    const key2 = headersOf(lastFetch.init)["Idempotency-Key"];
    expect(key1).toMatch(/^[0-9a-f-]{36}$/i);
    expect(key1).not.toBe(key2);
  });

  it("rejects an invalid purpose", async () => {
    const code = await cli.cmdSendOtp(["alice@example.com", "--purpose", "nope"]);
    expect(code).toBe(1);
    expect(lastFetch).toBeNull();
  });
});

// ---- verify-otp -----------------------------------------------------------------

describe("verify-otp", () => {
  // EXPLICITLY CORRECTED (STRICT-RECHECK ITEM 25): the CLI used to OMIT
  // purpose when --purpose was not given, silently relying on the server's
  // implicit default. The body now ALWAYS carries the purpose explicitly
  // (default signup — the same default send-otp uses), so verification is
  // deterministic on both ends and a login/reset OTP verified without
  // --purpose fails with an actionable hint instead of a bare not_found.
  it("forwards email + code with the EXPLICIT default purpose signup (no server-side implicit default)", async () => {
    await cli.cmdLogin(["mg_live_testkey_1234567890"]);
    const code = await cli.cmdVerifyOtp(["alice@example.com", "123456"]);
    expect(code).toBe(0);
    expect(JSON.parse(lastFetch.init.body)).toEqual({ email: "alice@example.com", code: "123456", purpose: "signup" });
  });

  it("forwards --purpose when given (required for login|reset OTPs)", async () => {
    await cli.cmdLogin(["mg_live_testkey_1234567890"]);
    const code = await cli.cmdVerifyOtp(["alice@example.com", "123456", "--purpose", "login"]);
    expect(code).toBe(0);
    expect(JSON.parse(lastFetch.init.body)).toEqual({
      email: "alice@example.com",
      code: "123456",
      purpose: "login",
    });
  });

  it("supports the --purpose= form and rejects invalid values", async () => {
    await cli.cmdLogin(["mg_live_testkey_1234567890"]);
    await cli.cmdVerifyOtp(["alice@example.com", "123456", "--purpose=reset"]);
    expect(JSON.parse(lastFetch.init.body).purpose).toBe("reset");

    const code = await cli.cmdVerifyOtp(["alice@example.com", "123456", "--purpose", "nope"]);
    expect(code).toBe(1);
  });

  it("sends NO Idempotency-Key on verify (not a send flow)", async () => {
    await cli.cmdLogin(["mg_live_testkey_1234567890"]);
    await cli.cmdVerifyOtp(["alice@example.com", "123456"]);
    expect(headersOf(lastFetch.init)["Idempotency-Key"]).toBeUndefined();
  });
});

// ---- send-message ----------------------------------------------------------------

describe("send-message", () => {
  it("forwards to + template_slug + variables + Idempotency-Key", async () => {
    await cli.cmdLogin(["mg_live_testkey_1234567890"]);
    const code = await cli.cmdSendMessage([
      "alice@example.com",
      "welcome",
      "--var", "name=Alice",
      "--var", "plan=pro",
      "--idempotency-key", "order-123",
    ]);
    expect(code).toBe(0);
    expect(lastFetch.url).toBe("https://nixify.ir/api/v1/messages/send");
    expect(JSON.parse(lastFetch.init.body)).toEqual({
      to: "alice@example.com",
      template_slug: "welcome",
      variables: { name: "Alice", plan: "pro" },
    });
    expect(headersOf(lastFetch.init)["Idempotency-Key"]).toBe("order-123");
  });

  it("requires to + template slug", async () => {
    const code = await cli.cmdSendMessage(["only-email"]);
    expect(code).toBe(1);
    expect(lastFetch).toBeNull();
  });

  it("rejects malformed --var values", async () => {
    const code = await cli.cmdSendMessage(["a@example.com", "welcome", "--var", "novalue"]);
    expect(code).toBe(1);
    expect(lastFetch).toBeNull();
  });

  it("falls back to env key then UUID for the required header", async () => {
    await cli.cmdLogin(["mg_live_testkey_1234567890"]);
    process.env.NIXIFY_IDEMPOTENCY_KEY = "env-key-3";
    await cli.cmdSendMessage(["alice@example.com", "welcome"]);
    expect(headersOf(lastFetch.init)["Idempotency-Key"]).toBe("env-key-3");

    delete process.env.NIXIFY_IDEMPOTENCY_KEY;
    await cli.cmdSendMessage(["alice@example.com", "welcome"]);
    expect(headersOf(lastFetch.init)["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/i);
  });
});

// ---- Error surface ----------------------------------------------------------------

describe("API error surface", () => {
  it("surfaces the server error message + code and exits 1", async () => {
    await cli.cmdLogin(["mg_live_testkey_1234567890"]);
    stubFetch(async () => ({
      ok: false,
      status: 402,
      headers: new Map([["content-type", "application/json"]]),
      json: async () => ({ error: { code: "quota_exhausted", message: "Monthly quota exceeded." } }),
    }));
    const code = await cli.cmdSendOtp(["alice@example.com"]);
    expect(code).toBe(1);
  });
});

// ---- deep-audit M-SC-5 — argv key exposure + muted prompt -------------------

/** Capture everything written to stderr while fn() runs. */
function captureStderr(fn) {
  const orig = process.stderr.write;
  let out = "";
  process.stderr.write = (c) => {
    out += String(c);
    return true;
  };
  try {
    return { result: fn(), out };
  } finally {
    process.stderr.write = orig;
  }
}

/** Capture everything written to stdout while fn() runs. */
function captureStdout(fn) {
  const orig = process.stdout.write;
  let out = "";
  process.stdout.write = (c) => {
    out += String(c);
    return true;
  };
  try {
    return { result: fn(), out };
  } finally {
    process.stdout.write = orig;
  }
}

// RE-AUDIT round 2 — async variants: login verification is async, so the
// writers must stay swapped until the promise settles (the sync variants
// restore in `finally` before any awaited write lands).
async function captureStderrAsync(fn) {
  const orig = process.stderr.write;
  let out = "";
  process.stderr.write = (c) => {
    out += String(c);
    return true;
  };
  try {
    return { result: await fn(), out };
  } finally {
    process.stderr.write = orig;
  }
}

async function captureStdoutAsync(fn) {
  const orig = process.stdout.write;
  let out = "";
  process.stdout.write = (c) => {
    out += String(c);
    return true;
  };
  try {
    return { result: await fn(), out };
  } finally {
    process.stdout.write = orig;
  }
}

/**
 * Swap process.stdin for a fake stream (vitest exposes stdin as a getter-only
 * property, so plain assignment throws — defineProperty works and restores the
 * original descriptor). Returns a restore() function.
 */
function swapStdin(fake) {
  const origDesc = Object.getOwnPropertyDescriptor(process, "stdin");
  Object.defineProperty(process, "stdin", {
    value: fake,
    configurable: true,
    writable: true,
    enumerable: !!origDesc && !!origDesc.enumerable,
  });
  return () => Object.defineProperty(process, "stdin", origDesc);
}

describe("M-SC-5 — argv key exposure + muted (hidden-input) prompt", () => {
  const ARGV_KEY = "mg_live_argv_secret_DO_NOT_ECHO_0123456789";

  // RE-AUDIT round 2: login now VERIFIES the key over the wire before saving
  // (the stubbed fetch answers 200), so the flow is async end to end.
  it("login via argv prints a WARNING to stderr and NEVER echoes the key (still saves it)", async () => {
    const cap = await captureStdoutAsync(() => captureStderrAsync(() => cli.cmdLogin([ARGV_KEY])));
    const stderrOut = cap.result.out;
    const stdoutOut = cap.out;

    // Backward compatible: the argv key is still accepted (after verification)
    // and saved.
    expect(cap.result.result).toBe(0);
    expect(cli.loadConfig().apiKey).toBe(ARGV_KEY);

    // The warning is on stderr and points at safer alternatives.
    expect(stderrOut).toMatch(/Warning: the API key was passed as a command-line argument/);
    expect(stderrOut).toMatch(/ps/);
    expect(stderrOut).toMatch(/shell history/);
    expect(stderrOut).toMatch(/NIXIFY_API_KEY/);

    // The key itself is NEVER echoed anywhere.
    expect(stderrOut + stdoutOut).not.toContain(ARGV_KEY);
  });

  it("promptMuted non-TTY fallback returns the entered value (no local echo)", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let out = "";
    output.on("data", (c) => {
      out += c.toString("utf8");
    });

    const p = cli.promptMuted("Enter key: ", { input, output });
    input.write("mg_test_typed_secret\n");
    await expect(p).resolves.toBe("mg_test_typed_secret");

    // The question is shown; neither the value nor asterisks are echoed.
    expect(out).toContain("Enter key:");
    expect(out).not.toContain("*");
    expect(out).not.toContain("mg_test_typed_secret");
  });

  it("promptMuted TTY raw mode echoes ONLY asterisks; backspace works; Enter submits", async () => {
    const input = new PassThrough();
    Object.defineProperty(input, "isTTY", { value: true });
    const rawModes = [];
    input.setRawMode = (m) => rawModes.push(m);
    const output = new PassThrough();
    let out = "";
    output.on("data", (c) => {
      out += c.toString("utf8");
    });

    const p = cli.promptMuted("Enter key: ", { input, output });
    input.write("abc"); // *** echoed
    input.write("\u007f"); // backspace erases "c"
    input.write("d\r"); // "d" echoed as *, then Enter submits
    await expect(p).resolves.toBe("abd");

    expect(out).toContain("Enter key:");
    expect(out).toContain("***"); // asterisks only…
    expect(out).toContain("\b \b"); // …backspace erases the asterisk…
    expect(out).not.toContain("abd"); // …the value itself is NEVER echoed.
    expect(rawModes).toEqual([true, false]); // raw mode entered and restored
  });

  it("promptMuted TTY raw mode Ctrl-C resolves null (cancelled, no value leaked)", async () => {
    const input = new PassThrough();
    Object.defineProperty(input, "isTTY", { value: true });
    input.setRawMode = () => {};
    const output = new PassThrough();
    let out = "";
    output.on("data", (c) => {
      out += c.toString("utf8");
    });

    const p = cli.promptMuted("Enter key: ", { input, output });
    input.write("ab\u0003"); // a, b, Ctrl-C
    await expect(p).resolves.toBeNull();
    expect(out).toContain("**");
    expect(out).not.toContain("ab\r");
  });

  it("login with NO argv key prompts with the muted prompt and saves it (no argv warning)", async () => {
    const fakeStdin = new PassThrough();
    const restoreStdin = swapStdin(fakeStdin);
    const origErr = process.stderr.write;
    const origOut = process.stdout.write;
    let stderrOut = "";
    let stdoutOut = "";
    process.stderr.write = (c) => {
      stderrOut += String(c);
      return true;
    };
    process.stdout.write = (c) => {
      stdoutOut += String(c);
      return true;
    };
    try {
      // cmdLogin([]) returns a Promise in the interactive branch.
      const p = cli.cmdLogin([]);
      fakeStdin.write("mg_live_prompted_key_9876543210\n");
      const code = await p;
      expect(code).toBe(0);
      expect(cli.loadConfig().apiKey).toBe("mg_live_prompted_key_9876543210");
      // No argv warning (the key never touched argv)…
      expect(stderrOut).not.toMatch(/Warning: the API key was passed as a command-line argument/);
      // …and the key is never echoed anywhere.
      expect(stderrOut + stdoutOut).not.toContain("mg_live_prompted_key_9876543210");
    } finally {
      process.stderr.write = origErr;
      process.stdout.write = origOut;
      restoreStdin();
    }
  });

  it("login with NO argv key and empty input aborts with a clear error (exit 1)", async () => {
    const fakeStdin = new PassThrough();
    const restoreStdin = swapStdin(fakeStdin);
    const origErr = process.stderr.write;
    let stderrOut = "";
    process.stderr.write = (c) => {
      stderrOut += String(c);
      return true;
    };
    try {
      const p = cli.cmdLogin([]);
      fakeStdin.write("\n");
      const code = await p;
      expect(code).toBe(1);
      expect(stderrOut).toMatch(/No API key provided/);
      expect(cli.loadConfig()).toBe(null); // nothing saved
    } finally {
      process.stderr.write = origErr;
      restoreStdin();
    }
  });

  it("init prompts for the key with the muted prompt and stores key + baseUrl", async () => {
    const fakeStdin = new PassThrough();
    const restoreStdin = swapStdin(fakeStdin);
    try {
      const p = cli.cmdInit();
      fakeStdin.write("mg_live_init_key_5555555555\n");
      await new Promise((r) => setTimeout(r, 25));
      fakeStdin.write("https://api.nixify.ir\n");
      const code = await p;
      expect(code).toBe(0);
      const cfg = cli.loadConfig();
      expect(cfg.apiKey).toBe("mg_live_init_key_5555555555");
      expect(cfg.baseUrl).toBe("https://api.nixify.ir");
    } finally {
      restoreStdin();
    }
  });
});

// ---- deep-audit M-SC-6 — config file symlink safety ---------------------------

/** Create a planted-symlink setup: realTarget <- symlink at the config file. */
function plantConfigSymlink() {
  const realDir = fs.mkdtempSync(path.join(os.tmpdir(), "nixify-real-target-"));
  const realFile = path.join(realDir, "config.json");
  fs.writeFileSync(realFile, JSON.stringify({ apiKey: "mg_live_original" }));
  fs.mkdirSync(path.dirname(cli.getConfigFile()), { recursive: true });
  fs.symlinkSync(realFile, cli.getConfigFile());
  return { realDir, realFile };
}

describe("M-SC-6 — config file symlink safety + 0o600 tightening", () => {
  it("saveConfig REFUSES to write through a symlinked config.json (no write, clear error)", () => {
    const { realFile } = plantConfigSymlink();
    const original = fs.readFileSync(realFile, "utf-8");

    let threw = null;
    try {
      cli.saveConfig({ apiKey: "mg_live_new_key_1234567890", baseUrl: "https://nixify.ir" });
    } catch (e) {
      threw = e;
    }
    expect(threw).toBeTruthy();
    expect(threw.message).toMatch(/symlink/);

    // Nothing was written through the symlink — the target is untouched.
    expect(fs.readFileSync(realFile, "utf-8")).toBe(original);
    expect(fs.lstatSync(cli.getConfigFile()).isSymbolicLink()).toBe(true);
  });

  it("cmdLogin exits 1 with a clear error when the config file is a planted symlink", async () => {
    plantConfigSymlink();
    const cap = await captureStderrAsync(() => cli.cmdLogin(["mg_live_testkey_1234567890"]));
    expect(cap.result).toBe(1);
    expect(cap.out).toMatch(/symlink/);
    // Still nothing persisted through the link.
    expect(cli.loadConfig()).toBe(null);
  });

  it("saveConfig REFUSES when the .nixify directory itself is a symlink", () => {
    const realDir = fs.mkdtempSync(path.join(os.tmpdir(), "nixify-real-dir-"));
    fs.symlinkSync(realDir, cli.getConfigDir());

    let threw = null;
    try {
      cli.saveConfig({ apiKey: "mg_live_new_key_1234567890", baseUrl: "https://nixify.ir" });
    } catch (e) {
      threw = e;
    }
    expect(threw).toBeTruthy();
    expect(threw.message).toMatch(/symlink/);
    expect(fs.readdirSync(realDir)).toEqual([]); // nothing written through the link
  });

  it("loadConfig REFUSES to read through a symlinked config.json (clear error, returns null)", () => {
    plantConfigSymlink();

    const cap = captureStderr(() => cli.loadConfig());
    expect(cap.result).toBe(null); // the config is not trusted / not read
    expect(cap.out).toMatch(/symlink/);
    expect(cap.out).toMatch(/read/);
  });

  it("save over a pre-existing 0o644 config file tightens the mode to 0o600", () => {
    fs.mkdirSync(cli.getConfigDir(), { recursive: true });
    fs.writeFileSync(cli.getConfigFile(), JSON.stringify({ apiKey: "old" }), { mode: 0o644 });
    fs.chmodSync(cli.getConfigFile(), 0o644); // force the loose mode regardless of umask
    expect(fs.statSync(cli.getConfigFile()).mode & 0o777).toBe(0o644);

    cli.saveConfig({ apiKey: "mg_test_mode_fix_1234567890", baseUrl: "https://nixify.ir" });

    expect(fs.statSync(cli.getConfigFile()).mode & 0o777).toBe(0o600);
    expect(cli.loadConfig().apiKey).toBe("mg_test_mode_fix_1234567890");
  });

  it("a fresh save still lands on 0o600 and normal (non-symlink) paths keep working", async () => {
    const code = await cli.cmdLogin(["mg_live_testkey_1234567890"]);
    expect(code).toBe(0);
    expect(fs.statSync(cli.getConfigFile()).mode & 0o777).toBe(0o600);
    const cfg = cli.loadConfig();
    expect(cfg.apiKey).toBe("mg_live_testkey_1234567890");
    expect(cfg.baseUrl).toBe("https://nixify.ir");
  });
});

// ---- Re-audit B-1.1: 2xx WITHOUT a valid JSON body is a FAILURE --------------

describe("re-audit B-1.1 — 2xx non-JSON / unparseable body never resolves as success", () => {
  afterEach(() => stubFetch());

  it("HTTP 200 with an HTML body (wrong content-type) throws, never exits 0", async () => {
    stubFetch(() => ({
      ok: true,
      status: 200,
      headers: new Map([["content-type", "text/html"]]),
      json: async () => { throw new Error("not json"); },
    }));
    let code = 0;
    try {
      code = await cli.cmdSendOtp(["alice@example.com"]);
    } catch (e) {
      code = 1;
      expect(String(e.message)).toMatch(/Invalid response|not json/i);
    }
    expect(code).not.toBe(0);
  });

  it("HTTP 200 with unparseable JSON exits NON-ZERO (mirrors the SDK M-SC-2 contract)", async () => {
    stubFetch(() => ({
      ok: true,
      status: 200,
      headers: new Map([["content-type", "application/json"]]),
      json: async () => { throw new Error("bad json"); },
    }));
    const code = await cli.cmdSendOtp(["alice@example.com"]);
    expect(code).not.toBe(0); // command wrappers surface errors as exit codes
  });
});

// ─── RE-AUDIT round 2: login VERIFIES the key; surplus positionals rejected ───

describe("round 2 — login verification + positional strictness", () => {
  it("a key REJECTED by the server (401) is NOT saved (pre-fix: saved blind)", async () => {
    stubFetch(async () => ({
      ok: false,
      status: 401,
      headers: new Map([["content-type", "application/json"]]),
      json: async () => ({ error: { code: "unauthorized", message: "Invalid API key." } }),
    }));
    const cap = await captureStdoutAsync(() => captureStderrAsync(() => cli.cmdLogin(["mg_live_bogus_key_1234567890"])));
    expect(cap.result.result).toBe(1);
    expect(cap.result.out).toMatch(/401|rejected/i);
    expect(cap.result.out).toMatch(/NOT saved/i);
    expect(cli.loadConfig()).toBe(null); // nothing persisted
  });

  it("a NETWORK failure during verification is not saved either", async () => {
    stubFetch(async () => {
      throw new Error("ECONNREFUSED");
    });
    const cap = await captureStdoutAsync(() => captureStderrAsync(() => cli.cmdLogin(["mg_live_x_key_1234567890"])));
    expect(cap.result.result).toBe(1);
    expect(cap.result.out).toMatch(/Could not reach the Nixify API/i);
    expect(cli.loadConfig()).toBe(null);
  });

  it("verification uses a cheap authenticated GET (contacts list, no OTP sent)", async () => {
    let seen = null;
    stubFetch(async (url, init) => {
      seen = { url, method: init && init.method, body: init && init.body, init };
      return {
        ok: true,
        status: 200,
        headers: new Map([["content-type", "application/json"]]),
        json: async () => ({ contacts: [] }),
      };
    });
    await cli.cmdLogin(["mg_live_testkey_1234567890"]);
    expect(seen.method).toBe("GET");
    expect(String(seen.url)).toMatch(/\/api\/v1\/contacts\?limit=1$/);
    expect(seen.body).toBeUndefined(); // GET has no body — nothing was sent
    expect(headersOf(seen.init)["Authorization"]).toBe("Bearer mg_live_testkey_1234567890");
  });

  it("send-otp rejects a SURPLUS positional argument (pre-fix: silently ignored)", async () => {
    await cli.cmdLogin(["mg_live_testkey_1234567890"]);
    const code = await cli.cmdSendOtp(["a@b.com", "junk"]);
    expect(code).toBe(1);
    // Nothing was sent to the API.
    expect(lastFetch.url).not.toMatch(/otp\/send/);
  });

  it("verify-otp rejects surplus positionals beyond email+code", async () => {
    await cli.cmdLogin(["mg_live_testkey_1234567890"]);
    const code = await cli.cmdVerifyOtp(["a@b.com", "123456", "junk"]);
    expect(code).toBe(1);
  });

  it("send-message rejects surplus positionals beyond to+template", async () => {
    await cli.cmdLogin(["mg_live_testkey_1234567890"]);
    const code = await cli.cmdSendMessage(["a@b.com", "welcome", "junk"]);
    expect(code).toBe(1);
  });

  it("flag VALUES are not miscounted as positionals (send-otp with purpose+idempotency passes)", async () => {
    await cli.cmdLogin(["mg_live_testkey_1234567890"]);
    const code = await cli.cmdSendOtp(["a@b.com", "--purpose", "login", "--idempotency-key", "k"]);
    expect(code).toBe(0);
  });
});
