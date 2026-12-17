# Resumable streaming-events clients (Rust & Python)

The Rust and Python SDKs now have the typed, cursor-replay event
subscription TypeScript has (`subscribeEvents`, #496), over the indexer's
SSE transport (see [EVENT_FEED_CONTRACT.md](EVENT_FEED_CONTRACT.md)).
Issue #820.

## Semantics (shared, both languages)

- **At-least-once transport, exactly-once application.** Reconnects resume
  with `Last-Event-ID` from the last *received* cursor; a fresh process
  resumes from the durable checkpoint. Replay overlap is absorbed by
  dedupe on event id (bounded FIFO, default 1,000) plus monotonic `seq`
  when the envelope carries one. No event is applied twice within a run;
  none is skipped silently.
- **Checkpoint only after ack.** The checkpoint store (in-memory, file, or
  SQLite in Python; in-memory or file in Rust) advances only when the
  consumer acks / the handler returns success. A handler failure leaves
  the checkpoint at the previous event, so it is redelivered next run.
- **Reconnect** uses exponential backoff with full jitter (1s → 30s cap by
  default), resetting after a successfully accepted event.
- **Backpressure is bounded.** `block` (default): the producer waits /
  the transport is not polled while the buffer (default 128) is full —
  memory never grows unbounded under a slow consumer. `drop_oldest`: the
  oldest buffered event is discarded and a `Gap` delivery signals how
  many were dropped; treat it as a resync signal, never ignore it. The
  `run_subscription` runners (both languages, sync and async) stop and
  raise on a `Gap` rather than continuing — continuing would ack later
  events and move the checkpoint past the dropped ones.
- **Gap / resync.** HTTP 410 or a `resync_required` frame raises the typed
  `ResyncRequired` error (terminal, not retried — including when it
  arrives mid-stream after good events, which are delivered first):
  rebuild local state from a snapshot, clear the checkpoint,
  resubscribe. The client never silently restarts from genesis.
- **Checkpoint corruption fails loudly** (`CheckpointCorrupt`) with the
  recovery path, instead of silently restarting from genesis.
- **Retracted/reorg tombstones** (see [OUTBOX.md](OUTBOX.md)) are
  delivered as events with `retracted` set and the retract reason.

## Python

```python
from streampay import SqliteCheckpointStore, SubscriptionConfig, run_subscription

config = SubscriptionConfig(
    event_feed_url="https://indexer.example/events/stream",
    checkpoint_store=SqliteCheckpointStore("checkpoints.db"),
)
run_subscription("7", config, lambda event: print(event.id, event.type))
```

Sync (`subscribe_events` / `run_subscription`) and async
(`subscribe_events_async` / `run_subscription_async`) APIs share the core;
the async producer runs the blocking transport in a thread feeding a
bounded `asyncio.Queue`, so backpressure still holds. Default transport is
stdlib `urllib`; inject `config.transport` for tests/custom HTTP.
Example: `sdks/python/examples/subscription.py`.

## Rust

```rust
use streampay_sdk::subscription::{
    run_subscription, FileCheckpointStore, HttpTransport, Subscription,
    SubscriptionConfig,
};

let mut subscription = Subscription::new(
    HttpTransport::new("http://127.0.0.1:8787/events/stream"),
    FileCheckpointStore::new("checkpoints.json"),
    "7",
    SubscriptionConfig::default(),
)?;
run_subscription(&mut subscription, |event| {
    println!("{} {}", event.id, event.event_type);
    Ok(())
}, None).await?;
```

`Subscription` implements `futures_core::Stream` (new `futures-core`
dependency) and is executor-agnostic; sleep/jitter are injectable via
`with_clock`. The bundled `HttpTransport` is plain HTTP/1.1 SSE on a
reader thread — for HTTPS, implement the poll-based `EventTransport`
trait over your HTTP client. Example:
`sdks/rust/examples/subscription.rs`.
