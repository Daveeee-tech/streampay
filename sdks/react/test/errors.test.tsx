import { describe, expect, it } from "vitest";

import {
  classifyContractError,
  classifyError,
  errorInfo,
  isRetryableError,
} from "../src/errors.js";

describe("error taxonomy (issue #819)", () => {
  it("classifies contract codes with the shared fields", () => {
    const auth = classifyContractError(12);
    expect(auth.category).toBe("auth");
    expect(auth.retryable).toBe(false);
    expect(auth.machineCode).toBe("contract.not_authorized");
    expect(auth.hint).toMatch(/Sign the transaction/);
  });

  it("unknown codes and empty errors never crash", () => {
    expect(classifyContractError(9999).category).toBe("unknown");
    expect(errorInfo(undefined)).toBeUndefined();
    expect(errorInfo(new Error("Error(Contract, #9)"))?.category).toBe("validation");
  });

  it("synthetic entries and the timeout rule match the fixture", () => {
    expect(errorInfo(Object.assign(new Error("slow"), { name: "TimeoutError" }))).toMatchObject({
      machineCode: "transport.timeout",
      category: "network",
      retryable: true,
    });
    expect(classifyContractError(26).category).toBe("insufficient_funds");
    expect(classifyContractError(28).category).toBe("state_conflict");
    expect(classifyContractError(128).category).toBe("state_conflict");
  });

  it("retryability follows the taxonomy", () => {
    expect(isRetryableError(new Error("Error(Contract, #12)"))).toBe(false);
    expect(classifyError(Object.assign(new Error("slow"), { status: 429 })).category).toBe(
      "rate_limit"
    );
  });
});
