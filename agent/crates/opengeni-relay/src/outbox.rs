//! The bounded queue of messages waiting to be written to one connection.
//!
//! It is bounded by message count AND by bytes, so one connection that reads slowly
//! holds a known amount of relay memory. What happens at the bound depends on what
//! the stream carries, and the sender picks it:
//!
//! * [`push_latest`](Outbox::push_latest) — pictures. Every frame is a complete
//!   image, so the oldest waiting frames make room for the newest one.
//! * [`push_lossless`](Outbox::push_lossless) — terminal bytes and input. Nothing is
//!   ever removed; a full queue refuses the message and hands back a [`Progress`] the
//!   sender waits on.
//!
//! A single message larger than the byte bound is accepted when it is the only one
//! waiting (the WebSocket message limit bounds its size).

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use opengeni_agent_stream::codec::RelayMessage;
use prost::Message as _;
use tokio::sync::{watch, Notify};

#[derive(Default)]
struct Queue {
    messages: VecDeque<RelayMessage>,
    bytes: usize,
    /// The [`Outbox`] is gone: deliver what is queued, then end.
    ended: bool,
    /// The [`OutboxReceiver`] is gone: nothing can be delivered any more.
    gone: bool,
}

struct Shared {
    queue: Mutex<Queue>,
    max_messages: usize,
    max_bytes: usize,
    /// Wakes the receiver when a message was queued or the sender ended.
    ready: Notify,
    /// Tells the owning connection to end now, delivering nothing further.
    abort: Notify,
    /// Bumped each time the connection takes a message (while `queue` is locked), when
    /// its peer shows that it reads, and when either half is dropped.
    taken: watch::Sender<u64>,
}

impl Shared {
    fn queue(&self) -> MutexGuard<'_, Queue> {
        self.queue.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Observes one connection taking messages or ending. Obtained under the queue lock, so a
/// message taken right after a refused push is never missed.
#[derive(Debug)]
pub struct Progress(watch::Receiver<u64>);

impl Progress {
    /// Resolves when the connection has taken another message, its peer has read
    /// earlier ones, or it was replaced, detached or has gone away.
    pub async fn next(&mut self) {
        let _ = self.0.changed().await;
    }
}

/// Why a lossless push was not accepted.
#[derive(Debug)]
pub enum Refused {
    /// The queue is full; retry once the connection made [`Progress`].
    Full(Progress),
    /// The connection is gone.
    Gone,
}

/// The sending half, held by the registry as one side's sink. Dropping it lets the
/// connection deliver what is queued and then end.
pub struct Outbox(Arc<Shared>);

/// The receiving half, drained by the connection onto its socket.
pub struct OutboxReceiver(Arc<Shared>);

/// Reports that the connection's peer is taking data, from outside its receiver.
pub struct Reporter(Arc<Shared>);

impl Reporter {
    /// The peer read something the connection wrote earlier.
    pub fn progressed(&self) {
        self.0.taken.send_modify(|taken| *taken += 1);
    }
}

/// Ends the connection that owns an [`OutboxReceiver`].
pub struct Abort(Arc<Shared>);

/// A queue holding at most `max_messages` messages and `max_bytes` of them, encoded.
#[must_use]
pub fn channel(max_messages: usize, max_bytes: usize) -> (Outbox, OutboxReceiver) {
    let shared = Arc::new(Shared {
        queue: Mutex::new(Queue::default()),
        max_messages: max_messages.max(1),
        max_bytes,
        ready: Notify::new(),
        abort: Notify::new(),
        taken: watch::Sender::new(0),
    });
    (Outbox(shared.clone()), OutboxReceiver(shared))
}

/// The encoded size of a message, whatever its kind: what the queue and the byte
/// rate count.
#[must_use]
pub fn message_len(message: &RelayMessage) -> usize {
    match message {
        RelayMessage::Open(m) => m.encoded_len(),
        RelayMessage::OpenAck(m) => m.encoded_len(),
        RelayMessage::Frame(m) => m.encoded_len(),
        RelayMessage::Close(m) => m.encoded_len(),
        RelayMessage::DesktopInput(m) => m.encoded_len(),
    }
}

impl Outbox {
    fn fits(&self, queue: &Queue, len: usize) -> bool {
        queue.messages.is_empty()
            || (queue.messages.len() < self.0.max_messages
                && queue.bytes.saturating_add(len) <= self.0.max_bytes)
    }

