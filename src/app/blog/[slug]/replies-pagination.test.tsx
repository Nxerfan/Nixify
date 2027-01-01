/**
 * @vitest-environment jsdom
 *
 * deep-audit M-BI-2 — the replies load-more control (client behavior).
 *
 * The old CommentItem fetched /api/blog/comments/[id]/replies once and
 * rendered whatever came back — anything past REPLIES_MAX_FETCH (50) was
 * invisible forever. Corrected contract:
 *   - the replies fetch response carries {replies, total, hasMore};
 *   - when hasMore, a localized "+N more replies" button appears;
 *   - clicking it fetches ?page=2 and APPENDS the next page;
 *   - when everything is loaded, the control disappears.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import React from "react";
import { CommentItem } from "./CommentsSection";
import type { CommentDTO } from "@/lib/blog/comments";

const realFetch = globalThis.fetch;

function makeReply(id: number, body: string): CommentDTO {
  return {
    id,
    slug: "welcome-to-nixify",
    locale: "en",
    parentId: 1,
    userId: 200,
    authorName: `Replier ${id}`,
    body,
    deleted: false,
    hidden: false,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    replyCount: 0,
  };
}

const parent: CommentDTO = {
  id: 1,
  slug: "welcome-to-nixify",
  locale: "en",
  parentId: null,
  userId: 100,
  authorName: "Parent Author",
  body: "parent body",
  deleted: false,
  hidden: false,
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
  replyCount: 3,
};

const noop = () => {};
const noopNum = (_id: number) => {};

function renderParent() {
  return render(
    React.createElement(CommentItem, {
      comment: parent,
      slug: "welcome-to-nixify",
      locale: "en",
      authedUserId: 100,
      onEdited: noop,
      onDeleted: noop,
      onTombstoned: noop,
      onReplyPosted: noopNum,
      onReplyDeleted: noopNum,
    }),
  );
}

describe("CommentItem — replies load-more (deep-audit M-BI-2)", () => {
  beforeEach(() => {
    // Page 1: two replies of three total (hasMore).
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const page = url.includes("page=2") ? 2 : 1;
      if (page === 1) {
        return new Response(
          JSON.stringify({ replies: [makeReply(11, "reply-1"), makeReply(12, "reply-2")], total: 3, hasMore: true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ replies: [makeReply(13, "reply-3")], total: 3, hasMore: false }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    cleanup();
  });

  it("expanding replies shows the first page AND a localized '+N more replies' control", async () => {
    renderParent();
    fireEvent.click(screen.getByText(/View replies \(3\)/));
    expect(await screen.findByText("reply-1")).toBeDefined();
    expect(screen.getByText("reply-2")).toBeDefined();
    // 3 total − 2 loaded = "+1 more replies".
    expect(screen.getByText("+1 more replies")).toBeDefined();
  });

  it("clicking '+N more replies' fetches page 2 and appends (control disappears)", async () => {
    renderParent();
    fireEvent.click(screen.getByText(/View replies \(3\)/));
    await screen.findByText("reply-1");

    fireEvent.click(screen.getByText("+1 more replies"));
    await waitFor(() => expect(screen.getByText("reply-3")).toBeDefined());
    // All replies loaded → no more control.
    expect(screen.queryByText(/\d+ more replies/)).toBeNull();

    // The load-more fetch asked for page 2 explicitly.
    const calls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => String(c[0]));
    expect(calls.some((u) => u.includes("replies?page=2"))).toBe(true);
  });

  it("no load-more control when the first page contains everything", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ replies: [makeReply(11, "reply-1")], total: 1, hasMore: false }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    ) as unknown as typeof fetch;
    renderParent();
    fireEvent.click(screen.getByText(/View replies \(3\)/));
    await screen.findByText("reply-1");
    expect(screen.queryByText(/more replies/)).toBeNull();
  });
});
