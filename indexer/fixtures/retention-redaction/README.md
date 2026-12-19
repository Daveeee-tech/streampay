# Retention and redaction fixtures (#874)

Inputs and goldens for
[`src/retention-redaction.fixtures.test.ts`](../../src/retention-redaction.fixtures.test.ts).

| File | What it is |
| --- | --- |
| `records.json` | Hand-written inputs: stream rows, history rows, webhook endpoints, webhook payloads, analytics rows, plus near-miss and look-alike address strings. Every address is a synthetic StrKey built from repeated bytes. |
| `aged-events.json` | A small journal with records on both sides of a retention boundary (tip 1000, window 500, so the boundary ledger is 500). Integer strings in `data` are loaded as bigint. |
| `golden.json` | **Generated.** The exact output of `redactStream` / `redactEvent` / `redactWebhookEndpoint` / `redactPayload` / `redactValue` for every input in `records.json`, with redaction enabled and disabled, plus the pinned `STELLAR_ADDRESS_REGEX` and `ADDRESS_KEYS`. Bigints are written as `"<n>n"`. |

## Regenerating the goldens

Only regenerate after an intended change to `src/redaction.ts`, `src/privacy.ts`
or `records.json`:

```bash
cd indexer
npm run build
RETENTION_REDACTION_UPDATE_GOLDENS=1 node --test dist/retention-redaction.fixtures.test.js
node --test dist/retention-redaction.fixtures.test.js   # must pass without the flag
git diff fixtures/retention-redaction/golden.json
```

## Review the regenerated diff for leaks

A regenerated golden passes by construction, so the diff is the review. Before
committing it:

- Every changed `enabled` value must be at least as redacted as before. A full
  56-character `G...`/`C...` address, a muxed `M...` account, an `S...` seed,
  a `whsec_` secret, or a webhook URL path, query or `user:password@` that was
  previously masked is a leak, not a golden update.
- `disabled` values must stay byte-identical to the inputs (webhook endpoints
  are the exception: they are always projected without secret material).
- A change to `rule` (the regex or `ADDRESS_KEYS`) needs a maintainer's sign-off
  on what it newly exposes or hides.
- The leak scan in the test compares every surviving sensitive value against
  `KNOWN_EXPOSURES` in the test file. If a change removes a flagged exposure,
  delete that entry; never add an entry to make a new exposure pass without a
  maintainer agreeing it is intended.
