import { Keypair, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { buildInstantiateTemplateOperation } from "./stellar-ops";

describe("buildInstantiateTemplateOperation", () => {
  it("calls instantiate_template with pinned lineage and no locked fields", () => {
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 7));
    const sender = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey();
    const recipient = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
    const operation = buildInstantiateTemplateOperation(
      contractId,
      2,
      3,
      sender,
      recipient,
      "10000000",
      1_700_000_000n
    );
    const raw = xdr.Operation.fromXDR(operation.toXDR("base64"), "base64");
    if (raw.body.type !== "invokeHostFunction") {
      throw new Error(`expected invokeHostFunction, got ${raw.body.type}`);
    }
    const hostFunction = raw.body.invokeHostFunctionOp.hostFunction;
    if (hostFunction.type !== "hostFunctionTypeInvokeContract") {
      throw new Error(`expected invokeContract, got ${hostFunction.type}`);
    }
    const invoke = hostFunction.invokeContract;
    expect(invoke.functionName.toString()).toBe("instantiate_template");
    // (template_id, version, sender, recipient, deposit, start_time) —
    // token/duration/cancelable/oracle come from the template onchain.
    expect(invoke.args.map((arg) => scValToNative(arg))).toEqual([
      2,
      3,
      sender,
      recipient,
      10_000_000n,
      1_700_000_000n,
    ]);
  });
});
