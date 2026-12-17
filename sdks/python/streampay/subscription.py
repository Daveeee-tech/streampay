"""Resumable streaming-events client (issue #820).

Mirrors the TypeScript ``subscribeEvents`` semantics
(``sdks/typescript/src/subscription.ts``) and adds the durability pieces a
payroll backend needs:

- automatic reconnect with exponential backoff + jitter, resuming from the
  last checkpointed cursor (``Last-Event-ID``);
- at-least-once transport with exactly-once *application* semantics via
  dedupe on event id (bounded FIFO) and monotonic ``seq`` when present;
- a checkpoint store interface (in-memory, file, SQLite) whose cursor only
  advances after the consumer acks / the handler succeeds;
- bounded-buffer backpressure: ``block`` (producer waits, memory bounded)
  or ``drop_oldest`` (oldest buffered event dropped, a ``Gap`` is delivered
  so the loss is never silent);
- typed ``ResyncRequired`` when the server cursor has expired/compacted
  (HTTP 410 or a ``resync_required`` frame) instead of silently restarting;
- retracted/reorg tombstones surfaced as events with ``retracted=True``
  (see ``docs/OUTBOX.md``).

Sync (``subscribe_events`` / ``run_subscription``) and async
(``subscribe_events_async`` / ``run_subscription_async``) APIs share the
same core. The default transport is stdlib ``urllib`` over the indexer's
SSE feed; tests inject a fixture transport, so no live network is needed.
"""
from __future__ import annotations

import asyncio
import json
import os
import queue
import random
import sqlite3
import threading
import time
import urllib.error
import urllib.request
from collections import OrderedDict
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
from typing import AsyncIterator, Callable, Iterable, Iterator, Optional

__all__ = [
    "CheckpointCorrupt",
    "CheckpointStore",
    "FeedEvent",
    "FileCheckpointStore",
    "Gap",
    "InMemoryCheckpointStore",
    "OverflowPolicy",
    "ResyncRequired",
    "SqliteCheckpointStore",
    "SubscriptionConfig",
    "SubscriptionError",
    "parse_feed_event",
    "run_subscription",
    "run_subscription_async",
    "subscribe_events",
    "subscribe_events_async",
]


class SubscriptionError(Exception):
    """Base class for subscription failures."""


class ResyncRequired(SubscriptionError):
    """The checkpointed cursor expired/was compacted server-side.

    Recovery: rebuild local state from a snapshot (contract reads / indexer
    history), clear the checkpoint, then resubscribe from the snapshot
    cursor. The client never silently restarts from genesis.
    """

    def __init__(self, cursor: Optional[str], message: str = "") -> None:
        super().__init__(
            message
            or f"cursor {cursor!r} has expired or been compacted; "
            "rebuild from a snapshot and clear the checkpoint before resubscribing"
        )
        self.cursor = cursor


class CheckpointCorrupt(SubscriptionError):
    """Checkpoint storage is unreadable/corrupt. Fails loudly: silently
    restarting from genesis would re-apply or skip events. Recovery:
    inspect/restore the checkpoint file, or delete it deliberately and
    resync from a snapshot."""


class OverflowPolicy(str, Enum):
    BLOCK = "block"
    DROP_OLDEST = "drop_oldest"


@dataclass(frozen=True)
class FeedEvent:
    id: str
    cursor: str
    type: str  # PascalCase, matching the TS/generated event names
    raw_type: str  # snake_case as sent by the indexer
    stream_id: Optional[str]
    ledger: int
    ledger_closed_at: str
    data: dict
    stream: Optional[dict] = None
    seq: Optional[int] = None
    retracted: bool = False
    retract_reason: Optional[str] = None


@dataclass(frozen=True)
class Gap:
    """Delivered under drop-oldest overflow: ``dropped`` buffered events
    were discarded before delivery. Treat as a resync signal for the
    affected range; never ignore it silently."""

    dropped: int
    after_cursor: Optional[str]


