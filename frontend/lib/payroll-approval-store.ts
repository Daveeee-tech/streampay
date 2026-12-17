/**
 * Persistence + release gating for payroll maker-checker approvals
 * (issue #780), wiring `lib/payroll-approvals` into the real payroll
 * batch form.
 *
 * State (per-maker policies, runs, approvals, audit log) persists in
 * localStorage, scoped by network, following the `lib/storage.ts`
 * pattern. This is a client-side org workspace: the maker requests
 * approval in this browser, checkers connect their own wallets in the
 * same browser to decide, and the release action in the batch form
 * consults `payrollReleaseGate` before submitting. Moving this state
 * server-side (so checkers can decide from their own machines, and
 * notification intents can reach `lib/notifications/`) is future work;
 * the pure rules in `lib/payroll-approvals` are shared either way.
 *
 * Release safety properties enforced here:
 *  - a run instance is consumed on execution — the same approved batch
 *    cannot be released twice, and an identical future payroll gets a
 *    fresh run instance (new `instanceId`, bound into the approval
 *    hash) needing its own quorum;
 *  - `cancelable` is part of the approved content, so flipping it after
 *    quorum re-blocks release;
 *  - approvals are pinned to the app network passphrase — a testnet
 *    approval never counts in mainnet evaluation (or vice versa);
 *  - policies are scoped per maker address. Maker-checker is opt-in
 *    per maker: a maker with no configured policy is not blocked
 *    (unrelated batch creation keeps working), while a maker with a
 *    policy fails closed above their threshold. Deleting/opting out
 *    of a policy therefore bypasses the gate — inherent to the
 *    client-side trust model documented in `lib/payroll-approvals`;
 *    server-side policy storage is the follow-up that closes it.
 */

import type { BatchStreamEntry } from "./batch";
import {
  APP_NETWORK_LABEL,
  PUBLIC_PASSPHRASE,
  TESTNET_PASSPHRASE,
} from "./network";
import {
  appendAuditEntry,
  approvalRequired,
  canExecute,
  hashPayrollRun,
  recordDecision,
  validatePolicy,
  type PayrollApproval,
  type PayrollApprovalPolicy,
  type PayrollAuditEntry,
  type PayrollRun,
  type RecordDecisionInput,
} from "./payroll-approvals";

export interface StoredPayrollRun {
  run: PayrollRun;
  approvals: PayrollApproval[];
  auditLog: PayrollAuditEntry[];
  previousRun?: PayrollRun;
  /** Unix seconds; set once the run has been released. Consumed runs
   * can never be released again. */
  executedAt?: number;
}

export interface PayrollApprovalState {
  /** Approval policy per maker address. */
  policies: Record<string, PayrollApprovalPolicy>;
  /**
   * Policy persisted before per-maker scoping existed. It is NOT
   * applied to anyone (that was the bug); the setup form pre-fills
   * from it so the maker can re-save it under their own address.
   */
  unscopedPolicy?: PayrollApprovalPolicy | null;
  runs: StoredPayrollRun[];
}

export const EMPTY_PAYROLL_APPROVAL_STATE: PayrollApprovalState = {
  policies: {},
  runs: [],
};

const NETWORK_LABEL = APP_NETWORK_LABEL;

/** Passphrase approvals are pinned to unless a caller overrides it. */
export const APP_NETWORK_PASSPHRASE =
  APP_NETWORK_LABEL === "public" ? PUBLIC_PASSPHRASE : TESTNET_PASSPHRASE;

export function payrollApprovalStorageKey(
  networkLabel: string = NETWORK_LABEL,
): string {
  return `streampay:${networkLabel}:payrollApprovals:v1`;
}

export function policyForMaker(
  state: PayrollApprovalState,
  maker: string,
): PayrollApprovalPolicy | null {
  return state.policies[maker] ?? null;
}

export function setPolicyForMaker(
  state: PayrollApprovalState,
  maker: string,
  policy: PayrollApprovalPolicy,
): PayrollApprovalState {
  return {
    ...state,
    policies: { ...state.policies, [maker]: policy },
    // Saving under a maker address adopts/replaces any legacy policy.
    unscopedPolicy: null,
  };
}

