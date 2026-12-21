import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  Account,
  Keypair,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import {
  OfframpClient,
  OfframpError,
  formatOfframpAmount,
  mapSep24Status,
  normalizeSep38Quote,
  parseStellarToml,
  verifySep10Challenge,
  type Sep10Signer,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VECTORS_PATH = path.resolve(
  __dirname,
  "../../../conformance/offramp/vectors.json"
);

interface OfframpVectors {
  schema: string;
  discovery: Array<{
    name: string;
    homeDomain: string;
    toml: string;
    expected: Record<string, string>;
  }>;
  sep10Challenges: Array<{
    name: string;
    expectValid: boolean;
    nowSeconds: number;
    networkPassphrase: string;
    expectedSigningKey: string;
    expectedClientAccount: string;
    expectedHomeDomain: string;
    transactionXdr: string;
  }>;
  sep24StatusMapping: Array<{ raw: string; expected: string }>;
  sep38QuoteNormalization: Array<{
    name: string;
    raw: Record<string, unknown>;
    expected: Record<string, string>;
  }>;
}

const vectors = JSON.parse(
  fs.readFileSync(VECTORS_PATH, "utf8")
) as OfframpVectors;

describe("Off-ramp conformance vectors (#777)", () => {
  it("passes all SEP-1 discovery parsing vectors", () => {
    for (const v of vectors.discovery) {
      const parsed = parseStellarToml(v.toml, v.homeDomain);
      assert.deepEqual(parsed, v.expected, `discovery vector: ${v.name}`);
    }
  });

  it("passes all SEP-10 challenge accept and reject vectors", () => {
    for (const v of vectors.sep10Challenges) {
      if (v.expectValid) {
        const tx = verifySep10Challenge({
          transactionXdr: v.transactionXdr,
          networkPassphrase: v.networkPassphrase,
          expectedSigningKey: v.expectedSigningKey,
          expectedClientAccount: v.expectedClientAccount,
          expectedHomeDomain: v.expectedHomeDomain,
          nowSeconds: v.nowSeconds,
        });
        assert.equal(tx.sequence, "0", `challenge vector: ${v.name}`);
      } else {
        assert.throws(
          () =>
            verifySep10Challenge({
              transactionXdr: v.transactionXdr,
              networkPassphrase: v.networkPassphrase,
              expectedSigningKey: v.expectedSigningKey,
              expectedClientAccount: v.expectedClientAccount,
              expectedHomeDomain: v.expectedHomeDomain,
              nowSeconds: v.nowSeconds,
            }),
          (err: unknown) =>
            err instanceof OfframpError && err.code === "CHALLENGE_INVALID",
          `expected CHALLENGE_INVALID for vector: ${v.name}`
        );
      }
    }
  });

  it("passes all SEP-24 status mapping vectors", () => {
    for (const v of vectors.sep24StatusMapping) {
      assert.equal(mapSep24Status(v.raw), v.expected, `status: ${v.raw}`);
    }
  });

  it("passes all SEP-38 indicative quote normalization vectors (including draft variants)", () => {
    for (const v of vectors.sep38QuoteNormalization) {
      const normalized = normalizeSep38Quote(v.raw);
      assert.deepEqual(normalized, v.expected, `quote vector: ${v.name}`);
    }
  });
});

describe("OfframpClient behaviour & edge cases (#777)", () => {
  it("throws typed MISSING_FETCH when globalThis.fetch is absent and none is injected", () => {
    const originalFetch = globalThis.fetch;
    // Simulate older runtime without global fetch
    (globalThis as { fetch?: typeof globalThis.fetch | undefined }).fetch =
      undefined;
    try {
      assert.throws(
        () => new OfframpClient({ homeDomain: "anchor.example.test" }),
        (err: unknown) =>
          err instanceof OfframpError && err.code === "MISSING_FETCH"
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("formats bigint amounts without floats", () => {
    assert.equal(formatOfframpAmount(50_0000000n, 7), "50");
    assert.equal(formatOfframpAmount(12_3450000n, 7), "12.345");
    assert.equal(formatOfframpAmount("99.25"), "99.25");
  });

  it("authenticates via signer callback, re-auths once on 401 mid-polling without retry storm, and completes mock cash-out", async () => {
    const anchorKp = Keypair.random();
    const clientKp = Keypair.random();
    let authCalls = 0;
    let txPolls = 0;
    let clockNow = 1_750_000_000_000;

    const signer: Sep10Signer = {
      publicKey: clientKp.publicKey(),
      async signTransaction(xdr, passphrase) {
        const tx = new Transaction(xdr, passphrase);
        tx.sign(clientKp);
        return tx.toXDR();
      },
    };

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();

      if (url.endsWith("/.well-known/stellar.toml")) {
        return new Response(
          [
            `NETWORK_PASSPHRASE = "${Networks.TESTNET}"`,
            `SIGNING_KEY = "${anchorKp.publicKey()}"`,
            `WEB_AUTH_ENDPOINT = "https://anchor.example.test/auth"`,
            `TRANSFER_SERVER_SEP0024 = "https://anchor.example.test/sep24"`,
            `ANCHOR_QUOTE_SERVER = "https://anchor.example.test/sep38"`,
          ].join("\n"),
          { status: 200 }
        );
      }

      if (url.startsWith("https://anchor.example.test/auth?")) {
        const nowSec = Math.floor(clockNow / 1000);
        const tx = new TransactionBuilder(
          new Account(anchorKp.publicKey(), "-1"),
          {
            fee: "100",
            networkPassphrase: Networks.TESTNET,
            timebounds: { minTime: nowSec - 30, maxTime: nowSec + 300 },
          }
        )
          .addOperation(
            Operation.manageData({
              source: clientKp.publicKey(),
              name: "anchor.example.test auth",
              value: Buffer.alloc(48, 0x33),
            })
          )
          .build();
        tx.sign(anchorKp);
        return new Response(
          JSON.stringify({
            transaction: tx.toXDR(),
            network_passphrase: Networks.TESTNET,
          }),
          { status: 200 }
        );
      }

      if (url === "https://anchor.example.test/auth" && init?.method === "POST") {
        authCalls += 1;
        return new Response(
          JSON.stringify({ token: `jwt-v${authCalls}` }),
          { status: 200 }
        );
      }

      if (url === "https://anchor.example.test/sep24/info") {
        return new Response(
          JSON.stringify({
            withdraw: {
              USDC: { enabled: true, min_amount: "10", max_amount: "1000" },
            },
          }),
          { status: 200 }
        );
      }

      if (
        url ===
        "https://anchor.example.test/sep24/transactions/withdraw/interactive"
      ) {
        return new Response(
          JSON.stringify({
            type: "interactive_customer_info_needed",
            id: "tx-sdk-1",
            url: "https://anchor.example.test/interactive?id=tx-sdk-1",
          }),
          { status: 200 }
        );
      }

      if (url.startsWith("https://anchor.example.test/sep24/transaction?id=")) {
        txPolls += 1;
        const authHeader = (init?.headers as Record<string, string> | undefined)
          ?.Authorization;
        // Simulate JWT expiry on the first poll with jwt-v1
        if (txPolls === 1 && authHeader === "Bearer jwt-v1") {
          return new Response("Unauthorized", { status: 401 });
        }
        assert.equal(authHeader, "Bearer jwt-v2");
        return new Response(
          JSON.stringify({
            transaction: {
              id: "tx-sdk-1",
              status: txPolls < 3 ? "pending_anchor" : "completed",
              amount_in: "50",
            },
          }),
          { status: 200 }
        );
      }

      if (url.startsWith("https://anchor.example.test/sep38/price")) {
        return new Response(
          JSON.stringify({
            sell_asset: "stellar:USDC:GISSUER",
            buy_asset: "iso4217:USD",
            total_price: "1.01",
            fee_total: "0.50",
          }),
          { status: 200 }
        );
      }

      return new Response("Not Found", { status: 404 });
    };

    const client = new OfframpClient({
      homeDomain: "anchor.example.test",
      signer,
      fetch: mockFetch,
      retry: false,
      clock: {
        now: () => clockNow,
        sleep: async (ms) => {
          clockNow += ms;
        },
        random: () => 0.5,
      },
    });

    const caps = await client.getCapabilities();
    assert.equal(caps.USDC?.enabled, true);

    const quote = await client.getIndicativePrice({
      sellAsset: "stellar:USDC:GISSUER",
      buyAsset: "iso4217:USD",
      sellAmount: 50_0000000n,
    });
    assert.equal(quote.price, "1.01");
    assert.equal(quote.feeTotal, "0.50");

    const init = await client.initiateWithdraw({
      assetCode: "USDC",
      amount: 50_0000000n,
    });
    assert.equal(init.id, "tx-sdk-1");
    assert.equal(authCalls, 1);

    // Mid-polling 401 triggers exactly one re-auth, then completes
    const finalTx = await client.pollTransaction(init.id, { intervalMs: 10 });
    assert.equal(finalTx.status, "completed");
    assert.equal(authCalls, 2);
  });
});
