/**
 * Signing-free Soroban operation builders for the StreamPay contract.
 *
 * This module must stay importable outside the browser bundle (parity tests,
 * headless tooling): no Freighter, no RPC, no env-derived state.
 */
import { Address, Contract, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { durationSecondsFromDays } from "./duration.ts";

export function scAddr(s: string) {
  return nativeToScVal(new Address(s), { type: "address" });
}

export function u64(id: string | number | bigint) {
  return nativeToScVal(BigInt(id), { type: "u64" });
}

export function i128(v: string) {
  return nativeToScVal(BigInt(v), { type: "i128" });
}

export function u32(v: number) {
  return nativeToScVal(BigInt(v), { type: "u32" });
}

export function buildCreateStreamOperation(
  contractId: string,
  sender: string,
  recipient: string,
  token: string,
  deposit: string,
  startTime: bigint,
  endTime: bigint,
  cancelable: boolean
): xdr.Operation {
  return new Contract(contractId).call(
    "create_stream",
    scAddr(sender),
    scAddr(recipient),
    scAddr(token),
    i128(deposit),
    u64(startTime),
    u64(endTime),
    nativeToScVal(cancelable)
  );
}

export function buildCreateStreamOperationForDays(
  contractId: string,
  sender: string,
  recipient: string,
  token: string,
  deposit: string,
  startTime: bigint,
  days: string,
  cancelable: boolean
): xdr.Operation {
  return buildCreateStreamOperation(
    contractId,
    sender,
    recipient,
    token,
    deposit,
    startTime,
    startTime + durationSecondsFromDays(days),
    cancelable
  );
}

/**
 * Instantiate an approved template (#566/#792) on the stream-admin
 * contract (templates moved there for the core Wasm-size budget): the
 * contract reads the locked token/duration/cancelable/oracle fields and
 * deposit bounds from the pinned template itself and records lineage, so
 * none of them are caller-supplied here.
 */
export function buildInstantiateTemplateOperation(
  adminContractId: string,
  templateId: number,
  templateVersion: number,
  sender: string,
  recipient: string,
  deposit: string,
  startTime: bigint
): xdr.Operation {
  return new Contract(adminContractId).call(
    "instantiate_template",
    u32(templateId),
    u32(templateVersion),
    scAddr(sender),
    scAddr(recipient),
    i128(deposit),
    u64(startTime)
  );
}

export function buildWithdrawOperation(
  contractId: string,
  streamId: string,
  amount: string
): xdr.Operation {
  return new Contract(contractId).call(
    "withdraw",
    u64(streamId),
    i128(amount)
  );
}

export function buildWithdrawMaxOperation(
  contractId: string,
  streamId: string
): xdr.Operation {
  return new Contract(contractId).call("withdraw_max", u64(streamId));
}

export function buildCancelStreamOperation(
  contractId: string,
  sender: string,
  streamId: string
): xdr.Operation {
  return new Contract(contractId).call(
    "cancel_stream",
    scAddr(sender),
    u64(streamId)
  );
}

/**
 * Builds a `withdraw_many` call on the stream-admin contract (#441):
 * claims the accrued balance of several streams in one transaction, one
 * entry per id, in request order. `strict=false` keeps partial success
 * (the call settles what it can and reports the rest per entry); `true`
 * reverts the whole call on any per-entry rejection.
 */
export function buildWithdrawManyOperation(
  adminContractId: string,
  recipient: string,
  streamIds: (string | number | bigint)[],
  strict: boolean
): xdr.Operation {
  return new Contract(adminContractId).call(
    "withdraw_many",
    scAddr(recipient),
    xdr.ScVal.scvVec(streamIds.map((id) => u64(id))),
    nativeToScVal(strict)
  );
}
