import { describe, expect, it } from "vitest";
import {
  buildOnchainReferenceOnly,
  exportTravelRulePacket,
  findTravelRuleLeaksInOnchainPayload,
  importTravelRulePacket,
  shouldCollectTravelRuleData,
  TRAVEL_RULE_CHANNEL_NOTICE,
  TRAVEL_RULE_SCHEMA_VERSION,
  validateTravelRulePacket,
  type TravelRulePacket,
} from "./travel-rule";

const VALID_TX_HASH = "a".repeat(64);

function validFixture(): TravelRulePacket {
  return {
    schema_version: TRAVEL_RULE_SCHEMA_VERSION,
    packet_id: "trp_fixture_001",
    created_at: "2026-12-17T12:00:00.000Z",
    reference: {
      stream_id: "42",
      tx_hash: VALID_TX_HASH,
      asset_code: "USDC",
      amount: "1500.00",
    },
    originator: {
      name: "Acme Payroll Holdings Ltd",
      account_number: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      institution_name: "Acme Treasury VASP",
      institution_lei: "5493001KJTIIGC8Y1R12",
      country: "US",
    },
    beneficiary: {
      name: "Jane Doe",
      account_number: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB6T",
      institution_name: "Example Counterparty Anchor",
      country: "DE",
    },
    operator_threshold: {
      threshold_amount: "1000",
      threshold_currency: "USD",
      triggered: true,
    },
    channel_notice: TRAVEL_RULE_CHANNEL_NOTICE,
  };
}

describe("travel-rule schema & validation (#805)", () => {
  it("accepts a valid fixture packet", () => {
    const result = validateTravelRulePacket(validFixture());
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.packet.schema_version).toBe("1.0.0");
      expect(result.packet.reference.stream_id).toBe("42");
    }
  });

  it("rejects invalid fixture packets with field-level errors", () => {
    const bad = {
      schema_version: "1.0.0",
      packet_id: "",
      created_at: "not-a-date",
      reference: {
        stream_id: "",
        tx_hash: "short-hash",
        asset_code: "USDC",
        amount: "-50",
      },
      originator: {
        name: "",
        account_number: "GABC",
        country: "USA", // must be 2 chars
        institution_lei: "BADLEI",
      },
      beneficiary: null,
    };

    const result = validateTravelRulePacket(bad);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      const paths = result.errors.map((e) => e.path);
      expect(paths).toContain("packet_id");
      expect(paths).toContain("created_at");
      expect(paths).toContain("reference.stream_id");
      expect(paths).toContain("reference.tx_hash");
      expect(paths).toContain("reference.amount");
      expect(paths).toContain("originator.name");
      expect(paths).toContain("originator.country");
      expect(paths).toContain("originator.institution_lei");
      expect(paths).toContain("beneficiary");
    }
  });

  it("round-trips export -> import cleanly", () => {
    const packet = validFixture();
    const json = exportTravelRulePacket(packet);
    const imported = importTravelRulePacket(json);
    expect(imported.valid).toBe(true);
    if (imported.valid) {
      expect(imported.packet).toEqual(packet);
    }
  });

  it("rejects future schema versions gracefully", () => {
    const futureMajor = { ...validFixture(), schema_version: "2.0.0" };
    const futureMinor = { ...validFixture(), schema_version: "1.1.0" };

    for (const candidate of [futureMajor, futureMinor]) {
      const res = importTravelRulePacket(JSON.stringify(candidate));
      expect(res.valid).toBe(false);
      if (!res.valid) {
        expect(res.errors[0].path).toBe("schema_version");
        expect(res.errors[0].code).toBe("unsupported_future_version");
        expect(res.errors[0].message).toContain("Unsupported future schema version");
      }
    }
  });

  it("rejects malformed JSON gracefully", () => {
    const res = importTravelRulePacket("{bad json");
    expect(res.valid).toBe(false);
    if (!res.valid) {
      expect(res.errors[0].code).toBe("invalid_json");
    }
  });

  it("enforces operator-configured threshold and data minimization", () => {
    expect(
      shouldCollectTravelRuleData("5000", { enabled: false, threshold_amount: "1000" })
    ).toBe(false);
    expect(
      shouldCollectTravelRuleData("999.99", { enabled: true, threshold_amount: "1000" })
    ).toBe(false);
    expect(
      shouldCollectTravelRuleData("1000.00", { enabled: true, threshold_amount: "1000" })
    ).toBe(true);
    expect(
      shouldCollectTravelRuleData(1500n, { enabled: true, threshold_amount: "1000" })
    ).toBe(true);
  });

  it("binds on-chain by reference only and detects any PII leak into tx memo or event payload", () => {
    const packet = validFixture();
    const refOnly = buildOnchainReferenceOnly(packet);
    expect(refOnly).toEqual({
      stream_id: "42",
      tx_hash: VALID_TX_HASH,
    });

    // Clean on-chain payload with only reference IDs
    const cleanPayload = {
      memo: null,
      args: { stream_id: refOnly.stream_id, amount: "15000000000" },
      events: [{ name: "stream_created", stream_id: refOnly.stream_id, tx_hash: refOnly.tx_hash }],
    };
    expect(findTravelRuleLeaksInOnchainPayload(packet, cleanPayload)).toEqual([]);

    // Leaked PII in memo or event payload must be caught
    const leakyPayload = {
      memo: "Acme Payroll Holdings Ltd",
      events: [{ name: "stream_created", note: "Jane Doe" }],
    };
    const leaks = findTravelRuleLeaksInOnchainPayload(packet, leakyPayload);
    expect(leaks).toContain("originator.name");
    expect(leaks).toContain("beneficiary.name");
  });
});
