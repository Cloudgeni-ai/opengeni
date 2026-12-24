//! A checkpoint takes no room from work that needs it: while one runs, what
//! it books besides its sandbox's own disk gives way to a wake or a create,
//! the newest first and no more than they need; and one that starves for it
//! keeps its own room from creates, one sandbox at a time, and from wakes
//! only after three intervals without a new copy.

use std::time::Duration;

use compute_core::{
    Action, At, CacheId, CreateRoom, DiskPolicy, DiskSpace, Durability, Failure, GaveWay, HoldId,
    Host, HostPolicy, Input, Level, Notice, OpId, Outcome, Priority, Resource, SandboxId, Size,
    SleepPolicy, SleepRules, State, Step,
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
    /// A host with `running` sandboxes, numbered from 1 and copied
    /// at the start, and `free` bytes besides what they may still take.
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
        let copied = State::new(Level::Archived, Durability::Remote, false);
        self.add_as(id, copied, grows)
    }

    /// As [`Self::add`], asleep in `state`.
    fn add_as(&mut self, id: u128, state: State, grows: u64) -> Vec<Action> {
        let mut actions = self.send(Input::Add {
            sandbox: SandboxId(id),
            state,
            policy: policy(),
            size: SIZE,
            last_activity: self.now,
        });
        self.grows(id, grows);
        actions.extend(self.send(Input::Hold {
            sandbox: SandboxId(id),
            hold: HoldId(1),
            until: None,
            priority: Priority::Interactive,
        }));
        actions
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
        Action::Cancel { sandbox, op, .. } => Some((sandbox.0, *op)),
        _ => None,
    };
    actions.iter().filter_map(cancel).collect()
}

