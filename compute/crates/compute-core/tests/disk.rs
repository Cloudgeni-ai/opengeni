//! Disk for saves: every VM whose state is not saved yet and that the host
//! may save unasked books what its next save may write, one it never saves
//! so books its save from a request for one on, a wake or such a request
//! the disk cannot book is refused at once, and in the background idle
//! sandboxes in object storage give up their local copies while the disk
//! is short.

use std::time::Duration;

use compute_core::{
    Action, At, Claims, CreateRoom, DiskPolicy, DiskSpace, Durability, HoldId, Host, HostPolicy,
    Input, Level, Notice, OpId, Outcome, Priority, Resource, SandboxId, Size, SleepPolicy,
    SleepRules, State, Step,
};

const GIB: u64 = 1 << 30;

fn saved() -> State {
    State::new(Level::Saved, Durability::Local, true)
}

fn archived() -> State {
    State::new(Level::Archived, Durability::Remote, true)
}

fn rules() -> SleepPolicy {
    SleepPolicy::new(SleepRules::RECOMMENDED.keeping_memory()).unwrap()
}

struct Rig {
    host: Host,
    now: At,
}

impl Rig {
    /// A host whose disk keeps 1 GiB and 100 inodes back.
    fn new() -> Self {
        let policy = HostPolicy {
            disk: Some(DiskPolicy {
                reserve: GIB,
                reserve_inodes: 100,
            }),
            ..HostPolicy::default()
        };
        Self {
            host: Host::new(policy).unwrap(),
            now: At::ZERO,
        }
    }

    fn send(&mut self, input: Input) -> Vec<Action> {
        let mut out = Vec::new();
        self.host.handle(self.now, input, &mut out);
        out
    }

    fn add(&mut self, id: u128, state: State) {
        self.add_sized(id, state, Size::whole(GIB));
    }

    fn add_sized(&mut self, id: u128, state: State, size: Size) {
        self.add_with(id, state, size, rules());
    }

    fn add_with(&mut self, id: u128, state: State, size: Size, policy: SleepPolicy) {
        self.send(Input::Add {
            sandbox: SandboxId(id),
            state,
            policy,
            size,
            last_activity: self.now,
        });
    }

    fn disk(&mut self, bytes: u64, inodes: u64) -> Vec<Action> {
        self.send(Input::Disk {
            available: DiskSpace { bytes, inodes },
        })
    }

    fn hold(&mut self, id: u128) -> Vec<Action> {
        self.send(Input::Hold {
            sandbox: SandboxId(id),
            hold: HoldId(1),
            until: None,
            priority: Priority::Interactive,
        })
    }

    fn release(&mut self, id: u128) -> Vec<Action> {
        self.send(Input::Release {
            sandbox: SandboxId(id),
            hold: HoldId(1),
        })
    }

    fn finish(&mut self, id: u128, op: OpId) -> Vec<Action> {
        self.send(Input::Finished {
            sandbox: SandboxId(id),
            op,
            outcome: Outcome::Done,
            wrote: true,
        })
    }

    fn at(&mut self, secs: u64) -> Vec<Action> {
        self.now = At::from_duration(Duration::from_secs(secs));
        self.send(Input::Tick)
    }

    fn level(&self, id: u128) -> Level {
        self.host.sandbox(SandboxId(id)).unwrap().state.level
    }

    fn booked(&self) -> u64 {
        self.host.disk().unwrap().booked.bytes
    }
}

fn started(actions: &[Action]) -> Vec<(u128, Step, OpId)> {
    actions
        .iter()
        .filter_map(|action| match action {
            Action::Start { sandbox, op, step } => Some((sandbox.0, *step, *op)),
            _ => None,
        })
        .collect()
}

fn host_full(actions: &[Action], id: u128) -> Option<(Resource, u64, u64)> {
    actions.iter().find_map(|action| match action {
        Action::Notify {
            sandbox,
            notice:
                Notice::HostFull {
                    resource,
                    needed,
                    free,
                },
        } if sandbox.0 == id => Some((*resource, *needed, *free)),
        _ => None,
    })
}

/// Holds `id` awake and finishes its wake.
fn wake(rig: &mut Rig, id: u128) {
    let actions = rig.hold(id);
    let [(woken, Step::Restore, op)] = started(&actions)[..] else {
        panic!("no restore: {actions:?}");
    };
    assert_eq!(woken, id);
    rig.finish(id, op);
    assert_eq!(rig.level(id), Level::Running);
}

#[test]
fn a_wake_the_disk_cannot_book_is_refused_at_once_and_retried_once_it_can() {
    let mut rig = Rig::new();
    for id in 1..=3 {
        rig.add(id, saved());
    }
    // 3 GiB available, 1 GiB of it reserved: room for two saves.
    rig.disk(3 * GIB, 10_000);
    assert_eq!(rig.booked(), 0, "saved sandboxes book nothing");
    wake(&mut rig, 1);
    wake(&mut rig, 2);
    assert_eq!(rig.booked(), 2 * GIB);
    let actions = rig.hold(3);
    assert_eq!(started(&actions), []);
    assert_eq!(host_full(&actions, 3), Some((Resource::Disk, GIB, 0)));
    assert_eq!(rig.level(3), Level::Saved);

    // Sandbox 1 sleeps; once its state is saved it books nothing more, but
    // what the save wrote stays booked until a reading shows it. Only then
    // does the held wake go ahead, if the disk still has room.
    rig.release(1);
    let actions = rig.at(10);
    let [(1, Step::Pause, op)] = started(&actions)[..] else {
        panic!("no pause: {actions:?}");
    };
    rig.finish(1, op);
    assert_eq!(
        rig.booked(),
        2 * GIB,
        "a paused VM not saved yet still books"
    );
    let actions = rig.at(40);
    let [(1, Step::Save, op)] = started(&actions)[..] else {
        panic!("no save: {actions:?}");
    };
    let actions = rig.finish(1, op);
    assert_eq!(started(&actions), []);
    assert_eq!(rig.booked(), 2 * GIB);
    // The save took half a GiB: still short.
    let actions = rig.disk(2 * GIB + GIB / 2, 10_000);
    assert_eq!(started(&actions), []);
    assert_eq!(rig.booked(), GIB);
    // It replaced an older copy as large: the wake goes ahead.
    let actions = rig.disk(3 * GIB, 10_000);
    assert!(
        matches!(started(&actions)[..], [(3, Step::Restore, _)]),
        "{actions:?}"
    );
    assert_eq!(rig.booked(), 2 * GIB);
}

