import type { MessageKey } from "./en";

/**
 * Keys whose text is *intentionally* identical across locales: brand names,
 * the network pill, the technical kicker, and words that are the same word in
 * German. The catalog gate in lib/i18n/catalog.spec.ts fails the test run on
 * any other key that still matches English, so "untranslated" cannot sneak in
 * as a silent copy — but this is the one list that says "a copy is correct here".
 *
 * `satisfies` means renaming or deleting a catalog key breaks the build instead
 * of quietly disabling its exemption.
 */
export const COGNATE_KEYS = [
  "brand.name",
  "chrome.networkLive",
  "chrome.networkText",
  "home.kicker",
  "home.title",
  "pay.invoice.title",
  "pay.invoice.unit.tokens",
  "pay.terminal.status",
  // "Webhooks" is the accepted borrowing in Spanish UI copy.
  "settings.webhooks",
  // "Error" is the standard Spanish UI term.
  "toast.type.error",
  // "Asset" is the word used in German UI copy, and "/s" is a unit symbol.
  "form.asset",
  "form.unitPerSecond",
  // Proper nouns, code snippets, units and symbols migrated from the
  // benchmarks/landing/governance/listings sweep: identical in every locale.
  "webhooks.dashboard",
  "webhooks.signatureHeader",
  "webhooks.endpointsTab",
  "webhooks.urlPlaceholder",
  "webhooks.idLabel",
  "webhooks.status",
  "webhooks.streamHash",
  // Proper nouns, code snippets, units and symbols migrated from the
  // benchmarks/landing/governance/listings sweep: identical in every locale.
  "payrollPlanning.diff",
  // "Version" is the same word in German UI copy.
  "templateHistory.version",
  "payrollPlanning.version",
  "payrollPlanning.versionShort",
  "payrollPlanning.tokenLabel",
  // Proper nouns, code snippets, units and symbols migrated from the
  // benchmarks/landing/governance/listings sweep: identical in every locale.
  "notifications.endpointPlaceholder",
  "notifications.hmacPlaceholder",
  "notifications.emailPlaceholder",
  "notifications.idempotencyKey",
  "notifications.evtExample",
  "notifications.signatureHeader",
  "notifications.backoffFormula",
  // Proper nouns, code snippets, units and symbols migrated from the
  // benchmarks/landing/governance/listings sweep: identical in every locale.
  "streamDetail.streamHash",
  "streamDetail.streamHashUpper",
  "streamDetail.sender",
  "streamDetail.token",
  "streamDetail.live",
  "streamDetail.cancelable",
  "streamDetail.status",
  // Proper nouns, code snippets, units and symbols migrated from the
  // benchmarks/landing/governance/listings sweep: identical in every locale.
  "benchmarks.sablier",
  "benchmarks.superfluid",
  "benchmarks.usd",
  "benchmarks.arbitrum",
  "benchmarks.ethereum",
  "benchmarks.bytesUnit",
  "benchmarks.stateArchival",
  "benchmarks.sstore",
  "benchmarks.rentRate",
  "benchmarks.ledgerTime",
  "benchmarks.withdrawFn",
  "benchmarks.topUpFn",
  "benchmarks.cancelFn",
  "benchmarks.gitCheckout",
  "benchmarks.forgeTest",
  "benchmarks.competitorsJson",
  "benchmarks.disputePrTitle",
  "benchmarks.cargoRun",
  "benchmarks.npmVerify",
  "landing.brandLower",
  "landing.faq",
  "landing.benchmarks",
  "landing.githubLink",
  "landing.simulator",
  "landing.case.vesting.label",
  "governance.status",
  "governance.secondsUnit",
  "governance.contractPlaceholder",
  "governance.asset",
  "governance.addressPlaceholder",
  "governance.acceptGovernorFn",
  "listings.introAfter",
  "listings.asset",
  "listings.status",
  "listings.kAtLeast",
  "listings.idLabel",
  "listings.hmac",
  "templateJson.fieldToken",
  "templateJson.fieldCancelable",
] as const satisfies readonly MessageKey[];

export const COGNATE_SET: ReadonlySet<string> = new Set(COGNATE_KEYS);
