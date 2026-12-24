use super::*;
use compute_core::Step;
use serde_json::{Value as Json, json};

#[test]
fn steps_are_named_as_the_wire_names_them() {
    let named: Vec<&str> = Step::ALL
        .iter()
        .map(|step| crate::host::step_name(*step))
        .collect();
    assert_eq!(named, STEPS);
}

#[test]
fn every_metric_is_named_once_and_each_label_once() {
    for (index, metric) in METRICS.iter().enumerate() {
        assert!(
            METRICS[..index]
                .iter()
                .all(|other| other.name != metric.name),
            "{} is listed twice",
            metric.name
        );
        for (at, label) in metric.labels.iter().enumerate() {
            assert!(
                !label.values.is_empty(),
                "{} {} has no values",
                metric.name,
                label.name
            );
            assert!(
                !label.values.contains(&OTHER),
                "{} {} lists what stands for the values it does not",
                metric.name,
                label.name
            );
            assert!(
                metric.labels[..at]
                    .iter()
                    .all(|other| other.name != label.name),
                "{} has {} twice",
                metric.name,
                label.name
            );
            assert!(
                !RESOURCE.contains(&label.name),
                "{} labels data points with a resource attribute",
                metric.name
            );
        }
    }
}

fn attributes(pairs: &[(&str, &str)]) -> Json {
    pairs
        .iter()
        .map(|(key, value)| json!({"key": key, "value": {"stringValue": value}}))
        .collect()
}

fn number(labels: &[(&str, &str)], value: &Json) -> Json {
    let mut point =
        json!({"attributes": attributes(labels), "timeUnixNano": "1700000000000000000"});
    point
        .as_object_mut()
        .unwrap()
        .extend(value.as_object().unwrap().clone());
    point
}

fn sum(name: &str, points: &[Json]) -> Json {
    json!({"name": name, "sum": {"dataPoints": points, "aggregationTemporality": 2, "isMonotonic": true}})
}

fn gauge(name: &str, points: &[Json]) -> Json {
    json!({"name": name, "gauge": {"dataPoints": points}})
}

fn histogram(name: &str, labels: &[(&str, &str)], bounds: &[f64]) -> Json {
    let buckets: Vec<String> = (0..=bounds.len())
        .map(|index| if index == 0 { "2" } else { "0" }.to_owned())
        .collect();
    json!({"name": name, "histogram": {"aggregationTemporality": 2, "dataPoints": [{
        "attributes": attributes(labels),
        "startTimeUnixNano": "1600000000000000000",
        "timeUnixNano": "1700000000000000000",
        "count": "2",
        "sum": 0.0015,
        "bucketCounts": buckets,
        "explicitBounds": bounds,
    }]}})
}

fn export(resource: &[(&str, &str)], metrics: &[Json]) -> Vec<u8> {
    serde_json::to_vec(&json!({"resourceMetrics": [{
        "resource": {"attributes": attributes(resource)},
        "scopeMetrics": [{"scope": {"name": "anything", "version": "x"}, "metrics": metrics}],
    }]}))
    .unwrap()
}

fn names(hosts: &[&str]) -> Vec<String> {
    hosts.iter().map(|host| (*host).to_owned()).collect()
}

fn resource_of(checked: &Checked) -> Vec<(String, String)> {
    let out: Json = serde_json::from_slice(&checked.export).unwrap();
    out["resourceMetrics"][0]["resource"]["attributes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|attribute| {
            (
                attribute["key"].as_str().unwrap().to_owned(),
                attribute["value"]["stringValue"]
                    .as_str()
                    .unwrap()
                    .to_owned(),
            )
        })
        .collect()
}

