//! The replica's metrics, and the hosts' metrics it passes on.

use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use compute_protocol::host::{ErrorCode, Reply, Request};
use serde_json::{Value, json};
use tokio::net::TcpListener;

use crate::support::{Act, Fleet, OPERATOR_KEY, given_up, until, value};

/// A metrics store that keeps what it is sent and answers `status`,
/// with `retry_after` when set.
#[derive(Clone, Default)]
struct Store {
    got: Arc<Mutex<Vec<(String, Bytes)>>>,
    status: Arc<Mutex<Option<StatusCode>>>,
    retry_after: Arc<Mutex<Option<&'static str>>>,
}

impl Store {
    /// The exports it was sent, parsed.
    fn exports(&self) -> Vec<Value> {
        let got = self.got.lock().unwrap();
        got.iter()
            .map(|(_, body)| serde_json::from_slice(body).unwrap())
            .collect()
    }
}

async fn take(State(store): State<Store>, headers: HeaderMap, body: Bytes) -> Response {
    let kind = headers
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    store.got.lock().unwrap().push((kind, body));
    let status = store.status.lock().unwrap().unwrap_or(StatusCode::OK);
    let mut answer = (status, "{}").into_response();
    if let Some(after) = *store.retry_after.lock().unwrap() {
        answer
            .headers_mut()
            .insert("retry-after", HeaderValue::from_static(after));
    }
    answer
}

async fn metrics_store() -> (Store, String) {
    let store = Store::default();
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let url = format!(
        "http://{}/api/v1/otlp/v1/metrics",
        listener.local_addr().unwrap()
    );
    let router = Router::new()
        .route("/api/v1/otlp/v1/metrics", post(take))
        .with_state(store.clone());
    tokio::spawn(async move { axum::serve(listener, router).await });
    (store, url)
}

fn text(key: &str, value: &str) -> Value {
    json!({"key": key, "value": {"stringValue": value}})
}

/// A gauge data point of `value` with the attributes `labels`.
fn point(labels: &[(&str, &str)], value: i64) -> Value {
    let attributes: Vec<Value> = labels.iter().map(|(key, value)| text(key, value)).collect();
    json!({"attributes": attributes, "asInt": value.to_string(), "timeUnixNano": "1"})
}

/// An export from `host` of `metrics`, describing itself by more than
/// the control service passes on.
fn export_of(host: &str, metrics: &[Value]) -> Value {
    json!({
        "resourceMetrics": [{
            "resource": {"attributes": [
                text("service.name", "something-else"),
                text("host.name", host),
                text("compute.memory_profile", "bare_metal"),
                text("team", "not-a-host-attribute"),
            ]},
            "scopeMetrics": [{"scope": {"name": "compute-host"}, "metrics": metrics}],
        }],
    })
}

/// One sandbox count, as hosts send it.
fn sandboxes(value: i64) -> Value {
    json!({
        "name": "compute.sandbox.count",
        "unit": "{sandbox}",
        "gauge": {"dataPoints": [point(&[("compute.level", "running")], value)]},
    })
}

fn export(host: &str) -> Value {
    export_of(host, &[sandboxes(3)])
}

/// The resource attributes and metric names of `export`'s one resource.
fn shape(export: &Value) -> (Vec<(String, String)>, Vec<String>) {
    let resource = &export["resourceMetrics"][0];
    let mut attributes: Vec<(String, String)> = resource["resource"]["attributes"]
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
        .collect();
    attributes.sort();
    let names = resource["scopeMetrics"][0]["metrics"]
        .as_array()
        .unwrap()
        .iter()
        .map(|metric| metric["name"].as_str().unwrap().to_owned())
        .collect();
    (attributes, names)
}

