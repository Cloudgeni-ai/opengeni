//! Saving every VM before the machine goes down (ADR 50).
//!
//! A planned shutdown or restart of the machine ends every VM process on
//! it. A sandbox whose memory was saved nowhere then loses its programs,
//! and whatever its guest had not yet written to its disk. So an agent
//! asked to stop while its machine is going down first puts every
//! sandbox that has a VM to [`Level::Saved`] through the ordinary sleep
//! request ([`HostAgent::sleep`]), with its programs kept and the same
//! disk rules as any request; after the boot each one wakes from its
//! memory image. Wakes are refused from then on, since one would undo a
//! save, and the holds that keep sandboxes awake are let go.
//!
//! [`Handle::save_before_going_down`] drives it within a budget: the
//! smallest saves first, no more at once than the host's save limit, so
//! the core starts each as it is asked and the order is this one; see the
//! ADR for why. What is not saved by then is left as it is, and the
//! stop goes on.

use std::collections::{BTreeMap, VecDeque};
use std::time::Duration;

use compute_core::{Input, Level, Step};
use compute_engine::Engine;
use tokio::sync::oneshot;
use tokio::time::{Instant, sleep, timeout_at};

use super::{Command, Handle, HostAgent, HostError, Reply};
use crate::protocol::{HostStatus, Id, LevelName, SandboxStatus, step_name};
use crate::store::Store;

/// Whether the agent takes wakes: until its machine goes down.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum Wakes {
    #[default]
    Taken,
    /// The machine goes down: wakes are refused, since one would undo a
    /// save.
    Refused,
}

/// How often the driver looks at how the saves are going.
const LOOK_EVERY: Duration = Duration::from_millis(50);

/// What the agent is asked as its machine goes down.
#[derive(Debug)]
pub(super) enum Ask {
    /// Refuse wakes from now on, let go of every hold, and answer which
    /// sandboxes have a VM, smallest save first.
    Begin { reply: oneshot::Sender<Plan> },
    /// Put sandbox `id` to [`Level::Saved`] at least, its programs kept.
    Save { id: Id, reply: Reply<()> },
}

impl Ask {
    /// Answers it with `error` instead of carrying it out.
    pub(super) fn refuse(self, error: HostError) {
        match self {
            // Dropped: the driver then saves nothing.
            Self::Begin { .. } => {}
            Self::Save { reply, .. } => {
                let _ = reply.send(Err(error));
            }
        }
    }
}

/// The sandboxes to save, and how many saves may run at once.
#[derive(Debug)]
pub(super) struct Plan {
    /// Every sandbox with a VM, or a wake under way that will give it
    /// one, the smallest save first.
    sandboxes: Vec<Id>,
    /// The host's limit on saves at once.
    at_once: usize,
}

/// How saving before the machine went down ended, counted over the
/// sandboxes that had a VM when it began.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct GoingDownSaves {
    /// Saved with their memory: they wake with their programs.
    pub saved: usize,
    /// Still with their VM when the budget ran out: the machine's going
    /// down ends them as before.
    pub left: usize,
    /// Not saved for a reason the budget would not have changed: no room
    /// on disk, a VM that cannot be saved, a step that failed, or a VM
    /// that ended without its memory.
    pub failed: usize,
    /// How long it took.
    pub took: Duration,
}

/// Whether `command` would wake a sandbox, or keep one awake: refused
/// while the machine goes down, since it would undo a save.
pub(super) fn wakes(command: &Command) -> bool {
    match command {
        Command::Touch { .. } | Command::Acquire { .. } | Command::Hold { .. } => true,
        Command::Traced(_, command) | Command::Owned { command, .. } => wakes(command),
        _ => false,
    }
}

impl Handle {
    /// Saves every sandbox that has a VM, as the machine goes down, and
    /// returns within `within`, whatever is left; see the module's
    /// documentation. Wakes are refused from the moment it starts, until
    /// the agent stops.
    pub async fn save_before_going_down(&self, within: Duration) -> GoingDownSaves {
        let began = Instant::now();
        if within.is_zero() {
            return GoingDownSaves::default();
        }
        let deadline = began + within;
        let asked = timeout_at(
            deadline,
            self.ask(|reply| Command::GoingDown(Ask::Begin { reply })),
        );
        let Ok(Ok(plan)) = asked.await else {
            tracing::warn!("the agent did not say which sandboxes to save");
            return GoingDownSaves {
                took: began.elapsed(),
                ..GoingDownSaves::default()
            };
        };
        let mut saving = Saving::new(plan);
        let mut status = None;
        loop {
            if !saving.ask_more(self, deadline).await {
                break;
            }
            let Ok(Ok(now)) = timeout_at(deadline, self.status()).await else {
                break;
            };
            saving.look(&now);
            status = Some(now);
            if saving.done() || Instant::now() >= deadline {
                break;
            }
            if timeout_at(deadline, sleep(LOOK_EVERY)).await.is_err() {
                break;
            }
        }
        let mut saves = saving.count(status.as_ref());
        saves.took = began.elapsed();
        saves
    }
}

