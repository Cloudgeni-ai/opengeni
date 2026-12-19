use super::*;

#[test]
fn changes_during_a_checkpoint_prevent_a_drain() {
    let rules = Shrinking {
        windowed: true,
        ..RULES
    };
    let group = three();
    let current = look(Instant::now(), NOW_MS, ScaleDecision::Shrink, &group);
    let mut shrinker = Shrinker::default();
    let mut changed = group.hosts.clone();
    for host in changed.values_mut() {
        host.awake = 1;
    }
    for (hosts, floor, demand, decision) in [
        (&changed, 1, 0, ScaleDecision::Shrink),
        (&group.hosts, 2, 0, ScaleDecision::Shrink),
        (&group.hosts, 1, 1, ScaleDecision::Shrink),
        (&group.hosts, 1, 0, ScaleDecision::Grow { to: 4 }),
    ] {
        assert_eq!(
            shrinker.confirm_window(
                &rules,
                &Look {
                    decision,
                    hosts,
                    ..current
                },
                floor,
                demand
            ),
            Step::Hold
        );
        assert!(shrinker.outgoing().is_none());
    }
    changed.get_mut("h-b").unwrap().awake = 0;
    changed.get_mut("h-a").unwrap().free_memory_mib += 1;
    assert_eq!(
        shrinker.confirm_window(
            &rules,
            &Look {
                hosts: &changed,
                ..current
            },
            1,
            0
        ),
        Step::Drain("h-b".into())
    );
}

#[test]
fn window_never_overrides_current_policy_floor_growth_or_awake_work() {
    let rules = Shrinking {
        windowed: true,
        ..RULES
    };
    let now = Instant::now();
    let mut group = three();
    let mut shrinker = Shrinker::default();
    for decision in [
        ScaleDecision::Hold,
        ScaleDecision::Grow { to: 4 },
        ScaleDecision::Shrink,
    ] {
        assert_eq!(
            shrinker.plan_with_window(&rules, &look(now, NOW_MS, decision, &group), true),
            Step::Hold
        );
    }
    let mut fresh = Shrinker::default();
    let mut current = look(now, NOW_MS, ScaleDecision::Shrink, &group);
    assert_eq!(fresh.plan_with_window(&rules, &current, false), Step::Hold);
    current.min_hosts = 3;
    assert_eq!(fresh.plan_with_window(&rules, &current, true), Step::Hold);
    for host in group.hosts.values_mut() {
        host.awake = 1;
    }
    assert!(!fresh.window_candidate(&rules, &look(now, NOW_MS, ScaleDecision::Shrink, &group)));
    assert_eq!(
        fresh.plan_with_window(
            &rules,
            &look(now, NOW_MS, ScaleDecision::Shrink, &group),
            true
        ),
        Step::Hold
    );
    group.hosts.get_mut("h-b").unwrap().awake = 0;
    assert!(fresh.window_candidate(&rules, &look(now, NOW_MS, ScaleDecision::Shrink, &group)));
    assert_eq!(
        fresh.plan_with_window(
            &rules,
            &look(now, NOW_MS, ScaleDecision::Shrink, &group),
            true
        ),
        Step::Drain("h-b".into())
    );
}

const RULES: Shrinking = Shrinking {
    windowed: false,
    after: Duration::from_secs(1800),
    drain_every: Duration::from_secs(30),
    drain_within: Duration::from_secs(6 * 3600),
    adopt_after: None,
    quiet: Duration::from_secs(600),
    rotate_after: None,
};
const ADOPTING: Shrinking = Shrinking {
    adopt_after: Some(Duration::from_secs(3600)),
    ..RULES
};
/// Hosts may run two weeks.
const ROTATING: Shrinking = Shrinking {
    rotate_after: Some(Duration::from_secs(14 * 24 * 3600)),
    ..RULES
};
const GIB: u64 = 1024;
/// The service's clock at every look but where a test says otherwise.
const NOW_MS: u64 = 1_800_000_000_000;

/// How a host of a test's group stands.
#[derive(Clone, Copy)]
enum Is {
    Live,
    /// Drained by the leader, at this time by the service's clock.
    Ours(u64),
    /// Drained by someone else.
    Theirs,
    /// Live, taken back by a leader as too slow to drain, at this time by
    /// the service's clock.
    TakenBack(u64),
}

use Is::{Live, Ours, TakenBack, Theirs};

fn member(name: &str) -> Member {
    Member {
        name: name.to_owned(),
        id: None,
        stopped: false,
        idle: true,
        leaving: false,
    }
}

fn host(free_gib: u64, is: Is) -> GroupHost {
    GroupHost {
        draining: !matches!(is, Live | TakenBack(_)),
        memory_mib: 30 * GIB,
        free_memory_mib: free_gib * GIB,
        unreclaimed_free_mib: free_gib * GIB,
        sandboxes: 0,
        awake: 0,
        leader_drained_ms: match is {
            Ours(at_ms) => Some(at_ms),
            Live | Theirs | TakenBack(_) => None,
        },
        taken_back_ms: match is {
            TakenBack(at_ms) => Some(at_ms),
            Live | Ours(_) | Theirs => None,
        },
        keeps_memory: true,
        cpu_millis: 7500,
        free_cpu_millis: 7500,
        registered_cpu_millis: 7500,
    }
}

struct Group {
    members: Vec<Member>,
    hosts: HashMap<String, GroupHost>,
}

fn group(hosts: &[(&str, u64, Is)]) -> Group {
    Group {
        members: hosts.iter().map(|(name, _, _)| member(name)).collect(),
        hosts: hosts
            .iter()
            .map(|(name, free, is)| ((*name).to_owned(), host(*free, *is)))
            .collect(),
    }
}

fn look(at: Instant, now_ms: u64, decision: ScaleDecision, group: &Group) -> Look<'_> {
    Look {
        now: at,
        now_ms,
        decision,
        members: &group.members,
        hosts: &group.hosts,
        min_hosts: 1,
        aged: &[],
        unread: &[],
        coming: 0,
    }
}

fn plan(shrinker: &mut Shrinker, at: Instant, decision: ScaleDecision, group: &Group) -> Step {
    shrinker.plan(&RULES, &look(at, NOW_MS, decision, group))
}

fn secs(secs: u64) -> Duration {
    Duration::from_secs(secs)
}

fn three() -> Group {
    group(&[("h-a", 10, Live), ("h-b", 25, Live), ("h-c", 20, Live)])
}

/// `h-b` drained by the leader.
fn draining() -> Group {
    group(&[
        ("h-a", 10, Live),
        ("h-b", 25, Ours(NOW_MS)),
        ("h-c", 20, Live),
    ])
}

