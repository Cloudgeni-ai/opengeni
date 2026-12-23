//! A checkpoint takes no room from work that needs it: while one runs, what
//! it books besides its sandbox's own disk gives way to a wake or a create,
//! the newest first and no more than they need; and one that starves for it
//! keeps its own room from creates, one sandbox at a time, never from a
//! wake.

use std::time::Duration;

use compute_core::{
    Action, At, CacheId, CreateRoom, DiskPolicy, DiskSpace, Durability, GaveWay, HoldId, Host,
    HostPolicy, Input, Level, Notice, OpId, Outcome, Priority, SandboxId, Size, SleepPolicy,
    SleepRules, State, Step,
};

const GIB: u64 = 1 << 30;
/// Every disk's bound.
const DISK: u64 = 10 * GIB;
/// What a running disk here may still take. The rest of it a checkpoint
/// books again while its clone shares it.
const GROWS: u64 = 4 * GIB;
const EVERY: Duration = Duration::from_secs(600);

const SIZE: Size = Size {
    request: 0,
    limit: GIB,
    cpu: 0,
    vcpus: 0,
    save: 0,
    disk: DISK,
    fetch: 0,
};

/// Checkpointed, and never saved unasked, so it books its disk alone.
fn policy() -> SleepPolicy {
    SleepPolicy::new(SleepRules {
        checkpoint_every: Some(EVERY),
        ..SleepRules::NEVER
    })
    .unwrap()
}

fn space(bytes: u64) -> DiskSpace {
    DiskSpace { bytes, inodes: 0 }
}

struct Rig {
    host: Host,
    now: At,
}

impl Rig {
    /// A host with `running` sandboxes, numbered from 1 and never copied,
    /// and `free` bytes besides what they may still take.
    fn new(running: u64, free: u64) -> Self {
        let policy = HostPolicy {
            disk: Some(DiskPolicy {
                reserve: 0,
                reserve_inodes: 0,
            }),
            ..HostPolicy::default()
        };
        let mut rig = Self {
            host: Host::new(policy).unwrap(),
            now: At::ZERO,
        };
        rig.disk(1000 * GIB);
        for id in 1..=u128::from(running) {
            let actions = rig.add(id, GROWS);
            let (_, _, op) = started(&actions)[0];
            rig.finish(id, op, Outcome::Done);
            rig.grows(id, GROWS);
        }
        rig.disk(running * GROWS + free);
        rig
    }

    fn send(&mut self, input: Input) -> Vec<Action> {
        let mut out = Vec::new();
        self.host.handle(self.now, input, &mut out);
        out
    }

    fn at(&mut self, secs: u64) -> Vec<Action> {
        self.now = At::from_duration(Duration::from_secs(secs));
        self.send(Input::Tick)
    }

    /// Adds sandbox `id`, asleep with a disk that may still take `grows`,
    /// and wakes it.
    fn add(&mut self, id: u128, grows: u64) -> Vec<Action> {
        self.send(Input::Add {
            sandbox: SandboxId(id),
            state: State::new(Level::Archived, Durability::Remote, false),
            policy: policy(),
            size: SIZE,
            last_activity: self.now,
        });
        self.grows(id, grows);
        self.send(Input::Hold {
            sandbox: SandboxId(id),
            hold: HoldId(1),
            until: None,
            priority: Priority::Interactive,
        })
    }

    fn grows(&mut self, id: u128, bytes: u64) {
        self.send(Input::DiskGrowth {
            sandbox: SandboxId(id),
            bytes,
        });
    }

    fn disk(&mut self, bytes: u64) -> Vec<Action> {
        self.send(Input::Disk {
            available: DiskSpace {
                bytes,
                inodes: 10_000,
            },
        })
    }

    fn finish(&mut self, id: u128, op: OpId, outcome: Outcome) -> Vec<Action> {
        self.send(Input::Finished {
            sandbox: SandboxId(id),
            op,
            outcome,
            wrote: true,
        })
    }

    /// Whether a create that takes `bytes` of disk in all fits.
    fn create_room(&self, bytes: u64) -> CreateRoom {
        let size = Size { disk: 0, ..SIZE };
        let files = space(bytes);
        self.host
            .create_room(self.now, SandboxId(99), size, policy(), false, files)
    }

    fn wants(&mut self, bytes: u64) -> Vec<Action> {
        self.send(Input::Wants {
            key: SandboxId(99),
            disk: space(bytes),
            create: true,
        })
    }
}

fn started(actions: &[Action]) -> Vec<(u128, Step, OpId)> {
    let start = |action: &Action| match action {
        Action::Start { sandbox, op, step } => Some((sandbox.0, *step, *op)),
        _ => None,
    };
    actions.iter().filter_map(start).collect()
}

