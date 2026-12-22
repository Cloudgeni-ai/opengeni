//! Shutdown, reconnect and transport-loss signals.

use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::Arc;
use tokio::sync::Notify;

use super::ConnectionOutcome;

/// A LEVEL-triggered clean-shutdown signal shared between the signal handler and
/// the supervise loop.
///
/// A bare [`Notify`] is edge-triggered: `notify_waiters()` wakes only the waiters
/// registered *at that instant* and stores no permit, so a stop signal that lands
/// while the loop is between `.notified()` registrations — mid-connect, mid-hello,
/// or in the sync gap before a select re-arms — is lost, and the agent never stops
/// (or, worse, the loser of a race exits WITHOUT announcing going-offline). This
/// pairs the notify with a latched flag: every wait registers before checking the
/// flag, so a request is never missed. Callers can also check
/// [`is_requested`](Self::is_requested) at decision points to prioritize the
/// clean-shutdown path, which publishes [`GoingOffline`] while a client is live
/// (§23.0).
#[derive(Clone, Default)]
pub struct ShutdownSignal {
    pub(super) requested: Arc<AtomicBool>,
    pub(super) reason: Arc<AtomicU8>,
    pub(super) notify: Arc<Notify>,
}

/// No shutdown requested.
pub(super) const SHUTDOWN_NONE: u8 = 0;

/// A stop: the process exits.
pub(super) const SHUTDOWN_STOP: u8 = 1;

/// A sealed process replacement (a verified self-update, or a restart past
/// its handover decision): a later stop no longer changes it.
pub(super) const SHUTDOWN_UPDATE: u8 = 2;

/// A restart onto the installed binary that was asked for by hand: a stop
/// that arrives before it is sealed turns it back into a stop.
pub(super) const SHUTDOWN_RESTART: u8 = 3;

/// A restart asked for by hand, sealed like [`SHUTDOWN_UPDATE`].
pub(super) const SHUTDOWN_RESTART_SEALED: u8 = 4;

impl ShutdownSignal {
    /// Requests a clean shutdown: latch the flag FIRST (so any subsequent
    /// [`is_requested`](Self::is_requested) sees it), then wake current waiters.
    /// It overrides a restart that is not sealed yet, never an update.
    pub fn request(&self) {
        self.transition(&[SHUTDOWN_NONE, SHUTDOWN_RESTART], SHUTDOWN_STOP);
        self.wake();
    }

    /// Requests a verified self-update's process replacement. A stop already
    /// requested wins: this returns `false` and the process stops instead.
    pub fn request_update(&self) -> bool {
        if self.transition(&[SHUTDOWN_NONE, SHUTDOWN_RESTART], SHUTDOWN_UPDATE) {
            self.wake();
        }
        self.is_update()
    }

    /// Requests a restart onto the installed binary, asked for by hand. A stop
    /// already requested wins (`false`), and a stop requested before
    /// [`seal_update`](Self::seal_update) still does.
    pub fn request_restart(&self) -> bool {
        if self
            .reason
            .compare_exchange(
                SHUTDOWN_NONE,
                SHUTDOWN_RESTART,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok()
        {
            self.wake();
        }
        self.is_update()
    }

    /// Commits a pending restart, from the point where running work is handed
    /// to the successor: a later stop no longer changes it. Returns whether
    /// the process is being replaced.
    pub fn seal_update(&self) -> bool {
        let _ = self.reason.compare_exchange(
            SHUTDOWN_RESTART,
            SHUTDOWN_RESTART_SEALED,
            Ordering::AcqRel,
            Ordering::Acquire,
        );
        self.is_update()
    }

    /// Whether the replacement is a restart asked for by hand rather than a
    /// verified self-update.
    #[must_use]
    pub fn is_manual_restart(&self) -> bool {
        matches!(
            self.reason.load(Ordering::Acquire),
            SHUTDOWN_RESTART | SHUTDOWN_RESTART_SEALED
        )
    }

    /// Whether the process is to be replaced rather than stopped.
    #[must_use]
    pub fn is_update(&self) -> bool {
        matches!(
            self.reason.load(Ordering::Acquire),
            SHUTDOWN_UPDATE | SHUTDOWN_RESTART | SHUTDOWN_RESTART_SEALED
        )
    }

    /// Moves the reason to `to` if it is one of `from`; whether it did.
    pub(super) fn transition(&self, from: &[u8], to: u8) -> bool {
        let mut current = self.reason.load(Ordering::Acquire);
        while from.contains(&current) {
            match self
                .reason
                .compare_exchange(current, to, Ordering::AcqRel, Ordering::Acquire)
            {
                Ok(_) => return true,
                Err(actual) => current = actual,
            }
        }
        false
    }

    pub(super) fn wake(&self) {
        self.requested.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }

    /// Whether a clean shutdown has been requested (level-triggered — true forever
    /// once requested, regardless of waiter timing).
    #[must_use]
    pub fn is_requested(&self) -> bool {
        self.requested.load(Ordering::Acquire)
    }

    /// Resolves once shutdown is requested, including before the first poll.
    pub async fn notified(&self) {
        self.requested().await;
    }

    /// Resolves once a shutdown is requested, at once if one already was.
    /// The waiter is registered before the flag is read, so a request racing
    /// this call is never missed. [`notified`](Self::notified) shares this path.
    pub async fn requested(&self) {
        let mut notified = std::pin::pin!(self.notify.notified());
        notified.as_mut().enable();
        if self.is_requested() {
            return;
        }
        notified.await;
    }
}

/// Why the current NATS connection generation ended.
///
/// Expiry from an older control plane outranks a subsequent generic
/// `Disconnected` event so mixed-version rollout does not add outage backoff.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub(super) enum TransportLossKind {
    Disconnected = 1,
    CredentialRotation = 2,
}

