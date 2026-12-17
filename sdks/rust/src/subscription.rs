//! Resumable streaming-events client (issue #820).
//!
//! Mirrors the TypeScript `subscribeEvents` semantics
//! (`sdks/typescript/src/subscription.ts`) and adds the durability pieces a
//! payroll backend needs:
//!
//! - automatic reconnect with exponential backoff + jitter, resuming from
//!   the last received cursor (`Last-Event-ID`); a fresh process resumes
//!   from the durable checkpoint and dedupe absorbs the overlap;
//! - at-least-once transport with exactly-once *application* semantics via
//!   dedupe on event id (bounded FIFO) and monotonic `seq` when present;
//! - a [`CheckpointStore`] trait (in-memory and file implementations) whose
//!   cursor only advances after the consumer acks / the handler succeeds;
//! - bounded-buffer backpressure: [`OverflowPolicy::Block`] (the transport
//!   is not polled while the buffer is full, so memory stays bounded) or
//!   [`OverflowPolicy::DropOldest`] (oldest buffered event dropped, a
//!   [`Delivery::Gap`] is delivered so the loss is never silent);
//! - typed [`SubscriptionError::ResyncRequired`] when the server cursor has
//!   expired/compacted (HTTP 410 or a `resync_required` frame) instead of
//!   silently restarting from genesis;
//! - retracted/reorg tombstones surfaced with `retracted = true`
//!   (see `docs/OUTBOX.md`).
//!
//! The API is executor-agnostic: [`Subscription`] implements
//! `futures_core::Stream`, and transports are poll-based traits, so any
//! async runtime (or a hand-rolled `block_on`) can drive it. The bundled
//! [`HttpTransport`] speaks plain HTTP/1.1 SSE over a std socket on a
//! reader thread; for HTTPS, implement [`EventTransport`] over your HTTP
//! client of choice. Tests inject fixture transports — no live network.

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use std::time::Duration;

use futures_core::Stream;
use serde_json::Value;

/// One typed feed event (canonical envelope, docs/EVENT_FEED_CONTRACT.md).
#[derive(Clone, Debug, PartialEq)]
pub struct FeedEvent {
    pub id: String,
    pub cursor: String,
    /// PascalCase event type, matching the TS/generated event names.
    pub event_type: String,
    /// snake_case type as sent by the indexer.
    pub raw_type: String,
    pub stream_id: Option<String>,
    pub ledger: u64,
    pub ledger_closed_at: String,
    pub data: Value,
    pub stream: Option<Value>,
    pub seq: Option<u64>,
    /// Reorg/outbox tombstone: the event was retracted after delivery.
    pub retracted: bool,
    pub retract_reason: Option<String>,
}

/// What a subscription delivers: an event, or an explicit gap signal.
#[derive(Clone, Debug, PartialEq)]
#[allow(clippy::large_enum_variant)] // events are the hot path; boxing taxes every delivery
pub enum Delivery {
    Event(FeedEvent),
    /// Drop-oldest overflow discarded `dropped` buffered events. Treat as
    /// a resync signal for the affected range; never ignore it silently.
    Gap {
        dropped: usize,
        after_cursor: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SubscriptionError {
    /// The checkpointed cursor expired/was compacted server-side.
    /// Recovery: rebuild local state from a snapshot, clear the
    /// checkpoint, then resubscribe. Never silently restart from genesis.
    ResyncRequired {
        cursor: Option<String>,
    },
    /// Checkpoint storage is unreadable/corrupt. Fails loudly: silently
    /// restarting from genesis would re-apply or skip events.
    CheckpointCorrupt(String),
    /// Transport failure after reconnect attempts were exhausted, or a
    /// malformed feed frame.
    Transport(String),
    InvalidConfig(String),
}

impl core::fmt::Display for SubscriptionError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::ResyncRequired { cursor } => write!(
                f,
                "cursor {cursor:?} has expired or been compacted; rebuild from a \
                 snapshot and clear the checkpoint before resubscribing"
            ),
            Self::CheckpointCorrupt(message) => write!(f, "checkpoint corrupt: {message}"),
            Self::Transport(message) => write!(f, "event transport: {message}"),
            Self::InvalidConfig(message) => write!(f, "invalid subscription config: {message}"),
        }
    }
}

