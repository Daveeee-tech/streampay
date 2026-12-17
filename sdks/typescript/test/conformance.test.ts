import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { SPEC_FINGERPRINT } from "../src/generated.js";
import { decodeVector, type VectorFile } from "../src/vectors.js";

const vectorsDir = fileURLToPath(new URL("../../../vectors/", import.meta.url));
const files = readdirSync(vectorsDir).filter((name) => name.endsWith(".json"));

test("the vector suite is present", () => {
  assert.ok(files.length >= 5, `expected vectors in ${vectorsDir}, found ${files.length}`);
});

test("every vector decodes to its expected canonical JSON", () => {
  for (const file of files) {
    const vector = JSON.parse(readFileSync(join(vectorsDir, file), "utf8")) as VectorFile;
    assert.equal(
      vector.specFingerprint,
      SPEC_FINGERPRINT,
      `${file} was generated from a different spec fingerprint`
    );
    assert.deepEqual(decodeVector(vector), vector.expected, `${file} drifted`);
  }
});

test("batch-withdraw vectors pin the event schema shape", () => {
  const schema = JSON.parse(
    readFileSync(
      join(fileURLToPath(new URL("../../../../", import.meta.url)), "schemas/events/v1/events/batch_withdraw_summary.json"),
      "utf8"
    )
  ) as {
    required: string[];
    properties: Record<string, unknown>;
  };

  const batchVectors = files.filter((file) => file.startsWith("batch-withdraw-"));
  assert.ok(batchVectors.length >= 2);

  for (const file of batchVectors) {
    const vector = JSON.parse(readFileSync(join(vectorsDir, file), "utf8")) as
      VectorFile & {
        expected: {
          events: Array<{ name: string; data: Record<string, unknown> }>;
        };
      };
    for (const event of vector.expected.events) {
      if (event.name !== "BatchWithdrawSummary") continue;
      assert.deepEqual(Object.keys(event.data).sort(), [...schema.required].sort());
      for (const settled of (event.data.settled as Array<Record<string, unknown>>)) {
        assert.deepEqual(Object.keys(settled).sort(), ["amount", "stream_id"]);
      }
    }
  }
});

test("pause and resume outcomes each have a vector", () => {
  const byName = new Map(
    files.map((file) => {
      const vector = JSON.parse(readFileSync(join(vectorsDir, file), "utf8")) as VectorFile & {
        name: string;
        expected: {
          transaction: { function: string };
          result: {
            ok?: { start_time: string; end_time: string; status: string } | null;
            error?: { name: string; code: number };
          };
          events: Array<{ name: string; data: Record<string, string> }>;
        };
      };
      return [vector.name, vector] as const;
    })
  );
  const names = [
    "pause-stream",
    "resume-stream",
    "error-pause-not-active",
    "error-pause-already-paused",
    "error-resume-not-paused",
    "get-stream-paused",
    "get-stream-resumed",
  ];
  for (const name of names) assert.ok(byName.has(name), `missing vector ${name}`);

  assert.equal(byName.get("pause-stream")?.expected.events[0]?.name, "StreamPaused");
  assert.equal(byName.get("resume-stream")?.expected.events[0]?.name, "StreamResumed");
  assert.deepEqual(byName.get("error-pause-not-active")?.expected.result.error, {
    name: "StreamNotActive",
    code: 5,
  });
  for (const name of ["error-pause-already-paused", "error-resume-not-paused"]) {
    assert.deepEqual(byName.get(name)?.expected.result.error, {
      name: "InvalidPauseTransition",
      code: 99,
    });
  }

  // Pausing leaves the stored stream alone; resuming shifts the whole
  // window by the paused length, and the event carries the new end.
  const paused = byName.get("get-stream-paused")?.expected.result.ok;
  const resumed = byName.get("get-stream-resumed")?.expected.result.ok;
  assert.ok(paused && resumed);
  assert.equal(paused.status, "Active");
  const shift = BigInt(resumed.start_time) - BigInt(paused.start_time);
  assert.ok(shift > 0n);
  assert.equal(BigInt(resumed.end_time) - BigInt(paused.end_time), shift);
  assert.equal(
    byName.get("resume-stream")?.expected.events[0]?.data.new_end_time,
    resumed.end_time
  );
});