    fn append(&self, queue: &mut Queue, message: RelayMessage) {
        queue.bytes += message_len(&message);
        queue.messages.push_back(message);
        self.0.ready.notify_one();
    }

    /// Queue a picture, removing the oldest waiting ones until it fits. Returns how
    /// many were removed, or `None` when the connection is gone.
    #[must_use]
    pub fn push_latest(&self, message: RelayMessage) -> Option<usize> {
        let mut queue = self.0.queue();
        if queue.gone {
            return None;
        }
        let len = message_len(&message);
        let mut removed = 0;
        while !self.fits(&queue, len) {
            if let Some(old) = queue.messages.pop_front() {
                queue.bytes -= message_len(&old);
                removed += 1;
            }
        }
        self.append(&mut queue, message);
        Some(removed)
    }

    /// Queue a message that must not be lost.
    ///
    /// # Errors
    ///
    /// [`Refused::Full`] when there is no room yet, [`Refused::Gone`] when the
    /// connection is gone.
    pub fn push_lossless(&self, message: &RelayMessage) -> Result<(), Refused> {
        let mut queue = self.0.queue();
        if queue.gone {
            return Err(Refused::Gone);
        }
        if !self.fits(&queue, message_len(message)) {
            return Err(Refused::Full(Progress(self.0.taken.subscribe())));
        }
        self.append(&mut queue, message.clone());
        Ok(())
    }

    /// Queue the channel's final message whatever the bound; nothing follows it.
    pub fn push_final(&self, message: RelayMessage) {
        let mut queue = self.0.queue();
        if !queue.gone {
            self.append(&mut queue, message);
        }
    }

    /// A handle that ends the connection without delivering what is queued.
    #[must_use]
    pub fn abort_handle(&self) -> Abort {
        Abort(self.0.clone())
    }
}

impl Abort {
    /// End the connection now.
    pub fn abort(&self) {
        self.0.abort.notify_one();
    }
}

impl Drop for Outbox {
    fn drop(&mut self) {
        self.0.queue().ended = true;
        self.0.ready.notify_one();
        // A sender waiting for room here looks again for the current connection.
        self.0.taken.send_modify(|taken| *taken += 1);
    }
}

impl OutboxReceiver {
    /// The next message, or `None` once the sender ended and the queue is drained.
    pub async fn recv(&mut self) -> Option<RelayMessage> {
        loop {
            {
                let mut queue = self.0.queue();
                if let Some(message) = self.take(&mut queue) {
                    return Some(message);
                }
                if queue.ended {
                    return None;
                }
            }
            self.0.ready.notified().await;
        }
    }

    fn take(&self, queue: &mut Queue) -> Option<RelayMessage> {
        let message = queue.messages.pop_front()?;
        queue.bytes -= message_len(&message);
        self.progressed();
        Some(message)
    }

    /// Report that the connection wrote something that was not queued here (the
    /// replay), so a sender waiting for room sees a working connection.
    pub fn progressed(&self) {
        self.0.taken.send_modify(|taken| *taken += 1);
    }

    /// A handle that reports progress while this receiver is being drained.
    #[must_use]
    pub fn reporter(&self) -> Reporter {
        Reporter(self.0.clone())
    }

    /// A future resolving when the connection must end now.
    pub fn aborted(&self) -> impl std::future::Future<Output = ()> + Send + 'static {
        let shared = self.0.clone();
        async move { shared.abort.notified().await }
    }

    /// The next message if one is waiting.
    #[cfg(test)]
    pub(crate) fn try_recv(&mut self) -> Option<RelayMessage> {
        let mut queue = self.0.queue();
        self.take(&mut queue)
    }
}

