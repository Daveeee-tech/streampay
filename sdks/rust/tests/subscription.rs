//! Resumable subscription tests with fixture transports (no live network),
//! plus the plain-HTTP transport against a local fixture SSE server.
use std::collections::VecDeque;
use std::future::Future;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Wake};
use std::time::Duration;

use streampay_sdk::subscription::{
    parse_feed_event, run_subscription, CheckpointStore, Delivery, EventConnection, EventTransport,
    FeedEvent, FileCheckpointStore, HttpTransport, InMemoryCheckpointStore, OverflowPolicy,
    Subscription, SubscriptionConfig, SubscriptionError,
};

fn ev(i: u64) -> FeedEvent {
    parse_feed_event(
        &serde_json::json!({
            "id": format!("evt-{i}"), "streamId": "7", "eventType": "withdrawn",
            "ledger": 100 + i, "ledgerClosedAt": "2026-01-01T00:00:00Z",
            "data": {"amount": i.to_string()}, "seq": i,
        }),
        None,
    )
    .expect("envelope parses")
}

/// Scripted transport: each connect() pops the next script of items;
/// an Err item drops the connection with that error, exhaustion of the
/// script closes it cleanly.
#[derive(Clone, Default)]
struct FixtureTransport {
    scripts: Arc<Mutex<VecDeque<Vec<Result<FeedEvent, SubscriptionError>>>>>,
    cursors: Arc<Mutex<Vec<Option<String>>>>,
}

struct FixtureConnection {
    items: VecDeque<Result<FeedEvent, SubscriptionError>>,
}

impl EventConnection for FixtureConnection {
    fn poll_next(
        &mut self,
        _cx: &mut Context<'_>,
    ) -> Poll<Option<Result<FeedEvent, SubscriptionError>>> {
        Poll::Ready(self.items.pop_front())
    }
}

impl EventTransport for FixtureTransport {
    type Connection = FixtureConnection;
    fn connect(
        &mut self,
        _stream_id: &str,
        cursor: Option<&str>,
    ) -> Pin<Box<dyn Future<Output = Result<FixtureConnection, SubscriptionError>> + Send>> {
        self.cursors
            .lock()
            .unwrap()
            .push(cursor.map(str::to_string));
        let script = self.scripts.lock().unwrap().pop_front().unwrap_or_default();
        Box::pin(async move {
            Ok(FixtureConnection {
                items: script.into(),
            })
        })
    }
}

struct NoopWaker;
impl Wake for NoopWaker {
    fn wake(self: Arc<Self>) {}
}

/// Minimal block_on: poll until ready (fixture futures never park for real).
fn block_on<F: Future>(future: F) -> F::Output {
    let waker = Arc::new(NoopWaker).into();
    let mut cx = Context::from_waker(&waker);
    let mut future = Box::pin(future);
    loop {
        match future.as_mut().poll(&mut cx) {
            Poll::Ready(value) => return value,
            Poll::Pending => std::thread::sleep(Duration::from_millis(1)),
        }
    }
}

fn config() -> SubscriptionConfig {
    SubscriptionConfig {
        initial_backoff: Duration::ZERO,
        max_backoff: Duration::ZERO,
        max_reconnect_attempts: Some(3),
        ..SubscriptionConfig::default()
    }
}

fn subscription(
    transport: FixtureTransport,
    config: SubscriptionConfig,
) -> Subscription<FixtureTransport, InMemoryCheckpointStore> {
    Subscription::new(transport, InMemoryCheckpointStore::default(), "7", config)
        .expect("valid config")
        .with_clock(|_| Box::pin(async {}), || 0.0)
}

#[test]
fn reconnect_replay_dedupe_and_checkpoint_after_ack() {
    let transport = FixtureTransport::default();
    transport.scripts.lock().unwrap().extend([
        vec![
            Ok(ev(1)),
            Ok(ev(2)),
            Err(SubscriptionError::Transport("drop mid-batch".into())),
        ],
        vec![Ok(ev(2)), Ok(ev(3))], // replay overlap
    ]);
    let cursors = Arc::clone(&transport.cursors);
    let mut sub = subscription(transport, config());
    let mut seen = Vec::new();
    let handled = block_on(run_subscription(
        &mut sub,
        |event| {
            seen.push(event.id.clone());
            Ok(())
        },
        Some(3),
    ))
    .expect("run succeeds");
    assert_eq!(handled, 3);
    assert_eq!(seen, ["evt-1", "evt-2", "evt-3"]);
    assert_eq!(cursors.lock().unwrap()[1].as_deref(), Some("evt-2"));
    assert_eq!(sub.checkpoint_cursor(), Some("evt-3"));
}

#[test]
fn handler_failure_does_not_checkpoint() {
    let transport = FixtureTransport::default();
    transport
        .scripts
        .lock()
        .unwrap()
        .push_back(vec![Ok(ev(1)), Ok(ev(2))]);
    let mut sub = subscription(transport, config());
    let result = block_on(run_subscription(
        &mut sub,
        |event| {
            if event.id == "evt-2" {
                Err(SubscriptionError::Transport("boom".into()))
            } else {
                Ok(())
            }
        },
        None,
    ));
    assert!(result.is_err());
    assert_eq!(sub.checkpoint_cursor(), Some("evt-1"));
}

