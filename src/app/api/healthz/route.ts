import { apiOk } from "@/lib/api-response";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 200 if the process is up.
export async function GET() {
  // Re-audit B2 — no-store (see /api/readyz).
  const res = apiOk({ status: "ok", timestamp: new Date().toISOString() });
  res.headers.set("Cache-Control", "no-store");
  return res;
}