#[tokio::test]
async fn a_host_s_own_metrics_are_passed_on_under_its_name_and_no_other_s() {
    let (store, url) = metrics_store().await;
    let fleet = Fleet::start_passing_metrics_to(&url).await;
    let host = fleet.host("hosts-a").await;

    let (status, _, answer) = host.post_metrics(&export("hosts-a")).await;
    assert_eq!((status, answer.as_str()), (200, "{}"));
    {
        let got = store.got.lock().unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].0, "application/json");
    }
    let sent = &store.exports()[0];
    let pair = |key: &str, value: &str| (key.to_owned(), value.to_owned());
    assert_eq!(
        shape(sent),
        (
            vec![
                pair("host.name", "hosts-a"),
                pair("service.instance.id", "hosts-a"),
                pair("service.name", "compute-host"),
            ],
            vec!["compute.sandbox.count".to_owned()],
        ),
        "under the host's own name, with nothing else the host says of itself"
    );
    let points =
        &sent["resourceMetrics"][0]["scopeMetrics"][0]["metrics"][0]["gauge"]["dataPoints"];
    assert_eq!(points[0]["asInt"], "3");
    assert_eq!(
        points[0]["attributes"],
        json!([text("compute.level", "running")])
    );

    // Another host's name, or what is not an export, is refused before
    // the store sees it.
    let (status, _, _) = host.post_metrics(&export("hosts-b")).await;
    assert_eq!(status, 403);
    let (status, _, _) = host
        .post_metrics(&json!({"resourceMetrics": "not a list"}))
        .await;
    assert_eq!(status, 400);
    assert_eq!(store.got.lock().unwrap().len(), 1);

    // The store's refusals reach the host as the store gave them, with
    // when to retry, so it retries what the store asks it to.
    *store.status.lock().unwrap() = Some(StatusCode::SERVICE_UNAVAILABLE);
    *store.retry_after.lock().unwrap() = Some("7");
    let (status, retry_after, _) = host.post_metrics(&export("hosts-a")).await;
    assert_eq!((status, retry_after.as_deref()), (503, Some("7")));

    let text = fleet.scrape().await;
    for (outcome, count) in [("forwarded", 1.0), ("refused", 2.0), ("failed", 1.0)] {
        assert_eq!(
            value(
                &text,
                &format!("compute_control_host_metrics_total{{outcome=\"{outcome}\"}}")
            ),
            Some(count),
            "{outcome}"
        );
    }
}

/// How many data points `answer` tells the host were rejected.
fn rejected(answer: &str) -> u64 {
    let answer: Value = serde_json::from_str(answer).unwrap();
    let rejected = &answer["partialSuccess"]["rejectedDataPoints"];
    rejected.as_str().map_or(0, |count| count.parse().unwrap())
}

#[tokio::test]
async fn data_points_hosts_do_not_send_are_left_out_and_reported_as_rejected() {
    let (store, url) = metrics_store().await;
    let fleet = Fleet::start_passing_metrics_to(&url).await;
    let host = fleet.host("hosts-a").await;

    // One without its label, beside a good one.
    let malformed = json!({
        "name": "compute.sandbox.count",
        "unit": "{sandbox}",
        "gauge": {"dataPoints": [point(&[], 1)]},
    });
    let (status, _, answer) = host
        .post_metrics(&export_of("hosts-a", &[sandboxes(2), malformed.clone()]))
        .await;
    assert_eq!((status, rejected(&answer)), (200, 1), "{answer}");
    let sent = store.exports();
    assert_eq!(sent.len(), 1);
    assert_eq!(shape(&sent[0]).1, vec!["compute.sandbox.count".to_owned()]);

    // An export with nothing to pass on does not reach the store.
    let (status, _, answer) = host.post_metrics(&export_of("hosts-a", &[malformed])).await;
    assert_eq!((status, rejected(&answer)), (200, 1), "{answer}");
    assert_eq!(store.got.lock().unwrap().len(), 1);

    let text = fleet.scrape().await;
    for (series, count) in [
        ("compute_control_host_metric_points_left_out_total", 2.0),
        ("compute_control_host_metric_points_unknown_total", 0.0),
        (
            "compute_control_host_metrics_total{outcome=\"refused\"}",
            1.0,
        ),
    ] {
        assert_eq!(value(&text, series), Some(count), "{series}: {text}");
    }
}

/// The log of this test's thread, on which everything it runs is.
#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Log {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().write(bytes)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Log {
    /// Its lines that hold `text`.
    fn lines(&self, text: &str) -> Vec<String> {
        let log = String::from_utf8(self.0.lock().unwrap().clone()).unwrap();
        log.lines()
            .filter(|line| line.contains(text))
            .map(str::to_owned)
            .collect()
    }
}

