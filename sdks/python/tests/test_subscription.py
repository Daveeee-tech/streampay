"""Resumable subscription tests against a fixture SSE server (no live network)."""
import asyncio
import json
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from streampay import (  # noqa: E402
    CheckpointCorrupt,
    FileCheckpointStore,
    Gap,
    InMemoryCheckpointStore,
    OverflowPolicy,
    ResyncRequired,
    SqliteCheckpointStore,
    SubscriptionConfig,
    SubscriptionError,
    parse_feed_event,
    run_subscription,
    run_subscription_async,
    subscribe_events,
)


def envelope(i, **extra):
    body = {
        "id": f"evt-{i}",
        "streamId": "7",
        "eventType": "withdrawn",
        "ledger": 100 + i,
        "ledgerClosedAt": "2026-01-01T00:00:00Z",
        "data": {"amount": str(i)},
        "seq": i,
    }
    body.update(extra)
    return body


def ev(i, **extra):
    return parse_feed_event(envelope(i, **extra))


def config(**kwargs):
    kwargs.setdefault("initial_backoff_seconds", 0)
    kwargs.setdefault("sleep", lambda _: None)
    kwargs.setdefault("random_fn", lambda: 0)
    kwargs.setdefault("max_reconnect_attempts", 3)
    return SubscriptionConfig(**kwargs)


