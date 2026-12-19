//! Process-wide reservation boundary shared by routed work and self-update.
//! Reserve before spawning: an unpolled task must already prevent an idle proof.

use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};

#[derive(Default)]
/// One host-wide admission boundary shared by every ingress connection.
pub struct UpdateDrain {
    state: Mutex<State>,
}

impl std::fmt::Debug for UpdateDrain {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UpdateDrain").finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
/// Exact accepted upload transaction allowed to continue during update drain.
pub struct UploadIdentity {
    /// Owning enrollment connection.
    pub connection: String,
    /// Transaction operation identifier.
    pub operation: String,
    /// Fenced route epoch.
    pub epoch: u32,
}

#[derive(Default)]
struct State {
    operation: Option<String>,
    /// Accepted update still waiting for the host to become idle. It does not
    /// fence admission; each idle attempt fences through `reserve_update`.
    waiting: Option<String>,
    /// Who asked for the waiting update: the enrollment its requests and
    /// progress belong to.
    waiting_requester: Option<String>,
    sealed: bool,
    unsettled: BTreeMap<u64, String>,
    next_failure: u64,
    routed: usize,
    /// Routed reservations owned by jobs an in-place update can hand to its
    /// successor process image.
    handover: usize,
    uploads: HashSet<UploadIdentity>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
/// Result of claiming the sole host updater.
pub enum UpdateReservation {
    /// This operation became the updater.
    Started,
    /// A retry of the already accepted operation.
    AlreadyAccepted,
    /// Another updater owns the fence.
    Busy,
    /// Authoritative settlement cannot be established.
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
/// Retained accepted producers across all connections and transport generations.
pub struct Snapshot {
    /// Request/pump/physical/reply ownership, counted once per admitted request.
    pub routed: usize,
    /// The part of `routed` owned by jobs an update can hand over.
    pub handover: usize,
    /// Upload lifetimes independently retained between transaction requests.
    pub uploads: usize,
}

impl UpdateDrain {
    /// Ordinary controller recovery must not release a live updater's fence.
    pub fn is_draining(&self) -> bool {
        self.state
            .lock()
            .map_or(true, |state| state.operation.is_some())
    }

    /// Retain one exact lost settlement until its owner proves completion.
    /// Dropping the returned witness never clears the failure.
    #[track_caller]
    pub fn mark_unsettled(self: &Arc<Self>, reason: impl Into<String>) -> UnsettledWork {
        let reason = reason.into();
        let location = std::panic::Location::caller();
        tracing::warn!(%reason, %location, "producer settlement unavailable; self-update waits for recovery");
        let mut id = None;
        if let Ok(mut state) = self.state.lock() {
            state.next_failure += 1;
            id = Some(state.next_failure);
            let key = state.next_failure;
            state.unsettled.insert(key, reason);
        }
        UnsettledWork {
            drain: Arc::downgrade(self),
            id,
        }
    }

    /// Actionable diagnostic without confusing failed reply delivery with live work.
    pub fn unavailable_reason(&self) -> Option<String> {
        match self.state.lock() {
            Ok(state) => state.unsettled.values().next().map(|reason| format!(
                "Cannot confirm cleanup of {reason} ({} unresolved producer(s)). Check the agent log; retry after cleanup. If cleanup cannot recover, stop or finish active commands and restart the agent service before retrying the update.",
                state.unsettled.len()
            )),
            Err(_) => Some("The agent's update state lock failed. Stop or finish active commands, restart the agent service, then retry the update.".into()),
        }
    }

