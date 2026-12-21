/**
 * offramp-cashout — end-to-end anchor-agnostic off-ramp example against a
 * mocked SEP anchor (no live network required).
 *
 * Trust boundary: StreamPay never holds fiat, never collects or stores KYC or
 * bank details, and never custodies funds. All KYC and fiat payout happen
 * inside the user-chosen anchor's hosted flow. The SDK authenticates via a
 * signer callback only and never accepts raw secret keys.
 */
import {
  Account,
  Keypair,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { OfframpClient, type Sep10Signer } from "@streampay/sdk";

// Synthetic test-only keypairs for the mock anchor and mock wallet callback.
const anchorKeypair = Keypair.random();
const walletKeypair = Keypair.random();

const mockWalletSigner: Sep10Signer = {
  publicKey: walletKeypair.publicKey(),
  async signTransaction(xdr: string, networkPassphrase: string): Promise<string> {
    const tx = new Transaction(xdr, networkPassphrase);
    tx.sign(walletKeypair);
    return tx.toXDR();
  },
};

const mockFetch: typeof globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input.toString();
  if (url.endsWith("/.well-known/stellar.toml")) {
    return new Response(
      [
        `NETWORK_PASSPHRASE = "${Networks.TESTNET}"`,
        `SIGNING_KEY = "${anchorKeypair.publicKey()}"`,
        `WEB_AUTH_ENDPOINT = "https://anchor.example.test/auth"`,
        `TRANSFER_SERVER_SEP0024 = "https://anchor.example.test/sep24"`,
        `ANCHOR_QUOTE_SERVER = "https://anchor.example.test/sep38"`,
      ].join("\n"),
      { status: 200 }
    );
  }
  if (url.startsWith("https://anchor.example.test/auth?")) {
    const now = Math.floor(Date.now() / 1000);
    const challenge = new TransactionBuilder(
      new Account(anchorKeypair.publicKey(), "-1"),
      {
        fee: "100",
        networkPassphrase: Networks.TESTNET,
        timebounds: { minTime: now - 30, maxTime: now + 300 },
      }
    )
      .addOperation(
        Operation.manageData({
          source: walletKeypair.publicKey(),
          name: "anchor.example.test auth",
          value: Buffer.alloc(48, 0x2a),
        })
      )
      .build();
    challenge.sign(anchorKeypair);
    return new Response(
      JSON.stringify({
        transaction: challenge.toXDR(),
        network_passphrase: Networks.TESTNET,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }
  if (url === "https://anchor.example.test/auth" && init?.method === "POST") {
    return new Response(JSON.stringify({ token: "mock-sep10-jwt" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url === "https://anchor.example.test/sep24/info") {
    return new Response(
      JSON.stringify({
        withdraw: { USDC: { enabled: true, min_amount: 10, max_amount: 5000 } },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }
  if (url.startsWith("https://anchor.example.test/sep38/price")) {
    return new Response(
      JSON.stringify({
        sell_asset: "stellar:USDC:GISSUER",
        buy_asset: "iso4217:USD",
        sell_amount: "50",
        buy_amount: "49.50",
        price: "1.0101",
        fee: { total: "0.50", asset: "iso4217:USD" },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }
  if (url === "https://anchor.example.test/sep24/transactions/withdraw/interactive") {
    return new Response(
      JSON.stringify({
        type: "interactive_customer_info_needed",
        id: "tx-example-1",
        url: "https://anchor.example.test/interactive?id=tx-example-1",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }
  if (url.startsWith("https://anchor.example.test/sep24/transaction?id=")) {
    return new Response(
      JSON.stringify({
        transaction: {
          id: "tx-example-1",
          status: "completed",
          amount_in: "50",
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }
  return new Response("Not Found", { status: 404 });
};

const offramp = new OfframpClient({
  homeDomain: "anchor.example.test",
  signer: mockWalletSigner,
  fetch: mockFetch,
  retry: false,
});

const capabilities = await offramp.getCapabilities();
const quote = await offramp.getIndicativePrice({
  sellAsset: "stellar:USDC:GISSUER",
  buyAsset: "iso4217:USD",
  sellAmount: 50_0000000n,
});
const interactive = await offramp.initiateWithdraw({
  assetCode: "USDC",
  amount: 50_0000000n,
});
const finalTx = await offramp.pollTransaction(interactive.id, { intervalMs: 0 });

console.log({
  usdcEnabled: capabilities.USDC?.enabled,
  indicativeBuyAmount: quote.buyAmount,
  hostedUrl: interactive.url,
  status: finalTx.status,
});

