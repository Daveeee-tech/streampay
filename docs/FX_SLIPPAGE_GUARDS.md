# FX Slippage Guards (#801)

## Overview

`frontend/lib/fx-slippage.ts` provides a client-side slippage protection layer for conversion-adjacent flows (`path_payment` routing and `sep38_quote` anchor quotes), integrated into the stream detail page (`/stream/[id]`, `frontend/components/FxSlippageGuardPanel.tsx`), where the send asset and send amount come from the real stream (on-chain asset metadata and live `available` balance / typed withdrawal amount). When `NEXT_PUBLIC_ANCHOR_HOME_DOMAIN` is configured, the panel fetches a live SEP-38 firm quote (`frontend/lib/anchor-live.ts`: stellar.toml discovery, `POST /quote`, expired quotes rejected, exact decimal-to-smallest-units conversion that refuses to round) and fills the previewed receive amount from it, labelled with its fetch time. Otherwise previewed/executable receive amounts are entered by the user from the path-payment preview or SEP-38 quote they obtained and labelled user-entered — no amounts are hard-coded or presented as live.

> **Important:** Slippage guards enforce user-configured bounds client-side and derive on-chain operation bounds (`minReceived`). They are **not** a price or execution guarantee.

## Arithmetic & Tolerance Model

- All calculations use **integer `BigInt` arithmetic only** (never IEEE-754 floating-point).
- Default tolerance is explicit and editable (`DEFAULT_SLIPPAGE_TOLERANCE_BPS = 50n`, i.e., `0.50%`), bounded between `0` and `5000` bps (`50.00%`).
- Minimum received bound:
  $$\text{minReceived} = \left\lfloor \frac{\text{previewedReceiveAmount} \times (10000 - \text{toleranceBps})}{10000} \right\rfloor$$
- Exact signing-time deviation check via cross-multiplication:
  $$(\text{previewed} - \text{executable}) \times 10000 \le \text{previewed} \times \text{toleranceBps}$$
  A quote deviating by exactly `toleranceBps` passes; `1 bp` beyond blocks signing and prompts the user to re-preview and re-confirm.

## Re-Confirmation & Audit Summary

- Changing tolerance (`updateSlippageTolerance`) or refreshing the previewed quote (`updatePreviewedQuote`) re-derives `minReceived` and clears `confirmed`, blocking signing until the user explicitly re-confirms.
- `checkSlippageAtSigning` produces a PII-free `SlippageAuditSummary` recording `flowType`, `sendAsset`, `receiveAsset`, `sendAmount`, `previewedReceiveAmount`, `executableReceiveAmount`, `toleranceBps`, `minReceived`, `unfavorableDeviationBps`, and `decision`.
- Zero core contract (`contracts/streaming-payments`) changes are required; the Wasm size budget is untouched.
