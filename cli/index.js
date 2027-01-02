#!/usr/bin/env node
/**
 * @nixify/cli — Official Nixify CLI tool.
 *
 * No external dependencies. Uses only Node built-ins (fs, path, os, readline,
 * fetch). Designed for Node 18+ and Bun.
 *
 * Commands:
 *   nixify version                                                Print the version.
 *   nixify login [<api-key>]                                      Save the API key locally. With no
 *                                                                  argument the key is prompted with
 *                                                                  HIDDEN input; passing it as an argv
 *                                                                  value works but prints a warning
 *                                                                  (argv is visible in `ps`/history).
 *   nixify logout                                                 Delete the local config.
 *   nixify config                                                 Print current config (redacted).
 *   nixify config set baseUrl <url>                               Set the base URL.
 *   nixify send-otp <email> [--purpose signup|login|reset]        Send an OTP.
 *   nixify verify-otp <email> <code> [--purpose signup|login|reset]  Verify an OTP.
 *   nixify send-message <to> <template-slug> [--var k=v]...       Send a transactional email.
 *   nixify init                                                   Interactive setup.
 *   nixify help                                                   Show usage.
 *
 * Idempotency-Key (send flows):
 *   Resolution order: --idempotency-key <key> flag > NIXIFY_IDEMPOTENCY_KEY
 *   env var > a fresh UUID per call. The resolved key is forwarded to the API
 *   on every send. /api/v1/messages/send REQUIRES it (retries with the same
 *   key + same body replay the same message instead of double-sending); the
 *   OTP endpoints currently ignore it (documented product behavior) — the
 *   CLI still forwards it so server-side adoption needs no CLI change.
 *
 * Output format:
 *   - API responses → pretty-printed JSON to stdout.
 *   - Status messages → plain text to stdout.
 *   - Errors → plain text to stderr, exit code 1.
 */

"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const readline = require("readline");
const { randomUUID } = require("crypto");

const VERSION = "nixify-cli v1.1.0";
const DEFAULT_BASE_URL = "https://nixify.ir";

/**
 * STRICT-RECHECK ITEM 25 — validate a base URL BEFORE it is stored or used.
 * The API key travels in the Authorization header on every request, so a
 * plain-HTTP remote base URL would leak it. HTTP is allowed ONLY for local
 * development loops (localhost / 127.0.0.1). Non-URLs are rejected.
 */
function validateBaseUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, error: `Invalid URL: "${raw}"` };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    return { ok: false, error: `Unsupported protocol ${u.protocol} — use https://` };
  }
  if (u.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) {
    return { ok: false, error: "HTTP is only allowed for localhost (your API key would be sent in cleartext otherwise)." };
  }
  return { ok: true, url: u };
}

/**
 * STRICT-RECHECK ITEM 25 — resolve the API key. NIXIFY_API_KEY (key never
 * touches disk) takes precedence over the saved config.
 */
function resolveApiKey(cfg) {
  const env = process.env.NIXIFY_API_KEY;
  if (env && env.trim()) return env.trim();
  return cfg && cfg.apiKey ? cfg.apiKey : null;
}

/**
 * STRICT-RECHECK ITEM 25 — reject unknown --flags instead of silently
 * swallowing them (a typo like --purpsoe used to be ignored).
 */
const COMMAND_FLAGS = {
  "send-otp": ["--purpose", "--idempotency-key"],
  "verify-otp": ["--purpose"],
  "send-message": ["--var", "--idempotency-key"],
};

function assertNoUnknownFlags(command, args) {
  const allowed = COMMAND_FLAGS[command] || [];
  for (const a of args) {
    if (a.startsWith("--")) {
      const name = a.split("=")[0];
      if (!allowed.includes(name)) {
        process.stderr.write(`Unknown flag: ${name} (command: ${command})\n`);
        process.stderr.write(`Run 'nixify help' for usage.\n`);
        return false;
      }
    }
  }
  return true;
}

