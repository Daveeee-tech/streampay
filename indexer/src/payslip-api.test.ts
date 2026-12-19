import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as http from "node:http";
import { Keypair, Networks } from "@stellar/stellar-sdk";

import { StreamStore } from "./store.js";
import { createApp } from "./index.js";
import {
  PAYSLIP_REQUEST_ACTION,
  PAYSLIP_REQUEST_DOMAIN,
  SEP53_MESSAGE_PREFIX,
  buildPayslipRequestMessage,
  type PayslipRequestPayload,
} from "./payslip-api.js";
import { verifyPayslipContentHash, type PayslipDocument } from "./payslips.js";
import type { DecodedEvent } from "./types.js";

const NETWORK = Networks.TESTNET;
// Fixed clock: period [1000, 2000) is complete, signatures expire at 100_300.
const NOW_MS = 100_000_000;

const employer = Keypair.random();
const employee = Keypair.random();
const stranger = Keypair.random();
const TOKEN = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

let eventSeq = 0;
function event(
  name: string,
  streamId: string,
  ledger: number,
  closedAtSeconds: number,
  data: Record<string, unknown>,
): DecodedEvent {
  eventSeq += 1;
  return {
    id: `evt-${eventSeq}`,
    pagingToken: String(eventSeq),
    ledger,
    ledgerClosedAt: new Date(closedAtSeconds * 1000).toISOString(),
    contractId: "C123",
    name,
    streamId,
    data: data as DecodedEvent["data"],
    txHash: `tx-${eventSeq}`,
  };
}

/**
 * Stream 1: 10000 over [0, 10000) = 1/s, fee 50 at creation (t=10),
 * claims 400@500 and 100@1500. Period [1000,2000): accrued 1000,
 * claimed 100, fees 0 (fee is before the period), outstanding 2000-500=1500.
 * Stream 2 (other employee): must never leak into this payslip.
 */
function seededStore(): StreamStore {
  const store = new StreamStore(":memory:");
  store.ingestPage(
    [
      event("stream_created", "1", 10, 10, {
        sender: employer.publicKey(),
        recipient: employee.publicKey(),
        token: TOKEN,
        deposit: "10000",
        start_time: "0",
        end_time: "10000",
        cancelable: true,
      }),
      event("fee_charged", "1", 10, 10, {
        token: TOKEN,
        payer: employer.publicKey(),
        amount: "50",
        fee_bps: 50,
      }),
      event("withdrawn", "1", 20, 500, {
        recipient: employee.publicKey(),
        amount: "400",
        withdrawn_total: "400",
      }),
      event("withdrawn", "1", 30, 1500, {
        recipient: employee.publicKey(),
        amount: "100",
        withdrawn_total: "500",
      }),
      event("stream_created", "2", 11, 11, {
        sender: employer.publicKey(),
        recipient: stranger.publicKey(),
        token: TOKEN,
        deposit: "7777",
        start_time: "0",
        end_time: "10000",
        cancelable: true,
      }),
    ],
    "30",
    30,
  );
  return store;
}

function payload(overrides: Partial<PayslipRequestPayload> = {}): PayslipRequestPayload {
  return {
    action: PAYSLIP_REQUEST_ACTION,
    version: "1",
    domain: PAYSLIP_REQUEST_DOMAIN,
    network: NETWORK,
    role: "employee",
    requester: employee.publicKey(),
    employee_wallet: employee.publicKey(),
    employer_sender: employer.publicKey(),
    roster_id: "emp-1",
    payroll_run_id: null,
    period_start: 1000,
    period_end: 2000,
    format: "json",
    nonce: `nonce-${Math.random().toString(36).slice(2)}-0123456789`,
    expires_at: 100_300,
    ...overrides,
  };
}

function sign(signer: Keypair, body: PayslipRequestPayload): string {
  const digest = createHash("sha256")
    .update(SEP53_MESSAGE_PREFIX, "utf8")
    .update(buildPayslipRequestMessage(body), "utf8")
    .digest();
  return Buffer.from(signer.sign(digest)).toString("base64");
}

