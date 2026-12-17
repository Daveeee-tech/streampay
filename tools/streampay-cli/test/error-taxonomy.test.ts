import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  classifyContractError,
  CLI_EXIT_CODES,
  ERROR_TAXONOMY,
  SYNTHETIC_ERROR_TAXONOMY,
} from "../src/error-taxonomy.ts";
import { mockStream, startMockRpc } from "./mock-rpc.ts";

const fixture = JSON.parse(
  readFileSync(new URL("../../../sdks/spec/error-taxonomy.json", import.meta.url), "utf8")
) as {
  cliExitCodes: Record<string, number>;
  contractErrors: Array<Record<string, unknown>>;
  syntheticErrors: Array<Record<string, unknown>>;
};

test("CLI taxonomy table matches the canonical fixture (parity)", () => {
  assert.equal(Object.keys(ERROR_TAXONOMY).length, fixture.contractErrors.length);
  for (const entry of fixture.contractErrors) {
    assert.deepEqual({ ...ERROR_TAXONOMY[entry.code as number] }, entry);
    assert.ok(!["network", "rate_limit"].includes(entry.category as string));
  }
  assert.equal(
    Object.keys(SYNTHETIC_ERROR_TAXONOMY).length,
    fixture.syntheticErrors.length
  );
  for (const entry of fixture.syntheticErrors) {
    assert.deepEqual(
      { ...SYNTHETIC_ERROR_TAXONOMY[entry.code as string] },
      { ...entry, machineCode: entry.code }
    );
  }
  assert.deepEqual({ ...CLI_EXIT_CODES }, fixture.cliExitCodes);
  assert.equal(classifyContractError(9999).category, "unknown");
  assert.equal(classifyContractError(9999).retryable, false);
  assert.equal(classifyContractError(12).category, "auth");
  // Transfer/hook/NFT failures are contract outcomes, not network problems.
  assert.equal(classifyContractError(26).category, "insufficient_funds");
  assert.equal(classifyContractError(28).category, "state_conflict");
  assert.equal(classifyContractError(124).category, "state_conflict");
  assert.equal(classifyContractError(128).category, "state_conflict");
});

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const contract = "CBEPDNVYXQGWB5YUBXKJWYJA7OXTZW5LFLNO5JRRGE6Z6C5OSUZPCCEL";

async function runCliAgainstSimulationError(
  simulationError: string
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const rpc = await startMockRpc(contract, [mockStream()], simulationError);
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          "--experimental-strip-types",
          cliPath,
          "--contract",
          contract,
          "--rpc-url",
          rpc.url,
          "--network",
          "testnet",
          "--json",
          "get",
          "--stream-id",
          "7",
        ],
        { stdio: ["pipe", "pipe", "pipe"] }
      );
      child.stdin.end();
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  } finally {
    await rpc.close();
  }
}

test("real CLI run: contract error exits by category with --json taxonomy fields", { timeout: 90_000 }, async () => {
  // #12 NotAuthorized is auth -> exit 3, not the legacy SIMULATION exit.
  const auth = await runCliAgainstSimulationError(
    "HostError: Error(Contract, #12) not authorized"
  );
  assert.equal(auth.code, CLI_EXIT_CODES.auth, auth.stderr || auth.stdout);
  const authJson = JSON.parse(auth.stdout.trim()) as {
    schemaVersion: number;
    ok: boolean;
    error: Record<string, unknown>;
  };
  assert.equal(authJson.schemaVersion, 1);
  assert.equal(authJson.ok, false);
  assert.equal(authJson.error.code, "SIMULATION");
  assert.equal(authJson.error.category, "auth");
  assert.equal(authJson.error.retryable, false);
  assert.equal(authJson.error.machineCode, "contract.not_authorized");
  assert.match(String(authJson.error.hint), /Sign the transaction/);
  assert.match(String(authJson.error.message), /Error\(Contract, #12\)/);

  // #26 DepositTransferFailed is insufficient_funds -> exit 4.
  const funds = await runCliAgainstSimulationError("Error(Contract, #26)");
  assert.equal(funds.code, CLI_EXIT_CODES.insufficient_funds, funds.stderr || funds.stdout);
  const fundsJson = JSON.parse(funds.stdout.trim()) as {
    error: Record<string, unknown>;
  };
  assert.equal(fundsJson.error.category, "insufficient_funds");
  assert.equal(fundsJson.error.machineCode, "contract.deposit_transfer_failed");

  // No contract code: SIMULATION is state_conflict -> exit 5 (was legacy 4).
  const plain = await runCliAgainstSimulationError("simulation blew up");
  assert.equal(plain.code, CLI_EXIT_CODES.state_conflict, plain.stderr || plain.stdout);
  const plainJson = JSON.parse(plain.stdout.trim()) as {
    error: Record<string, unknown>;
  };
  assert.equal(plainJson.error.category, "state_conflict");
  assert.equal(plainJson.error.retryable, false);
  assert.equal(plainJson.error.machineCode, "cli.simulation");
});