/**
 * RE-AUDIT round 2 — SURPLUS POSITIONAL GUARD. assertNoUnknownFlags only
 * checked `--flags`; extra POSITIONAL arguments (`send-otp a@b.com junk`)
 * were silently ignored — the user believed a send/verify happened with the
 * arguments they typed. Count the non-flag positionals left after removing
 * flags AND their consumed values; anything beyond `max` is a hard error.
 * Flags that consume a value are declared per command (the same names
 * COMMAND_FLAGS already allows).
 */
const FLAG_CONSUMES_VALUE = new Set([
  "--purpose",
  "--idempotency-key",
  "--var",
  "--key",
]);

function countPositionals(args) {
  let n = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      // `--flag=value` consumes only itself; `--flag value` consumes both.
      if (!a.includes("=") && FLAG_CONSUMES_VALUE.has(a.split("=")[0])) i++;
      continue;
    }
    n++;
  }
  return n;
}

function assertNoSurplusPositionals(command, args, max, usage) {
  const n = countPositionals(args);
  if (n > max) {
    const surplus = [];
    let seen = 0;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a.startsWith("--")) {
        if (!a.includes("=") && FLAG_CONSUMES_VALUE.has(a.split("=")[0])) i++;
        continue;
      }
      seen++;
      if (seen > max) surplus.push(a);
    }
    process.stderr.write(
      `Error: ${command} takes at most ${max} positional argument${max === 1 ? "" : "s"} — got ${n}${surplus.length ? ` (unexpected: ${surplus.join(", ")})` : ""}.\n${usage}\n`,
    );
    return false;
  }
  return true;
}

// NOTE: config paths are computed lazily via `getConfigDir()` / `getConfigFile()`
// so tests can point HOME at a temp dir between tests. They honor
// `process.env.HOME` at call-time, not at module-load time.
function getConfigDir() {
  return path.join(os.homedir(), ".nixify");
}
function getConfigFile() {
  return path.join(getConfigDir(), "config.json");
}

// ---- Config helpers ---------------------------------------------------------

/**
 * deep-audit M-SC-6 — refuse to touch the config through a symlink. lstat's
 * (they do NOT follow symlinks) the config FILE and every parent directory up
 * to (and including) the home dir root of the config path. A planted symlink
 * at any of those points could redirect where the API key is written (or feed
 * a forged config on read), so the CLI refuses instead of following it.
 *
 * @param {string} file    Absolute config file path.
 * @param {"read"|"write"} action  Used in the error message.
 * @throws {Error} descriptive error when a symlink (or unexpected lstat
 *   failure) is detected. A missing component is NOT an error (the write path
 *   creates the directory; the read path just means "no config yet").
 */
