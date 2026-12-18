import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanSourceForHardcodedStrings } from "../../scripts/check-i18n-strings.mjs";

const FRONTEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

describe("i18n hardcoded-string extraction gate (#843)", () => {
  it("fails on a seeded hardcoded JSX string and attribute", () => {
    const seeded = `
      export function SeededComponent() {
        return <button title="Click to claim">⚡ Claim all</button>;
      }
    `;
    const violations = scanSourceForHardcodedStrings("SeededComponent.tsx", seeded);
    assert.equal(violations.length, 2);
    assert.equal(violations[0]?.kind, "JsxAttribute(title)");
    assert.equal(violations[1]?.kind, "JsxText");
  });

  it("allows catalog-backed t() calls and justified allowlist terms", () => {
    const clean = `
      export function CleanComponent({ t }: { t: (k: string) => string }) {
        return (
          <button title={t("home.claimAllTitle")}>
            {t("home.claimAll")} <span>StreamPay</span>
          </button>
        );
      }
    `;
    const violations = scanSourceForHardcodedStrings("CleanComponent.tsx", clean);
    assert.equal(violations.length, 0);
  });

  it("passes on localized settings navigation and settings page", () => {
    for (const rel of ["components/SettingsNav.tsx", "app/settings/page.tsx"]) {
      const src = readFileSync(path.join(FRONTEND_ROOT, rel), "utf8");
      const violations = scanSourceForHardcodedStrings(rel, src);
      assert.equal(violations.length, 0, `Expected 0 violations in ${rel}`);
    }
  });
});
