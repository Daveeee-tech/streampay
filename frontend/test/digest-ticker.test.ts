import { describe, it, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

register(pathToFileURL(path.resolve(import.meta.dirname, "loader.mjs")).href);

const FRONTEND = path.resolve(import.meta.dirname, "..");
const { startDigestTicker, DIGEST_TICK_INTERVAL_MS } = await import("../lib/notifications/digest-ticker.ts");
const { defaultDispatcher } = await import("../lib/notifications/dispatcher.ts");
const instrumentation = await import("../instrumentation.ts");

const TICKER_KEY = Symbol.for("streampay.notifications.digestTicker");
const runningTicker = () =>
  (globalThis as Record<symbol, { stop(): void } | undefined>)[TICKER_KEY];

describe("digest ticker: production caller of flushDueDigests (#875)", () => {
  afterEach(() => {
    runningTicker()?.stop();
    mock.timers.reset();
    mock.restoreAll();
  });

  it("flushes due digests every interval, never overlapping, and stops cleanly", async () => {
    mock.timers.enable({ apis: ["setInterval"] });
    const calls: number[] = [];
    const dispatcher = {
      flushDueDigests: async (nowMs: number) => {
        calls.push(nowMs);
        return { dueCount: 0, deliveredCount: 0, failedCount: 0, emptyCount: 0, expiredCount: 0 };
      },
    };
    const ticker = startDigestTicker(dispatcher, { now: () => 42 });
    assert.equal(startDigestTicker(dispatcher), ticker, "one ticker per process");

    mock.timers.tick(DIGEST_TICK_INTERVAL_MS - 1);
    assert.equal(calls.length, 0);
    mock.timers.tick(1);
    await Promise.resolve();
    assert.deepEqual(calls, [42]);
    mock.timers.tick(DIGEST_TICK_INTERVAL_MS);
    await Promise.resolve();
    assert.equal(calls.length, 2);

    ticker.stop();
    mock.timers.tick(5 * DIGEST_TICK_INTERVAL_MS);
    await Promise.resolve();
    assert.equal(calls.length, 2);
    assert.equal(runningTicker(), undefined);
  });

  it("keeps ticking after a failed flush", async () => {
    const errors: unknown[] = [];
    let n = 0;
    const ticker = startDigestTicker(
      {
        flushDueDigests: async () => {
          n++;
          if (n === 1) throw new Error("store down");
          return { dueCount: 1, deliveredCount: 1, failedCount: 0, emptyCount: 0, expiredCount: 0 };
        },
      },
      { onError: (err) => errors.push(err) }
    );
    assert.equal(await ticker.tick(), null);
    assert.equal(errors.length, 1);
    assert.equal((await ticker.tick())?.deliveredCount, 1);
  });

  it("instrumentation register() starts the ticker on the default dispatcher in the Node.js runtime", async () => {
    const flush = mock.method(defaultDispatcher, "flushDueDigests");
    const prevRuntime = process.env.NEXT_RUNTIME;
    const prevSwitch = process.env.STREAMPAY_DIGEST_TICKER;
    try {
      process.env.NEXT_RUNTIME = "edge";
      await instrumentation.register();
      assert.equal(runningTicker(), undefined, "not started outside the Node.js runtime");

      process.env.NEXT_RUNTIME = "nodejs";
      process.env.STREAMPAY_DIGEST_TICKER = "off";
      await instrumentation.register();
      assert.equal(runningTicker(), undefined, "STREAMPAY_DIGEST_TICKER=off disables it");

      delete process.env.STREAMPAY_DIGEST_TICKER;
      await instrumentation.register();
      const ticker = runningTicker() as { tick(): Promise<unknown> } | undefined;
      assert.ok(ticker, "ticker started");
      await ticker.tick();
      assert.equal(flush.mock.callCount(), 1);
    } finally {
      if (prevRuntime === undefined) delete process.env.NEXT_RUNTIME;
      else process.env.NEXT_RUNTIME = prevRuntime;
      if (prevSwitch === undefined) delete process.env.STREAMPAY_DIGEST_TICKER;
      else process.env.STREAMPAY_DIGEST_TICKER = prevSwitch;
    }
  });

  it("guard: production code (not only tests) calls flushDueDigests", async () => {
    const sources: string[] = [];
    const walk = async (dir: string) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) sources.push(full);
      }
    };
    await walk(path.join(FRONTEND, "app"));
    await walk(path.join(FRONTEND, "lib"));
    sources.push(path.join(FRONTEND, "instrumentation.ts"));

    const callers: string[] = [];
    for (const file of sources) {
      const text = await readFile(file, "utf8");
      if (/\.flushDueDigests\(/.test(text)) callers.push(path.relative(FRONTEND, file));
    }
    assert.ok(callers.includes(path.join("lib", "notifications", "digest-ticker.ts")), `callers: ${callers}`);
    assert.ok(
      callers.includes(path.join("app", "api", "notifications", "digests", "route.ts")),
      `callers: ${callers}`
    );
    const hook = await readFile(path.join(FRONTEND, "instrumentation.ts"), "utf8");
    assert.match(hook, /startDigestTicker\(defaultDispatcher\)/, "instrumentation.ts starts the ticker");
  });
});
