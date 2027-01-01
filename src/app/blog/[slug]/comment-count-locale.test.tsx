/**
 * deep-audit M-BI-1 — the article page's comment COUNT must use the APP
 * locale (the same locale CommentsSection lists), never article.locale.
 *
 * The fallback scenario: a fa visitor reads an article that only exists in
 * the EN corpus (getArticle falls back to the EN edition → article.locale
 * === "en" while the app locale is "fa"). The old code counted the EN
 * thread while the rendered list used the FA thread — the badge and the list
 * disagreed.
 *
 * Corrected contract: count(slug, appLocale) === what the list renders.
 *
 * The behavioral test is DB-gated (RUN_BLOG_INTEGRATION=1 +
 * TEST_DATABASE_URL): it renders the REAL ArticlePage with a mocked
 * next/headers cookie (mg_locale=fa) and a mocked content module that
 * simulates an EN-ONLY corpus, seeds distinct EN/FA comment threads, and
 * asserts the rendered badge shows the FA (app-locale) count.
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const SLUG = "welcome-to-nixify";

vi.mock("next/headers", () => ({
  // An FA visitor (mg_locale cookie) with no session and no geo headers.
  cookies: vi.fn(async () => ({
    get: (name: string) => (name === "mg_locale" ? { value: "fa" } : undefined),
    getAll: () => [{ name: "mg_locale", value: "fa" }],
  })),
  headers: vi.fn(async () => ({
    get: () => undefined,
  })),
}));

vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("notFound() must not be called for a real slug");
  }),
  redirect: vi.fn(),
}));

vi.mock("@/lib/blog/content", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/blog/content")>();
  return {
    ...real,
    // Simulate an EN-ONLY corpus: every edition lookup resolves to the EN
    // article, so a fa visitor gets the EN fallback edition
    // (article.locale === "en" !== app locale "fa").
    getArticle: (slug: string) => real.getArticle(slug, "en"),
  };
});

import React from "react";
// React 19: async server components need prerender (renderToStaticMarkup
// cannot await the async ArticlePage). The prelude stream is concatenated
// into one HTML string.
import { prerender } from "react-dom/static";
import ArticlePage from "./page";

async function renderToHtml(element: React.ReactElement): Promise<string> {
  const { prelude } = await prerender(element);
  const reader = prelude.getReader();
  const decoder = new TextDecoder();
  let html = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    html += decoder.decode(value, { stream: true });
  }
  html += decoder.decode();
  return html;
}
import { db } from "@/lib/db";
import { getCommentCount, listComments } from "@/lib/blog/comments";

const RUN_BLOG_TESTS =
  process.env.RUN_BLOG_INTEGRATION === "1" && !!process.env.TEST_DATABASE_URL;

async function seedThread(locale: "en" | "fa", count: number, userId: number) {
  for (let i = 0; i < count; i++) {
    await db.blogComment.create({
      data: {
        slug: SLUG,
        locale,
        userId,
        authorName: `Seed ${locale} ${i}`,
        body: `seeded ${locale} comment ${i}`,
      },
    });
  }
}

describe.skipIf(!RUN_BLOG_TESTS)("M-BI-1 — comment count uses the APP locale (fallback case: fa visitor, en-only article)", () => {
  it("the rendered badge counts the FA thread, not the EN edition's thread (count/list match)", async () => {
    // Clean slate for the slug.
    await db.blogComment.deleteMany({ where: { slug: SLUG } });
    const user = await db.user.create({
      data: {
        email: `m-bi-1-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.nixify.dev`,
        passwordHash: "hash",
        emailVerified: true,
        fullName: "M B One",
      },
    });
    try {
      // 5 EN-thread comments, 3 FA-thread comments — DISTINCT counts.
      await seedThread("en", 5, user.id);
      await seedThread("fa", 3, user.id);

      // The count/list invariant for the APP locale:
      const faCount = await getCommentCount(SLUG, "fa");
      const faList = await listComments(SLUG, "fa", 1);
      expect(faCount).toBe(3);
      expect(faList.totalVisibleCount).toBe(3);
      // And the OTHER thread is genuinely different (the bug was real):
      expect(await getCommentCount(SLUG, "en")).toBe(5);

      // Render the real article page as the fa visitor (en-only corpus).
      const html = await renderToHtml(
        React.createElement(ArticlePage, {
          params: Promise.resolve({ slug: SLUG }),
        }),
      );

      // The article is the EN fallback edition…
      expect(html).toContain('lang="en"');
      // React SSR emits `<!-- -->` separators between adjacent text nodes —
      // strip them so the badge assertions read the human-visible text.
      const flat = html.replaceAll("<!-- -->", "");
      // …but the comments badge shows the FA (app-locale) thread count:
      expect(flat).toContain("(3)");
      // NOT the EN edition's count (the old buggy behavior). The badge is the
      // only parenthesized count in the comments heading — scope the
      // assertion to that heading so unrelated prose digits can't flake it.
      const commentsIdx = flat.indexOf("Comments");
      const headingStart = flat.lastIndexOf("<h2", commentsIdx);
      const headingEnd = flat.indexOf("</h2>", commentsIdx);
      const commentsHeading = flat.slice(headingStart, headingEnd);
      expect(commentsHeading).toContain("(3)");
      expect(commentsHeading).not.toContain("(5)");
      // The count matches exactly what the app-locale list renders (the
      // CommentsSection client fetch uses the SAME locale prop):
      expect(commentsHeading).toContain(`(${faList.totalVisibleCount})`);
    } finally {
      await db.blogComment.deleteMany({ where: { slug: SLUG } });
      try { await db.user.delete({ where: { id: user.id } }); } catch {}
    }
  });
});

describe("M-BI-1 — source contract (no DB)", () => {
  const src = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), "page.tsx"),
    "utf-8",
  );

  it("getCommentCount is called with the APP locale, not article.locale", () => {
    expect(src).toContain("getCommentCount(slug, locale)");
    expect(src).not.toContain("getCommentCount(slug, article.locale)");
  });

  it("CommentsSection + ArticleViewTracker still receive the app locale (count/list share one locale)", () => {
    expect(src).toMatch(/<CommentsSection slug=\{slug\} locale=\{locale\} initialCount=\{commentCount\} \/>/);
    expect(src).toMatch(/<ArticleViewTracker slug=\{slug\} locale=\{locale\} \/>/);
  });
});