    /// Separate a known cleanup failure from an unreadable admission boundary.
    pub fn unavailable_code(&self) -> &'static str {
        if self
            .state
            .lock()
            .is_ok_and(|state| !state.unsettled.is_empty())
        {
            "update_cleanup_unconfirmed"
        } else {
            "update_state_unavailable"
        }
    }
    /// Accept the sole host update without fencing work. The update waits for
    /// idle through repeated `reserve_update` attempts until `finish_update`.
    ///
    /// `requester` names who asked (the enrollment). A new operation from the
    /// requester of the update still waiting replaces it: that requester only
    /// asks again once it has given the earlier one up, for example after not
    /// hearing from it while the machine slept, and would otherwise be refused
    /// for good while the earlier one waits unheard. The replaced update stops
    /// at its next attempt. An update in an idle attempt or being applied, or
    /// one another requester asked for, is never replaced.
    pub fn accept_update(&self, operation: &str, requester: &str) -> UpdateReservation {
        let Ok(mut state) = self.state.lock() else {
            return UpdateReservation::Unavailable;
        };
        if state.waiting.as_deref() == Some(operation)
            || state.operation.as_deref() == Some(operation)
        {
            return UpdateReservation::AlreadyAccepted;
        }
        if state.operation.is_some() {
            return UpdateReservation::Busy;
        }
        if state.waiting.is_some() && state.waiting_requester.as_deref() != Some(requester) {
            return UpdateReservation::Busy;
        }
        if !state.unsettled.is_empty() {
            return UpdateReservation::Unavailable;
        }
        state.waiting = Some(operation.to_owned());
        state.waiting_requester = Some(requester.to_owned());
        UpdateReservation::Started
    }

    /// End an accepted update: release its fence and stop it waiting.
    pub fn finish_update(&self, operation: &str) {
        if let Ok(mut state) = self.state.lock() {
            if state.waiting.as_deref() == Some(operation) {
                state.waiting = None;
                state.waiting_requester = None;
            }
            if state.operation.as_deref() == Some(operation) {
                state.operation = None;
                state.sealed = false;
            }
        }
    }

    /// Whether this update is still accepted. A waiting updater whose
    /// acceptance was finished elsewhere stops at its next attempt.
    pub fn is_accepted(&self, operation: &str) -> bool {
        self.state.lock().is_ok_and(|state| {
            state.waiting.as_deref() == Some(operation)
                || state.operation.as_deref() == Some(operation)
        })
    }

    /// Fence admission for one idle attempt of the accepted waiting update.
    /// Never fences for an operation that is no longer accepted.
    pub fn fence_update(&self, operation: &str) -> UpdateReservation {
        let Ok(mut state) = self.state.lock() else {
            return UpdateReservation::Unavailable;
        };
        if !state.unsettled.is_empty() {
            return UpdateReservation::Unavailable;
        }
        if state.waiting.as_deref() != Some(operation) {
            return UpdateReservation::Busy;
        }
        match state.operation.as_deref() {
            Some(current) if current == operation => UpdateReservation::AlreadyAccepted,
            Some(_) => UpdateReservation::Busy,
            None => {
                state.operation = Some(operation.to_owned());
                UpdateReservation::Started
            }
        }
    }

    /// Claim the updater and fence new work before any asynchronous proof. An
    /// accepted waiting update can only be fenced by its own operation.
    pub fn reserve_update(&self, operation: &str) -> UpdateReservation {
        let Ok(mut state) = self.state.lock() else {
            return UpdateReservation::Unavailable;
        };
        match state.operation.as_deref() {
            Some(current) if current == operation => UpdateReservation::AlreadyAccepted,
            Some(_) => UpdateReservation::Busy,
            None => {
                if !state.unsettled.is_empty() {
                    return UpdateReservation::Unavailable;
                }
                if state
                    .waiting
                    .as_deref()
                    .is_some_and(|waiting| waiting != operation)
                {
                    return UpdateReservation::Busy;
                }
                state.operation = Some(operation.to_owned());
                UpdateReservation::Started
            }
        }
    }

    /// Release only this updater's fence; never clear unsettled physical work.
    /// An accepted waiting update stays accepted.
    pub fn release_update(&self, operation: &str) {
        if let Ok(mut state) = self.state.lock() {
            if state.operation.as_deref() == Some(operation) {
                state.operation = None;
                state.sealed = false;
            }
        }
    }

    /// Admit synchronously before spawning a worker, or an exact upload continuation.
    pub fn reserve_work(
        self: &Arc<Self>,
        identity: Option<UploadIdentity>,
    ) -> Option<WorkReservation> {
        let mut state = self.state.lock().ok()?;
        if state.operation.is_some()
            && !identity
                .as_ref()
                .is_some_and(|id| state.uploads.contains(id))
        {
            return None;
        }
        state.routed += 1;
        Some(WorkReservation(Arc::new(Reservation {
            drain: self.clone(),
            upload: false,
            identity,
            handover: AtomicBool::new(false),
            cleanup: AtomicBool::new(false),
            producer: Mutex::new("routed work".into()),
        })))
    }

