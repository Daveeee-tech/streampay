# WCAG 2.2 AA Re-Audit & Remediation Report (#842)

This document records the WCAG 2.2 AA audit across StreamPay's Next.js App Router surfaces and interactive components, the remediations applied, and the automated per-route axe-core gate in `frontend/test/a11y.test.ts`.

## 1. Automated Gate Upgrade

- **Axe-core tags**: Upgraded `frontend/test/a11y.test.ts` from `["wcag2aa", "wcag21aa", "best-practice"]` to `["wcag2aa", "wcag21aa", "wcag22aa", "best-practice"]`.
- **Real-route rendering**: `frontend/tests/a11y-routes.spec.tsx` (vitest, part of `npm test`) renders the actual page components for `/settings`, `/settings/telemetry`, `/rum`, `/docs`, `/compare`, and `/listings` inside the root-layout providers and runs axe against the rendered DOM. This caught real heading-order violations on `/docs` (h1→h3) and `/listings` (empty-state h3), both fixed.
- **Route inventory, honest scope**: `a11y.test.ts` enumerates every `frontend/app/**/page.tsx` route (19 routes) and fails CI if a new route is unclassified. The 13 routes not yet rendered for real (wallet/chain/param fixtures needed) are recorded as **uncovered** with reasons — earlier hand-written toy-HTML "route snapshots" were removed because they claimed coverage they did not provide.
- **Seeded-violation verification**: `a11y.test.ts` includes a negative test asserting that seeded violations the AA + best-practice tag set catches in jsdom (skipped heading level, content outside a landmark) are caught by the gate. The original seed (empty button / img without alt) was outside the gate's AA tags and never fired; it has been replaced.

## 2. WCAG 2.2 AA Audit Findings & Remediation Table

| Surface / Criterion | WCAG 2.2 Criterion | Severity | Finding & Remediation | Status |
|---|---|---|---|---|
| Global interactive focus | **2.4.11 Focus Not Obscured (Minimum)** | High | Sticky bars/headers could obscure scrolled focus targets. Added `:focus-visible { scroll-margin-top: 72px; scroll-margin-bottom: 72px; }` in `frontend/app/globals.css`. | Fixed |
| Buttons, checkboxes, filter pills | **2.5.8 Target Size (Minimum)** | Medium | Small icon/filter controls and checkboxes could fall below 24×24 CSS px. Added `min-height: 24px; min-width: 24px;` for `button, [role="button"], .filter-btn, select, input[type="checkbox"], input[type="radio"]` in `globals.css`. | Fixed |
| Reduced motion | **2.3.3 Animation from Interactions** | Medium | Added `@media (prefers-reduced-motion: reduce)` rule in `globals.css` disabling transitions/animations. | Fixed |
| Charts (`/analytics`, `/compare`) | **1.1.1 / 2.5.7 Dragging Movements** | Medium | Charts pair SVG visuals with keyboard-accessible `StreamProjectionTable` / comparison data tables; no drag-only interactions exist. | Verified |
| Settings & Help links | **3.2.6 Consistent Help** | Low | Help/docs links and `SettingsNav` appear in consistent header/nav order across routes. | Verified |
| Multi-step forms (`/tx-builder`, `/passkey`) | **3.3.7 Redundant Entry** | Low | Wallet address and form state persist in context/state without requiring re-entry across steps. | Verified |
| Modals (`WalletModal`, `BatchSimulationModal`, `DiscoveryConsentModal`) | **2.1.2 / 2.4.3 Focus Trap** | High | Verified via `createModalFocusController` tests in `a11y.test.ts` (initial focus, Tab/Shift+Tab wrap, Escape close, focus restoration). | Verified |

## 3. Keyboard-Only Walkthroughs

### Connect → Create → Claim Flow
1. `Tab` to **Connect Freighter** (`WalletButton`), press `Enter` to open `WalletModal`, `Tab` to provider, `Enter` to connect; focus returns cleanly on close.
2. `Tab` through `StreamForm` inputs (`recipient`, `token`, `deposit`, `duration`), press `Enter` on **Create stream**; live region announces stream creation.
3. `Tab` to **StreamList** action buttons (**Withdraw** / **⚡ Claim all**), press `Enter`; `ToastProvider` announces confirmation via `aria-live="polite"`.

### Governance Vote Flow (`/governance`)
1. Navigate to `/governance`; `Tab` through proposal list and inspect controls.
2. `Tab` to **Approve / Sign / Execute** action button, `Enter` to open confirmation modal, `Tab` to acknowledgement checkbox (`Space` to toggle, >=24×24px target), `Enter` to confirm.

## 4. Screen-Reader Pass (NVDA / VoiceOver Notes)
- **Create flow**: All form inputs have explicit `<label for=...>` associations; validation errors render with `describeParseFailure` in the active locale and associate via `aria-describedby`.
- **Claim flow**: Single atomic `aria-live` region in `ToastProvider` (`polite` for info/success, `assertive` for errors) prevents duplicate or clipped announcements during batch claims.