/// The driver's view of the saves: queued, asked and refused.
struct Saving {
    /// Not asked yet, the smallest save first.
    queued: VecDeque<Id>,
    /// Asked, and not yet seen saved or failed.
    asked: Vec<Id>,
    /// Every sandbox of the plan.
    all: Vec<Id>,
    /// Those whose save was refused, with why.
    refused: BTreeMap<Id, String>,
    at_once: usize,
}

impl Saving {
    fn new(plan: Plan) -> Self {
        Self {
            queued: plan.sandboxes.iter().copied().collect(),
            asked: Vec::new(),
            all: plan.sandboxes,
            refused: BTreeMap::new(),
            at_once: plan.at_once.max(1),
        }
    }

    /// Asks for saves until as many run as may at once; false once the
    /// deadline passed while asking.
    async fn ask_more(&mut self, handle: &Handle, deadline: Instant) -> bool {
        while self.asked.len() < self.at_once {
            let Some(id) = self.queued.pop_front() else {
                break;
            };
            let asked = timeout_at(
                deadline,
                handle.ask(|reply| Command::GoingDown(Ask::Save { id, reply })),
            )
            .await;
            match asked {
                Ok(Ok(Ok(()))) => self.asked.push(id),
                // Removed meanwhile: nothing to save.
                Ok(Ok(Err(HostError::NotFound(_) | HostError::Removed(_)))) => {}
                Ok(Ok(Err(error)) | Err(error)) => {
                    self.refused.insert(id, error.to_string());
                }
                Err(_) => {
                    // Asked, but not answered in time: whatever it did is
                    // counted from its state.
                    self.asked.push(id);
                    return false;
                }
            }
        }
        true
    }

    /// Takes the asked sandboxes `status` shows saved, gone or failed off
    /// the list, making room for the next.
    fn look(&mut self, status: &HostStatus) {
        self.asked
            .retain(|id| find(status, *id).is_some_and(|sandbox| !settled(sandbox)));
    }

    fn done(&self) -> bool {
        self.queued.is_empty() && self.asked.is_empty()
    }

