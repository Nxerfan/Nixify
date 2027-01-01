/**
 * deep-audit M-BI-2 — deleteComment race regression (unit test, mocked db).
 *
 * The old implementation read the reply count OUTSIDE the write: a reply
 * landing between the (stale) count and the hard-delete got silently
 * promoted to top-level via the ON DELETE SET NULL FK. The corrected
 * contract decides tombstone-vs-hard-delete INSIDE db.$transaction with a
 * re-read of the reply count, so the decision is atomic with the write.
 *
 * This mock simulates the race: the transaction-time reply count (1) is
 * HIGHER than any count read before the transaction (0) — exactly the state
 * a concurrent reply produces under the old code.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

type TxLike = {
  blogComment: {
    count: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
};

const tx: TxLike = {
  blogComment: {
    count: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
};

vi.mock("@/lib/db", () => ({
  db: {
    blogComment: {
      // The PRE-transaction reads (ownership + the OLD stale count).
      findUnique: vi.fn(),
      count: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    $transaction: vi.fn(async (fn: (t: TxLike) => Promise<unknown>) => fn(tx)),
  },
}));

import { db } from "@/lib/db";
import { deleteComment } from "@/lib/blog/comments";

const mockedDb = vi.mocked(db, true);

describe("deleteComment — the delete race is transactional (deep-audit M-BI-2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedDb.blogComment.findUnique!.mockResolvedValue({
      userId: 7,
      deleted: false,
      locale: "en",
    } as never);
    // The STALE pre-transaction count: the reply has not landed yet.
    mockedDb.blogComment.count!.mockResolvedValue(0 as never);
  });

  it("a reply that lands between the stale count and the delete is NOT orphaned — the parent is tombstoned", async () => {
    // INSIDE the transaction the reply is already there (count = 1).
    tx.blogComment.count.mockResolvedValue(1);

    const result = await deleteComment({ commentId: 99, userId: 7 });

    // The parent becomes a tombstone (thread preserved)…
    expect(result).toEqual({ hardDeleted: false, softDeleted: true });
    expect(tx.blogComment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 99 },
        data: expect.objectContaining({
          deleted: true,
          body: "",
          userId: null,
        }),
      }),
    );
    // …and the hard-delete NEVER happens, so the reply keeps its parentId
    // (no silent promotion to a top-level comment).
    expect(tx.blogComment.delete).not.toHaveBeenCalled();
    expect(mockedDb.blogComment.delete).not.toHaveBeenCalled();
  });

  it("the decision is made INSIDE the transaction (the stale outer count is never trusted)", async () => {
    tx.blogComment.count.mockResolvedValue(2);
    await deleteComment({ commentId: 99, userId: 7 });
    expect(mockedDb.$transaction).toHaveBeenCalledTimes(1);
    // The transactional count is what decided — not the outer one.
    expect(tx.blogComment.count).toHaveBeenCalledWith({ where: { parentId: 99 } });
    expect(tx.blogComment.delete).not.toHaveBeenCalled();
  });

  it("a genuine leaf (0 replies inside the tx) is hard-deleted", async () => {
    tx.blogComment.count.mockResolvedValue(0);
    const result = await deleteComment({ commentId: 99, userId: 7 });
    expect(result).toEqual({ hardDeleted: true, softDeleted: false });
    expect(tx.blogComment.delete).toHaveBeenCalledWith({ where: { id: 99 } });
    expect(tx.blogComment.update).not.toHaveBeenCalled();
  });

  it("another user's comment (or a missing one) is a no-op — no transaction work", async () => {
    mockedDb.blogComment.findUnique!.mockResolvedValue({
      userId: 8,
      deleted: false,
      locale: "en",
    } as never);
    const result = await deleteComment({ commentId: 99, userId: 7 });
    expect(result).toEqual({ hardDeleted: false, softDeleted: false });
    expect(mockedDb.$transaction).not.toHaveBeenCalled();
  });
});
