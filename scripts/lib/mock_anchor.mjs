/**
 * Hardened, scriptable, deterministic SEP-1 / SEP-10 / SEP-24 / SEP-38 mock anchor
 * server for StreamPay off-ramp testing and demos (#776).
 *
 * Anchor-agnostic by design: no named anchor partner, no KYC/bank storage beyond
 * ephemeral in-memory simulation, zero external dependencies.
 */

import http from "node:http";
import { URL } from "node:url";

export const MOCK_ANCHOR_SCENARIOS = [
  "happy_path",
  "rate_limit_429",
  "expiry",
  "kyc_rejected",
  "error_after_payment",
  "refund",
  "amount_asset_mismatch",
  "malformed_response",
  "slow_response",
  "downtime_503",
];

/** Deterministic Mulberry32 PRNG for reproducible IDs, memos, and hashes. */
export function createDeterministicRng(seed = 1337) {
  let state = seed >>> 0;
  return function next() {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomHex(rng, length) {
  const chars = "0123456789abcdef";
  let out = "";
  for (let i = 0; i < length; i++) {
    out += chars[Math.floor(rng() * chars.length)];
  }
  return out;
}

function randomToken(rng, prefix, length = 10) {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = prefix;
  for (let i = 0; i < length; i++) {
    out += chars[Math.floor(rng() * chars.length)];
  }
  return out;
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => resolve(body));
  });
}

function parseBody(body) {
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    return Object.fromEntries(new URLSearchParams(body).entries());
  }
}

export class MockSepAnchorServer {
  /**
   * @param {object} [options]
   * @param {number} [options.port=0] Port to bind (0 = ephemeral port)
   * @param {number} [options.seed=1337] Deterministic PRNG seed
   * @param {string} [options.scenario="happy_path"] Active failure/success scenario
   * @param {number} [options.rateLimitThreshold=2] Number of 429s before succeeding
   * @param {number} [options.slowDelayMs=150] Delay for slow_response scenario
   * @param {number} [options.settlementDelayMs=50] Delay before pending_anchor -> terminal
   */
  constructor(options = {}) {
    this.port = options.port ?? 0;
    this.seed = options.seed ?? 1337;
    this.rng = createDeterministicRng(this.seed);
    this.scenario = options.scenario ?? "happy_path";
    this.rateLimitThreshold = options.rateLimitThreshold ?? 2;
    this.slowDelayMs = options.slowDelayMs ?? 150;
    this.settlementDelayMs = options.settlementDelayMs ?? 50;

    this.server = null;
    this.baseUrl = "";
    this.transactions = new Map();
    this.idempotencyIndex = new Map();
    this.quotes = new Map();
    this.rateLimitHitCount = 0;
    this.sep10Challenges = new Map();
  }

  setScenario(scenario) {
    this.scenario = scenario;
    this.rateLimitHitCount = 0;
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer(async (req, res) => {
        const parsedUrl = new URL(req.url, `http://127.0.0.1:${this.port || 80}`);
        const pathname = parsedUrl.pathname;

        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Idempotency-Key");

        if (req.method === "OPTIONS") {
          res.writeHead(204);
          res.end();
          return;
        }

        if (this.scenario === "slow_response" && this.slowDelayMs > 0) {
          await new Promise((r) => setTimeout(r, this.slowDelayMs));
        }

        if (this.scenario === "downtime_503" && pathname !== "/.well-known/stellar.toml") {
          res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "30" });
          res.end(JSON.stringify({ error: "Anchor service temporarily unavailable" }));
          return;
        }

        if (this.scenario === "malformed_response" && pathname !== "/.well-known/stellar.toml") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("{malformed_json_payload:::");
          return;
        }

