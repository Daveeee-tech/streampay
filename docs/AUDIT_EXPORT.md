# Audit log export: signed, hash-chained governance + stream trail

Issue #803. An external auditor can pull a bundle of governance actions
(policy/template/oracle changes) and stream lifecycle events from the
indexer, then verify it **offline** — no indexer, no network — against the
operator public key they pinned out of band. Export is read-only; no new
onchain state, and exports are not stored server-side.

## 1. Export

```
GET /api/audit/export?fromLedger=100&toLedger=200&limit=1000&format=json
```

| Parameter | Default | Meaning |
|---|---|---|
| `fromLedger` | certified history start | First ledger of the range (inclusive) |
| `toLedger` | indexed-through ledger | Last ledger of the range (inclusive) |
| `limit` | `1000` (max `10000`) | Records per page |
| `cursor` | — | `nextCursor` from the previous page's manifest; resumes the chain. HMAC-signed by the server — an altered cursor is refused (`400`), so records cannot be skipped into a signed manifest |
| `format` | `json` | `json` bundle, `csv` records, or `manifest` only |

The JSON bundle is `{ manifest, records }`. Records are in deterministic
order — ledger ascending, then RPC event id ascending (the id encodes
transaction/event position within its ledger) — and each record carries
`seq`, event `id`/`name`/`category`, `ledger`, `ledgerClosedAt`, `txHash`,
`contractId` (core vs admin), `streamId`, the decoded `data`, and the hash
chain links `prevHash`/`hash`. Governance, policy, template and oracle
events from **both** governed contracts are journalled by the ingester and
included; every journalled event in range is exported and categorised, so
`manifest.counts.totalInRange` reconciles exactly to the indexer's journal
count for the range.

The manifest (`streampay.audit-export/v1`) names the range, ordering, counts
(total / returned / duplicates dropped / by category / by name), the chain
head, whether the page is the final page, the resumption cursor, the
coverage section (§3), and the operator signature over all of it.
`complete` is a whole-range claim: it is only `true` when the bundle starts
at the first record (seq 0) and reaches the end. A resumed final page has
`finalPage: true, complete: false` — it proves the end of the range, not
that nothing before it was skipped, and the verifier refuses a
`complete: true` claim from any page that does not start the chain.