/// What a spare VM's copy booked stays booked until a reading shows what it
/// wrote: a wake short by no more than that waits for that reading, which
/// either lets it through or refuses it, and one short by more is refused
/// at once. Its need is charged while it waits, so a later wake does not
/// take the room it may get.
#[test]
fn a_wake_short_only_of_what_ended_since_the_last_reading_waits_for_the_next() {
    let mut rig = Rig::new();
    for id in 1..=3 {
        rig.add(id, saved());
    }
    // 4 GiB available, 1 GiB of it reserved; a copy of 2 GiB just ended.
    rig.disk(4 * GIB, 10_000);
    let spare = SandboxId(9);
    let copy = DiskSpace {
        bytes: 2 * GIB,
        inodes: 4,
    };
    for disk in [copy, DiskSpace::default()] {
        rig.send(Input::Spare {
            sandbox: spare,
            bytes: GIB,
            disk,
            filling: disk == copy,
            cpu: 0,
        });
    }
    assert_eq!(rig.booked(), 2 * GIB);
    assert!(rig.host.disk_awaits_reading(DiskSpace::save(GIB)));
    assert!(!rig.host.disk_awaits_reading(DiskSpace::save(4 * GIB)));
    // 1 GiB is free; the first wake gets it, the next two wait.
    wake(&mut rig, 1);
    for id in [2, 3] {
        let actions = rig.hold(id);
        assert_eq!(started(&actions), [], "{id}");
        assert_eq!(host_full(&actions, id), None, "{id}");
    }
    // The copy took 1 GiB: room for one of them, the first to ask.
    let actions = rig.disk(3 * GIB, 10_000);
    assert!(
        matches!(started(&actions)[..], [(2, Step::Restore, _)]),
        "{actions:?}"
    );
    assert_eq!(host_full(&actions, 3), Some((Resource::Disk, GIB, 0)));
}

#[test]
fn nothing_is_booked_before_the_first_reading() {
    let mut rig = Rig::new();
    rig.add(1, saved());
    rig.add(2, State::new(Level::Paused, Durability::Volatile, false));
    let actions = rig.hold(1);
    assert_eq!(started(&actions), []);
    assert_eq!(host_full(&actions, 1), Some((Resource::Disk, GIB, 0)));
    // Resuming a VM that books already needs nothing more.
    let actions = rig.hold(2);
    assert!(matches!(started(&actions)[..], [(2, Step::Resume, _)]));
    let actions = rig.disk(10 * GIB, 10_000);
    assert!(matches!(started(&actions)[..], [(1, Step::Restore, _)]));
}

#[test]
fn inodes_are_booked_too() {
    let mut rig = Rig::new();
    rig.add(1, saved());
    // Plenty of bytes, but only the reserve's inodes.
    let actions = rig.disk(100 * GIB, 100);
    assert_eq!(started(&actions), []);
    let actions = rig.hold(1);
    assert_eq!(started(&actions), []);
    assert_eq!(host_full(&actions, 1), Some((Resource::Inodes, 16, 0)));
    // More inodes free up; the held wake goes ahead.
    let actions = rig.disk(100 * GIB, 1000);
    assert!(matches!(started(&actions)[..], [(1, Step::Restore, _)]));
}

#[test]
fn bookings_are_rebuilt_from_states_after_a_restart() {
    let mut rig = Rig::new();
    rig.add(1, State::RUNNING);
    rig.add(2, State::new(Level::Paused, Durability::Volatile, false));
    rig.add(3, State::new(Level::Paused, Durability::Local, true));
    rig.add(4, saved());
    rig.disk(10 * GIB, 10_000);
    let disk = rig.host.disk().unwrap();
    assert_eq!((disk.booked.bytes, disk.booked.inodes), (2 * GIB, 32));
    assert_eq!(disk.free().bytes, 7 * GIB);
}

fn steps(actions: &[Action]) -> Vec<(u128, Step)> {
    started(actions)
        .into_iter()
        .map(|(id, step, _)| (id, step))
        .collect()
}

/// What a wake would hear is known before it is asked, and asking changes
/// nothing: a host agent goes by it before it gives anything up for one.
#[test]
fn whether_a_wake_fits_is_told_before_it_is_asked() {
    let mut rig = Rig::new();
    rig.add(1, saved());
    // 1 GiB of it reserved, and a wake books a save of 1 GiB.
    rig.disk(GIB + GIB / 2, 10_000);
    assert_eq!(
        rig.host.wake_room(rig.now, SandboxId(1)),
        CreateRoom::Short(Resource::Disk, GIB, GIB / 2)
    );
    assert!(!rig.host.sandbox(SandboxId(1)).unwrap().wants_awake);
    let actions = rig.hold(1);
    assert_eq!(
        host_full(&actions, 1),
        Some((Resource::Disk, GIB, GIB / 2)),
        "the wake is told the same"
    );
    rig.release(1);

    rig.disk(2 * GIB, 10_000);
    assert_eq!(rig.host.wake_room(rig.now, SandboxId(1)), CreateRoom::Fits);
    wake(&mut rig, 1);
}