    /// Restore an already-admitted job's ownership during successor startup or
    /// handover rollback. This is not admission for new work: it must also work
    /// behind the updater's existing fence. A poisoned boundary remains closed.
    pub fn reserve_adopted_work(self: &Arc<Self>) -> Option<WorkReservation> {
        let mut state = self.state.lock().ok()?;
        state.routed += 1;
        state.handover += 1;
        Some(WorkReservation(Arc::new(Reservation {
            drain: self.clone(),
            upload: false,
            identity: None,
            handover: AtomicBool::new(true),
            cleanup: AtomicBool::new(false),
            producer: Mutex::new("adopted command".into()),
        })))
    }

    /// Return no idle evidence while physical settlement is unconfirmed.
    pub fn snapshot(&self) -> Option<Snapshot> {
        self.state
            .lock()
            .ok()
            .filter(|state| state.unsettled.is_empty())
            .map(|state| Snapshot {
                routed: state.routed,
                handover: state.handover,
                uploads: state.uploads.len(),
            })
    }

    /// Existing operation controls remain usable while draining, until the
    /// final idle check atomically seals admission for binary replacement.
    pub fn reserve_control(self: &Arc<Self>) -> Option<WorkReservation> {
        let mut state = self.state.lock().ok()?;
        if state.sealed {
            return None;
        }
        state.routed += 1;
        Some(WorkReservation(Arc::new(Reservation {
            drain: self.clone(),
            upload: false,
            identity: None,
            handover: AtomicBool::new(false),
            cleanup: AtomicBool::new(false),
            producer: Mutex::new("operation control".into()),
        })))
    }

    /// Called only after engine and controller idle proofs. Controls admitted
    /// during either proof invalidate this final check rather than racing apply.
    pub fn seal_update(&self, operation: &str) -> bool {
        self.seal(operation, false)
    }

    /// Like [`Self::seal_update`], for an update that hands running jobs to
    /// its successor: their own reservations do not hold it back, anything
    /// else still does.
    pub fn seal_update_with_handover(&self, operation: &str) -> bool {
        self.seal(operation, true)
    }

    fn seal(&self, operation: &str, handover: bool) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        let excused = if handover { state.handover } else { 0 };
        if state.operation.as_deref() != Some(operation)
            || !state.unsettled.is_empty()
            || state.routed != excused
            || !state.uploads.is_empty()
        {
            return false;
        }
        state.sealed = true;
        true
    }
}

/// Only the owner of this exact failed producer may redeem its exit evidence.
/// There is deliberately no global reset and no clear-on-drop behavior.
pub struct UnsettledWork {
    drain: Weak<UpdateDrain>,
    id: Option<u64>,
}

impl UnsettledWork {
    /// Call only after positive physical completion, never after merely signaling.
    pub fn resolve(self) {
        if let (Some(drain), Some(id)) = (self.drain.upgrade(), self.id) {
            if let Ok(mut state) = drain.state.lock() {
                if let Some(reason) = state.unsettled.remove(&id) {
                    tracing::info!(%reason, "producer settlement recovered");
                }
            }
        }
    }
}

/// Cloning retains one reservation; it does not mint new accepted work.
#[derive(Clone)]
pub struct WorkReservation(Arc<Reservation>);

impl std::fmt::Debug for WorkReservation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkReservation")
            .field("producer", &self.0.producer)
            .finish_non_exhaustive()
    }
}

impl WorkReservation {
    /// A lost transport/cleanup receipt is not proof that physical work ended.
    /// Only the exact owner can clear this failure after obtaining exit evidence.
    #[track_caller]
    pub fn mark_unsettled(&self, reason: impl Into<String>) -> UnsettledWork {
        let producer = self
            .0
            .producer
            .lock()
            .map_or_else(|_| "unknown producer".into(), |name| name.clone());
        self.0
            .drain
            .mark_unsettled(format!("{producer}: {}", reason.into()))
    }

    /// Identify the admitted request before spawning its producers. Never stores
    /// command content, arguments, credentials, or file bytes.
    pub fn describe(&self, producer: String) {
        if let Ok(mut name) = self.0.producer.lock() {
            *name = producer;
        }
    }

