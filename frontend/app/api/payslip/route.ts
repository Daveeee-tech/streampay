export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Payslip proxy (#783): forwards the wallet-signed request to the indexer's
 * `POST /api/payslips` so the browser never sees the indexer URL or its API
 * key. The proxy cannot forge or alter a request — the body carries the
 * wallet's SEP-53 signature over the exact payload, and the indexer
 * verifies it before generating anything. When the indexer runs with
 * API-key enforcement, `INDEXER_API_KEY` (a `streams:read` key) is attached
 * here as the transport gate; the wallet signature remains the identity
 * gate either way.
 */
export async function POST(request: Request) {
  const body = await request.text();
  if (body.length === 0 || body.length > 16_384) {
    return Response.json({ error: "payslip request body is missing or too large" }, { status: 400 });
  }

  const indexerUrl = process.env.INDEXER_URL || "http://localhost:8787";
  const upstream = new URL("/api/payslips", indexerUrl);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const apiKey = process.env.INDEXER_API_KEY?.trim();
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  try {
    const response = await fetch(upstream, {
      method: "POST",
      cache: "no-store",
      headers,
      body,
      signal: request.signal,
    });
    const responseBody = await response.text();
    const responseHeaders: Record<string, string> = {
      "Content-Type": response.headers.get("content-type") ?? "application/json",
      "Cache-Control": "no-store",
    };
    for (const name of ["content-disposition", "x-payslip-id", "x-payslip-content-hash"]) {
      const value = response.headers.get(name);
      if (value) responseHeaders[name] = value;
    }
    return new Response(responseBody, { status: response.status, headers: responseHeaders });
  } catch {
    return Response.json(
      { code: "payslip_unavailable", error: "Payslip indexer is unavailable. No payslip was generated." },
      { status: 502 },
    );
  }
}