/// Asks every link to drop its connection and dial again at once, without
/// the back-off it uses for an outage. An agent in a compute sandbox gets this
/// when its host has no stream for its connections, after a move, a recovery
/// on another host or a restart of the host agent: its connections went with
/// the host that carried them, and the host answers at once. A request that
/// arrives while a link is dialing is kept, so that link redials once more
/// after it connects.
#[derive(Clone)]
pub struct ReconnectSignal {
    pub(super) generation: Arc<tokio::sync::watch::Sender<u64>>,
}

impl Default for ReconnectSignal {
    fn default() -> Self {
        let (generation, _) = tokio::sync::watch::channel(0);
        Self {
            generation: Arc::new(generation),
        }
    }
}

impl ReconnectSignal {
    /// Asks every link to reconnect now.
    pub fn request(&self) {
        self.generation
            .send_modify(|generation| *generation = generation.wrapping_add(1));
    }

    pub(crate) fn subscribe(&self) -> tokio::sync::watch::Receiver<u64> {
        self.generation.subscribe()
    }
}

/// A level-triggered signal that one NATS client in the current connection
/// generation lost its transport.
///
/// async-nats may reconnect a client internally before a subscription or publish
/// call surfaces the loss. That is not sufficient for this supervisor: control
/// and bulk are a single logical generation, so either lane disconnecting must
/// tear down both lanes and let the outer loop establish a fresh pair. The
/// latched flag closes the same missed-wakeup race as [`ShutdownSignal`].
#[derive(Clone, Default)]
pub(super) struct TransportLossSignal {
    pub(super) kind: Arc<AtomicU8>,
    pub(super) notify: Arc<Notify>,
}

impl TransportLossSignal {
    pub(super) fn request(&self, kind: TransportLossKind) {
        self.kind.fetch_max(kind as u8, Ordering::AcqRel);
        self.notify.notify_waiters();
    }

    pub(super) fn is_requested(&self) -> bool {
        self.kind().is_some()
    }

    pub(super) fn kind(&self) -> Option<TransportLossKind> {
        match self.kind.load(Ordering::Acquire) {
            0 => None,
            1 => Some(TransportLossKind::Disconnected),
            2 => Some(TransportLossKind::CredentialRotation),
            unexpected => {
                debug_assert!(false, "unexpected transport-loss kind {unexpected}");
                Some(TransportLossKind::Disconnected)
            }
        }
    }

    pub(super) async fn notified(&self) {
        let mut notified = std::pin::pin!(self.notify.notified());
        notified.as_mut().enable();
        if self.is_requested() {
            return;
        }
        notified.await;
    }
}

pub(super) fn transport_loss_outcome(
    lane: &'static str,
    signal: &TransportLossSignal,
) -> ConnectionOutcome {
    match signal.kind() {
        Some(TransportLossKind::CredentialRotation) => ConnectionOutcome::CredentialRotation,
        Some(TransportLossKind::Disconnected) | None => {
            ConnectionOutcome::Disconnected(format!("{lane} transport disconnected"))
        }
    }
}