class SubscriptionTest(unittest.TestCase):
    def test_reconnect_replay_dedupe_and_checkpoint_after_ack(self):
        calls = []

        def transport(stream_id, cursor):
            calls.append(cursor)
            if len(calls) == 1:
                yield ev(1)
                yield ev(2)
                raise ConnectionError("drop mid-batch")
            yield ev(2)  # replay overlap
            yield ev(3, retracted=True, retractReason="reorg")

        store = InMemoryCheckpointStore()
        seen = []
        handled = run_subscription(
            "7", config(transport=transport, checkpoint_store=store),
            lambda e: seen.append((e.id, e.retracted)), max_events=3,
        )
        self.assertEqual(handled, 3)
        self.assertEqual(seen, [("evt-1", False), ("evt-2", False), ("evt-3", True)])
        self.assertEqual(calls[1], "evt-2")  # resumed from last received
        self.assertEqual(store.load("stream:7"), "evt-3")

    def test_handler_failure_does_not_checkpoint(self):
        def transport(stream_id, cursor):
            yield ev(1)
            yield ev(2)

        store = InMemoryCheckpointStore()

        def handler(event):
            if event.id == "evt-2":
                raise RuntimeError("boom")

        with self.assertRaises(RuntimeError):
            run_subscription(
                "7", config(transport=transport, checkpoint_store=store), handler
            )
        self.assertEqual(store.load("stream:7"), "evt-1")

    def test_resync_required_is_typed_and_terminal(self):
        def transport(stream_id, cursor):
            raise ResyncRequired(cursor)
            yield  # pragma: no cover

        with self.assertRaises(ResyncRequired):
            run_subscription("7", config(transport=transport, from_cursor="evt-old"),
                             lambda e: None)

    def test_drop_oldest_signals_gap_and_buffer_is_bounded(self):
        def transport(stream_id, cursor):
            for i in range(1, 51):
                yield ev(i)

        subscription = subscribe_events(
            "7",
            config(transport=transport, buffer_capacity=4,
                   overflow=OverflowPolicy.DROP_OLDEST),
        )
        items = []
        for item in subscription:
            items.append(item)
            if len([i for i in items if not isinstance(i, Gap)]) >= 4:
                break
        subscription.close()
        gaps = [i for i in items if isinstance(i, Gap)]
        events = [i for i in items if not isinstance(i, Gap)]
        self.assertTrue(gaps, "overflow must be signalled, never silent")
        self.assertLessEqual(len(events), 4)
        self.assertGreater(gaps[0].dropped, 0)

    def _gap_transport(self, release):
        # evt-1 first; the rest only once the handler releases them, while
        # it is still busy — so drop_oldest overflow (and a Gap) is forced.
        def transport(stream_id, cursor):
            yield ev(1)
            release.wait(timeout=5)
            for i in range(2, 21):
                yield ev(i)

        return transport

    def test_run_subscription_gap_raises_without_on_error_and_holds_checkpoint(self):
        # Regression: a Gap was only reported when on_error was set, and
        # the run continued — the next ack moved the checkpoint past the
        # dropped events. It must stop/raise like the Rust client.
        release = threading.Event()
        store = InMemoryCheckpointStore()
        seen = []

        def handler(event):
            seen.append(event.id)
            release.set()
            time.sleep(0.3)  # producer overflows the capacity-2 buffer

        with self.assertRaises(SubscriptionError):
            run_subscription(
                "7",
                config(
                    transport=self._gap_transport(release),
                    checkpoint_store=store,
                    buffer_capacity=2,
                    overflow=OverflowPolicy.DROP_OLDEST,
                    # deliberately no on_error
                ),
                handler,
            )
        self.assertEqual(seen, ["evt-1"])
        self.assertEqual(store.load("stream:7"), "evt-1")

    def test_run_subscription_async_gap_raises_and_holds_checkpoint(self):
        release = threading.Event()
        store = InMemoryCheckpointStore()
        seen = []
        reported = []

        async def main():
            async def handler(event):
                seen.append(event.id)
                release.set()
                await asyncio.sleep(0.3)

            await run_subscription_async(
                "7",
                config(
                    transport=self._gap_transport(release),
                    checkpoint_store=store,
                    buffer_capacity=2,
                    overflow=OverflowPolicy.DROP_OLDEST,
                    on_error=reported.append,
                ),
                handler,
            )

        with self.assertRaises(SubscriptionError):
            asyncio.run(main())
        self.assertEqual(seen, ["evt-1"])
        self.assertEqual(store.load("stream:7"), "evt-1")
        self.assertEqual(len(reported), 1)  # on_error still notified

    def test_checkpoint_stores_and_corruption_fails_loudly(self):
        with tempfile.TemporaryDirectory() as tmp:
            file_store = FileCheckpointStore(Path(tmp) / "cp.json")
            file_store.save("stream:7", "evt-9")
            self.assertEqual(
                FileCheckpointStore(Path(tmp) / "cp.json").load("stream:7"), "evt-9"
            )
            (Path(tmp) / "cp.json").write_text("{not json")
            with self.assertRaises(CheckpointCorrupt):
                file_store.load("stream:7")

            sqlite_store = SqliteCheckpointStore(Path(tmp) / "cp.db")
            sqlite_store.save("stream:7", "evt-10")
            self.assertEqual(sqlite_store.load("stream:7"), "evt-10")
            sqlite_store.clear("stream:7")
            self.assertIsNone(sqlite_store.load("stream:7"))

    def test_fixture_sse_server_drop_and_resume(self):
        requests = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                requests.append(self.headers.get("Last-Event-ID"))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                if len(requests) == 1:
                    body = "".join(
                        f"id: evt-{i}\ndata: {json.dumps(envelope(i))}\n\n" for i in (1, 2)
                    )
                else:
                    body = "".join(
                        f"id: evt-{i}\ndata: {json.dumps(envelope(i))}\n\n" for i in (2, 3)
                    )
                self.wfile.write(body.encode())

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            url = f"http://127.0.0.1:{server.server_port}/events/stream"
            seen = []
            handled = run_subscription(
                "7", config(event_feed_url=url), lambda e: seen.append(e.id), max_events=3
            )
            self.assertEqual(handled, 3)
            self.assertEqual(seen, ["evt-1", "evt-2", "evt-3"])
            self.assertEqual(requests[1], "evt-2")
        finally:
            server.shutdown()

    def test_async_api(self):
        calls = []

        def reconnecting(stream_id, cursor):
            calls.append(cursor)
            if len(calls) == 1:
                yield ev(1)
                raise ConnectionError("drop")
            yield ev(1)
            yield ev(2)

        async def main():
            seen = []

            async def handler(event):
                seen.append(event.id)

            handled = await run_subscription_async(
                "7", config(transport=reconnecting), handler, max_events=2
            )
            return handled, seen

        handled, seen = asyncio.run(main())
        self.assertEqual((handled, seen), (2, ["evt-1", "evt-2"]))


if __name__ == "__main__":
    unittest.main()