When scoped API keys are enabled (#811), the route requires an
`operator:admin` key by default — it is an operator surface, not a tenant
read. With API keys disabled it has no login of its own, matching the
other indexer read surfaces, and access control is the operator's network
boundary. Export cost is bounded per client by a
fixed-window rate limit (default 30 requests/minute/IP,
`AUDIT_EXPORT_RATE_LIMIT_PER_MINUTE`); excess requests answer `429` with
`Retry-After`.

`format=csv` returns the same records as CSV (`data` as canonical JSON in
one column) with `x-audit-chain-head` / `x-audit-next-cursor` headers; fetch
`format=manifest` with the same parameters for the signed manifest that
belongs to that page.

## 2. Verify offline

```sh
cd indexer
npm run audit:verify -- bundle.json --pubkey G...OPERATOR_KEY
npm run audit:verify -- records.csv --manifest manifest.json --pubkey G...OPERATOR_KEY
```

`--pubkey` is required. Without it the verifier refuses to run: a forged
bundle signed by an attacker's key would otherwise verify against the key
named in its own manifest and print OK. The only escape is an explicit
`--allow-unpinned`, which checks internal consistency only, prints a loud
warning, reports `UNPINNED` (never `OK`), proves nothing about who
signed the bundle, and exits `3` even when internally consistent — an
unpinned pass must never look like success to a script. A malformed or
truncated bundle file fails with a named error and non-zero exit, not a
stack trace.

Exit status is `0` only when everything holds against the pinned key;
each failure is named (record tampered, chain broken, sequence gap,
duplicate record id, counts not reconciling — unique records must equal
`counts.totalInRange - counts.duplicatesDropped`, duplicates dropped
being cumulative across pages — manifest signature invalid, signer not
the pinned key, completeness claimed by a page that does not start the
range). Coverage warnings
from the signed manifest are printed either way — a bundle can be authentic
and still cover a range with known gaps.

What verification proves:

1. The manifest is what the holder of the pinned operator key signed.
2. Every record hashes to its committed value and chains to its predecessor,
   in order, with no gaps, drops, insertions or reordering within the page.
3. Page counts reconcile to the records present, and a complete export's
   record count equals the manifest's journal count for the range.

What it does **not** prove: that the indexer saw every onchain event. That
is §3's job, plus the auditor's own spot-checks — every record names its
ledger, transaction hash and contract id, so any record re-derives from
Soroban RPC `getEvents` independently.

## 3. Coverage gaps are reported, never omitted

The signed manifest carries a `coverage` section: the journal floor ledger,
the certified complete-history start, the indexed-through ledger, and
explicit `warnings` when the requested range

- starts before the certified history start (or before the first journalled
  event when no certified start is recorded),
- starts before governance ingestion began — governance/policy/template/
  oracle events were not journalled at all before the indexer subscribed to
  them. `governanceIngestionStartLedger` is the start of the contiguous
  segment the ingest pipeline proved complete while subscribed to those
  names, persisted in indexer state as windows complete; individual event
  ingest (including backfilling a single old event) and a configured start
  ledger on an empty journal certify nothing. Any earlier range warns that
  governance events may be missing; if no governance-filtered window has
  ever completed the manifest says governance coverage is unverified
  instead of staying silent,
- ends past the indexed-through ledger,
- contains records journalled before contract ids were persisted (their
  emitting contract cannot be confirmed from the export alone), or
- had duplicate source rows dropped before chaining (reorg/redelivery).

An empty `warnings` array means none of those were detected — it is a
statement inside the signed manifest, so an operator cannot quietly strip
the warnings after export.

## 4. Operator key management

Same pattern as the release attestation chain
([`ATTESTATION.md`](./ATTESTATION.md)): Ed25519, domain-separated digest,
public key pinned out of band by the verifier.

- Set `AUDIT_SIGNER_SECRET` (a Stellar secret key, `S...`) in the indexer's
  environment — a secret manager, never the repo, never the database.
  `CHECKPOINT_SIGNER_SECRET` is accepted as a fallback, but a dedicated
  audit key is preferred so it can rotate independently of the checkpoint
  signer. With neither set, the route answers `503`: signing with an
  ephemeral key would produce bundles no auditor can pin.
- Publish the public key where auditors already look (release notes, the
  deployment's status page) and have them pass it as `--pubkey`; the
  verifier refuses to run without it (see §2). The page-cursor HMAC key is
  derived from the same secret under its own domain separator, so cursors
  are authenticated without reusing the manifest signing key directly.
- Rotation: provision the new secret, publish the new public key with its
  effective date, restart. Old bundles keep verifying against the old key;
  outstanding pagination cursors stop verifying, so clients restart from
  the first page;
  there is no transparency log, so two auditors comparing signer keys is
  how a silent key swap would surface.
- Compromise of the secret is indistinguishable from legitimate signing
  (same limit as `ATTESTATION.md` §4): rotate immediately, publish the
  revocation, and treat bundles signed after the compromise window as
  untrusted.

## 5. Redaction

The opposite surface from telemetry ([`PRIVACY.md`](./PRIVACY.md)): public
onchain identifiers — addresses, contract ids, tx hashes, amounts — are
exported in full, because verifying against the chain is the point. What
never leaves is offchain telemetry/PII that may have ridden along in a
payload: trace/span ids, IPs, emails, user agents and similar keys are
stripped recursively **before hashing**, so the exported record is exactly
the record the chain commits to. Key matching ignores case and separators
(`email_address`, `ipAddress`, `sender_ip` all match), and a value that is
itself an email or IP address — IPv4 or IPv6 — is dropped whatever key it
rode in under. Bare `address` is never redacted: onchain addresses are the
point of the export.

CSV cells are formula-escaped: a cell starting with `=`, `+`, `-` or `@`
is prefixed with a single quote so spreadsheets cannot execute it, and the
verifier's CSV reader strips exactly that prefix back off, keeping the
round-trip to the signed records lossless.