/// A shrinker that has just drained `h-b` of [`three`], at `start` plus
/// the period.
fn draining_h_b(start: Instant) -> Shrinker {
    let mut shrinker = Shrinker::default();
    plan(&mut shrinker, start, ScaleDecision::Shrink, &three());
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(1800),
            ScaleDecision::Shrink,
            &three()
        ),
        Step::Drain("h-b".into())
    );
    shrinker
}

/// The leader used to only log that the group could shrink: now, once
/// the group has had more spare than it needs for the whole period,
/// it drains the host with the most spare, and not before.
#[test]
fn plenty_held_for_the_whole_period_drains_the_roomiest_host() {
    let start = Instant::now();
    let mut shrinker = Shrinker::default();
    assert_eq!(
        plan(&mut shrinker, start, ScaleDecision::Shrink, &three()),
        Step::Hold
    );
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(1799),
            ScaleDecision::Shrink,
            &three()
        ),
        Step::Hold
    );
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(1800),
            ScaleDecision::Shrink,
            &three()
        ),
        Step::Drain("h-b".into())
    );
    assert_eq!(shrinker.outgoing(), Some("h-b"));
    assert!(shrinker.ours("h-b"));
}

/// The host to drain is the one with the most memory free without ending
/// any VM process, not counting what idle sandboxes would give back (each
/// of which has to move, and wakes slower for it); among equals, the one
/// holding the fewest sandboxes.
#[test]
fn the_host_drained_has_the_most_memory_free_without_reclaiming_then_the_fewest_sandboxes() {
    let start = Instant::now();
    let mut hosts = three();
    // h-b looks roomiest only by what its many idle sandboxes hold.
    let b = hosts.hosts.get_mut("h-b").unwrap();
    b.free_memory_mib = 28 * GIB;
    b.unreclaimed_free_mib = 4 * GIB;
    b.sandboxes = 30;
    let a = hosts.hosts.get_mut("h-a").unwrap();
    a.free_memory_mib = 20 * GIB;
    a.unreclaimed_free_mib = 20 * GIB;
    a.sandboxes = 6;
    let c = hosts.hosts.get_mut("h-c").unwrap();
    c.unreclaimed_free_mib = 20 * GIB;
    c.sandboxes = 2;
    let mut shrinker = Shrinker::default();
    plan(&mut shrinker, start, ScaleDecision::Shrink, &hosts);
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(1800),
            ScaleDecision::Shrink,
            &hosts
        ),
        Step::Drain("h-c".into())
    );
}

#[test]
fn a_look_without_plenty_starts_the_period_again() {
    let start = Instant::now();
    let mut shrinker = Shrinker::default();
    plan(&mut shrinker, start, ScaleDecision::Shrink, &three());
    plan(
        &mut shrinker,
        start + secs(1000),
        ScaleDecision::Hold,
        &three(),
    );
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(1800),
            ScaleDecision::Shrink,
            &three()
        ),
        Step::Hold
    );
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(3600),
            ScaleDecision::Shrink,
            &three()
        ),
        Step::Drain("h-b".into())
    );
}

#[test]
fn growth_holds_off_a_shrink_for_the_period() {
    let start = Instant::now();
    let mut shrinker = Shrinker::default();
    plan(
        &mut shrinker,
        start,
        ScaleDecision::Grow { to: 4 },
        &three(),
    );
    plan(
        &mut shrinker,
        start + secs(1),
        ScaleDecision::Shrink,
        &three(),
    );
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(1801),
            ScaleDecision::Shrink,
            &three()
        ),
        Step::Drain("h-b".into())
    );
}

#[test]
fn never_below_the_minimum() {
    let start = Instant::now();
    let one = group(&[("h-a", 30, Live)]);
    let mut shrinker = Shrinker::default();
    plan(&mut shrinker, start, ScaleDecision::Shrink, &one);
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(7200),
            ScaleDecision::Shrink,
            &one
        ),
        Step::Hold
    );
}

/// A host of an earlier release would end an idle sandbox's programs on
/// its way out: the group does not shrink until every host keeps them.
#[test]
fn no_host_is_drained_while_one_does_not_keep_memory_in_a_hand_off() {
    let start = Instant::now();
    let mut hosts = three();
    hosts.hosts.get_mut("h-a").unwrap().keeps_memory = false;
    let mut shrinker = Shrinker::default();
    plan(&mut shrinker, start, ScaleDecision::Shrink, &hosts);
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(1800),
            ScaleDecision::Shrink,
            &hosts
        ),
        Step::Hold
    );
    assert!(shrinker.seen(start + secs(1800)).held_back);
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(1810),
            ScaleDecision::Shrink,
            &three()
        ),
        Step::Drain("h-b".into()),
        "once it does"
    );
    assert!(!shrinker.seen(start + secs(1810)).held_back);
}

/// Draining it again every pass until a pass finds it owning nothing,
/// then removing it once it has drained for the quiet period, so that
/// a create, adopt or move placed on it before its drain landed has
/// landed; once the group no longer lists it, it is done.
#[test]
fn a_drained_host_is_removed_once_it_owns_nothing() {
    let start = Instant::now();
    let mut shrinker = draining_h_b(start);
    let at = start + secs(1800);
    assert_eq!(
        plan(
            &mut shrinker,
            at + secs(10),
            ScaleDecision::Hold,
            &draining()
        ),
        Step::Hold
    );
    shrinker.drained("h-b", at + secs(20), Ok(Drained { moved: 3, left: 2 }));
    assert_eq!(
        plan(
            &mut shrinker,
            at + secs(30),
            ScaleDecision::Hold,
            &draining()
        ),
        Step::Drain("h-b".into())
    );
    shrinker.drained("h-b", at + secs(40), Ok(Drained::default()));
    assert_eq!(
        plan(
            &mut shrinker,
            at + secs(60),
            ScaleDecision::Hold,
            &draining()
        ),
        Step::Hold,
        "empty, but not yet quiet"
    );
    assert_eq!(
        plan(
            &mut shrinker,
            at + secs(619),
            ScaleDecision::Hold,
            &draining()
        ),
        Step::Hold
    );
    assert_eq!(
        plan(
            &mut shrinker,
            at + secs(620),
            ScaleDecision::Hold,
            &draining()
        ),
        Step::Remove("h-b".into())
    );
    shrinker.removed("h-b", Ok(()));
    let mut gone = draining();
    gone.members[1].leaving = true;
    assert_eq!(
        plan(&mut shrinker, at + secs(630), ScaleDecision::Hold, &gone),
        Step::Hold
    );
    assert_eq!(shrinker.outgoing(), None);
    assert_eq!(shrinker.seen(at + secs(630)).removals, 1);
    // The group lost a host: the next shrink waits the whole period.
    let two = group(&[("h-a", 10, Live), ("h-c", 20, Live)]);
    plan(&mut shrinker, at + secs(640), ScaleDecision::Shrink, &two);
    assert_eq!(
        plan(&mut shrinker, at + secs(1500), ScaleDecision::Shrink, &two),
        Step::Hold
    );
}

