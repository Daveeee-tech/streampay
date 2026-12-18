#!/usr/bin/env node
/**
 * Hardcoded-string extraction gate for i18n (issue #843).
 *
 * Uses the TypeScript AST to detect user-facing JSX text and user-facing
 * attribute string literals (`title`, `placeholder`, `aria-label`, `alt`,
 * `label`) that bypass `useT()` / `useLocale()` message catalogs.
 */

import { readdirSync, readFileSync } from "node:fs";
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

  if (allViolations.length > 0) {
    console.error(`i18n extraction gate failed: ${allViolations.length} hardcoded string(s) found:`);
    for (const v of allViolations) {
      console.error(`  ${v.filePath}:${v.line}:${v.column} [${v.kind}] "${v.text}"`);
    }
    process.exit(1);
  }
  console.log("i18n extraction gate passed: 0 hardcoded user-facing strings.");
}
