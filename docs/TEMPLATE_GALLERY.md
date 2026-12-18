# Template Marketplace Gallery (#792)

Read-only discovery of governor-approved stream templates (#566) at
`/templates`. "Marketplace" means browsing approved presets only: there are
no user listings, fees, or ratings, and the gallery never signs or submits
a transaction.

## How it reads

- `frontend/app/templates/page.tsx` renders `TemplateGallery` with the
  `readTemplateGalleryAction` server action.
- `readTemplateGallery` (`frontend/lib/stellar-read.ts`) pages through the
  admin contract's `list_templates` registry (lifecycle status:
  `Active` / `Deprecated` / `Superseded`, via
  `frontend/lib/template-registry.ts`, capped at 20 pages of 50; hitting
  the cap sets a labelled `truncated` flag), then reads each entry's body
  with `get_template(id, version)` on the streaming contract.
- Token `symbol`/`decimals` are read strictly from the token contract.
  When metadata cannot be read it stays `null`: amounts render as raw
  smallest units labelled "token metadata unavailable". No symbol or
  decimals are ever invented (the gallery deliberately does not use
  `fetchAssetMeta`, which falls back to 7 decimals).
- If the admin contract id is unset or the registry read fails, the
  snapshot is `{ status: "unavailable", reason, fetchedAt }` and the page
  shows a labelled error state with retry. Templates are never fabricated.
- Registry entries whose `get_template` body is missing or mismatched are
  skipped and counted (`skippedEntries`), and the count is labelled in the
  UI.
- Every snapshot carries `fetchedAt`; data older than
  `GALLERY_STALE_AFTER_MS` (60s) is labelled stale with a refresh prompt.

## Browsing, filtering, comparing

Pure logic lives in `frontend/lib/template-gallery.ts`:

- Search matches template id (`#2`), version (`v3`), token address,
  symbol, and status. Filters: token, duration bucket (≤1 day, 1–7 days,
  7–30 days, >30 days; upper bounds inclusive), cancelable, oracle use,
  and lifecycle status. Filters intersect.
- Deprecated and superseded templates remain visible and badged.
- Any two templates can be compared side by side (`aria-pressed` toggles,
  third selection disabled). Deposit bands are formatted with
  `formatAmount` in each token's own decimals; rate bands are
  `deposit / duration` per day computed with bigint rational arithmetic
  (`≈` marks values needing more fractional digits than shown). Amounts
  are never summed or converted across assets; cross-token comparisons
  carry an explicit note.

## Instantiation handoff

Only `Active` templates can be instantiated. The block is enforced in
logic (`buildInstantiateHandoff` throws `TemplateGalleryError`) and in the
UI (disabled button with the reason, no link), so deprecated/superseded
templates cannot reach signing through this surface.

For an Active template the handoff is a typed payload plus a link carrying
the same fields as query params to the existing stream form on `/`:

```
/?templateId=2&templateVersion=3&token=C…&durationSeconds=604800
  &cancelable=false&useOracle=false&minDeposit=7000000&maxDeposit=14000000
```

- `templateId` + `templateVersion` preserve exact lineage (pinned, never
  silently upgraded; see #789 cloning rules).
- `token`, `durationSeconds`, `cancelable`, `useOracle` are the locked,
  governance-approved fields. `minDeposit`/`maxDeposit` are the deposit
  bounds; the deposit itself is not prefilled because templates carry no
  default — the sender chooses within bounds.
- `parseInstantiateHandoffParams` is the tested, fail-closed reader for
  these params (malformed or partial links parse to `null`).

Checkout (`app/page.tsx` + `components/StreamForm.tsx`) parses the params
with `parseInstantiateHandoffParams` fail-closed: a partial/malformed link
applies no template and shows an alert instead of silently prefilling.
Token, duration, and cancelable are prefilled and locked (oracle use is
shown locked in the banner); the deposit starts empty for the sender to
choose within bounds, and an out-of-bounds deposit is rejected before any
signing. Immediately before signing the pinned template is re-read via
`readApprovedTemplateAction` (`get_template`) and
`verifyInstantiateHandoff` blocks on a missing template or any drift in
locked fields/bounds from the link (params are untrusted input). Signing
calls the contract's `instantiate_template(template_id, version, sender,
recipient, deposit, start_time)`, so the contract itself enforces the
locked fields, bounds, and deprecation state and records lineage — a
plain `create_stream` is never substituted.

## Accessibility

Labelled controls (`label`/`htmlFor`), fieldset/legend for filters,
`role="status"` live regions for loading/results/compare selection,
`role="alert"` for registry failure, `aria-pressed` compare toggles,
disabled instantiate buttons described by their reason, ordered headings
(one `h1`, card/section `h2`s), and a comparison table with caption and
scoped headers. The component spec runs axe-core (WCAG 2/2.1/2.2 AA tags)
in jsdom; colour contrast itself is covered by the repo's contrast gate,
not jsdom. `/templates` is not yet in the `tests/a11y-routes.spec.tsx`
route inventory — adding it there is a follow-up outside this change's
file scope.

## i18n note

Gallery copy lives in `GALLERY_COPY` in `lib/template-gallery.ts` rather
than as hardcoded JSX strings (the #843 extraction gate forbids new ones)
because the message catalogs were outside this change's file scope.
Extracting these strings into catalog keys is a tracked follow-up.

## Tests

Fixtures only, no live network:

- `frontend/lib/template-gallery.spec.ts` — exact filter/search results,
  duration-bucket boundaries, deposit/rate normalization per decimals,
  unknown-metadata rendering, handoff prefill + lineage round-trip,
  deprecated/superseded logic block, malformed-param rejection, 0/1/many
  registry assembly with skipped/mismatched entries, staleness threshold.
- `frontend/components/TemplateGallery.spec.tsx` — loading/loaded/
  unavailable/empty states, badges + disabled instantiate, search
  filtering, two-template comparison, stale/partial-load labelling, axe.
- `frontend/components/StreamForm.template.spec.tsx` — checkout prefill +
  locked fields, re-read-before-signing, drift/missing-template and
  out-of-bounds blocks. `frontend/lib/stellar-ops.spec.ts` pins the
  `instantiate_template` operation encoding.

```bash
cd frontend
npx vitest run lib/template-gallery.spec.ts components/TemplateGallery.spec.tsx components/StreamForm.template.spec.tsx lib/stellar-ops.spec.ts
```