fn cancelled(actions: &[Action]) -> Vec<(u128, OpId)> {
    let cancel = |action: &Action| match action {
        Action::Cancel { sandbox, op } => Some((sandbox.0, *op)),
        _ => None,
    };
    actions.iter().filter_map(cancel).collect()
}

/// The late checkpoints told of: how overdue, how many gave way, and to
/// what.
fn late(actions: &[Action]) -> Vec<(u128, u64, u32, Option<GaveWay>)> {
    let late = |action: &Action| match action {
        Action::Notify {
            sandbox,
            notice:
                Notice::CheckpointLate {
                    overdue,
                    gave_way,
                    to,
                },
        } => Some((sandbox.0, overdue.as_secs(), *gave_way, *to)),
        _ => None,
    };
    actions.iter().filter_map(late).collect()
}

/// Two sandboxes whose checkpoints run, the second's the newest, and
/// `free` bytes left besides.
fn two_checkpoints(free: u64) -> (Rig, [OpId; 2]) {
    let mut rig = Rig::new(2, 2 * (DISK - GROWS) + free);
    let steps = started(&rig.at(600));
    assert_eq!(steps.len(), 2);
    assert!(steps.iter().all(|step| step.1 == Step::Checkpoint));
    let op = |id| steps.iter().find(|step| step.0 == id).unwrap().2;
    let ops = [op(1), op(2)];
    assert!(ops[0] < ops[1]);
    (rig, ops)
}

/// A wake short only of what checkpoints book ends the newest, and no
/// more than it needs; it starts once a reading after the clone went shows
/// the room.
#[test]
fn a_wake_ends_the_newest_checkpoint_and_starts_once_its_clone_is_gone() {
    let (mut rig, ops) = two_checkpoints(GIB);
    let actions = rig.add(3, 5 * GIB);
    assert_eq!(cancelled(&actions), [(2, ops[1])], "one covers it");
    assert_eq!(started(&actions), []);
    let refused = |action: &Action| {
        matches!(
            action,
            Action::Notify {
                sandbox: SandboxId(3),
                ..
            }
        )
    };
    assert!(!actions.iter().any(refused), "it waits");
    // A reading before the clone is gone lets nothing in.
    let actions = rig.disk(2 * GROWS + 2 * (DISK - GROWS) + GIB);
    assert_eq!(started(&actions), []);
    assert_eq!(cancelled(&actions), [], "nor does it end another");
    let actions = rig.finish(2, ops[1], Outcome::Cancelled);
    assert_eq!(started(&actions), [], "only a reading tells what went");
    let actions = rig.disk(2 * GROWS + 2 * (DISK - GROWS) + GIB);
    let steps: Vec<_> = started(&actions).iter().map(|s| (s.0, s.1)).collect();
    assert_eq!(steps, [(3, Step::Boot)]);
    assert_eq!(cancelled(&actions), [], "the first runs on");
}

/// What a clone holds alone by now is free too once it is gone.
#[test]
fn what_the_clone_holds_alone_counts_as_what_its_end_frees() {
    let (mut rig, ops) = two_checkpoints(0);
    // The guest wrote over 3 GiB since: the clone holds the old blocks.
    let read = 2 * GROWS + 2 * (DISK - GROWS) - 3 * GIB;
    rig.disk(read);
    rig.send(Input::LocalCopy {
        sandbox: SandboxId(2),
        disk: space(3 * GIB),
    });
    let actions = rig.add(3, 6 * GIB);
    assert_eq!(cancelled(&actions), [(2, ops[1])]);
    rig.finish(2, ops[1], Outcome::Cancelled);
    let actions = rig.disk(read + 3 * GIB);
    assert_eq!(started(&actions).len(), 1);
}

/// A create, or an image fetched for one, has checkpoints give way too.
#[test]
fn a_create_ends_the_newest_checkpoint_and_fits_once_its_clone_is_gone() {
    let (mut rig, ops) = two_checkpoints(GIB);
    assert!(matches!(
        rig.create_room(5 * GIB),
        CreateRoom::AwaitsReading(..)
    ));
    let actions = rig.wants(5 * GIB);
    assert_eq!(cancelled(&actions), [(2, ops[1])]);
    rig.finish(2, ops[1], Outcome::Cancelled);
    rig.disk(2 * GROWS + 2 * (DISK - GROWS) + GIB);
    assert_eq!(rig.create_room(5 * GIB), CreateRoom::Fits);
}

/// Checkpoints end only for what caches and idle copies do not cover.
#[test]
fn caches_go_before_a_checkpoint_does() {
    let (mut rig, _) = two_checkpoints(GIB);
    rig.send(Input::Cache {
        cache: CacheId(7),
        disk: space(4 * GIB),
        last_used: At::ZERO,
    });
    let actions = rig.add(3, 5 * GIB);
    assert_eq!(cancelled(&actions), []);
    let removes = |action: &Action| matches!(action, Action::RemoveCache { .. });
    assert!(actions.iter().any(removes));
}