/// A VM the host never saves on its own, such as a CI runner's, books no
/// save it would never take: only what its disk may grow by. A save asked
/// of it, as when it is handed off, is refused while the disk cannot book
/// it, before anything of it changes, and books it from the request on
/// once it can: its VM is never paused for a save that would then wait.
#[test]
fn a_vm_the_host_never_saves_books_its_save_only_from_a_request_on() {
    let mut rig = Rig::new();
    // Saves of 4 GiB, and a disk that may grow by 1 GiB.
    let size = Size {
        disk: GIB,
        ..Size::whole(4 * GIB)
    };
    rig.add_with(1, State::RUNNING, size, SleepPolicy::NEVER);
    // 4 GiB available, 1 GiB of it reserved: room for its disk's growth,
    // not for its save as well.
    rig.disk(4 * GIB, 10_000);
    assert_eq!(rig.booked(), GIB, "only its disk's growth");
    assert_eq!(
        rig.host.save_room(SandboxId(1), true),
        CreateRoom::Short(Resource::Disk, 4 * GIB, 2 * GIB)
    );

    // With room, the request books its save at once, and nothing waits.
    rig.disk(6 * GIB, 10_000);
    assert_eq!(rig.host.save_room(SandboxId(1), true), CreateRoom::Fits);
    let actions = rig.send(Input::Sleep {
        sandbox: SandboxId(1),
        level: Level::Saved,
        keep: true,
    });
    assert_eq!(rig.booked(), 5 * GIB, "its save and its disk's growth");
    assert_eq!(rig.host.save_room(SandboxId(1), true), CreateRoom::Fits);
    let [(1, Step::Pause, op)] = started(&actions)[..] else {
        panic!("no pause: {actions:?}");
    };
    // Paused, its disk grows no more, but what it grew by stays booked
    // until a reading; its save starts at once.
    let actions = rig.finish(1, op);
    let [(1, Step::Save, op)] = started(&actions)[..] else {
        panic!("no save: {actions:?}");
    };
    assert_eq!(rig.booked(), 5 * GIB);
    // What it wrote stays booked until a reading shows it, also once its
    // VM process has ended.
    let actions = rig.finish(1, op);
    assert_eq!(rig.booked(), 5 * GIB);
    let [(1, Step::Drop, op)] = started(&actions)[..] else {
        panic!("no drop: {actions:?}");
    };
    rig.finish(1, op);
    assert_eq!(rig.level(1), Level::Saved);
    assert_eq!(rig.booked(), 5 * GIB);
    rig.disk(GIB, 10_000);
    assert_eq!(rig.booked(), 0);
}

/// A save asked of a VM the host never saves on its own, short by no more
/// than what a booking that ended since the last reading stood for, awaits
/// the next reading, which decides it, as a create does; short by more, it
/// is short whatever that reading shows.
#[test]
fn a_save_short_only_of_what_ended_since_the_last_reading_awaits_the_next() {
    let mut rig = Rig::new();
    rig.add_with(1, State::RUNNING, Size::whole(2 * GIB), SleepPolicy::NEVER);
    // Before the first reading, only that reading can tell.
    assert_eq!(
        rig.host.save_room(SandboxId(1), true),
        CreateRoom::AwaitsReading(Resource::Disk, 2 * GIB, 0)
    );
    // 4 GiB available, 1 GiB of it reserved; a spare VM's copy of 2 GiB
    // just ended.
    rig.disk(4 * GIB, 10_000);
    let copy = DiskSpace {
        bytes: 2 * GIB,
        inodes: 4,
    };
    for disk in [copy, DiskSpace::default()] {
        rig.send(Input::Spare {
            sandbox: SandboxId(9),
            bytes: GIB,
            disk,
            filling: disk == copy,
            cpu: 0,
        });
    }
    assert_eq!(
        rig.host.save_room(SandboxId(1), true),
        CreateRoom::AwaitsReading(Resource::Disk, 2 * GIB, GIB)
    );
    // A reading that shows the copy wrote nothing has room for it.
    rig.disk(4 * GIB, 10_000);
    assert_eq!(rig.host.save_room(SandboxId(1), true), CreateRoom::Fits);
    // One that shows it wrote all of it leaves too little, and with
    // nothing ended since, the save is short.
    rig.disk(2 * GIB, 10_000);
    assert_eq!(
        rig.host.save_room(SandboxId(1), true),
        CreateRoom::Short(Resource::Disk, 2 * GIB, GIB)
    );
}

/// A failed save asked of a VM the host never saves on its own keeps its
/// booking for its retry, beside what it wrote, as any save does.
#[test]
fn a_failed_save_asked_of_a_vm_the_host_never_saves_keeps_its_booking() {
    let mut rig = Rig::new();
    let paused = State::new(Level::Paused, Durability::Volatile, false);
    rig.add_with(1, paused, Size::whole(2 * GIB), SleepPolicy::NEVER);
    rig.disk(10 * GIB, 10_000);
    assert_eq!(rig.booked(), 0);
    let actions = rig.send(Input::Sleep {
        sandbox: SandboxId(1),
        level: Level::Saved,
        keep: true,
    });
    let [(1, Step::Save, op)] = started(&actions)[..] else {
        panic!("no save: {actions:?}");
    };
    assert_eq!(rig.booked(), 2 * GIB);
    rig.send(Input::Finished {
        sandbox: SandboxId(1),
        op,
        outcome: Outcome::Failed(compute_core::Failure::Transient),
        wrote: true,
    });
    assert_eq!(rig.booked(), 4 * GIB, "what it wrote and its retry");
    rig.disk(9 * GIB, 10_000);
    assert_eq!(rig.booked(), 2 * GIB);
    let actions = rig.at(3600);
    let [(1, Step::Save, op)] = started(&actions)[..] else {
        panic!("no retry: {actions:?}");
    };
    rig.finish(1, op);
    rig.disk(8 * GIB, 10_000);
    assert_eq!(rig.booked(), 0, "saved");
}

