import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearLocalStreamCache,
  loadStreamIds,
  loadTelemetryConsent,
  saveStreamId,
  saveTelemetryConsent,
  TELEMETRY_CONSENT_STORAGE_KEY,
} from "./storage";
import {
  globalFrontendTracer,
  registerTraceCorrelation,
  traceCorrelationRegistry,
} from "./telemetry";

describe("telemetry consent", () => {
  const values = new Map<string, string>();

  afterEach(() => {
    values.clear();
    saveTelemetryConsent(true);
    vi.unstubAllGlobals();
  });

  it("defaults to the current enabled behavior and persists changes", () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
      },
    });

    expect(loadTelemetryConsent()).toBe(true);
    saveTelemetryConsent(false);
    expect(values.get(TELEMETRY_CONSENT_STORAGE_KEY)).toBe("false");
    expect(loadTelemetryConsent()).toBe(false);
    saveTelemetryConsent(true);
    expect(values.get(TELEMETRY_CONSENT_STORAGE_KEY)).toBe("true");
    expect(loadTelemetryConsent()).toBe(true);
  });

  it("stops span exports and correlation requests as soon as disabled", async () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
      },
    });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    saveTelemetryConsent(false);

    await globalFrontendTracer.withSpan("consent.disabled", () => undefined);
    const context = {
      traceId: "11111111111111111111111111111111",
      spanId: "2222222222222222",
      traceFlags: 1,
    };
    registerTraceCorrelation("consent-disabled-tx", context, "42");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(traceCorrelationRegistry.get("consent-disabled-tx")).toBeNull();
  });

  it("clears offchain local stream cache without affecting other storage", () => {
    vi.stubGlobal("window", {
      localStorage: {
        get length() {
          return values.size;
        },
        key: (index: number) => Array.from(values.keys())[index] ?? null,
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
    });

    saveTelemetryConsent(false);
    saveStreamId("GADDR1", "42");
    expect(loadStreamIds("GADDR1")).toEqual(["42"]);

    const cleared = clearLocalStreamCache("GADDR1");
    expect(cleared).toBe(1);
    expect(loadStreamIds("GADDR1")).toEqual([]);
    expect(loadTelemetryConsent()).toBe(false);
  });
});
