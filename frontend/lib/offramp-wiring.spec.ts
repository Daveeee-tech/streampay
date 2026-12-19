import { describe, expect, it, vi } from "vitest";

import {
  EMPTY_OFFRAMP_STORE,
  initialRuleState,
  type OfframpRule,
  type OfframpStore,
  type SepAnchorClient,
} from "./offramp-rules";
import {
  createPromptClaimPreparer,
  LiveSepAnchorClient,
  preparePendingOfframp,
  resolveOfframpPending,
  runOfframpPoll,
  smallestUnitsToDecimal,
  type OfframpWiringDeps,
} from "./offramp-wiring";

const OWNER = "GOWNERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const T0 = 1_800_000_000;

function makeRule(overrides: Partial<OfframpRule> = {}): OfframpRule {
  return {
    id: "rule-1",
    ownerAddress: OWNER,
    scope: { kind: "stream", streamId: "42" },
    assetCode: "USDC",
    trigger: { kind: "threshold", threshold: 1000n },
    target: {
      anchorHomeDomain: "anchor.example.com",
      sellAsset: "stellar:USDC:GISSUER",
      buyAsset: "iso4217:NGN",
      countryCode: "NG",
    },
    minPerExecution: 100n,
    maxPerExecution: 600n,
    cooldownSeconds: 3600,
    expiresAt: null,
    enabled: true,
    dailyCap: null,
    weeklyCap: null,
    maxFeeShareBps: 500,
    authority: {
      id: "auth-1",
      kind: "signed-claim-intent",
      grantedAt: T0 - 86_400,
      expiresAt: null,
      streamId: "42",
      maxAmountPerExecution: null,
    },
    createdAt: T0 - 86_400,
    updatedAt: T0 - 86_400,
    ...overrides,
  };
}

function makeStore(rule: OfframpRule, overrides: Partial<OfframpStore> = {}): OfframpStore {
  return {
    ...EMPTY_OFFRAMP_STORE,
    rules: [rule],
    states: { [rule.id]: initialRuleState(rule, T0) },
    auditLog: [],
    ...overrides,
  };
}

function fakeAnchor(overrides: Partial<SepAnchorClient> = {}): SepAnchorClient {
  return {
    checkHealth: vi.fn(async () => ({ healthy: true })),
    initiateWithdrawInteractive: vi.fn(async () => ({
      anchorTxId: "anchor-tx-1",
      interactiveUrl: "https://anchor.example.com/kyc/1",
      status: "interactive_customer_info_needed",
    })),
    ...overrides,
  };
}

function makeDeps(
  overrides: Partial<OfframpWiringDeps> = {},
  claimed: Set<string> = new Set()
): OfframpWiringDeps {
  return {
    anchorClient: fakeAnchor(),
    claimPreparer: createPromptClaimPreparer({
      claimedIdempotencyKeys: () => claimed,
    }),
    observeAnchor: vi.fn(async () => ({ healthy: true, fixedFee: 10n })),
    ...overrides,
  };
}

function poll(store: OfframpStore, deps: OfframpWiringDeps, overrides = {}) {
  return runOfframpPoll({
    store,
    streamId: "42",
    accountAddress: OWNER,
    streamStatus: "Active",
    available: 5000n,
    totalAccrued: 5000n,
    now: T0 + 60,
    deps,
    ...overrides,
  });
}

