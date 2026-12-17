import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  classifyContractError,
  classifyError,
  CLI_EXIT_CODES,
  ERROR_TAXONOMY,
  isRetryableError,
  StreamPayError,
  SYNTHETIC_ERROR_TAXONOMY,
} from "../src/errors.js";
import { isTransientError } from "../src/retry.js";

interface FixtureEntry {
  code: number;
  name: string;
  machineCode: string;
  category: string;
  retryable: boolean;
  hint: string;
}

const rootUrl = new URL("../../../../", import.meta.url);
const fixture = JSON.parse(
  readFileSync(fileURLToPath(new URL("sdks/spec/error-taxonomy.json", rootUrl)), "utf8")
) as {
  categories: string[];
  cliExitCodes: Record<string, number>;
  contractErrors: FixtureEntry[];
  syntheticErrors: Array<Omit<FixtureEntry, "code" | "machineCode"> & { code: string }>;
};

test("taxonomy table matches the canonical fixture exactly (parity)", () => {
  assert.equal(Object.keys(ERROR_TAXONOMY).length, fixture.contractErrors.length);
  for (const entry of fixture.contractErrors) {
    assert.deepEqual({ ...ERROR_TAXONOMY[entry.code] }, entry, `code ${entry.code}`);
    assert.ok(fixture.categories.includes(entry.category));
    assert.equal(entry.retryable, false, entry.name);
    assert.ok(!["network", "rate_limit"].includes(entry.category), entry.name);
  }
  assert.equal(
    Object.keys(SYNTHETIC_ERROR_TAXONOMY).length,
    fixture.syntheticErrors.length
  );
  for (const entry of fixture.syntheticErrors) {
    assert.deepEqual(
      { ...SYNTHETIC_ERROR_TAXONOMY[entry.code] },
      { ...entry, machineCode: entry.code },
      entry.code
    );
  }
  assert.deepEqual({ ...CLI_EXIT_CODES }, fixture.cliExitCodes);
  // Transfer/hook/NFT failures and retired caps are not network/rate_limit.
  assert.equal(classifyContractError(26).category, "insufficient_funds");
  assert.equal(classifyContractError(27).category, "insufficient_funds");
  for (const code of [28, 29, 30, 124, 128, 129, 139]) {
    assert.equal(classifyContractError(code).category, "state_conflict", `code ${code}`);
  }
});

test("unknown future codes classify as unknown and non-retryable", () => {
  const entry = classifyContractError(9999);
  assert.equal(entry.category, "unknown");
  assert.equal(entry.retryable, false);
});

test("StreamPayError exposes category/retryable/hint/machineCode", () => {
  const auth = StreamPayError.fromRpc("simulation", "Error(Contract, #12)");
  assert.equal(auth.category, "auth");
  assert.equal(auth.retryable, false);
  assert.equal(auth.machineCode, "contract.not_authorized");
  assert.match(auth.hint, /Sign the transaction/);
  const transport = StreamPayError.fromRpc("transport", "socket hang up");
  assert.equal(transport.category, "network");
  assert.equal(transport.retryable, true);
});

test("retry helpers consult retryable: no retry on validation/auth/state", () => {
  for (const code of [9, 12, 5]) {
    const error = StreamPayError.fromRpc("simulation", `Error(Contract, #${code})`);
    assert.equal(isTransientError(error), false, `code ${code}`);
    assert.equal(isRetryableError(error), false, `code ${code}`);
  }
  assert.equal(isTransientError(StreamPayError.fromRpc("transport", "down")), true);
  assert.equal(classifyError(Object.assign(new Error("slow"), { status: 429 })).category, "rate_limit");
  assert.equal(isRetryableError(new Error("Error(Contract, #12)")), false);
});

test("one timeout rule: request timeout retryable, confirmation timeout not", () => {
  const request = Object.assign(new Error("slow"), { name: "TimeoutError" });
  assert.equal(classifyError(request).machineCode, "transport.timeout");
  assert.equal(isRetryableError(request), true);
  assert.equal(isTransientError(request), true);
  assert.equal(
    classifyError(Object.assign(new Error("slow"), { status: 408 })).machineCode,
    "transport.timeout"
  );
  const confirmation = new StreamPayError("timed out waiting for abc", "inclusion", {
    taxonomy: SYNTHETIC_ERROR_TAXONOMY["transport.confirmation_timeout"]!,
  });
  assert.equal(confirmation.category, "unknown");
  assert.equal(confirmation.retryable, false);
  assert.equal(isTransientError(confirmation), false);
  // Non-transient statuses/codes stay unknown, like Python's specific list.
  assert.equal(
    classifyError(Object.assign(new Error("nope"), { status: 501 })).category,
    "unknown"
  );
  assert.equal(
    classifyError(Object.assign(new Error("denied"), { code: "EACCES" })).category,
    "unknown"
  );
});

test("wrapped errors keep the original cause accessible", () => {
  const root = new Error("socket hang up");
  const wrapped = StreamPayError.fromRpc("transport", root.message, undefined, root);
  assert.equal(wrapped.cause, root);
  assert.equal(Object.keys(wrapped).includes("cause"), false);
});
