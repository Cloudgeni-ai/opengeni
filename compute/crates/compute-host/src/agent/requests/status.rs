//! What the agent reports of itself and each sandbox.

use compute_core::{Level, SandboxId, Step};
use compute_engine::Engine;

use crate::protocol::{
    BlockedSandbox, CapacityStatus, CpuStatus, DiskStatus, FailedStep, HostStatus, Id,
    MemoryStatus, SandboxStatus, step_name,
};
use crate::store::{OwnerEpoch, Store};

use crate::agent::{HostAgent, Slot};

impl<E: Engine, S: Store> HostAgent<E, S> {
    pub(in crate::agent) fn status(&self) -> HostStatus {
        let mut sandboxes: Vec<SandboxStatus> = self
            .slots
            .iter()
            .filter_map(|(id, slot)| self.sandbox_status(*id, slot))
            .collect();
        sandboxes.sort_by_key(|sandbox| sandbox.id);
        let holding = sandboxes
            .iter()
            .filter(|sandbox| sandbox.held_commands.is_some_and(|held| held > 0));
        let paused_holding_commands = u32::try_from(holding.clone().count()).unwrap_or(u32::MAX);
        let paused_holding_memory = holding
            .filter_map(|sandbox| self.core.sandbox(sandbox.id.0))
            .map(|view| view.request)
            .fold(0, u64::saturating_add);
        let steps = Step::ALL
            .iter()
            .map(|step| {
                let mut stats = self.stats[step.index()];
                stats.in_flight = self.core.in_flight(*step);
                (step_name(*step).to_owned(), stats)
            })
            .collect();
        #[cfg(target_os = "linux")]
        let store_stalled_ms = self
            .fetcher
            .as_ref()
            .and_then(|fetcher| fetcher.stalled_for())
            .map(|stalled| u64::try_from(stalled.as_millis()).unwrap_or(u64::MAX));
        #[cfg(not(target_os = "linux"))]
        let store_stalled_ms = None;
        HostStatus {
            sandboxes,
            steps,
            available_memory: self.available_memory,
            reclaimable_memory: self.core.reclaimable_memory(self.now()),
            blocked: self
                .blocked
                .iter()
                .map(|(id, problem)| BlockedSandbox {
                    id: Id(*id),
                    problem: problem.clone(),
                    frozen_owner_epoch: self.frozen_owner(*id).map(|owner| owner.0),
                })
                .collect(),
            capacity: self.core.capacity().map(|capacity| CapacityStatus {
                total: capacity.budget,
                reserved: capacity.reserved,
                occupied: capacity.occupied,
                free: capacity.free(),
                awake: capacity.awake,
            }),
            cpu: self.core.cpu_capacity().map(|cpu| CpuStatus {
                total: cpu.budget,
                reserved: cpu.reserved,
                free: cpu.free(),
                vcpus: cpu.vcpus,
            }),
            disk: self.core.disk().map(|disk| {
                let free = disk.free();
                DiskStatus {
                    available: disk.available.bytes,
                    booked: disk.booked.bytes,
                    reserve: disk.reserve.bytes,
                    free: free.bytes,
                    reclaimable: self.core.reclaimable_disk(self.now()),
                    inodes_available: disk.available.inodes,
                    inodes_booked: disk.booked.inodes,
                    inodes_free: free.inodes,
                }
            }),
            templates: {
                let mut templates = self
                    .warm
                    .as_ref()
                    .map(|warm| warm.pool.status())
                    .unwrap_or_default();
                self.ready.status(&mut templates, &self.ready_usage());
                templates
            },
            store_stalled_ms,
            unseen_activity: self.unseen_activity,
            paused_holding_commands,
            paused_holding_memory,
            about: self.about.clone(),
        }
    }
    /// One sandbox's state, as status reports it.
    fn sandbox_status(&self, id: SandboxId, slot: &Slot<E::Vm>) -> Option<SandboxStatus> {
        let view = self.core.sandbox(id)?;
        let record = self.records.get(Id(id));
        Some(SandboxStatus {
            id: Id(id),
            generation: record.as_ref().map_or(0, |record| record.generation),
            owner_epoch: record
                .as_ref()
                .map_or(OwnerEpoch::FIRST.0, |record| record.owner_epoch),
            revision: record.as_ref().map_or(0, |record| record.revision),
            level: view.state.level.into(),
            durability: view.state.durability.into(),
            backed_up_ms: record.as_ref().and_then(|record| record.backed_up_ms),
            memory_saved: view.state.keeps_programs(),
            step: view.step.map(|step| step_name(step).to_owned()),
            holds: view.holds,
            launches: slot.launches,
            resident_bytes: slot
                .vm
                .as_ref()
                .and_then(|live| self.engine.resident_bytes(&live.vm).ok()),
            unsavable: view.unsavable,
            broken: view.broken,
            waiting_for_room: self.core.room_needed(id),
            paused_for_memory: view.paused_for_memory,
            balloon_bytes: (view.balloon > 0).then_some(view.balloon),
            memory: slot
                .vm
                .as_ref()
                .and_then(|live| self.engine.memory_stats(&live.vm).ok())
                .map(memory_status),
            failed_step: slot.failed.as_ref().map(|(step, error)| FailedStep {
                step: step_name(*step).to_owned(),
                error: error.clone(),
            }),
            // Told only while the VM the pause left stays asleep in RAM.
            held_commands: matches!(view.state.level, Level::Paused | Level::Compressed)
                .then(|| record.as_ref().and_then(|record| record.held_commands))
                .flatten(),
        })
    }
}

/// What the API reports of a VM cgroup's memory counters.
fn memory_status(stats: compute_engine::MemoryStats) -> MemoryStatus {
    MemoryStatus::new(stats.zswpout, stats.zswpin, stats.pressure_some_avg10)
}
