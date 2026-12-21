/**
 * Guided trustline setup: state machine, bounded re-check polling, and the
 * orchestration that signs through the injected wallet signer (issue #865).
 *
 * Safety properties:
 *  - the app never holds keys: signing goes through the wallet adapter;
 *  - only `missing` offers setup; `unauthorized` (issuer must act) and every
 *    other state never loops or tries to grant authorization;
 *  - the original stream/claim transaction is never auto-submitted: success
 *    only tells the user they may retry.
 */
import {
  classifyTrustline,
  needsAssistant,
  parseAssetName,
  trustlineExists,
  type AccountLookup,
  type AssetIdentity,
  type TrustlineStatus,
} from "./trustline";


export type Phase =
  | { kind: "checking" }
  | { kind: "status"; status: TrustlineStatus }
  | { kind: "wrong-network" }
  | { kind: "awaiting-signature" }
  | { kind: "submitting" }
  | { kind: "confirming" }
  /** Submitted but not yet visible within the polling window. */
  | { kind: "still-pending" }
  | { kind: "confirmed"; status: TrustlineStatus }
  | { kind: "rejected" }
  | { kind: "failed"; message: string };

export type Event =
  | { type: "CHECK_START" }
  | { type: "CHECK_DONE"; status: TrustlineStatus; onWrongNetwork: boolean }
  | { type: "SIGN_START" }
  | { type: "SIGNED" }
  | { type: "SIGN_REJECTED" }
  | { type: "FAILED"; message: string }
  | { type: "SUBMITTED" }
  | { type: "CONFIRMED"; status: TrustlineStatus }
  | { type: "TIMED_OUT" };

export const INITIAL_PHASE: Phase = { kind: "checking" };

export function reduce(phase: Phase, event: Event): Phase {
  switch (event.type) {
    case "CHECK_START":
      return phase.kind === "status" || phase.kind === "failed" || phase.kind === "rejected" ||
        phase.kind === "wrong-network"
        ? { kind: "checking" }
        : phase;
    case "CHECK_DONE": {
      // A re-check never interrupts an in-flight signature or submission.
      if (
        phase.kind === "awaiting-signature" ||
        phase.kind === "submitting" ||
        phase.kind === "confirming"
      ) {
        return phase;
      }
      // The trustline appeared (late confirmation, or created in another
      // tab/wallet while the assistant was open): report it as ready.
      const wasBlocked =
        phase.kind === "still-pending" ||
        phase.kind === "wrong-network" ||
        phase.kind === "failed" ||
        phase.kind === "rejected" ||
        (phase.kind === "status" && needsAssistant(phase.status));
      if (wasBlocked && trustlineExists(event.status)) {
        return { kind: "confirmed", status: event.status };
      }
      if (event.onWrongNetwork && event.status.kind === "missing") {
        return { kind: "wrong-network" };
      }
      return { kind: "status", status: event.status };
    }
    case "SIGN_START":
      return phase.kind === "status" && phase.status.kind === "missing"
        ? { kind: "awaiting-signature" }
        : phase;
    case "SIGNED":
      return phase.kind === "awaiting-signature" ? { kind: "submitting" } : phase;
    case "SIGN_REJECTED":
      return phase.kind === "awaiting-signature" ? { kind: "rejected" } : phase;
    case "FAILED":
      return { kind: "failed", message: event.message };
    case "SUBMITTED":
      return phase.kind === "submitting" ? { kind: "confirming" } : phase;
    case "CONFIRMED":
      return { kind: "confirmed", status: event.status };
    case "TIMED_OUT":
      return phase.kind === "confirming" ? { kind: "still-pending" } : phase;
  }
}

/** True when the wallet's rejection (not a chain failure) caused `err`. */
export function isRejection(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /reject|declin|denied|cancel|refus/i.test(msg);
}