def _pascal(snake: str) -> str:
    return "".join(part[:1].upper() + part[1:] for part in snake.split("_") if part)


def parse_feed_event(payload: dict, sse_id: Optional[str] = None) -> FeedEvent:
    """Parse one indexer envelope (docs/EVENT_FEED_CONTRACT.md)."""
    if not isinstance(payload, dict):
        raise SubscriptionError("event feed data must be a JSON object")
    event_id = sse_id or payload.get("id")
    raw_type = payload.get("eventType")
    if not isinstance(event_id, str) or not isinstance(raw_type, str):
        raise SubscriptionError("event feed data is missing its id or eventType")
    if raw_type == "resync_required" or payload.get("error") == "cursor_expired":
        raise ResyncRequired(payload.get("cursor") or event_id)
    data = payload.get("data")
    stream_id = payload.get("streamId")
    if (
        (stream_id is not None and not isinstance(stream_id, str))
        or not isinstance(payload.get("ledger"), int)
        or not isinstance(payload.get("ledgerClosedAt"), str)
        or not isinstance(data, dict)
    ):
        raise SubscriptionError(f"event feed data for {raw_type} has an invalid shape")
    seq = payload.get("seq")
    return FeedEvent(
        id=event_id,
        cursor=event_id,
        type=_pascal(raw_type),
        raw_type=raw_type,
        stream_id=stream_id,
        ledger=payload["ledger"],
        ledger_closed_at=payload["ledgerClosedAt"],
        data=data,
        stream=payload.get("stream") if isinstance(payload.get("stream"), dict) else None,
        seq=seq if isinstance(seq, int) else None,
        retracted=bool(payload.get("retracted") or payload.get("retractedAt")),
        retract_reason=payload.get("retractReason"),
    )


# --------------------------------------------------------------------------- #
# Checkpoint stores
# --------------------------------------------------------------------------- #


class CheckpointStore:
    """Durable cursor storage. ``save`` is only called after consumer ack."""

    def load(self, key: str) -> Optional[str]:
        raise NotImplementedError

    def save(self, key: str, cursor: str) -> None:
        raise NotImplementedError

    def clear(self, key: str) -> None:
        raise NotImplementedError


class InMemoryCheckpointStore(CheckpointStore):
    def __init__(self) -> None:
        self._values: dict[str, str] = {}
        self._lock = threading.Lock()

    def load(self, key: str) -> Optional[str]:
        with self._lock:
            return self._values.get(key)

    def save(self, key: str, cursor: str) -> None:
        with self._lock:
            self._values[key] = cursor

    def clear(self, key: str) -> None:
        with self._lock:
            self._values.pop(key, None)


class FileCheckpointStore(CheckpointStore):
    """JSON file store; writes are atomic (tmp file + rename + fsync)."""

    def __init__(self, path: str | Path) -> None:
        self._path = Path(path)
        self._lock = threading.Lock()

    def _read(self) -> dict:
        if not self._path.exists():
            return {}
        try:
            value = json.loads(self._path.read_text())
        except (OSError, ValueError) as error:
            raise CheckpointCorrupt(
                f"checkpoint file {self._path} is corrupt ({error}); "
                "restore it or delete it deliberately and resync from a snapshot"
            ) from error
        if not isinstance(value, dict) or not all(
            isinstance(k, str) and isinstance(v, str) for k, v in value.items()
        ):
            raise CheckpointCorrupt(
                f"checkpoint file {self._path} has an invalid shape; "
                "restore it or delete it deliberately and resync from a snapshot"
            )
        return value

    def load(self, key: str) -> Optional[str]:
        with self._lock:
            return self._read().get(key)

    def save(self, key: str, cursor: str) -> None:
        with self._lock:
            values = self._read()
            values[key] = cursor
            self._path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._path.with_suffix(self._path.suffix + ".tmp")
            tmp.write_text(json.dumps(values, sort_keys=True))
            with open(tmp, "r+b") as handle:
                os.fsync(handle.fileno())
            os.replace(tmp, self._path)

    def clear(self, key: str) -> None:
        with self._lock:
            values = self._read()
            values.pop(key, None)
            tmp = self._path.with_suffix(self._path.suffix + ".tmp")
            tmp.write_text(json.dumps(values, sort_keys=True))
            os.replace(tmp, self._path)


