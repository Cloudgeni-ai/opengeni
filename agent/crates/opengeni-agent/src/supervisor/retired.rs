//! Finishing a control socket that a planned swap replaced.
//!
//! Old and new sockets share a queue group, so the broker gives each request to
//! exactly one of them, and only that one can answer it. A retired socket
//! therefore stops new delivery, serves what it was already given and sends the
//! outstanding replies before it closes, while its successor is already serving.

use futures::stream::FuturesUnordered;
use futures::StreamExt as _;
use opengeni_agent_platform::Platform;
use tokio::sync::mpsc::UnboundedReceiver;
use tokio::task::JoinSet;
use tokio::time::Instant;
use tracing::{debug, warn};

use super::connection::ConnectedNats;
use super::links::WorkspaceLink;
use super::Supervisor;

/// A replaced control socket with everything it was given but has not answered.
pub(super) struct RetiredControl {
    pub(super) control: ConnectedNats,
    pub(super) rpc: async_nats::Subscriber,
    pub(super) replay: async_nats::Subscriber,
    /// Waiters for the accepted requests whose replies are outstanding.
    pub(super) rpc_tasks: JoinSet<()>,
    /// The queue group it shares with its successor.
    pub(super) queue: String,
    pub(super) until: Instant,
}

/// How long a retired socket may keep answering: most of what is left of its
/// credential, so it always closes itself before the broker expires it.
pub(super) fn answer_until(expires_at: Instant) -> Instant {
    let now = Instant::now();
    now + expires_at.saturating_duration_since(now) * 3 / 4
}

impl<P: Platform + 'static> Supervisor<P> {
    /// Finishes each retired socket handed over, several at once if swaps
    /// follow each other closely. Runs as long as the link is served.
    pub(super) async fn finish_retired(
        &self,
        link: &WorkspaceLink<P>,
        mut retired: UnboundedReceiver<RetiredControl>,
    ) {
        let mut finishing = FuturesUnordered::new();
        loop {
            tokio::select! {
                Some(socket) = retired.recv() => finishing.push(self.finish(link, socket)),
                Some(()) = finishing.next() => {}
                else => return,
            }
        }
    }

    /// Answers what one retired socket was given, then closes it. A stop, the
    /// loss of the socket or its deadline ends this at once; accepted work
    /// keeps running, as when any other connection ends.
    async fn finish(&self, link: &WorkspaceLink<P>, retired: RetiredControl) {
        let RetiredControl {
            control,
            mut rpc,
            mut replay,
            mut rpc_tasks,
            queue,
            until,
        } = retired;
        let answered = tokio::select! {
            biased;
            () = self.link_stop_notified(link) => return,
            () = control.transport_lost.notified() => false,
            () = tokio::time::sleep_until(until) => false,
            answered = self.answer_rest(
                link, &control.client, &mut rpc, &mut replay, &mut rpc_tasks, &queue,
            ) => answered,
        };
        if answered {
            debug!(connection_id = %link.connection_id, "retired NATS socket answered everything");
        } else {
            warn!(
                connection_id = %link.connection_id,
                unanswered = rpc_tasks.len(),
                "retired NATS socket closed before it answered everything"
            );
        }
        rpc_tasks.shutdown().await;
    }

    /// Whether every request the broker gave this socket was answered.
    async fn answer_rest(
        &self,
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
        rpc: &mut async_nats::Subscriber,
        replay: &mut async_nats::Subscriber,
        rpc_tasks: &mut JoinSet<()>,
        queue: &str,
    ) -> bool {
        // Each subscription ends once the broker has confirmed that it sends
        // nothing more, so what was still on its way is served too.
        if rpc.drain().await.is_err() || replay.drain().await.is_err() {
            return false;
        }
        let mut complete = true;
        let mut rest = futures::stream::select(rpc, replay);
        while let Some(message) = rest.next().await {
            // A successor that was lost is replaced under a new queue group,
            // and then the broker gives a request to both groups. Only the
            // live one may run it.
            if *link.rpc_queue.lock().expect("rpc queue lock") != queue {
                complete = false;
                continue;
            }
            self.route_message(link, client, message, rpc_tasks).await;
        }
        while let Some(joined) = rpc_tasks.join_next().await {
            if let Err(error) = joined {
                warn!(%error, "control rpc task failed");
            }
        }
        // Closing the socket drops what is not written yet, so wait until the
        // broker has the last reply.
        client.round_trip().await.is_ok() && complete
    }
}