    /// Marks this routed reservation as owned by a job an in-place update can
    /// hand to its successor, so it no longer holds such an update back.
    pub fn mark_handover(&self) {
        if let Ok(mut state) = self.0.drain.state.lock() {
            if !self.0.upload
                && !self.0.cleanup.load(Ordering::Acquire)
                && !self.0.handover.swap(true, Ordering::AcqRel)
            {
                state.handover += 1;
            }
        }
    }

    /// Cleanup is not a running job the successor can adopt. Revoke any prior
    /// handover exemption before transferring this reservation to a reaper.
    pub fn require_settlement(&self) {
        if let Ok(mut state) = self.0.drain.state.lock() {
            self.0.cleanup.store(true, Ordering::Release);
            if !self.0.upload && self.0.handover.swap(false, Ordering::AcqRel) {
                state.handover -= 1;
            }
        }
    }

    /// The begin RPC remains reserved while an accepted upload takes ownership.
    /// # Panics
    /// Panics if called without an admitted, registered upload identity.
    #[must_use]
    pub fn retain_upload(&self) -> Self {
        let identity = self.0.identity.clone().expect("upload route identity");
        assert!(
            self.0
                .drain
                .state
                .lock()
                .expect("update drain")
                .uploads
                .insert(identity.clone()),
            "one accepted upload lifetime"
        );
        Self(Arc::new(Reservation {
            drain: self.0.drain.clone(),
            handover: AtomicBool::new(false),
            cleanup: AtomicBool::new(false),
            upload: true,
            identity: Some(identity),
            producer: Mutex::new("upload transaction".into()),
        }))
    }
}