/** True once a run instance has been released (consumed). */
export function isRunExecuted(view: StoredPayrollRun): boolean {
  return (
    view.executedAt !== undefined ||
    view.auditLog.some((entry) => entry.action === "executed")
  );
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// --- Serialisation (bigints as decimal strings) ---------------------------

function serializeRun(run: PayrollRun): Record<string, unknown> {
  return {
    ...run,
    lineItems: run.lineItems.map((item) => ({
      ...item,
      amount: item.amount.toString(),
      durationSeconds: item.durationSeconds.toString(),
    })),
  };
}

function deserializeRun(raw: Record<string, unknown>): PayrollRun {
  const lineItems = (raw.lineItems as Record<string, unknown>[]).map(
    (item) => ({
      recipient: String(item.recipient),
      amount: BigInt(String(item.amount)),
      durationSeconds: BigInt(String(item.durationSeconds)),
      ...(item.label !== undefined ? { label: String(item.label) } : {}),
    }),
  );
  return {
    id: String(raw.id),
    maker: String(raw.maker),
    asset: String(raw.asset),
    lineItems,
    createdAt: Number(raw.createdAt),
    revision: Number(raw.revision),
    ...(raw.instanceId !== undefined
      ? { instanceId: String(raw.instanceId) }
      : {}),
    ...(raw.cancelable !== undefined
      ? { cancelable: Boolean(raw.cancelable) }
      : {}),
    ...(raw.note !== undefined ? { note: String(raw.note) } : {}),
  };
}

function serializePolicy(
  policy: PayrollApprovalPolicy,
): Record<string, unknown> {
  return { ...policy, thresholdAmount: policy.thresholdAmount.toString() };
}

function deserializePolicy(
  raw: Record<string, unknown>,
): PayrollApprovalPolicy {
  return {
    approvers: (raw.approvers as string[]) ?? [],
    requiredApprovals: Number(raw.requiredApprovals),
    thresholdAmount: BigInt(String(raw.thresholdAmount ?? "0")),
    approvalTtlSeconds: Number(raw.approvalTtlSeconds),
    ...(raw.delegations
      ? {
          delegations: raw.delegations as PayrollApprovalPolicy["delegations"],
        }
      : {}),
    ...(raw.allowSelfApproval !== undefined
      ? { allowSelfApproval: Boolean(raw.allowSelfApproval) }
      : {}),
  };
}

export function serializePayrollApprovalState(
  state: PayrollApprovalState,
): string {
  return JSON.stringify({
    policies: Object.fromEntries(
      Object.entries(state.policies).map(([maker, policy]) => [
        maker,
        serializePolicy(policy),
      ]),
    ),
    ...(state.unscopedPolicy
      ? { unscopedPolicy: serializePolicy(state.unscopedPolicy) }
      : {}),
    runs: state.runs.map((view) => ({
      run: serializeRun(view.run),
      approvals: view.approvals,
      auditLog: view.auditLog,
      ...(view.previousRun
        ? { previousRun: serializeRun(view.previousRun) }
        : {}),
      ...(view.executedAt !== undefined
        ? { executedAt: view.executedAt }
        : {}),
    })),
  });
}

export function deserializePayrollApprovalState(
  raw: string,
): PayrollApprovalState {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const policies: Record<string, PayrollApprovalPolicy> = {};
  const policiesRaw = parsed.policies as
    | Record<string, Record<string, unknown>>
    | undefined;
  if (policiesRaw) {
    for (const [maker, policyRaw] of Object.entries(policiesRaw)) {
      policies[maker] = deserializePolicy(policyRaw);
    }
  }
  // Legacy shape: a single unscoped `policy`. Keep it for form
  // pre-fill only; it must not gate (or unlock) any maker.
  const legacyRaw = (parsed.unscopedPolicy ?? parsed.policy) as
    | Record<string, unknown>
    | null
    | undefined;
  const unscopedPolicy = legacyRaw ? deserializePolicy(legacyRaw) : null;
  const runs = ((parsed.runs as Record<string, unknown>[]) ?? []).map(
    (view) => ({
      run: deserializeRun(view.run as Record<string, unknown>),
      approvals: (view.approvals as PayrollApproval[]) ?? [],
      auditLog: (view.auditLog as PayrollAuditEntry[]) ?? [],
      ...(view.previousRun
        ? {
            previousRun: deserializeRun(
              view.previousRun as Record<string, unknown>,
            ),
          }
        : {}),
      ...(view.executedAt !== undefined
        ? { executedAt: Number(view.executedAt) }
        : {}),
    }),
  );
  return { policies, unscopedPolicy, runs };
}

export function loadPayrollApprovalState(
  storage: StorageLike | null = defaultStorage(),
  networkLabel: string = NETWORK_LABEL,
): PayrollApprovalState {
  if (!storage) return EMPTY_PAYROLL_APPROVAL_STATE;
  try {
    const raw = storage.getItem(payrollApprovalStorageKey(networkLabel));
    return raw
      ? deserializePayrollApprovalState(raw)
      : EMPTY_PAYROLL_APPROVAL_STATE;
  } catch {
    // Corrupt local state must not crash the payroll page. It also
    // cannot gate: with no per-maker policy loaded the gate treats
    // maker-checker as not configured (see header limitation).
    return EMPTY_PAYROLL_APPROVAL_STATE;
  }
}

export function savePayrollApprovalState(
  state: PayrollApprovalState,
  storage: StorageLike | null = defaultStorage(),
  networkLabel: string = NETWORK_LABEL,
): void {
  if (!storage) return;
  try {
    storage.setItem(
      payrollApprovalStorageKey(networkLabel),
      serializePayrollApprovalState(state),
    );
  } catch {
    // Storage full/blocked: in-memory state still gates this session.
  }
}

// --- Run construction + gate ----------------------------------------------

function newInstanceId(now: number): string {
  const cryptoObj = globalThis.crypto as Crypto | undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  return `${now}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Builds the approval run for a batch exactly as the form will release
 * it, including `cancelable`. Each call mints a fresh `instanceId`
 * (unless one is supplied), so identical content released again later
 * is a different run instance whose approvals start from zero; any
 * content edit — including flipping `cancelable` — is likewise a
 * different approved content.
 */
export function batchToPayrollRun(params: {
  maker: string;
  token: string;
  entries: BatchStreamEntry[];
  cancelable?: boolean;
  instanceId?: string;
  now: number;
}): PayrollRun {
  const draft: PayrollRun = {
    id: "payroll-pending",
    maker: params.maker,
    asset: params.token,
    lineItems: params.entries.map((entry) => ({
      recipient: entry.recipient,
      amount: BigInt(entry.deposit),
      durationSeconds: BigInt(entry.duration),
    })),
    createdAt: params.now,
    revision: 1,
    instanceId: params.instanceId ?? newInstanceId(params.now),
    cancelable: params.cancelable ?? true,
  };
  return { ...draft, id: `payroll-${hashPayrollRun(draft).slice(0, 16)}` };
}

/**
 * Content identity for matching a form batch to a saved run. The
 * instance id is deliberately excluded (the form cannot know it);
 * consumption is checked separately via `isRunExecuted`.
 */
function sameRunContent(a: PayrollRun, b: PayrollRun): boolean {
  return (
    a.maker === b.maker &&
    a.asset === b.asset &&
    a.cancelable === b.cancelable &&
    a.lineItems.length === b.lineItems.length &&
    a.lineItems.every(
      (item, index) =>
        item.recipient === b.lineItems[index].recipient &&
        item.amount === b.lineItems[index].amount &&
        item.durationSeconds === b.lineItems[index].durationSeconds,
    )
  );
}

/**
 * Saves (or finds) the run for this batch and records the approval
 * request in its audit log. An unexecuted run with identical content
 * is reused (idempotent re-request); if the identical prior run was
 * already executed, a fresh run instance is created so the new
 * release needs its own quorum. Returns the next state to persist.
 */
export function requestPayrollApproval(
  state: PayrollApprovalState,
  run: PayrollRun,
  now: number,
): { state: PayrollApprovalState; run: PayrollRun; created: boolean } {
  const existing = state.runs.find(
    (view) => sameRunContent(view.run, run) && !isRunExecuted(view),
  );
  if (existing) {
    return { state, run: existing.run, created: false };
  }
  let fresh = run;
  if (state.runs.some((view) => view.run.id === fresh.id)) {
    // Id collision with a consumed instance (e.g. caller reused the
    // instance id): mint a new instance so approvals cannot replay.
    const draft: PayrollRun = {
      ...fresh,
      instanceId: `${fresh.instanceId ?? "instance"}-${state.runs.length}-${now}`,
    };
    fresh = { ...draft, id: `payroll-${hashPayrollRun(draft).slice(0, 16)}` };
  }
  let auditLog = appendAuditEntry([], {
    at: now,
    actor: fresh.maker,
    action: "run_created",
    runId: fresh.id,
    runHash: hashPayrollRun(fresh),
  });
  auditLog = appendAuditEntry(auditLog, {
    at: now,
    actor: fresh.maker,
    action: "approval_requested",
    runId: fresh.id,
    runHash: hashPayrollRun(fresh),
  });
  return {
    state: {
      ...state,
      runs: [{ run: fresh, approvals: [], auditLog }, ...state.runs],
    },
    run: fresh,
    created: true,
  };
}

export interface PayrollReleaseGate {
  allowed: boolean;
  message: string;
  /** The saved run matching this batch, when one exists. */
  run?: PayrollRun;
}

/**
 * The check the real payroll release action runs before submitting.
 * For a maker with a configured policy it fails closed: invalid
 * policy, no saved run for this exact batch content (cancelable
 * included), only an already-executed matching run, or quorum not
 * reached on the expected network all block release. Runs at/below
 * the policy threshold need no approval. A maker with no policy has
 * not opted into maker-checker and is not blocked.
 */
export function payrollReleaseGate(
  state: PayrollApprovalState,
  params: {
    maker: string;
    token: string;
    entries: BatchStreamEntry[];
    cancelable?: boolean;
    /** Network passphrase approvals must be pinned to. */
    network?: string;
    now: number;
  },
): PayrollReleaseGate {
  const policy = policyForMaker(state, params.maker);
  if (!policy) {
    return {
      allowed: true,
      message:
        "No maker-checker approval policy is configured for this maker; release is not gated. Configure a policy below to require checker quorum above a threshold.",
    };
  }
  const policyProblems = validatePolicy(policy, params.maker);
  if (policyProblems.length > 0) {
    return {
      allowed: false,
      message: `Approval policy is invalid, release blocked: ${policyProblems.join(" ")}`,
    };
  }
  const candidate = batchToPayrollRun(params);
  if (!approvalRequired(policy, candidate)) {
    return {
      allowed: true,
      message:
        "Batch total is at or below the approval threshold; no checker approval required.",
    };
  }
  const matches = state.runs.filter((view) =>
    sameRunContent(view.run, candidate),
  );
  const saved = matches.find((view) => !isRunExecuted(view));
  if (!saved) {
    if (matches.length > 0) {
      return {
        allowed: false,
        message:
          "An identical batch was already released and its approvals are consumed. Request approval again below — this release needs a fresh run and its own quorum.",
        run: matches[0].run,
      };
    }
    return {
      allowed: false,
      message:
        "This batch is above the approval threshold and has no approval request yet. Request approval below, then release once quorum is reached.",
    };
  }
  const gate = canExecute(
    policy,
    saved.run,
    saved.approvals,
    params.now,
    params.network ?? APP_NETWORK_PASSPHRASE,
  );
  return { ...gate, run: saved.run };
}

/** Records a checker decision into state; returns error message or null. */
export function applyPayrollDecision(
  state: PayrollApprovalState,
  runId: string,
  input: RecordDecisionInput,
  now: number,
  network: string = APP_NETWORK_PASSPHRASE,
): { state: PayrollApprovalState; error: string | null } {
  const view = state.runs.find((entry) => entry.run.id === runId);
  if (!view) return { state, error: `Unknown payroll run ${runId}.` };
  if (isRunExecuted(view)) {
    return {
      state,
      error: "This run was already executed; its approvals are consumed.",
    };
  }
  const policy = policyForMaker(state, view.run.maker);
  if (!policy) {
    return {
      state,
      error: "No approval policy is configured for this run's maker.",
    };
  }
  const result = recordDecision(
    policy,
    view.run,
    view.approvals,
    input,
    now,
    network,
  );
  if (!result.ok) return { state, error: result.message };
  const updated: StoredPayrollRun = {
    ...view,
    approvals: result.value.approvals,
    auditLog: appendAuditEntry(view.auditLog, result.value.audit),
  };
  return {
    state: {
      ...state,
      runs: state.runs.map((entry) =>
        entry.run.id === runId ? updated : entry,
      ),
    },
    error: null,
  };
}

/**
 * Consumes a run after a successful release: stamps `executedAt` and
 * appends the executed audit entry. Idempotent — executing an
 * already-consumed run changes nothing.
 */
export function markPayrollRunExecuted(
  state: PayrollApprovalState,
  runId: string,
  actor: string,
  now: number,
): PayrollApprovalState {
  return {
    ...state,
    runs: state.runs.map((view) =>
      view.run.id === runId && !isRunExecuted(view)
        ? {
            ...view,
            executedAt: now,
            auditLog: appendAuditEntry(view.auditLog, {
              at: now,
              actor,
              action: "executed",
              runId,
              runHash: hashPayrollRun(view.run),
            }),
          }
        : view,
    ),
  };
}
