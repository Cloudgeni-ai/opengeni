use std::collections::HashSet;

use super::{
    Capacity, ClassId, Demand, Fleet, HostId, HostInfo, HostState, Offers, Prefer, Rng, ShapeKey,
    ZoneId,
};

const SHAPE: ShapeKey = ShapeKey(42);

fn info(zone: u16) -> HostInfo {
    HostInfo {
        zone: ZoneId(zone),
        class: ClassId(0),
        huge_pages: false,
        offers: Offers::NONE,
    }
}

fn capacity(free_mib: u64) -> Capacity {
    Capacity {
        memory_mib: 64 * 1024,
        free_memory_mib: free_mib,
        reclaimable_memory_mib: 0,
        cpu_millis: 64_000,
        free_cpu_millis: 64_000,
        vcpus_awake: 0,
        free_disk_mib: 100_000,
        checkpoint_disk_mib: 0,
        ready: Vec::new(),
        sandboxes: 0,
    }
}

fn demand(memory_mib: u64) -> Demand {
    Demand {
        memory_mib,
        memory_max_mib: memory_mib * 2,
        cpu_millis: 0,
        vcpus: 0,
        disk_mib: 1_000,
        reach: Offers::NONE,
        prefer: Prefer::Any,
    }
}

fn fleet(hosts: u64, free_mib: u64) -> Fleet {
    let mut fleet = Fleet::new();
    for id in 0..hosts {
        #[allow(clippy::cast_possible_truncation)]
        let zone = (id % 3) as u16;
        fleet.upsert(HostId(id), info(zone), HostState::Live, capacity(free_mib));
    }
    fleet
}

#[test]
fn only_live_hosts_that_fit_and_were_not_excluded_are_chosen() {
    let mut fleet = fleet(4, 1_000);
    fleet.update(HostId(0), capacity(100));
    fleet.set_state(HostId(1), HostState::Lost);
    fleet.set_state(HostId(2), HostState::Draining);
    let mut rng = Rng::new(1);
    for _ in 0..200 {
        let placed = fleet
            .place(&demand(500), &HashSet::new(), &mut rng)
            .unwrap();
        assert_eq!(placed.host, HostId(3));
    }
    // When none fits by the view, a live host is asked anyway, and only
    // once every live host has refused is nothing left.
    let asked = fleet
        .place(&demand(500), &HashSet::from([HostId(3)]), &mut rng)
        .unwrap();
    assert_eq!(asked.host, HostId(0));
    assert_eq!(
        fleet.place(
            &demand(500),
            &HashSet::from([HostId(3), HostId(0)]),
            &mut rng
        ),
        None
    );
    for _ in 0..50 {
        let host = fleet
            .place(&demand(5_000), &HashSet::new(), &mut rng)
            .unwrap()
            .host;
        assert!(host == HostId(0) || host == HostId(3), "asked {host:?}");
    }
    let mut disk = demand(500);
    disk.disk_mib = 1_000_000;
    assert!(fleet.place(&disk, &HashSet::new(), &mut rng).is_some());
    // No host's memory could ever hold it.
    assert_eq!(
        fleet.place(&demand(100_000), &HashSet::new(), &mut rng),
        None
    );
}

#[test]
fn a_host_found_by_walking_the_pool_when_few_fit() {
    let mut fleet = fleet(5_000, 100);
    fleet.update(HostId(4_321), capacity(10_000));
    let mut rng = Rng::new(9);
    for _ in 0..50 {
        assert_eq!(
            fleet
                .place(&demand(1_000), &HashSet::new(), &mut rng)
                .unwrap()
                .host,
            HostId(4_321)
        );
    }
}