function assertConfigPathIsSafe(file, action) {
  const homeRoot = os.homedir();
  const lstatOrNull = (p) => {
    try {
      return fs.lstatSync(p);
    } catch (err) {
      if (err && err.code === "ENOENT") return null; // missing is fine
      throw err;
    }
  };
  // The config file itself must not be a symlink.
  const fileStat = lstatOrNull(file);
  if (fileStat && fileStat.isSymbolicLink()) {
    throw new Error(
      `Refusing to ${action} the config: "${file}" is a symlink. Remove the symlink first — a planted symlink could redirect your API key anywhere.`,
    );
  }
  // Every parent directory, up to the home dir root, must not be a symlink.
  let current = path.dirname(file);
  for (let guard = 0; guard < 128; guard++) {
    const dirStat = lstatOrNull(current);
    if (dirStat && dirStat.isSymbolicLink()) {
      throw new Error(
        `Refusing to ${action} the config: "${current}" is a symlink. Remove the symlink first — a planted symlink could redirect your API key anywhere.`,
      );
    }
    if (current === homeRoot || current === path.parse(current).root) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function loadConfig() {
  const file = getConfigFile();
  try {
    assertConfigPathIsSafe(file, "read");
  } catch (e) {
    process.stderr.write(`Error: ${e.message}\n`);
    return null;
  }
  try {
    const raw = fs.readFileSync(file, "utf-8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function saveConfig(cfg) {
  const dir = getConfigDir();
  const file = getConfigFile();
  // deep-audit M-SC-6 (a) — refuse (throw) BEFORE any write if the file or any
  // parent directory up to the home root is a symlink.
  assertConfigPathIsSafe(file, "write");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  // deep-audit M-SC-6 (b) — writeFileSync's `mode` only applies at file
  // CREATION, so a pre-existing 0o644 file kept its loose mode. chmod
  // explicitly to tighten it on every save.
  fs.chmodSync(file, 0o600);
}

function deleteConfig() {
  try {
    fs.unlinkSync(getConfigFile());
    return true;
  } catch {
    return false;
  }
}

/** Redact the API key, showing only the prefix (mg_live_XXXX…). */
function redactKey(key) {
  if (!key || typeof key !== "string") return "(none)";
  if (key.length <= 12) return key[0] + "…";
  return `${key.slice(0, 12)}… (${key.length - 12} chars hidden)`;
}

// ---- Idempotency-Key resolution ----------------------------------------------

/**
 * Resolve the Idempotency-Key for a send request.
 * Order: explicit --idempotency-key flag > NIXIFY_IDEMPOTENCY_KEY env var >
 * fresh UUID per call. Never returns null.
 */
function resolveIdempotencyKey(explicitKey) {
  if (explicitKey && typeof explicitKey === "string" && explicitKey.trim()) {
    return explicitKey.trim();
  }
  const envKey = process.env.NIXIFY_IDEMPOTENCY_KEY;
  if (envKey && envKey.trim()) {
    return envKey.trim();
  }
  return randomUUID();
}

// ---- Interactive prompts (deep-audit M-SC-5) ---------------------------------

/**
 * deep-audit M-SC-5 — muted (no-echo) prompt for secrets such as the API key.
 *
 * When input is a TTY: switch to raw mode, capture keystrokes one by one,
 * echo only asterisks (backspace supported), resolve on Enter / Ctrl-D, and
 * resolve `null` on Ctrl-C (cancelled). The typed value is NEVER echoed.
 *
 * When input is NOT a TTY (pipe / script / test): fall back to a plain
 * readline question — there is no local echo to suppress in that mode.
 * EOF resolves "" (never leaves the caller hanging).
 *
 * @param {string} question            Prompt text shown to the user.
 * @param {object} [opts]
 * @param {NodeJS.ReadableStream} [opts.input]   Default: process.stdin.
 * @param {NodeJS.WritableStream} [opts.output] Default: process.stdout.
 * @returns {Promise<string|null>} The entered value, or null on Ctrl-C.
 */
function promptMuted(question, opts = {}) {
  const input = opts.input || process.stdin;
  const output = opts.output || process.stdout;
  return new Promise((resolve) => {
    const useRawMode = Boolean(input.isTTY) && typeof input.setRawMode === "function";
    if (!useRawMode) {
      // Non-TTY fallback — plain readline question (no local echo to hide).
      const rl = readline.createInterface({ input, output });
      let settled = false;
      const settle = (answer) => {
        if (settled) return;
        settled = true;
        try { rl.close(); } catch { /* already closed */ }
        resolve(answer);
      };
      rl.question(question, (answer) => settle(answer));
      rl.on("close", () => settle("")); // EOF — never leave the caller hanging
      return;
    }

    // TTY path — raw mode, keystroke capture, asterisk echo only.
    input.setRawMode(true);
    input.resume();
    output.write(question);
    let value = "";
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      input.removeListener("data", onData);
      try { input.setRawMode(false); } catch { /* already restored */ }
      try { input.pause(); } catch { /* ignore */ }
      output.write("\n");
      resolve(val);
    };
    const onData = (chunk) => {
      const s = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      for (const ch of s) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          finish(value); // Enter / Ctrl-D — submit
          return;
        }
        if (ch === "\u0003") {
          finish(null); // Ctrl-C — cancelled
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          // Backspace — remove the last char and erase its asterisk.
          if (value.length > 0) {
            value = value.slice(0, -1);
            output.write("\b \b");
          }
          continue;
        }
        if (ch >= " ") {
          // Printable character — record it, echo only an asterisk.
          value += ch;
          output.write("*");
        }
      }
    };
    input.on("data", onData);
  });
}

/** Plain (echoing) question — for non-secret input such as the base URL. */
function promptQuestion(question, opts = {}) {
  const input = opts.input || process.stdin;
  const output = opts.output || process.stdout;
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input, output });
    let settled = false;
    const settle = (answer) => {
      if (settled) return;
      settled = true;
      try { rl.close(); } catch { /* already closed */ }
      resolve(answer);
    };
    rl.question(question, (answer) => settle(answer));
    rl.on("close", () => settle(""));
  });
}

