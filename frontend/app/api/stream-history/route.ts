export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Stream-history proxy (#840): forwards the indexer replay page and
 * enriches it with a real freshness pair — the indexer's synced-through
 * ledger (`/health` `lastLedger`) and the chain tip (Soroban RPC
 * `getLatestLedger`) — so the timeline's stale badge compares synced vs
 * tip, not the last event's ledger. Either side failing yields `null`
 * (freshness unknown in the UI), never a fabricated "live".
 */
async function indexerSyncedLedger(
  indexerUrl: string,
  signal: AbortSignal
): Promise<number | null> {
  try {
    const response = await fetch(new URL("/health", indexerUrl), {
      method: "GET",
      cache: "no-store",
      signal,
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { lastLedger?: unknown };
    const value =
      typeof body.lastLedger === "string"
        ? Number(body.lastLedger)
        : body.lastLedger;
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

async function chainTipLedger(signal: AbortSignal): Promise<number | null> {
  const rpcUrl =
    process.env.NEXT_PUBLIC_SOROBAN_RPC_URL ||
    "https://soroban-testnet.stellar.org";
  try {
    const response = await fetch(rpcUrl, {
      method: "POST",
      cache: "no-store",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getLatestLedger",
      }),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as {
      result?: { sequence?: unknown };
    };
    const sequence = body.result?.sequence;
    return typeof sequence === "number" && Number.isFinite(sequence)
      ? sequence
      : null;
  } catch {
    return null;
  }
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const streamId = params.get("stream_id") ?? "";
  const after = params.get("after") ?? "0";
  const limit = params.get("limit") ?? "250";
  if (!/^\d+$/.test(streamId)) {
    return Response.json({ error: "stream_id must be an unsigned integer" }, { status: 400 });
  }
  if (!/^\d+$/.test(after) || !/^\d+$/.test(limit)) {
    return Response.json({ error: "after and limit must be unsigned integers" }, { status: 400 });
  }
  const parsedLimit = Number(limit);
  if (parsedLimit < 1 || parsedLimit > 1000) {
    return Response.json({ error: "limit must be between 1 and 1000" }, { status: 400 });
  }

  const indexerUrl = process.env.INDEXER_URL || "http://localhost:8787";
  const upstream = new URL(`/streams/${streamId}/events`, indexerUrl);
  upstream.searchParams.set("after", after);
  upstream.searchParams.set("limit", String(parsedLimit));
  try {
    const [response, syncedLedger, tipLedger] = await Promise.all([
      fetch(upstream, {
        method: "GET",
        cache: "no-store",
        signal: request.signal,
      }),
      indexerSyncedLedger(indexerUrl, request.signal),
      chainTipLedger(request.signal),
    ]);
    const body = await response.text();
    if (!response.ok) {
      return new Response(body, {
        status: response.status,
        headers: { "Content-Type": "application/json" },
      });
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(body) as Record<string, unknown>;
    } catch {
      return new Response(body, {
        status: response.status,
        headers: { "Content-Type": "application/json" },
      });
    }
    return Response.json(
      { ...payload, synced_ledger: syncedLedger, tip_ledger: tipLedger },
      { status: response.status }
    );
  } catch {
    return Response.json({ error: "Stream history indexer is unavailable" }, { status: 502 });
  }
}