/// Disk that running checkpoints would give up is used only once no other
/// host has room, however much better the host is otherwise, then on the
/// host that ends the least of them, and before a host that has none.
#[test]
fn checkpoints_give_way_only_where_no_host_has_room_without() {
    let mut fleet = fleet(4, 1_000);
    let short = |free_disk_mib, checkpoint_disk_mib, free_mib| Capacity {
        free_disk_mib,
        checkpoint_disk_mib,
        ..capacity(free_mib)
    };
    fleet.update(HostId(0), short(300, 5_000, 30_000));
    fleet.update(HostId(2), short(300, 0, 60_000));
    // It would end more of them, for all the memory it has free.
    fleet.update(HostId(3), short(200, 50_000, 60_000));
    let mut rng = Rng::new(5);
    let demand = demand(500);
    for _ in 0..200 {
        let placed = fleet.place(&demand, &HashSet::new(), &mut rng).unwrap();
        assert_eq!(placed.host, HostId(1));
    }
    let refused = HashSet::from([HostId(1)]);
    for _ in 0..200 {
        let placed = fleet.place(&demand, &refused, &mut rng).unwrap();
        assert_eq!(placed.host, HostId(0));
    }
    assert!(fleet.fits_now(&demand, &refused));
    let refused = HashSet::from([HostId(1), HostId(3)]);
    // A sandbox placed there takes what is free first, then theirs.
    let placed = fleet.place(&demand, &refused, &mut rng).unwrap();
    fleet.reserve(placed, &demand);
    let (_, _, left) = fleet.get(HostId(0)).unwrap();
    assert_eq!((left.free_disk_mib, left.checkpoint_disk_mib), (0, 4_300));
    for _ in 0..4 {
        assert!(fleet.fits_now(&demand, &refused));
        fleet.reserve(placed, &demand);
    }
    assert!(!fleet.fits_now(&demand, &refused));
}

/// Of hosts that would end as much for it, the better one gets it.
#[test]
fn of_hosts_that_end_as_much_the_better_one_is_chosen() {
    let mut fleet = fleet(3, 1_000);
    for (host, free_mib) in [(0, 10_000), (1, 30_000), (2, 20_000)] {
        let short = Capacity {
            free_disk_mib: 300,
            checkpoint_disk_mib: 5_000,
            ..capacity(free_mib)
        };
        fleet.update(HostId(host), short);
    }
    let mut rng = Rng::new(5);
    for _ in 0..50 {
        let placed = fleet.place(&demand(500), &HashSet::new(), &mut rng);
        assert_eq!(placed.unwrap().host, HostId(1));
    }
}

/// A search that every host refuses asks each live host once, in time
/// that grows with the square of the fleet at most: every try walks the
/// pool once and checks what was tried in constant time.
#[test]
fn a_search_every_host_refuses_asks_each_once() {
    const HOSTS: u64 = 2_000;
    let fleet = fleet(HOSTS, 100);
    let mut rng = Rng::new(3);
    let mut asked = HashSet::new();
    let started = std::time::Instant::now();
    while let Some(placed) = fleet.place(&demand(1_000), &asked, &mut rng) {
        assert!(asked.insert(placed.host), "{:?} asked twice", placed.host);
    }
    assert_eq!(asked.len() as u64, HOSTS);
    assert!(
        started.elapsed() < std::time::Duration::from_secs(20),
        "{:?}",
        started.elapsed()
    );
}

#[test]
fn a_host_with_a_ready_clone_is_preferred() {
    let mut fleet = fleet(50, 8_000);
    let mut ready = capacity(2_000);
    ready.ready = vec![(SHAPE, 2)];
    fleet.update(HostId(7), ready);
    let mut wanted = demand(1_000);
    wanted.prefer = Prefer::ReadyClone(SHAPE);
    let mut rng = Rng::new(3);
    let placed = fleet.place(&wanted, &HashSet::new(), &mut rng).unwrap();
    assert_eq!(placed.host, HostId(7));
    assert!(placed.ready);
    // Using both clones takes the host out of the ready set.
    fleet.reserve(placed, &wanted);
    fleet.reserve(placed, &wanted);
    let placed = fleet.place(&wanted, &HashSet::new(), &mut rng).unwrap();
    assert!(!placed.ready);
    assert_ne!(
        placed.host,
        HostId(7),
        "the host with less free memory won without a clone"
    );
}

#[test]
fn the_class_of_the_memory_image_is_preferred_then_any() {
    let mut fleet = fleet(30, 8_000);
    let other = HostInfo {
        class: ClassId(5),
        ..info(1)
    };
    fleet.upsert(HostId(99), other, HostState::Live, capacity(1_000));
    let mut wanted = demand(500);
    wanted.prefer = Prefer::Class(ClassId(5));
    let mut rng = Rng::new(4);
    let placed = fleet.place(&wanted, &HashSet::new(), &mut rng).unwrap();
    assert_eq!(placed.host, HostId(99));
    assert!(placed.same_class);
    let placed = fleet
        .place(&wanted, &HashSet::from([HostId(99)]), &mut rng)
        .unwrap();
    assert!(!placed.same_class);
}

