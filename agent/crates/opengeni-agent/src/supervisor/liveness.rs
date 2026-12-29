//! Noticing a control connection whose server no longer answers.
//!
//! A machine that sleeps, changes network or loses a NAT mapping keeps a socket
//! that looks open. The NATS client's own keepalive cannot tell: it only pings a
//! connection that sent nothing for a minute, and this agent sends a heartbeat
//! every five seconds. Without a check of its own the agent waits for its idle
//! bulk connection or the operating system to give up, which takes minutes,
//! while the machine is shown offline.

use std::sync::atomic::Ordering;
use std::time::{Duration, SystemTime};

use tracing::{debug, info};

/// How often the check looks at the connection. It counts these steps rather
/// than elapsed time, so a clock that jumps (a sleep, a paused VM) counts as one.
const STEP: Duration = Duration::from_secs(5);

/// Steps between an answer and the next question.
const STEPS_BETWEEN_QUESTIONS: u32 = 3;

/// Silent steps that mean the server is gone.
const SILENT_STEPS: u32 = 12;

/// Silent steps allowed after the machine slept: the old connection has most
/// likely been dropped on the way, and a healthy one answers at once.
const SILENT_STEPS_AFTER_SLEEP: u32 = 3;

/// A step that took this much longer by the wall clock means the machine slept.
/// A clock set forward looks the same and only asks the question early.
const SLEPT: Duration = Duration::from_secs(20);

/// More bytes than heartbeats normally send in one step. Writing this much shows
/// a slow connection still draining a large reply, with the answer queued behind
/// it. The websocket transport writes in pieces of this size, so one piece leaving
/// counts.
const DRAINING_BYTES: u64 = 16 * 1024;

/// Bytes that earn one more silent step while they may still be on their way.
/// The operating system takes megabytes at once and a slow uplink sends them
/// long after, holding back the answer behind them.
const BACKLOG_BYTES_PER_STEP: u64 = 32 * 1024;

/// The most steps a backlog earns, which makes four minutes of silence in all.
const MAX_BACKLOG_STEPS: u32 = 36;

/// Resolves once the server behind `client` has stopped answering. Any byte it
/// sends counts as an answer.
pub(super) async fn server_silent(client: &async_nats::Client) {
    server_silent_by(client, STEP, SystemTime::now).await;
}

/// [`server_silent`], looking every `step` and reading the wall clock from `now`.
pub(super) async fn server_silent_by(
    client: &async_nats::Client,
    step: Duration,
    now: impl Fn() -> SystemTime,
) {
    let statistics = client.statistics();
    let received = || statistics.in_bytes.load(Ordering::Relaxed);
    let sent = || statistics.out_bytes.load(Ordering::Relaxed);
    let mut wall = now();
    // An answer proves that everything sent before its question arrived.
    let mut arrived = sent();
    loop {
        let mut silent = 0;
        for _ in 0..STEPS_BETWEEN_QUESTIONS {
            tokio::time::sleep(step).await;
            if slept_since(&mut wall, now(), step) {
                info!("the machine slept; checking its connection");
                silent = SILENT_STEPS - SILENT_STEPS_AFTER_SLEEP;
                arrived = sent();
                break;
            }
        }

        let asked = sent();
        let mut question = std::pin::pin!(client.round_trip());
        let (mut last_received, mut last_sent) = (received(), sent());
        loop {
            tokio::select! {
                biased;
                answer = &mut question => {
                    // An ended connection is reported by its own transport-loss
                    // signal.
                    if let Err(error) = answer {
                        debug!(%error, "connection ended before it answered");
                    }
                    arrived = asked;
                    break;
                }
                () = tokio::time::sleep(step) => {}
            }
            let (now_received, now_sent) = (received(), sent());
            if now_received != last_received || now_sent.saturating_sub(last_sent) >= DRAINING_BYTES
            {
                silent = 0;
            } else {
                silent += 1;
            }
            (last_received, last_sent) = (now_received, now_sent);
            if slept_since(&mut wall, now(), step) {
                info!("the machine slept; checking its connection");
                silent = SILENT_STEPS - SILENT_STEPS_AFTER_SLEEP;
                arrived = now_sent;
            }
            if silent >= SILENT_STEPS + backlog_steps(now_sent.saturating_sub(arrived)) {
                return;
            }
        }
    }
}

/// How many more silent steps `backlog` bytes that may still be leaving are given.
fn backlog_steps(backlog: u64) -> u32 {
    u32::try_from(backlog / BACKLOG_BYTES_PER_STEP)
        .unwrap_or(u32::MAX)
        .min(MAX_BACKLOG_STEPS)
}

/// Whether the machine slept during the step that began at `since`, which moves
/// to now. The monotonic clock cannot say: on Linux and macOS it stands still
/// while the machine sleeps.
fn slept_since(since: &mut SystemTime, now: SystemTime, step: Duration) -> bool {
    let took = now.duration_since(*since).unwrap_or_default();
    *since = now;
    took >= step + SLEPT
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_backlog_earns_time_up_to_a_limit() {
        assert_eq!(backlog_steps(0), 0);
        assert_eq!(backlog_steps(BACKLOG_BYTES_PER_STEP - 1), 0);
        assert_eq!(backlog_steps(1024 * 1024), 32);
        assert_eq!(backlog_steps(u64::MAX), MAX_BACKLOG_STEPS);
    }

    #[test]
    fn only_a_long_wall_clock_step_is_a_sleep() {
        let now = SystemTime::now();
        let mut since = now - STEP;
        assert!(!slept_since(&mut since, now, STEP));
        assert_eq!(since, now, "the next step starts now");

        let mut since = now - Duration::from_secs(600);
        assert!(slept_since(&mut since, now, STEP));
        assert!(!slept_since(&mut since, now, STEP), "a sleep is seen once");

        // A clock set back is not a sleep.
        let mut since = now + Duration::from_secs(600);
        assert!(!slept_since(&mut since, now, STEP));
    }
}