/// The quiet period counts from the first pass that held, not from when
/// the leader chose the host: passes that failed (the store away) do not
/// count, so a host is never removed moments after its drain landed,
/// while something placed on it just before may still be landing.
#[test]
fn the_quiet_period_counts_from_the_first_pass_that_held() {
    let start = Instant::now();
    let mut shrinker = draining_h_b(start);
    let at = start + secs(1800);
    for pass in 1..40 {
        shrinker.drained("h-b", at + secs(pass * 30), Err("the store is away".into()));
        assert_ne!(
            plan(
                &mut shrinker,
                at + secs(pass * 30 + 10),
                ScaleDecision::Hold,
                &three()
            ),
            Step::Remove("h-b".into())
        );
    }
    let held = at + secs(1200);
    shrinker.drained("h-b", held, Ok(Drained::default()));
    assert_eq!(
        plan(
            &mut shrinker,
            held + secs(30),
            ScaleDecision::Hold,
            &draining()
        ),
        Step::Hold,
        "chosen long ago, but drained only now"
    );
    assert_eq!(
        plan(
            &mut shrinker,
            held + secs(599),
            ScaleDecision::Hold,
            &draining()
        ),
        Step::Hold
    );
    assert_eq!(
        plan(
            &mut shrinker,
            held + secs(600),
            ScaleDecision::Hold,
            &draining()
        ),
        Step::Remove("h-b".into())
    );
}

#[test]
fn a_new_leader_never_takes_back_a_member_pending_deletion_to_grow() {
    let mut group = draining();
    group
        .members
        .iter_mut()
        .find(|m| m.name == "h-b")
        .unwrap()
        .leaving = true;
    assert_eq!(
        plan(
            &mut Shrinker::default(),
            Instant::now(),
            ScaleDecision::Grow { to: 3 },
            &group
        ),
        Step::Hold
    );
}

/// A take-back is asked again until it holds: one that failed (a store
/// error) does not leave the host draining, to be removed later as if
/// someone else had drained it.
#[test]
fn a_drain_is_taken_back_when_the_group_would_grow_or_takes_too_long() {
    let start = Instant::now();
    let mut shrinker = draining_h_b(start);
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(1810),
            ScaleDecision::Grow { to: 3 },
            &draining()
        ),
        Step::TakeBack("h-b".into())
    );
    assert!(!shrinker.slow("h-b"), "taken back to grow: nothing to note");
    assert_eq!(shrinker.outgoing(), Some("h-b"), "until it holds");
    shrinker.taken_back("h-b", Err("the store is away".into()));
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(1820),
            ScaleDecision::Hold,
            &draining()
        ),
        Step::TakeBack("h-b".into()),
        "a failed take-back is asked again"
    );
    shrinker.taken_back("h-b", Ok(()));
    assert_eq!(shrinker.outgoing(), None);
    assert_eq!(shrinker.seen(start).taken_back, [1, 0]);

    let mut shrinker = draining_h_b(start);
    shrinker.drained("h-b", start + secs(1830), Ok(Drained { moved: 0, left: 1 }));
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(1800 + 6 * 3600),
            ScaleDecision::Hold,
            &draining()
        ),
        Step::TakeBack("h-b".into())
    );
    assert!(shrinker.slow("h-b"), "noted in the store as too slow");
    shrinker.taken_back("h-b", Ok(()));
    assert_eq!(shrinker.seen(start).taken_back, [0, 1]);
}

/// A host a leader took back as too slow to drain is left be for a drain
/// window by the leaders after it too: the store notes when it was taken
/// back. A new leader used to forget, and drained such a host again half
/// an hour after the service restarted (staging, 5 Dec 2026).
#[test]
fn a_new_leader_leaves_a_host_taken_back_as_too_slow_be() {
    let start = Instant::now();
    let at = |shrinker: &mut Shrinker, after: u64, group: &Group| {
        shrinker.plan(
            &RULES,
            &look(
                start + secs(after),
                NOW_MS + after * 1000,
                ScaleDecision::Shrink,
                group,
            ),
        )
    };
    // Taken back an hour ago: five hours of its window are left.
    let held = group(&[
        ("h-a", 10, Live),
        ("h-b", 25, TakenBack(NOW_MS - 3600 * 1000)),
        ("h-c", 20, Live),
    ]);
    let mut shrinker = Shrinker::default();
    assert_eq!(at(&mut shrinker, 0, &held), Step::Hold);
    assert_eq!(shrinker.seen(start).skipped, 1);
    assert_eq!(
        at(&mut shrinker, 1800, &held),
        Step::Drain("h-c".into()),
        "the roomiest host it may drain"
    );

    // Once the window is over, it may go: the period has long passed.
    let mut shrinker = Shrinker::default();
    assert_eq!(at(&mut shrinker, 0, &held), Step::Hold);
    let after = 5 * 3600;
    assert_eq!(
        at(&mut shrinker, after - 1, &held),
        Step::Drain("h-c".into())
    );
    let mut shrinker = Shrinker::default();
    assert_eq!(at(&mut shrinker, 0, &held), Step::Hold);
    assert_eq!(at(&mut shrinker, after, &held), Step::Drain("h-b".into()));
    assert_eq!(shrinker.seen(start + secs(after)).skipped, 0);

    // Taken back longer ago than a window: never held.
    let long_ago = group(&[
        ("h-a", 10, Live),
        ("h-b", 25, TakenBack(NOW_MS - 6 * 3600 * 1000)),
        ("h-c", 20, Live),
    ]);
    let mut shrinker = Shrinker::default();
    at(&mut shrinker, 0, &long_ago);
    assert_eq!(shrinker.seen(start).skipped, 0);
    assert_eq!(
        at(&mut shrinker, 1800, &long_ago),
        Step::Drain("h-b".into())
    );
}