/// A save of a VM that books its save ahead, as one that relieves memory
/// does, starts even on an overdrawn disk, and is never refused for disk.
#[test]
fn a_save_booked_ahead_starts_on_an_overdrawn_disk() {
    let mut rig = Rig::new();
    rig.add(1, State::new(Level::Paused, Durability::Volatile, false));
    rig.add(2, State::RUNNING);
    // Both book a save of 1 GiB, beyond the 1 GiB the disk has.
    rig.disk(2 * GIB, 10_000);
    assert_eq!(rig.host.disk().unwrap().free().bytes, 0);
    assert_eq!(rig.host.save_room(SandboxId(1), true), CreateRoom::Fits);
    let actions = rig.send(Input::Sleep {
        sandbox: SandboxId(1),
        level: Level::Saved,
        keep: true,
    });
    assert!(steps(&actions).contains(&(1, Step::Save)), "{actions:?}");
}

#[test]
fn a_short_disk_evicts_idle_archived_copies_and_waits_for_a_fresh_reading() {
    let mut rig = Rig::new();
    for id in 1..=20 {
        rig.add(id, archived());
    }
    rig.add(21, State::RUNNING);
    // The running VM books 1 GiB more than the disk has beyond its reserve.
    rig.at(1);
    let actions = rig.disk(GIB, 10_000);
    let evicts: Vec<u128> = started(&actions)
        .into_iter()
        .filter(|(_, step, _)| *step == Step::Evict)
        .map(|(id, _, _)| id)
        .collect();
    // As many as may be evicted at once, least recently used first.
    assert_eq!(evicts.len(), 16, "{actions:?}");
    // Nothing more while they run, nor on a reading taken before they end.
    assert_eq!(started(&rig.disk(GIB, 10_000)), []);
    let ops: Vec<(u128, OpId)> = started(&actions)
        .into_iter()
        .map(|(id, _, op)| (id, op))
        .collect();
    for (id, op) in ops {
        assert_eq!(started(&rig.finish(id, op)), []);
        assert_eq!(rig.level(id), Level::Remote);
    }
    // A reading after them still short: the rest go.
    let actions = rig.disk(GIB + GIB / 2, 10_000);
    assert_eq!(started(&actions).len(), 4);
    // Enough room: nothing more.
    let actions = rig.disk(3 * GIB, 10_000);
    assert_eq!(started(&actions), []);
    assert_eq!(rig.level(21), Level::Running);
}

#[test]
fn copies_that_cannot_live_in_object_storage_are_kept() {
    let mut rig = Rig::new();
    let local_only = SleepPolicy::new(SleepRules {
        archive_after: None,
        evict_after: None,
        ..SleepRules::RECOMMENDED.keeping_memory()
    })
    .unwrap();
    rig.send(Input::Add {
        sandbox: SandboxId(1),
        state: saved(),
        policy: local_only,
        size: Size::whole(GIB),
        last_activity: rig.now,
    });
    rig.add(2, State::RUNNING);
    rig.at(1);
    assert_eq!(started(&rig.disk(GIB, 10_000)), []);
    assert_eq!(rig.level(1), Level::Saved);
}

#[test]
fn a_saved_copy_not_yet_archived_is_archived_first() {
    let mut rig = Rig::new();
    rig.add(1, saved());
    rig.add(2, State::RUNNING);
    rig.at(1);
    let actions = rig.disk(GIB, 10_000);
    let [(1, Step::Archive, op)] = started(&actions)[..] else {
        panic!("no archive: {actions:?}");
    };
    let actions = rig.finish(1, op);
    assert!(matches!(started(&actions)[..], [(1, Step::Evict, _)]));
}

#[test]
fn an_awake_vm_books_what_its_disk_may_still_grow_by() {
    let mut rig = Rig::new();
    // Saves of 1 GiB, and disks that may grow by 4 GiB.
    let size = Size {
        disk: 4 * GIB,
        ..Size::whole(GIB)
    };
    rig.add_sized(1, saved(), size);
    rig.add_sized(2, saved(), size);
    // 8 GiB available, 1 GiB of it reserved: room for one wake's save and
    // disk growth, not two.
    rig.disk(8 * GIB, 10_000);
    wake(&mut rig, 1);
    assert_eq!(rig.booked(), 5 * GIB);
    let actions = rig.hold(2);
    assert_eq!(started(&actions), []);
    assert_eq!(
        host_full(&actions, 2),
        Some((Resource::Disk, 5 * GIB, 2 * GIB))
    );

    // Its disk grew by 3 GiB: it may grow by 1 GiB more. What it grew by
    // stays booked until a reading shows it.
    rig.send(Input::DiskGrowth {
        sandbox: SandboxId(1),
        bytes: GIB,
    });
    assert_eq!(rig.booked(), 5 * GIB);
    rig.disk(5 * GIB, 10_000);
    assert_eq!(rig.booked(), 2 * GIB);

    // Its pause has its guest trim its disk first, and no reading of the
    // disk comes while it runs: the guest may take what the trim frees
    // again, so its disk books its whole bound while the pause runs.
    // Paused, it writes to its disk no more; what it booked meanwhile
    // stays booked until a reading shows what it wrote.
    rig.release(1);
    let actions = rig.at(10);
    let [(1, Step::Pause, op)] = started(&actions)[..] else {
        panic!("no pause: {actions:?}");
    };
    assert_eq!(rig.booked(), 5 * GIB, "its save and its whole disk");
    rig.finish(1, op);
    assert_eq!(rig.booked(), 5 * GIB);
    rig.disk(5 * GIB, 10_000);
    assert_eq!(rig.booked(), GIB, "only its save");
}

