//! A bounded replay ring buffer for stream-frame resume.
//!
//! When a peer reconnects with `resume_from_seq`, the relay replays the frames it
//! still holds from that seq so a relay-pod death (or a transient transport blip)
//! is invisible. The buffer is BOUNDED twice: per channel direction it keeps the most
//! recent frames up to `capacity` frames AND `max_bytes` of frame data; older frames
//! are evicted. The newest frame is always kept, whatever its size: a viewer that
//! attaches to a still screen needs that one frame. A
//! `resume_from_seq` older than the oldest retained frame replays whatever is still
//! held (best-effort — the viewer then sees a small gap, which for a pty is
//! cosmetic and for a desktop self-heals on the next full frame).
//!
//! This is the ONLY per-channel state the relay holds, and it is bounded — the
//! relay remains stateless-beyond-live-channels (§10.5).

use opengeni_agent_proto::v1::StreamFrame;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

/// The frame data that all rings sharing this counter hold together.
#[derive(Debug, Clone, Default)]
pub struct HeldBytes(Arc<AtomicUsize>);

impl HeldBytes {
    /// The total, in bytes.
    #[must_use]
    pub fn get(&self) -> usize {
        self.0.load(Ordering::Relaxed)
    }
}

/// Frames a ring gave up. They no longer count as held; dropping them returns their
/// memory, which the caller can do after releasing its lock.
pub type Evicted = VecDeque<StreamFrame>;

/// A bounded ring of the most recent [`StreamFrame`]s for one channel direction.
#[derive(Debug)]
pub struct ReplayRing {
    frames: VecDeque<StreamFrame>,
    capacity: usize,
    max_bytes: usize,
    /// The frame data currently held (the sum of the frames' `data` lengths).
    bytes: usize,
    /// The total this ring counts towards.
    held: HeldBytes,
}

/// What a ring holds after a push (for the high-water metrics).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RingDepth {
    /// Buffered frames.
    pub frames: usize,
    /// Buffered frame data, in bytes.
    pub bytes: usize,
}

impl ReplayRing {
    /// A ring retaining at most `capacity` frames and `max_bytes` of frame data
    /// (evicting oldest-first), and always the newest frame. What it holds is counted
    /// in `held`.
    #[must_use]
    pub fn new(capacity: usize, max_bytes: usize, held: HeldBytes) -> Self {
        Self {
            frames: VecDeque::new(),
            capacity: capacity.max(1),
            max_bytes,
            bytes: 0,
            held,
        }
    }

    /// Record a forwarded frame, evicting the oldest ones until both bounds hold.
    /// Returns what the ring now holds.
    pub fn push(&mut self, frame: StreamFrame) -> RingDepth {
        self.bytes += frame.data.len();
        self.held.0.fetch_add(frame.data.len(), Ordering::Relaxed);
        self.frames.push_back(frame);
        while self.frames.len() > 1
            && (self.frames.len() > self.capacity || self.bytes > self.max_bytes)
        {
            self.evict_oldest();
        }
        RingDepth {
            frames: self.frames.len(),
            bytes: self.bytes,
        }
    }

    /// The frames to replay for a reconnecting peer that last processed up to
    /// (exclusive) `resume_from_seq` — i.e. every retained frame with `seq >=
    /// resume_from_seq`, in order. Empty when nothing matches (the peer is fully
    /// caught up, or the buffer rolled past it).
    #[must_use]
    pub fn replay_from(&self, resume_from_seq: u64) -> Vec<StreamFrame> {
        self.frames
            .iter()
            .filter(|f| f.seq >= resume_from_seq)
            .cloned()
            .collect()
    }

    /// Give up the oldest frames until at most `max_bytes` of frame data are held, always
    /// keeping the newest frame. The cost grows with what is kept, not with what is
    /// given up.
    #[must_use]
    pub fn shrink_to_tail(&mut self, max_bytes: usize) -> Evicted {
        if self.bytes <= max_bytes {
            self.frames.shrink_to_fit();
            return Evicted::default();
        }
        let mut kept_bytes = 0;
        let mut kept = 0;
        for frame in self.frames.iter().rev() {
            if kept > 0 && kept_bytes + frame.data.len() > max_bytes {
                break;
            }
            kept_bytes += frame.data.len();
            kept += 1;
        }
        let tail = self.frames.split_off(self.frames.len() - kept);
        self.held
            .0
            .fetch_sub(self.bytes - kept_bytes, Ordering::Relaxed);
        self.bytes = kept_bytes;
        std::mem::replace(&mut self.frames, tail)
    }

