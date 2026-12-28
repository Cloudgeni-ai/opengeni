//! What the host knows of the commands each sandbox's guest runs
//! ([`crate::Input::Commands`]), and when a sandbox counts as idle for
//! memory pressure with it (ADR 4).
//!
//! A command may use neither processor nor traffic, as a long poll or a
//! test waiting on a reply, so nothing the host measures shows it. The host
//! agent asks the guests ahead of time, and a sandbox known to run one is
//! in use: pressure never picks it, so nothing it holds is counted on its
//! way back, and no step of its own gives way. The host's rules for
//! sandboxes in use (ADR 24) hold it back instead, as they do any other.
//!
//! A command starts only through a request that counts as activity. So an
//! answer that none runs stands until the next activity, and after that
//! activity the sandbox is in use until its guest answered again, however
//! late that answer is.

use core::time::Duration;

use super::Host;
use crate::ids::SandboxId;
use crate::level::{Level, Step};
use crate::sandbox::Sandbox;
use crate::time::At;

/// What a sandbox's guest last said of the commands it runs that keep it
/// awake (ADR 3).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum KnownCommands {
    /// It said nothing yet since it last started running: on a host that
    /// asks ([`crate::HostPolicy::asks_commands`]) it may run one.
    #[default]
    Unasked,
    /// It runs at least one.
    Running,
    /// It ran none that started by `as_of`.
    Idle {
        /// What started later, it may not have counted.
        as_of: At,
    },
    /// It does not say: a guest that does not know the question, or one
    /// that failed to answer too often. Only its activity counts.
    Untold,
}

/// When a sandbox that nobody holds counts as idle.
#[derive(Clone, Copy, Debug)]
pub(crate) struct IdleRule {
    /// Once its last activity is this long ago (see
    /// [`crate::Admission::busy_grace`]).
    pub grace: Duration,
    /// Whether the host asks its guests what they run (see
    /// [`crate::HostPolicy::asks_commands`]).
    pub asks: bool,
}

impl IdleRule {
    /// Whether `slot` is quiet: active no more, and running no command as
    /// far as the host knows. A sandbox that does not run, as one asleep on
    /// request with a command in it, does nothing.
    pub fn quiet(self, slot: &Sandbox, now: At) -> bool {
        now.saturating_since(slot.last_activity) >= self.grace
            && !(slot.state.level == Level::Running && self.may_run_commands(slot))
    }

    fn may_run_commands(self, slot: &Sandbox) -> bool {
        match slot.commands {
            KnownCommands::Unasked => self.asks,
            KnownCommands::Running => true,
            KnownCommands::Idle { as_of } => as_of < slot.last_activity,
            KnownCommands::Untold => false,
        }
    }
}

impl Sandbox {
    /// Whether it runs a command, as far as its guest said.
    pub fn runs_command(&self) -> bool {
        self.state.level == Level::Running && self.commands == KnownCommands::Running
    }
}

impl Host {
    pub(super) fn idle_rule(&self) -> IdleRule {
        IdleRule {
            grace: self
                .policy
                .admission
                .map_or(Duration::ZERO, |admission| admission.busy_grace),
            asks: self.policy.asks_commands,
        }
    }

    /// Takes in [`crate::Input::Commands`].
    pub(super) fn commands(&mut self, now: At, id: SandboxId, known: KnownCommands) {
        let Some(slot) = self.sandboxes.get_mut(&id).filter(|slot| {
            slot.state.level == Level::Running
                && slot
                    .in_flight
                    .is_none_or(|flight| flight.step == Step::Checkpoint)
        }) else {
            return;
        };
        let before = std::mem::replace(&mut slot.commands, known);
        // A command is use while it runs, and until it ended.
        if KnownCommands::Running == known || KnownCommands::Running == before {
            slot.touch(now);
        }
        if known == KnownCommands::Running && slot.floor != Level::Running {
            // Pressure chose it before it was known to run one, and has not
            // begun yet: it chooses again.
            self.pending_relief = self.pending_relief.saturating_sub(slot.floor_relief);
            slot.floor = Level::Running;
            slot.floor_relief = 0;
        }
        self.mark(id);
    }
}
