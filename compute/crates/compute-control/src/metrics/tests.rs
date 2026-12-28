use compute_fleet::HostEpoch;
use compute_protocol::fleet::{Capacity as Reported, HostInfo as Described};

use super::*;
use crate::view::{Tally, Target};

fn host(id: u64, name: &str, state: HostState) -> Known {
    Known {
        target: Target {
            host: HostId(id),
            name: name.to_owned(),
            address: format!("{name}:7443"),
            epoch: HostEpoch(1),
            seq: 1,
            class: "bare_metal/host".to_owned(),
        },
        info: Described {
            name: name.to_owned(),
            address: format!("{name}:7443"),
            zone: "zone-a".to_owned(),
            profile: "bare_metal".to_owned(),
            cpu_template: "host".to_owned(),
            memory_mib: 30_000,
            cpu_millis: 7_000,
            disk_mib: 100_000,
            offers: Vec::new(),
            boot: None,
            keeps_memory: false,
        },
        state,
        capacity: Reported {
            guest: None,
            memory_free_mib: 29_000,
            memory_reclaimable_mib: 3_000,
            paused_holding_commands: 2,
            paused_holding_memory_mib: 6_144,
            paused_holding_save_mib: 8_192,
            cpu_millis: 6_500,
            cpu_free_millis: 6_372,
            vcpus_awake: 14,
            disk_free_mib: 90_000,
            disk_available_mib: Some(95_000),
            disk_reclaimable_mib: 4_000,
            disk_from_checkpoints_mib: 700,
            ready: Vec::new(),
            awake: 2,
            sandboxes: 5,
            pointers_in_service: true,
            reads_packs: true,
            sets_aside: true,
            run: None,
            after_asked_stop: false,
            info: None,
        },
        restarts: 3,
        leader_drained_ms: None,
        taken_back_ms: None,
        tally: Tally::default(),
    }
}

/// The value of the one sample `line` starts with, if it is there.
fn value(text: &str, series: &str) -> Option<f64> {
    text.lines()
        .find_map(|line| line.strip_prefix(series)?.strip_prefix(' '))
        .map(|value| value.parse().unwrap())
}

/// The leader reports each host's registration and its agent's restarts
/// as the store keeps them, which survive a change of leader.
#[test]
fn the_leader_reports_each_hosts_registration_and_restarts() {
    let metrics = Metrics::default();
    metrics.leads(true);
    let text = metrics.render(&[host(1, "hosts-a", HostState::Live)]);
    assert_eq!(
        value(&text, "compute_fleet_host_epoch{host_name=\"hosts-a\"}"),
        Some(1.0)
    );
    assert_eq!(
        value(
            &text,
            "compute_fleet_host_agent_restarts{host_name=\"hosts-a\"}"
        ),
        Some(3.0)
    );
}

/// The processors a host's awake VMs have, which placement steers by.
#[test]
fn the_leader_reports_the_processors_awake_vms_have() {
    let metrics = Metrics::default();
    metrics.leads(true);
    let text = metrics.render(&[host(1, "hosts-a", HostState::Live)]);
    assert_eq!(
        value(
            &text,
            "compute_fleet_host_vcpus_awake{host_name=\"hosts-a\"}"
        ),
        Some(14.0)
    );
}

#[test]
fn the_leader_reports_paused_sandboxes_holding_commands() {
    let metrics = Metrics::default();
    let hosts = [host(1, "hosts-a", HostState::Live)];
    let holding = "compute_fleet_host_sandboxes_paused_holding_commands{host_name=\"hosts-a\"}";
    assert_eq!(value(&metrics.render(&hosts), holding), None);

    metrics.leads(true);
    let text = metrics.render(&hosts);
    assert_eq!(value(&text, holding), Some(2.0));
    assert_eq!(
        value(
            &text,
            "compute_fleet_host_memory_paused_holding_commands_bytes{host_name=\"hosts-a\"}"
        ),
        Some(6_144.0 * 1_048_576.0)
    );
    assert_eq!(
        value(
            &text,
            "compute_fleet_host_disk_paused_holding_commands_save_bytes{host_name=\"hosts-a\"}"
        ),
        Some(8_192.0 * 1_048_576.0)
    );
}

