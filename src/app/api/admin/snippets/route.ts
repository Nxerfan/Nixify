import { NextRequest } from "next/server";
import { z } from "zod";
import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { getAdmin } from "@/lib/auth/admin";
import { generateSnippet, type Language } from "@/lib/dx/code-snippets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LANGUAGES: Language[] = [
  "javascript",
  "typescript",
  "python",
  "php",
  "go",
  "java",
  "csharp",
  "curl",
];

const querySchema = z.object({
  method: z.string().trim().toUpperCase().default("POST"),
  path: z.string().trim().min(1, "Path is required"),
  language: z.enum(LANGUAGES as [Language, ...Language[]]).default("javascript"),
  apiKey: z.string().trim().optional(),
  baseUrl: z.string().trim().url().optional(),
});

/**
 * GET /api/admin/snippets?method=POST&path=/api/v1/otp/send&language=javascript
 *
 * Generates a ready-to-copy code snippet for the supplied endpoint + language,
 * used by the API Playground and docs site. Admin-authenticated because it
 * renders endpoint snippets with key-material PLACEHOLDERS.
 *
 * Re-audit B-2.1 — the route used to interpolate the caller-supplied REAL
 * apiKey into the response (contradicting the M-DUI-8 contract: the real key
 * must never be rendered) AND accept it via URL query param (browser history,
 * proxy/access logs). The snippet is now ALWAYS masked (placeholder), and an
 * apiKey query param is refused outright — the response never echoes key
 * material.
 *
 * Returns the snippet as a plain-text string inside `{ snippet, language }`.
 */
export async function GET(req: NextRequest) {
  if (!(await getAdmin())) {
    return apiError(ERROR_CODES.UNAUTHORIZED, "Admin login required.", 401);
  }
  const url = new URL(req.url);
  // Re-audit B-2.1 — refuse any apiKey delivery outright: the response body
  // must never echo key material, and a key in a URL query leaks into
  // browser history + proxy/access logs.
  if (url.searchParams.get("apiKey")) {
    return apiError(
      ERROR_CODES.VALIDATION_FAILED,
      "apiKey must never be passed to this endpoint — snippets are always masked.",
      400,
    );
  }
  const params = querySchema.safeParse({
    method: url.searchParams.get("method") || undefined,
    path: url.searchParams.get("path") || undefined,
    language: url.searchParams.get("language") || undefined,
    baseUrl: url.searchParams.get("baseUrl") || undefined,
  });
  if (!params.success) {
    const msg = params.error.issues.map((i) => i.message).join("; ");
    return apiError(ERROR_CODES.VALIDATION_FAILED, msg, 400);
  }

  // Build a small representative body for the common OTP endpoints so the
  // generated snippet shows a realistic request shape.
  let body: Record<string, unknown> | null = null;
  if (params.data.path.endsWith("/otp/send") || params.data.path.endsWith("/otp/resend")) {
    body = { email: "user@example.com", purpose: "signup" };
  } else if (params.data.path.endsWith("/otp/verify")) {
    body = { email: "user@example.com", code: "123456" };
  }

  const snippet = generateSnippet({
    method: params.data.method,
    path: params.data.path,
    language: params.data.language,
    // Re-audit B-2.1 — ALWAYS masked: the route never renders real key
    // material (M-DUI-8 parity with the dashboard playground).
    maskKey: true,
    baseUrl: params.data.baseUrl,
    body,
  });

  return apiOk({ snippet, language: params.data.language, method: params.data.method, path: params.data.path });
}
