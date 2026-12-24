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
