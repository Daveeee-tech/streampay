"use server";

import { readApprovedTemplate, readAssetPreflight } from "@/lib/stellar-read";

import {
  fetchStreamIdsPage,
  readAvailable,
  readRefundTarget,
  readStream,
  readMultisigConfig,
  readStreamPolicy,
  readTemplatePolicyInputs,
} from "@/lib/stellar-read";
import {
  decodePaymentLinkRef,
  encodePaymentLinkRef,
  PaymentLinkData,
} from "@/lib/payment-link";
import type { StreamView } from "@/lib/stream-types";

export async function readStreamAction(streamId: string) {
  return readStream(streamId);
}

export async function readAvailableAction(streamId: string) {
  return (await readAvailable(streamId)).toString();
}

/** Fresh approved-template read for submit-time verification (#789); null fails closed. */
export async function readApprovedTemplateAction(templateId: number, version: number) {
  return readApprovedTemplate(templateId, version);
}

/** Real per-asset preflight (allowlist/balance/trustline); nulls fail closed (#796). */
export async function readAssetPreflightAction(token: string, sender: string, recipient: string) {
  return readAssetPreflight(token, sender, recipient);
}

export async function readRefundTargetAction(streamId: string) {
  return readRefundTarget(streamId);
}

export async function fetchStreamIdsPageAction(
  address: string,
  role: "recipient" | "sender",
  offset: number
) {
  return fetchStreamIdsPage(address, role, offset);
}

export async function readStreamPolicyAction(token?: string) {
  return readStreamPolicy(token);
}

/** Fail-closed policy inputs for template preflight (#793). */
export async function readTemplatePolicyAction(token: string) {
  return readTemplatePolicyInputs(token);
}

export async function readMultisigConfigAction(address: string) {
  return readMultisigConfig(address);
}

export interface PaymentLinkResolution {
  valid: boolean;
  error?: string;
  decoded?: PaymentLinkData;
  stream?: StreamView;
  available?: string;
}

export async function readPaymentLinkAction(
  ref: string
): Promise<PaymentLinkResolution> {
  const decoded = await decodePaymentLinkRef(ref);
  if (!decoded) {
    return {
      valid: false,
      error: "Malformed, invalid, or corrupted payment link reference.",
    };
  }

  try {
    const stream = await readStream(decoded.streamId);
    let available = "0";
    try {
      const availBigInt = await readAvailable(decoded.streamId);
      available = availBigInt.toString();
    } catch {
      available = "0";
    }

    return {
      valid: true,
      decoded,
      stream,
      available,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      valid: false,
      decoded,
      error: `Could not resolve stream #${decoded.streamId} on-chain: ${message}`,
    };
  }
}

export async function createPaymentLinkAction(
  streamId: string,
  recipient: string
): Promise<string> {
  return encodePaymentLinkRef({
    streamId,
    recipient,
  });
}

/** Read-only approved-template gallery snapshot (#792); degrades labelled. */
export async function readTemplateGalleryAction() {
  const { readTemplateGallery } = await import("@/lib/stellar-read");
  return readTemplateGallery();
}
