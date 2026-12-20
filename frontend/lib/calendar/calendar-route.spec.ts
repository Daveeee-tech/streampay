import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "../../app/api/calendar/route";

const address = `G${"A".repeat(55)}`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GET /api/calendar", () => {
  it("rejects invalid addresses and reminder values", async () => {
    const invalidAddress = await GET(new Request("http://localhost/api/calendar?address=bad"));
    expect(invalidAddress.status).toBe(400);

    const invalidReminder = await GET(
      new Request(`http://localhost/api/calendar?address=${address}&reminderDays=31`),
    );
    expect(invalidReminder.status).toBe(400);
  });

  it("loads the address stream fixture and returns an ICS feed", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      address,
      count: 1,
      streams: [{
        id: "42",
        streamId: "42",
        token: "USDC",
        startTime: 1_799_000_000,
        endTime: 1_800_086_400,
        status: "active",
      }],
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET(
      new Request(`http://localhost/api/calendar?address=${address}&reminderDays=3`),
    );
    const body = await response.text();

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0][0])).toContain(`/address/${address}/streams`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/calendar");
    expect(body).toContain("UID:stream-42-end@streampay");
    expect(body).toContain("TRIGGER:-P3D");
  });

  it("returns a service-unavailable response when the indexer fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("unavailable", { status: 500 })));

    const response = await GET(
      new Request(`http://localhost/api/calendar?address=${address}`),
    );

    expect(response.status).toBe(503);
  });
});