/// A wake soon after a pause, before a reading measured the disk its
/// guest trimmed as it paused, books the disk's whole bound: the guest may
/// take what the trim freed at once. A reading of the disk ends that. A
/// pause declined before it began, as while a command runs, trimmed
/// nothing: what it booked ends with it.
#[test]
fn a_disk_its_pause_trimmed_books_its_whole_bound_until_it_is_read() {
    let mut rig = Rig::new();
    let size = Size {
        disk: 4 * GIB,
        ..Size::whole(GIB)
    };
    rig.add_sized(1, saved(), size);
    rig.disk(16 * GIB, 10_000);
    wake(&mut rig, 1);
    rig.send(Input::DiskGrowth {
        sandbox: SandboxId(1),
        bytes: GIB,
    });
    rig.disk(16 * GIB, 10_000);
    assert_eq!(rig.booked(), 2 * GIB);

    rig.release(1);
    let actions = rig.at(10);
    let [(1, Step::Pause, op)] = started(&actions)[..] else {
        panic!("no pause: {actions:?}");
    };
    assert_eq!(rig.booked(), 5 * GIB, "its save and its whole disk");
    // Held again, its pause is declined before it began.
    rig.hold(1);
    let actions = rig.send(Input::Finished {
        sandbox: SandboxId(1),
        op,
        outcome: Outcome::Cancelled,
        wrote: false,
    });
    assert_eq!(started(&actions), [], "{actions:?}");
    assert_eq!(rig.level(1), Level::Running);
    assert_eq!(rig.booked(), 2 * GIB, "a declined pause books nothing more");

    rig.release(1);
    let actions = rig.at(20);
    let [(1, Step::Pause, op)] = started(&actions)[..] else {
        panic!("no pause: {actions:?}");
    };
    rig.finish(1, op);
    rig.disk(16 * GIB, 10_000);
    assert_eq!(rig.booked(), GIB, "only its save");

    let actions = rig.hold(1);
    let [(1, Step::Resume, op)] = started(&actions)[..] else {
        panic!("no resume: {actions:?}");
    };
    assert_eq!(rig.booked(), 5 * GIB, "its save and its whole disk");
    rig.finish(1, op);
    assert_eq!(rig.booked(), 5 * GIB);

    // Read, its disk may grow by 3 GiB: the trim freed 2 GiB.
    rig.send(Input::DiskGrowth {
        sandbox: SandboxId(1),
        bytes: 3 * GIB,
    });
    rig.disk(16 * GIB, 10_000);
    assert_eq!(rig.booked(), 4 * GIB);
}

/// A disk made longer where its VM runs (ADR 49) books what it may grow
/// by at once, before its guest learns of it: the next wake's room counts
/// the longer disk, and so does its whole bound from then on, after a
/// pause too. Sent back to the earlier bound, as for a lengthening that
/// failed, it books what it did before, once a reading shows nothing was
/// written meanwhile.
#[test]
fn a_disk_lengthened_where_it_runs_books_the_longer_disk_at_once() {
    let mut rig = Rig::new();
    let size = Size {
        disk: 4 * GIB,
        ..Size::whole(GIB)
    };
    rig.add_sized(1, saved(), size);
    rig.add_sized(2, saved(), size);
    rig.disk(15 * GIB, 10_000);
    wake(&mut rig, 1);
    rig.send(Input::DiskGrowth {
        sandbox: SandboxId(1),
        bytes: GIB,
    });
    rig.disk(15 * GIB, 10_000);
    assert_eq!(rig.booked(), 2 * GIB, "its save and 1 GiB of growth");

    // Lengthened by 8 GiB, it may grow by 9 GiB.
    rig.send(Input::DiskBound {
        sandbox: SandboxId(1),
        bytes: 12 * GIB,
    });
    assert_eq!(rig.booked(), 10 * GIB);
    // 15 GiB, 1 GiB of it reserved, less 10 GiB booked: a second wake of
    // 5 GiB does not fit.
    let actions = rig.hold(2);
    assert_eq!(started(&actions), []);
    assert_eq!(
        host_full(&actions, 2),
        Some((Resource::Disk, 5 * GIB, 4 * GIB))
    );
    rig.release(2);

    // A pause books its whole bound, the longer one.
    rig.release(1);
    let actions = rig.at(10);
    let [(1, Step::Pause, op)] = started(&actions)[..] else {
        panic!("no pause: {actions:?}");
    };
    assert_eq!(rig.booked(), 13 * GIB, "its save and its whole longer disk");
    rig.finish(1, op);

    // Sent back to the earlier bound, it books that again once read.
    rig.send(Input::DiskBound {
        sandbox: SandboxId(1),
        bytes: 4 * GIB,
    });
    rig.disk(15 * GIB, 10_000);
    assert_eq!(rig.booked(), GIB, "only its save");
    let actions = rig.hold(1);
    let [(1, Step::Resume, _)] = started(&actions)[..] else {
        panic!("no resume: {actions:?}");
    };
    assert_eq!(rig.booked(), 5 * GIB, "its save and its whole earlier disk");
}

#[test]
fn a_growth_reading_and_a_disk_reading_in_one_batch_count_the_growth_once() {
    let mut rig = Rig::new();
    let size = Size {
        disk: 4 * GIB,
        ..Size::whole(GIB)
    };
    rig.add_sized(1, saved(), size);
    rig.disk(8 * GIB, 10_000);
    wake(&mut rig, 1);
    let mut out = Vec::new();
    rig.host.handle_all(
        rig.now,
        [
            Input::DiskGrowth {
                sandbox: SandboxId(1),
                bytes: GIB,
            },
            Input::Disk {
                available: DiskSpace {
                    bytes: 5 * GIB,
                    inodes: 10_000,
                },
            },
        ],
        &mut out,
    );
    assert_eq!(rig.booked(), 2 * GIB);
}

