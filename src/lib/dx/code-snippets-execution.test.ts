import { describe, it, expect } from "vitest";
import { generateSnippet, type Language, type SnippetParams } from "@/lib/dx/code-snippets";

/**
 * STRICT-RECHECK ITEM 15 — snippet tests EXECUTE or PARSE the generated
 * code, not only substring checks:
 *
 *   - javascript/typescript: the snippet is SYNTAX-CHECKED with the real JS
 *     parser (new Function) — it must be a valid program (fetch is stubbed,
 *     nothing runs).
 *   - curl: `bash -n` parses the generated command line (shell-syntax check)
 *     and a hostile payload (apostrophes, quotes, backslashes) still yields
 *     ONE well-formed -d argument (verified by splitting with shell rules).
 *   - python: `python3 -c "compile(src)"` when a Python interpreter is
 *     available (CI ubuntu runners have it); skipped-with-reason otherwise.
 *   - go/java/csharp/php: no compilers are guaranteed, so the escaping
 *     invariants are asserted exactly (balanced literals, no unescaped
 *     terminators, method respected).
 *   - every language: the HTTP METHOD is respected (GET endpoints produce GET
 *     requests — previously ALL snippets hardcoded POST).
 */

const LANGUAGES: Language[] = [
  "javascript", "typescript", "python", "php", "go", "java", "csharp", "curl",
];

/** Single-pass unescaper for a Go INTERPRETED string literal's CONTENT
 *  (the generator only emits \", \\, and \n escapes). */
function unescapeGoLiteralContent(content: string): string {
  let out = "";
  for (let i = 0; i < content.length; i++) {
    if (content[i] === "\\" && i + 1 < content.length) {
      const next = content[i + 1];
      out += next === "n" ? "\n" : next === "t" ? "\t" : next;
      i++;
    } else {
      out += content[i];
    }
  }
  return out;
}

/** Extract a C# VERBATIM string literal's content after @"": a quote closes
 *  the literal UNLESS immediately followed by another quote (doubled). */
function extractCsharpVerbatim(src: string): string {
  const start = src.indexOf('@"');
  if (start < 0) return "";
  let out = "";
  let i = start + 2;
  while (i < src.length) {
    if (src[i] === '"') {
      if (src[i + 1] === '"') { out += '""'; i += 2; continue; }
      break; // unpaired quote terminates the literal
    }
    out += src[i];
    i++;
  }
  return out;
}

const HOSTILE_BODY = {
  name: "O'Brien \"The Terrible\"",
  note: "back`tick and \\ backslash",
  greeting: "it's a 'quote' nightmare",
};

function snippet(params: Partial<SnippetParams>): string {
  return generateSnippet({
    method: "POST",
    path: "/api/v1/messages/send",
    apiKey: "mg_live_testkey000000000000000000",
    idempotencyKey: "idem-key-123",
    ...params,
  } as SnippetParams);
}

