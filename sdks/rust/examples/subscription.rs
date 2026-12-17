//! Resumable streaming-events example (issue #820).
//!
//! Usage: cargo run --example subscription -- <event-feed-url> <stream-id>
//! e.g.   cargo run --example subscription -- http://127.0.0.1:8787/events/stream 7
//!
//! Checkpoints to ./streampay-checkpoint.json after each handled event, so
//! restarting resumes where the last ack left off.
use std::future::Future;
use std::sync::Arc;
use std::task::{Context, Poll, Wake};
use std::time::Duration;

use streampay_sdk::subscription::{
    run_subscription, FileCheckpointStore, HttpTransport, Subscription, SubscriptionConfig,
};

struct ThreadWaker(std::thread::Thread);
impl Wake for ThreadWaker {
    fn wake(self: Arc<Self>) {
        self.0.unpark();
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let url = args
        .next()
        .unwrap_or_else(|| "http://127.0.0.1:8787/events/stream".to_string());
    let stream_id = args.next().unwrap_or_else(|| "7".to_string());

    let mut subscription = Subscription::new(
        HttpTransport::new(url),
        FileCheckpointStore::new("streampay-checkpoint.json"),
        stream_id,
        SubscriptionConfig::default(),
    )
    .expect("valid subscription config");

    let future = run_subscription(
        &mut subscription,
        |event| {
            println!(
                "{} {} stream={:?} ledger={} retracted={}",
                event.id, event.event_type, event.stream_id, event.ledger, event.retracted
            );
            Ok(())
        },
        None,
    );
    let waker = Arc::new(ThreadWaker(std::thread::current())).into();
    let mut cx = Context::from_waker(&waker);
    let mut future = Box::pin(future);
    loop {
        match future.as_mut().poll(&mut cx) {
            Poll::Ready(Ok(handled)) => {
                println!("handled {handled} events");
                return;
            }
            Poll::Ready(Err(error)) => {
                eprintln!("subscription ended: {error}");
                std::process::exit(1);
            }
            Poll::Pending => std::thread::park_timeout(Duration::from_millis(50)),
        }
    }
}