#[test]
fn a_wake_from_object_storage_books_its_local_copy_until_it_is_whole() {
    let mut rig = Rig::new();
    // Saves of 1 GiB; fetching the memory image and device state may
    // write 3 GiB besides the disk (sized separately).
    let size = Size {
        fetch: 3 * GIB,
        ..Size::whole(GIB)
    };
    rig.add_sized(1, State::new(Level::Remote, Durability::Remote, true), size);
    rig.disk(4 * GIB, 10_000);
    let actions = rig.hold(1);
    assert_eq!(started(&actions), []);
    assert_eq!(
        host_full(&actions, 1),
        Some((Resource::Disk, 4 * GIB, 3 * GIB))
    );
    let actions = rig.disk(5 * GIB, 10_000);
    let [(1, Step::Fetch, op)] = started(&actions)[..] else {
        panic!("no fetch: {actions:?}");
    };
    assert_eq!(rig.booked(), 4 * GIB);
    let actions = rig.finish(1, op);
    let [(1, Step::Restore, op)] = started(&actions)[..] else {
        panic!("no restore: {actions:?}");
    };
    rig.finish(1, op);
    assert_eq!(rig.level(1), Level::Running);
    // Its pager still fills the memory image while the guest runs.
    rig.disk(4 * GIB, 10_000);
    assert_eq!(rig.booked(), 4 * GIB);
    rig.send(Input::Hydrating {
        sandbox: SandboxId(1),
        hydrating: false,
    });
    assert_eq!(rig.booked(), 4 * GIB, "until a reading shows it");
    rig.disk(2 * GIB, 10_000);
    assert_eq!(rig.booked(), GIB);
}

/// The disk is one file, whether the store or the guest writes it. The
/// fetched base memory and the next save are different files: neither can
/// borrow the other's reservation, even where their extents can be shared.
#[test]
fn a_remote_wake_books_one_disk_and_both_memory_images() {
    for copies in [1, 2] {
        let mut rig = Rig::new();
        let size = wake_size(copies);
        let need = size.disk + size.save + size.fetch;
        rig.disk(need + GIB - 1, 10_000);
        assert_eq!(
            rig.host.create_room(
                rig.now,
                SandboxId(1),
                size,
                rules(),
                true,
                DiskSpace::default(),
            ),
            CreateRoom::Short(Resource::Disk, need, need - 1),
            "adopt checks the same reservation as a wake"
        );
        rig.add_sized(1, State::new(Level::Remote, Durability::Remote, true), size);
        assert_eq!(
            host_full(&rig.hold(1), 1),
            Some((Resource::Disk, need, need - 1))
        );
        let actions = rig.disk(need + GIB, 10_000);
        assert!(matches!(started(&actions)[..], [(1, Step::Fetch, _)]));
        assert_eq!(rig.booked(), need);
        assert_eq!(rig.host.disk().unwrap().booked.inodes, 32);
        if copies == 1 {
            assert_eq!(need + size.disk, 103_481_868_288, "old double-disk booking");
            assert_eq!(need, 68_987_912_192, "64.25 GiB, or 68.99 GB");
        } else {
            assert_eq!(need, 86_167_781_376, "80.25 GiB without shared extents");
        }
    }
}

fn wake_size(save_copies: u64) -> Size {
    const EXTRA: u64 = 64 << 20;
    Size {
        disk: 32 * GIB + 32 * GIB / 256,
        save: 16 * GIB * save_copies + EXTRA,
        fetch: 16 * GIB + EXTRA,
        ..Size::whole(16 * GIB)
    }
}

#[test]
fn a_files_only_fetch_needs_no_memory_image_even_when_the_next_save_will() {
    let size = wake_size(1);
    for policy in [SleepPolicy::new(SleepRules::RECOMMENDED).unwrap(), rules()] {
        let mut rig = Rig::new();
        let next_save = if policy.saves() { size.save } else { 0 };
        let need = size.disk + (64 << 20) + next_save;
        rig.add_with(
            1,
            State::new(Level::Remote, Durability::Remote, false),
            size,
            policy,
        );
        rig.disk(need + GIB - 1, 10_000);
        assert_eq!(
            host_full(&rig.hold(1), 1),
            Some((Resource::Disk, need, need - 1))
        );
        let [(1, Step::Fetch, op)] = started(&rig.disk(need + GIB, 10_000))[..] else {
            panic!("the files fit")
        };
        assert_eq!(rig.booked(), need);
        rig.send(Input::Finished {
            sandbox: SandboxId(1),
            op,
            outcome: Outcome::Failed(compute_core::Failure::Transient),
            wrote: true,
        });
        assert_eq!(rig.booked(), need + size.disk + (64 << 20));
        rig.disk(need + GIB, 10_000);
        let [(1, Step::Fetch, retry)] = started(&rig.at(60))[..] else {
            panic!("retry did not fetch")
        };
        let [(1, Step::Boot, boot)] = started(&rig.finish(1, retry))[..] else {
            panic!("files alone boot fresh")
        };
        rig.finish(1, boot);
        assert_eq!(rig.booked(), need, "unread writes still count");
        rig.disk(need + GIB, 10_000);
        assert_eq!(rig.booked(), size.disk + next_save, "no pager to wait for");
    }
}

#[test]
fn a_hydrating_wake_books_only_the_disk_headroom_as_chunks_land() {
    let mut rig = Rig::new();
    let size = wake_size(1);
    let remote = State::new(Level::Remote, Durability::Remote, true);
    rig.add_sized(1, remote, size);
    rig.disk(128 * GIB, 10_000);
    let [(1, Step::Fetch, op)] = started(&rig.hold(1))[..] else {
        panic!("no fetch")
    };
    let [(1, Step::Restore, op)] = started(&rig.finish(1, op))[..] else {
        panic!("no restore")
    };
    rig.finish(1, op);
    let mut previous = size.disk;
    // The disk is fetched whole before Restore; the memory pager still
    // fills its image as the guest writes more chunks of the same disk.
    for held in [8 * GIB, 16 * GIB, 32 * GIB] {
        let headroom = size.disk - held;
        rig.send(Input::DiskGrowth {
            sandbox: SandboxId(1),
            bytes: headroom,
        });
        assert_eq!(
            rig.booked(),
            previous + size.save + size.fetch,
            "unread writes remain booked"
        );
        rig.disk(128 * GIB - held, 10_000);
        assert_eq!(rig.booked(), headroom + size.save + size.fetch);
        assert!(rig.booked() >= size.disk - held + 2 * 16 * GIB);
        previous = headroom;
    }
    rig.send(Input::Hydrating {
        sandbox: SandboxId(1),
        hydrating: false,
    });
    rig.disk(80 * GIB, 10_000);
    assert_eq!(rig.booked(), previous + size.save);
}