#[test]
fn an_adopt_goes_to_its_class_even_past_ready_clones_and_more_memory() {
    // Every host of class 0 has a ready clone and eight times the memory;
    // the one of the image's class has neither.
    let mut fleet = Fleet::new();
    for id in 0..30 {
        let mut roomy = capacity(8_000);
        roomy.ready = vec![(SHAPE, 4)];
        fleet.upsert(
            HostId(id),
            info(u16::try_from(id % 3).unwrap()),
            HostState::Live,
            roomy,
        );
    }
    let image_class = HostInfo {
        class: ClassId(5),
        ..info(1)
    };
    fleet.upsert(HostId(99), image_class, HostState::Live, capacity(1_000));
    let mut wanted = demand(500);
    wanted.prefer = Prefer::Class(ClassId(5));
    let mut rng = Rng::new(9);
    for _ in 0..50 {
        let placed = fleet.place(&wanted, &HashSet::new(), &mut rng).unwrap();
        assert_eq!(
            placed.host,
            HostId(99),
            "a ready clone won over the image's class"
        );
        assert!(placed.same_class && !placed.ready);
    }
}

#[test]
fn huge_page_hosts_need_all_the_guest_memory() {
    let mut fleet = Fleet::new();
    let huge = HostInfo {
        huge_pages: true,
        ..info(0)
    };
    fleet.upsert(HostId(1), huge, HostState::Live, capacity(1_500));
    fleet.upsert(HostId(2), info(1), HostState::Live, capacity(1_000));
    let mut rng = Rng::new(5);
    // 700 MiB requested, 1400 MiB at most: both fit.
    assert!(
        fleet
            .place(&demand(700), &HashSet::from([HostId(2)]), &mut rng)
            .is_some()
    );
    // 800 MiB requested fits the plain host, but the huge-page one needs
    // all 1600 MiB.
    for _ in 0..50 {
        assert_eq!(
            fleet
                .place(&demand(800), &HashSet::new(), &mut rng)
                .unwrap()
                .host,
            HostId(2)
        );
    }
    // A huge-page host whose memory could never hold all of it is not
    // asked at all.
    let small = Capacity {
        memory_mib: 1_500,
        ..capacity(1_500)
    };
    fleet.update(HostId(1), small);
    assert_eq!(
        fleet.place(&demand(800), &HashSet::from([HostId(2)]), &mut rng),
        None
    );
}

/// A sandbox that asks to reach offers goes only to a host that makes all
/// of them, however much room the others have, found by walking the pool
/// when the draws miss it; one that asks for none goes anywhere.
#[test]
fn a_sandbox_that_reaches_offers_goes_only_to_hosts_that_offer_them() {
    let mut fleet = fleet(100, 64 * 1024);
    let previews = Offers::NONE.with(0);
    let both = previews.with(5);
    let offering = |offers| HostInfo { offers, ..info(0) };
    fleet.upsert(HostId(7), offering(both), HostState::Live, capacity(1_000));
    fleet.upsert(
        HostId(8),
        offering(previews),
        HostState::Live,
        capacity(2_000),
    );
    let mut rng = Rng::new(9);
    let wanted = |reach| Demand {
        reach,
        ..demand(500)
    };
    for _ in 0..200 {
        let host = fleet
            .place(&wanted(previews), &HashSet::new(), &mut rng)
            .unwrap()
            .host;
        assert!([HostId(7), HostId(8)].contains(&host), "{host:?}");
        let host = fleet
            .place(&wanted(both), &HashSet::new(), &mut rng)
            .unwrap()
            .host;
        assert_eq!(host, HostId(7));
    }
    // Even when no host fits by the view, only hosts that offer it are
    // asked, and none is left once they refused.
    let host = fleet
        .place(
            &Demand {
                reach: both,
                ..demand(4_000)
            },
            &HashSet::new(),
            &mut rng,
        )
        .unwrap()
        .host;
    assert_eq!(host, HostId(7));
    assert_eq!(
        fleet.place(&wanted(both), &HashSet::from([HostId(7)]), &mut rng),
        None
    );
    assert_eq!(
        fleet.place(&wanted(Offers::NONE.with(6)), &HashSet::new(), &mut rng),
        None
    );
    assert!(
        fleet
            .place(&wanted(Offers::NONE), &HashSet::new(), &mut rng)
            .is_some()
    );
}

