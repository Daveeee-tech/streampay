# SEP-38 Indicative FX Quote Display (Issue #797)

## Trust Model & Safety Guarantees

- **Display-only**: Indicative quotes from user-selected SEP-38 anchors (`frontend/lib/sep38-fx.ts`) are strictly for UI display. They are **never** used for on-chain amounts, accrual calculations, or settlement; signing payload XDRs remain byte-identical whether FX display is enabled or disabled.
- **No hard-coded price source**: Every quote comes from a user- or deployment-selected SEP-38 anchor endpoint and is labelled as an **indicative offer** from that anchor — not a market price or execution guarantee.
- **Staleness & mid-signing safety**: Every displayed figure includes `indicative: true`, `source`, `quotedAtIso`, `expiresAtIso`, and `ageSeconds`. Quotes past `expiresAtMs` are marked `stale: true` and hidden (`fallbackDisplay: "token_only"`). Refresh is disabled while signing is in progress (`signingInProgress: true`).
- **Exact asset/issuer & integer math**: Responses whose `sell_asset` or `buy_asset` issuer does not match the requested canonical SEP-38 identifier are rejected. Conversions use pure `bigint` fixed-point floor rounding with zero floating-point arithmetic.
- **Graceful degradation**: Any endpoint failure degrades silently to token-denominated display only.

- **HTTPS + context**: Anchor endpoints must be `https:` (plain `http:` is refused before any fetch) and every `/price` request carries the SEP-38 `context` (`sep6`/`sep24`/`sep31`, default `sep24`). Wired into the FX slippage guard panel as a display-only indicative quote from a user-chosen anchor endpoint.
