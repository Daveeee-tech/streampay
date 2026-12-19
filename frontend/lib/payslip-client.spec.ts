import { describe, expect, it, vi } from "vitest";
import {
  buildPayslipRequestPayload,
  canonicalPayslipRequestMessage,
  fetchPayslip,
} from "./payslip-client";

const EMPLOYEE = "GALICEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const EMPLOYER = "GEMPLOYERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

function payload() {
  return buildPayslipRequestPayload({
    networkPassphrase: "Test SDF Network ; September 2015",
    role: "employee",
    requester: EMPLOYEE,
    employeeWallet: EMPLOYEE,
    employerSender: EMPLOYER,
    rosterId: "emp-1",
    periodStart: 1000,
    periodEnd: 2000,
    format: "json",
    nonce: "0123456789abcdef0123",
    nowSeconds: 100_000,
  });
}

describe("payslip client (#783 wiring)", () => {
  it("builds the exact canonical message the indexer verifies", () => {
    // Sorted keys, no whitespace: indexer/src/payslip-api.ts hashes these
    // bytes under the SEP-53 prefix, so any drift breaks every signature.
    expect(canonicalPayslipRequestMessage(payload())).toBe(
      `{"action":"STREAM_PAYSLIP_REQUEST","domain":"StreamPayPayslip:v1","employee_wallet":"${EMPLOYEE}","employer_sender":"${EMPLOYER}","expires_at":100300,"format":"json","network":"Test SDF Network ; September 2015","nonce":"0123456789abcdef0123","payroll_run_id":null,"period_end":2000,"period_start":1000,"requester":"${EMPLOYEE}","role":"employee","roster_id":"emp-1","version":"1"}`,
    );
  });

  it("posts the signed payload to the same-origin proxy and returns the file", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response('{"payslip_id":"payslip_x"}', {
        status: 200,
        headers: {
          "content-disposition": 'attachment; filename="payslip_emp-1_1970-01-01_1970-01-01_ab12cd34.json"',
          "x-payslip-id": "payslip_x",
          "x-payslip-content-hash": "ab12cd34",
        },
      }),
    );
    const result = await fetchPayslip(payload(), "c2ln", undefined, fetchImpl as typeof fetch);
    expect(result.filename).toBe("payslip_emp-1_1970-01-01_1970-01-01_ab12cd34.json");
    expect(result.payslipId).toBe("payslip_x");
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/payslip");
    expect(JSON.parse(String(init.body)).signature).toBe("c2ln");
  });

  it("surfaces the indexer's refusal verbatim instead of fabricating a payslip", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { code: "history_unsupported", error: "stream 1: event split_stream is not modelled" },
        { status: 422 },
      ),
    );
    await expect(
      fetchPayslip(payload(), "c2ln", undefined, fetchImpl as typeof fetch),
    ).rejects.toThrow("split_stream is not modelled");
  });
});