describe("runOfframpPoll", () => {
  it("prepares a prompt and never initiates the anchor before the user claims", async () => {
    const rule = makeRule();
    const deps = makeDeps();
    const result = await poll(makeStore(rule), deps);

    expect(result.prompts).toHaveLength(1);
    expect(result.prompts[0].stage).toBe("claim-signature");
    expect(result.prompts[0].amount).toBe("600"); // capped at maxPerExecution
    expect(result.prompts[0].message).toContain("will not sign this for you");
    // No anchor session, no signature: the claim prompt comes first.
    expect(deps.anchorClient.initiateWithdrawInteractive).not.toHaveBeenCalled();
    expect(result.store.states[rule.id].pending?.amount).toBe(600n);
    expect(result.store.auditLog.map((e) => e.outcome)).toEqual([
      "prepare",
      "prompt-required",
    ]);
    expect(result.notifications.some((n) => n.kind === "offramp-prompt")).toBe(true);
  });

  it("continues to the hosted anchor page only after the user claimed", async () => {
    const rule = makeRule();
    const claimed = new Set<string>();
    const deps = makeDeps({}, claimed);
    const first = await poll(makeStore(rule), deps);
    const prompt = first.prompts[0];

    claimed.add(prompt.idempotencyKey);
    const second = await preparePendingOfframp({
      store: first.store,
      ruleId: rule.id,
      accountAddress: OWNER,
      now: T0 + 120,
      deps,
    });

    expect(deps.anchorClient.initiateWithdrawInteractive).toHaveBeenCalledTimes(1);
    expect(second.prompts[0].stage).toBe("anchor-hosted-kyc-bank");
    expect(second.prompts[0].interactiveUrl).toBe("https://anchor.example.com/kyc/1");
    expect(second.prompts[0].manualSteps.join(" ")).toContain("KYC");
    expect(second.store.states[rule.id].pending?.anchorTxId).toBe("anchor-tx-1");
  });

  it("kill switch blocks preparation and anchor contact", async () => {
    const rule = makeRule();
    const deps = makeDeps();
    const result = await poll(makeStore(rule, { killSwitch: true }), deps);

    expect(result.prompts).toHaveLength(0);
    expect(result.store.states[rule.id].pending).toBeNull();
    expect(result.store.auditLog.at(-1)?.reason).toBe("kill-switch");
    expect(deps.observeAnchor).not.toHaveBeenCalled();
    expect(deps.anchorClient.initiateWithdrawInteractive).not.toHaveBeenCalled();
  });

  it("fails closed when the anchor fee is unknown", async () => {
    const rule = makeRule();
    const deps = makeDeps({
      observeAnchor: vi.fn(async () => ({
        healthy: true,
        fixedFee: null,
        detail: "fee not published",
      })),
    });
    const result = await poll(makeStore(rule), deps);

    expect(result.prompts).toHaveLength(0);
    expect(result.store.states[rule.id].pending).toBeNull();
    expect(result.store.auditLog.at(-1)?.reason).toBe("fee-unknown");
    expect(result.messages).toContain("fee not published");
  });

  it("suspends the rule when the stream is paused", async () => {
    const rule = makeRule();
    const result = await poll(makeStore(rule), makeDeps(), {
      streamStatus: "Paused",
    });

    expect(result.store.states[rule.id].suspended?.reason).toBe("stream-paused");
    expect(result.prompts).toHaveLength(0);
  });

  it("does not evaluate account-scoped rules against one stream", async () => {
    const rule = makeRule({ scope: { kind: "account" } });
    const deps = makeDeps();
    const result = await poll(makeStore(rule), deps);

    expect(result.prompts).toHaveLength(0);
    expect(result.store.auditLog).toHaveLength(0);
    expect(deps.observeAnchor).not.toHaveBeenCalled();
  });

  it("does not evaluate rules for other streams", async () => {
    const rule = makeRule({ scope: { kind: "stream", streamId: "99" } });
    const result = await poll(makeStore(rule), makeDeps());
    expect(result.store.auditLog).toHaveLength(0);
    expect(result.prompts).toHaveLength(0);
  });

  it("aborts cleanly when the anchor turns unhealthy before initiation", async () => {
    const rule = makeRule();
    const claimed = new Set<string>();
    let healthy = true;
    const deps = makeDeps(
      {
        anchorClient: fakeAnchor({
          checkHealth: vi.fn(async () =>
            healthy ? { healthy: true } : { healthy: false, detail: "down" }
          ),
        }),
      },
      claimed
    );
    const first = await poll(makeStore(rule), deps);
    claimed.add(first.prompts[0].idempotencyKey);
    healthy = false; // flips between evaluation and initiation

    const second = await preparePendingOfframp({
      store: first.store,
      ruleId: rule.id,
      accountAddress: OWNER,
      now: T0 + 120,
      deps,
    });

    expect(second.prompts).toHaveLength(0);
    expect(second.messages[0]).toContain("unhealthy");
    expect(second.store.states[rule.id].pending).toBeNull();
    expect(second.store.states[rule.id].nextRetryAt).toBe(T0 + 120 + 3600);
    expect(deps.anchorClient.initiateWithdrawInteractive).not.toHaveBeenCalled();
  });

  it("resolveOfframpPending records completion and advances the trigger", async () => {
    const rule = makeRule();
    const first = await poll(makeStore(rule), makeDeps());
    const resolved = resolveOfframpPending({
      store: first.store,
      ruleId: rule.id,
      outcome: "completed",
      now: T0 + 300,
    });
    const state = resolved.states[rule.id];
    expect(state.pending).toBeNull();
    expect(state.executions).toHaveLength(1);
    expect(state.thresholdArmed).toBe(false);
    expect(resolved.auditLog.at(-1)?.outcome).toBe("completed");
  });
});

describe("createPromptClaimPreparer", () => {
  it("is never ready without a user claim, whatever the authority", async () => {
    const preparer = createPromptClaimPreparer({
      claimedIdempotencyKeys: () => new Set(),
    });
    const rule = makeRule();
    const result = await preparer.prepareClaim({
      rule,
      amount: 600n,
      authority: rule.authority!,
      idempotencyKey: "k1",
    });
    expect(result.kind).toBe("prompt-required");
  });
});

// ------------------------------------------------------- live anchor client --

const TOML = [
  'TRANSFER_SERVER_SEP0024 = "https://anchor.example.com/sep24"',
  'WEB_AUTH_ENDPOINT = "https://anchor.example.com/auth"',
].join("\n");