/// A wake that not even every checkpoint's room would let in is refused,
/// and ends none.
#[test]
fn a_wake_nothing_can_make_room_for_ends_no_checkpoint() {
    let (mut rig, _) = two_checkpoints(0);
    // Its own booking is more than both free.
    let actions = rig.send(Input::Add {
        sandbox: SandboxId(3),
        state: State::new(Level::Archived, Durability::Remote, false),
        policy: policy(),
        size: Size {
            disk: 13 * GIB,
            ..SIZE
        },
        last_activity: rig.now,
    });
    assert_eq!(cancelled(&actions), []);
    let actions = rig.send(Input::Hold {
        sandbox: SandboxId(3),
        hold: HoldId(1),
        until: None,
        priority: Priority::Interactive,
    });
    assert_eq!(cancelled(&actions), []);
    let refused = |action: &Action| {
        matches!(
            action,
            Action::Notify {
                sandbox: SandboxId(3),
                notice: Notice::HostFull { .. }
            }
        )
    };
    assert!(actions.iter().any(refused));
}

/// Nothing is kept for a checkpoint that is only due. Once it has been due
/// as long again as its interval, its own room is kept from creates, and
/// from nothing else: a wake still takes it, and ends the checkpoint where
/// it runs.
#[test]
fn a_starving_checkpoint_keeps_its_room_from_creates_and_never_from_a_wake() {
    let mut rig = Rig::new(2, 5 * GIB);
    assert_eq!(started(&rig.at(600)), [], "6 GiB do not fit in 5");
    rig.at(1199);
    assert_eq!(rig.create_room(5 * GIB), CreateRoom::Fits);
    let actions = rig.at(1200);
    let mut told = late(&actions);
    told.sort_unstable_by_key(|late| late.0);
    assert_eq!(told, [(1, 600, 0, None), (2, 600, 0, None)]);
    assert!(matches!(rig.create_room(GIB), CreateRoom::Short(..)));
    // The room it lacks frees up, and a create cannot take it first.
    let actions = rig.disk(2 * GROWS + 7 * GIB);
    let checkpoint = started(&actions)[0];
    assert_eq!((checkpoint.0, checkpoint.1), (1, Step::Checkpoint));
    assert_eq!(rig.create_room(GIB), CreateRoom::Fits, "what is over");
    assert!(matches!(rig.create_room(2 * GIB), CreateRoom::Short(..)));
    assert_eq!(cancelled(&rig.wants(2 * GIB)), []);
    rig.wants(0);
    // A person's wake may.
    let actions = rig.add(3, 2 * GIB);
    assert_eq!(cancelled(&actions), [(1, checkpoint.2)]);
    assert_eq!(late(&actions), [(1, 600, 1, Some(GaveWay::Wake))]);
    rig.finish(1, checkpoint.2, Outcome::Cancelled);
    let actions = rig.disk(2 * GROWS + 7 * GIB);
    assert_eq!(started(&actions)[0].0, 3);
    assert_eq!(late(&rig.at(1300)), [], "told again only as it gives way");
}

/// The room of one starving checkpoint is kept at a time, the longest
/// due, and let go once it is done.
#[test]
fn room_is_kept_for_one_starving_checkpoint_at_a_time() {
    let mut rig = Rig::new(2, 5 * GIB);
    rig.at(1200);
    let actions = rig.disk(2 * GROWS + 6 * GIB + 3 * GIB);
    let first = started(&actions);
    assert_eq!(first.len(), 1, "3 GiB left do not hold the second");
    assert_eq!(rig.create_room(3 * GIB), CreateRoom::Fits);
    let actions = rig.finish(first[0].0, first[0].2, Outcome::Done);
    assert_eq!(started(&actions), []);
    let second = started(&rig.disk(2 * GROWS + 9 * GIB));
    assert_eq!(second.len(), 1);
    assert_ne!(second[0].0, first[0].0);
    rig.finish(second[0].0, second[0].2, Outcome::Done);
    rig.disk(2 * GROWS + 9 * GIB);
    assert_eq!(rig.create_room(9 * GIB), CreateRoom::Fits, "none is kept");
}

/// A checkpoint that no waiting could ever fit keeps nothing from anyone.
#[test]
fn a_checkpoint_that_can_never_fit_keeps_no_room() {
    let mut rig = Rig::new(1, 5 * GIB);
    rig.disk(DISK - GIB);
    rig.at(1200);
    assert_eq!(rig.create_room(5 * GIB), CreateRoom::Fits);
}

/// Work that waits for nothing ends no checkpoint, however short what a
/// guest writes meanwhile leaves the disk.
#[test]
fn a_short_disk_alone_ends_no_checkpoint() {
    let (mut rig, _) = two_checkpoints(0);
    let actions = rig.disk(2 * GROWS + DISK - GROWS);
    assert_eq!(cancelled(&actions), []);
}