impl std::error::Error for SubscriptionError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OverflowPolicy {
    /// Do not poll the transport while the buffer is full.
    Block,
    /// Drop the oldest buffered event and deliver a [`Delivery::Gap`].
    DropOldest,
}

/// Durable cursor storage. `save` is only called after consumer ack.
pub trait CheckpointStore: Send {
    fn load(&mut self, key: &str) -> Result<Option<String>, SubscriptionError>;
    fn save(&mut self, key: &str, cursor: &str) -> Result<(), SubscriptionError>;
    fn clear(&mut self, key: &str) -> Result<(), SubscriptionError>;
}

#[derive(Default)]
pub struct InMemoryCheckpointStore {
    values: HashMap<String, String>,
}

impl CheckpointStore for InMemoryCheckpointStore {
    fn load(&mut self, key: &str) -> Result<Option<String>, SubscriptionError> {
        Ok(self.values.get(key).cloned())
    }
    fn save(&mut self, key: &str, cursor: &str) -> Result<(), SubscriptionError> {
        self.values.insert(key.to_string(), cursor.to_string());
        Ok(())
    }
    fn clear(&mut self, key: &str) -> Result<(), SubscriptionError> {
        self.values.remove(key);
        Ok(())
    }
}

/// JSON file checkpoint store; writes are atomic (tmp file + rename).
pub struct FileCheckpointStore {
    path: PathBuf,
}

impl FileCheckpointStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    fn read(&self) -> Result<HashMap<String, String>, SubscriptionError> {
        if !self.path.exists() {
            return Ok(HashMap::new());
        }
        let raw = std::fs::read_to_string(&self.path).map_err(|error| {
            SubscriptionError::CheckpointCorrupt(format!(
                "{} unreadable ({error}); restore it or delete it deliberately \
                 and resync from a snapshot",
                self.path.display()
            ))
        })?;
        serde_json::from_str(&raw).map_err(|error| {
            SubscriptionError::CheckpointCorrupt(format!(
                "{} is corrupt ({error}); restore it or delete it deliberately \
                 and resync from a snapshot",
                self.path.display()
            ))
        })
    }

    fn write(&self, values: &HashMap<String, String>) -> Result<(), SubscriptionError> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| SubscriptionError::Transport(format!("checkpoint dir: {e}")))?;
        }
        let tmp = self.path.with_extension("tmp");
        let body = serde_json::to_string(values)
            .map_err(|e| SubscriptionError::Transport(format!("checkpoint encode: {e}")))?;
        std::fs::write(&tmp, body)
            .map_err(|e| SubscriptionError::Transport(format!("checkpoint write: {e}")))?;
        std::fs::rename(&tmp, &self.path)
            .map_err(|e| SubscriptionError::Transport(format!("checkpoint rename: {e}")))
    }
}

impl CheckpointStore for FileCheckpointStore {
    fn load(&mut self, key: &str) -> Result<Option<String>, SubscriptionError> {
        Ok(self.read()?.get(key).cloned())
    }
    fn save(&mut self, key: &str, cursor: &str) -> Result<(), SubscriptionError> {
        let mut values = self.read()?;
        values.insert(key.to_string(), cursor.to_string());
        self.write(&values)
    }
    fn clear(&mut self, key: &str) -> Result<(), SubscriptionError> {
        let mut values = self.read()?;
        values.remove(key);
        self.write(&values)
    }
}