/// Whether all it cancels is told that work waits for its disk, or none.
fn gives_way(actions: &[Action]) -> Option<bool> {
    let mut told = actions.iter().filter_map(|action| match action {
        Action::Cancel { gives_way, .. } => Some(*gives_way),
        _ => None,
    });
    let first = told.next()?;
    told.all(|other| other == first).then_some(first)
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

/// What the wake of sandbox `id` was refused for, if it was.
fn refused(actions: &[Action], id: u128) -> Option<Resource> {
    actions.iter().find_map(|action| match action {
        Action::Notify {
            sandbox,
            notice: Notice::HostFull { resource, .. },
        } if sandbox.0 == id => Some(*resource),
        _ => None,
    })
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
    assert_eq!(gives_way(&actions), Some(true));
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
    // Until a reading shows them free, those blocks still count as coming:
    // the wake is not refused, nor does the other checkpoint end for them.
    let actions = rig.finish(2, ops[1], Outcome::Cancelled);
    assert_eq!(refused(&actions, 3), None);
    assert_eq!(cancelled(&actions), []);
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
fn a_starving_checkpoint_keeps_its_room_from_creates_and_not_from_a_wake() {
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

/// One asked for ahead of its rules is due then, yet starves no sooner for
/// it, nor holds its room from wakes sooner, nor comes before one its rules
/// have had due for longer.
#[test]
fn a_checkpoint_asked_for_early_starves_no_sooner() {
    let ask = |rig: &mut Rig, id| {
        rig.send(Input::Checkpoint {
            sandbox: SandboxId(id),
        })
    };
    let mut rig = Rig::new(2, 5 * GIB);
    rig.at(300);
    assert_eq!(started(&ask(&mut rig, 2)), [], "6 GiB do not fit in 5");
    let due = rig.host.sandbox(SandboxId(2)).unwrap().checkpoint_due;
    assert_eq!(due, Some(At::from_duration(EVERY)), "not when asked for");
    assert_eq!(late(&rig.at(1199)), []);
    assert_eq!(rig.create_room(5 * GIB), CreateRoom::Fits);
    let mut told = late(&rig.at(1200));
    told.sort_unstable_by_key(|late| late.0);
    assert_eq!(told, [(1, 600, 0, None), (2, 600, 0, None)]);
    let steps = started(&rig.disk(2 * GROWS + 7 * GIB));
    assert_eq!((steps.len(), steps[0].0), (1, 1));

    let mut rig = Rig::new(2, 7 * GIB);
    rig.at(300);
    assert_eq!(started(&ask(&mut rig, 2)).len(), 1, "with room it starts");

    let mut rig = Rig::new(2, 5 * GIB);
    rig.at(300);
    assert_eq!(started(&ask(&mut rig, 1)), []);
    rig.at(1799);
    let actions = rig.add(3, 5 * GIB);
    assert_eq!(refused(&actions, 3), None);
    assert_eq!(started(&actions)[0].0, 3, "a wake has the room until 1800");
}

/// Work that waits for nothing ends no checkpoint, however short what a
/// guest writes meanwhile leaves the disk.
#[test]
fn a_short_disk_alone_ends_no_checkpoint() {
    let (mut rig, _) = two_checkpoints(0);
    let actions = rig.disk(2 * GROWS + DISK - GROWS);
    assert_eq!(cancelled(&actions), []);
}

/// After three intervals without a new copy a checkpoint gives way to no
/// wake either, one sandbox at a time and until it is done, and the wake
/// refused for it says so.
#[test]
fn a_checkpoint_three_intervals_late_gives_way_to_no_wake() {
    // 8 GiB are free only once both checkpoints end.
    let wake_at = |secs| {
        let (mut rig, ops) = two_checkpoints(GIB);
        rig.at(secs);
        let actions = rig.add(3, 8 * GIB);
        (rig, ops, actions)
    };
    let (_, _, actions) = wake_at(1799);
    assert_eq!(cancelled(&actions).len(), 2, "both give way until then");
    assert_eq!(refused(&actions, 3), None);

    let (mut rig, ops, actions) = wake_at(1800);
    assert_eq!(cancelled(&actions), [], "the other alone does not cover it");
    assert_eq!(refused(&actions, 3), Some(Resource::LateCheckpoint));
    // A smaller wake has the other give way, and the late one run on.
    let actions = rig.add(4, 7 * GIB);
    assert_eq!(cancelled(&actions), [(2, ops[1])]);
    assert_eq!(refused(&actions, 4), None);
    rig.finish(2, ops[1], Outcome::Cancelled);
    let actions = rig.disk(2 * GROWS + 2 * (DISK - GROWS) + GIB);
    assert_eq!(started(&actions)[0].0, 4);
}

/// The room a waiting checkpoint three intervals late lacks goes to it
/// before any wake, and the wakes get theirs once it is done.
#[test]
fn a_checkpoint_three_intervals_late_waits_for_its_room_before_wakes() {
    let mut rig = Rig::new(2, 5 * GIB);
    assert_eq!(started(&rig.at(1799)), [], "6 GiB do not fit in 5");
    let adopt = |rig: &Rig, remote| {
        let size = Size { disk: 0, ..SIZE };
        let files = space(5 * GIB);
        rig.host
            .create_room(rig.now, SandboxId(99), size, policy(), remote, files)
    };
    assert_eq!(adopt(&rig, true), CreateRoom::Fits);
    rig.at(1800);
    let short = |room| match room {
        CreateRoom::Short(resource, ..) => Some(resource),
        _ => None,
    };
    let late = Some(Resource::LateCheckpoint);
    assert_eq!(short(adopt(&rig, true)), late, "one to bring here");
    assert_eq!(short(adopt(&rig, false)), Some(Resource::Disk), "a create");
    assert_eq!(refused(&rig.add(3, 5 * GIB), 3), late);
    // Its room frees up: it starts, and what is over is too little for the
    // other or for the wake.
    let steps = started(&rig.disk(2 * GROWS + 10 * GIB));
    assert_eq!(steps.len(), 1);
    assert_eq!((steps[0].0, steps[0].1), (1, Step::Checkpoint));
    rig.finish(1, steps[0].2, Outcome::Done);
    // Then the other's comes before the wake, which has the rest.
    let steps = started(&rig.disk(2 * GROWS + 10 * GIB));
    assert_eq!(steps.len(), 1);
    assert_eq!((steps[0].0, steps[0].1), (2, Step::Checkpoint));
    rig.finish(2, steps[0].2, Outcome::Done);
    let steps = started(&rig.disk(2 * GROWS + 10 * GIB));
    assert_eq!((steps.len(), steps[0].0), (1, 3), "nothing is late now");
}

/// A wake no checkpoint stands in the way of is short of disk, whatever is
/// kept for a late one.
#[test]
fn a_wake_short_of_disk_anyway_is_not_put_down_to_a_late_checkpoint() {
    let (mut rig, _) = two_checkpoints(0);
    rig.at(1800);
    rig.send(Input::Add {
        sandbox: SandboxId(3),
        state: State::new(Level::Archived, Durability::Remote, false),
        policy: policy(),
        size: Size {
            disk: 13 * GIB,
            ..SIZE
        },
        last_activity: rig.now,
    });
    let actions = rig.send(Input::Hold {
        sandbox: SandboxId(3),
        hold: HoldId(1),
        until: None,
        priority: Priority::Interactive,
    });
    assert_eq!(refused(&actions, 3), Some(Resource::Disk));
}

/// A checkpoint that failed keeps no room from wakes until it is tried
/// again.
#[test]
fn a_late_checkpoint_that_backs_off_keeps_nothing_from_wakes() {
    let mut rig = Rig::new(1, 6 * GIB);
    let op = started(&rig.at(600))[0].2;
    rig.at(1800);
    rig.finish(1, op, Outcome::Failed(Failure::Transient));
    rig.disk(GROWS + 6 * GIB);
    let actions = rig.add(3, 6 * GIB);
    assert_eq!(started(&actions).len(), 1);
    assert_eq!(refused(&actions, 3), None);
}

/// The one that starves ends last, also where it began last.
#[test]
fn a_starving_checkpoint_gives_way_after_the_others() {
    let (mut rig, ops) = two_checkpoints(GIB);
    // The first is tried again, so it is now the newest.
    rig.finish(1, ops[0], Outcome::Failed(Failure::Transient));
    rig.disk(2 * GROWS + 2 * (DISK - GROWS) + GIB);
    let again = started(&rig.at(1000));
    assert_eq!((again.len(), again[0].0), (1, 1));
    assert!(again[0].2 > ops[1]);
    rig.at(1200);
    let actions = rig.add(3, 5 * GIB);
    assert_eq!(cancelled(&actions), [(2, ops[1])]);
}

/// A starving checkpoint that waits for its room has it before a smaller
/// one behind it, which would fit in what is free so far.
#[test]
fn a_smaller_checkpoint_does_not_take_the_room_a_starving_one_waits_for() {
    let small = GIB;
    let at = |secs| {
        let mut rig = Rig::new(2, 0);
        rig.grows(2, DISK - small);
        rig.disk(GROWS + DISK - small);
        assert_eq!(started(&rig.at(secs)), []);
        rig
    };
    let taken = GROWS + DISK - small;
    let steps = started(&at(1199).disk(taken + 5 * GIB));
    assert_eq!((steps.len(), steps[0].0), (1, 2), "nothing is kept yet");
    let mut rig = at(1200);
    assert_eq!(started(&rig.disk(taken + 5 * GIB)), []);
    let steps = started(&rig.disk(taken + 6 * GIB));
    assert_eq!((steps.len(), steps[0].0), (1, 1));
}

/// Room for one checkpoint goes to a sandbox without any copy, whose loss
/// would be whole, unless another's starves.
#[test]
fn one_without_any_copy_goes_first_and_only_a_starving_one_before_it() {
    let at = |secs| {
        let mut rig = Rig::new(1, 6 * GIB);
        let op = started(&rig.at(600))[0].2;
        rig.finish(1, op, Outcome::Done);
        // The first is due at 1200 and starves at 1800. The second has no
        // copy: the one it starts with is cancelled as it wakes, and its
        // first checkpoint is due a minute later, at 1775.
        rig.disk(2 * GROWS);
        assert_eq!(started(&rig.at(1715)), []);
        let new = State::new(Level::Saved, Durability::Local, false);
        let copy = started(&rig.add_as(2, new, GROWS))[0];
        assert_eq!(copy.1, Step::Archive);
        let steps = started(&rig.finish(2, copy.2, Outcome::Cancelled));
        assert_eq!((steps[0].0, steps[0].1), (2, Step::Boot));
        rig.finish(2, steps[0].2, Outcome::Done);
        rig.grows(2, GROWS);
        rig.disk(2 * GROWS);
        assert_eq!(started(&rig.at(secs)), []);
        started(&rig.disk(2 * GROWS + 6 * GIB))
    };
    let first = |secs| at(secs).iter().map(|step| step.0).collect::<Vec<_>>();
    assert_eq!(first(1799), [2]);
    assert_eq!(first(1800), [1]);
}

/// Of two that are only due, the one due longest goes first.
#[test]
fn the_longest_due_checkpoint_goes_first() {
    let mut rig = Rig::new(0, 0);
    rig.disk(100 * GIB);
    for (id, secs) in [(2, 0), (1, 100)] {
        rig.at(secs);
        let op = started(&rig.add(id, GROWS))[0].2;
        rig.finish(id, op, Outcome::Done);
        rig.grows(id, GROWS);
    }
    rig.disk(2 * GROWS);
    assert_eq!(started(&rig.at(800)), []);
    let steps = started(&rig.disk(2 * GROWS + 6 * GIB));
    assert_eq!((steps.len(), steps[0].0), (1, 2));
}

/// A late checkpoint is told of once and then only as it gives way again,
/// however often the host decides about its sandbox; and what it gave way
/// to is forgotten once it is done.
#[test]
fn a_late_checkpoint_is_told_of_once_and_counts_afresh_once_done() {
    let (mut rig, ops) = two_checkpoints(GIB);
    assert_eq!(late(&rig.at(1200)).len(), 2);
    let touch = |rig: &mut Rig| {
        let grows = Input::DiskGrowth {
            sandbox: SandboxId(2),
            bytes: GROWS,
        };
        late(&rig.send(grows))
    };
    assert_eq!(touch(&mut rig), []);
    let actions = rig.wants(5 * GIB);
    assert_eq!(late(&actions), [(2, 600, 1, Some(GaveWay::Create))]);
    assert_eq!(touch(&mut rig), []);
    rig.finish(2, ops[1], Outcome::Cancelled);
    rig.wants(0);
    let steps = started(&rig.disk(2 * GROWS + 2 * (DISK - GROWS) + GIB));
    assert_eq!((steps.len(), steps[0].0), (1, 2));
    rig.finish(2, steps[0].2, Outcome::Done);
    rig.disk(2 * GROWS + DISK - GROWS);
    // Copied at 1200, so due at 1800, and none has room by then.
    let told = late(&rig.at(2400));
    let of_second: Vec<_> = told.iter().filter(|late| late.0 == 2).collect();
    assert_eq!(of_second, [&(2, 600, 0, None)]);
}

/// Placement hears of what checkpoints would free apart from what is freed
/// without losing anything, and not of what a starving one keeps.
#[test]
fn what_checkpoints_would_free_is_told_apart() {
    let (mut rig, _) = two_checkpoints(GIB);
    let told = |rig: &Rig| {
        let host = &rig.host;
        (
            host.reclaimable_disk(rig.now),
            host.checkpoint_disk(rig.now),
        )
    };
    assert_eq!(told(&rig), (0, 12 * GIB));
    rig.send(Input::Cache {
        cache: CacheId(7),
        disk: space(3 * GIB),
        last_used: At::ZERO,
    });
    assert_eq!(told(&rig), (3 * GIB, 12 * GIB));
    rig.at(1200);
    assert_eq!(told(&rig), (3 * GIB, 6 * GIB), "the starving one keeps its");
    // One told to end is lost already: what it frees and the create that
    // waits does not take is free for the next.
    rig.wants(5 * GIB);
    assert_eq!(told(&rig).1, 0);
}

/// A checkpoint that ends for its sandbox's sleep gives way to nothing.
#[test]
fn a_checkpoint_that_ends_for_sleep_frees_its_disk_for_no_one() {
    let (mut rig, ops) = two_checkpoints(GIB);
    rig.send(Input::Release {
        sandbox: SandboxId(2),
        hold: HoldId(1),
    });
    let actions = rig.send(Input::Sleep {
        sandbox: SandboxId(2),
        level: Level::Paused,
        keep: false,
    });
    assert_eq!(cancelled(&actions), [(2, ops[1])]);
    assert_eq!(gives_way(&actions), Some(false));
}