    /// How each sandbox of the plan ended as `status` last showed it,
    /// logging each not saved.
    fn count(&self, status: Option<&HostStatus>) -> GoingDownSaves {
        let mut saves = GoingDownSaves::default();
        for id in &self.all {
            let sandbox = status.and_then(|status| find(status, *id));
            let (outcome, why) = match (self.refused.get(id), sandbox) {
                (Some(why), _) => (Outcome::Failed, why.clone()),
                // Removed meanwhile.
                (None, None) if status.is_some() => continue,
                (None, None) => (Outcome::Left, "never seen".to_owned()),
                (None, Some(sandbox)) => outcome(sandbox, self.queued.contains(id)),
            };
            match outcome {
                Outcome::Saved => saves.saved += 1,
                Outcome::Left => {
                    saves.left += 1;
                    tracing::warn!(%id, why, "left unsaved as the machine goes down");
                }
                Outcome::Failed => {
                    saves.failed += 1;
                    tracing::warn!(%id, why, "could not save before the machine goes down");
                }
            }
        }
        saves
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Outcome {
    Saved,
    Left,
    Failed,
}

fn find(status: &HostStatus, id: Id) -> Option<&SandboxStatus> {
    status.sandboxes.iter().find(|sandbox| sandbox.id == id)
}

/// Whether `level` has no VM process.
fn without_vm(level: LevelName) -> bool {
    matches!(
        level,
        LevelName::Saved | LevelName::Archived | LevelName::Remote
    )
}

/// The last failed step that puts it down to saved, if it is one.
fn failed_save(sandbox: &SandboxStatus) -> Option<&str> {
    let failed = sandbox.failed_step.as_ref()?;
    [Step::Pause, Step::Save, Step::Drop]
        .iter()
        .any(|step| step_name(*step) == failed.step)
        .then_some(failed.error.as_str())
}

/// Whether an asked sandbox needs no more watching: saved, ended, broken
/// or failing. One whose step failed is retried by the core all the same,
/// and counts as saved if it gets there in time.
fn settled(sandbox: &SandboxStatus) -> bool {
    (without_vm(sandbox.level) && sandbox.step.is_none())
        || sandbox.broken
        || failed_save(sandbox).is_some()
}

/// How `sandbox` ended, and why when it was not saved; `queued` if it was
/// never asked.
fn outcome(sandbox: &SandboxStatus, queued: bool) -> (Outcome, String) {
    if without_vm(sandbox.level) {
        return if sandbox.memory_saved {
            (Outcome::Saved, String::new())
        } else {
            (
                Outcome::Failed,
                "its VM ended without its memory saved".to_owned(),
            )
        };
    }
    if sandbox.broken {
        return (Outcome::Failed, "it is broken".to_owned());
    }
    if let Some(error) = failed_save(sandbox) {
        return (Outcome::Failed, error.to_owned());
    }
    let why = if queued {
        "the budget ran out before its save began"
    } else {
        "the budget ran out during its save"
    };
    (Outcome::Left, why.to_owned())
}

impl<E: Engine, S: Store> HostAgent<E, S> {
    /// Carries out `command`, unless it would wake a sandbox, or keep one
    /// awake, while the machine goes down.
    pub(super) fn on_request(&mut self, command: Command) {
        if self.wakes == Wakes::Refused && wakes(&command) {
            command.refuse(HostError::Stopped);
        } else {
            self.on_command(command);
        }
    }

    pub(super) fn on_going_down(&mut self, ask: Ask) {
        match ask {
            Ask::Begin { reply } => {
                let plan = self.begin_going_down();
                let _ = reply.send(plan);
            }
            Ask::Save { id, reply } => self.save_for_going_down(id, reply),
        }
    }

    /// Refuses wakes from now on, lets go of every hold and wake asked,
    /// and plans the saves: every sandbox with a VM or a wake under way,
    /// but a broken one, ordered by what its save writes.
    fn begin_going_down(&mut self) -> Plan {
        self.wakes = Wakes::Refused;
        let ids: Vec<_> = self.core.sandbox_ids().collect();
        let mut sandboxes = Vec::new();
        for key in ids {
            let Some(view) = self.core.sandbox(key) else {
                continue;
            };
            let vm = view.state.level.has_process() || view.step.is_some_and(Step::wakes);
            if !vm || view.broken {
                continue;
            }
            if view.wants_awake {
                if let Some(slot) = self.slots.get_mut(&key) {
                    for waiter in slot.waiters.drain(..) {
                        let _ = waiter.reply.send(Err(HostError::Stopped));
                    }
                }
                self.input(Input::LetGo { sandbox: key });
            }
            sandboxes.push((self.save_writes(Id(key)), Id(key)));
        }
        sandboxes.sort_unstable();
        Plan {
            sandboxes: sandboxes.into_iter().map(|(_, id)| id).collect(),
            at_once: usize::try_from(self.core.limit(Step::Save)).unwrap_or(usize::MAX),
        }
    }

    /// About what saving sandbox `id` writes, to order the saves by: none
    /// for one whose paused VM is saved already, which only ends;
    /// otherwise what its VM holds of memory, which is what its image
    /// holds, or its whole memory where that cannot be read or a part of
    /// it is compressed.
    fn save_writes(&self, id: Id) -> u64 {
        let Some(slot) = self.slots.get(&id.0) else {
            return u64::MAX;
        };
        let whole = u64::from(slot.spec.memory_mib) << 20;
        let Some(view) = self.core.sandbox(id.0) else {
            return whole;
        };
        if view.state.level.has_process() && view.state.memory_saved {
            return 0;
        }
        if view.state.level == Level::Compressed {
            return whole;
        }
        slot.vm
            .as_ref()
            .and_then(|live| self.engine.resident_bytes(&live.vm).ok())
            .map_or(whole, |held| held.min(whole))
    }

    /// Asks sandbox `id` to sleep to [`Level::Saved`] at least, its
    /// programs kept, as any sleep request is asked, and keeps any deeper
    /// request already made. One being handed off is on its way already.
    fn save_for_going_down(&mut self, id: Id, reply: Reply<()>) {
        if self.handing_off.contains_key(&id.0) {
            let _ = reply.send(Ok(()));
            return;
        }
        let level = self
            .core
            .sandbox(id.0)
            .map_or(Level::Saved, |view| view.requested.max(Level::Saved));
        self.sleep(id, None, level, reply);
    }
}