// ---- API helpers ------------------------------------------------------------

/**
 * Make a v1 API request. Throws an Error with a useful message on any failure.
 * Returns the parsed JSON body on success.
 */
async function apiRequest(cfg, method, urlPath, body, opts = {}) {
  const apiKey = resolveApiKey(cfg);
  if (!apiKey) {
    throw new Error("Not logged in. Run `nixify login <api-key>` or `nixify init` first (or set NIXIFY_API_KEY).");
  }
  const rawBase = (cfg && cfg.baseUrl) || DEFAULT_BASE_URL;
  const baseCheck = validateBaseUrl(rawBase);
  if (!baseCheck.ok) {
    throw new Error(`Configured base URL is invalid: ${baseCheck.error} (configured: ${rawBase})`);
  }
  const baseUrl = rawBase.replace(/\/$/, "");
  const url = baseUrl + urlPath;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": "@nixify/cli/1.1.0",
    };
    if (opts.idempotencyKey) {
      headers["Idempotency-Key"] = opts.idempotencyKey;
    }
    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const contentType = res.headers.get("content-type") || "";
    let json = null;
    if (contentType.includes("application/json")) {
      try { json = await res.json(); } catch { json = null; }
    }
    if (!res.ok) {
      const errShape = (json && json.error) || {};
      const requestId = res.headers.get("X-Request-Id") || (json && json.request_id) || null;
      const msg = errShape.message || `HTTP ${res.status}`;
      const code = errShape.code ? ` [${errShape.code}]` : "";
      const reqPart = requestId ? ` (request_id: ${requestId})` : "";
      throw new Error(`${msg}${code}${reqPart}`);
    }
    // Re-audit B-1.1 — 2xx WITHOUT a valid JSON body is a FAILURE, not an
    // empty success. A 200 with an HTML body (captive portal, proxy
    // interstitial, wrong content-type) or unparseable JSON used to resolve
    // as `{}` with exit code 0 — a script would treat the operation as done
    // when nothing happened. Mirrors the SDK's M-SC-2 invalid_response
    // contract (sdk/nodejs/index.js).
    if (json === null) {
      throw new Error(
        `Invalid response from the Nixify API: HTTP ${res.status} without a valid JSON body`,
      );
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

// ---- Argument parsing helpers ------------------------------------------------

/** Parse `--purpose <value>` / `--purpose=<value>` from an args list. */
function parsePurposeArg(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--purpose" && args[i + 1]) {
      return args[i + 1];
    }
    if (args[i].startsWith("--purpose=")) {
      return args[i].slice("--purpose=".length);
    }
  }
  return null;
}