    fn evict_oldest(&mut self) {
        if let Some(evicted) = self.frames.pop_front() {
            self.bytes -= evicted.data.len();
            self.held.0.fetch_sub(evicted.data.len(), Ordering::Relaxed);
        }
    }

    /// The frame data currently held, in bytes.
    #[must_use]
    pub fn bytes(&self) -> usize {
        self.bytes
    }

    /// The current number of buffered frames.
    #[must_use]
    pub fn len(&self) -> usize {
        self.frames.len()
    }

    /// Whether the ring holds no frames.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.frames.is_empty()
    }
}

impl Drop for ReplayRing {
    fn drop(&mut self) {
        self.held.0.fetch_sub(self.bytes, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(seq: u64) -> StreamFrame {
        StreamFrame {
            channel_id: "ch".to_string(),
            seq,
            data: prost::bytes::Bytes::from(format!("f{seq}")),
            produced_at_ms: 0,
        }
    }

    #[test]
    fn replays_from_a_seq() {
        let mut ring = ReplayRing::new(10, usize::MAX, HeldBytes::default());
        for s in 0..5 {
            ring.push(frame(s));
        }
        let replay = ring.replay_from(2);
        assert_eq!(
            replay.iter().map(|f| f.seq).collect::<Vec<_>>(),
            vec![2, 3, 4]
        );
    }

    #[test]
    fn evicts_oldest_at_capacity() {
        let mut ring = ReplayRing::new(3, usize::MAX, HeldBytes::default());
        for s in 0..6 {
            ring.push(frame(s));
        }
        assert_eq!(ring.len(), 3);
        // Only 3,4,5 remain; a resume from 0 replays what is still held.
        assert_eq!(
            ring.replay_from(0)
                .iter()
                .map(|f| f.seq)
                .collect::<Vec<_>>(),
            vec![3, 4, 5]
        );
    }

    #[test]
    fn replay_past_the_tail_is_empty() {
        let mut ring = ReplayRing::new(3, usize::MAX, HeldBytes::default());
        ring.push(frame(0));
        ring.push(frame(1));
        assert_eq!(ring.replay_from(99), Vec::<StreamFrame>::new());
    }

    fn sized(seq: u64, bytes: usize) -> StreamFrame {
        StreamFrame {
            data: prost::bytes::Bytes::from(vec![0; bytes]),
            ..frame(seq)
        }
    }

    fn held(ring: &ReplayRing) -> Vec<u64> {
        ring.replay_from(0).iter().map(|f| f.seq).collect()
    }

    #[test]
    fn evicts_oldest_until_the_byte_bound_holds() {
        let mut ring = ReplayRing::new(100, 1_000, HeldBytes::default());
        for s in 0..10 {
            assert!(ring.push(sized(s, 300)).bytes <= 1_000);
        }
        assert_eq!(held(&ring), vec![7, 8, 9]);
        // One larger frame makes room for itself by evicting several.
        let depth = ring.push(sized(10, 800));
        assert_eq!(held(&ring), vec![10]);
        assert_eq!(
            depth,
            RingDepth {
                frames: 1,
                bytes: 800
            }
        );
    }

    #[test]
    fn the_shared_total_follows_every_ring() {
        let total = HeldBytes::default();
        let mut first = ReplayRing::new(100, 1_000, total.clone());
        let mut second = ReplayRing::new(2, 1_000, total.clone());
        for s in 0..10 {
            first.push(sized(s, 300));
            second.push(sized(s, 10));
        }
        assert_eq!(total.get(), 920);
        assert_eq!(first.shrink_to_tail(400).len(), 2);
        assert_eq!(held(&first), vec![9]);
        assert_eq!(total.get(), 320);
        drop(first);
        assert_eq!(total.get(), 20);
        drop(second);
        assert_eq!(total.get(), 0);
    }

    #[test]
    fn keeps_the_newest_frame_even_when_it_exceeds_the_byte_bound() {
        let mut ring = ReplayRing::new(100, 1_000, HeldBytes::default());
        ring.push(sized(0, 400));
        assert_eq!(ring.push(sized(1, 5_000)).frames, 1);
        assert_eq!(held(&ring), vec![1]);
        // It leaves as soon as the next frame arrives.
        assert_eq!(ring.push(sized(2, 100)).bytes, 100);
        assert_eq!(held(&ring), vec![2]);
    }
}
