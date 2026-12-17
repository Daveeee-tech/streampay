"""Resumable streaming-events example (issue #820).

Usage: python3 examples/subscription.py [event-feed-url] [stream-id]
Checkpoints to ./streampay-checkpoint.db (SQLite) after each handled
event, so restarting resumes where the last ack left off.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from streampay import (  # noqa: E402
    ResyncRequired,
    SqliteCheckpointStore,
    SubscriptionConfig,
    run_subscription,
)


def main() -> int:
    url = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8787/events/stream"
    stream_id = sys.argv[2] if len(sys.argv) > 2 else "7"
    config = SubscriptionConfig(
        event_feed_url=url,
        checkpoint_store=SqliteCheckpointStore("streampay-checkpoint.db"),
        on_error=lambda error: print(f"reconnecting after: {error}", file=sys.stderr),
    )
    try:
        handled = run_subscription(
            stream_id,
            config,
            lambda event: print(
                event.id, event.type, event.stream_id, event.ledger,
                "retracted" if event.retracted else "",
            ),
        )
    except ResyncRequired as error:
        print(f"resync required: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 0
    print(f"handled {handled} events")
    return 0


if __name__ == "__main__":
    sys.exit(main())
