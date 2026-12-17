import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Account, Keypair, Networks, Transaction } from "@stellar/stellar-sdk";
import { renderAlert } from "../alert.mjs";
import {
  buildCancelStreamOperation,
  buildCreateStreamOperation,
  buildWithdrawMaxOperation,
  buildWithdrawOperation,
} from "../../../frontend/lib/stellar-ops.ts";
import {
  buildTransaction,
  createSenderKeypair,
  DEPOSIT,
  STREAM_DURATION_SECONDS,
  deriveRecipientKeypair,
  validateTestnetFriendbotUrl,
  validateTestnetRpcUrl,
  verifyTestnetPassphrase,
} from "../runner.ts";

const runnerPath = fileURLToPath(new URL("../runner.ts", import.meta.url));
const packagePath = fileURLToPath(new URL("..", import.meta.url));

test("recipient keypair is stable and distinct from the bot keypair", () => {
  const sender = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(7));
  const first = deriveRecipientKeypair(sender);
  const second = deriveRecipientKeypair(sender);

  assert.equal(first.publicKey(), second.publicKey());
  assert.notEqual(first.publicKey(), sender.publicKey());
});

test("sender keypair is ephemeral unless an optional secret is configured", () => {
  const first = createSenderKeypair();
  const second = createSenderKeypair("  ");
  const configured = Keypair.random();

  assert.notEqual(first.publicKey(), second.publicKey());
  assert.equal(createSenderKeypair(configured.secret()).publicKey(), configured.publicKey());
  assert.throws(() => createSenderKeypair("not-a-secret"), {
    message: "STREAMPAY_CANARY_SECRET_KEY is not a valid Stellar secret key",
  });
});

test("only HTTPS RPC endpoints and the official testnet Friendbot are accepted", () => {
  assert.equal(
    validateTestnetRpcUrl("https://soroban-testnet.stellar.org"),
    "https://soroban-testnet.stellar.org/"
  );
  assert.throws(() => validateTestnetRpcUrl("http://soroban-testnet.stellar.org"));
  assert.equal(
    validateTestnetFriendbotUrl("https://friendbot.stellar.org/"),
    "https://friendbot.stellar.org"
  );
  assert.throws(() => validateTestnetFriendbotUrl("https://friendbot.example.com/"));
});

test("reported network is testnet only after its passphrase is verified", () => {
  assert.equal(
    verifyTestnetPassphrase(
      "Test SDF Network ; September 2015"
    ),
    "testnet"
  );
  assert.throws(() => verifyTestnetPassphrase("Public Global Stellar Network ; September 2015"));
});