/// A host taken back because its sandboxes would not leave in time is not
/// drained again for a whole drain window: otherwise every sandbox placed
/// on it since would be moved again half an hour later, over and over.
#[test]
fn a_host_too_slow_to_drain_is_left_be_for_a_drain_window() {
    let start = Instant::now();
    let mut shrinker = draining_h_b(start);
    shrinker.drained("h-b", start + secs(1830), Ok(Drained { moved: 0, left: 1 }));
    let gave_up = start + secs(1800 + 6 * 3600);
    assert_eq!(
        plan(&mut shrinker, gave_up, ScaleDecision::Shrink, &draining()),
        Step::TakeBack("h-b".into())
    );
    shrinker.taken_back("h-b", Ok(()));
    assert_eq!(shrinker.seen(gave_up).skipped, 1);
    // Still plenty: the period passes again, and another host goes.
    plan(
        &mut shrinker,
        gave_up + secs(10),
        ScaleDecision::Shrink,
        &three(),
    );
    assert_eq!(
        plan(
            &mut shrinker,
            gave_up + secs(1810),
            ScaleDecision::Shrink,
            &three()
        ),
        Step::Drain("h-c".into())
    );
    shrinker.drained(
        "h-c",
        gave_up + secs(1820),
        Ok(Drained { moved: 0, left: 1 }),
    );
    let gave_up_again = gave_up + secs(1810 + 6 * 3600);
    let c_draining = group(&[
        ("h-a", 10, Live),
        ("h-b", 25, Live),
        ("h-c", 20, Ours(NOW_MS)),
    ]);
    assert_eq!(
        plan(
            &mut shrinker,
            gave_up_again,
            ScaleDecision::Shrink,
            &c_draining
        ),
        Step::TakeBack("h-c".into())
    );
    shrinker.taken_back("h-c", Ok(()));
    // h-b's window is over: it may go again; h-c's is not.
    plan(
        &mut shrinker,
        gave_up_again + secs(10),
        ScaleDecision::Shrink,
        &three(),
    );
    assert_eq!(
        plan(
            &mut shrinker,
            gave_up_again + secs(1810),
            ScaleDecision::Shrink,
            &three()
        ),
        Step::Drain("h-b".into())
    );
}

/// Once its deletion was asked for, which the group may have accepted
/// whatever the answer, a host is never taken back: not when the group
/// would grow, nor when its drain runs long.
#[test]
fn a_host_whose_removal_was_asked_for_is_never_taken_back() {
    let start = Instant::now();
    let mut shrinker = draining_h_b(start);
    let at = start + secs(1800);
    shrinker.drained("h-b", at, Ok(Drained::default()));
    assert_eq!(
        plan(
            &mut shrinker,
            at + secs(600),
            ScaleDecision::Hold,
            &draining()
        ),
        Step::Remove("h-b".into())
    );
    shrinker.removed("h-b", Err("timed out".into()));
    assert_eq!(shrinker.seen(at).removal_failures, 1);
    assert_eq!(
        plan(
            &mut shrinker,
            at + secs(610),
            ScaleDecision::Grow { to: 3 },
            &draining()
        ),
        Step::Hold
    );
    assert_eq!(
        plan(
            &mut shrinker,
            at + secs(640),
            ScaleDecision::Grow { to: 3 },
            &draining()
        ),
        Step::Remove("h-b".into()),
        "asked again, never taken back"
    );
    shrinker.drained("h-b", at + secs(650), Ok(Drained { moved: 0, left: 1 }));
    assert_ne!(
        plan(
            &mut shrinker,
            at + secs(6 * 3600),
            ScaleDecision::Hold,
            &draining()
        ),
        Step::TakeBack("h-b".into())
    );
}

/// The store notes that the leader drained a host, and when: a leader
/// after it (a deploy of the service mid-drain) goes on with that drain as
/// its own, from when it began. It used to take it for someone else's,
/// wait an hour, and never take it back, leaving a host whose sandbox was
/// held for hours draining for good.
#[test]
fn a_new_leader_goes_on_with_a_leaders_drain_as_its_own() {
    let start = Instant::now();
    let began_ms = NOW_MS - 3 * 3600 * 1000;
    let left = group(&[
        ("h-a", 10, Live),
        ("h-b", 25, Ours(began_ms)),
        ("h-c", 20, Live),
    ]);
    let mut shrinker = Shrinker::default();
    assert_eq!(
        plan(&mut shrinker, start, ScaleDecision::Hold, &left),
        Step::Drain("h-b".into()),
        "at once"
    );
    assert!(shrinker.ours("h-b"));
    assert_eq!(shrinker.seen(start).draining_for, secs(3 * 3600));
    shrinker.drained("h-b", start + secs(10), Ok(Drained { moved: 0, left: 1 }));
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(3 * 3600 - 1),
            ScaleDecision::Hold,
            &left
        ),
        Step::Drain("h-b".into())
    );
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(3 * 3600),
            ScaleDecision::Hold,
            &left
        ),
        Step::TakeBack("h-b".into()),
        "six hours from when its drain began"
    );

    // One that empties is removed once quiet since this leader's first
    // pass that held.
    let mut shrinker = Shrinker::default();
    plan(&mut shrinker, start, ScaleDecision::Hold, &left);
    shrinker.drained("h-b", start + secs(10), Ok(Drained::default()));
    assert_eq!(
        plan(&mut shrinker, start + secs(609), ScaleDecision::Hold, &left),
        Step::Hold
    );
    assert_eq!(
        plan(&mut shrinker, start + secs(610), ScaleDecision::Hold, &left),
        Step::Remove("h-b".into())
    );

    // And it takes it back when the group would grow.
    let mut shrinker = Shrinker::default();
    assert_eq!(
        plan(&mut shrinker, start, ScaleDecision::Grow { to: 3 }, &left),
        Step::TakeBack("h-b".into())
    );
}

/// A host the leader drains that an operator drains again is theirs from
/// then on, as is one an operator undrains: the leader leaves it.
#[test]
fn a_drain_someone_else_takes_over_is_theirs() {
    let start = Instant::now();
    let mut shrinker = draining_h_b(start);
    plan(
        &mut shrinker,
        start + secs(1810),
        ScaleDecision::Hold,
        &draining(),
    );
    let theirs = group(&[("h-a", 10, Live), ("h-b", 25, Theirs), ("h-c", 20, Live)]);
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(1840),
            ScaleDecision::Grow { to: 3 },
            &theirs
        ),
        Step::Hold,
        "never taken back"
    );
    assert_eq!(shrinker.outgoing(), None);
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(1840 + 7200),
            ScaleDecision::Hold,
            &theirs
        ),
        Step::Hold,
        "nor adopted, by default"
    );
}

