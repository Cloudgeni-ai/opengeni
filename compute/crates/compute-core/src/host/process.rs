//! A sandbox's VM process ending on its own ([`Input::Lost`]) or found
//! unable to be saved ([`Input::Unsavable`]).

#[cfg(doc)]
use super::Input;
use super::{Action, Host, Notice, state_notice};
use crate::ids::SandboxId;
use crate::level::Level;
use crate::sandbox::Health;

impl Host {
    pub(super) fn lost(&mut self, sandbox: SandboxId, out: &mut Vec<Action>) {
        let Some(slot) = self.sandboxes.get_mut(&sandbox) else {
            return;
        };
        if slot.in_flight.is_some() {
            slot.process_lost = true;
        } else if slot.state.level.has_process() {
            let (state, lost) = slot.state.without_process();
            slot.state = state;
            slot.renew();
            // Without its process it is as deep as a sleep asked of it may
            // have wanted, as after a sleep step that got it there.
            if !slot.wants_awake() && slot.state.level >= slot.requested {
                slot.requested = Level::Running;
            }
            // A restart ends its programs on purpose.
            if lost && slot.restart.is_none() {
                out.push(Action::Notify {
                    sandbox,
                    notice: Notice::MemoryLost,
                });
            }
            out.push(state_notice(sandbox, slot));
        }
        if let Some(restart) = &mut slot.restart {
            restart.ending = false;
        }
        self.mark(sandbox);
    }

    /// Takes in [`Input::Unsavable`], for a sandbox whose VM process runs.
    pub(super) fn unsavable_if_running(&mut self, sandbox: SandboxId, out: &mut Vec<Action>) {
        if self
            .sandboxes
            .get(&sandbox)
            .is_some_and(|slot| slot.state.level.has_process())
        {
            self.unsavable(sandbox, out);
        }
    }

    /// Stops counting on a copy of `sandbox`'s VM process: a floor or a
    /// request that only a saved copy could meet is given up, since its
    /// process cannot end without losing its programs.
    pub(super) fn unsavable(&mut self, sandbox: SandboxId, out: &mut Vec<Action>) {
        let Some(slot) = self.sandboxes.get_mut(&sandbox) else {
            return;
        };
        match slot.health {
            Health::Broken | Health::Unsavable => {}
            Health::Sound => {
                slot.health = Health::Unsavable;
                out.push(Action::Notify {
                    sandbox,
                    notice: Notice::Unsavable,
                });
            }
        }
        if slot.cannot_save() {
            if slot.floor >= Level::Saved {
                self.pending_relief = self.pending_relief.saturating_sub(slot.floor_relief);
                slot.floor = Level::Running;
                slot.floor_relief = 0;
            }
            if slot.requested >= Level::Saved {
                slot.requested = Level::Running;
            }
        }
        self.mark(sandbox);
    }
}