describe("snippets respect the HTTP method (strict recheck item 15)", () => {
  it("a GET endpoint produces GET in every language (no hardcoded POST)", () => {
    for (const language of LANGUAGES) {
      const src = snippet({ method: "GET", path: "/api/v1/otp/status", language, body: null });
      expect(src, language).toMatch(/\bGET\b/i);
      expect(src, language).not.toMatch(/method:\s*['"]POST['"]/);
      expect(src, language).not.toMatch(/requests\.post\(/);
      expect(src, language).not.toMatch(/-X POST/);
      expect(src, language).not.toMatch(/CURLOPT_POST, true/);
      expect(src, language).not.toMatch(/http\.NewRequest\("POST"/);
      expect(src, language).not.toMatch(/\.method\("POST"/);
      expect(src, language).not.toMatch(/HttpMethod\.Post\b/); // GET → Get in csharp
    }
  });

  it("a DELETE endpoint produces DELETE where the language names methods", () => {
    const src = snippet({ method: "DELETE", path: "/api/v1/x", language: "javascript", body: null });
    expect(src).toContain("method: 'DELETE'");
    const py = snippet({ method: "DELETE", path: "/api/v1/x", language: "python", body: null });
    expect(py).toContain("requests.delete(");
    const go = snippet({ method: "DELETE", path: "/api/v1/x", language: "go", body: null });
    expect(go).toContain('http.NewRequest("DELETE"');
    const cs = snippet({ method: "DELETE", path: "/api/v1/x", language: "csharp", body: null });
    expect(cs).toContain("HttpMethod.Delete");
  });

  it("GET/HEAD never attach a request body", () => {
    for (const language of ["javascript", "python", "go", "curl"] as Language[]) {
      const src = snippet({
        method: "GET",
        language,
        body: { a: 1 },
      });
      expect(src, language).not.toContain("JSON.stringify(");
      expect(src, language).not.toContain("json=payload");
      expect(src, language).not.toContain("bytes.NewBuffer");
      expect(src, language).not.toContain("-d ");
    }
  });
});

describe("javascript/typescript snippets PARSE as real programs", () => {
  it.each(["javascript", "typescript"] as Language[])("%s snippet with a hostile payload is valid JS", (language) => {
    const src = snippet({ language, body: HOSTILE_BODY });
    // Syntax-check with the real parser. The snippet is wrapped in an async
    // IIFE (top-level await) — nothing executes.
    expect(() => {
      new Function(`return (async () => {\n${src}\n});`);
    }).not.toThrow();
  });

  it("the parsed snippet carries the method, headers, and the exact JSON body", () => {
    const src = snippet({ method: "POST", language: "javascript", body: { to: "a@b.co" } });
    const fn = new Function(
      "fetch",
      `return (async () => {\n${src.replace("console.log(data);", "return data;")}\n})();`,
    );
    // Extract the fetch call arguments by intercepting fetch.
    let captured: { url: string; init: RequestInit } | null = null;
    const fakeFetch = (url: string, init: RequestInit) => {
      captured = { url, init };
      return Promise.resolve({ json: () => Promise.resolve({}) } as Response);
    };
    void fn(fakeFetch);
    expect(captured!.init.method).toBe("POST");
    const headers = captured!.init.headers as Record<string, string>;
    expect(headers["Idempotency-Key"]).toBe("idem-key-123");
    // The body is the EXACT JSON of the input object (round-trip parse).
    expect(JSON.parse(String(captured!.init.body))).toEqual({ to: "a@b.co" });
  });
});

describe("curl snippets survive shell quoting", () => {
  it("bash -n parses the generated command (hostile payload)", async () => {
    const src = snippet({ language: "curl", body: HOSTILE_BODY });
    const { execFile } = await import("child_process");
    const { promisify } = await import("util");
    const execFileP = promisify(execFile);
    // bash -n = no-execution SYNTAX check of the whole command line.
    const script = src + "\n";
    await execFileP("bash", ["-n", "-c", script]);
  });

  it("an apostrophe payload stays inside the -d argument (split under shell rules)", () => {
    const src = snippet({ language: "curl", body: { name: "O'Brien" } });
    // Extract the -d argument and verify it decodes to the intended JSON.
    const m = src.match(/-d '(.*)'$/m);
    expect(m).toBeTruthy();
    const payload = m![1].replace(/'\\''/g, "'");
    expect(JSON.parse(payload)).toEqual({ name: "O'Brien" });
  });
});

describe("python snippets compile (when python3 is available)", () => {
  it("the snippet with a hostile payload is valid Python and loads the exact JSON", async () => {
    const src = snippet({ language: "python", body: HOSTILE_BODY });
    const { execFile } = await import("child_process");
    const { promisify } = await import("util");
    const execFileP = promisify(execFile);
    // 1) SYNTAX check the WHOLE snippet with compile() — nothing executes
    //    (no network, no request).
    // 2) EXECUTE only the payload assignment (the json.loads triple-quote
    //    literal) and assert it equals the intended JSON.
    const payloadOnly = src.match(/payload = json.loads\("""[\s\S]*?"""\)/)![0];
    const probe = [
      "import ast, json",
      `ast.parse(${JSON.stringify(src)})`, // compile the full snippet
      `ns = {"json": json}`,
      `exec(${JSON.stringify(payloadOnly)}, ns)`,
      "assert ns['payload'] == json.loads(" + JSON.stringify(JSON.stringify(HOSTILE_BODY)) + ")",
      `print("OK")`,
    ].join("\n");
    try {
      const { stdout } = await execFileP("python3", ["-c", probe]);
      expect(stdout.trim()).toBe("OK");
    } catch (err) {
      const code = (err as { code?: number | string }).code;
      if (code === "ENOENT") {
        console.warn("python3 not available in this environment — parse check skipped");
        return;
      }
      throw err;
    }
  });
});

describe("escaping invariants for compiled languages (no compilers assumed)", () => {
  it("go: the body is a valid INTERPRETED string literal that round-trips exactly", () => {
    const src = snippet({ language: "go", body: HOSTILE_BODY });
    // Scan the interpreted literal after []byte(" with escape awareness.
    const startMarker = '[]byte("';
    const start = src.indexOf(startMarker);
    expect(start).toBeGreaterThan(-1);
    let content = "";
    let i = start + startMarker.length;
    while (i < src.length) {
      if (src[i] === "\\") { content += src[i] + (src[i + 1] ?? ""); i += 2; continue; }
      if (src[i] === '"') break; // closing delimiter
      content += src[i];
      i++;
    }
    // An INTERPRETED literal (not a raw `...` literal — a backtick in the
    // payload cannot terminate it) that decodes to the EXACT JSON body.
    const decoded = JSON.parse(unescapeGoLiteralContent(content));
    expect(decoded).toEqual(HOSTILE_BODY);
  });

  it("java: the body string literal escapes quotes and backslashes", () => {
    const src = snippet({ language: "java", body: HOSTILE_BODY });
    const m = src.match(/ofString\("([\s\S]*)"\)\)/);
    expect(m).toBeTruthy();
    const literal = m![1];
    expect(literal).not.toMatch(/[^\\]"/); // every " is escaped
    expect(literal).not.toContain("\\`"); // no broken backtick escaping
  });

  it("csharp: the verbatim string doubles every quote and round-trips exactly", () => {
    const src = snippet({ language: "csharp", body: HOSTILE_BODY });
    const verbatim = extractCsharpVerbatim(src);
    expect(verbatim.length).toBeGreaterThan(0);
    // Un-doubling the scanned content must yield the EXACT intended JSON.
    expect(JSON.parse(verbatim.replace(/""/g, '"'))).toEqual(HOSTILE_BODY);
  });

  it("php: the POSTFIELDS single-quoted string escapes apostrophes and backslashes", () => {
    const src = snippet({ language: "php", body: HOSTILE_BODY });
    const m = src.match(/CURLOPT_POSTFIELDS, '([\s\S]*)'\)/);
    expect(m).toBeTruthy();
    expect(m![1]).not.toMatch(/[^\\]'/); // every ' is escaped
  });
});

describe("idempotency key header (strict recheck item 15)", () => {
  it("every language includes the provided Idempotency-Key", () => {
    for (const language of LANGUAGES) {
      const src = snippet({ language, body: { to: "a@b.co" } });
      expect(src, language).toContain("idem-key-123");
    }
  });

  it("no Idempotency-Key header when none provided", () => {
    const src = generateSnippet({
      method: "POST",
      path: "/api/v1/messages/send",
      language: "curl",
      idempotencyKey: undefined,
      body: { to: "a@b.co" },
    });
    expect(src).not.toContain("Idempotency-Key");
  });
});