/// What ending checkpoints would free shows apart from what is reclaimable.
#[test]
fn a_host_tells_what_its_checkpoints_would_free() {
    let metrics = Metrics::default();
    metrics.leads(true);
    let text = metrics.render(&[host(1, "hosts-a", HostState::Live)]);
    let from_checkpoints = value(
        &text,
        "compute_fleet_host_disk_from_checkpoints_bytes{host_name=\"hosts-a\"}",
    );
    assert_eq!(from_checkpoints, Some(700.0 * 1_048_576.0));
}

#[test]
fn only_the_leader_reports_the_fleet() {
    let metrics = Metrics::default();
    let hosts = [host(1, "hosts-a", HostState::Live)];
    let text = metrics.render(&hosts);
    assert_eq!(value(&text, "compute_control_leader"), Some(0.0));
    assert!(
        !text.contains("# TYPE compute_fleet_") && !text.contains("\ncompute_fleet_"),
        "{text}"
    );

    metrics.leads(true);
    metrics.still([(HostId(1), Duration::from_millis(1500))]);
    let text = metrics.render(&hosts);
    assert_eq!(value(&text, "compute_control_leader"), Some(1.0));
    let free = value(
        &text,
        "compute_fleet_host_memory_free_bytes{host_name=\"hosts-a\"}",
    );
    assert_eq!(free, Some(29_000.0 * 1_048_576.0));
    let reclaimable = value(
        &text,
        "compute_fleet_host_memory_reclaimable_bytes{host_name=\"hosts-a\"}",
    );
    assert_eq!(reclaimable, Some(3_000.0 * 1_048_576.0));
    let reclaimable_disk = value(
        &text,
        "compute_fleet_host_disk_reclaimable_bytes{host_name=\"hosts-a\"}",
    );
    assert_eq!(reclaimable_disk, Some(4_000.0 * 1_048_576.0));
    assert_eq!(
        value(
            &text,
            "compute_fleet_host_disk_booking_headroom_bytes{host_name=\"hosts-a\"}"
        ),
        Some(90_000.0 * 1_048_576.0)
    );
    assert_eq!(
        value(
            &text,
            "compute_fleet_host_disk_available_bytes{host_name=\"hosts-a\"}"
        ),
        Some(95_000.0 * 1_048_576.0)
    );
    assert!(!text.contains("compute_fleet_host_disk_free_bytes"));
    assert_eq!(
        value(
            &text,
            "compute_fleet_host_cpu_free_cores{host_name=\"hosts-a\"}"
        ),
        Some(6.372)
    );
    assert_eq!(
        value(
            &text,
            "compute_fleet_host_sandboxes_awake{host_name=\"hosts-a\"}"
        ),
        Some(2.0)
    );
    assert_eq!(
        value(
            &text,
            "compute_fleet_host_renewal_age_seconds{host_name=\"hosts-a\"}"
        ),
        Some(1.5)
    );

    // The count moves after standing still 12 s: one gap of 12 s, and
    // the next note starts the next gap.
    metrics.still([(HostId(1), Duration::from_secs(12))]);
    metrics.still([(HostId(1), Duration::from_millis(200))]);
    metrics.still([(HostId(1), Duration::from_millis(450))]);
    let text = metrics.render(&hosts);
    let bucket = |le: &str| {
        value(
            &text,
            &format!(
                "compute_fleet_host_renewal_gap_seconds_bucket{{host_name=\"hosts-a\",le=\"{le}\"}}"
            ),
        )
    };
    assert_eq!(bucket("10"), Some(0.0), "{text}");
    assert_eq!(bucket("15"), Some(1.0), "{text}");
    assert_eq!(bucket("+Inf"), Some(1.0), "{text}");
    assert_eq!(
        value(
            &text,
            "compute_fleet_host_renewal_gap_seconds_sum{host_name=\"hosts-a\"}"
        ),
        Some(12.0)
    );

    // A replica that stops leading forgets what it knew as the leader.
    metrics.leads(false);
    metrics.leads(true);
    let text = metrics.render(&hosts);
    assert!(
        !text.contains("compute_fleet_host_renewal_age_seconds{"),
        "{text}"
    );
    assert!(
        !text.contains("compute_fleet_host_renewal_gap_seconds_count{"),
        "{text}"
    );
}