#[test]
fn resync_required_is_typed_and_terminal() {
    let transport = FixtureTransport::default();
    transport
        .scripts
        .lock()
        .unwrap()
        .push_back(vec![Err(SubscriptionError::ResyncRequired {
            cursor: Some("evt-old".into()),
        })]);
    let mut cfg = config();
    cfg.from_cursor = Some("evt-old".into());
    let mut sub = subscription(transport, cfg);
    let result = block_on(run_subscription(&mut sub, |_| Ok(()), None));
    assert!(matches!(
        result,
        Err(SubscriptionError::ResyncRequired { .. })
    ));
}

#[test]
fn resync_required_mid_buffer_fill_is_terminal_after_buffered_events() {
    // Regression: a ResyncRequired hit while opportunistically filling
    // the buffer (after a good event) used to schedule a reconnect,
    // silently continuing past the gap. It must be terminal there too:
    // the buffered good event is delivered (and checkpointed) first,
    // then the typed error, and no reconnect is attempted.
    let transport = FixtureTransport::default();
    transport.scripts.lock().unwrap().extend([
        vec![
            Ok(ev(1)),
            Err(SubscriptionError::ResyncRequired {
                cursor: Some("evt-1".into()),
            }),
        ],
        // Must never be consumed: no reconnect past a resync signal.
        vec![Ok(ev(2))],
    ]);
    let cursors = Arc::clone(&transport.cursors);
    let mut sub = subscription(transport, config());
    let mut seen = Vec::new();
    let result = block_on(run_subscription(
        &mut sub,
        |event| {
            seen.push(event.id.clone());
            Ok(())
        },
        None,
    ));
    assert_eq!(seen, ["evt-1"], "good event first");
    assert!(
        matches!(result, Err(SubscriptionError::ResyncRequired { .. })),
        "then the resync error: {result:?}"
    );
    assert_eq!(sub.checkpoint_cursor(), Some("evt-1"));
    assert_eq!(
        cursors.lock().unwrap().len(),
        1,
        "no reconnect may be scheduled past ResyncRequired"
    );
}

#[test]
fn drop_oldest_signals_gap_and_buffer_is_bounded() {
    use futures_core::Stream;
    let transport = FixtureTransport::default();
    transport
        .scripts
        .lock()
        .unwrap()
        .push_back((1..=50).map(|i| Ok(ev(i))).collect());
    let mut cfg = config();
    cfg.buffer_capacity = 4;
    cfg.overflow = OverflowPolicy::DropOldest;
    let mut sub = subscription(transport, cfg);
    let waker = Arc::new(NoopWaker).into();
    let mut cx = Context::from_waker(&waker);
    // First poll fills the bounded buffer from the fast producer.
    let first = Pin::new(&mut sub).poll_next(&mut cx);
    assert!(
        matches!(first, Poll::Ready(Some(Ok(Delivery::Gap { dropped, .. }))) if dropped > 0),
        "overflow must be signalled, never silent: {first:?}"
    );
}

#[test]
fn file_checkpoint_roundtrip_and_corruption_fails_loudly() {
    let dir = std::env::temp_dir().join(format!("streampay-cp-{}", std::process::id()));
    let path = dir.join("cp.json");
    let mut store = FileCheckpointStore::new(&path);
    store.save("stream:7", "evt-9").unwrap();
    assert_eq!(
        FileCheckpointStore::new(&path).load("stream:7").unwrap(),
        Some("evt-9".to_string())
    );
    std::fs::write(&path, "{not json").unwrap();
    assert!(matches!(
        store.load("stream:7"),
        Err(SubscriptionError::CheckpointCorrupt(_))
    ));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn http_transport_against_fixture_sse_server() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let requests = Arc::new(Mutex::new(Vec::<String>::new()));
    let server_requests = Arc::clone(&requests);
    std::thread::spawn(move || {
        for _ in 0..2 {
            let (mut socket, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let read = socket.read(&mut buf).unwrap();
            let request = String::from_utf8_lossy(&buf[..read]).to_string();
            let resumed = request.contains("Last-Event-ID: evt-2");
            server_requests.lock().unwrap().push(request);
            let ids: &[u64] = if resumed { &[2, 3] } else { &[1, 2] };
            let mut body = String::new();
            for i in ids {
                body.push_str(&format!(
                    "id: evt-{i}\ndata: {{\"id\":\"evt-{i}\",\"streamId\":\"7\",\"eventType\":\"withdrawn\",\"ledger\":{},\"ledgerClosedAt\":\"2026-01-01T00:00:00Z\",\"data\":{{\"amount\":\"{i}\"}},\"seq\":{i}}}\n\n",
                    100 + i
                ));
            }
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{body}"
            );
            socket.write_all(response.as_bytes()).unwrap();
        }
    });

    let transport = HttpTransport::new(format!("http://127.0.0.1:{port}/events/stream"));
    let mut sub = Subscription::new(transport, InMemoryCheckpointStore::default(), "7", config())
        .expect("valid config")
        .with_clock(|_| Box::pin(async {}), || 0.0);
    let mut seen = Vec::new();
    let handled = block_on(run_subscription(
        &mut sub,
        |event| {
            seen.push(event.id.clone());
            Ok(())
        },
        Some(3),
    ))
    .expect("run succeeds");
    assert_eq!(handled, 3);
    assert_eq!(seen, ["evt-1", "evt-2", "evt-3"]);
    assert_eq!(requests.lock().unwrap().len(), 2);
}
