/**
 * English catalog — the source of truth for the message keys.
 *
 * Every other catalog is typed `Record<MessageKey, string>`, so a missing or
 * misspelled key here is a `tsc` error in every locale, and `de.ts` cannot gain
 * or lose a key without the build failing. That is why the catalog is a TS
 * module rather than JSON: the type is derived from the data with no codegen
 * step. Contributors edit this file plus their own locale's file; nothing else.
 *
 * Message syntax is ICU MessageFormat (see docs/I18N.md for why):
 *   {name}                     plain interpolation
 *   {count, plural, one {...} other {...}}   grammatical number
 *   {status, select, active {...} other {...}}  choice by value
 *
 * HOUSE RULE, enforced by lib/i18n/amounts.test.ts: a token amount is passed
 * already formatted by `formatStroops`, as a **string**. Handing ICU a Number is
 * how the 7th decimal dies. Counts, percentages and durations are plain numbers
 * and may use ICU's own `number` / `percent` formatting.
 */

export const en = {
  "brand.name": "StreamPay",
  "brand.tagline": "Streaming payments on Stellar",
  "brand.footer": "StreamPay • Continuous streaming payments for the Stellar network",

  "chrome.skipToContent": "Skip to main content",
  "chrome.networkLive": "● Stellar {network}",
  "chrome.localeLabel": "Language",
  "chrome.networkText": "Stellar {network}",
  "chrome.contractLabel": "contract {shortId}",
  "chrome.contractAria": "Streaming contract id {contractId} — opens the block explorer",
  "chrome.contractUnset": "contract id not configured",
  "chrome.walletOnNetwork": "Wallet is on {network}",
  "chrome.appSignsFor": "This app signs for {network}.",
  "chrome.mismatchBody": "Transactions will fail until the wallet matches.",
  "chrome.dismissWarning": "Dismiss network warning",
  "chrome.dashboard": "Dashboard",
  "chrome.backToDashboard": "Back to Dashboard",
  "chrome.goToAppHome": "Go to App Home",
  "chrome.apiDocs": "API Docs ↗",
  "chrome.simulatorLink": "Accrual Simulator →",

  "toast.region": "Notifications",
  "toast.type.success": "Success",
  "toast.type.error": "Error",
  "toast.type.info": "Information",
  "toast.dismiss":
    "Dismiss {type, select, success {success} error {error} other {information}} notification",

  "settings.navigation": "Settings",
  "settings.title": "Settings",
  "settings.description": "Manage notifications, webhooks, browser telemetry, and appearance.",
  "settings.notifications": "Notifications",
  "settings.theme.title": "Appearance",
  "settings.theme.description": "Choose a light or dark theme, or follow your device setting.",
  "settings.theme.light": "Light",
  "settings.theme.dark": "Dark",
  "settings.theme.system": "System",
  "settings.theme.current": "Current theme: {theme}.",
  "settings.webhooks": "Webhooks",
  "settings.telemetry": "Telemetry",
  "telemetry.title": "Telemetry and tracing",
  "telemetry.description": "Choose whether this browser exports diagnostic traces. Your choice applies immediately and is saved on this device.",
  "telemetry.scope": "This preference controls browser-side traces and transaction correlation requests. Server-side tracing is managed by the deployment.",
  "telemetry.statusEnabled": "Telemetry is on.",
  "telemetry.statusDisabled": "Telemetry is off.",
  "telemetry.toggleLabel": "Allow diagnostic telemetry",
  "telemetry.toggleHelp": "When off, this browser stops exporting spans and transaction correlation data.",
  "telemetry.collectedTitle": "What telemetry contains",
  "telemetry.spans": "Trace spans can include operation names and types, success or error status, timestamps and duration, generated trace and span IDs, parent and link relationships, the app service name and version, event names, and sanitized attributes.",
  "telemetry.correlation": "After a transaction, correlation data can include its transaction hash, trace context, and optional stream ID. It is sent to the configured indexer so a later ledger event can link to its browser trace.",
  "telemetry.destinations": "Completed spans are sent to the OTLP HTTP collector configured by NEXT_PUBLIC_OTEL_EXPORTER_OTLP_ENDPOINT (default: http://localhost:4318/v1/traces). Correlation data is sent to the indexer configured by NEXT_PUBLIC_INDEXER_URL (default: http://localhost:8787).",
  "telemetry.privacyTitle": "Filtering and limits",
  "telemetry.privacy": "Telemetry attributes omit fields named amount, balance, deposit, or withdrawn. Address fields are shortened to an 8-character prefix; webhook URLs are reduced to their origin; email addresses expose only the domain; and Telegram IDs expose only the last four characters. Secret-key patterns and bearer tokens are redacted from error text. Other diagnostic names and error details may still be included, so avoid putting sensitive information in them.",
  "telemetry.storage": "This choice is stored in localStorage under streampay:telemetryConsent. No stored choice means telemetry stays on, matching the previous default.",

  "home.kicker": "SOROBAN · STELLAR",
  "home.title": "⚡ StreamPay",
  "home.settings": "Settings",
  "home.browse": "Browse Discovery Directory →",
  "home.unitsWord": "units",
  "home.tagline":
    "Continuous, per-second payment streams — payroll, vesting, subscriptions. Connect Freighter to begin.",
  "home.connect": "Connect Freighter",
  "home.connectedLabel": "Connected:",
  "home.connectedAs": "Connected: {address}",
  "home.fetchById": "Fetch stream by ID",
  "home.streamIdPlaceholder": "Stream ID",
  "home.fetch": "Fetch stream",
  "home.fetching": "Fetching…",
  "home.yourStreams": "Your streams",
  "home.discoverOnchain": "Discover on-chain",
  "home.discovered":
    "Discovered {count, plural, =0 {no streams} one {# stream} other {# streams}} on-chain.",
  "home.streamLoaded": "Stream #{id} loaded.",
  "home.streamNotFound": "Stream not found. Check the ID and try again.",
  "home.enterStreamId": "Enter a stream ID.",
  "home.created": "Stream #{id} created.",
  "home.batchCreated":
    "{count, plural, one {# stream} other {# streams}} created: {ids}.",
  "home.noFundsClaimAll":
    "No funds available to claim across {count, plural, one {# stream} other {# streams}}.",
  "home.noClaimableStreams": "No claimable streams found.",
  "home.claimAllSuccess":
    "Successfully claimed {amounts} across {count, plural, one {# stream} other {# streams}}.",
  "home.claimAllSkipped":
    "{count, plural, one {# stream was} other {# streams were}} skipped or non-claimable.",
  "home.claimAllMore":
    "More streams remain (continuation offset {offset, number}). Select “Claim all” again to process the next page.",
  "claimAll.button": "⚡ Claim all",
  "claimAll.buttonTitle":
    "Claim all accrued funds across your streams in transactions of up to 20 streams",
  "claimAll.preparing": "Preparing claim…",
  "claimAll.buttonRunning": "Claiming {current}/{total}…",
  "claimAll.buttonAwaitingConfirm": "Confirm claim below",
  "claimAll.resumeButton": "Resume claim",
  "claimAll.cancel": "Cancel",
  "claimAll.done": "Done",
  "claimAll.title": "Claim all progress",
  "claimAll.preflight.heading": "Before you claim",
  "claimAll.preflight.summary":
    "This claim covers {streams, plural, one {# stream} other {# streams}} in {transactions, plural, one {# transaction} other {# transactions}}. Each transaction needs its own wallet signature.",
  "claimAll.preflight.estimated": "Estimated claimable",
  "claimAll.preflight.noEstimate": "Claimable amounts could not be estimated.",
  "claimAll.preflight.confirmLabel":
    "I understand this sends {count, plural, one {# separate transaction} other {# separate transactions}} and needs a wallet signature for each.",
  "claimAll.preflight.confirmButton": "Start claiming",
  "claimAll.progress.transactions":
    "Transaction {confirmed} of {total} confirmed.",
  "claimAll.progress.settled":
    "{count, plural, one {# stream settled} other {# streams settled}}.",
  "claimAll.progress.skipped":
    "{count, plural, one {# stream skipped} other {# streams skipped}}.",
  "claimAll.chunk.label": "Transaction {index} of {total}",
  "claimAll.chunk.streams":
    "{count, plural, one {# stream} other {# streams}}",
  "claimAll.chunk.status":
    "{status, select, pending {Pending} signing {Waiting for signature} submitted {Submitted} confirmed {Confirmed} failed {Failed} other {{status}}}",
  "claimAll.chunk.outcome":
    "{settled, plural, =0 {none settled} one {# settled} other {# settled}}, {skipped, plural, =0 {none skipped} one {# skipped} other {# skipped}}",
  "claimAll.chunk.failure":
    "{kind, select, signatureRejected {Signature was rejected in the wallet.} rpc {Network or RPC error.} walletChanged {Wallet account changed.} walletDisconnected {Wallet disconnected.} interrupted {Interrupted by page reload.} unknown {Transaction failed.} other {{kind}}}",
  "claimAll.paused.heading": "Claim paused",
  "claimAll.paused.body":
    "{confirmed} of {total} transactions confirmed. Completed claims stay settled; resume from transaction {next}.",
  "claimAll.paused.noProgress":
    "No transactions were confirmed yet. Resume from transaction {next}.",
  "claimAll.failures.heading": "Skipped streams",
  "claimAll.failures.line": "Stream #{id}: {reason}",
  "claimAll.failures.retryableTag": "Can retry later",
  "claimAll.failures.nonRetryableTag": "Cannot retry",
  "claimAll.failures.retryableSummary":
    "{count, plural, one {# skipped stream can be retried later} other {# skipped streams can be retried later}}.",
  "claimAll.reason.streamNotFound": "Stream was not found.",
  "claimAll.reason.streamNotActive": "Stream is no longer active.",
  "claimAll.reason.mathOverflow": "Stream balance overflowed.",
  "claimAll.reason.notAuthorized":
    "This wallet is not authorized for the stream.",
  "claimAll.reason.nothingToWithdraw":
    "Nothing was claimable on this stream.",
  "claimAll.reason.unknown": "Contract error code {code}.",
  "claimAll.completed.heading": "Claim complete",
  "claimAll.completed.totals": "Claimed totals",
  "claimAll.completed.summary":
    "{settled, plural, one {# stream settled} other {# streams settled}} across {confirmed} of {total} transactions.",
  "claimAll.toast.paused":
    "Claim paused at transaction {next} of {total}. Completed transactions stay settled.",
  "claimAll.toast.singleFailed": "Claim failed: {reason}",
  "claimAll.walletMismatch":
    "The connected wallet does not match the wallet that started this claim. Reconnect that wallet to resume.",
  "home.withdrew": "Withdrew {amount} from stream #{id}.",
  "home.claimed": "Claimed {amount} from stream #{id}.",
  "home.toppedUp": "Topped up stream #{id} by {amount}.",
  "home.cancelled": "Stream #{id} cancelled.",
  "home.statusChanged":
    "Stream #{id} is now {status, select, active {active} cancelled {cancelled} depleted {depleted} completed {completed} paused {paused} other {{status}}}.",
  "home.streamEvent":
    "Stream #{id}: {event, select, stream_created {created} withdrawn {funds withdrawn} stream_cancelled {cancelled} stream_topped_up {topped up} stream_paused {paused} stream_resumed {resumed} other {updated}}.",
  "stream.sponsorshipEnabled": "Sponsored claims are enabled.",
  "stream.nothingAccrued": "Nothing has accrued yet.",
  "stream.sponsoredClaimed":
    "Claimed {amount} — gas paid by the sponsor. Transaction {txHash}.",
  "stream.amountExceedsAvailable":
    "The amount exceeds the accrued balance ({amount}). Try “Withdraw max”.",

  "address.accrualUpdated":
    "Accrual updated. {count, plural, one {# active stream is} other {# active streams are}} ticking.",
  "address.addressCopied": "Address copied to clipboard.",
  "address.copyFailed": "Could not copy the address. Select it and copy manually.",

  "txBuilder.contractRequired": "Contract ID is required.",
  "txBuilder.contractInvalid": "Contract ID must be a valid C... Stellar contract address.",
  "txBuilder.sourceRequired": "Source account is required.",
  "txBuilder.sourceInvalid": "Source account must be a valid G... Stellar account.",
  "txBuilder.functionRequired": "Select a contract entrypoint.",
  "txBuilder.walletRequired": "Connect a wallet before submitting a transaction.",
  "txBuilder.sourceMismatch":
    "The source account must match the connected wallet. Change the source or use the connected wallet address.",
  "txBuilder.simulated": "{functionName} was simulated against Testnet.",
  "txBuilder.restoreRequired":
    "Simulation requires a restore preamble before this call can be submitted. Restore the archived entries first.",
  "txBuilder.simulationFailed": "Simulation failed; the transaction was not signed or submitted.",
  "txBuilder.executed": "{functionName} was submitted to Testnet. Transaction {hash}.",
  "txBuilder.executionFailed":
    "The transaction was included but failed on-chain. See the result XDR below.",

  "passkey.registered": "Passkey registered. P-256 key x={key}… registered on-chain.",
  "passkey.notRegistered": "No passkey registered for this address. Register first.",
  "passkey.claimed": "Assertion verified on-chain. Your stream claim has been processed.",

  "home.walletMissing": "Freighter not detected — install the extension and reload.",
  "home.walletNoAddress": "no address returned from Freighter.",
  "home.walletFailed": "Wallet connection failed: {reason}",

  "empty.dashboard.title": "No streams yet",
  "empty.dashboard.body":
    "Your payment streams will appear here. Create your first stream above, or browse the discovery directory for inspiration.",
  "empty.dashboard.action": "Browse the directory",
  "empty.listings.title": "No listings found",
  "empty.listings.body":
    "No public streams match the current filters yet. Listings stay hidden until enough streams share the same asset and bands — tick “Show low-anonymity streams” above to inspect rare ones.",
  "empty.listings.action": "Create a stream",
  "empty.analytics.title": "No streams to analyse",
  "empty.analytics.body":
    "Enter a Stellar address above, or create your first stream to see accrual history and income forecasts.",
  "empty.analytics.action": "Create a stream",

  "pay.loading.title": "Resolving Payment Link",
  "pay.loading.body": "Verifying cryptographic commitment on Stellar Soroban…",
  "pay.invalid.title": "Invalid Payment Link",
  "pay.invalid.body":
    "This payment link reference is malformed, corrupted, or has expired.",
  "pay.invoice.kicker": "Payment Link Invoice",
  "pay.invoice.title": "Stream #{id}",
  "pay.invoice.active": "Active Stream",
  "pay.invoice.availableLabel": "Available to Claim Right Now",
  "pay.invoice.streaming": "Streaming linearly in real time",
  "pay.invoice.progress": "Progress: {percent}",
  "pay.invoice.total": "Total: {amount} {unit, select, tokens {Tokens} other {unit}}",
  "pay.invoice.unit.tokens": "Tokens",
  "pay.invoice.payer": "Payer (Sender)",
  "pay.invoice.payee": "Payee (Recipient)",
  "pay.invoice.payeeProtected": "🔒 Protected Blinded Binding",
  "pay.invoice.token": "Token Contract",
  "pay.invoice.alreadyClaimed": "Already Claimed",
  "pay.invoice.endTime": "End Time",
  "pay.wallet.connected": "Connected Wallet",
  "pay.wallet.verified": "✓ Verified Claimant",
  "pay.wallet.mismatch": "✕ Recipient Mismatch",
  "pay.error.heading": "Verification or Claim Issue",
  "pay.error.noWallet":
    "Freighter wallet not detected. Please install Freighter to claim.",
  "pay.error.rejected": "Wallet authorization rejected.",
  "pay.error.bindingMismatch":
    "Connected wallet does not match the blinded recipient binding for this stream.",
  "pay.action.connectAndClaim": "Connect Freighter & Claim",
  "pay.action.claiming": "Submitting Claim to Stellar…",
  "pay.action.claim": "Claim {amount} Tokens",
  "pay.action.switchAccount": "Switch Account (Recipient Mismatch)",
  "pay.action.nothingToClaim": "Zero Accrued Funds to Claim",
  "pay.note":
    "No password or account creation required. Secured by Stellar Soroban smart contracts.",
  "pay.terminal.cancelledTitle": "Stream Cancelled",
  "pay.terminal.depletedTitle": "Stream Depleted",
  "pay.terminal.completedTitle": "Stream Completed",
  "pay.terminal.cancelledBody":
    "This payment stream was cancelled on-chain. Remaining escrow was split and refunded.",
  "pay.terminal.depletedBody":
    "All tokens locked in this stream have already been claimed by the recipient.",
  "pay.terminal.completedBody":
    "This stream has concluded and there is zero uncollected balance remaining.",
  "pay.terminal.streamId": "Stream ID",
  "pay.terminal.totalFunded": "Total Funded",
  "pay.terminal.totalWithdrawn": "Total Withdrawn",
  "pay.terminal.status": "Status",
  "pay.receipt.title": "Funds Claimed Successfully",
  "pay.receipt.body":
    "Your accrued stream funds have been transferred directly to your wallet on Stellar.",
  "pay.receipt.claimedAmount": "Claimed Amount",
  "pay.receipt.recipientWallet": "Recipient Wallet",
  "pay.receipt.txHash": "Transaction Hash",
  "pay.receipt.explorer": "View on Stellar Expert ↗",

  "meta.pay.notFound.title": "StreamPay — Payment Link Not Found",
  "meta.pay.notFound.description":
    "This StreamPay payment link reference is invalid or could not be resolved on-chain.",
  "meta.pay.notFound.ogTitle": "StreamPay — Invalid Payment Link",
  "meta.pay.notFound.ogDescription": "Invalid or expired stream reference.",
  "meta.pay.status.active": "Active Stream",
  "meta.pay.status.cancelled": "Cancelled Stream",
  "meta.pay.status.depleted": "Fully Claimed Stream",
  "meta.pay.status.completed": "Completed Stream",
  "meta.pay.title": "{status} — {amount} {unit} | {brand}",
  "meta.pay.description":
    "Continuous streaming payment on Stellar (Soroban). Total deposit: {amount} {unit}. Open this link to connect a wallet and claim accrued funds.",

  "form.depositLabel": "Deposit (smallest units)",
  "form.depositHint":
    "Total amount to lock in the stream, in the token's smallest unit (stroops for XLM, 7 decimal places).",
  "form.durationLabel": "Duration (days)",
  "form.recipientLabel": "Recipient",
  "form.required": "required",
  "form.heading": "Create a stream",
  "form.srDescription":
    "Fill in the fields below to create a per-second payment stream on Stellar. Required fields are marked with an asterisk (*).",
  "form.tokenLabel": "Token contract id",
  "form.tokenPlaceholder": "C… (Stellar Asset Contract id of the asset)",
  "form.tokenHint":
    "Enter the Stellar Asset Contract (SAC) id for the token you want to stream. It starts with the letter C.",
  "form.recipientHint":
    "Enter the Stellar address of the stream recipient: a public key (G…) or a contract (C…) such as a multisig.",
  "form.nativeContractNote": "Native XLM streams through its Stellar Asset Contract: {contractId}",
  "form.asset": "Asset",
  "form.assetNative": "Native XLM",
  "form.assetContract": "Token contract (USDC-style)",
  "form.cancelableLabel": "Recipient may cancel?",
  "form.yes": "Yes (cancelable)",
  "form.no": "No (sender-only)",
  "form.submit": "Create stream",
  "form.submitting": "Streaming…",
  "form.preview.aria": "Stream preview",
  "form.preview.title": "Stream Preview",
  "form.preview.totalDeposit": "Total Deposit",
  "form.preview.dailyRate": "Daily Flow Rate",
  "form.preview.perSecondRate": "Per-Second Rate",
  "form.unitPerDay": "/day",
  "form.unitPerSecond": "/s",
  "form.amountsNote":
    "Amounts are in smallest units ({decimals, number} decimals for {code}). The UI checks the token allowance first and asks Freighter to approve the deposit only when it is short — expect one or two signatures.",
  "form.policyHeading": "Active Policy Floors:",
  "form.policyMinDeposit": "Min Deposit",
  "form.policyMinDuration": "Min Duration",
  "form.policyMaxDuration": "Max Duration",
  "form.policyMinRate": "Min Rate",
  "form.policyMaxRate": "Max Rate",
  "form.policyDepositLow": "Deposit is below the governance policy floor of {min} units.",
  "form.policyDurationLow": "Duration ({actual, number}s) is below the governance floor of {min, number}s.",
  "form.policyDurationHigh": "Duration ({actual, number}s) exceeds the governance ceiling of {max, number}s.",
  "form.policyRateLow": "Accrual rate ({rate}/s) is below the governance policy floor of {min}/s.",
  "form.policyRateHigh": "Accrual rate ({rate}/s) exceeds the governance policy ceiling of {max}/s.",
  "form.amountEmpty": "Enter an amount.",
  "form.amountNegative": "The amount must be greater than zero.",
  "form.amountAmbiguous":
    "The separators in “{input}” are ambiguous. Use {group} between groups of three digits and {decimal} at most once.",
  "form.amountGroupedOnly":
    "Use digits only, optionally with {separator} as a thousands separator.",
  "form.amountTooPrecise":
    "This token has at most {decimals, number} decimal places — the amount you typed would have to be rounded.",
  "form.amountInvalid": "That is not a readable amount.",
  "form.recipientRequired": "Enter a recipient address.",
  "form.recipientInvalid": "Enter a valid Stellar address (G… or C… with a valid checksum).",
  "form.multisigSender":
    "You are sending from a {threshold}-of-{signers} multisig: creating, topping up and cancelling this stream each need {threshold} signer approvals.",
  "form.multisigRecipient":
    "The recipient is a {threshold}-of-{signers} multisig: each withdrawal needs {threshold} signer approvals.",
  "form.multisigCancel":
    "{count, plural, one {Any single signer can cancel its streams.} other {Any # signers can cancel its streams.}}",
  "form.contractRecipient":
    "The recipient is a contract. Make sure it can authorize withdrawals (for example a multisig or smart wallet).",
  "form.tokenRequired": "Enter a token contract id.",
  "form.tokenInvalid": "Enter a valid token contract id (C… with a valid checksum).",
  "form.durationInvalid": "Enter a duration in days greater than zero (up to 36,500 days).",
  "form.durationTooLong": "Duration exceeds the protocol maximum of {max, number} seconds.",
  "form.depositTooSmallForDuration":
    "Deposit is too small for this duration — at least {min} is needed so the stream accrues.",
  "form.depositTooLarge":
    "Deposit is too large for this duration — reduce the deposit or shorten the duration.",
  "form.depositTransferFailed":
    "The deposit could not be pulled — check your balance and token allowance for the deposit plus fee.",
  "form.recipientPayoutFailed":
    "The recipient could not be paid — check that the address has a valid trustline and is authorized.",
  "form.assetNotAllowed": "This token is not on the governance policy allowlist.",
  "form.batchEmpty": "Add at least one CSV row.",
  "form.batchTooLarge": "The batch has too many rows (maximum {max, number}).",
  "form.batchRowIssue": "Row {row, number}: {detail}",

  "notFound.notFound": "Not found",
  "notFound.badRequest": "Request problem",
  "notFound.stream.title": "Stream not found",
  "notFound.stream.lookedFor": "We looked for the stream id in this URL.",
  "notFound.stream.why":
    "No stream with that id exists on this network. It may never have been created, or the link may be incomplete.",
  "notFound.stream.next":
    "Check the stream id, or head back to the dashboard and open it from your stream list.",
  "notFound.stream.malformedTitle": "Invalid stream id",
  "notFound.stream.malformedBody":
    "“{id}” is not a valid stream id. Stream ids are whole numbers.",
  "notFound.address.title": "Address not found",
  "notFound.address.lookedFor": "We looked for the Stellar address in this URL.",
  "notFound.address.why":
    "This address has not created or received any payment streams on this network.",
  "notFound.address.next":
    "Check the address for typos, or start from the dashboard and open your own streams.",
  "notFound.address.malformedTitle": "Invalid address",
  "notFound.address.malformedBody":
    "“{address}” is not a valid Stellar address. It must be a 56-character public key starting with G.",
  "notFound.pay.title": "Payment link not found",
  "notFound.pay.lookedFor": "We looked for the payment reference in this link.",
  "notFound.pay.why":
    "This link is unknown. It may have been mistyped or truncated.",
  "notFound.pay.next":
    "Ask the payer to send the link again, or open the dashboard.",
  "notFound.pay.malformedTitle": "Invalid payment link",
  "notFound.pay.malformedBody": "This payment link is malformed or corrupted.",

  "share.heading": "Share this payment link",
  "share.body":
    "Scan the QR code or copy the link. The reference is generated in your browser and never sent to a third party.",
  "share.qrLabel": "QR code for this payment link",
  "share.copy": "Copy link",
  "share.copyLabel": "Copy payment link to clipboard",
  "share.copied": "Payment link copied to clipboard.",
  "share.copiedButton": "Copied!",
  "share.copyFailed": "Could not copy the link. Select it and copy manually.",

  "timeline.title": "Stream timeline",
  "timeline.ledgerTime": "Ledger time {time}",
  "timeline.snapshotTime": "Snapshot read at {time} (local time, not ledger time)",
  "timeline.freshnessUnknown": "Indexer freshness unknown: could not verify how far behind the chain tip this history is.",
  "timeline.truncated": "History could not be loaded in full; showing the events loaded so far. Newer events may be missing.",
  "timeline.stale": "Indexer is behind: showing history up to ledger {ledger}. Newer events may be missing.",
  "timeline.unavailable": "Indexer history is unavailable. Showing a direct contract-read snapshot instead — no history is shown.",
  "timeline.fallbackSnapshot": "Contract snapshot (indexer unavailable)",
  "timeline.empty": "No events yet for this stream.",
  "timeline.totals": "Withdrawn {withdrawn} · Claimable {claimable} · Refundable {refundable}",
  "timeline.snapshotTotals": "Deposit {deposit} · Withdrawn {withdrawn} · Claimable and refundable unknown without indexer history",
  "timeline.segment": "Accrued {amount} over {seconds, number}s of active streaming",
  "timeline.tx": "Transaction",
  "timeline.page": "Page {page, number} of {pages, number}",
  "timeline.previous": "Previous",
  "timeline.next": "Next",
  "timeline.kind": "{kind, select, created {Stream created} topped_up {Top-up} withdrawn {Withdrawal} paused {Paused} resumed {Resumed} rate_change_proposed {Rate change proposed} rate_change_accepted {Rate change accepted} transfer {Transfer} dispute {Dispute} cancelled {Stream cancelled} depleted {Stream depleted} swept {Stream swept} snapshot {Contract snapshot} other {Event}}",
} as const;

export type MessageKey = keyof typeof en;