/// A host someone else drained is theirs: by default the leader never
/// removes it. Asked to adopt such hosts, it removes one after the
/// adoption period, as long as the group keeps its minimum, and never
/// takes it back.
#[test]
fn a_host_drained_by_someone_else_is_adopted_only_when_asked_and_above_the_minimum() {
    let start = Instant::now();
    let theirs = group(&[("h-a", 10, Live), ("h-b", 25, Theirs), ("h-c", 20, Live)]);
    let mut shrinker = Shrinker::default();
    plan(&mut shrinker, start, ScaleDecision::Hold, &theirs);
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(36_000),
            ScaleDecision::Hold,
            &theirs
        ),
        Step::Hold,
        "off by default"
    );

    let adopt = |shrinker: &mut Shrinker, at: Instant, decision, group: &Group| {
        shrinker.plan(&ADOPTING, &look(at, NOW_MS, decision, group))
    };
    let mut shrinker = Shrinker::default();
    assert_eq!(
        adopt(&mut shrinker, start, ScaleDecision::Hold, &theirs),
        Step::Hold
    );
    assert_eq!(
        adopt(
            &mut shrinker,
            start + secs(3599),
            ScaleDecision::Hold,
            &theirs
        ),
        Step::Hold
    );
    assert_eq!(
        adopt(
            &mut shrinker,
            start + secs(3600),
            ScaleDecision::Hold,
            &theirs
        ),
        Step::Drain("h-b".into())
    );
    assert!(!shrinker.ours("h-b"));
    assert_eq!(
        adopt(
            &mut shrinker,
            start + secs(3610),
            ScaleDecision::Grow { to: 3 },
            &theirs
        ),
        Step::Hold,
        "never taken back"
    );
    shrinker.drained("h-b", start + secs(3620), Ok(Drained { moved: 0, left: 1 }));
    let late = start + secs(3600 + 6 * 3600);
    assert_eq!(
        adopt(&mut shrinker, late, ScaleDecision::Hold, &theirs),
        Step::Hold
    );
    assert_eq!(shrinker.outgoing(), None);
    assert_eq!(
        adopt(
            &mut shrinker,
            late + secs(7200),
            ScaleDecision::Hold,
            &theirs
        ),
        Step::Hold,
        "left to whoever drained it"
    );

    // With one live host left and a minimum of one, it is not removed.
    let lone = group(&[("h-a", 10, Live), ("h-b", 25, Theirs)]);
    let mut shrinker = Shrinker::default();
    let at_minimum = |shrinker: &mut Shrinker, at: Instant| {
        let mut seen = look(at, NOW_MS, ScaleDecision::Hold, &lone);
        seen.min_hosts = 2;
        shrinker.plan(&ADOPTING, &seen)
    };
    at_minimum(&mut shrinker, start);
    assert_eq!(at_minimum(&mut shrinker, start + secs(7200)), Step::Hold);
}

#[test]
fn a_host_undrained_by_someone_else_is_left_alone() {
    let start = Instant::now();
    let mut shrinker = draining_h_b(start);
    // Its drain has not landed yet: drained again when due.
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(1830),
            ScaleDecision::Hold,
            &three()
        ),
        Step::Drain("h-b".into())
    );
    plan(
        &mut shrinker,
        start + secs(1840),
        ScaleDecision::Hold,
        &draining(),
    );
    assert_eq!(
        plan(
            &mut shrinker,
            start + secs(1850),
            ScaleDecision::Hold,
            &three()
        ),
        Step::Hold
    );
    assert_eq!(shrinker.outgoing(), None);
}

/// `name`, past the two weeks [`ROTATING`] allows by `days_over` days,
/// which the group can spare or not.
fn aged(name: &str, days_over: u64, spare_without: bool) -> Aged {
    Aged {
        name: name.to_owned(),
        age: secs((14 + days_over) * 24 * 3600),
        stale: false,
        spare_without,
    }
}

fn rotate(shrinker: &mut Shrinker, at: Instant, group: &Group, aged: &[Aged]) -> Step {
    rotate_with(shrinker, at, ScaleDecision::Hold, group, aged, 0, 1)
}

fn rotate_with(
    shrinker: &mut Shrinker,
    at: Instant,
    decision: ScaleDecision,
    group: &Group,
    aged: &[Aged],
    coming: u32,
    min_hosts: u32,
) -> Step {
    let mut seen = look(at, NOW_MS, decision, group);
    seen.aged = aged;
    seen.coming = coming;
    seen.min_hosts = min_hosts;
    shrinker.plan(&ROTATING, &seen)
}

/// Hosts never had their kernel updates applied: nothing replaced a host,
/// however long it ran (staging hosts ran a kernel with a reboot pending
/// for over a month). Now the oldest host past the group's age is drained
/// at once when the group can spare it, without waiting for a shrink
/// period, and removed once it owns nothing, as a rotation.
#[test]
fn the_oldest_host_past_its_age_is_drained_and_removed_when_the_group_can_spare_it() {
    let start = Instant::now();
    let mut shrinker = Shrinker::default();
    let old = [aged("h-c", 9, true), aged("h-a", 2, true)];
    assert_eq!(
        rotate(&mut shrinker, start, &three(), &old),
        Step::Drain("h-c".into()),
        "the oldest first, though h-b has the most spare"
    );
    let seen = shrinker.seen(start);
    assert!(seen.rotating);
    assert_eq!(seen.aged, 2);
    let drained = group(&[
        ("h-a", 10, Live),
        ("h-b", 25, Live),
        ("h-c", 20, Ours(NOW_MS)),
    ]);
    shrinker.drained("h-c", start + secs(10), Ok(Drained::default()));
    assert_eq!(
        rotate(&mut shrinker, start + secs(610), &drained, &old),
        Step::Remove("h-c".into())
    );
    shrinker.removed("h-c", Ok(()));
    let seen = shrinker.seen(start);
    assert_eq!((seen.removals, seen.rotated), (1, 1));
}

/// Without rotation, or with no host past its age, nothing is drained
/// for age: the group only shrinks for spare, after its period.
#[test]
fn no_rotation_without_its_age_set() {
    let start = Instant::now();
    let mut shrinker = Shrinker::default();
    let hosts = three();
    let mut seen = look(start, NOW_MS, ScaleDecision::Hold, &hosts);
    let old = [aged("h-c", 9, true)];
    seen.aged = &old;
    assert_eq!(shrinker.plan(&RULES, &seen), Step::Hold);
    assert_eq!(shrinker.seen(start).aged, 0);
    assert_eq!(rotate(&mut shrinker, start, &three(), &[]), Step::Hold);
}

