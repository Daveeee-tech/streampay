import { describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import {
  buildStellarMemo,
  buildVerifiedAnchorPayment,
  createMemoryStorage,
  decimalToSmallestUnits,
  runSep24Preflight,
  Sep24WithdrawalError,
  Sep24WithdrawalFlow,
  smallestUnitsToDecimal,
  type Sep24AssetCapability,
} from "./sep24-withdrawal";
import type { AnchorFetch } from "./anchor-live";

const USER_ACCOUNT = Keypair.random().publicKey();
const OTHER_ACCOUNT = Keypair.random().publicKey();
const ANCHOR_ACCOUNT = Keypair.random().publicKey();
const ISSUER_ACCOUNT = Keypair.random().publicKey();

interface MockAnchorState {
  initiateCalls: number;
  statusSequence: Array<Record<string, unknown>>;
  statusCursor: number;
  infoWithdraw?: Record<string, unknown>;
}

function makeMockAnchorFetch(state: MockAnchorState): AnchorFetch {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();

    if (url.endsWith("/.well-known/stellar.toml")) {
      return new Response(
        'TRANSFER_SERVER_SEP0024 = "https://anchor.example.test/sep24"\nWEB_AUTH_ENDPOINT = "https://anchor.example.test/auth"\n',
        { status: 200, headers: { "Content-Type": "text/plain" } }
      );
    }

    if (url === "https://anchor.example.test/sep24/info") {
      return new Response(
        JSON.stringify({
          withdraw: state.infoWithdraw ?? {
            USDC: {
              enabled: true,
              min_amount: 10,
              max_amount: 10000,
              fee_fixed: 1,
              fee_percent: 0.5,
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (
      url ===
        "https://anchor.example.test/sep24/transactions/withdraw/interactive" &&
      init?.method === "POST"
    ) {
      state.initiateCalls += 1;
      const id = `tx-anchor-${state.initiateCalls}`;
      return new Response(
        JSON.stringify({
          type: "interactive_customer_info_needed",
          url: `https://anchor.example.test/interactive?id=${id}`,
          id,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (url.startsWith("https://anchor.example.test/sep24/transaction?id=")) {
      const idx = Math.min(state.statusCursor, state.statusSequence.length - 1);
      state.statusCursor += 1;
      const tx = state.statusSequence[idx] ?? {
        id: "tx-anchor-1",
        status: "incomplete",
      };
      return new Response(JSON.stringify({ transaction: tx }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response("Not Found", { status: 404 });
  };
}

describe("SEP-24 amount conversion & memo handling (#771)", () => {
  it("converts bigint <-> decimal strings without float loss", () => {
    expect(smallestUnitsToDecimal(123_4567890n, 7)).toBe("123.456789");
    expect(decimalToSmallestUnits("123.456789", 7)).toBe(123_4567890n);
    expect(smallestUnitsToDecimal(100_0000000n, 7)).toBe("100");
    expect(decimalToSmallestUnits("0.0000001", 7)).toBe(1n);
    // Large bigint beyond Number.MAX_SAFE_INTEGER
    const huge = 90_071_992_547_409_931n;
    const dec = smallestUnitsToDecimal(huge, 7);
    expect(decimalToSmallestUnits(dec, 7)).toBe(huge);
  });

  it("handles id, text, and hash (hex + base64) memos without truncation", () => {
    const idMemo = buildStellarMemo("id", "9876543210");
    expect(idMemo.memoType).toBe("id");
    expect(idMemo.memo.value).toBe("9876543210");

    const textMemo = buildStellarMemo("text", "anchor-ref-12345678901234567");
    expect(textMemo.memoType).toBe("text");
    expect(textMemo.memoValue).toBe("anchor-ref-12345678901234567");

    // >28 bytes must throw, never truncate
    expect(() =>
      buildStellarMemo("text", "12345678901234567890123456789")
    ).toThrow(Sep24WithdrawalError);

    const hex64 = "ab".repeat(32);
    const hashHex = buildStellarMemo("hash", hex64);
    expect(hashHex.memoType).toBe("hash");
    expect(hashHex.memoValue).toBe(hex64);

    // 32-byte base64 memo
    const bytes = new Uint8Array(32).fill(0xcd);
    const b64 = Buffer.from(bytes).toString("base64");
    const hashB64 = buildStellarMemo("hash", b64);
    expect(hashB64.memoType).toBe("hash");
    expect(hashB64.memoValue).toBe("cd".repeat(32));

    // Wrong length base64 must reject
    expect(() =>
      buildStellarMemo("hash", Buffer.from(new Uint8Array(16)).toString("base64"))
    ).toThrow(Sep24WithdrawalError);
  });
});

describe("SEP-24 pre-flight checks (#771)", () => {
  const cap: Sep24AssetCapability = {
    assetCode: "USDC",
    assetIssuer: ISSUER_ACCOUNT,
    enabled: true,
    minAmount: 10_0000000n,
    maxAmount: 1000_0000000n,
    feeFixed: 2_0000000n,
  };

  it("blocks unsupported assets, out-of-limits amounts with limits shown, and missing trustline", () => {
    const unsupported = runSep24Preflight({
      assetCode: "EURC",
      decimals: 7,
      amount: 50_0000000n,
      availableBalance: 100_0000000n,
      hasTrustline: true,
      capability: null,
    });
    expect(unsupported.ok).toBe(false);
    expect(unsupported.errors[0]).toContain("not supported");

    const tooLow = runSep24Preflight({
      assetCode: "USDC",
      decimals: 7,
      amount: 5_0000000n,
      availableBalance: 100_0000000n,
      hasTrustline: true,
      capability: cap,
    });
    expect(tooLow.ok).toBe(false);
    expect(tooLow.errors[0]).toContain("10 USDC");

    const tooHigh = runSep24Preflight({
      assetCode: "USDC",
      decimals: 7,
      amount: 1500_0000000n,
      availableBalance: 2000_0000000n,
      hasTrustline: true,
      capability: cap,
    });
    expect(tooHigh.ok).toBe(false);
    expect(tooHigh.errors[0]).toContain("1000 USDC");

    const noTrustline = runSep24Preflight({
      assetCode: "USDC",
      decimals: 7,
      amount: 50_0000000n,
      availableBalance: 100_0000000n,
      hasTrustline: false,
      capability: cap,
    });
    expect(noTrustline.ok).toBe(false);
    expect(noTrustline.errors[0]).toContain("trustline");
  });

  it("warns when amount is below fee-efficient threshold implied by fee_fixed", () => {
    const res = runSep24Preflight({
      assetCode: "USDC",
      decimals: 7,
      amount: 12_0000000n, // feeFixed=2, 10x threshold=20
      availableBalance: 100_0000000n,
      hasTrustline: true,
      capability: cap,
    });
    expect(res.ok).toBe(true);
    expect(res.warnings.length).toBe(1);
    expect(res.warnings[0]).toContain("2 USDC");
    expect(res.warnings[0]).toContain("20 USDC");
  });
});

describe("Sep24WithdrawalFlow end-to-end state machine (#771)", () => {
  it("runs happy path end-to-end: initiate -> hosted flow -> exact memo payment -> completed", async () => {
    const state: MockAnchorState = {
      initiateCalls: 0,
      statusCursor: 0,
      statusSequence: [
        { id: "tx-anchor-1", status: "incomplete" },
        {
          id: "tx-anchor-1",
          status: "pending_user_transfer_start",
          withdraw_anchor_account: ANCHOR_ACCOUNT,
          withdraw_memo: "424242",
          withdraw_memo_type: "id",
          amount_in: "50",
          amount_in_asset: `stellar:USDC:${ISSUER_ACCOUNT}`,
        },
        {
          id: "tx-anchor-1",
          status: "pending_user_transfer_start",
          withdraw_anchor_account: ANCHOR_ACCOUNT,
          withdraw_memo: "424242",
          withdraw_memo_type: "id",
          amount_in: "50",
          amount_in_asset: `stellar:USDC:${ISSUER_ACCOUNT}`,
        },
        { id: "tx-anchor-1", status: "pending_anchor" },
        { id: "tx-anchor-1", status: "completed" },
      ],
    };

    const storage = createMemoryStorage();
    const openWindow = vi.fn(() => ({ closed: false }));
    const flow = new Sep24WithdrawalFlow({
      streamId: "stream-1",
      homeDomain: "anchor.example.test",
      account: USER_ACCOUNT,
      assetCode: "USDC",
      assetIssuer: ISSUER_ACCOUNT,
      decimals: 7,
      getAuthToken: () => "jwt-token-in-memory",
      fetchFn: makeMockAnchorFetch(state),
      storage,
      openWindow,
      sleep: async () => {},
    });

    const initiated = await flow.initiate({
      amount: 50_0000000n,
      availableBalance: 100_0000000n,
      hasTrustline: true,
    });
    expect(initiated.state).toBe("awaiting-hosted-flow");
    expect(initiated.transactionId).toBe("tx-anchor-1");
    expect(openWindow).toHaveBeenCalledWith(
      "https://anchor.example.test/interactive?id=tx-anchor-1",
      "_blank",
      "noopener,noreferrer"
    );

    const ready = await flow.pollUntilPaymentReady({ intervalMs: 0 });
    expect(ready.session.state).toBe("awaiting-payment");

    const submitPayment = vi.fn(async (instruction) => {
      expect(instruction.destination).toBe(ANCHOR_ACCOUNT);
      expect(instruction.amount).toBe(50_0000000n);
      expect(instruction.assetCode).toBe("USDC");
      expect(instruction.memoType).toBe("id");
      expect(instruction.memoValue).toBe("424242");
      return { hash: "stellar-tx-hash-001" };
    });

    const submitted = await flow.submitAnchorPayment({
      payerAccount: USER_ACCOUNT,
      submitPayment,
    });
    expect(submitted.state).toBe("payment-submitted");
    expect(submitted.stellarTxHash).toBe("stellar-tx-hash-001");
    expect(submitPayment).toHaveBeenCalledTimes(1);

    const completed = await flow.pollUntilCompleted({ intervalMs: 0 });
    expect(completed.state).toBe("completed");
    expect(state.initiateCalls).toBe(1);
  });

  it("resumes from persisted transaction id across reload without creating a duplicate transaction", async () => {
    const state: MockAnchorState = {
      initiateCalls: 0,
      statusCursor: 0,
      statusSequence: [
        {
          id: "tx-anchor-1",
          status: "pending_user_transfer_start",
          withdraw_anchor_account: ANCHOR_ACCOUNT,
          withdraw_memo: "ref-reload",
          withdraw_memo_type: "text",
          amount_in: "25",
        },
      ],
    };
    const storage = createMemoryStorage();
    const fetchFn = makeMockAnchorFetch(state);

    // First instance initiates (and popup gets blocked)
    const flow1 = new Sep24WithdrawalFlow({
      streamId: "stream-reload",
      homeDomain: "anchor.example.test",
      account: USER_ACCOUNT,
      assetCode: "USDC",
      decimals: 7,
      getAuthToken: () => "jwt-token",
      fetchFn,
      storage,
      openWindow: () => null,
      sleep: async () => {},
    });
    const first = await flow1.initiate({
      amount: 25_0000000n,
      availableBalance: 100_0000000n,
      hasTrustline: true,
    });
    expect(first.popupBlocked).toBe(true);
    expect(state.initiateCalls).toBe(1);

    // Simulated page reload: new flow instance with same storage
    const flow2 = new Sep24WithdrawalFlow({
      streamId: "stream-reload",
      homeDomain: "anchor.example.test",
      account: USER_ACCOUNT,
      assetCode: "USDC",
      decimals: 7,
      getAuthToken: () => "jwt-token",
      fetchFn,
      storage,
      sleep: async () => {},
    });

    // Calling initiate again returns existing active session (no duplicate anchor tx)
    const resumedInit = await flow2.initiate({
      amount: 25_0000000n,
      availableBalance: 100_0000000n,
      hasTrustline: true,
    });
    expect(resumedInit.transactionId).toBe("tx-anchor-1");
    expect(state.initiateCalls).toBe(1);

    const synced = await flow2.syncStatus();
    expect(synced.session.state).toBe("awaiting-payment");
  });

  it("guards duplicate concurrent initiate clicks with at most one anchor transaction", async () => {
    const state: MockAnchorState = {
      initiateCalls: 0,
      statusCursor: 0,
      statusSequence: [],
    };
    const flow = new Sep24WithdrawalFlow({
      streamId: "stream-dup",
      homeDomain: "anchor.example.test",
      account: USER_ACCOUNT,
      assetCode: "USDC",
      decimals: 7,
      getAuthToken: () => "jwt-token",
      fetchFn: makeMockAnchorFetch(state),
      storage: createMemoryStorage(),
      sleep: async () => {},
    });

    const [a, b] = await Promise.all([
      flow.initiate({
        amount: 25_0000000n,
        availableBalance: 100_0000000n,
        hasTrustline: true,
      }),
      flow.initiate({
        amount: 25_0000000n,
        availableBalance: 100_0000000n,
        hasTrustline: true,
      }),
    ]);
    expect(state.initiateCalls).toBe(1);
    expect(a.transactionId).toBe(b.transactionId);
  });

  it("aborts before signing on amount, asset, memo, or payer account mismatch", () => {
    const session = {
      sessionKey: "k",
      streamId: "s",
      homeDomain: "anchor.example.test",
      account: USER_ACCOUNT,
      assetCode: "USDC",
      assetIssuer: ISSUER_ACCOUNT,
      decimals: 7,
      amount: (50_0000000n).toString(),
      amountDecimal: "50",
      state: "awaiting-payment" as const,
      transactionId: "tx-1",
      updatedAt: 0,
    };

    // Amount mismatch
    expect(() =>
      buildVerifiedAnchorPayment(
        session,
        {
          id: "tx-1",
          status: "pending_user_transfer_start",
          withdraw_anchor_account: ANCHOR_ACCOUNT,
          withdraw_memo: "123",
          withdraw_memo_type: "id",
          amount_in: "99",
        },
        USER_ACCOUNT
      )
    ).toThrow(/does not match initiated amount/);

    // Asset mismatch
    expect(() =>
      buildVerifiedAnchorPayment(
        session,
        {
          id: "tx-1",
          status: "pending_user_transfer_start",
          withdraw_anchor_account: ANCHOR_ACCOUNT,
          withdraw_memo: "123",
          withdraw_memo_type: "id",
          amount_in: "50",
          amount_in_asset: "stellar:EURC:GABC",
        },
        USER_ACCOUNT
      )
    ).toThrow(/does not match initiated asset/);

    // Payer account mismatch
    expect(() =>
      buildVerifiedAnchorPayment(
        session,
        {
          id: "tx-1",
          status: "pending_user_transfer_start",
          withdraw_anchor_account: ANCHOR_ACCOUNT,
          withdraw_memo: "123",
          withdraw_memo_type: "id",
          amount_in: "50",
        },
        OTHER_ACCOUNT
      )
    ).toThrow(/differs from the SEP-10 authenticated account/);
  });

  it("detects expired anchor session, blocks payment, and allows clean restart", async () => {
    const state: MockAnchorState = {
      initiateCalls: 0,
      statusCursor: 0,
      statusSequence: [{ id: "tx-anchor-1", status: "expired" }],
    };
    const flow = new Sep24WithdrawalFlow({
      streamId: "stream-exp",
      homeDomain: "anchor.example.test",
      account: USER_ACCOUNT,
      assetCode: "USDC",
      decimals: 7,
      getAuthToken: () => "jwt-token",
      fetchFn: makeMockAnchorFetch(state),
      storage: createMemoryStorage(),
      sleep: async () => {},
    });

    await flow.initiate({
      amount: 50_0000000n,
      availableBalance: 100_0000000n,
      hasTrustline: true,
    });

    const submitPayment = vi.fn();
    await expect(
      flow.submitAnchorPayment({
        payerAccount: USER_ACCOUNT,
        submitPayment,
      })
    ).rejects.toThrow(/expired/i);
    expect(submitPayment).not.toHaveBeenCalled();

    const loaded = flow.loadSession();
    expect(loaded?.expired).toBe(true);
    expect(loaded?.state).toBe("failed");

    flow.restart();
    expect(flow.loadSession()).toBeNull();
  });
});