class SqliteCheckpointStore(CheckpointStore):
    def __init__(self, path: str | Path) -> None:
        self._path = str(path)
        self._lock = threading.Lock()
        try:
            with self._connect() as db:
                db.execute(
                    "CREATE TABLE IF NOT EXISTS streampay_checkpoints "
                    "(key TEXT PRIMARY KEY, cursor TEXT NOT NULL)"
                )
        except sqlite3.Error as error:
            raise CheckpointCorrupt(f"checkpoint database {path} is corrupt: {error}") from error

    def _connect(self) -> sqlite3.Connection:
        return sqlite3.connect(self._path, timeout=5.0)

    def load(self, key: str) -> Optional[str]:
        with self._lock:
            try:
                with self._connect() as db:
                    row = db.execute(
                        "SELECT cursor FROM streampay_checkpoints WHERE key = ?", (key,)
                    ).fetchone()
            except sqlite3.Error as error:
                raise CheckpointCorrupt(
                    f"checkpoint database {self._path} is corrupt: {error}"
                ) from error
            return row[0] if row else None

    def save(self, key: str, cursor: str) -> None:
        with self._lock:
            with self._connect() as db:
                db.execute(
                    "INSERT INTO streampay_checkpoints(key, cursor) VALUES(?, ?) "
                    "ON CONFLICT(key) DO UPDATE SET cursor = excluded.cursor",
                    (key, cursor),
                )

    def clear(self, key: str) -> None:
        with self._lock:
            with self._connect() as db:
                db.execute("DELETE FROM streampay_checkpoints WHERE key = ?", (key,))


# --------------------------------------------------------------------------- #
# Subscription core
# --------------------------------------------------------------------------- #

# A transport connects for (stream_id, cursor) and yields feed events until
# the connection drops (returns) or fails (raises). ResyncRequired is
# terminal; any other exception triggers reconnect with backoff.
Transport = Callable[[str, Optional[str]], Iterable[FeedEvent]]


@dataclass
class SubscriptionConfig:
    event_feed_url: str = ""
    checkpoint_store: Optional[CheckpointStore] = None
    checkpoint_key: Optional[str] = None  # defaults to f"stream:{stream_id}"
    from_cursor: Optional[str] = None
    buffer_capacity: int = 128
    overflow: OverflowPolicy = OverflowPolicy.BLOCK
    dedupe_capacity: int = 1000
    initial_backoff_seconds: float = 1.0
    max_backoff_seconds: float = 30.0
    max_reconnect_attempts: Optional[int] = None  # None = forever
    transport: Optional[Transport] = None
    on_error: Optional[Callable[[BaseException], None]] = None
    sleep: Callable[[float], None] = time.sleep
    random_fn: Callable[[], float] = random.random
    headers: dict = field(default_factory=dict)