#[test]
fn a_local_wake_after_pause_uses_the_measured_disk_not_its_old_bound() {
    let mut rig = Rig::new();
    let size = wake_size(1);
    rig.add_sized(1, saved(), size);
    rig.disk(128 * GIB, 10_000);
    wake(&mut rig, 1);
    rig.release(1);
    let [(1, Step::Pause, op)] = started(&rig.at(10))[..] else {
        panic!("no pause")
    };
    rig.finish(1, op);
    // After trimming, the stopped disk still holds 24 GiB. Admission
    // needs only its remaining headroom and the next save (24.1875 GiB).
    let headroom = size.disk - 24 * GIB;
    rig.send(Input::DiskGrowth {
        sandbox: SandboxId(1),
        bytes: headroom,
    });
    rig.disk(headroom + size.save + GIB, 10_000);
    let actions = rig.hold(1);
    assert!(matches!(started(&actions)[..], [(1, Step::Resume, _)]));
    assert_eq!(rig.booked(), headroom + size.save);
    assert_eq!(rig.booked(), 25_971_130_368);
}

/// Remote files are replaced, not resumed in place. A measurement from
/// an earlier local copy must not reduce either admission or the booking
/// carried past Fetch into Restore, even after a retry.
#[test]
fn a_remote_wake_cannot_reuse_an_earlier_files_headroom() {
    let mut rig = Rig::new();
    let size = wake_size(1);
    rig.add_sized(1, State::new(Level::Remote, Durability::Remote, true), size);
    rig.send(Input::DiskGrowth {
        sandbox: SandboxId(1),
        bytes: GIB,
    });
    rig.disk(128 * GIB, 10_000);
    let [(1, Step::Fetch, op)] = started(&rig.hold(1))[..] else {
        panic!("no fetch")
    };
    assert_eq!(rig.booked(), size.disk + size.save + size.fetch);
    rig.finish(1, op);
    assert_eq!(rig.booked(), size.disk + size.save + size.fetch);
}

#[test]
fn a_failed_fetch_keeps_unread_disk_writes_beside_the_next_attempt() {
    let mut rig = Rig::new();
    let size = wake_size(1);
    let need = size.disk + size.save + size.fetch;
    rig.add_sized(1, State::new(Level::Remote, Durability::Remote, true), size);
    rig.disk(256 * GIB, 10_000);
    let [(1, Step::Fetch, op)] = started(&rig.hold(1))[..] else {
        panic!("no fetch")
    };
    rig.send(Input::Finished {
        sandbox: SandboxId(1),
        op,
        outcome: Outcome::Failed(compute_core::Failure::Transient),
        wrote: true,
    });
    assert_eq!(
        rig.booked(),
        need + size.disk + size.fetch,
        "the failed attempt may have written both files since the reading"
    );
    let actions = rig.at(60);
    assert!(matches!(started(&actions)[..], [(1, Step::Fetch, _)]));
    assert_eq!(rig.booked(), need + size.disk + size.fetch);
    rig.disk(256 * GIB - size.disk - size.fetch, 10_000);
    assert_eq!(
        rig.booked(),
        need,
        "only future writes remain after the reading"
    );
}

/// The host agent sends the end of a hydration before the disk reading it
/// takes after it, in one batch: that reading shows what the copy took.
#[test]
fn a_hydration_end_and_a_disk_reading_in_one_batch_count_the_copy_once() {
    let mut rig = Rig::new();
    let size = Size {
        fetch: 3 * GIB,
        ..Size::whole(GIB)
    };
    rig.add_sized(1, State::new(Level::Remote, Durability::Remote, true), size);
    rig.disk(10 * GIB, 10_000);
    let actions = rig.hold(1);
    let [(1, Step::Fetch, op)] = started(&actions)[..] else {
        panic!("no fetch: {actions:?}");
    };
    let actions = rig.finish(1, op);
    let [(1, Step::Restore, op)] = started(&actions)[..] else {
        panic!("no restore: {actions:?}");
    };
    rig.finish(1, op);
    let mut out = Vec::new();
    rig.host.handle_all(
        rig.now,
        [
            Input::Hydrating {
                sandbox: SandboxId(1),
                hydrating: false,
            },
            Input::Disk {
                available: DiskSpace {
                    bytes: 7 * GIB,
                    inodes: 10_000,
                },
            },
        ],
        &mut out,
    );
    assert_eq!(rig.booked(), GIB, "only its next save");
}

/// A new sandbox's first files are written before the core knows the
/// sandbox: they are booked from before the copy starts until a reading
/// taken after it ended, and a copy that does not fit is refused.
#[test]
fn writes_outside_steps_stay_booked_until_a_reading_shows_them() {
    let mut rig = Rig::new();
    let copy = DiskSpace {
        bytes: 2 * GIB,
        inodes: 16,
    };
    assert!(
        rig.host.disk_shortage(copy).is_some(),
        "nothing fits before a reading"
    );
    // 4 GiB available, 1 GiB of it reserved.
    rig.disk(4 * GIB, 10_000);
    assert_eq!(rig.host.disk_shortage(copy), None);
    rig.send(Input::Writes {
        key: SandboxId(9),
        disk: copy,
    });
    assert_eq!(rig.booked(), 2 * GIB);
    assert_eq!(
        rig.host.disk_shortage(copy),
        Some((Resource::Disk, 2 * GIB, GIB))
    );
    rig.send(Input::Writes {
        key: SandboxId(9),
        disk: DiskSpace::default(),
    });
    assert_eq!(rig.booked(), 2 * GIB, "until a reading shows the copy");
    rig.disk(2 * GIB, 10_000);
    assert_eq!(rig.booked(), 0);
}