#[test]
fn reservations_spread_a_burst_evenly() {
    let mut fleet = fleet(100, 64 * 1024);
    let mut rng = Rng::new(6);
    let wanted = demand(256);
    for _ in 0..10_000 {
        let placed = fleet.place(&wanted, &HashSet::new(), &mut rng).unwrap();
        fleet.reserve(placed, &wanted);
    }
    let counts: Vec<u32> = fleet.hosts().map(|(_, _, _, c)| c.sandboxes).collect();
    let (least, most) = (counts.iter().min().unwrap(), counts.iter().max().unwrap());
    // Two choices keep the spread within a few sandboxes of the mean (100).
    assert!(*least >= 90 && *most <= 110, "spread {least}..{most}");
}

#[test]
fn the_view_steers_but_never_refuses() {
    // One host with room for two by its report: creates and removes in
    // quick succession leave reservations its next report may not clear,
    // and a report can still book a sandbox removed since.
    let mut one = fleet(1, 2_000);
    let mut rng = Rng::new(3);
    let wanted = demand(1_000);
    for _ in 0..5 {
        let placed = one.place(&wanted, &HashSet::new(), &mut rng).unwrap();
        assert_eq!(placed.host, HostId(0));
        one.reserve(placed, &wanted);
    }
    assert_eq!(one.get(HostId(0)).unwrap().2.free_memory_mib, 0);
    // The host is still asked; once it refuses, nothing is left.
    assert_eq!(
        one.place(&wanted, &HashSet::from([HostId(0)]), &mut rng),
        None
    );
    // More than its report says it has free: still asked.
    assert_eq!(
        one.place(&demand(3_000), &HashSet::new(), &mut rng)
            .unwrap()
            .host,
        HostId(0)
    );

    // With a host that fits after what was sent, that one is chosen.
    let mut two = fleet(2, 2_000);
    for _ in 0..2 {
        two.reserve(
            super::Placement {
                host: HostId(0),
                ready: false,
                same_class: false,
            },
            &wanted,
        );
    }
    for _ in 0..100 {
        assert_eq!(
            two.place(&wanted, &HashSet::new(), &mut rng).unwrap().host,
            HostId(1)
        );
    }
    // A report resets what was counted.
    two.update(HostId(0), capacity(2_000));
    assert_eq!(two.get(HostId(0)).unwrap().2.free_memory_mib, 2_000);
}

#[test]
fn memory_idle_saved_sandboxes_hold_counts_as_free_but_free_memory_goes_first() {
    // Both hosts are full, host 0 of idle sandboxes whose state is saved:
    // it frees their memory for a wake at once, so it fits.
    let mut idle = capacity(0);
    idle.reclaimable_memory_mib = 3_000;
    let mut one = Fleet::new();
    one.upsert(HostId(0), info(0), HostState::Live, idle.clone());
    one.upsert(HostId(1), info(1), HostState::Live, capacity(0));
    let mut rng = Rng::new(4);
    let wanted = demand(1_000);
    for _ in 0..100 {
        assert_eq!(
            one.place(&wanted, &HashSet::new(), &mut rng).unwrap().host,
            HostId(0)
        );
    }
    let placed = one.place(&wanted, &HashSet::new(), &mut rng).unwrap();

    // What was sent takes free memory first, then what it would free.
    let mut partly = idle.clone();
    partly.free_memory_mib = 500;
    one.update(HostId(0), partly);
    one.reserve(placed, &wanted);
    let left = one.get(HostId(0)).unwrap().2;
    assert_eq!(
        (left.free_memory_mib, left.reclaimable_memory_mib),
        (0, 2_500)
    );

    // A host with free memory is better than one that would have to end
    // idle VM processes, which then stay in memory, waking fastest.
    let mut two = Fleet::new();
    let mut more_idle = capacity(1_000);
    more_idle.reclaimable_memory_mib = 50_000;
    two.upsert(HostId(0), info(0), HostState::Live, more_idle);
    two.upsert(HostId(1), info(1), HostState::Live, capacity(2_000));
    for _ in 0..100 {
        assert_eq!(
            two.place(&wanted, &HashSet::new(), &mut rng).unwrap().host,
            HostId(1)
        );
    }
}