/** Parse `--idempotency-key <key>` / `--idempotency-key=<key>` from an args list. */
function parseIdempotencyKeyArg(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--idempotency-key" && args[i + 1]) {
      return args[i + 1];
    }
    if (args[i].startsWith("--idempotency-key=")) {
      return args[i].slice("--idempotency-key=".length);
    }
  }
  return null;
}

/** Parse repeated `--var key=value` / `--var=key=value` into an object. */
function parseVarArgs(args) {
  const variables = {};
  for (let i = 0; i < args.length; i++) {
    let raw = null;
    if (args[i] === "--var" && args[i + 1]) {
      raw = args[i + 1];
      i++;
    } else if (args[i].startsWith("--var=")) {
      raw = args[i].slice("--var=".length);
    }
    if (raw === null) continue;
    const eq = raw.indexOf("=");
    if (eq <= 0) {
      throw new Error(`Invalid --var value: "${raw}" (expected key=value)`);
    }
    variables[raw.slice(0, eq)] = raw.slice(eq + 1);
  }
  return variables;
}

const VALID_PURPOSES = ["signup", "login", "reset"];

// ---- Command handlers -------------------------------------------------------

function cmdVersion() {
  process.stdout.write(VERSION + "\n");
  return 0;
}

/**
 * deep-audit M-SC-5 — `nixify login <api-key>` puts the key in argv, where it
 * is visible to every process on the machine (`ps`) and preserved in shell
 * history. Behavior:
 *   - key via argv: STILL ACCEPTED (backward compat), but a warning is
 *     printed to STDERR recommending NIXIFY_API_KEY or the hidden-input
 *     prompt. The key itself is NEVER echoed anywhere.
 *   - no key on argv: prompt for it with the muted (no-echo) prompt. This
 *     branch returns a Promise; the argv branch stays synchronous.
 */
function cmdLogin(args) {
  const apiKey = args && args[0];
  if (!apiKey) {
    return promptMuted("Enter your Nixify API key (mg_live_* or mg_test_*) — input hidden: ").then((answered) => {
      const key = (answered || "").trim();
      if (!key) {
        process.stderr.write("No API key provided. Aborting.\n");
        return 1;
      }
      return persistLogin(key);
    });
  }
  process.stderr.write(
    "Warning: the API key was passed as a command-line argument — it is visible to other processes (ps) and stored in your shell history.\n" +
      "Prefer the NIXIFY_API_KEY environment variable, or run `nixify login` with no argument / `nixify init` for a hidden-input prompt.\n",
  );
  return persistLogin(apiKey);
}

/**
 * RE-AUDIT round 2 — LOGIN VERIFIES THE KEY. The pre-fix persistLogin saved
 * whatever string it was handed WITHOUT any API call, so a typo'd/revoked key
 * looked "Logged in" and every later command failed with a confusing 401 far
 * from the mistake. Verification is a cheap authenticated GET (paginated
 * contacts list, limit 1 — read scope, zero side effects, works for both
 * full and read_only keys); only a verified key is persisted.
 */
