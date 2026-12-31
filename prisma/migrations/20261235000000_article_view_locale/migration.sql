-- ArticleView: per-locale view tracking.
--
-- EN and FA editions share the same slug (one article, two editions). Views
-- are now recorded per edition ("en" | "fa") so the Most Viewed ranking is
-- locale-scoped: a Persian view no longer boosts the English edition's rank
-- and vice versa. NULL = legacy rows (counted for both locales — least-wrong
-- treatment of historical data). Nullable, no default — existing rows keep
-- NULL semantics.

ALTER TABLE "ArticleView" ADD COLUMN "locale" TEXT;