export interface PollOptions {
  intervalMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export const POLL_INTERVAL_MS = 3_000;
export const POLL_TIMEOUT_MS = 60_000;

/**
 * Re-reads status until the trustline entry shows up or the timeout elapses.
 * Returns the status once it exists, or `null` on timeout. Bounded: never
 * loops forever and never resubmits anything.
 */
export async function pollForTrustline(
  read: () => Promise<TrustlineStatus>,
  opts: PollOptions = {}
): Promise<TrustlineStatus | null> {
  const interval = opts.intervalMs ?? POLL_INTERVAL_MS;
  const timeout = opts.timeoutMs ?? POLL_TIMEOUT_MS;
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const deadline = now() + timeout;
  for (;;) {
    const status = await read();
    if (trustlineExists(status)) return status;
    if (now() + interval > deadline) return null;
    await sleep(interval);
  }
}

export interface AssistantDeps {
  readAssetName(token: string): Promise<string | null>;
  /** Derives the real SAC contract id for a classic asset on this network. */
  contractIdFor(code: string, issuer: string): string;
  fetchAccount(address: string): Promise<AccountLookup>;
  /** Builds an unsigned `changeTrust` for the classic asset; returns XDR. */
  buildChangeTrust(address: string, code: string, issuer: string): Promise<string>;
  /** Submits a signed transaction; never throws for a rejected tx. */
  submit(signedXdr: string): Promise<{ ok: true } | { ok: false; message: string }>;
}

export interface CheckInput {
  token: string;
  address: string;
  /** Expected incoming amount in stroops, for the limit check. */
  expectedStroops?: bigint | null;
}

/** One full read: identity -> account (+ issuer flag when missing) -> status. */
export async function checkTrustline(
  deps: AssistantDeps,
  input: CheckInput
): Promise<TrustlineStatus> {
  let identity: AssetIdentity;
  try {
    identity = parseAssetName(await deps.readAssetName(input.token));
  } catch {
    return { kind: "unverified" };
  }
  if (identity.kind !== "classic") return classifyTrustline({ identity, account: { kind: "error" } });
  // `name()` is self-reported, so any contract can claim to be CODE:ISSUER.
  // Only treat the token as that asset when its contract id is the real SAC.
  try {
    if (deps.contractIdFor(identity.code, identity.issuer) !== input.token) return { kind: "unverified" };
  } catch {
    return { kind: "unverified" };
  }
  const account = await deps.fetchAccount(input.address).catch((): AccountLookup => ({ kind: "error" }));
  let issuerAuthRequired: boolean | null = null;
  const first = classifyTrustline({ identity, account, expectedStroops: input.expectedStroops });
  if (first.kind === "missing") {
    const issuer = await deps.fetchAccount(identity.issuer).catch((): AccountLookup => ({ kind: "error" }));
    issuerAuthRequired = issuer.kind === "ok" ? Boolean(issuer.account.flags?.auth_required) : null;
    return { ...first, issuerAuthRequired };
  }
  return first;
}

export interface SetupInput extends CheckInput {
  status: Extract<TrustlineStatus, { kind: "missing" }>;
  sign(xdr: string): Promise<string>;
  dispatch(event: Event): void;
  poll?: PollOptions;
}

/**
 * Runs the user-initiated setup: build -> sign in wallet -> submit -> bounded
 * re-check. Dispatches events; resolves when the flow reaches a final phase.
 * Does NOT retry the original stream/claim transaction.
 */
export async function runTrustlineSetup(deps: AssistantDeps, input: SetupInput): Promise<void> {
  const { dispatch, status } = input;
  dispatch({ type: "SIGN_START" });
  let signed: string;
  try {
    const xdr = await deps.buildChangeTrust(input.address, status.code, status.issuer);
    signed = await input.sign(xdr);
    dispatch({ type: "SIGNED" });
  } catch (err) {
    if (isRejection(err)) dispatch({ type: "SIGN_REJECTED" });
    else dispatch({ type: "FAILED", message: err instanceof Error ? err.message : String(err) });
    return;
  }
  const sent = await deps.submit(signed).catch(
    (err): { ok: false; message: string } => ({
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    })
  );
  if (!sent.ok) {
    dispatch({ type: "FAILED", message: sent.message });
    return;
  }
  dispatch({ type: "SUBMITTED" });
  const result = await pollForTrustline(() => checkTrustline(deps, input), input.poll);
  if (result === null) dispatch({ type: "TIMED_OUT" });
  else dispatch({ type: "CONFIRMED", status: result });
}