/// A group that would run short, or fall below its minimum, without the
/// old host grows by one first, and drains the old host only once the new
/// one has registered: capacity never dips for a rotation.
#[test]
fn a_host_the_group_cannot_spare_is_replaced_before_it_is_drained() {
    let start = Instant::now();
    let mut shrinker = Shrinker::default();
    assert_eq!(
        rotate(&mut shrinker, start, &three(), &[aged("h-a", 1, false)]),
        Step::Replace("h-a".into())
    );
    assert_eq!(shrinker.outgoing(), None, "nothing drains yet");
    shrinker.replaced("h-a", Ok(()));
    assert_eq!(shrinker.seen(start).replacements, 1);
    // The new host is booting: nothing more is asked meanwhile.
    assert_eq!(
        rotate_with(
            &mut shrinker,
            start + secs(10),
            ScaleDecision::Hold,
            &three(),
            &[aged("h-a", 1, true)],
            1,
            1,
        ),
        Step::Hold
    );
    let four = group(&[
        ("h-a", 10, Live),
        ("h-b", 25, Live),
        ("h-c", 20, Live),
        ("h-d", 30, Live),
    ]);
    assert_eq!(
        rotate(
            &mut shrinker,
            start + secs(120),
            &four,
            &[aged("h-a", 1, true)]
        ),
        Step::Drain("h-a".into()),
        "the new host registered, not the roomiest h-d drained"
    );

    // At its minimum, a group the policy says can spare it grows first too.
    let mut shrinker = Shrinker::default();
    assert_eq!(
        rotate_with(
            &mut shrinker,
            start,
            ScaleDecision::Hold,
            &three(),
            &[aged("h-a", 1, true)],
            0,
            3,
        ),
        Step::Replace("h-a".into())
    );
}

/// One rotation grows the group by one host at most: once its replacement
/// has registered, the old host is drained even if the group still could
/// not spare it (admissions took the new room, or the new host offers
/// less), rather than growing the group again and again.
#[test]
fn a_rotation_asks_for_one_replacement_at_most() {
    let start = Instant::now();
    let four = group(&[
        ("h-a", 10, Live),
        ("h-b", 25, Live),
        ("h-c", 20, Live),
        ("h-d", 30, Live),
    ]);
    let not_spare = [aged("h-a", 1, false)];
    let mut shrinker = Shrinker::default();
    assert_eq!(
        rotate(&mut shrinker, start, &three(), &not_spare),
        Step::Replace("h-a".into())
    );
    shrinker.replaced("h-a", Ok(()));
    assert_eq!(
        rotate(&mut shrinker, start + secs(30), &three(), &not_spare),
        Step::Hold,
        "growth acknowledged, but no new host listed yet: nothing drains, nothing more is asked"
    );
    assert_eq!(
        rotate(&mut shrinker, start + secs(120), &four, &not_spare),
        Step::Drain("h-a".into()),
        "the new host registered: the old one goes, with no second replacement"
    );
    assert_eq!(shrinker.seen(start).replacements, 1);

    // Above its minimum, a live host counted before the growth is no
    // replacement: only a host that was not there.
    let five = group(&[
        ("h-a", 10, Live),
        ("h-b", 25, Live),
        ("h-c", 20, Live),
        ("h-d", 30, Live),
        ("h-e", 30, Live),
    ]);
    let at_three = |shrinker: &mut Shrinker, at: Instant, group: &Group| {
        rotate_with(shrinker, at, ScaleDecision::Hold, group, &not_spare, 0, 3)
    };
    let mut shrinker = Shrinker::default();
    assert_eq!(
        at_three(&mut shrinker, start, &four),
        Step::Replace("h-a".into())
    );
    shrinker.replaced("h-a", Ok(()));
    assert_eq!(at_three(&mut shrinker, start + secs(30), &four), Step::Hold);
    assert_eq!(
        at_three(&mut shrinker, start + secs(120), &five),
        Step::Drain("h-a".into())
    );

    // A host lost and made again under another name meanwhile is no
    // replacement: the group has no more live hosts than it had.
    let remade = group(&[
        ("h-a", 10, Live),
        ("h-x", 25, Live),
        ("h-c", 20, Live),
        ("h-d", 30, Live),
    ]);
    let mut shrinker = Shrinker::default();
    assert_eq!(
        at_three(&mut shrinker, start, &four),
        Step::Replace("h-a".into())
    );
    shrinker.replaced("h-a", Ok(()));
    assert_eq!(
        at_three(&mut shrinker, start + secs(60), &remade),
        Step::Hold
    );

    // A group already a host past its maximum (an earlier leader's
    // replacement) is not grown again: that host stands in.
    let mut shrinker = Shrinker::default();
    assert_eq!(
        rotate(&mut shrinker, start, &four, &not_spare),
        Step::Replace("h-a".into())
    );
    shrinker.already_replaced("h-a", 3);
    assert_eq!(
        rotate(&mut shrinker, start + secs(1), &four, &not_spare),
        Step::Drain("h-a".into())
    );
    assert_eq!(shrinker.seen(start).replacements, 0);

    // A failed growth is asked again; it is no replacement.
    let mut shrinker = Shrinker::default();
    assert_eq!(
        rotate(&mut shrinker, start, &three(), &not_spare),
        Step::Replace("h-a".into())
    );
    shrinker.replaced("h-a", Err("quota".into()));
    assert_eq!(
        rotate(&mut shrinker, start + secs(30), &three(), &not_spare),
        Step::Replace("h-a".into())
    );
}

/// A replacement that does not come into service (listed but never
/// registering, so always coming) is given up on after a drain window:
/// the old host keeps serving and is left be as long, then asked for again.
#[test]
fn a_replacement_that_never_comes_into_service_is_given_up_on() {
    let start = Instant::now();
    let four = group(&[
        ("h-a", 10, Live),
        ("h-b", 25, Live),
        ("h-c", 20, Live),
        ("h-d", 30, Live),
    ]);
    let not_spare = [aged("h-a", 1, false)];
    let at_three = |shrinker: &mut Shrinker, at: Instant, group: &Group| {
        rotate_with(shrinker, at, ScaleDecision::Hold, group, &not_spare, 0, 3)
    };
    let mut shrinker = Shrinker::default();
    assert_eq!(
        at_three(&mut shrinker, start, &four),
        Step::Replace("h-a".into())
    );
    shrinker.replaced("h-a", Ok(()));
    let stalled = |shrinker: &mut Shrinker, at: Instant| {
        rotate_with(shrinker, at, ScaleDecision::Hold, &four, &not_spare, 1, 3)
    };
    assert_eq!(
        stalled(
            &mut shrinker,
            start + RULES.drain_within.saturating_sub(secs(1))
        ),
        Step::Hold
    );
    assert_eq!(
        stalled(&mut shrinker, start + RULES.drain_within),
        Step::Hold
    );
    assert_eq!(
        at_three(&mut shrinker, start + RULES.drain_within + secs(30), &four),
        Step::Hold,
        "left be, not asked for again at once"
    );
    assert_eq!(
        at_three(&mut shrinker, start + RULES.drain_within * 2, &four),
        Step::Replace("h-a".into())
    );
    assert_eq!(shrinker.seen(start).replacements, 1);
}