fn metric_names(checked: &Checked) -> Vec<String> {
    let out: Json = serde_json::from_slice(&checked.export).unwrap();
    out["resourceMetrics"][0]["scopeMetrics"][0]["metrics"]
        .as_array()
        .unwrap()
        .iter()
        .map(|metric| metric["name"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn what_keeps_to_the_list_goes_on_under_the_hosts_own_name() {
    let sent = export(
        &[
            ("host.name", "hosts-a"),
            ("service.name", "pretender"),
            ("service.instance.id", "hosts-b"),
            ("service.version", "0.0.0-sha.abc123"),
            ("compute.memory_profile", "bare_metal"),
            ("team", "someone-elses"),
        ],
        &[
            sum(
                "compute.alarm.count",
                &[number(
                    &[("compute.alarm", "broken")],
                    &json!({"asInt": "0"}),
                )],
            ),
            gauge(
                "compute.sandbox.count",
                &[
                    number(&[("compute.level", "running")], &json!({"asInt": "3"})),
                    number(&[("compute.level", "paused")], &json!({"asInt": 1})),
                ],
            ),
            histogram(
                "compute.request.duration",
                &[("compute.request", "wake")],
                &BOUNDS,
            ),
        ],
    );
    let checked = check(&sent, &names(&["hosts-a"])).unwrap();
    assert_eq!((checked.kept, checked.rejected), (4, 0));
    assert_eq!(
        resource_of(&checked),
        [
            ("service.name", "compute-host"),
            ("service.instance.id", "hosts-a"),
            ("host.name", "hosts-a"),
        ]
        .map(|(key, value)| (key.to_owned(), value.to_owned()))
    );
    let out: Json = serde_json::from_slice(&checked.export).unwrap();
    let scope = &out["resourceMetrics"][0]["scopeMetrics"][0];
    assert_eq!(scope["scope"], json!({"name": "compute-host"}));
    assert_eq!(scope["metrics"][1]["unit"], "{sandbox}");
    let points = &scope["metrics"][1]["gauge"]["dataPoints"];
    assert_eq!(value_of(points, &["paused"])["asInt"], "1");
    assert_eq!(value_of(points, &["running"])["asInt"], "3");
}

#[test]
fn a_host_cannot_speak_for_another() {
    let sent = export(&[("host.name", "hosts-b")], &[]);
    assert_eq!(
        check(&sent, &names(&["hosts-a"])).unwrap_err(),
        Refused::OtherHost("the certificate does not name hosts-b".to_owned())
    );
    let unnamed = export(&[], &[]);
    let checked = check(&unnamed, &names(&["hosts-a"])).unwrap();
    assert_eq!(
        resource_of(&checked)[2],
        ("host.name".to_owned(), "hosts-a".to_owned())
    );
    assert!(matches!(
        check(&unnamed, &names(&["hosts-a", "hosts-c"])),
        Err(Refused::Malformed(_))
    ));
    assert!(matches!(
        check(b"{\"resourceMetrics\": 3}", &names(&["hosts-a"])),
        Err(Refused::Malformed(_))
    ));
}

#[test]
fn the_services_own_metrics_and_unlisted_ones_never_go_on() {
    let sent = export(
        &[("host.name", "hosts-a")],
        &[
            gauge(
                "compute.fleet.host.info",
                &[number(&[("state", "live")], &json!({"asInt": "1"}))],
            ),
            sum(
                "compute_control_hosts_given_up_total",
                &[number(&[], &json!({"asInt": "1"}))],
            ),
            gauge(
                "compute.stream.open",
                &[number(&[], &json!({"asInt": "2"}))],
            ),
        ],
    );
    let checked = check(&sent, &names(&["hosts-a"])).unwrap();
    assert_eq!((checked.kept, checked.rejected), (1, 0));
    assert_eq!(metric_names(&checked), ["compute.stream.open"]);
    assert_eq!(checked.problem, None);
    assert_eq!(
        unknown(&checked),
        (
            2,
            vec![
                "compute.fleet.host.info",
                "compute_control_hosts_given_up_total"
            ]
        )
    );
}

#[test]
fn a_data_point_carries_each_of_its_labels_once() {
    let sent = export(
        &[("host.name", "hosts-a")],
        &[gauge(
            "compute.sandbox.count",
            &[
                number(&[("compute.level", "running")], &json!({"asInt": "1"})),
                json!({
                    "attributes": [{"key": "compute.level", "value": {"intValue": "3"}}],
                    "timeUnixNano": "1700000000000000000",
                    "asInt": "1",
                }),
                number(&[("host.name", "hosts-b")], &json!({"asInt": "1"})),
                number(&[], &json!({"asInt": "1"})),
                number(
                    &[("compute.level", "paused"), ("compute.level", "saved")],
                    &json!({"asInt": "1"}),
                ),
            ],
        )],
    );
    let checked = check(&sent, &names(&["hosts-a"])).unwrap();
    assert_eq!((checked.kept, checked.rejected), (1, 4));
    assert_eq!(unknown(&checked), (0, vec![]));
}

/// The one data point of `points` with these label values.
fn value_of<'a>(points: &'a Json, values: &[&str]) -> &'a Json {
    let mut found = points.as_array().unwrap().iter().filter(|point| {
        let labels = point["attributes"].as_array().unwrap();
        labels
            .iter()
            .map(|label| label["value"]["stringValue"].as_str().unwrap())
            .eq(values.iter().copied())
    });
    let one = found.next().expect("no data point has these values");
    assert!(found.next().is_none(), "two data points of one series");
    one
}

fn unknown(checked: &Checked) -> (u64, Vec<&str>) {
    let names = checked.unknown_names.iter().map(String::as_str).collect();
    (checked.unknown, names)
}

/// The metrics `metrics` go on as, none of them refused.
fn passed(metrics: &[Json]) -> (Json, Checked) {
    let sent = export(&[("host.name", "hosts-a")], metrics);
    let checked = check(&sent, &names(&["hosts-a"])).unwrap();
    assert_eq!((checked.rejected, &checked.problem), (0, &None));
    let mut out: Json = serde_json::from_slice(&checked.export).unwrap();
    let metrics = out["resourceMetrics"][0]["scopeMetrics"][0]["metrics"].take();
    (metrics, checked)
}

#[test]
fn a_newer_hosts_values_are_counted_together_as_other() {
    let moved = |kind: &str, bytes: &str, start: &str, at: &str| {
        let mut point = number(
            &[
                ("compute.step", "save"),
                ("compute.cause", "idle"),
                ("compute.bytes.kind", kind),
            ],
            &json!({"asInt": bytes}),
        );
        point["startTimeUnixNano"] = json!(start);
        point["timeUnixNano"] = json!(at);
        point
    };
    let (metrics, checked) = passed(&[sum(
        "compute.step.moved",
        &[
            moved("uploaded", "5", "20", "30"),
            moved("squeezed", "7", "20", "30"),
            moved("folded", "11", "10", "40"),
        ],
    )]);
    let points = &metrics[0]["sum"]["dataPoints"];
    assert_eq!(points.as_array().unwrap().len(), 2);
    assert_eq!(
        value_of(points, &["save", "idle", "uploaded"])["asInt"],
        "5"
    );
    let other = value_of(points, &["save", "idle", "other"]);
    assert_eq!(other["asInt"], "18");
    assert_eq!(other["startTimeUnixNano"], "10");
    assert_eq!(other["timeUnixNano"], "40");
    assert_eq!(checked.kept, 3);
    assert_eq!(
        unknown(&checked),
        (
            2,
            vec![
                "compute.step.moved{compute.bytes.kind=folded}",
                "compute.step.moved{compute.bytes.kind=squeezed}",
            ]
        )
    );
}

#[test]
fn a_newer_hosts_histograms_are_added_up() {
    let mut durations = histogram(
        "compute.request.duration",
        &[("compute.request", "clone")],
        &BOUNDS,
    );
    let points = durations["histogram"]["dataPoints"].as_array_mut().unwrap();
    let mut second = points[0].clone();
    second["attributes"] = attributes(&[("compute.request", "merge")]);
    second["count"] = json!("4");
    second["sum"] = json!(400.0);
    second["timeUnixNano"] = json!("1700000000000000007");
    second["bucketCounts"][0] = json!("1");
    second["bucketCounts"][BOUNDS.len()] = json!("3");
    points.push(second);
    let mut without_a_sum = durations.clone();
    let (metrics, checked) = passed(&[durations]);
    let points = &metrics[0]["histogram"]["dataPoints"];
    assert_eq!(points.as_array().unwrap().len(), 1);
    let other = value_of(points, &["other"]);
    assert_eq!(other["count"], "6");
    assert_eq!(other["sum"], 400.0015);
    assert_eq!(other["timeUnixNano"], "1700000000000000007");
    let mut buckets = vec!["0"; BOUNDS.len() + 1];
    buckets[0] = "3";
    buckets[BOUNDS.len()] = "3";
    assert_eq!(other["bucketCounts"], json!(buckets));
    assert_eq!((checked.kept, checked.unknown), (2, 2));

    // Without the sum of one of them, that of both is not known.
    without_a_sum["histogram"]["dataPoints"][1]["sum"].take();
    let (metrics, _) = passed(&[without_a_sum]);
    let other = value_of(&metrics[0]["histogram"]["dataPoints"], &["other"]);
    assert_eq!((&other["count"], &other["sum"]), (&json!("6"), &Json::Null));
}

#[test]
fn every_metric_is_joined_as_its_meaning_asks() {
    use Joined::{Added, Largest, Smallest};
    // A new gauge needs a line here: whether its readings add up is its
    // own question. Counters and histograms always do.
    let gauges = [
        ("compute.step.in_flight", Added),
        ("compute.step.oldest_age", Largest),
        ("compute.stream.open", Added),
        ("compute.canary.last_run", Smallest),
        ("compute.sample.time", Largest),
        ("compute.sample.age", Largest),
        ("compute.sandbox.count", Added),
        ("compute.sandbox.memory", Added),
        ("compute.sandbox.unhealthy", Added),
        ("compute.host.memory.available", Added),
        ("compute.host.zswap.stored", Added),
        ("compute.host.zswap.original", Added),
        ("compute.host.swap.total", Added),
        ("compute.host.swap.free", Added),
        ("compute.host.hugepages.free", Added),
        ("compute.transfer.foreground", Added),
        ("compute.transfer.background", Added),
        ("compute.memory.requested", Added),
        ("compute.memory.borrowed", Added),
        ("compute.memory.compressed", Added),
        ("compute.memory.swapped", Added),
        ("compute.memory.stalled", Added),
        ("compute.memory.level", Largest),
        ("compute.memory.held_back", Added),
        ("compute.memory.shortfall", Added),
        ("compute.memory.relief", Added),
        ("compute.memory.over_bound", Added),
        ("compute.memory.bringing_down", Added),
        ("process.memory.usage", Added),
    ];
    let (listed, others): (Vec<&Metric>, Vec<&Metric>) = METRICS
        .iter()
        .partition(|metric| metric.kind == Kind::Gauge);
    let listed: Vec<(&str, Joined)> = listed
        .iter()
        .map(|metric| (metric.name, metric.joined))
        .collect();
    assert_eq!(listed, gauges);
    for metric in others {
        assert_eq!(metric.joined, Added, "{}", metric.name);
    }
}

#[test]
fn a_newer_hosts_readings_add_up_only_where_that_means_something() {
    let steps = |value: [&Json; 2]| {
        [("fold", value[0]), ("melt", value[1])]
            .map(|(step, value)| number(&[("compute.step", step)], value))
    };
    let (metrics, _) = passed(&[
        gauge(
            "compute.step.in_flight",
            &steps([&json!({"asInt": "2"}), &json!({"asInt": "1"})]),
        ),
        gauge(
            "compute.step.oldest_age",
            &steps([&json!({"asDouble": 90.5}), &json!({"asDouble": 30.0})]),
        ),
        gauge(
            "compute.memory.level",
            &[("resting", "9"), ("napping", "4")].map(|(activity, value)| {
                number(&[("compute.activity", activity)], &json!({"asInt": value}))
            }),
        ),
        gauge(
            "compute.canary.last_run",
            &[("clone", 200.5), ("merge", 100.5)].map(|(path, value)| {
                number(
                    &[("compute.canary.path", path)],
                    &json!({"asDouble": value}),
                )
            }),
        ),
    ]);
    let other = |at: usize| value_of(&metrics[at]["gauge"]["dataPoints"], &["other"]);
    assert_eq!(other(0)["asInt"], "3");
    assert_eq!(other(1)["asDouble"], 90.5);
    assert_eq!(other(2)["asInt"], "9");
    assert_eq!(other(3)["asDouble"], 100.5, "a stuck path shows");
}

#[test]
fn a_newer_hosts_labels_are_taken_off() {
    let (metrics, checked) = passed(&[
        gauge(
            "compute.sandbox.count",
            &[
                number(
                    &[("compute.level", "running"), ("compute.tier", "a")],
                    &json!({"asInt": "2"}),
                ),
                number(
                    &[("compute.tier", "b"), ("compute.level", "running")],
                    &json!({"asInt": "3"}),
                ),
                // Nor does one named as the host itself is get through.
                number(
                    &[("compute.level", "paused"), ("host.name", "hosts-b")],
                    &json!({"asInt": "1"}),
                ),
            ],
        ),
        sum(
            "compute.stream.opened",
            &[
                number(&[("compute.via", "a")], &json!({"asInt": "4"})),
                number(&[("compute.via", "b")], &json!({"asInt": "5"})),
            ],
        ),
    ]);
    let counts = &metrics[0]["gauge"]["dataPoints"];
    assert_eq!(counts.as_array().unwrap().len(), 2);
    assert_eq!(value_of(counts, &["running"])["asInt"], "5");
    assert_eq!(value_of(counts, &["paused"])["asInt"], "1");
    let opened = &metrics[1]["sum"]["dataPoints"];
    assert_eq!(value_of(opened, &[])["asInt"], "9");
    assert_eq!(
        unknown(&checked),
        (
            5,
            vec![
                "compute.sandbox.count{compute.tier}",
                "compute.sandbox.count{host.name}",
                "compute.stream.opened{compute.via}",
            ]
        )
    );
}

#[test]
fn a_hosts_own_text_never_goes_on_and_adds_one_series_at_most() {
    let hostile = |at: usize| format!("evil-{at}\n\"}}{}", "x".repeat(1000));
    let points: Vec<Json> = (0..500)
        .map(|at| {
            number(
                &[
                    ("compute.level", hostile(at).as_str()),
                    (hostile(at).as_str(), "evil"),
                ],
                &json!({"asInt": "1"}),
            )
        })
        .collect();
    let mut sent = vec![gauge("compute.sandbox.count", &points)];
    sent.extend((0..500).map(|at| gauge(&hostile(at), &points[..1])));
    let (metrics, checked) = passed(&sent);
    assert!(!metrics.to_string().contains("evil"));
    assert_eq!(metrics.as_array().unwrap().len(), 1);
    let points = metrics[0]["gauge"]["dataPoints"].as_array().unwrap();
    assert_eq!(points.len(), 1);
    assert_eq!(points[0]["asInt"], "500");
    // What is told of it for the log is bounded too.
    let (unknown, names) = unknown(&checked);
    assert_eq!((unknown, names.len()), (1000, UNKNOWN_NAMED));
    assert!(names.iter().all(|name| name.len() < 200));
}

#[test]
fn what_is_malformed_is_rejected_from_a_newer_host_too() {
    let level = |level: &str, value: &Json| number(&[("compute.level", level)], value);
    let sent = export(
        &[("host.name", "hosts-a")],
        &[
            gauge(
                "compute.sandbox.count",
                &[
                    level("frozen", &json!({"asInt": i64::MAX.to_string()})),
                    // Too much together, and not of one type.
                    level("melted", &json!({"asInt": "1"})),
                    level("melted", &json!({"asDouble": 1.0})),
                    level("melted", &json!({})),
                ],
            ),
            gauge(
                "compute.sandbox.memory",
                &[
                    level("frozen", &json!({"asDouble": f64::MAX})),
                    level("melted", &json!({"asDouble": f64::MAX})),
                ],
            ),
            histogram(
                "compute.request.duration",
                &[("compute.request", "clone")],
                &[1.0, 2.0],
            ),
        ],
    );
    let checked = check(&sent, &names(&["hosts-a"])).unwrap();
    assert_eq!((checked.kept, checked.rejected), (2, 5));
    assert_eq!(
        checked.problem.as_deref(),
        Some("compute.sandbox.count data points do not add up")
    );
}

#[test]
fn values_and_shapes_are_what_hosts_send() {
    let sent = export(
        &[("host.name", "hosts-a")],
        &[
            // A gauge sent as a count, and a count that went down.
            sum(
                "compute.stream.open",
                &[number(&[], &json!({"asInt": "2"}))],
            ),
            sum(
                "compute.stream.opened",
                &[number(&[], &json!({"asInt": "-1"}))],
            ),
            gauge("compute.sample.age", &[number(&[], &json!({}))]),
            gauge(
                "compute.sample.age",
                &[number(&[], &json!({"asInt": "1", "asDouble": 1.0}))],
            ),
            // Bounds other than the hosts' own.
            histogram(
                "compute.request.duration",
                &[("compute.request", "wake")],
                &[1.0, 2.0],
            ),
            json!({"name": "compute.stream.opened", "sum": {
                "dataPoints": [number(&[], &json!({"asInt": "1"}))],
                "aggregationTemporality": 1, "isMonotonic": true,
            }}),
        ],
    );
    let checked = check(&sent, &names(&["hosts-a"])).unwrap();
    assert_eq!((checked.kept, checked.rejected), (0, 6));
    assert_eq!(metric_names(&checked), Vec::<String>::new());
}

#[test]
fn what_a_host_says_of_itself_adds_no_series() {
    // However a host varies its own resource attributes and scope, its
    // metrics go on under the same resource and scope, so it cannot grow
    // the series its metrics make.
    let points = [gauge(
        "compute.sandbox.count",
        &[number(
            &[("compute.level", "running")],
            &json!({"asInt": "1"}),
        )],
    )];
    let passed: Vec<Vec<u8>> = (0..32)
        .map(|version| {
            let version = format!("0.0.{version}");
            let version = version.as_str();
            let team = format!("team.{version}");
            let sent = serde_json::to_vec(&json!({"resourceMetrics": [{
                "resource": {"attributes": attributes(&[
                    ("host.name", "hosts-a"),
                    ("service.version", version),
                    ("compute.memory_profile", version),
                    ("host.arch", version),
                    ("os.type", version),
                    (team.as_str(), "x"),
                ])},
                "scopeMetrics": [{"scope": {"name": version, "version": version}, "metrics": points}],
            }]}))
            .unwrap();
            check(&sent, &names(&["hosts-a"])).unwrap().export
        })
        .collect();
    assert!(passed.iter().all(|export| *export == passed[0]));
    let out: Json = serde_json::from_slice(&passed[0]).unwrap();
    let resource = &out["resourceMetrics"][0];
    assert_eq!(
        resource["resource"]["attributes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|attribute| attribute["key"].as_str().unwrap())
            .collect::<Vec<_>>(),
        RESOURCE
    );
    assert_eq!(
        resource["scopeMetrics"][0]["scope"],
        json!({"name": "compute-host"})
    );
}
