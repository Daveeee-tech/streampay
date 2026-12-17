import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { StreamPayClient, type WithdrawEntry } from "@streampay/sdk";
import { StreamPayProvider, useClaimAll } from "../src/index.js";

const fake = vi.hoisted(() => ({
  ids: [] as bigint[],
  pages: [] as Array<{ offset: number; limit: number }>,
  chunks: [] as bigint[][],
  failChunkAtCall: Number.POSITIVE_INFINITY,
  chunkGate: undefined as Promise<void> | undefined,
  amountPerStream: 10n,
}));

vi.mock("@streampay/sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@streampay/sdk")>();
  class MockStreamPayClient {
    readonly networkPassphrase = "Test SDF Network ; September 2015";
    async recipientStreams({ offset, limit }: { recipient: string; offset: number; limit: number }) {
      fake.pages.push({ offset, limit });
      return fake.ids.slice(offset, offset + limit);
    }
    get admin() {
      return {
        async withdrawMany({ streamIds }: { recipient: string; streamIds: bigint[]; strict: boolean }): Promise<WithdrawEntry[]> {
          fake.chunks.push([...streamIds]);
          if (fake.chunkGate) await fake.chunkGate;
          if (fake.chunks.length === fake.failChunkAtCall) {
            throw new Error("signature rejected");
          }
          return streamIds.map((streamId) => ({ streamId, amount: fake.amountPerStream, code: 0 }));
        },
      };
    }
    async *subscribeEvents() {}
  }
  return { ...actual, StreamPayClient: MockStreamPayClient };
});

const contractId = "CABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGCK3";

function ClaimAllView() {
  const claim = useClaimAll("GRECIPIENT");
  return (
    <div>
      <div>
        status {claim.status} chunk {claim.chunkIndex}/{claim.chunkCount} claimed{" "}
        {String(claim.claimedTotal)} failed {claim.failedIds.map(String).join(",")}
      </div>
      <button onClick={() => void claim.claimAll()}>claim all</button>
      <button onClick={() => void claim.resume()}>resume</button>
      <button onClick={() => claim.cancel()}>cancel</button>
    </div>
  );
}

function renderClaimAll(children: ReactNode = <ClaimAllView />) {
  return render(
    <StreamPayProvider client={new StreamPayClient({ contractId })}>{children}</StreamPayProvider>
  );
}

beforeEach(() => {
  fake.ids = [];
  fake.pages = [];
  fake.chunks = [];
  fake.failChunkAtCall = Number.POSITIVE_INFINITY;
  fake.chunkGate = undefined;
  fake.amountPerStream = 10n;
});

afterEach(() => cleanup());

describe("useClaimAll", () => {
  test("pages all recipient streams and claims in chunks of at most 20", async () => {
    fake.ids = Array.from({ length: 45 }, (_, i) => BigInt(i + 1));
    renderClaimAll();
    fireEvent.click(screen.getByText("claim all"));
    await waitFor(() => expect(screen.getByText(/status done/)).toBeTruthy());
    expect(fake.pages.length).toBeGreaterThan(0);
    expect(fake.chunks.map((chunk) => chunk.length)).toEqual([20, 20, 5]);
    expect(screen.getByText(/chunk 3\/3 claimed 450/)).toBeTruthy();
  });

  test("empty recipient resolves to done with zero totals and no transactions", async () => {
    renderClaimAll();
    fireEvent.click(screen.getByText("claim all"));
    await waitFor(() => expect(screen.getByText(/status done/)).toBeTruthy());
    expect(fake.chunks).toEqual([]);
    expect(screen.getByText(/chunk 0\/0 claimed 0/)).toBeTruthy();
  });

  test("partial failure keeps completed chunks and resume retries only the remainder", async () => {
    fake.ids = Array.from({ length: 45 }, (_, i) => BigInt(i + 1));
    fake.failChunkAtCall = 2;
    renderClaimAll();
    fireEvent.click(screen.getByText("claim all"));
    await waitFor(() => expect(screen.getByText(/status partial/)).toBeTruthy());
    expect(screen.getByText(/claimed 200/)).toBeTruthy();
    expect(screen.getByText(/failed 21,22/)).toBeTruthy();

    fake.failChunkAtCall = Number.POSITIVE_INFINITY;
    fireEvent.click(screen.getByText("resume"));
    await waitFor(() => expect(screen.getByText(/status done/)).toBeTruthy());
    // First chunk claimed once; resume re-ran chunks 2 and 3 only.
    expect(fake.chunks.map((chunk) => chunk[0])).toEqual([1n, 21n, 21n, 41n]);
    expect(screen.getByText(/claimed 450/)).toBeTruthy();
  });

  test("cancel stops before the next chunk", async () => {
    fake.ids = Array.from({ length: 45 }, (_, i) => BigInt(i + 1));
    let release!: () => void;
    fake.chunkGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    renderClaimAll();
    fireEvent.click(screen.getByText("claim all"));
    await waitFor(() => expect(fake.chunks.length).toBe(1));
    fireEvent.click(screen.getByText("cancel"));
    await act(async () => {
      release();
    });
    await waitFor(() => expect(screen.getByText(/status cancelled/)).toBeTruthy());
    expect(fake.chunks.length).toBe(1);
  });

  test("double invocation is guarded to a single run", async () => {
    fake.ids = [1n, 2n, 3n];
    let release!: () => void;
    fake.chunkGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    renderClaimAll();
    fireEvent.click(screen.getByText("claim all"));
    fireEvent.click(screen.getByText("claim all"));
    await waitFor(() => expect(fake.chunks.length).toBe(1));
    await act(async () => {
      release();
    });
    await waitFor(() => expect(screen.getByText(/status done/)).toBeTruthy());
    expect(fake.chunks.length).toBe(1);
  });

  test("unmount mid-flight causes no state update errors", async () => {
    fake.ids = [1n, 2n, 3n];
    let release!: () => void;
    fake.chunkGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const errors: unknown[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => errors.push(args));
    const view = renderClaimAll();
    fireEvent.click(screen.getByText("claim all"));
    await waitFor(() => expect(fake.chunks.length).toBe(1));
    view.unmount();
    await act(async () => {
      release();
    });
    spy.mockRestore();
    expect(errors).toEqual([]);
  });
});