#[tokio::test]
async fn what_a_newer_host_sends_is_not_reported_to_it_as_rejected() {
    let log = Log::default();
    let writer = log.clone();
    let _logging = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_ansi(false)
            .with_writer(move || writer.clone())
            .finish(),
    );
    let (store, url) = metrics_store().await;
    let fleet = Fleet::start_passing_metrics_to(&url).await;
    let host = fleet.host("hosts-a").await;

    // A metric this release does not know, as also the fleet's own
    // series are when a host sends them; a value; and a label.
    let metric = json!({
        "name": "compute_fleet_host_info",
        "unit": "1",
        "gauge": {"dataPoints": [point(&[("host_name", "hosts-b")], 1)]},
    });
    let counted = json!({
        "name": "compute.sandbox.count",
        "unit": "{sandbox}",
        "gauge": {"dataPoints": [
            point(&[("compute.level", "frozen")], 4),
            point(&[("compute.level", "running"), ("compute.tier", "x")], 5),
        ]},
    });
    let (status, _, answer) = host
        .post_metrics(&export_of("hosts-a", &[metric.clone(), counted]))
        .await;
    assert_eq!((status, answer.as_str()), (200, "{}"));
    let sent = &store.exports()[0];
    assert_eq!(shape(sent).1, vec!["compute.sandbox.count".to_owned()]);
    let points =
        &sent["resourceMetrics"][0]["scopeMetrics"][0]["metrics"][0]["gauge"]["dataPoints"];
    let counts: Vec<(&Value, &Value)> = points
        .as_array()
        .unwrap()
        .iter()
        .map(|point| (&point["attributes"], &point["asInt"]))
        .collect();
    assert_eq!(
        counts,
        [
            (&json!([text("compute.level", "other")]), &json!("4")),
            (&json!([text("compute.level", "running")]), &json!("5")),
        ]
    );

    // Nor when nothing else is in the export, which then is no failure
    // to pass metrics on either.
    let (status, _, answer) = host.post_metrics(&export_of("hosts-a", &[metric])).await;
    assert_eq!((status, rejected(&answer)), (200, 0), "{answer}");
    assert_eq!(store.got.lock().unwrap().len(), 1);

    // What was unknown is in the log, once however often it is sent.
    let told = log.lines("metrics this release does not know");
    assert_eq!(told.len(), 1, "{told:?}");
    for part in [
        "host=\"hosts-a\"",
        "compute_fleet_host_info",
        "compute.sandbox.count{compute.level=frozen}",
        "compute.sandbox.count{compute.tier}",
    ] {
        assert!(told[0].contains(part), "{part} is not in {}", told[0]);
    }

    let text = fleet.scrape().await;
    for (series, count) in [
        ("compute_control_host_metric_points_left_out_total", 0.0),
        ("compute_control_host_metric_points_unknown_total", 4.0),
        (
            "compute_control_host_metrics_total{outcome=\"refused\"}",
            0.0,
        ),
    ] {
        assert_eq!(value(&text, series), Some(count), "{series}: {text}");
    }
}

#[tokio::test]
async fn without_a_store_hosts_may_post_no_metrics() {
    let fleet = Fleet::start().await;
    let host = fleet.host("hosts-a").await;
    let (status, _, _) = host.post_metrics(&export("hosts-a")).await;
    assert_eq!(status, 404);
}