/// A rotation waits while the group grows anyway, and while a host of it
/// is booting or another host drains: one host goes at a time.
#[test]
fn a_rotation_waits_for_growth_booting_hosts_and_other_drains() {
    let start = Instant::now();
    let old = [aged("h-a", 1, true)];
    let mut shrinker = Shrinker::default();
    assert_eq!(
        rotate_with(
            &mut shrinker,
            start,
            ScaleDecision::Grow { to: 4 },
            &three(),
            &old,
            0,
            1,
        ),
        Step::Hold
    );
    assert_eq!(
        rotate_with(
            &mut shrinker,
            start,
            ScaleDecision::Hold,
            &three(),
            &old,
            1,
            1,
        ),
        Step::Hold
    );
    let theirs = group(&[("h-a", 10, Live), ("h-b", 25, Theirs), ("h-c", 20, Live)]);
    assert_eq!(rotate(&mut shrinker, start, &theirs, &old), Step::Hold);
    assert_eq!(shrinker.outgoing(), None);
    // A host of an earlier release would end idle sandboxes' programs.
    let mut lacking = three();
    lacking.hosts.get_mut("h-b").unwrap().keeps_memory = false;
    assert_eq!(rotate(&mut shrinker, start, &lacking, &old), Step::Hold);
    // While one host rotates out, no other is chosen.
    assert_eq!(
        rotate(&mut shrinker, start, &three(), &old),
        Step::Drain("h-a".into())
    );
    let both = [aged("h-a", 1, true), aged("h-c", 1, true)];
    let draining_a = group(&[
        ("h-a", 10, Ours(NOW_MS)),
        ("h-b", 25, Live),
        ("h-c", 20, Live),
    ]);
    assert_eq!(
        rotate(&mut shrinker, start + secs(10), &draining_a, &both),
        Step::Hold
    );
    assert_eq!(shrinker.outgoing(), Some("h-a"));
}

/// A shrink's drain is taken back when the group would grow; a rotation's
/// is not: the group grows around it, and it goes on, so a host past its
/// age always gets replaced. That holds for a leader that goes on with a
/// drain a leader before it began, too.
#[test]
fn a_rotation_is_not_taken_back_when_the_group_would_grow() {
    let start = Instant::now();
    let old = [aged("h-a", 1, true)];
    let mut shrinker = Shrinker::default();
    rotate(&mut shrinker, start, &three(), &old);
    let draining_a = group(&[
        ("h-a", 10, Ours(NOW_MS)),
        ("h-b", 25, Live),
        ("h-c", 20, Live),
    ]);
    assert_eq!(
        rotate_with(
            &mut shrinker,
            start + secs(30),
            ScaleDecision::Grow { to: 3 },
            &draining_a,
            &old,
            0,
            1,
        ),
        Step::Drain("h-a".into())
    );

    let mut new_leader = Shrinker::default();
    assert_eq!(
        rotate_with(
            &mut new_leader,
            start,
            ScaleDecision::Grow { to: 3 },
            &draining_a,
            &old,
            0,
            1,
        ),
        Step::Drain("h-a".into()),
        "a leader's drain of a host past its age goes on as a rotation"
    );
    assert!(new_leader.seen(start).rotating);
    // A leader's drain of a host not past its age is a shrink's, as before.
    let mut new_leader = Shrinker::default();
    assert_eq!(
        rotate_with(
            &mut new_leader,
            start,
            ScaleDecision::Grow { to: 3 },
            &draining_a,
            &[],
            0,
            1,
        ),
        Step::TakeBack("h-a".into())
    );
}

/// A leader that takes over a drain before it has read the host's age
/// (its age cache starts empty, and the reads go beside its loop) does
/// not take the drain back when the group would grow: it may be a
/// rotation. Once the age is read it settles: a host past its age goes on
/// as a rotation, and still is not taken back; one that is not is a
/// shrink's, taken back on growth as before.
#[test]
fn a_new_leader_does_not_take_back_a_drain_before_it_knows_the_hosts_age() {
    let start = Instant::now();
    let draining_a = group(&[
        ("h-a", 10, Ours(NOW_MS)),
        ("h-b", 25, Live),
        ("h-c", 20, Live),
    ]);
    let unread = ["h-a".to_owned(), "h-b".to_owned(), "h-c".to_owned()];
    let look_at =
        |at: Instant, decision: ScaleDecision, aged: &'static [Aged], unread: &'static [String]| {
            let mut seen = look(at, NOW_MS, decision, &draining_a);
            seen.aged = aged;
            seen.unread = unread;
            seen.min_hosts = 1;
            seen
        };
    let unread: &'static [String] = Vec::leak(unread.to_vec());
    let old: &'static [Aged] = Vec::leak(vec![aged("h-a", 1, true)]);

    // Taken over with nothing read, the group asking to grow: not taken
    // back, then or at the next look.
    let mut leader = Shrinker::default();
    let grow = ScaleDecision::Grow { to: 3 };
    assert_eq!(
        leader.plan(&ROTATING, &look_at(start, grow, &[], unread)),
        Step::Drain("h-a".into())
    );
    assert_ne!(
        leader.plan(&ROTATING, &look_at(start + secs(1), grow, &[], unread)),
        Step::TakeBack("h-a".into())
    );
    // Its age read, past it: a rotation, still not taken back.
    assert_ne!(
        leader.plan(&ROTATING, &look_at(start + secs(30), grow, old, &[])),
        Step::TakeBack("h-a".into())
    );
    assert!(leader.seen(start + secs(30)).rotating);

    // A first look that holds, then the age read and not past it: a
    // shrink's drain, taken back once the group would grow.
    let mut leader = Shrinker::default();
    assert_eq!(
        leader.plan(&ROTATING, &look_at(start, ScaleDecision::Hold, &[], unread)),
        Step::Drain("h-a".into())
    );
    assert_eq!(
        leader.plan(&ROTATING, &look_at(start + secs(30), grow, &[], &[])),
        Step::TakeBack("h-a".into())
    );
    assert!(!leader.seen(start + secs(30)).rotating);

    // A first look that holds, then the age read and past it: a rotation,
    // not taken back.
    let mut leader = Shrinker::default();
    leader.plan(&ROTATING, &look_at(start, ScaleDecision::Hold, &[], unread));
    assert_ne!(
        leader.plan(&ROTATING, &look_at(start + secs(30), grow, old, &[])),
        Step::TakeBack("h-a".into())
    );
    assert!(leader.seen(start + secs(30)).rotating);

    // With rotation off, a drain is a shrink's at once.
    let mut leader = Shrinker::default();
    assert_eq!(
        leader.plan(&RULES, &look_at(start, grow, &[], &[])),
        Step::TakeBack("h-a".into())
    );
}