class _Core:
    """Reconnect/dedupe/checkpoint state machine shared by sync and async."""

    def __init__(self, stream_id: str, config: SubscriptionConfig) -> None:
        if not str(stream_id).isdigit():
            raise ValueError("stream_id must be an unsigned integer")
        if config.buffer_capacity < 1:
            raise ValueError("buffer_capacity must be >= 1")
        self.stream_id = str(stream_id)
        self.config = config
        self.key = config.checkpoint_key or f"stream:{self.stream_id}"
        store = config.checkpoint_store
        self.cursor: Optional[str] = config.from_cursor or (
            store.load(self.key) if store is not None else None
        )
        # Transport resume cursor (last received) vs durable checkpoint
        # (last acked): reconnects resume from received, a fresh process
        # resumes from the checkpoint and dedupe absorbs the overlap.
        self.received_cursor: Optional[str] = self.cursor
        self._seen: OrderedDict[str, None] = OrderedDict()
        self._last_seq: Optional[int] = None
        self._attempt = 0

    def transport(self) -> Transport:
        if self.config.transport is not None:
            return self.config.transport
        return _urllib_transport(self.config)

    def accept(self, event: FeedEvent) -> bool:
        """Dedupe gate: False for an already-delivered id / old seq."""
        if event.id in self._seen:
            return False
        if event.seq is not None and self._last_seq is not None and event.seq <= self._last_seq:
            return False
        self._seen[event.id] = None
        while len(self._seen) > self.config.dedupe_capacity:
            self._seen.popitem(last=False)
        if event.seq is not None:
            self._last_seq = event.seq
        self.received_cursor = event.cursor
        self._attempt = 0
        return True

    def ack(self, event: FeedEvent) -> None:
        """Advance the durable checkpoint. Call only after handler success."""
        self.cursor = event.cursor
        if self.config.checkpoint_store is not None:
            self.config.checkpoint_store.save(self.key, event.cursor)

    def backoff(self) -> Optional[float]:
        """Next reconnect delay, or None when attempts are exhausted."""
        self._attempt += 1
        if (
            self.config.max_reconnect_attempts is not None
            and self._attempt > self.config.max_reconnect_attempts
        ):
            return None
        ceiling = min(
            self.config.max_backoff_seconds,
            self.config.initial_backoff_seconds * (2 ** min(self._attempt - 1, 30)),
        )
        return ceiling * self.config.random_fn()  # full jitter


def _urllib_transport(config: SubscriptionConfig) -> Transport:
    def connect(stream_id: str, cursor: Optional[str]) -> Iterator[FeedEvent]:
        separator = "&" if "?" in config.event_feed_url else "?"
        url = f"{config.event_feed_url}{separator}streamId={stream_id}"
        headers = {"Accept": "text/event-stream", **config.headers}
        if cursor is not None:
            headers["Last-Event-ID"] = cursor
        request = urllib.request.Request(url, headers=headers)
        try:
            response = urllib.request.urlopen(request)  # noqa: S310 - caller URL
        except urllib.error.HTTPError as error:
            if error.code == 410:
                raise ResyncRequired(cursor) from error
            raise SubscriptionError(f"event feed returned HTTP {error.code}") from error
        content_type = response.headers.get_content_type()
        if content_type != "text/event-stream":
            raise SubscriptionError("event feed response is not text/event-stream")
        yield from _read_sse(response)

    return connect


def _read_sse(response) -> Iterator[FeedEvent]:
    event_id: Optional[str] = None
    data_lines: list[str] = []

    def dispatch() -> Optional[FeedEvent]:
        nonlocal event_id, data_lines
        if not data_lines:
            event_id = None
            return None
        payload = json.loads("\n".join(data_lines))
        parsed = parse_feed_event(payload, event_id)
        event_id = None
        data_lines = []
        return parsed

    for raw in response:
        line = raw.decode("utf-8", "replace").rstrip("\r\n")
        if line == "":
            event = dispatch()
            if event is not None:
                yield event
        elif line.startswith(":"):
            continue
        else:
            field_name, _, value = line.partition(":")
            if value.startswith(" "):
                value = value[1:]
            if field_name == "id" and "\0" not in value:
                event_id = value
            elif field_name == "data":
                data_lines.append(value)
    event = dispatch()
    if event is not None:
        yield event


# --------------------------------------------------------------------------- #
# Sync API
# --------------------------------------------------------------------------- #