struct Reservation {
    drain: Arc<UpdateDrain>,
    upload: bool,
    identity: Option<UploadIdentity>,
    handover: AtomicBool,
    cleanup: AtomicBool,
    producer: Mutex<String>,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        let mut state = self.drain.state.lock().expect("update drain");
        if self.upload {
            state
                .uploads
                .remove(self.identity.as_ref().expect("upload identity"));
        } else {
            state.routed -= 1;
            if self.handover.load(Ordering::Acquire) {
                state.handover -= 1;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_clears_only_the_exact_producer_and_reenables_update() {
        let drain = Arc::new(UpdateDrain::default());
        let first = drain.mark_unsettled("exec group 11: temporary wait failure");
        let second = drain.mark_unsettled("PTY child 22: temporary wait failure");
        assert_eq!(
            drain.accept_update("one", "enrollment"),
            UpdateReservation::Unavailable
        );
        assert!(drain
            .unavailable_reason()
            .unwrap()
            .contains("exec group 11"));
        first.resolve();
        assert_eq!(drain.reserve_update("one"), UpdateReservation::Unavailable);
        assert!(drain.unavailable_reason().unwrap().contains("PTY child 22"));
        second.resolve();
        assert!(drain.unavailable_reason().is_none());
        assert_eq!(
            drain.accept_update("one", "enrollment"),
            UpdateReservation::Started
        );
        assert_eq!(drain.fence_update("one"), UpdateReservation::Started);
        assert!(drain.seal_update_with_handover("one"));
    }

    #[test]
    fn adopted_work_keeps_cleanup_owned_behind_an_existing_update_fence() {
        let drain = Arc::new(UpdateDrain::default());
        assert_eq!(drain.reserve_update("update"), UpdateReservation::Started);
        assert!(drain.seal_update("update"));
        assert!(drain.reserve_work(None).is_none());
        let adopted = drain.reserve_adopted_work().unwrap();
        assert!(drain.seal_update_with_handover("update"));
        adopted.require_settlement();
        assert!(!drain.seal_update_with_handover("update"));
        drop(adopted);
        assert!(drain.seal_update("update"));
    }

    #[test]
    fn cleanup_revokes_handover_exemption_until_its_last_owner_finishes() {
        let drain = Arc::new(UpdateDrain::default());
        let job = drain.reserve_work(None).unwrap();
        job.mark_handover();
        assert_eq!(drain.reserve_update("one"), UpdateReservation::Started);
        assert!(drain.seal_update_with_handover("one"));
        let cleanup = job.clone();
        cleanup.require_settlement();
        cleanup.require_settlement();
        job.mark_handover();
        drop(job);
        assert_eq!(drain.snapshot().unwrap().handover, 0);
        assert!(!drain.seal_update_with_handover("one"));
        drop(cleanup);
        assert!(drain.seal_update_with_handover("one"));
    }

    #[test]
    fn controls_invalidate_the_final_seal_and_remain_usable_while_draining() {
        let drain = Arc::new(UpdateDrain::default());
        assert_eq!(drain.reserve_update("one"), UpdateReservation::Started);
        let control = drain.reserve_control().unwrap();
        assert!(!drain.seal_update("one"));
        drop(control);
        assert!(drain.seal_update("one"));
        assert!(drain.reserve_control().is_none());
        drain.release_update("another");
        assert!(drain.reserve_control().is_none());
        drain.release_update("one");
        assert!(drain.reserve_control().is_some());
    }

    #[test]
    fn only_handover_capable_jobs_are_excused_from_a_handover_seal() {
        let drain = Arc::new(UpdateDrain::default());
        let job = drain.reserve_work(None).unwrap();
        assert_eq!(drain.reserve_update("one"), UpdateReservation::Started);
        // An ordinary update waits for every routed reservation.
        assert!(!drain.seal_update_with_handover("one"));
        job.mark_handover();
        // Marking twice (clones share one reservation) counts once.
        job.clone().mark_handover();
        assert_eq!(drain.snapshot().unwrap().handover, 1);
        assert!(!drain.seal_update("one"));
        let control = drain.reserve_control().unwrap();
        assert!(!drain.seal_update_with_handover("one"));
        drop(control);
        assert!(drain.seal_update_with_handover("one"));
        assert!(drain.reserve_control().is_none());
        drop(job);
        assert_eq!(
            drain.snapshot().unwrap(),
            Snapshot {
                routed: 0,
                handover: 0,
                uploads: 0
            }
        );
    }

    #[test]
    fn lost_settlement_prevents_update_without_disabling_ordinary_work() {
        let drain = Arc::new(UpdateDrain::default());
        let work = drain.reserve_work(None).unwrap();
        work.mark_unsettled("synthetic lost worker");
        drop(work);
        assert_eq!(drain.snapshot(), None);
        assert_eq!(drain.reserve_update("one"), UpdateReservation::Unavailable);
        assert!(drain.reserve_work(None).is_some());
    }

    #[test]
    fn pending_unpolled_work_is_reserved_before_update() {
        let drain = Arc::new(UpdateDrain::default());
        let work = drain.reserve_work(None).unwrap();
        assert_eq!(drain.reserve_update("one"), UpdateReservation::Started);
        assert_eq!(drain.snapshot().unwrap().routed, 1);
        assert!(drain.reserve_work(None).is_none());
        drop(work);
        assert_eq!(drain.snapshot().unwrap().routed, 0);
        drain.release_update("another");
        assert!(drain.reserve_work(None).is_none());
        drain.release_update("one");
        assert!(drain.reserve_work(None).is_some());
    }

    #[test]
    fn accepted_update_waits_without_fencing_until_finished() {
        let drain = Arc::new(UpdateDrain::default());
        assert_eq!(
            drain.accept_update("one", "enrollment"),
            UpdateReservation::Started
        );
        assert_eq!(
            drain.accept_update("one", "enrollment"),
            UpdateReservation::AlreadyAccepted
        );
        assert_eq!(drain.accept_update("two", "other"), UpdateReservation::Busy);
        // Waiting admits ordinary work and does not report a draining updater.
        assert!(!drain.is_draining());
        let work = drain.reserve_work(None).unwrap();
        // Only the accepted operation may fence; a busy attempt releases.
        assert_eq!(drain.fence_update("two"), UpdateReservation::Busy);
        assert_eq!(drain.reserve_update("two"), UpdateReservation::Busy);
        assert_eq!(drain.fence_update("one"), UpdateReservation::Started);
        assert!(drain.reserve_work(None).is_none());
        assert!(!drain.seal_update("one"));
        drain.release_update("one");
        assert!(drain.is_accepted("one"));
        assert!(drain.reserve_work(None).is_some());
        assert_eq!(drain.accept_update("two", "other"), UpdateReservation::Busy);
        drop(work);
        // The next attempt fences and seals once work settled.
        assert_eq!(drain.fence_update("one"), UpdateReservation::Started);
        assert!(drain.seal_update("one"));
        assert!(drain.reserve_control().is_none());
        drain.finish_update("one");
        assert!(!drain.is_accepted("one"));
        // A finished update can never fence again.
        assert_eq!(drain.fence_update("one"), UpdateReservation::Busy);
        assert!(drain.reserve_control().is_some());
        assert_eq!(
            drain.accept_update("two", "enrollment"),
            UpdateReservation::Started
        );
        drain.finish_update("two");
        drain.mark_unsettled("synthetic lost worker");
        assert_eq!(
            drain.accept_update("three", "enrollment"),
            UpdateReservation::Unavailable
        );
    }

    #[test]
    fn the_requester_of_a_waiting_update_replaces_it_with_a_new_operation() {
        let drain = Arc::new(UpdateDrain::default());
        assert_eq!(drain.accept_update("lost", "a"), UpdateReservation::Started);
        // Another enrollment of the same process is postponed.
        assert_eq!(drain.accept_update("other", "b"), UpdateReservation::Busy);
        // The same enrollment asking again replaces its unheard update.
        assert_eq!(
            drain.accept_update("again", "a"),
            UpdateReservation::Started
        );
        assert!(!drain.is_accepted("lost"));
        assert!(drain.is_accepted("again"));
        // The replaced update's next attempt finds itself no longer accepted.
        assert_eq!(drain.fence_update("lost"), UpdateReservation::Busy);
        assert_eq!(drain.accept_update("other", "b"), UpdateReservation::Busy);
        // An idle attempt in progress is never replaced, not even by its requester.
        assert_eq!(drain.fence_update("again"), UpdateReservation::Started);
        assert_eq!(drain.accept_update("third", "a"), UpdateReservation::Busy);
        assert!(drain.seal_update("again"));
        assert_eq!(drain.accept_update("third", "a"), UpdateReservation::Busy);
        drain.finish_update("again");
        // Once finished, anyone may start one.
        assert_eq!(
            drain.accept_update("other", "b"),
            UpdateReservation::Started
        );
        // A recovery fault keeps the waiting update rather than replacing it.
        let fault = drain.mark_unsettled("synthetic lost worker");
        assert_eq!(
            drain.accept_update("later", "b"),
            UpdateReservation::Unavailable
        );
        assert!(drain.is_accepted("other"));
        fault.resolve();
    }

    #[test]
    fn upload_lifetime_is_distinct_from_rpc_and_survives_reconnect() {
        let drain = Arc::new(UpdateDrain::default());
        let identity = UploadIdentity {
            connection: "one".into(),
            operation: "fsw-one".into(),
            epoch: 7,
        };
        let begin = drain.reserve_work(Some(identity.clone())).unwrap();
        let upload = begin.retain_upload();
        drop(begin);
        assert_eq!(
            drain.snapshot().unwrap(),
            Snapshot {
                routed: 0,
                handover: 0,
                uploads: 1
            }
        );
        assert_eq!(drain.reserve_update("one"), UpdateReservation::Started);
        let continuation = drain.reserve_work(Some(identity.clone())).unwrap();
        let mut other = identity.clone();
        other.connection = "another-connection".into();
        assert!(drain.reserve_work(Some(other)).is_none());
        let mut newer = identity.clone();
        newer.epoch += 1;
        assert!(drain.reserve_work(Some(newer)).is_none());
        assert!(drain.reserve_work(None).is_none());
        drop(continuation);
        // Dropping generation-bound replies does not destroy the transaction.
        assert_eq!(drain.snapshot().unwrap().uploads, 1);
        drop(upload);
        assert_eq!(
            drain.snapshot().unwrap(),
            Snapshot {
                routed: 0,
                handover: 0,
                uploads: 0
            }
        );
    }

    #[tokio::test]
    async fn cancellation_of_unpolled_or_timed_out_rpc_releases_reservation() {
        let drain = Arc::new(UpdateDrain::default());
        let work = drain.reserve_work(None).unwrap();
        let mut tasks = tokio::task::JoinSet::new();
        tasks.spawn(async move {
            let _work = work;
            std::future::pending::<()>().await;
        });
        tasks.shutdown().await;
        assert_eq!(drain.snapshot().unwrap().routed, 0);
        let work = drain.reserve_work(None).unwrap();
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(1), async move {
                let _work = work;
                std::future::pending::<()>().await;
            })
            .await
            .is_err()
        );
        assert_eq!(drain.snapshot().unwrap().routed, 0);
    }
}