#[tokio::test]
async fn the_leader_reports_the_fleet_and_every_replica_its_requests() {
    let fleet = Fleet::start().await;
    let host = fleet.host("hosts-a").await;
    let _host = host;
    fleet.create(json!({})).await;
    let (status, _) = fleet.get("/v1/sandboxes/not-an-id").await;
    assert_ne!(status, 200);

    let mut text = String::new();
    until(
        Duration::from_secs(10),
        "the leader reports the host",
        async || {
            text = fleet.scrape().await;
            value(&text, "compute_control_leader") == Some(1.0)
                && value(
                    &text,
                    "compute_fleet_host_renewal_age_seconds{host_name=\"hosts-a\"}",
                )
                .is_some()
        },
    )
    .await;
    assert!(
        text.contains("compute_fleet_host_info{host_name=\"hosts-a\",state=\"live\""),
        "{text}"
    );
    assert!(
        value(
            &text,
            "compute_fleet_host_memory_free_bytes{host_name=\"hosts-a\"}"
        )
        .is_some_and(|free| free > 0.0),
        "{text}"
    );
    assert_eq!(
        value(
            &text,
            "compute_control_requests_total{method=\"POST\",route=\"/v1/sandboxes\",outcome=\"ok\"}"
        ),
        Some(1.0),
        "{text}"
    );
    assert!(
        text.lines().any(|line| line.starts_with(
            "compute_control_requests_total{method=\"GET\",route=\"/v1/sandboxes/{id}\""
        ) && !line.contains("outcome=\"ok\"")),
        "{text}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_registering_afresh_and_refusing_as_full_is_counted() {
    let fleet = Fleet::start().await;
    let host = fleet.host("hosts-a").await;
    let registrations = "compute_control_host_registrations_total{host_name=\"hosts-a\"}";
    let refused_places =
        "compute_control_host_refusals_total{host_name=\"hosts-a\",kind=\"place\"}";
    let mut text = String::new();
    until(Duration::from_secs(5), "the host is listed", async || {
        text = fleet.scrape().await;
        value(&text, registrations).is_some()
    })
    .await;
    // Its first registration is not counted.
    assert_eq!(value(&text, registrations), Some(0.0), "{text}");
    assert_eq!(value(&text, refused_places), Some(0.0), "{text}");

    // Its agent stops answering, as one stuck under memory pressure, and
    // registers again once it is given up on.
    let old = host.epoch();
    host.renewing(false);
    given_up(&fleet, &host).await;
    host.renewing(true);
    until(
        Duration::from_secs(10),
        "its fresh registration is counted",
        async || {
            text = fleet.scrape().await;
            host.epoch() > old && value(&text, registrations) == Some(1.0)
        },
    )
    .await;
    // The leader's gauge of its registration moved with it, which is what
    // the restart alert counts, whichever replica leads.
    #[allow(clippy::cast_precision_loss)]
    let epoch = host.epoch() as f64;
    until(
        Duration::from_secs(5),
        "its new epoch is reported",
        async || {
            text = fleet.scrape().await;
            value(&text, "compute_fleet_host_epoch{host_name=\"hosts-a\"}") == Some(epoch)
        },
    )
    .await;

    // It refuses a create as full: counted, and answered as no capacity.
    host.behave(|envelope| match envelope.request {
        Request::Create { .. } => Act::Reply(Reply::Error {
            message: "full".into(),
            code: ErrorCode::HostFull,
        }),
        _ => Act::Ordinary,
    });
    let (status, body) = fleet
        .post("/v1/sandboxes", json!({ "vcpus": 1, "memory_mib": 256 }))
        .await;
    assert_eq!(status, 503, "{body}");
    let text = fleet.scrape().await;
    assert_eq!(value(&text, refused_places), Some(1.0), "{text}");
    assert_eq!(
        value(
            &text,
            "compute_control_host_refusals_total{host_name=\"hosts-a\",kind=\"wake\"}"
        ),
        Some(0.0),
        "{text}"
    );
    assert_eq!(value(&text, registrations), Some(1.0), "{text}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_drained_host_that_goes_is_counted_removed_and_a_live_one_lost() {
    let fleet = Fleet::start().await;
    let drained = fleet.host("hosts-a").await;
    let lost = fleet.host("hosts-b").await;
    let (status, answer) = fleet
        .call(
            reqwest::Method::POST,
            "/v1/hosts/hosts-a/drain",
            Some(OPERATOR_KEY),
            None,
        )
        .await;
    assert_eq!(status, 200, "{answer}");
    until(
        Duration::from_secs(5),
        "the view sees it draining",
        async || {
            fleet
                .scrape()
                .await
                .contains("compute_fleet_host_info{host_name=\"hosts-a\",state=\"draining\"")
        },
    )
    .await;

    drained.renewing(false);
    given_up(&fleet, &drained).await;
    lost.renewing(false);
    given_up(&fleet, &lost).await;

    let mut text = String::new();
    until(Duration::from_secs(5), "both are counted", async || {
        text = fleet.scrape().await;
        value(
            &text,
            "compute_control_hosts_given_up_total{cause=\"lost\"}",
        ) == Some(1.0)
    })
    .await;
    assert_eq!(
        value(
            &text,
            "compute_control_hosts_given_up_total{cause=\"removed\"}"
        ),
        Some(1.0),
        "{text}"
    );
}