/// One live connection: poll for the next event. `Ready(None)` means the
/// connection dropped/closed and the subscription should reconnect.
pub trait EventConnection: Send {
    fn poll_next(
        &mut self,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<FeedEvent, SubscriptionError>>>;
}

/// Connects (or reconnects) for a stream, resuming after `cursor`.
pub trait EventTransport: Send {
    type Connection: EventConnection;
    fn connect(
        &mut self,
        stream_id: &str,
        cursor: Option<&str>,
    ) -> Pin<Box<dyn Future<Output = Result<Self::Connection, SubscriptionError>> + Send>>;
}

#[derive(Clone, Debug)]
pub struct SubscriptionConfig {
    pub checkpoint_key: Option<String>,
    pub from_cursor: Option<String>,
    pub buffer_capacity: usize,
    pub overflow: OverflowPolicy,
    pub dedupe_capacity: usize,
    pub initial_backoff: Duration,
    pub max_backoff: Duration,
    /// `None` reconnects forever.
    pub max_reconnect_attempts: Option<u32>,
}

impl Default for SubscriptionConfig {
    fn default() -> Self {
        Self {
            checkpoint_key: None,
            from_cursor: None,
            buffer_capacity: 128,
            overflow: OverflowPolicy::Block,
            dedupe_capacity: 1000,
            initial_backoff: Duration::from_secs(1),
            max_backoff: Duration::from_secs(30),
            max_reconnect_attempts: None,
        }
    }
}

type SleepFn = Box<dyn FnMut(Duration) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send>;
type ErrorHook = Box<dyn FnMut(&SubscriptionError) + Send>;

enum State<C> {
    Connecting(Pin<Box<dyn Future<Output = Result<C, SubscriptionError>> + Send>>),
    Connected(C),
    Backoff(Pin<Box<dyn Future<Output = ()> + Send>>),
    Done,
}

/// A resumable subscription. Drive it as a `Stream` of
/// `Result<Delivery, SubscriptionError>`; call [`Subscription::ack`] after
/// handling each event to advance the durable checkpoint. Un-acked events
/// are redelivered to a fresh subscription (at-least-once); dedupe makes
/// application exactly-once within a run.
pub struct Subscription<T: EventTransport, S: CheckpointStore> {
    transport: T,
    store: S,
    config: SubscriptionConfig,
    stream_id: String,
    key: String,
    checkpoint_cursor: Option<String>,
    received_cursor: Option<String>,
    state: State<T::Connection>,
    buffer: VecDeque<Delivery>,
    /// Terminal error (e.g. ResyncRequired) hit while filling the buffer:
    /// buffered events are delivered first, then this error, then the
    /// stream ends. Never reconnect past it — that would silently
    /// continue past the gap the server just signalled.
    pending_terminal: Option<SubscriptionError>,
    dropped: usize,
    seen: VecDeque<String>,
    seen_set: HashSet<String>,
    last_seq: Option<u64>,
    attempt: u32,
    sleep: SleepFn,
    jitter: Box<dyn FnMut() -> f64 + Send>,
    on_error: Option<ErrorHook>,
}

impl<T: EventTransport, S: CheckpointStore> Subscription<T, S> {
    pub fn new(
        transport: T,
        mut store: S,
        stream_id: impl Into<String>,
        config: SubscriptionConfig,
    ) -> Result<Self, SubscriptionError> {
        let stream_id = stream_id.into();
        if stream_id.is_empty() || !stream_id.bytes().all(|b| b.is_ascii_digit()) {
            return Err(SubscriptionError::InvalidConfig(
                "stream_id must be an unsigned integer".into(),
            ));
        }
        if config.buffer_capacity == 0 {
            return Err(SubscriptionError::InvalidConfig(
                "buffer_capacity must be >= 1".into(),
            ));
        }
        let key = config
            .checkpoint_key
            .clone()
            .unwrap_or_else(|| format!("stream:{stream_id}"));
        let checkpoint_cursor = match &config.from_cursor {
            Some(cursor) => Some(cursor.clone()),
            None => store.load(&key)?,
        };
        Ok(Self {
            transport,
            store,
            received_cursor: checkpoint_cursor.clone(),
            checkpoint_cursor,
            config,
            stream_id,
            key,
            state: State::Done, // replaced on first poll (needs &mut transport)
            buffer: VecDeque::new(),
            pending_terminal: None,
            dropped: 0,
            seen: VecDeque::new(),
            seen_set: HashSet::new(),
            last_seq: None,
            attempt: 0,
            sleep: Box::new(|duration| {
                Box::pin(async move {
                    // Executor-agnostic default: a timer thread + waker.
                    let (tx, rx) = std::sync::mpsc::channel::<()>();
                    std::thread::spawn(move || {
                        std::thread::sleep(duration);
                        let _ = tx.send(());
                    });
                    TimerFuture { rx }.await
                })
            }),
            jitter: Box::new(default_jitter),
            on_error: None,
        })
    }