class _SyncSubscription:
    """Producer thread + bounded queue: memory stays bounded under a slow
    consumer (block) or loss is signalled (drop_oldest + Gap)."""

    def __init__(self, stream_id: str, config: SubscriptionConfig) -> None:
        self.core = _Core(stream_id, config)
        self.config = config
        self._queue: queue.Queue = queue.Queue(maxsize=config.buffer_capacity)
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._dropped = 0
        self._drop_lock = threading.Lock()

    def ack(self, event: FeedEvent) -> None:
        self.core.ack(event)

    def close(self) -> None:
        self._stop.set()

    def __enter__(self) -> "_SyncSubscription":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def _put(self, item) -> bool:
        if self.config.overflow is OverflowPolicy.BLOCK:
            while not self._stop.is_set():
                try:
                    self._queue.put(item, timeout=0.05)
                    return True
                except queue.Full:
                    continue
            return False
        # drop_oldest
        while True:
            try:
                self._queue.put_nowait(item)
                return True
            except queue.Full:
                try:
                    self._queue.get_nowait()
                    with self._drop_lock:
                        self._dropped += 1
                except queue.Empty:
                    continue

    def _produce(self) -> None:
        transport = self.core.transport()
        try:
            while not self._stop.is_set():
                try:
                    for event in transport(self.core.stream_id, self.core.received_cursor):
                        if self._stop.is_set():
                            return
                        if self.core.accept(event):
                            if not self._put(event):
                                return
                except ResyncRequired as error:
                    self._put(error)
                    return
                except Exception as error:  # reconnect with backoff
                    if self.config.on_error is not None:
                        self.config.on_error(error)
                if self._stop.is_set():
                    return
                delay = self.core.backoff()
                if delay is None:
                    return
                self.config.sleep(delay)
        finally:
            self._put(None)  # end sentinel (may block briefly under BLOCK)

    def __iter__(self) -> Iterator[FeedEvent | Gap]:
        if self._thread is None:
            self._thread = threading.Thread(target=self._produce, daemon=True)
            self._thread.start()
        while True:
            with self._drop_lock:
                dropped, self._dropped = self._dropped, 0
            if dropped:
                yield Gap(dropped=dropped, after_cursor=self.core.cursor)
            item = self._queue.get()
            if item is None:
                return
            if isinstance(item, BaseException):
                raise item
            yield item


def subscribe_events(stream_id: str, config: SubscriptionConfig) -> _SyncSubscription:
    """Iterate feed events; call ``.ack(event)`` after handling each one to
    advance the durable checkpoint. Un-acked events are redelivered on the
    next subscription (at-least-once); dedupe makes application exactly-once
    within a run."""
    return _SyncSubscription(stream_id, config)


def run_subscription(
    stream_id: str,
    config: SubscriptionConfig,
    handler: Callable[[FeedEvent], None],
    *,
    max_events: Optional[int] = None,
) -> int:
    """Run ``handler`` per event, checkpointing only after it succeeds.
    A handler exception stops the run without checkpointing that event.
    A ``Gap`` (drop_oldest overflow) stops the run by raising
    ``SubscriptionError`` — like the Rust client — whether or not
    ``config.on_error`` is set (it is notified first when set): continuing
    would ack later events and move the checkpoint past the dropped ones,
    silently losing them. Resync from a snapshot / replay instead.
    Returns the number of events handled."""
    handled = 0
    subscription = subscribe_events(stream_id, config)
    try:
        for item in subscription:
            if isinstance(item, Gap):
                error = SubscriptionError(
                    f"dropped {item.dropped} buffered events (drop_oldest overflow); "
                    "resync required"
                )
                if config.on_error is not None:
                    config.on_error(error)
                raise error
            handler(item)
            subscription.ack(item)
            handled += 1
            if max_events is not None and handled >= max_events:
                break
    finally:
        subscription.close()
    return handled


# --------------------------------------------------------------------------- #
# Async API
# --------------------------------------------------------------------------- #