test("forced failure writes alert-ready XDR evidence without network access", () => {
  const evidencePath = join(tmpdir(), `streampay-canary-${process.pid}-${Date.now()}.json`);
  try {
    const execution = spawnSync(
      process.execPath,
      ["--experimental-strip-types", runnerPath],
      {
        cwd: packagePath,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          STREAMPAY_CANARY_FORCE_FAILURE: "1",
          STREAMPAY_CANARY_EVIDENCE_PATH: evidencePath,
          GITHUB_SHA: "abc123",
          GITHUB_ACTOR: "canary-test",
          GITHUB_REPOSITORY: "example/streampay",
          GITHUB_RUN_ID: "42",
        },
      }
    );
    assert.equal(execution.status, 1, execution.stderr || execution.stdout);

    const result = JSON.parse(readFileSync(evidencePath, "utf8"));
    assert.equal(result.failure.step, "forced failure: create stream simulation");
    assert.equal(result.failure.failureClass, "simulation");
    assert.equal(result.network, "unverified");
    assert.ok(result.failure.operationXdr);
    assert.match(renderAlert(result), /Commit: abc123/);
    assert.match(renderAlert(result), /actions\/runs\/42/);
    assert.match(renderAlert(result), /Operation XDR:/);
  } finally {
    try {
      unlinkSync(evidencePath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
});

test("the canary and the frontend lock the same @stellar/stellar-sdk build", () => {
  // runner.ts imports the operation builders out of frontend/lib/stellar-ops.ts
  // instead of copying them, and Node resolves a bare specifier from the importing
  // file upwards — so one process ends up holding two installs of the SDK: the
  // canary's own copy for its direct import, and the copy that the frontend module
  // loads for itself. buildTransaction() then hands an xdr.Operation built by one
  // copy to a TransactionBuilder from the other.
  //
  // That is only safe while both trees lock the identical version. Dependabot
  // bumps one tree at a time, and a silent cross-version canary is worse than a
  // red one — it reports the lifecycle as healthy while testing a combination that
  // ships nowhere. Pin the invariant so the drift fails at review time rather than
  // inside a scheduled job nobody is watching.
  const lockedSdkVersion = (lockPath) => {
    const { packages } = JSON.parse(readFileSync(lockPath, "utf8"));
    const entry = Object.entries(packages ?? {}).find(([name]) =>
      name.endsWith("node_modules/@stellar/stellar-sdk")
    );
    assert.ok(entry, `${lockPath} does not lock @stellar/stellar-sdk`);
    return entry[1].version;
  };

  const canaryVersion = lockedSdkVersion(join(packagePath, "package-lock.json"));
  const frontendVersion = lockedSdkVersion(
    resolve(packagePath, "../../frontend/package-lock.json")
  );
  assert.equal(
    canaryVersion,
    frontendVersion,
    `tools/canary locks @stellar/stellar-sdk ${canaryVersion} and frontend locks ${frontendVersion}; the canary executes frontend modules against its own copy, so bump both lockfiles together`
  );
});

test("frontend-built operations survive the canary transaction builder", () => {
  // Regression: stellar-ops.ts loads the frontend copy of stellar-sdk while
  // runner.ts loads the canary copy. Identical versions still produce
  // distinct XDR classes, so an operation built by the frontend copy used to
  // fail envelope validation in the canary copy's TransactionBuilder with
  // "invokeContract.functionName: expected string, Uint8Array, or XdrString"
  // (canary run #48, create stream step). buildTransaction must normalize
  // every builder's operation, not just create_stream.
  const contractId = "CBEPDNVYXQGWB5YUBXKJWYJA7OXTZW5LFLNO5JRRGE6Z6C5OSUZPCCEL";
  const tokenId = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
  const sender = Keypair.random();
  const recipient = Keypair.random();
  const operations = {
    create_stream: buildCreateStreamOperation(
      contractId,
      sender.publicKey(),
      recipient.publicKey(),
      tokenId,
      "10000000",
      1_800_000_000n,
      1_800_000_300n,
      true
    ),
    withdraw: buildWithdrawOperation(contractId, "1", "100"),
    withdraw_max: buildWithdrawMaxOperation(contractId, "1"),
    cancel_stream: buildCancelStreamOperation(contractId, sender.publicKey(), "1"),
  };

  for (const [functionName, operation] of Object.entries(operations)) {
    const tx = buildTransaction(new Account(sender.publicKey(), "0"), operation);
    const parsed = new Transaction(tx.toXDR(), Networks.TESTNET);
    assert.equal(
      parsed.operations[0].func.invokeContract.functionName.toString(),
      functionName
    );
  }
});

test("canary deposit accrues enough to clear the minimum claim floor", () => {
  // First claim happens at start + 20s and takes half the accrued balance;
  // the contract rejects mid-stream claims below MIN_CLAIM_AMOUNT
  // (1_000_000 stroops) with ClaimBelowMinimum (#131).
  const accruedAtFirstClaim = (DEPOSIT * 20n) / STREAM_DURATION_SECONDS;
  assert.ok(
    accruedAtFirstClaim / 2n >= 1_000_000n,
    `partial claim ${accruedAtFirstClaim / 2n} is below MIN_CLAIM_AMOUNT`
  );
});