/// A drained host owning no sandbox whose instance its group is deleting
/// stops renewing as its machine shuts down, as planned: its renewal age is
/// not reported, so it does not read as a host cut off. A silent host that
/// still owns a sandbox, is live, or that its group keeps, is reported as
/// before, and so is every host before the leader has looked at the group.
#[test]
fn a_host_its_group_removes_as_planned_reports_no_renewal_age() {
    let metrics = Metrics::default();
    metrics.leads(true);
    let empty = |id, name, state| {
        let mut host = host(id, name, state);
        host.capacity.sandboxes = 0;
        host
    };
    let hosts = [
        empty(1, "hosts-removed", HostState::Draining),
        host(2, "hosts-holding", HostState::Draining),
        empty(3, "hosts-live", HostState::Live),
        empty(4, "hosts-kept", HostState::Draining),
    ];
    metrics.still((1..=4).map(|id| (HostId(id), Duration::from_secs(90))));
    let age = |text: &str, name: &str| {
        value(
            text,
            &format!("compute_fleet_host_renewal_age_seconds{{host_name=\"{name}\"}}"),
        )
    };
    let text = metrics.render(&hosts);
    for name in ["hosts-removed", "hosts-holding", "hosts-live", "hosts-kept"] {
        assert_eq!(age(&text, name), Some(90.0), "{name}: {text}");
    }

    metrics.group(GroupSeen {
        view: GroupView::default(),
        size: 1,
        max: 4,
        shrink: None,
        leaving: ["hosts-removed", "hosts-holding", "hosts-live"]
            .map(str::to_owned)
            .into(),
        every: Duration::from_secs(10),
    });
    let text = metrics.render(&hosts);
    assert_eq!(age(&text, "hosts-removed"), None, "{text}");
    for name in ["hosts-holding", "hosts-live", "hosts-kept"] {
        assert_eq!(age(&text, name), Some(90.0), "{name}: {text}");
    }
    assert!(
        text.contains("compute_fleet_host_info{host_name=\"hosts-removed\",state=\"draining\""),
        "{text}"
    );
}

/// Which hosts are leaving the group stands only as long as the leader's
/// looks confirm it: a failed look, a look the leader has not repeated
/// within six of its looks and at least [`LEAVING_FRESH_FOR`], or a look
/// that finds the group keeps the host, each has the host's renewal age
/// reported again.
#[test]
fn a_host_leaving_its_group_is_reported_again_without_a_fresh_look() {
    let metrics = Metrics::default();
    metrics.leads(true);
    let mut removed = host(1, "hosts-removed", HostState::Draining);
    removed.capacity.sandboxes = 0;
    let hosts = [removed];
    metrics.still([(HostId(1), Duration::from_secs(90))]);
    let seen = |leaving: &[&str], every: u64| GroupSeen {
        view: GroupView::default(),
        size: 1,
        max: 4,
        shrink: None,
        leaving: leaving.iter().copied().map(str::to_owned).collect(),
        every: Duration::from_secs(every),
    };
    let age = |metrics: &Metrics| {
        value(
            &metrics.render(&hosts),
            "compute_fleet_host_renewal_age_seconds{host_name=\"hosts-removed\"}",
        )
    };

    let looked_ago = |ago: Duration| {
        locked(&metrics.led).looked = Instant::now().checked_sub(ago);
    };
    let past_a_minute = LEAVING_FRESH_FOR + Duration::from_secs(1);

    metrics.group(seen(&["hosts-removed"], 10));
    assert_eq!(age(&metrics), None);
    metrics.group_failed();
    assert_eq!(age(&metrics), Some(90.0), "after a failed look");

    metrics.group(seen(&["hosts-removed"], 10));
    assert_eq!(age(&metrics), None);
    looked_ago(past_a_minute);
    assert_eq!(age(&metrics), Some(90.0), "past a stale look");

    // A leader that looks every 30 s waits six looks.
    metrics.group(seen(&["hosts-removed"], 30));
    looked_ago(past_a_minute);
    assert_eq!(age(&metrics), None, "within six slower looks");
    looked_ago(Duration::from_secs(181));
    assert_eq!(age(&metrics), Some(90.0), "past six slower looks");

    metrics.group(seen(&["hosts-removed"], 10));
    assert_eq!(age(&metrics), None);
    metrics.group(seen(&[], 10));
    assert_eq!(age(&metrics), Some(90.0), "once the group keeps it");
}

