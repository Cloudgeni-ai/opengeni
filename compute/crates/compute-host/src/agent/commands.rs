//! Asking running guests which commands they run, ahead of memory pressure.
//!
//! A quiet command (a long poll, a test waiting on a reply) shows in no
//! reading, so the core is told of it (see [`Input::Commands`]) and counts
//! its sandbox as in use, before memory pressure looks for idle ones.
//! Asked only then, it would be too late: what the sandbox holds would
//! already count as on its way back (ADR 4).
//!
//! So on a host with a restore notice port the agent asks each running
//! guest that nobody holds and that has been quiet for
//! [`CommandAsks::quiet`], every [`CommandAsks::every`], how many commands
//! keep it awake (see [`crate::restore_notice::ask_commands`]). It goes by
//! the VM process, not by who holds the VM, so a sandbox under a checkpoint
//! or still filled from object storage is asked too. A busy or held sandbox
//! is in use without asking, and costs nothing.
//!
//! A guest registers a command a moment after the request that starts it
//! (its agent writes what it runs once a second). So an answer speaks only
//! for what was there `quiet` before it was asked; the core keeps a sandbox
//! used later than that in use until the next one.
//!
//! A guest that is slow, or cannot be reached, keeps what it last said for
//! [`CommandAsks::misses`] asks in a row, then counts by its activity
//! alone, so a hung helper cannot hold host memory for good. A guest that
//! closes the connection unanswered, and never answered before, does not
//! know the question (one of an earlier release): it counts by its activity
//! at once.

use std::io::ErrorKind;

use compute_core::{Input, KnownCommands, Outcome, SandboxView, Step};
use compute_engine::Engine;
use tokio::time::Instant;

use crate::observe::{Cause, CommandsRun, EndedBy};
use crate::protocol::Id;
use crate::restore_notice::{Commands, REACH_LIMIT, ask_commands};
use crate::store::Store;

use super::{Event, HostAgent};

/// The asks of one VM process's guest.
#[derive(Debug)]
pub(super) struct Asks {
    /// The VM process asked.
    incarnation: u64,
    /// Whether it ever answered.
    answered: bool,
    /// Asks in a row it did not answer.
    misses: u32,
    /// When the next one is due.
    next: Instant,
    /// Whether one is under way.
    pending: bool,
}

/// What VM process `incarnation` of `id`'s guest answered.
#[derive(Debug)]
pub(super) struct Told {
    pub id: Id,
    pub incarnation: u64,
    /// What the answer speaks for: the commands started by then.
    pub as_of: compute_core::At,
    pub commands: Commands,
}

/// Whether a guest that never answered and failed so does not know the
/// question: it took the connection, and closed it or said something else.
fn unknown_question(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        ErrorKind::UnexpectedEof
            | ErrorKind::ConnectionReset
            | ErrorKind::BrokenPipe
            | ErrorKind::InvalidData
    )
}

/// What `view` says of the commands its guest runs, or ran as it slept.
pub(super) fn commands_run(view: &SandboxView) -> CommandsRun {
    match view.commands {
        KnownCommands::Running => CommandsRun::Running,
        KnownCommands::Idle { as_of } if as_of >= view.last_activity => CommandsRun::None,
        _ => CommandsRun::Unknown,
    }
}

impl<E: Engine, S: Store> HostAgent<E, S> {
    /// Asks the guests that are due (see the module documentation).
    pub(super) fn ask_guests(&mut self) {
        let Some(port) = self.restore_notice_port else {
            return;
        };
        if !self.may_act() {
            return;
        }
        let (at, now) = (self.now(), Instant::now());
        let rule = self.command_asks;
        for (id, slot) in &mut self.slots {
            let Some(incarnation) = slot.incarnation.filter(|_| !slot.destroy) else {
                continue;
            };
            let due = self.core.sandbox(*id).is_some_and(|view| {
                view.runs()
                    && !view.wants_awake
                    && at.saturating_since(view.last_activity) >= rule.quiet
            });
            if !due {
                continue;
            }
            let asks = match &mut slot.commands {
                Some(asks) if asks.incarnation == incarnation => asks,
                other => other.insert(Asks {
                    incarnation,
                    answered: false,
                    misses: 0,
                    next: now,
                    pending: false,
                }),
            };
            if asks.pending || now < asks.next {
                continue;
            }
            asks.pending = true;
            asks.next = now + rule.every;
            let as_of =
                compute_core::At::from_duration(at.since_origin().saturating_sub(rule.quiet));
            let (id, vsock) = (Id(*id), slot.spec.vsock_path());
            let events = self.events_tx.clone();
            tokio::spawn(async move {
                let commands = ask_commands(&vsock, port, REACH_LIMIT, rule.answer).await;
                let _ = events.send(Event::CommandsTold(Told {
                    id,
                    incarnation,
                    as_of,
                    commands,
                }));
            });
        }
    }

    /// A guest answered, or did not.
    pub(super) fn commands_told(&mut self, told: Told) {
        let id = told.id;
        let acting = self.may_act();
        // Asleep meanwhile, it could not answer.
        let runs = self.core.sandbox(id.0).is_some_and(|view| view.runs());
        let allowed = self.command_asks.misses;
        let Some(asks) = self
            .slots
            .get_mut(&id.0)
            .and_then(|slot| slot.commands.as_mut())
            .filter(|asks| asks.incarnation == told.incarnation)
        else {
            return;
        };
        asks.pending = false;
        let known = match told.commands {
            Commands::Running(count) => {
                asks.answered = true;
                asks.misses = 0;
                if count > 0 {
                    KnownCommands::Running
                } else {
                    KnownCommands::Idle { as_of: told.as_of }
                }
            }
            Commands::Unknown(error) if !asks.answered && unknown_question(&error) => {
                tracing::debug!(%id, %error, "guest does not say which commands it runs");
                KnownCommands::Untold
            }
            Commands::Unknown(error) | Commands::Unreached(error) => {
                if !(acting && runs) {
                    return;
                }
                asks.misses = asks.misses.saturating_add(1);
                if asks.misses < allowed {
                    tracing::debug!(%id, misses = asks.misses, %error, "guest did not say which commands it runs");
                    return;
                }
                if asks.misses == allowed {
                    tracing::warn!(
                        %id,
                        misses = asks.misses,
                        %error,
                        "guest did not say which commands it runs for several asks in a row; \
                         only its activity counts until it does"
                    );
                }
                KnownCommands::Untold
            }
        };
        self.input(Input::Commands {
            sandbox: id.0,
            known,
        });
    }

    /// Counts and logs a VM ended for host memory without its memory
    /// saved, by what ended it and whether a command is known to have run
    /// in it: with one, only the rule for sandboxes in use may.
    pub(super) fn count_ended(&self, id: Id, by: EndedBy, commands: CommandsRun) {
        self.observer.metrics().ended(by, commands);
        tracing::info!(
            %id,
            by = by.name(),
            commands = commands.name(),
            "VM ended for host memory without its memory saved"
        );
    }

    /// Which commands `id` ran as far as the core knows.
    pub(super) fn commands_of(&self, id: Id) -> CommandsRun {
        self.core
            .sandbox(id.0)
            .map_or(CommandsRun::Unknown, |view| commands_run(&view))
    }
}

/// Whether a step that ended a VM did so for memory pressure.
pub(super) fn ended_for_pressure(running: &super::steps::Running, outcome: Outcome) -> bool {
    running.step == Step::End && running.why.cause == Cause::Pressure && outcome == Outcome::Done
}