async function verifyApiKeyWithServer(apiKey, baseUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/api/v1/contacts?limit=1`, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    if (res.status === 200 || res.status === 201) return { ok: true };
    if (res.status === 401) return { ok: false, error: "The API key was rejected by the server (401 unauthorized)." };
    if (res.status === 403) return { ok: false, error: "The API key is valid but lacks access (403 — revoked, wrong environment, or scope-denied)." };
    return { ok: false, error: `Unexpected server response during login verification: HTTP ${res.status}.` };
  } catch (e) {
    if (e && (e.name === "AbortError" || /abort/i.test(String(e.message || "")))) {
      return { ok: false, error: "Login verification timed out after 15s — check your network or the configured base URL." };
    }
    return { ok: false, error: `Could not reach the Nixify API to verify the key: ${e && e.message ? e.message : "network error"}` };
  } finally {
    clearTimeout(timer);
  }
}

/** Shared login persistence: VERIFY, then save, report, return the exit code. */
async function persistLogin(apiKey) {
  const existing = loadConfig() || {};
  const baseUrl = existing.baseUrl || DEFAULT_BASE_URL;
  process.stderr.write("Verifying the API key with the server...\n");
  const check = await verifyApiKeyWithServer(apiKey, baseUrl);
  if (!check.ok) {
    // The key was NOT saved — a failed login must not leave a broken key on
    // disk masquerading as a working session.
    process.stderr.write(`Error: ${check.error}\n`);
    process.stderr.write("The key was NOT saved.\n");
    return 1;
  }
  try {
    saveConfig({ apiKey, baseUrl });
  } catch (e) {
    // deep-audit M-SC-6 — refused write (e.g. planted symlink): clear error,
    // nothing was written.
    process.stderr.write(`Error: ${e.message}\n`);
    return 1;
  }
  process.stdout.write(`Logged in. API key verified and saved to ${getConfigFile()}\n`);
  process.stdout.write(`Try: nixify send-otp user@example.com\n`);
  return 0;
}

function cmdLogout() {
  const removed = deleteConfig();
  if (removed) {
    process.stdout.write("Logged out. Config file removed.\n");
  } else {
    process.stdout.write("Not logged in (no config file to remove).\n");
  }
  return 0;
}

function cmdConfig(args) {
  // nixify config set baseUrl <url>
  if (args[0] === "set" && args[1] === "baseUrl") {
    const url = args[2];
    if (!url) {
      process.stderr.write("Usage: nixify config set baseUrl <url>\n");
      return 1;
    }
    const check = validateBaseUrl(url);
    if (!check.ok) {
      process.stderr.write(`Error: ${check.error}\n`);
      return 1;
    }
    const cfg = loadConfig() || { apiKey: null };
    cfg.baseUrl = url;
    try {
      saveConfig(cfg);
    } catch (e) {
      // deep-audit M-SC-6 — refused write (e.g. planted symlink).
      process.stderr.write(`Error: ${e.message}\n`);
      return 1;
    }
    process.stdout.write(`Base URL set to: ${url}\n`);
    return 0;
  }
  if (args[0] === "set") {
    process.stderr.write(`Unknown config key: ${args[1] || "(none)"}\n`);
    process.stderr.write(`Only "baseUrl" is supported.\n`);
    return 1;
  }

  // nixify config — print the current config.
  const cfg = loadConfig();
  if (!cfg || !cfg.apiKey) {
    process.stdout.write("Not logged in\n");
    return 0;
  }
  process.stdout.write(JSON.stringify({
    apiKey: redactKey(cfg.apiKey),
    baseUrl: cfg.baseUrl || DEFAULT_BASE_URL,
    configPath: getConfigFile(),
  }, null, 2) + "\n");
  return 0;
}

async function cmdSendOtp(args) {
  const email = args[0];
  if (!email) {
    process.stderr.write("Usage: nixify send-otp <email> [--purpose signup|login|reset] [--idempotency-key <key>]\n");
    return 1;
  }
  if (!assertNoUnknownFlags("send-otp", args)) return 1;
  if (!assertNoSurplusPositionals("send-otp", args, 1, "Usage: nixify send-otp <email> [--purpose signup|login|reset] [--idempotency-key <key>]")) return 1;
  const purpose = parsePurposeArg(args) || "signup";
  if (!VALID_PURPOSES.includes(purpose)) {
    process.stderr.write(`Invalid purpose: ${purpose}. Must be one of: signup, login, reset.\n`);
    return 1;
  }
  const idempotencyKey = resolveIdempotencyKey(parseIdempotencyKeyArg(args));

  const cfg = loadConfig();
  try {
    const result = await apiRequest(cfg, "POST", "/api/v1/otp/send", { email, purpose }, { idempotencyKey });
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return 0;
  } catch (e) {
    process.stderr.write(`Error: ${e.message}\n`);
    return 1;
  }
}

async function cmdVerifyOtp(args) {
  const email = args[0];
  const code = args[1];
  if (!email || !code) {
    process.stderr.write("Usage: nixify verify-otp <email> <code> [--purpose signup|login|reset]\n");
    return 1;
  }
  if (!assertNoUnknownFlags("verify-otp", args)) return 1;
  if (!assertNoSurplusPositionals("verify-otp", args, 2, "Usage: nixify verify-otp <email> <code> [--purpose signup|login|reset]")) return 1;
  // STRICT-RECHECK ITEM 25 — the purpose is sent EXPLICITLY (default signup,
  // the same default as send-otp). Verification matches (targetEmail,
  // purpose): sending it explicitly keeps the default deterministic on both
  // ends instead of relying on the server-side implicit default, and a
  // login/reset OTP verified WITHOUT --purpose now fails with an actionable
  // hint instead of a bare not_found.
  const purpose = parsePurposeArg(args) || "signup";
  if (!VALID_PURPOSES.includes(purpose)) {
    process.stderr.write(`Invalid purpose: ${purpose}. Must be one of: signup, login, reset.\n`);
    return 1;
  }
  const body = { email, code, purpose };

  const cfg = loadConfig();
  try {
    const result = await apiRequest(cfg, "POST", "/api/v1/otp/verify", body);
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return 0;
  } catch (e) {
    process.stderr.write(`Error: ${e.message}\n`);
    return 1;
  }
}

async function cmdSendMessage(args) {
  const to = args[0];
  const templateSlug = args[1];
  if (!to || !templateSlug) {
    process.stderr.write("Usage: nixify send-message <to> <template-slug> [--var key=value]... [--idempotency-key <key>]\n");
    return 1;
  }
  if (!assertNoUnknownFlags("send-message", args)) return 1;
  if (!assertNoSurplusPositionals("send-message", args, 2, "Usage: nixify send-message <to> <template-slug> [--var key=value]... [--idempotency-key <key>]")) return 1;
  let variables;
  try {
    variables = parseVarArgs(args.slice(2));
  } catch (e) {
    process.stderr.write(`Error: ${e.message}\n`);
    return 1;
  }
  // /api/v1/messages/send REQUIRES the Idempotency-Key header — resolve it from
  // the flag / NIXIFY_IDEMPOTENCY_KEY env / a fresh UUID per call.
  const idempotencyKey = resolveIdempotencyKey(parseIdempotencyKeyArg(args));

  const cfg = loadConfig();
  try {
    const result = await apiRequest(
      cfg,
      "POST",
      "/api/v1/messages/send",
      { to, template_slug: templateSlug, variables },
      { idempotencyKey },
    );
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return 0;
  } catch (e) {
    process.stderr.write(`Error: ${e.message}\n`);
    return 1;
  }
}

async function cmdInit() {
  // deep-audit M-SC-5 — the API key is captured with a muted (no-echo)
  // prompt; it is never echoed by the CLI and never taken from argv.
  const apiKey = await promptMuted("Enter your Nixify API key (mg_live_* or mg_test_*) — input hidden: ");
  const key = (apiKey || "").trim();
  if (!key) {
    process.stderr.write("No API key provided. Aborting.\n");
    return 1;
  }
  const baseUrlInput = await promptQuestion(`Base URL (default: ${DEFAULT_BASE_URL}): `);
  const baseUrl = (baseUrlInput || "").trim() || DEFAULT_BASE_URL;
  const check = validateBaseUrl(baseUrl);
  if (!check.ok) {
    process.stderr.write(`Error: ${check.error}\n`);
    return 1;
  }
  try {
    saveConfig({ apiKey: key, baseUrl });
  } catch (e) {
    // deep-audit M-SC-6 — refused write (e.g. planted symlink).
    process.stderr.write(`Error: ${e.message}\n`);
    return 1;
  }
  process.stdout.write("\nConfigured!\n");
  process.stdout.write(`Try: nixify send-otp user@example.com\n`);
  return 0;
}

function cmdHelp() {
  const usage = `Usage: nixify <command> [args]

Commands:
  version                                    Print the CLI version.
  login [<api-key>]                          Save your API key locally. With no argument the
                                             key is prompted with HIDDEN input. Passing it as
                                             an argument works but warns: argv is visible in
                                             the process list and shell history — prefer
                                             NIXIFY_API_KEY or the hidden prompt.
  logout                                     Delete the local config.
  config                                     Print the current config (key redacted).
  config set baseUrl <url>                   Set the base URL (default: ${DEFAULT_BASE_URL}).
  send-otp <email> [--purpose signup|login|reset]
                                             Send an OTP to <email>.
  verify-otp <email> <code> [--purpose signup|login|reset]
                                             Verify a 6-digit OTP code. Pass --purpose when
                                             the OTP was sent for login|reset (verification
                                             matches email + purpose).
  send-message <to> <template-slug> [--var key=value]...
                                             Send a transactional email from one of your
                                             templates. Repeat --var for each variable.
  init                                       Interactive setup (API key prompt is hidden).
  help                                       Show this usage message.

Idempotency-Key (send flows):
  Resolution order: --idempotency-key <key>  >  NIXIFY_IDEMPOTENCY_KEY env var  >  fresh UUID per call.
  The resolved key is forwarded to the API on every send:
    - /api/v1/messages/send REQUIRES it — retrying the same key + same body
      returns the same message (no duplicate send, no double quota).
    - The OTP endpoints currently ignore it (documented product behavior);
      the CLI still forwards it.

Configuration is stored at: ${getConfigFile()}
Base URL defaults to ${DEFAULT_BASE_URL} (the Nixify production origin).

Examples:
  nixify init
  nixify send-otp alice@example.com --purpose signup
  nixify verify-otp alice@example.com 123456 --purpose signup
  nixify send-message alice@example.com welcome --var name=Alice
  nixify send-message alice@example.com receipt --var name=Alice --idempotency-key order-123-send
`;
  process.stdout.write(usage);
  return 0;
}

// ---- Dispatch ---------------------------------------------------------------

async function main(argv) {
  const args = argv.slice(2); // strip node + script path
  const command = args[0];
  const rest = args.slice(1);

  switch (command) {
    case undefined:
    case "":
    case "help":
    case "--help":
    case "-h":
      return cmdHelp();
    case "version":
    case "--version":
    case "-v":
      return cmdVersion();
    case "login":
      return cmdLogin(rest);
    case "logout":
      return cmdLogout();
    case "config":
      return cmdConfig(rest);
    case "send-otp":
      return await cmdSendOtp(rest);
    case "verify-otp":
      return await cmdVerifyOtp(rest);
    case "send-message":
      return await cmdSendMessage(rest);
    case "init":
      return await cmdInit();
    default:
      process.stderr.write(`Unknown command: ${command}\n`);
      process.stderr.write(`Run 'nixify help' for usage.\n`);
      return 1;
  }
}

// Only run main when invoked directly (not when required from a test).
if (require.main === module) {
  main(process.argv).then((code) => process.exit(code));
}

// Export internals for tests.
module.exports = {
  main,
  cmdVersion,
  cmdLogin,
  cmdLogout,
  cmdConfig,
  cmdSendOtp,
  cmdVerifyOtp,
  cmdSendMessage,
  cmdInit,
  cmdHelp,
  loadConfig,
  saveConfig,
  deleteConfig,
  promptMuted,
  promptQuestion,
  redactKey,
  getConfigDir,
  getConfigFile,
  resolveIdempotencyKey,
  validateBaseUrl,
  resolveApiKey,
  parsePurposeArg,
  parseIdempotencyKeyArg,
  parseVarArgs,
  DEFAULT_BASE_URL,
  VERSION,
};
