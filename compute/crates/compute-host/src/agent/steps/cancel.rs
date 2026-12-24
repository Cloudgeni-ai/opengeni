//! Ends a step early, as the core asks.

use std::sync::atomic::Ordering;

use compute_core::{OpId, Outcome};
use compute_engine::Engine;

use super::super::{Event, HostAgent};
use crate::protocol::Id;
use crate::step::After;
use crate::store::Store;

impl<E: Engine, S: Store> HostAgent<E, S> {
    /// Cancels the step `op` of sandbox `id` if it still runs; with
    /// `gives_way`, for the disk it frees (see
    /// [`compute_core::Action::Cancel`]).
    pub(super) fn cancel_step(&mut self, id: Id, op: OpId, gives_way: bool) {
        let Some(slot) = self.slots.get_mut(&id.0) else {
            return;
        };
        let Some(running) = slot.op.as_ref().filter(|running| running.op == op) else {
            return;
        };
        // First, so that a step that finds itself cancelled knows why.
        running.gives_way.store(gives_way, Ordering::Release);
        running.cancel.cancel();
        if slot.deferred.take().is_some() {
            // It never started, so nothing changed.
            let after = slot.vm.take().map_or(After::NoVm, After::Kept);
            let _ = self.events_tx.send(Event::StepDone {
                id,
                op,
                outcome: Outcome::Cancelled,
                after,
                report: Box::default(),
            });
        }
    }
}
