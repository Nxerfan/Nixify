/**
 * Route-level tests for the authenticated provider-events ingestion endpoint.
 *
 * POST /api/internal/deliverability/provider-events — DEDICATED signed auth
 * (strict recheck item 6): X-Provider-Timestamp + X-Provider-Signature
 * (HMAC-SHA256 over `${timestamp}.${rawBody}`) with the dedicated
 * PROVIDER_EVENTS_SECRET. NO shared CRON_SECRET — the relay is a separate
 * trust domain. These tests pin the HTTP boundary: auth, strict validation,
 * response shape, body cap.
 *
 * The deliverability service is MOCKED — no DB required. Runs in "Code Quality".
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const ingestMock = vi.fn();

vi.mock("@/lib/deliverability/service", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/lib/deliverability/service")
  >();
  return {
    ...actual,
    ingestProviderEventByMessageId: (...args: unknown[]) => ingestMock(...args),
  };
});

import { POST } from "@//app/api/internal/deliverability/provider-events/route";
import { createHmac } from "crypto";

const SECRET = "provider-relay-test-secret-0123456789abcdef0123456789abcdef";

/** Sign a body the way the relay does (documented scheme). */
function signedHeaders(rawBody: string, tsOverride?: number): Record<string, string> {
  const ts = tsOverride ?? Math.floor(Date.now() / 1000);
  const sig = "v1=" + createHmac("sha256", SECRET).update(`${ts}.${rawBody}`).digest("hex");
  return {
    "X-Provider-Timestamp": String(ts),
    "X-Provider-Signature": sig,
  };
}

function makeRequest(body: unknown, headers: Record<string, string> = {}) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  return new Request("http://localhost/api/internal/deliverability/provider-events", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: raw,
  });
}

const VALID_EVENT = {
  provider: "smtp",
  providerEventId: "evt-1",
  type: "bounced",
  bounceType: "hard",
  providerMessageId: "msg-1",
  occurredAt: "2026-01-01T00:00:00.000Z",
};