function anchorFetch(info: unknown, interactive?: unknown) {
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    if (href.endsWith("/.well-known/stellar.toml")) {
      return new Response(TOML, { status: 200 });
    }
    if (href.endsWith("/sep24/info")) {
      return new Response(JSON.stringify(info), { status: 200 });
    }
    if (href.endsWith("/sep24/transactions/withdraw/interactive")) {
      expect(init?.method).toBe("POST");
      return new Response(JSON.stringify(interactive), { status: 200 });
    }
    throw new Error(`unexpected fetch ${href}`);
  }) as unknown as typeof fetch;
}

describe("LiveSepAnchorClient", () => {
  const target = makeRule().target;

  it("reads health and fixed fee from SEP-24 /info in smallest units", async () => {
    const client = new LiveSepAnchorClient({
      fetchFn: anchorFetch({
        withdraw: { USDC: { enabled: true, fee_fixed: 0.1, fee_percent: 1 } },
      }),
      assetDecimals: () => 7,
    });
    const observation = await client.observe(target, "USDC");
    expect(observation.healthy).toBe(true);
    expect(observation.fixedFee).toBe(1_000_000n); // 0.1 at 7 decimals
  });

  it("reports unhealthy for a disabled or unlisted asset, unknown fee otherwise", async () => {
    const disabled = new LiveSepAnchorClient({
      fetchFn: anchorFetch({ withdraw: { USDC: { enabled: false } } }),
      assetDecimals: () => 7,
    });
    expect((await disabled.observe(target, "USDC")).healthy).toBe(false);

    const noFee = new LiveSepAnchorClient({
      fetchFn: anchorFetch({ withdraw: { USDC: { enabled: true, fee_percent: 1 } } }),
      assetDecimals: () => 7,
    });
    const observation = await noFee.observe(target, "USDC");
    expect(observation.healthy).toBe(true);
    expect(observation.fixedFee).toBeNull(); // percent-only: ceiling unverifiable
  });

  it("fails closed on discovery/network errors instead of throwing", async () => {
    const client = new LiveSepAnchorClient({
      fetchFn: vi.fn(async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
      assetDecimals: () => 7,
    });
    const observation = await client.observe(target, "USDC");
    expect(observation.healthy).toBeNull();
    expect(observation.fixedFee).toBeNull();
    expect(observation.detail).toContain("offline");
  });

  it("refuses to initiate without a SEP-10 token", async () => {
    const fetchFn = anchorFetch({ withdraw: { USDC: { enabled: true } } });
    const client = new LiveSepAnchorClient({
      fetchFn,
      authToken: () => undefined,
      assetDecimals: () => 7,
    });
    await expect(
      client.initiateWithdrawInteractive({
        target,
        amount: 600n,
        assetCode: "USDC",
        accountAddress: OWNER,
        idempotencyKey: "k1",
      })
    ).rejects.toThrow(/SEP-10 token/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("initiates the interactive withdraw with exact decimal amount and bearer token", async () => {
    let seenBody = "";
    let seenAuth = "";
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.endsWith("/.well-known/stellar.toml")) return new Response(TOML);
      seenBody = String(init?.body ?? "");
      seenAuth = String((init?.headers as Record<string, string>).Authorization);
      return new Response(
        JSON.stringify({
          type: "interactive_customer_info_needed",
          url: "https://anchor.example.com/kyc/9",
          id: "tx-9",
        })
      );
    }) as unknown as typeof fetch;
    const client = new LiveSepAnchorClient({
      fetchFn,
      authToken: () => "jwt-token",
      assetDecimals: () => 7,
    });
    const session = await client.initiateWithdrawInteractive({
      target,
      amount: 12_500_000n,
      assetCode: "USDC",
      accountAddress: OWNER,
      idempotencyKey: "k1",
    });
    expect(session.anchorTxId).toBe("tx-9");
    expect(session.interactiveUrl).toBe("https://anchor.example.com/kyc/9");
    expect(seenAuth).toBe("Bearer jwt-token");
    const params = new URLSearchParams(seenBody);
    expect(params.get("amount")).toBe("1.25");
    expect(params.get("asset_code")).toBe("USDC");
    expect(params.get("account")).toBe(OWNER);
  });

  it("rejects a non-HTTPS interactive URL", async () => {
    const client = new LiveSepAnchorClient({
      fetchFn: anchorFetch(
        { withdraw: { USDC: { enabled: true } } },
        { type: "interactive_customer_info_needed", url: "http://evil.example.com/kyc", id: "tx-1" }
      ),
      authToken: () => "jwt-token",
      assetDecimals: () => 7,
    });
    await expect(
      client.initiateWithdrawInteractive({
        target,
        amount: 600n,
        assetCode: "USDC",
        accountAddress: OWNER,
        idempotencyKey: "k1",
      })
    ).rejects.toThrow(/non-HTTPS/);
  });
});

describe("smallestUnitsToDecimal", () => {
  it("converts exactly without floats", () => {
    expect(smallestUnitsToDecimal(12_500_000n, 7)).toBe("1.25");
    expect(smallestUnitsToDecimal(10_000_000n, 7)).toBe("1");
    expect(smallestUnitsToDecimal(1n, 7)).toBe("0.0000001");
    expect(smallestUnitsToDecimal(600n, 0)).toBe("600");
  });
});