#[test]
fn every_replica_reports_each_host_s_registrations_and_refusals() {
    let metrics = Metrics::default();
    let mut restarted = host(1, "hosts-a", HostState::Live);
    restarted.tally = Tally {
        registrations: 3,
        refused_wakes: 131,
        refused_places: 2,
    };
    let hosts = [restarted, host(2, "hosts-b", HostState::Draining)];
    // A replica that does not lead reports them all the same.
    for leads in [false, true] {
        metrics.leads(leads);
        let text = metrics.render(&hosts);
        let sample = |series: &str| value(&text, series);
        assert_eq!(
            sample("compute_control_host_registrations_total{host_name=\"hosts-a\"}"),
            Some(3.0),
            "{text}"
        );
        assert_eq!(
            sample("compute_control_host_registrations_total{host_name=\"hosts-b\"}"),
            Some(0.0)
        );
        assert_eq!(
            sample("compute_control_host_refusals_total{host_name=\"hosts-a\",kind=\"wake\"}"),
            Some(131.0)
        );
        assert_eq!(
            sample("compute_control_host_refusals_total{host_name=\"hosts-a\",kind=\"place\"}"),
            Some(2.0)
        );
        assert_eq!(
            sample("compute_control_host_refusals_total{host_name=\"hosts-b\",kind=\"wake\"}"),
            Some(0.0)
        );
        assert!(text.contains("# TYPE compute_control_host_refusals_total counter"));
    }
}

#[test]
fn a_lost_host_is_listed_but_reports_no_capacity() {
    let metrics = Metrics::default();
    metrics.leads(true);
    let hosts = [
        host(1, "hosts-a", HostState::Live),
        host(2, "hosts-b", HostState::Lost),
    ];
    let text = metrics.render(&hosts);
    assert!(text.contains("compute_fleet_host_info{host_name=\"hosts-b\",state=\"lost\""));
    assert!(!text.contains("compute_fleet_host_memory_free_bytes{host_name=\"hosts-b\"}"));
    assert!(!text.contains("compute_fleet_host_disk_available_bytes{host_name=\"hosts-b\"}"));
}

#[test]
fn unknown_filesystem_space_is_absent_but_zero_is_a_real_reading() {
    let metrics = Metrics::default();
    metrics.leads(true);
    let mut older = host(1, "older", HostState::Live);
    older.capacity.disk_available_mib = None;
    let mut full = host(2, "full", HostState::Live);
    full.capacity.disk_available_mib = Some(0);
    let text = metrics.render(&[older, full]);
    assert_eq!(
        value(
            &text,
            "compute_fleet_host_disk_available_bytes{host_name=\"older\"}"
        ),
        None
    );
    assert_eq!(
        value(
            &text,
            "compute_fleet_host_disk_available_bytes{host_name=\"full\"}"
        ),
        Some(0.0)
    );
}

#[test]
fn requests_count_by_route_and_outcome_with_their_latency() {
    let metrics = Metrics::default();
    let route = "/v1/sandboxes/{id}/wake";
    metrics.request("POST", route, "ok", Duration::from_millis(30));
    metrics.request("POST", route, "no_capacity", Duration::from_secs(2));
    metrics.request("POST", route, "no_capacity", Duration::from_secs(90));
    let text = metrics.render(&[]);
    let labels = "method=\"POST\",route=\"/v1/sandboxes/{id}/wake\"";
    assert_eq!(
        value(
            &text,
            &format!("compute_control_requests_total{{{labels},outcome=\"no_capacity\"}}")
        ),
        Some(2.0)
    );
    let bucket = |le: &str| {
        value(
            &text,
            &format!("compute_control_request_duration_seconds_bucket{{{labels},le=\"{le}\"}}"),
        )
    };
    assert_eq!(bucket("0.025"), Some(0.0));
    assert_eq!(bucket("0.05"), Some(1.0));
    assert_eq!(bucket("2.5"), Some(2.0));
    assert_eq!(bucket("60"), Some(2.0));
    assert_eq!(bucket("+Inf"), Some(3.0));
    assert_eq!(
        value(
            &text,
            &format!("compute_control_request_duration_seconds_count{{{labels}}}")
        ),
        Some(3.0)
    );
}