/// Hosts of different sizes fill by the share of their room free, not by
/// the amount: a host with twice the memory but half the processors, one
/// 12 GiB runner already on it, does not take every runner while a
/// smaller host sits idle.
#[test]
fn hosts_of_different_sizes_fill_by_the_share_of_their_room_free() {
    let runner = Demand {
        cpu_millis: 1_200,
        ..demand(12_288)
    };
    let big = Capacity {
        memory_mib: 57_600,
        free_memory_mib: 57_600 - 12_288,
        cpu_millis: 15_000,
        free_cpu_millis: 15_000 - 1_200,
        ..capacity(0)
    };
    let small = Capacity {
        memory_mib: 29_760,
        free_memory_mib: 29_760,
        cpu_millis: 30_000,
        free_cpu_millis: 30_000,
        ..capacity(0)
    };
    let mut fleet = Fleet::new();
    fleet.upsert(HostId(0), info(0), HostState::Live, big);
    fleet.upsert(HostId(1), info(1), HostState::Live, small);
    let mut rng = Rng::new(9);
    // By amount, the big host (45 GiB free) would take the next two.
    let mut order = Vec::new();
    for _ in 0..3 {
        let placed = fleet.place(&runner, &HashSet::new(), &mut rng).unwrap();
        order.push(placed.host);
        fleet.reserve(placed, &runner);
    }
    assert_eq!(order, [HostId(1), HostId(0), HostId(1)]);

    // A host whose processor time is mostly promised has less of its room
    // free than one with less memory free and every processor spare.
    let mut fleet = Fleet::new();
    let busy = Capacity {
        cpu_millis: 8_000,
        free_cpu_millis: 1_000,
        ..capacity(60_000)
    };
    let spare = Capacity {
        cpu_millis: 8_000,
        free_cpu_millis: 8_000,
        ..capacity(30_000)
    };
    fleet.upsert(HostId(0), info(0), HostState::Live, busy);
    fleet.upsert(HostId(1), info(1), HostState::Live, spare);
    for _ in 0..100 {
        assert_eq!(
            fleet
                .place(&demand(1_000), &HashSet::new(), &mut rng)
                .unwrap()
                .host,
            HostId(1)
        );
    }

    // Equal shares free: the host with more memory free is better.
    let mut fleet = Fleet::new();
    let larger = Capacity {
        memory_mib: 128 * 1024,
        ..capacity(128 * 1024)
    };
    fleet.upsert(HostId(0), info(0), HostState::Live, capacity(64 * 1024));
    fleet.upsert(HostId(1), info(1), HostState::Live, larger);
    for _ in 0..100 {
        assert_eq!(
            fleet
                .place(&demand(1_000), &HashSet::new(), &mut rng)
                .unwrap()
                .host,
            HostId(1)
        );
    }
}