    /// Inject sleep/jitter (tests, or your runtime's timer).
    pub fn with_clock(
        mut self,
        sleep: impl FnMut(Duration) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + 'static,
        jitter: impl FnMut() -> f64 + Send + 'static,
    ) -> Self {
        self.sleep = Box::new(sleep);
        self.jitter = Box::new(jitter);
        self
    }

    pub fn on_error(mut self, hook: impl FnMut(&SubscriptionError) + Send + 'static) -> Self {
        self.on_error = Some(Box::new(hook));
        self
    }

    /// Advance the durable checkpoint. Call only after handler success.
    pub fn ack(&mut self, event: &FeedEvent) -> Result<(), SubscriptionError> {
        self.store.save(&self.key, &event.cursor)?;
        self.checkpoint_cursor = Some(event.cursor.clone());
        Ok(())
    }

    pub fn checkpoint_cursor(&self) -> Option<&str> {
        self.checkpoint_cursor.as_deref()
    }

    fn start_connect(&mut self) {
        let future = self
            .transport
            .connect(&self.stream_id, self.received_cursor.as_deref());
        self.state = State::Connecting(future);
    }

    fn accept(&mut self, event: FeedEvent) -> bool {
        if self.seen_set.contains(&event.id) {
            return false;
        }
        if let (Some(seq), Some(last)) = (event.seq, self.last_seq) {
            if seq <= last {
                return false;
            }
        }
        self.seen.push_back(event.id.clone());
        self.seen_set.insert(event.id.clone());
        while self.seen.len() > self.config.dedupe_capacity {
            if let Some(old) = self.seen.pop_front() {
                self.seen_set.remove(&old);
            }
        }
        if event.seq.is_some() {
            self.last_seq = event.seq;
        }
        self.received_cursor = Some(event.cursor.clone());
        self.attempt = 0;
        self.push(Delivery::Event(event));
        true
    }

    fn push(&mut self, delivery: Delivery) {
        if self.buffer.len() >= self.config.buffer_capacity {
            match self.config.overflow {
                OverflowPolicy::Block => {
                    // poll_next only polls the transport when there is room,
                    // so this is unreachable in normal flow; keep the item
                    // rather than lose it silently.
                    self.buffer.push_back(delivery);
                    return;
                }
                OverflowPolicy::DropOldest => {
                    self.buffer.pop_front();
                    self.dropped += 1;
                }
            }
        }
        self.buffer.push_back(delivery);
    }

    /// Returns false when reconnect attempts are exhausted.
    fn schedule_reconnect(&mut self, error: Option<SubscriptionError>) -> bool {
        if let (Some(error), Some(hook)) = (&error, &mut self.on_error) {
            hook(error);
        }
        self.attempt += 1;
        if let Some(max) = self.config.max_reconnect_attempts {
            if self.attempt > max {
                self.state = State::Done;
                return false;
            }
        }
        let ceiling = self
            .config
            .initial_backoff
            .saturating_mul(1u32 << (self.attempt - 1).min(30))
            .min(self.config.max_backoff);
        let delay = ceiling.mul_f64((self.jitter)().clamp(0.0, 1.0));
        self.state = State::Backoff((self.sleep)(delay));
        true
    }
}

fn default_jitter() -> f64 {
    // Cheap xorshift seeded from the clock; jitter only needs spread.
    use std::sync::atomic::{AtomicU64, Ordering};
    static STATE: AtomicU64 = AtomicU64::new(0);
    let mut x = STATE.load(Ordering::Relaxed);
    if x == 0 {
        x = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0x9e3779b97f4a7c15);
    }
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    STATE.store(x, Ordering::Relaxed);
    (x % 1_000_000) as f64 / 1_000_000.0
}

struct TimerFuture {
    rx: std::sync::mpsc::Receiver<()>,
}

impl Future for TimerFuture {
    type Output = ();
    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        match self.rx.try_recv() {
            Ok(()) | Err(std::sync::mpsc::TryRecvError::Disconnected) => Poll::Ready(()),
            Err(std::sync::mpsc::TryRecvError::Empty) => {
                // Wake shortly; the timer thread cannot hold the waker
                // without extra plumbing, and backoff delays are coarse.
                let waker = cx.waker().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(5));
                    waker.wake();
                });
                Poll::Pending
            }
        }
    }
}