        // rate_limit_429 scenario (and legacy /rate-limited-endpoint): the
        // first `rateLimitThreshold` requests get 429 + Retry-After, then
        // requests succeed. This must run before the SEP handlers below or
        // endpoints like /info would never be rate-limited.
        if (pathname === "/rate-limited-endpoint" || this.scenario === "rate_limit_429") {
          this.rateLimitHitCount += 1;
          if (this.rateLimitHitCount <= this.rateLimitThreshold) {
            res.writeHead(429, {
              "Content-Type": "application/json",
              "Retry-After": "1",
            });
            res.end(
              JSON.stringify({
                error: "Rate limit exceeded. Please back off.",
                retry_after: 1,
              })
            );
            return;
          }
          if (pathname === "/rate-limited-endpoint") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ status: "success_after_retry" }));
            return;
          }
        }

        // SEP-1: /.well-known/stellar.toml
        if (req.method === "GET" && pathname === "/.well-known/stellar.toml") {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end(
            [
              `NETWORK_PASSPHRASE="Test SDF Network ; September 2015"`,
              `WEB_AUTH_ENDPOINT="${this.baseUrl}/auth"`,
              `TRANSFER_SERVER_SEP0024="${this.baseUrl}"`,
              `ANCHOR_QUOTE_SERVER="${this.baseUrl}/sep38"`,
            ].join("\n")
          );
          return;
        }

        // SEP-10: GET /auth & POST /auth
        if (req.method === "GET" && pathname === "/auth") {
          const account = parsedUrl.searchParams.get("account") || "G_DEFAULT";
          const nonce = randomHex(this.rng, 16);
          const challenge = `AAAA_MOCK_SEP10_${account}_${nonce}`;
          this.sep10Challenges.set(challenge, account);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              transaction: challenge,
              network_passphrase: "Test SDF Network ; September 2015",
            })
          );
          return;
        }

        if (req.method === "POST" && pathname === "/auth") {
          const params = parseBody(await readBody(req));
          const token = `mock_jwt_${randomHex(this.rng, 12)}`;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ token, transaction: params.transaction ?? null }));
          return;
        }

        // SEP-24: GET /info
        if (req.method === "GET" && pathname === "/info") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              withdraw: {
                USDC: { enabled: true, fee_fixed: 1.5, fee_percent: 0.1, min_amount: 5.0, max_amount: 10000.0 },
                EURC: { enabled: true, fee_fixed: 1.2, fee_percent: 0.1, min_amount: 5.0, max_amount: 10000.0 },
              },
              deposit: { USDC: { enabled: true } },
              fee: { enabled: true },
            })
          );
          return;
        }

        // SEP-38: GET /sep38/prices, GET /sep38/price, POST /sep38/quote
        if (req.method === "GET" && pathname === "/sep38/prices") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              buy_assets: [
                { asset: "iso4217:USD", price: "1.00", decimals: 2 },
                { asset: "iso4217:EUR", price: "0.92", decimals: 2 },
              ],
            })
          );
          return;
        }

        if (req.method === "GET" && pathname === "/sep38/price") {
          const sellAmount = Number(parsedUrl.searchParams.get("sell_amount") || "100");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              total_price: "1.00",
              price: "1.00",
              sell_amount: sellAmount.toFixed(2),
              buy_amount: (sellAmount * 0.99).toFixed(2),
              fee: { total: (sellAmount * 0.01).toFixed(2), asset: "stellar:USDC:GBBD..." },
            })
          );
          return;
        }

        if (req.method === "POST" && pathname === "/sep38/quote") {
          const params = parseBody(await readBody(req));
          const quoteId = randomToken(this.rng, "quote_");
          const sellAmount = Number(params.sell_amount || "100");
          const quote = {
            id: quoteId,
            expires_at: new Date(Date.now() + 300_000).toISOString(),
            price: "1.00",
            total_price: "1.01",
            sell_asset: params.sell_asset || "stellar:USDC:GBBD...",
            sell_amount: sellAmount.toFixed(2),
            buy_asset: params.buy_asset || "iso4217:USD",
            buy_amount: (sellAmount * 0.99).toFixed(2),
          };
          this.quotes.set(quoteId, quote);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify(quote));
          return;
        }

        // SEP-24: POST /transactions/withdraw/interactive
        if (req.method === "POST" && pathname === "/transactions/withdraw/interactive") {
          const params = parseBody(await readBody(req));
          const idemKey =
            req.headers["idempotency-key"] || params.idempotency_key || null;
          if (idemKey && this.idempotencyIndex.has(String(idemKey))) {
            const existing = this.idempotencyIndex.get(String(idemKey));
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                type: "interactive_customer_info_needed",
                url: `${this.baseUrl}/interactive-flow?tx_id=${existing.id}`,
                id: existing.id,
                idempotent_replay: true,
              })
            );
            return;
          }

          const txId = randomToken(this.rng, "tx_");
          const amountIn = String(params.amount || "250.00");
          const record = {
            id: txId,
            kind: "withdrawal",
            status: "incomplete",
            status_eta: 30,
            amount_in: amountIn,
            amount_out: (parseFloat(amountIn) * 0.99 - 1.5).toFixed(2),
            amount_fee: "1.75",
            asset_code: params.asset_code || "USDC",
            asset_issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
            withdraw_anchor_account: "GDG2PZ7U4B6L64QFLXZN3Z3S4K6Y5US2VPO6Z2A7K63VBLT3QMN7USDC",
            withdraw_memo: `payroll-offramp-${txId.slice(0, 8)}`,
            withdraw_memo_type: "text",
            started_at: new Date().toISOString(),
            scenario: this.scenario,
          };
          this.transactions.set(txId, record);
          if (idemKey) {
            this.idempotencyIndex.set(String(idemKey), record);
          }

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              type: "interactive_customer_info_needed",
              url: `${this.baseUrl}/interactive-flow?tx_id=${txId}`,
              id: txId,
            })
          );
          return;
        }

        // SEP-24 Interactive Flow simulation
        if (req.method === "GET" && pathname === "/interactive-flow") {
          const txId = parsedUrl.searchParams.get("tx_id");
          const tx = this.transactions.get(txId);
          if (tx) {
            if (this.scenario === "expiry") {
              tx.status = "expired";
              tx.message = "Hosted interactive session expired before completion.";
            } else if (this.scenario === "kyc_rejected") {
              tx.status = "error";
              tx.kyc_status = "rejected";
              tx.error_code = "customer_jurisdiction_unsupported";
              tx.message = "KYC verification rejected by anchor.";
            } else {
              tx.status = "pending_user_transfer_start";
              tx.kyc_status = "approved";
            }
          }
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(
            `<html><body><h2>Mock SEP-24 Interactive Flow</h2><p>Status: ${tx?.status ?? "unknown"}</p></body></html>`
          );
          return;
        }

        // POST /simulate-deposit (Simulates on-chain Stellar payment landing at Anchor)
        if (req.method === "POST" && pathname === "/simulate-deposit") {
          const data = parseBody(await readBody(req));
          const tx = this.transactions.get(data.tx_id);
          if (!tx) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Transaction not found" }));
            return;
          }

          // Idempotent deposit check: do not overwrite if already paid
          if (!tx.stellar_transaction_id) {
            tx.stellar_transaction_id = data.stellar_transaction_id || randomHex(this.rng, 64);
            tx.status = "pending_anchor";
          }

          const activeScenario = data.scenario || this.scenario;
          setTimeout(() => {
            if (activeScenario === "error_after_payment") {
              tx.status = "error";
              tx.error_code = "anchor_processing_error";
              tx.message = "Anchor received Stellar payment but fiat rail submission failed.";
            } else if (activeScenario === "refund") {
              const refundTx = randomHex(this.rng, 64);
              tx.status = "refunded";
              tx.refunded = true;
              tx.refunds = {
                amount_refunded: tx.amount_in,
                amount_fee: "0.00",
                payments: [
                  {
                    id: refundTx,
                    id_type: "stellar",
                    amount: tx.amount_in,
                    fee: "0.00",
                    reason: "anchor_payout_cancelled",
                    refunded_at: new Date().toISOString(),
                  },
                ],
              };
            } else if (activeScenario === "amount_asset_mismatch") {
              const refundTx = randomHex(this.rng, 64);
              tx.status = "refunded";
              tx.error_code = "amount_asset_mismatch";
              tx.message = "Received amount or asset did not match SEP-24 quote; funds refunded.";
              tx.refunded = true;
              tx.refunds = {
                amount_refunded: data.sent_amount || tx.amount_in,
                amount_fee: "0.00",
                payments: [
                  {
                    id: refundTx,
                    id_type: "stellar",
                    amount: data.sent_amount || tx.amount_in,
                    fee: "0.00",
                    reason: "amount_asset_mismatch",
                    refunded_at: new Date().toISOString(),
                  },
                ],
              };
            } else {
              tx.status = "completed";
              tx.completed_at = new Date().toISOString();
              tx.fiat_payout_reference = `FIAT-REF-${randomHex(this.rng, 8).toUpperCase()}`;
            }
          }, this.settlementDelayMs);

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "accepted", transaction: tx }));
          return;
        }

        // SEP-24: GET /transaction
        if (req.method === "GET" && pathname === "/transaction") {
          const txId = parsedUrl.searchParams.get("id");
          const tx = this.transactions.get(txId);
          if (!tx) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Transaction not found" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ transaction: tx }));
          return;
        }

        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
      });

      this.server.listen(this.port, "127.0.0.1", () => {
        const addr = this.server.address();
        const actualPort = typeof addr === "object" && addr ? addr.port : this.port;
        this.port = actualPort;
        this.baseUrl = `http://127.0.0.1:${actualPort}`;
        resolve(this.baseUrl);
      });
      this.server.on("error", reject);
    });
  }

  stop() {
    return new Promise((resolve) => {
      if (this.server) {
        this.server.close(() => resolve());
      } else {
        resolve();
      }
    });
  }
}