describe("provider-events ingestion route", () => {
  beforeEach(() => {
    ingestMock.mockReset();
    process.env.PROVIDER_EVENTS_SECRET = SECRET;
    delete process.env.CRON_SECRET;
  });

  afterEach(() => {
    delete process.env.PROVIDER_EVENTS_SECRET;
  });

  it("rejects requests without a signature (401)", async () => {
    const res = await POST(makeRequest({ events: [VALID_EVENT] }));
    expect(res.status).toBe(401);
    expect(ingestMock).not.toHaveBeenCalled();
  });

  it("rejects a wrong signature (401, constant-time generic error)", async () => {
    const raw = JSON.stringify({ events: [VALID_EVENT] });
    const res = await POST(
      makeRequest(raw, {
        "X-Provider-Timestamp": String(Math.floor(Date.now() / 1000)),
        "X-Provider-Signature": "v1=" + "a".repeat(64),
      }),
    );
    expect(res.status).toBe(401);
    expect(ingestMock).not.toHaveBeenCalled();
  });

  it("accepts a correctly signed request (timestamp + HMAC over the exact body)", async () => {
    ingestMock.mockResolvedValue({
      status: "applied",
      stateChanged: true,
      newStatus: "bounced",
      suppressionApplied: true,
      suppressedEmail: "x@example.com",
      eventId: "e1",
    });
    const res = await POST(
      makeRequest(JSON.stringify({ events: [VALID_EVENT] }), signedHeaders(JSON.stringify({ events: [VALID_EVENT] }))),
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.results[0].status).toBe("applied");
    expect(json.results[0].suppressionApplied).toBe(true);
    // The suppressed email is NEVER echoed to the caller.
    expect(JSON.stringify(json)).not.toContain("x@example.com");
    expect(JSON.stringify(json)).not.toContain("suppressedEmail");
  });

  it("returns 400 on invalid JSON", async () => {
    const res = await POST(
      makeRequest("{not json", signedHeaders("{not json")),
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 when events is missing / not an array / empty", async () => {
    for (const body of [{}, { events: "x" }, { events: [] }]) {
      const raw = JSON.stringify(body);
      const res = await POST(makeRequest(raw, signedHeaders(raw)));
      expect(res.status).toBe(400);
    }
  });

  it("returns 400 when more than 50 events", async () => {
    const events = Array.from({ length: 51 }, (_, i) => ({
      ...VALID_EVENT,
      providerEventId: `evt-${i}`,
    }));
    const raw = JSON.stringify({ events });
    const res = await POST(makeRequest(raw, signedHeaders(raw)));
    expect(res.status).toBe(400);
  });

  it("rejects a FUTURE occurredAt beyond the clock-skew window (strict recheck item 17)", async () => {
    const raw = JSON.stringify({
      events: [
        {
          provider: "smtp",
          providerEventId: "future-1",
          type: "delivered",
          providerMessageId: "msg-future",
          occurredAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        },
      ],
    });
    const res = await POST(makeRequest(raw, signedHeaders(raw)));
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toMatch(/future/i);
    expect(ingestMock).not.toHaveBeenCalled();
  });

  it("accepts occurredAt within the +5-minute clock-skew window", async () => {
    ingestMock.mockResolvedValue({
      status: "applied", stateChanged: true, newStatus: "delivered",
      suppressionApplied: false, suppressedEmail: null, eventId: "e1",
    });
    const raw = JSON.stringify({
      events: [
        {
          provider: "smtp",
          providerEventId: "skew-ok-1",
          type: "delivered",
          providerMessageId: "msg-skew",
          occurredAt: new Date(Date.now() + 3 * 60 * 1000).toISOString(),
        },
      ],
    });
    const res = await POST(makeRequest(raw, signedHeaders(raw)));
    expect(res.status).toBe(200);
    expect(ingestMock).toHaveBeenCalledTimes(1);
  });

  it("validates each event strictly (fail-closed before any DB call)", async () => {
    const cases: Array<[unknown, string]> = [
      [{ ...VALID_EVENT, provider: "" }, "provider must be 1-32"],
      [{ ...VALID_EVENT, providerEventId: "" }, "providerEventId must be 1-191"],
      [{ ...VALID_EVENT, type: "opened" }, "type must be one of"],
      [{ ...VALID_EVENT, bounceType: "bouncy" }, "bounceType must be hard or soft"],
      [{ ...VALID_EVENT, type: "delivered", bounceType: "hard" }, "bounceType is only valid for bounce"],
      [{ ...VALID_EVENT, type: "complained", bounceType: undefined, providerMessageId: undefined, deliveryId: undefined }, "requires providerMessageId or deliveryId"],
      [{ ...VALID_EVENT, occurredAt: "not-a-date" }, "valid ISO 8601"],
      [{ ...VALID_EVENT, safeMetadata: "nope" }, "safeMetadata must be an object"],
      ["not-an-object", "must be an object"],
    ];
    for (const [badEvent, expectedMsg] of cases) {
      const res = await POST(
        makeRequest(JSON.stringify({ events: [badEvent] }), signedHeaders(JSON.stringify({ events: [badEvent] }))),
      );
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toContain(expectedMsg);
    }
    expect(ingestMock).not.toHaveBeenCalled();
  });

  it("requires bounceType for bounce events", async () => {
    const { bounceType, ...noBounceType } = VALID_EVENT;
    const res = await POST(
      makeRequest(JSON.stringify({ events: [noBounceType] }), signedHeaders(JSON.stringify({ events: [noBounceType] }))),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("bounceType must be hard or soft");
  });

  it("normalizes + forwards valid events and reports per-event results", async () => {
    ingestMock.mockResolvedValueOnce({
      status: "applied",
      stateChanged: true,
      newStatus: "bounced",
      suppressionApplied: true,
      suppressedEmail: "a@example.com",
      eventId: "e1",
    });
    const raw = JSON.stringify({
      events: [
        {
          ...VALID_EVENT,
          provider: "  smtp  ",
          providerEventId: "  evt-1  ",
          providerMessageId: "  msg-1  ",
        },
      ],
    });
    const res = await POST(makeRequest(raw, signedHeaders(raw)));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.processed).toBe(1);
    expect(json.results[0]).toEqual({
      index: 0,
      status: "applied",
      stateChanged: true,
      newStatus: "bounced",
      suppressionApplied: true,
    });
    expect(ingestMock).toHaveBeenCalledTimes(1);
    const arg = ingestMock.mock.calls[0][0];
    expect(arg.provider).toBe("smtp");
    expect(arg.providerEventId).toBe("evt-1");
    expect(arg.providerMessageId).toBe("msg-1");
    expect(arg.occurredAt).toBeInstanceOf(Date);
    expect(arg.type).toBe("bounced");
    expect(arg.bounceType).toBe("hard");
  });

  it("reports a DB error as a per-event error without failing the batch", async () => {
    ingestMock
      .mockRejectedValueOnce(new Error("db down"))
      .mockResolvedValueOnce({
        status: "duplicate",
        stateChanged: false,
        newStatus: null,
        suppressionApplied: false,
        suppressedEmail: null,
        eventId: "e2",
      });
    const raw = JSON.stringify({
      events: [
        { ...VALID_EVENT, providerEventId: "evt-bad" },
        { ...VALID_EVENT, providerEventId: "evt-good", type: "delivered", bounceType: undefined },
      ],
    });
    const res = await POST(makeRequest(raw, signedHeaders(raw)));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.results[0]).toEqual({ index: 0, status: "error" });
    expect(json.results[1].status).toBe("duplicate");
  });
});
