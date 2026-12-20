# Off-Ramp Conformance Vectors (`streampay-offramp-conformance/v1`)

Language-neutral JSON conformance vectors (`vectors.json`) specifying expected behavior for all StreamPay SDKs (TypeScript, Python, Rust, React) implementing the anchor-agnostic SEP off-ramp surface:

1. **SEP-1 Discovery (`discovery`)**: Parsing `stellar.toml` fields (`TRANSFER_SERVER_SEP0024`, `WEB_AUTH_ENDPOINT`, `ANCHOR_QUOTE_SERVER`, `SIGNING_KEY`, `NETWORK_PASSPHRASE`), stripping inline comments and trailing slashes, and ignoring table sections.
2. **SEP-10 Challenge Verification (`sep10Challenges`)**: Accept and reject cases (valid challenge, non-zero sequence number, wrong anchor signature, expired timebounds, client account mismatch, home-domain mismatch, non-`manageData` first op).
3. **SEP-24 Status Mapping (`sep24StatusMapping`)**: Canonical mapping from raw anchor status strings to normalized semantic states.
4. **SEP-38 Indicative Quote Normalization (`sep38QuoteNormalization`)**: Handling standard and draft-variant indicative quote payloads without crashing.

All keys, domains, and transaction XDRs in `vectors.json` are synthetic test data. StreamPay never names a specific anchor partner, never holds fiat, and never collects or stores KYC/bank details.

