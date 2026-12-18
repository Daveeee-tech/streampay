export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Payroll-report proxy (#802): forwards the indexer's
 * `GET /api/analytics/payroll-report` aggregate rows to the browser so the
 * analytics page can feed `PayrollReportBuilder` without exposing the
 * indexer URL or its analytics token to the client. Amounts stay decimal
 * strings end to end; per-asset rows are never summed here.
 */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const period = params.get("period") ?? "month";
  if (period !== "day" && period !== "week" && period !== "month") {
    return Response.json(
      { error: "period must be one of: day, week, month" },
      { status: 400 }
    );
  }
  const token = params.get("token");
  if (token !== null && (token.trim() === "" || token.length > 128)) {
    return Response.json({ error: "token is invalid" }, { status: 400 });
  }
  const fromMs = params.get("from_ms");
  const toMs = params.get("to_ms");
  for (const [name, value] of [
    ["from_ms", fromMs],
    ["to_ms", toMs],
  ] as const) {
    if (value !== null && !/^\d+$/.test(value)) {
      return Response.json(
        { error: `${name} must be a non-negative integer` },
        { status: 400 }
      );
    }
  }

  const indexerUrl = process.env.INDEXER_URL || "http://localhost:8787";
  const upstream = new URL("/api/analytics/payroll-report", indexerUrl);
  upstream.searchParams.set("period", period);
  if (token) upstream.searchParams.set("token", token);
  if (fromMs) upstream.searchParams.set("from_ms", fromMs);
  if (toMs) upstream.searchParams.set("to_ms", toMs);

  const headers: Record<string, string> = {};
  const analyticsToken = process.env.INDEXER_ANALYTICS_TOKEN;
  if (analyticsToken) headers.Authorization = `Bearer ${analyticsToken}`;

  try {
    const response = await fetch(upstream, {
      method: "GET",
      cache: "no-store",
      headers,
      signal: request.signal,
    });
    const body = await response.text();
    return new Response(body, {
      status: response.status,
      headers: { "Content-Type": "application/json" },
    });
  } catch {
    return Response.json(
      { error: "Payroll report indexer is unavailable" },
      { status: 502 }
    );
  }
}