class _AsyncSubscription:
    def __init__(self, stream_id: str, config: SubscriptionConfig) -> None:
        self.core = _Core(stream_id, config)
        self.config = config
        self._queue: asyncio.Queue = asyncio.Queue(maxsize=config.buffer_capacity)
        self._task: Optional[asyncio.Task] = None
        self._dropped = 0

    def ack(self, event: FeedEvent) -> None:
        self.core.ack(event)

    async def close(self) -> None:
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None

    async def __aenter__(self) -> "_AsyncSubscription":
        return self

    async def __aexit__(self, *exc) -> None:
        await self.close()

    async def _put(self, item) -> None:
        if self.config.overflow is OverflowPolicy.BLOCK:
            await self._queue.put(item)
            return
        while True:
            try:
                self._queue.put_nowait(item)
                return
            except asyncio.QueueFull:
                try:
                    self._queue.get_nowait()
                    self._dropped += 1
                except asyncio.QueueEmpty:
                    continue

    async def _produce(self) -> None:
        # The (blocking) transport runs in a thread; events cross into the
        # event loop through the bounded queue, so backpressure still holds.
        loop = asyncio.get_running_loop()
        transport = self.core.transport()

        def produce() -> None:
            try:
                while True:
                    try:
                        for event in transport(self.core.stream_id, self.core.received_cursor):
                            if self.core.accept(event):
                                future = asyncio.run_coroutine_threadsafe(
                                    self._put(event), loop
                                )
                                future.result()
                    except ResyncRequired as error:
                        asyncio.run_coroutine_threadsafe(self._put(error), loop).result()
                        return
                    except Exception as error:
                        if self.config.on_error is not None:
                            self.config.on_error(error)
                    delay = self.core.backoff()
                    if delay is None:
                        return
                    self.config.sleep(delay)
            except Exception:
                # Loop closed / task cancelled while blocked on the queue.
                return
            finally:
                try:
                    asyncio.run_coroutine_threadsafe(self._put(None), loop).result(timeout=1)
                except Exception:
                    pass

        await asyncio.to_thread(produce)

    def __aiter__(self) -> AsyncIterator[FeedEvent | Gap]:
        if self._task is None:
            self._task = asyncio.create_task(self._produce())
        return self._iterate()

    async def _iterate(self) -> AsyncIterator[FeedEvent | Gap]:
        while True:
            if self._dropped:
                dropped, self._dropped = self._dropped, 0
                yield Gap(dropped=dropped, after_cursor=self.core.cursor)
            item = await self._queue.get()
            if item is None:
                return
            if isinstance(item, BaseException):
                raise item
            yield item


def subscribe_events_async(
    stream_id: str, config: SubscriptionConfig
) -> _AsyncSubscription:
    """Async-iterate feed events; ``await``-free ``.ack(event)`` after
    handling. Use ``async with`` to guarantee producer shutdown."""
    return _AsyncSubscription(stream_id, config)


async def run_subscription_async(
    stream_id: str,
    config: SubscriptionConfig,
    handler: Callable[[FeedEvent], object],
    *,
    max_events: Optional[int] = None,
) -> int:
    """Async counterpart of ``run_subscription``; handler may be sync or
    return an awaitable. Checkpoint advances only after handler success,
    and a ``Gap`` raises ``SubscriptionError`` (notifying ``on_error``
    first when set) instead of continuing past the dropped events."""
    handled = 0
    subscription = subscribe_events_async(stream_id, config)
    try:
        async for item in subscription:
            if isinstance(item, Gap):
                error = SubscriptionError(
                    f"dropped {item.dropped} buffered events (drop_oldest overflow); "
                    "resync required"
                )
                if config.on_error is not None:
                    config.on_error(error)
                raise error
            result = handler(item)
            if asyncio.iscoroutine(result):
                await result
            subscription.ack(item)
            handled += 1
            if max_events is not None and handled >= max_events:
                break
    finally:
        await subscription.close()
    return handled