/// A VM guaranteed little processor time can still keep all its
/// processors busy, as a build runner does: the second of two goes to the
/// host whose processors the first does not already share, though the
/// other host has the larger share of its memory free, and neither is ever
/// refused for its processors.
#[test]
fn awake_vms_spread_by_the_processors_they_have() {
    let runner = Demand {
        cpu_millis: 1_270,
        vcpus: 12,
        ..demand(12_288)
    };
    // Sixteen processors and more memory free, by share and amount.
    let fewer_processors = Capacity {
        memory_mib: 58_965,
        free_memory_mib: 45_780,
        cpu_millis: 15_000,
        free_cpu_millis: 15_000,
        ..capacity(0)
    };
    // Thirty-two processors and a smaller share of its memory free: by
    // that share alone, the second runner would join the first.
    let more_processors = Capacity {
        memory_mib: 50_000,
        free_memory_mib: 26_000,
        cpu_millis: 30_000,
        free_cpu_millis: 30_000,
        ..capacity(0)
    };
    let mut fleet = Fleet::new();
    fleet.upsert(
        HostId(0),
        info(0),
        HostState::Live,
        fewer_processors.clone(),
    );
    fleet.upsert(HostId(1), info(1), HostState::Live, more_processors);
    let mut rng = Rng::new(3);
    let mut order = Vec::new();
    for _ in 0..4 {
        let placed = fleet.place(&runner, &HashSet::new(), &mut rng).unwrap();
        order.push(placed.host);
        fleet.reserve(placed, &runner);
    }
    // The third goes where processors are shared least; the fourth
    // fits only where memory is left, and shares them there.
    assert_eq!(order, [HostId(0), HostId(1), HostId(1), HostId(0)]);
    let (_, _, capacity) = fleet.get(HostId(0)).unwrap();
    assert_eq!(
        capacity.vcpus_awake, 24,
        "more than it has, and not refused"
    );

    // Two hosts alike but for the processors their awake VMs have: the
    // one with fewer of them taken is better.
    let mut fleet = Fleet::new();
    let shared = Capacity {
        vcpus_awake: 8,
        ..fewer_processors_with(30_000)
    };
    fleet.upsert(HostId(0), info(0), HostState::Live, shared);
    fleet.upsert(
        HostId(1),
        info(1),
        HostState::Live,
        fewer_processors_with(30_000),
    );
    for _ in 0..100 {
        let placed = fleet.place(&runner, &HashSet::new(), &mut rng).unwrap();
        assert_eq!(placed.host, HostId(1));
    }

    // A host of an earlier release tells none: as if no VM shared them.
    let mut fleet = Fleet::new();
    fleet.upsert(HostId(0), info(0), HostState::Live, fewer_processors);
    let placed = fleet.place(&runner, &HashSet::new(), &mut rng).unwrap();
    assert_eq!(placed.host, HostId(0));
}

fn fewer_processors_with(free_memory_mib: u64) -> Capacity {
    Capacity {
        memory_mib: 58_965,
        free_memory_mib,
        cpu_millis: 15_000,
        free_cpu_millis: 15_000,
        ..capacity(0)
    }
}

#[test]
fn the_two_candidates_come_from_different_zones() {
    // Zone 0 has one host with plenty of room, zone 1 many with a little:
    // drawing two from the same zone would rarely see the big one.
    let mut fleet = Fleet::new();
    fleet.upsert(HostId(0), info(0), HostState::Live, capacity(50_000));
    for id in 1..=40 {
        fleet.upsert(HostId(id), info(1), HostState::Live, capacity(1_000));
    }
    let mut rng = Rng::new(8);
    let big = (0..1_000)
        .filter(|_| {
            fleet
                .place(&demand(100), &HashSet::new(), &mut rng)
                .unwrap()
                .host
                == HostId(0)
        })
        .count();
    // It is picked whenever it is drawn at all.
    assert!(big > 250, "picked {big} times in 1000");
}

#[test]
fn removed_and_replaced_hosts_leave_no_trace_in_the_indexes() {
    let mut fleet = fleet(10, 4_000);
    let mut ready = capacity(4_000);
    ready.ready = vec![(SHAPE, 1)];
    fleet.update(HostId(3), ready.clone());
    fleet.remove(HostId(3));
    assert_eq!(fleet.len(), 9);
    let mut wanted = demand(100);
    wanted.prefer = Prefer::ReadyClone(SHAPE);
    let mut rng = Rng::new(2);
    for _ in 0..100 {
        let placed = fleet.place(&wanted, &HashSet::new(), &mut rng).unwrap();
        assert!(!placed.ready);
        assert_ne!(placed.host, HostId(3));
    }
    // The freed slot is reused by the next host.
    fleet.upsert(HostId(77), info(0), HostState::Live, ready);
    assert!(
        fleet
            .place(&wanted, &HashSet::new(), &mut rng)
            .unwrap()
            .ready
    );
    assert!(fleet.ready.values().all(|pool| pool.len() > 0));
    fleet.set_state(HostId(77), HostState::Lost);
    assert!(fleet.ready.is_empty());
    assert_eq!(fleet.emptiest(|_| true), Some(HostId(0)));
}
