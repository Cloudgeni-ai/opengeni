use super::*;

/// Disk that only the end of a checkpoint frees takes no sandbox while
/// another host has room, and does once none has.
#[test]
fn checkpoints_end_for_a_sandbox_only_where_no_host_has_room() {
    let mut short = host(1);
    short.capacity.disk_free_mib = 512;
    short.capacity.disk_from_checkpoints_mib = 100_000;
    // It is the one placement likes better otherwise.
    short.capacity.memory_free_mib += 1_000;
    let mut roomy = host(1);
    roomy.id = HostId(2);
    roomy.info.name = "host-2".to_owned();
    let view = View::new(1, SILENT_AFTER);
    view.apply_all(&[short, roomy]);
    // Each takes its room, and the roomy one holds more than these.
    for _ in 0..8 {
        let placed = view.place(&demand(), &[], &HashSet::new()).unwrap();
        assert_eq!(placed.host, HostId(2));
    }
    let elsewhere = HashSet::from([HostId(2)]);
    assert!(view.has_room_now(&demand(), &[], &elsewhere));
    let placed = view.place(&demand(), &[], &elsewhere).unwrap();
    assert_eq!(placed.host, HostId(1));
}

/// No place is kept in room that only the end of a checkpoint frees, for a
/// sandbox that can run where it is. One whose free disk went since takes
/// that room instead, so no other sandbox is given it.
#[test]
fn a_place_is_kept_only_in_disk_that_is_free() {
    let view = View::new(1, SILENT_AFTER);
    let mut short = host(1);
    short.capacity.disk_free_mib = 512;
    short.capacity.disk_from_checkpoints_mib = 2048;
    view.apply(&[short.clone()]);
    let none = HashSet::new();
    assert!(view.has_room_now(&demand(), &[], &none));
    assert_eq!(view.fitting(&demand(), &[], &none), None);
    short.renewals = 2;
    short.arriving = vec![Arriving {
        sandbox: Id(compute_fleet::SandboxId(7)),
        memory_mib: 1024,
        cpu_millis: 1000,
        disk_mib: 1024,
        until_ms: now_ms() + 60_000,
        by: 1,
    }];
    view.apply(&[short.clone()]);
    // 512 free and 512 of the checkpoints' for that one, 1,536 left.
    assert!(view.has_room_now(&demand(), &[], &none));
    short.renewals = 3;
    short.capacity.disk_from_checkpoints_mib = 1024;
    view.apply(&[short]);
    assert!(!view.has_room_now(&demand(), &[], &none));
}

/// A kept place takes what is free first, and of the checkpoints' disk only
/// what it lacks, so nobody else is offered the room it has.
#[test]
fn a_kept_place_takes_free_disk_before_the_checkpoints() {
    let mut left = Capacity {
        free_disk_mib: 1024,
        checkpoint_disk_mib: 2048,
        ..Capacity::default()
    };
    let place = Arriving {
        sandbox: Id(compute_fleet::SandboxId(7)),
        memory_mib: 0,
        cpu_millis: 0,
        disk_mib: 768,
        until_ms: 2,
        by: 1,
    };
    let mut takes = || {
        crate::store::take(&mut left, &[place], 1);
        (left.free_disk_mib, left.checkpoint_disk_mib)
    };
    assert_eq!(takes(), (256, 2048));
    assert_eq!(takes(), (0, 1536));
}