#[test]
fn a_fetch_that_fails_keeps_its_booking_for_its_retry_and_gives_it_up_with_its_wake() {
    let mut rig = Rig::new();
    let size = Size {
        fetch: 3 * GIB,
        ..Size::whole(GIB)
    };
    rig.add_sized(1, State::new(Level::Remote, Durability::Remote, true), size);
    rig.disk(10 * GIB, 10_000);
    let actions = rig.hold(1);
    let [(1, Step::Fetch, op)] = started(&actions)[..] else {
        panic!("no fetch: {actions:?}");
    };
    rig.send(Input::Finished {
        sandbox: SandboxId(1),
        op,
        outcome: Outcome::Failed(compute_core::Failure::Transient),
        wrote: true,
    });
    assert_eq!(rig.level(1), Level::Remote);
    // Its wake is still admitted and retries without asking again, so it
    // keeps what it booked.
    rig.disk(10 * GIB, 10_000);
    assert_eq!(rig.booked(), 4 * GIB);
    // Removed: what it booked stays until its removal has ended and a
    // reading after that shows what the failed fetch wrote.
    rig.send(Input::Remove {
        sandbox: SandboxId(1),
    });
    assert_eq!(rig.booked(), 4 * GIB);
    rig.disk(10 * GIB, 10_000);
    assert_eq!(rig.booked(), 4 * GIB);
    rig.send(Input::Unmanaged {
        sandbox: SandboxId(1),
        bytes: 0,
        cpu: 0,
    });
    rig.disk(10 * GIB, 10_000);
    assert_eq!(rig.booked(), 0);
}

#[test]
fn a_spare_vm_keeps_what_it_wrote_booked_until_the_next_reading() {
    let mut rig = Rig::new();
    rig.disk(10 * GIB, 10_000);
    let spare = SandboxId(9);
    let copy = DiskSpace {
        bytes: 2 * GIB,
        inodes: 4,
    };
    assert!(rig.host.spare_fits(GIB, copy, 0, Claims::default()));
    rig.send(Input::Spare {
        sandbox: spare,
        bytes: GIB,
        disk: copy,
        filling: true,
        cpu: 0,
    });
    assert_eq!(rig.booked(), 2 * GIB);
    // Filled: it writes nothing more, but its copy shows only in the next
    // reading.
    rig.send(Input::Spare {
        sandbox: spare,
        bytes: GIB,
        disk: DiskSpace::default(),
        filling: false,
        cpu: 0,
    });
    assert_eq!(rig.booked(), 2 * GIB);
    rig.disk(8 * GIB, 10_000);
    assert_eq!(rig.booked(), 0);
}

/// A removed sandbox's VM writes until the host agent has ended it, which
/// it reports as an unmanaged VM ending: until then what it booked stays
/// booked whatever readings show, and only a reading after it ended gives
/// it up.
#[test]
fn a_removed_vm_keeps_its_booking_until_it_has_ended() {
    let mut rig = Rig::new();
    let size = Size {
        disk: 4 * GIB,
        ..Size::whole(GIB)
    };
    rig.add_sized(1, saved(), size);
    rig.add_sized(2, saved(), size);
    // Room for one wake's save and disk growth, not two.
    rig.disk(8 * GIB, 10_000);
    wake(&mut rig, 1);
    let actions = rig.send(Input::Remove {
        sandbox: SandboxId(1),
    });
    assert!(actions.contains(&Action::Destroy {
        sandbox: SandboxId(1)
    }));
    assert_eq!(rig.booked(), 5 * GIB);
    // Its VM still runs: a reading shows nothing of what it may write.
    rig.disk(8 * GIB, 10_000);
    assert_eq!(rig.booked(), 5 * GIB);
    let actions = rig.hold(2);
    assert_eq!(started(&actions), []);
    assert_eq!(
        host_full(&actions, 2),
        Some((Resource::Disk, 5 * GIB, 2 * GIB))
    );

    // Ended: what it wrote shows in the next reading.
    rig.send(Input::Unmanaged {
        sandbox: SandboxId(1),
        bytes: 0,
        cpu: 0,
    });
    assert_eq!(rig.booked(), 5 * GIB);
    let actions = rig.disk(8 * GIB, 10_000);
    assert!(
        matches!(started(&actions)[..], [(2, Step::Restore, _)]),
        "{actions:?}"
    );
}

/// A spare VM whose removal stopped part way may still be filling, and
/// writing: its disk booking lasts until it is gone.
#[test]
fn a_spare_vm_that_could_not_be_ended_keeps_its_booking() {
    let mut rig = Rig::new();
    rig.disk(10 * GIB, 10_000);
    let spare = SandboxId(9);
    let copy = DiskSpace {
        bytes: 2 * GIB,
        inodes: 4,
    };
    rig.send(Input::Spare {
        sandbox: spare,
        bytes: GIB,
        disk: copy,
        filling: true,
        cpu: 0,
    });
    rig.send(Input::Unmanaged {
        sandbox: spare,
        bytes: GIB,
        cpu: 0,
    });
    rig.disk(10 * GIB, 10_000);
    assert_eq!(rig.booked(), 2 * GIB, "it may still write");
    rig.send(Input::Unmanaged {
        sandbox: spare,
        bytes: 0,
        cpu: 0,
    });
    assert_eq!(rig.booked(), 2 * GIB, "what it wrote shows in a reading");
    rig.disk(8 * GIB, 10_000);
    assert_eq!(rig.booked(), 0);
}