#[test]
fn every_family_says_what_it_is_once() {
    let metrics = Metrics::default();
    metrics.leads(true);
    metrics.request("GET", "/v1/hosts", "ok", Duration::from_millis(1));
    metrics.group(GroupSeen {
        view: GroupView {
            hosts: 1,
            booting: 1,
            ..GroupView::default()
        },
        size: 2,
        max: 4,
        shrink: Some(ShrinkSeen::default()),
        leaving: BTreeSet::new(),
        every: Duration::from_secs(10),
    });
    let text = metrics.render(&[host(1, "hosts-a", HostState::Live)]);
    let mut families = Vec::new();
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("# TYPE ") {
            let name = rest.split(' ').next().unwrap();
            assert!(!families.contains(&name), "{name} twice");
            families.push(name);
        } else if !line.starts_with('#') {
            let series = line.split(['{', ' ']).next().unwrap();
            assert!(
                families
                    .iter()
                    .any(|family| series == *family || series.starts_with(&format!("{family}_"))),
                "{series} has no family"
            );
        }
    }
    assert_eq!(
        value(&text, "compute_fleet_group_hosts{state=\"booting\"}"),
        Some(1.0)
    );
    assert_eq!(value(&text, "compute_fleet_group_max_size"), Some(4.0));
}

/// The leader's shrinking of the group is watched: the host on its way out
/// and for how long, what it still holds, the removals and take-backs, and
/// the hosts it skips, so an alert can catch removals failing over and
/// over or a host left draining.
#[test]
fn the_leaders_shrinking_is_reported() {
    let metrics = Metrics::default();
    metrics.leads(true);
    metrics.group(GroupSeen {
        view: GroupView::default(),
        size: 3,
        max: 4,
        shrink: Some(ShrinkSeen {
            outgoing: Some("hosts-b".to_owned()),
            draining_for: Duration::from_secs(1234),
            left: Some(2),
            skipped: 1,
            held_back: false,
            removals: 4,
            removal_failures: 3,
            taken_back: [2, 1],
            rotating: true,
            aged: 2,
            rotated: 1,
            replacements: 1,
        }),
        leaving: BTreeSet::new(),
        every: Duration::from_secs(10),
    });
    let text = metrics.render(&[]);
    for (series, expected) in [
        ("compute_fleet_shrink_outgoing{host=\"hosts-b\"}", 1.0),
        ("compute_fleet_shrink_draining_seconds", 1234.0),
        ("compute_fleet_shrink_sandboxes_left", 2.0),
        ("compute_fleet_shrink_skipped_hosts", 1.0),
        ("compute_fleet_shrink_held_back", 0.0),
        ("compute_fleet_shrink_removals_total{outcome=\"ok\"}", 4.0),
        (
            "compute_fleet_shrink_removals_total{outcome=\"failed\"}",
            3.0,
        ),
        (
            "compute_fleet_shrink_taken_back_total{reason=\"grow\"}",
            2.0,
        ),
        (
            "compute_fleet_shrink_taken_back_total{reason=\"slow\"}",
            1.0,
        ),
        ("compute_fleet_rotation_aged_hosts", 2.0),
        ("compute_fleet_rotation_outgoing", 1.0),
        ("compute_fleet_rotation_replacements_total", 1.0),
        ("compute_fleet_rotation_removals_total", 1.0),
    ] {
        assert_eq!(value(&text, series), Some(expected), "{series}");
    }
    metrics.leads(false);
    assert_eq!(
        value(
            &metrics.render(&[]),
            "compute_fleet_shrink_draining_seconds"
        ),
        None,
        "only the leader reports it"
    );
}

#[test]
fn label_values_are_escaped() {
    let mut text = Text::default();
    text.sample("x", &[("route", "a\"b\\c\nd")], 1);
    assert_eq!(text.0, "x{route=\"a\\\"b\\\\c\\nd\"} 1\n");
}

#[test]
fn invented_methods_share_one_label() {
    use axum::http::Method;
    assert_eq!(method_label(&Method::POST), "POST");
    for invented in ["BREW", "PROPFIND", "X-ANYTHING"] {
        let method = Method::from_bytes(invented.as_bytes()).unwrap();
        assert_eq!(method_label(&method), "OTHER", "{invented}");
    }
}