impl Drop for OutboxReceiver {
    fn drop(&mut self) {
        let mut queue = self.0.queue();
        queue.gone = true;
        queue.messages.clear();
        queue.bytes = 0;
        self.progressed();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use opengeni_agent_proto::v1;

    fn frame(seq: u64, len: usize) -> RelayMessage {
        RelayMessage::Frame(v1::StreamFrame {
            channel_id: "ch".to_string(),
            seq,
            data: vec![0; len].into(),
            produced_at_ms: 0,
        })
    }

    fn drain(rx: &mut OutboxReceiver) -> Vec<u64> {
        std::iter::from_fn(|| rx.try_recv())
            .map(|message| match message {
                RelayMessage::Frame(frame) => frame.seq,
                other => panic!("expected a frame, got {other:?}"),
            })
            .collect()
    }

    #[test]
    fn pictures_keep_the_newest_within_both_bounds() {
        let (tx, mut rx) = channel(3, 100);
        assert_eq!(tx.push_latest(frame(0, 40)), Some(0));
        assert_eq!(tx.push_latest(frame(1, 40)), Some(0));
        assert_eq!(tx.push_latest(frame(2, 40)), Some(1), "over the byte bound");
        assert_eq!(drain(&mut rx), vec![1, 2]);
        for seq in 3..7 {
            let _ = tx.push_latest(frame(seq, 1));
        }
        assert_eq!(drain(&mut rx), vec![4, 5, 6], "over the count bound");
        let _ = tx.push_latest(frame(7, 10));
        assert_eq!(tx.push_latest(frame(8, 500)), Some(1));
        assert_eq!(drain(&mut rx), vec![8], "an oversized frame waits alone");
    }

    #[tokio::test]
    async fn lossless_messages_wait_for_room_and_are_all_delivered() {
        let (tx, mut rx) = channel(8, 100);
        tx.push_lossless(&frame(0, 60)).unwrap();
        let Err(Refused::Full(mut progress)) = tx.push_lossless(&frame(1, 60)) else {
            panic!("the queue must be full");
        };
        // Taking a message before the sender starts waiting is not missed.
        assert!(rx.recv().await.is_some());
        progress.next().await;
        tx.push_lossless(&frame(1, 60)).unwrap();
        drop(tx);
        assert!(matches!(rx.recv().await, Some(RelayMessage::Frame(f)) if f.seq == 1));
        assert!(rx.recv().await.is_none());
    }

    #[test]
    fn taking_messages_makes_room_again() {
        let (tx, mut rx) = channel(100, 100);
        for seq in 0..50 {
            tx.push_lossless(&frame(seq, 60)).unwrap();
            assert!(matches!(
                tx.push_lossless(&frame(seq, 60)),
                Err(Refused::Full(_))
            ));
            assert_eq!(drain(&mut rx), vec![seq]);
        }
        // Several small messages fit together again, not only one at a time.
        tx.push_lossless(&frame(50, 20)).unwrap();
        tx.push_lossless(&frame(51, 20)).unwrap();
        assert_eq!(tx.push_latest(frame(52, 80)), Some(2));
        assert_eq!(tx.push_latest(frame(53, 1)), Some(0));
        assert_eq!(drain(&mut rx), vec![52, 53]);
    }

    #[test]
    fn every_message_kind_counts_its_encoded_size() {
        let text = "x".repeat(1_000);
        let messages = [
            RelayMessage::Open(v1::StreamOpen {
                token: text.clone(),
                ..Default::default()
            }),
            RelayMessage::OpenAck(v1::StreamOpenAck {
                relay_route: Some(text.clone()),
                ..Default::default()
            }),
            frame(0, 1_000),
            RelayMessage::Close(v1::StreamClose {
                channel_id: text.clone(),
                ..Default::default()
            }),
            RelayMessage::DesktopInput(v1::DesktopInput {
                channel_id: text,
                ..Default::default()
            }),
        ];
        for message in messages {
            // The wire form adds one tag byte.
            assert_eq!(message_len(&message), message.encode().len() - 1);
            let (tx, _rx) = channel(100, 1_500);
            tx.push_lossless(&message).unwrap();
            assert!(
                matches!(tx.push_lossless(&message), Err(Refused::Full(_))),
                "{:?} counts toward the byte bound",
                message.tag()
            );
        }
    }

    #[tokio::test]
    async fn a_gone_connection_releases_a_waiting_sender() {
        let (tx, rx) = channel(1, 100);
        tx.push_lossless(&frame(0, 1)).unwrap();
        let Err(Refused::Full(mut progress)) = tx.push_lossless(&frame(1, 1)) else {
            panic!("the queue must be full");
        };
        drop(rx);
        progress.next().await;
        assert!(matches!(tx.push_lossless(&frame(1, 1)), Err(Refused::Gone)));
        assert_eq!(tx.push_latest(frame(1, 1)), None);
    }
}