/// A drain a new leader goes on with is not removed while its reason is
/// unknown, however long the host's age stays unread (its reads keep
/// failing): it may be a shrink's, which would be taken back. Through the
/// group asking to grow, a drain that finds the host empty, and its quiet
/// period, it holds; once the age is read and the host is not past it,
/// the drain is a shrink's and is taken back.
#[test]
fn a_drain_whose_reason_is_unknown_is_never_removed() {
    let start = Instant::now();
    let draining_a = group(&[
        ("h-a", 10, Ours(NOW_MS)),
        ("h-b", 25, Live),
        ("h-c", 20, Live),
    ]);
    let unread = vec!["h-a".to_owned()];
    let look_at = |at: Instant, decision: ScaleDecision, unread: &'static [String]| {
        let mut seen = look(at, NOW_MS, decision, &draining_a);
        seen.unread = unread;
        seen
    };
    let unread: &'static [String] = Vec::leak(unread);
    let grow = ScaleDecision::Grow { to: 3 };
    let mut leader = Shrinker::default();
    assert_eq!(
        leader.plan(&ROTATING, &look_at(start, grow, unread)),
        Step::Drain("h-a".into())
    );
    leader.drained("h-a", start + secs(1), Ok(Drained::default()));
    for at in [secs(30), RULES.quiet, RULES.quiet * 2, RULES.quiet * 5] {
        let step = leader.plan(&ROTATING, &look_at(start + at, grow, unread));
        assert_ne!(step, Step::Remove("h-a".into()), "at {at:?}");
        assert_ne!(step, Step::TakeBack("h-a".into()), "at {at:?}");
        let step = leader.plan(&ROTATING, &look_at(start + at, ScaleDecision::Hold, unread));
        assert_ne!(step, Step::Remove("h-a".into()), "at {at:?}");
    }
    // Read, and not past its age: a shrink's, taken back on growth.
    assert_eq!(
        leader.plan(&ROTATING, &look_at(start + RULES.quiet * 6, grow, &[])),
        Step::TakeBack("h-a".into())
    );
}

/// An empty drain whose host's age never reads does not hold up rotation
/// for ever: past its drain window it is taken back and left be, never
/// removed, and the next host past its age goes.
#[test]
fn a_drain_whose_reason_stays_unknown_is_taken_back_after_its_window() {
    let start = Instant::now();
    let draining_a = group(&[
        ("h-a", 10, Ours(NOW_MS)),
        ("h-b", 25, Live),
        ("h-c", 20, Live),
    ]);
    let unread = ["h-a".to_owned()];
    let old = [aged("h-c", 1, true)];
    let look_at = |at: Instant, group| {
        let mut seen = look(at, NOW_MS, ScaleDecision::Hold, group);
        seen.unread = &unread;
        seen.aged = &old;
        seen
    };
    let mut leader = Shrinker::default();
    assert_eq!(
        leader.plan(&ROTATING, &look_at(start, &draining_a)),
        Step::Drain("h-a".into())
    );
    leader.drained("h-a", start + secs(1), Ok(Drained::default()));
    for at in [
        RULES.quiet * 2,
        RULES.drain_within / 2,
        RULES.drain_within.saturating_sub(secs(1)),
    ] {
        assert_eq!(
            leader.plan(&ROTATING, &look_at(start + at, &draining_a)),
            Step::Hold,
            "at {at:?}"
        );
    }
    let late = start + RULES.drain_within;
    assert_eq!(
        leader.plan(&ROTATING, &look_at(late, &draining_a)),
        Step::TakeBack("h-a".into())
    );
    leader.taken_back("h-a", Ok(()));
    assert_eq!(
        leader.plan(&ROTATING, &look_at(late + secs(10), &three())),
        Step::Drain("h-c".into())
    );
}

/// A rotation whose sandboxes do not leave in time (one stays in use) is
/// taken back and left be for a drain window, like a shrink's: the next
/// host past its age goes meanwhile.
#[test]
fn a_rotation_too_slow_to_drain_is_taken_back_and_the_next_host_goes() {
    let start = Instant::now();
    let old = [aged("h-a", 3, true), aged("h-c", 1, true)];
    let mut shrinker = Shrinker::default();
    rotate(&mut shrinker, start, &three(), &old);
    shrinker.drained("h-a", start + secs(10), Ok(Drained { moved: 0, left: 1 }));
    let draining_a = group(&[
        ("h-a", 10, Ours(NOW_MS)),
        ("h-b", 25, Live),
        ("h-c", 20, Live),
    ]);
    let late = start + RULES.drain_within;
    assert_eq!(
        rotate(&mut shrinker, late, &draining_a, &old),
        Step::TakeBack("h-a".into())
    );
    shrinker.taken_back("h-a", Ok(()));
    assert_eq!(
        rotate(&mut shrinker, late + secs(10), &three(), &old),
        Step::Drain("h-c".into())
    );
}

/// The flags: rotation alone builds the shrinker's rules without
/// shrinking for spare; neither builds none.
#[test]
fn rotation_alone_never_shrinks_for_spare() {
    assert_eq!(Shrinking::from_seconds(0, 3600, 0, 0), None);
    let rotating = Shrinking::from_seconds(0, 3600, 0, 86_400).expect("rotation is on");
    assert_eq!(rotating.after, Duration::MAX);
    assert_eq!(rotating.rotate_after, Some(Duration::from_secs(86_400)));
    let both = Shrinking::from_seconds(1800, 3600, 7200, 86_400).expect("both are on");
    assert_eq!(both.after, Duration::from_secs(1800));
    assert_eq!(both.drain_within, Duration::from_secs(3600));
    assert_eq!(both.adopt_after, Some(Duration::from_secs(7200)));
    assert_eq!(
        Shrinking::from_seconds(1800, 3600, 0, 0).map(|rules| rules.rotate_after),
        Some(None)
    );
}