async function withServer(
  store: StreamStore,
  options: { payslipApi?: boolean; apiKeys?: boolean },
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = createApp(
    store,
    undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined,
    options.apiKeys ? { enabled: true, adminToken: "admin-token-for-tests" } : undefined,
    undefined,
    options.payslipApi === false ? undefined : { networkPassphrase: NETWORK, now: () => NOW_MS },
  );
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as { port: number };
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function post(
  baseUrl: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string>; text: string }> {
  const response = await fetch(`${baseUrl}/api/payslips`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, headers: Object.fromEntries(response.headers.entries()), text: await response.text() };
}

function signedBody(signer: Keypair, overrides: Partial<PayslipRequestPayload> = {}): Record<string, unknown> {
  const body = payload(overrides);
  return { ...body, signature: sign(signer, body) };
}

describe("POST /api/payslips (#783 wiring)", () => {
  it("employee-signed request returns a verifiable payslip from journal history", async () => {
    const store = seededStore();
    try {
      await withServer(store, {}, async (baseUrl) => {
        const res = await post(baseUrl, signedBody(employee));
        assert.equal(res.status, 200, res.text);
        assert.equal(res.headers["cache-control"], "no-store");
        assert.match(String(res.headers["content-disposition"]), /attachment; filename="payslip_emp-1_1970-01-01_1970-01-01_[0-9a-f]{8}\.json"/);
        const doc = JSON.parse(res.text) as PayslipDocument & { verification: unknown };
        assert.ok(verifyPayslipContentHash(doc));
        assert.equal(doc.content.data_as_of_ledger, 30);
        assert.equal(doc.content.lines.length, 1, "other employee's stream must not leak in");
        const line = doc.content.lines[0]!;
        assert.equal(line.stream_id, "1");
        assert.equal(line.accrued_in_period, "1000");
        assert.equal(line.claimed_in_period, "100");
        assert.equal(line.fees_in_period, "0");
        assert.equal(line.outstanding_at_period_end, "1500");
        assert.equal(doc.content.totals_by_asset[0]!.accrued_in_period, "1000");
      });
    } finally {
      store.close();
    }
  });

  it("employer-signed request can fetch the same payslip as CSV and HTML", async () => {
    const store = seededStore();
    try {
      await withServer(store, {}, async (baseUrl) => {
        const csv = await post(baseUrl, signedBody(employer, {
          role: "employer",
          requester: employer.publicKey(),
          format: "csv",
          period_start: 0,
          period_end: 2000,
        }));
        assert.equal(csv.status, 200, csv.text);
        assert.match(String(csv.headers["content-type"]), /text\/csv/);
        // Fee at t=10 is inside [0,2000) now.
        assert.ok(csv.text.includes(",50,"), csv.text);
        const html = await post(baseUrl, signedBody(employer, {
          role: "employer",
          requester: employer.publicKey(),
          format: "html",
        }));
        assert.equal(html.status, 200, html.text);
        assert.match(String(html.headers["content-type"]), /text\/html/);
        assert.ok(html.text.includes("<h1>Payslip</h1>"));
      });
    } finally {
      store.close();
    }
  });

  it("rejects unsigned, wrong-signer, tampered, expired and replayed requests", async () => {
    const store = seededStore();
    try {
      await withServer(store, {}, async (baseUrl) => {
        const unsigned = await post(baseUrl, { ...payload() });
        assert.equal(unsigned.status, 400);

        const wrongSigner = await post(baseUrl, signedBody(stranger));
        assert.equal(wrongSigner.status, 401);

        const tamperedBody = signedBody(employee);
        tamperedBody.period_end = 3000; // signature no longer covers the request
        assert.equal((await post(baseUrl, tamperedBody)).status, 401);

        const expired = await post(baseUrl, signedBody(employee, { expires_at: 99_999 }));
        assert.equal(expired.status, 401);

        const wrongNetwork = await post(baseUrl, signedBody(employee, { network: Networks.PUBLIC }));
        assert.equal(wrongNetwork.status, 401);

        const replay = signedBody(employee);
        assert.equal((await post(baseUrl, replay)).status, 200);
        const second = await post(baseUrl, replay);
        assert.equal(second.status, 401);
        assert.match(second.text, /nonce/);
      });
    } finally {
      store.close();
    }
  });

  it("a stranger cannot fetch another employee's payslip by signing as themselves", async () => {
    const store = seededStore();
    try {
      await withServer(store, {}, async (baseUrl) => {
        const asEmployee = await post(baseUrl, signedBody(stranger, { requester: stranger.publicKey() }));
        assert.equal(asEmployee.status, 403);
        const asEmployer = await post(baseUrl, signedBody(stranger, {
          role: "employer",
          requester: stranger.publicKey(),
        }));
        assert.equal(asEmployer.status, 403);
        assert.ok(!asEmployer.text.includes("1000"), "denial must carry no payslip data");
      });
    } finally {
      store.close();
    }
  });

  it("fails closed when unconfigured, when the period is unfinished, and when no streams match", async () => {
    const store = seededStore();
    try {
      await withServer(store, { payslipApi: false }, async (baseUrl) => {
        const res = await post(baseUrl, signedBody(employee));
        assert.equal(res.status, 503);
        assert.match(res.text, /payslip_unavailable/);
      });
      await withServer(store, {}, async (baseUrl) => {
        const future = await post(baseUrl, signedBody(employee, { period_start: 90_000, period_end: 200_000 }));
        assert.equal(future.status, 422);
        assert.match(future.text, /period_not_complete/);

        const noStreams = await post(baseUrl, signedBody(employee, { period_start: 20_000, period_end: 30_000 }));
        assert.equal(noStreams.status, 404);
      });
    } finally {
      store.close();
    }
  });

  it("refuses history it cannot model exactly instead of approximating", async () => {
    const store = seededStore();
    try {
      // A party transfer mid-history: parties are not constant, so the
      // payslip boundary cannot be proven from this journal.
      store.ingestPage(
        [event("ownership_accepted", "1", 40, 1600, {
          role: "recipient",
          previous_owner: employee.publicKey(),
          new_owner: stranger.publicKey(),
        })],
        "40",
        40,
      );
      await withServer(store, {}, async (baseUrl) => {
        const res = await post(baseUrl, signedBody(employee));
        assert.equal(res.status, 422, res.text);
        assert.match(res.text, /history_unsupported/);
      });
    } finally {
      store.close();
    }
  });

  it("pause/resume and cancellation settlement fold into the payslip", async () => {
    const store = new StreamStore(":memory:");
    try {
      // 5000 over [1000,2000) = 5/s, paused [1200,1500): accrued 3500.
      // Cancelled at 1800: stream time 1500, accrued 2500, settlement 1500
      // after a 1000 claim at 1600. Outstanding at period end 0.
      store.ingestPage(
        [
          event("stream_created", "7", 10, 1000, {
            sender: employer.publicKey(),
            recipient: employee.publicKey(),
            token: TOKEN,
            deposit: "5000",
            start_time: "1000",
            end_time: "2000",
            cancelable: true,
          }),
          event("stream_paused", "7", 11, 1200, { paused_at: "1200" }),
          event("stream_resumed", "7", 12, 1500, { new_end_time: "2300" }),
          event("withdrawn", "7", 13, 1600, {
            recipient: employee.publicKey(),
            amount: "1000",
            withdrawn_total: "1000",
          }),
          event("stream_cancelled", "7", 14, 1800, {
            cancelled_by: employer.publicKey(),
            recipient_amount: "1500",
            sender_amount: "2500",
          }),
        ],
        "14",
        14,
      );
      await withServer(store, {}, async (baseUrl) => {
        const res = await post(baseUrl, signedBody(employee));
        assert.equal(res.status, 200, res.text);
        const doc = JSON.parse(res.text) as PayslipDocument;
        const line = doc.content.lines[0]!;
        assert.equal(line.accrued_in_period, "2500");
        assert.equal(line.claimed_in_period, "2500");
        assert.equal(line.settlement_in_period, "1500");
        assert.equal(line.outstanding_at_period_end, "0");
        assert.equal(line.status, "cancelled");
      });
    } finally {
      store.close();
    }
  });

  it("API-key enforcement adds a streams:read transport gate on top of the signature", async () => {
    const store = seededStore();
    try {
      const { plaintext } = store.apiKeys.createKey(
        { tenantId: "acme", name: "payslip-reader", scopes: ["streams:read"] },
        "test",
        NOW_MS,
      );
      await withServer(store, { apiKeys: true }, async (baseUrl) => {
        const noKey = await post(baseUrl, signedBody(employee));
        assert.equal(noKey.status, 401);
        const withKey = await post(baseUrl, signedBody(employee), {
          Authorization: `Bearer ${plaintext}`,
        });
        assert.equal(withKey.status, 200, withKey.text);
        // The key alone never substitutes for the wallet signature.
        const keyOnly = await post(baseUrl, { ...payload(), signature: Buffer.alloc(64).toString("base64") }, {
          Authorization: `Bearer ${plaintext}`,
        });
        assert.equal(keyOnly.status, 401);
      });
    } finally {
      store.close();
    }
  });
});