impl<T: EventTransport + Unpin, S: CheckpointStore + Unpin> Stream for Subscription<T, S>
where
    T::Connection: Unpin,
{
    type Item = Result<Delivery, SubscriptionError>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        loop {
            if this.dropped > 0 {
                let dropped = std::mem::take(&mut this.dropped);
                return Poll::Ready(Some(Ok(Delivery::Gap {
                    dropped,
                    after_cursor: this.received_cursor.clone(),
                })));
            }
            if let Some(delivery) = this.buffer.pop_front() {
                return Poll::Ready(Some(Ok(delivery)));
            }
            if let Some(error) = this.pending_terminal.take() {
                return Poll::Ready(Some(Err(error)));
            }
            match &mut this.state {
                State::Done => {
                    if this.attempt == 0 && this.received_cursor == this.checkpoint_cursor {
                        // First poll: kick off the initial connection. A
                        // terminal Done also lands here after exhaustion,
                        // distinguished by attempt > 0.
                        this.start_connect();
                        continue;
                    }
                    return Poll::Ready(None);
                }
                State::Connecting(future) => match future.as_mut().poll(cx) {
                    Poll::Pending => return Poll::Pending,
                    Poll::Ready(Ok(connection)) => {
                        this.state = State::Connected(connection);
                    }
                    Poll::Ready(Err(error @ SubscriptionError::ResyncRequired { .. })) => {
                        this.state = State::Done;
                        this.attempt = u32::MAX;
                        return Poll::Ready(Some(Err(error)));
                    }
                    Poll::Ready(Err(error)) => {
                        if !this.schedule_reconnect(Some(error)) {
                            return Poll::Ready(None);
                        }
                    }
                },
                State::Backoff(future) => match future.as_mut().poll(cx) {
                    Poll::Pending => return Poll::Pending,
                    Poll::Ready(()) => this.start_connect(),
                },
                State::Connected(connection) => {
                    // Backpressure (Block): buffer was drained above, so
                    // there is always room for one more; fill up to
                    // capacity before yielding so DropOldest can signal.
                    match connection.poll_next(cx) {
                        Poll::Pending => return Poll::Pending,
                        Poll::Ready(None) => {
                            if !this.schedule_reconnect(None) {
                                return Poll::Ready(None);
                            }
                        }
                        Poll::Ready(Some(Err(
                            error @ SubscriptionError::ResyncRequired { .. },
                        ))) => {
                            this.state = State::Done;
                            this.attempt = u32::MAX;
                            return Poll::Ready(Some(Err(error)));
                        }
                        Poll::Ready(Some(Err(error))) => {
                            if !this.schedule_reconnect(Some(error)) {
                                return Poll::Ready(None);
                            }
                        }
                        Poll::Ready(Some(Ok(event))) => {
                            this.accept(event);
                            // Opportunistically fill the buffer so a fast
                            // producer + slow consumer exercises the
                            // overflow policy instead of unbounded growth.
                            // Block: stop at capacity (never poll a full
                            // buffer). DropOldest: drain what is ready,
                            // discarding oldest + signalling a Gap.
                            while this.config.overflow == OverflowPolicy::DropOldest
                                || this.buffer.len() < this.config.buffer_capacity
                            {
                                let State::Connected(connection) = &mut this.state else {
                                    break;
                                };
                                match connection.poll_next(cx) {
                                    Poll::Ready(Some(Ok(event))) => {
                                        this.accept(event);
                                    }
                                    Poll::Ready(Some(Err(
                                        error @ SubscriptionError::ResyncRequired { .. },
                                    ))) => {
                                        // Terminal, exactly as on the first
                                        // poll of a connection: do not
                                        // schedule a reconnect that would
                                        // resume past the gap. Buffered
                                        // events are delivered first, then
                                        // this error (see pending_terminal).
                                        this.state = State::Done;
                                        this.attempt = u32::MAX;
                                        this.pending_terminal = Some(error);
                                        break;
                                    }
                                    Poll::Ready(Some(Err(error))) => {
                                        let _ = this.schedule_reconnect(Some(error));
                                        break;
                                    }
                                    Poll::Ready(None) => {
                                        let _ = this.schedule_reconnect(None);
                                        break;
                                    }
                                    Poll::Pending => break,
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

/// Run `handler` per event, checkpointing only after it succeeds.
/// A handler error stops the run without checkpointing that event.
/// Returns the number of events handled. `max_events` bounds the run
/// (tests / batch consumers); `None` runs until the stream ends.
pub async fn run_subscription<T, S, F>(
    subscription: &mut Subscription<T, S>,
    mut handler: F,
    max_events: Option<usize>,
) -> Result<usize, SubscriptionError>
where
    T: EventTransport + Unpin,
    T::Connection: Unpin,
    S: CheckpointStore + Unpin,
    F: FnMut(&FeedEvent) -> Result<(), SubscriptionError>,
{
    use futures_core::Stream as _;
    let mut handled = 0usize;
    loop {
        if max_events.is_some_and(|max| handled >= max) {
            return Ok(handled);
        }
        let next = std::future::poll_fn(|cx| Pin::new(&mut *subscription).poll_next(cx)).await;
        match next {
            None => return Ok(handled),
            Some(Err(error)) => return Err(error),
            Some(Ok(Delivery::Gap { dropped, .. })) => {
                return Err(SubscriptionError::Transport(format!(
                    "dropped {dropped} buffered events (drop_oldest overflow); resync required"
                )));
            }
            Some(Ok(Delivery::Event(event))) => {
                handler(&event)?;
                subscription.ack(&event)?;
                handled += 1;
            }
        }
    }
}

// --------------------------------------------------------------------------- //
// Envelope / SSE parsing
// --------------------------------------------------------------------------- //

fn pascal_case(snake: &str) -> String {
    snake
        .split('_')
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => String::new(),
            }
        })
        .collect()
}

/// Parse one indexer envelope (docs/EVENT_FEED_CONTRACT.md).
pub fn parse_feed_event(
    payload: &Value,
    sse_id: Option<&str>,
) -> Result<FeedEvent, SubscriptionError> {
    let object = payload.as_object().ok_or_else(|| {
        SubscriptionError::Transport("event feed data must be a JSON object".into())
    })?;
    let id = sse_id
        .map(str::to_string)
        .or_else(|| object.get("id").and_then(Value::as_str).map(str::to_string));
    let raw_type = object.get("eventType").and_then(Value::as_str);
    let (Some(id), Some(raw_type)) = (id, raw_type) else {
        return Err(SubscriptionError::Transport(
            "event feed data is missing its id or eventType".into(),
        ));
    };
    if raw_type == "resync_required"
        || object.get("error").and_then(Value::as_str) == Some("cursor_expired")
    {
        return Err(SubscriptionError::ResyncRequired {
            cursor: object
                .get("cursor")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or(Some(id)),
        });
    }
    let stream_id = match object.get("streamId") {
        Some(Value::Null) | None => None,
        Some(Value::String(value)) => Some(value.clone()),
        _ => {
            return Err(SubscriptionError::Transport(format!(
                "event feed data for {raw_type} has an invalid shape"
            )))
        }
    };
    let ledger = object.get("ledger").and_then(Value::as_u64);
    let ledger_closed_at = object.get("ledgerClosedAt").and_then(Value::as_str);
    let data = object.get("data").filter(|v| v.is_object());
    let (Some(ledger), Some(ledger_closed_at), Some(data)) = (ledger, ledger_closed_at, data)
    else {
        return Err(SubscriptionError::Transport(format!(
            "event feed data for {raw_type} has an invalid shape"
        )));
    };
    Ok(FeedEvent {
        cursor: id.clone(),
        id,
        event_type: pascal_case(raw_type),
        raw_type: raw_type.to_string(),
        stream_id,
        ledger,
        ledger_closed_at: ledger_closed_at.to_string(),
        data: data.clone(),
        stream: object.get("stream").filter(|v| v.is_object()).cloned(),
        seq: object.get("seq").and_then(Value::as_u64),
        retracted: object
            .get("retracted")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || object.get("retractedAt").is_some_and(|v| !v.is_null()),
        retract_reason: object
            .get("retractReason")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

// --------------------------------------------------------------------------- //
// Plain-HTTP SSE transport (reader thread + waker channel)
// --------------------------------------------------------------------------- //

/// SSE over plain HTTP/1.1 (`http://` only; bring your own transport for
/// HTTPS). Handles `Content-Length`-less chunked and close-delimited
/// bodies via a buffered reader thread.
pub struct HttpTransport {
    pub base_url: String,
    pub headers: Vec<(String, String)>,
}

impl HttpTransport {
    pub fn new(base_url: impl Into<String>) -> Self {
        Self {
            base_url: base_url.into(),
            headers: Vec::new(),
        }
    }
}

pub struct HttpConnection {
    rx: std::sync::mpsc::Receiver<Result<FeedEvent, SubscriptionError>>,
    waker: Arc<Mutex<Option<Waker>>>,
    closed: bool,
}

impl EventConnection for HttpConnection {
    fn poll_next(
        &mut self,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<FeedEvent, SubscriptionError>>> {
        if self.closed {
            return Poll::Ready(None);
        }
        match self.rx.try_recv() {
            Ok(item) => Poll::Ready(Some(item)),
            Err(std::sync::mpsc::TryRecvError::Empty) => {
                *self.waker.lock().expect("waker lock") = Some(cx.waker().clone());
                // Re-check after registering to avoid a lost wakeup.
                match self.rx.try_recv() {
                    Ok(item) => Poll::Ready(Some(item)),
                    Err(std::sync::mpsc::TryRecvError::Empty) => Poll::Pending,
                    Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                        self.closed = true;
                        Poll::Ready(None)
                    }
                }
            }
            Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                self.closed = true;
                Poll::Ready(None)
            }
        }
    }
}

impl EventTransport for HttpTransport {
    type Connection = HttpConnection;

    fn connect(
        &mut self,
        stream_id: &str,
        cursor: Option<&str>,
    ) -> Pin<Box<dyn Future<Output = Result<HttpConnection, SubscriptionError>> + Send>> {
        let base_url = self.base_url.clone();
        let headers = self.headers.clone();
        let stream_id = stream_id.to_string();
        let cursor = cursor.map(str::to_string);
        Box::pin(async move {
            let (tx, rx) =
                std::sync::mpsc::sync_channel::<Result<FeedEvent, SubscriptionError>>(64);
            let waker = Arc::new(Mutex::new(None::<Waker>));
            let thread_waker = Arc::clone(&waker);
            let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<(), SubscriptionError>>();
            std::thread::spawn(move || {
                let result = http_reader(
                    &base_url,
                    &headers,
                    &stream_id,
                    cursor.as_deref(),
                    &tx,
                    &thread_waker,
                    &ready_tx,
                );
                if let Err(error) = result {
                    let _ = tx.send(Err(error));
                    wake(&thread_waker);
                }
            });
            // Wait for the response head so 410 surfaces as ResyncRequired
            // from connect(), not as a mid-stream error.
            match ready_rx.recv() {
                Ok(Ok(())) => Ok(HttpConnection {
                    rx,
                    waker,
                    closed: false,
                }),
                Ok(Err(error)) => Err(error),
                Err(_) => Err(SubscriptionError::Transport(
                    "event feed reader thread died".into(),
                )),
            }
        })
    }
}

fn wake(waker: &Arc<Mutex<Option<Waker>>>) {
    if let Some(waker) = waker.lock().expect("waker lock").take() {
        waker.wake();
    }
}

fn http_reader(
    base_url: &str,
    headers: &[(String, String)],
    stream_id: &str,
    cursor: Option<&str>,
    tx: &std::sync::mpsc::SyncSender<Result<FeedEvent, SubscriptionError>>,
    waker: &Arc<Mutex<Option<Waker>>>,
    ready: &std::sync::mpsc::Sender<Result<(), SubscriptionError>>,
) -> Result<(), SubscriptionError> {
    let rest = base_url.strip_prefix("http://").ok_or_else(|| {
        SubscriptionError::InvalidConfig(
            "HttpTransport supports http:// only; implement EventTransport for HTTPS".into(),
        )
    })?;
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, "/"),
    };
    let separator = if path.contains('?') { '&' } else { '?' };
    let full_path = format!("{path}{separator}streamId={stream_id}");
    let mut socket = TcpStream::connect(authority)
        .map_err(|e| SubscriptionError::Transport(format!("connect {authority}: {e}")))?;
    let mut request = format!(
        "GET {full_path} HTTP/1.1\r\nHost: {authority}\r\nAccept: text/event-stream\r\nConnection: close\r\n"
    );
    if let Some(cursor) = cursor {
        request.push_str(&format!("Last-Event-ID: {cursor}\r\n"));
    }
    for (name, value) in headers {
        request.push_str(&format!("{name}: {value}\r\n"));
    }
    request.push_str("\r\n");
    socket
        .write_all(request.as_bytes())
        .map_err(|e| SubscriptionError::Transport(format!("write request: {e}")))?;

    let mut reader = BufReader::new(socket);
    let mut status_line = String::new();
    reader
        .read_line(&mut status_line)
        .map_err(|e| SubscriptionError::Transport(format!("read status: {e}")))?;
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse().ok())
        .unwrap_or(0);
    let mut chunked = false;
    let mut content_type_ok = false;
    loop {
        let mut line = String::new();
        let read = reader
            .read_line(&mut line)
            .map_err(|e| SubscriptionError::Transport(format!("read headers: {e}")))?;
        if read == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        let lower = line.to_ascii_lowercase();
        if lower.starts_with("transfer-encoding:") && lower.contains("chunked") {
            chunked = true;
        }
        if lower.starts_with("content-type:") && lower.contains("text/event-stream") {
            content_type_ok = true;
        }
    }
    if status == 410 {
        let error = SubscriptionError::ResyncRequired {
            cursor: cursor.map(str::to_string),
        };
        let _ = ready.send(Err(error.clone()));
        return Err(error);
    }
    if status != 200 {
        let error = SubscriptionError::Transport(format!("event feed returned HTTP {status}"));
        let _ = ready.send(Err(error.clone()));
        return Err(error);
    }
    if !content_type_ok {
        let error =
            SubscriptionError::Transport("event feed response is not text/event-stream".into());
        let _ = ready.send(Err(error.clone()));
        return Err(error);
    }
    let _ = ready.send(Ok(()));

    let mut body: Box<dyn Read + Send> = if chunked {
        Box::new(ChunkedReader {
            inner: reader,
            remaining: 0,
            done: false,
        })
    } else {
        Box::new(reader)
    };
    let mut lines = BufReader::new(&mut body);
    let mut event_id: Option<String> = None;
    let mut data_lines: Vec<String> = Vec::new();
    loop {
        let mut line = String::new();
        let read = lines
            .read_line(&mut line)
            .map_err(|e| SubscriptionError::Transport(format!("read body: {e}")))?;
        if read == 0 {
            break;
        }
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            if !data_lines.is_empty() {
                let payload: Value = serde_json::from_str(&data_lines.join("\n"))
                    .map_err(|e| SubscriptionError::Transport(format!("bad SSE JSON: {e}")))?;
                let event = parse_feed_event(&payload, event_id.as_deref())?;
                if tx.send(Ok(event)).is_err() {
                    return Ok(()); // consumer gone
                }
                wake(waker);
            }
            event_id = None;
            data_lines.clear();
        } else if let Some(comment) = line.strip_prefix(':') {
            let _ = comment; // heartbeat
        } else {
            let (field, value) = match line.split_once(':') {
                Some((field, value)) => (field, value.strip_prefix(' ').unwrap_or(value)),
                None => (line, ""),
            };
            match field {
                "id" if !value.contains('\0') => event_id = Some(value.to_string()),
                "data" => data_lines.push(value.to_string()),
                _ => {}
            }
        }
    }
    Ok(())
}

struct ChunkedReader<R: Read> {
    inner: R,
    remaining: usize,
    done: bool,
}

impl<R: BufRead> Read for ChunkedReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.done {
            return Ok(0);
        }
        if self.remaining == 0 {
            let mut size_line = String::new();
            if self.inner.read_line(&mut size_line)? == 0 {
                self.done = true;
                return Ok(0);
            }
            let size = usize::from_str_radix(size_line.trim().split(';').next().unwrap_or("0"), 16)
                .unwrap_or(0);
            if size == 0 {
                self.done = true;
                return Ok(0);
            }
            self.remaining = size;
        }
        let want = buf.len().min(self.remaining);
        let read = self.inner.read(&mut buf[..want])?;
        self.remaining -= read;
        if self.remaining == 0 {
            // Consume the trailing CRLF.
            let mut crlf = [0u8; 2];
            let _ = self.inner.read_exact(&mut crlf);
        }
        Ok(read)
    }
}
