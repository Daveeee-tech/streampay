#!/usr/bin/env node
/**
 * Hardcoded-string extraction gate for i18n (issue #843).
 *
 * Uses the TypeScript AST to detect user-facing JSX text and user-facing
 * attribute string literals (`title`, `placeholder`, `aria-label`, `alt`,
 * `label`) that bypass `useT()` / `useLocale()` message catalogs.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_OR_STORY = /\.(?:test|spec|stories)\.[^.]+$/;

const USER_FACING_ATTRS = new Set([
  "title",
  "placeholder",
  "aria-label",
  "alt",
  "label",
  "emptyMessage",
  "description",
]);

/**
 * Narrow allowlist of brand names, network identifiers, and technical tokens
 * that are intentionally not translated across locales.
 */
export const I18N_LITERAL_ALLOWLIST = new Set([
  "StreamPay",
  "Stellar",
  "Soroban",
  "Freighter",
  "XLM",
  "USDC",
  "EURC",
  "UTC",
  "CSV",
  "JSON",
  "XDR",
  "RPC",
  "Horizon",
  "SEP-6",
  "SEP-24",
  "GitHub",
]);

function isUserFacingText(raw) {
  const trimmed = raw.replace(/\s+/g, " ").trim();
  if (!trimmed) return false;
  if (I18N_LITERAL_ALLOWLIST.has(trimmed)) return false;
  // Must contain at least one letter (ignores punctuation, arrows, numbers, emoji-only).
  if (!/[a-zA-Z]/.test(trimmed)) return false;
  // Ignore URLs, paths, or hex/address identifiers.
  if (/^(https?:\/\/|\/|0x[0-9a-f]+|G[A-Z2-7]{10,}|C[A-Z2-7]{10,})$/.test(trimmed)) return false;
  return true;
}

function hasIgnoreComment(sourceText, pos) {
  const lineStart = sourceText.lastIndexOf("\n", pos - 1) + 1;
  const prevLineEnd = Math.max(0, lineStart - 1);
  const prevLineStart = sourceText.lastIndexOf("\n", prevLineEnd - 1) + 1;
  const windowText = sourceText.slice(prevLineStart, pos);
  return /\/\/\s*i18n-ignore:\s*\S+/.test(windowText);
}

/**
 * Scans a single TSX/TS source string and returns hardcoded-string violations.
 */
export function scanSourceForHardcodedStrings(filePath, sourceText) {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const violations = [];

  function visit(node) {
    if (ts.isJsxText(node)) {
      const text = node.getText(sf);
      if (isUserFacingText(text) && !hasIgnoreComment(sourceText, node.getStart(sf))) {
        const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        violations.push({
          filePath,
          line: line + 1,
          column: character + 1,
          kind: "JsxText",
          text: text.replace(/\s+/g, " ").trim(),
        });
      }
    } else if (ts.isJsxAttribute(node)) {
      const attrName = node.name.getText(sf);
      if (USER_FACING_ATTRS.has(attrName) && node.initializer && ts.isStringLiteral(node.initializer)) {
        const text = node.initializer.text;
        if (isUserFacingText(text) && !hasIgnoreComment(sourceText, node.getStart(sf))) {
          const { line, character } = sf.getLineAndCharacterOfPosition(node.initializer.getStart(sf));
          violations.push({
            filePath,
            line: line + 1,
            column: character + 1,
            kind: `JsxAttribute(${attrName})`,
            text,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return violations;
}

function walkTsxFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "api" || entry.name === "__mocks__") continue;
      results.push(...walkTsxFiles(full));
    } else if (entry.name.endsWith(".tsx") && !TEST_OR_STORY.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

const BASELINE_PATH = path.join(ROOT, "scripts", "i18n-baseline.json");

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const targets = [path.join(ROOT, "app"), path.join(ROOT, "components")];
  const allViolations = [];
  for (const dir of targets) {
    for (const file of walkTsxFiles(dir)) {
      const src = readFileSync(file, "utf8");
      allViolations.push(...scanSourceForHardcodedStrings(path.relative(ROOT, file), src));
    }
  }

  const counts = {};
  for (const v of allViolations) counts[v.filePath] = (counts[v.filePath] ?? 0) + 1;

  if (process.argv.includes("--update-baseline")) {
    const sorted = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
    writeFileSync(BASELINE_PATH, JSON.stringify(sorted, null, 2) + "\n");
    console.log(
      `i18n baseline updated: ${allViolations.length} known hardcoded string(s) ` +
        `across ${Object.keys(sorted).length} file(s). Review the baseline diff like code.`
    );
    process.exit(0);
  }

  // Baseline ratchet (#843): the pre-existing hardcoded strings are recorded
  // per file in scripts/i18n-baseline.json so this gate can run in CI today
  // (`npm run lint` chains it) without pretending the sweep is done. Any
  // *new* hardcoded string — a file over its baseline count, or a file not
  // in the baseline at all — fails. Fixing strings lowers the count; shrink
  // the baseline with `node scripts/check-i18n-strings.mjs --update-baseline`.
  const baseline = existsSync(BASELINE_PATH)
    ? JSON.parse(readFileSync(BASELINE_PATH, "utf8"))
    : {};
  const overBaseline = Object.entries(counts).filter(
    ([file, count]) => count > (baseline[file] ?? 0)
  );

  if (overBaseline.length > 0) {
    const excess = overBaseline.reduce((sum, [file, count]) => sum + count - (baseline[file] ?? 0), 0);
    console.error(
      `i18n extraction gate failed: ${excess} new hardcoded string(s) above the ` +
        `baseline in ${overBaseline.length} file(s). Route them through the message ` +
        `catalogs (useT), or justify with // i18n-ignore: <reason>.`
    );
    for (const [file, count] of overBaseline) {
      console.error(`  ${file}: ${count} hardcoded string(s), baseline ${baseline[file] ?? 0}`);
      for (const v of allViolations.filter((item) => item.filePath === file)) {
        console.error(`    ${v.filePath}:${v.line}:${v.column} [${v.kind}] "${v.text}"`);
      }
    }
    process.exit(1);
  }

  const baselineTotal = Object.values(baseline).reduce((sum, n) => sum + n, 0);
  console.log(
    `i18n extraction gate passed: no new hardcoded strings ` +
      `(${allViolations.length} known baseline string(s) remaining of ${baselineTotal} recorded; ` +
      `the #843 sweep is not complete until this reaches 0).`
  );
}
