import { NextRequest } from "next/server";
import { apiOk } from "@/lib/api-response";
import { getMostViewedArticles } from "@/lib/blog/view-metrics";
import { safeDb } from "@/lib/blog/safe-db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/blog/most-viewed?locale=en|fa
 * Public — top articles by REAL view count, ranked per locale edition (an
 * English view does not boost the Persian edition's rank and vice versa).
 * No fabrication. Returns an empty list (not 500) when the DB is unavailable.
 */
export async function GET(req: NextRequest) {
  const localeParam = new URL(req.url).searchParams.get("locale");
  const locale: "en" | "fa" = localeParam === "fa" ? "fa" : "en";
  const articles = await safeDb(() => getMostViewedArticles(5, locale), []);
  return apiOk({ articles });
}
