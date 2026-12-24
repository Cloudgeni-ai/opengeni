//! Passing hosts' metrics on to the metrics store.

use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use axum::extract::State;
use axum::http::{StatusCode, header};
use axum::response::IntoResponse;
use bytes::Bytes;
use compute_protocol::host_metrics::{self, Refused};

use super::{HostApi, Peer};
use crate::metrics::{Metrics, Passed};
use crate::store::Store;

/// The longest metrics export a host may post: a host's are tens of KiB.
pub const MAX_METRICS: usize = 4 << 20;
/// How long the metrics store may take to take an export.
const METRICS_TIMEOUT: Duration = Duration::from_secs(10);

/// Where hosts' metrics are passed on to.
#[derive(Debug)]
pub struct HostMetrics {
    /// An OTLP/HTTP metrics endpoint that takes JSON, such as Prometheus's
    /// `/api/v1/otlp/v1/metrics`.
    url: String,
    client: reqwest::Client,
    metrics: Arc<Metrics>,
    named: Named,
}

impl HostMetrics {
    /// Passes hosts' metrics on to `url`, counting each in `metrics`.
    ///
    /// # Errors
    ///
    /// When `url` is not an `http://` or `https://` URL.
    pub fn new(url: &str, metrics: Arc<Metrics>) -> anyhow::Result<Self> {
        let parsed = reqwest::Url::parse(url)
            .map_err(|error| anyhow::anyhow!("--host-metrics-to {url:?}: {error}"))?;
        anyhow::ensure!(
            matches!(parsed.scheme(), "http" | "https"),
            "--host-metrics-to {url:?} must be an http:// or https:// URL"
        );
        let client = reqwest::Client::builder()
            .timeout(METRICS_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Self {
            url: url.to_owned(),
            client,
            metrics,
            named: Named::default(),
        })
    }
}

/// How many hosts [`Named`] remembers before it starts over.
const NAMED_HOSTS: usize = 1024;

/// What each host sent that this release does not know, so each is logged
/// once and not at every export.
#[derive(Debug, Default)]
struct Named(Mutex<HashMap<String, BTreeSet<String>>>);

impl Named {
    /// Those of `names` that `host` had not sent before. A host is
    /// remembered for [`host_metrics::UNKNOWN_NAMED`] names and no more.
    fn first(&self, host: &str, names: &BTreeSet<String>) -> Vec<String> {
        if names.is_empty() {
            return Vec::new();
        }
        let mut hosts = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if hosts.len() >= NAMED_HOSTS && !hosts.contains_key(host) {
            hosts.clear();
        }
        let known = hosts.entry(host.to_owned()).or_default();
        let room = host_metrics::UNKNOWN_NAMED.saturating_sub(known.len());
        let first: Vec<String> = names.difference(known).take(room).cloned().collect();
        known.extend(first.iter().cloned());
        first
    }
}

/// Passes a host's metrics on to the metrics store, and its answer back:
/// only what [`host_metrics::check`] keeps, under the host's own name.
/// Data points it leaves out are reported back as rejected, the way an
/// OTLP collector reports a partial success, so the host counts them. What
/// a newer host sends that this release does not know is no loss of the
/// host's: it is counted and logged here instead.
pub(super) async fn pass<S: Store>(
    State(api): State<HostApi<S>>,
    Peer(names): Peer,
    export: Bytes,
) -> axum::response::Response {
    let Some(to) = &api.0.host_metrics else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let checked = match host_metrics::check(&export, &names) {
        Ok(checked) => checked,
        Err(refused) => {
            to.metrics.passed(Passed::Refused);
            return match refused {
                Refused::Malformed(why) => (StatusCode::BAD_REQUEST, why),
                Refused::OtherHost(why) => (StatusCode::FORBIDDEN, why),
            }
            .into_response();
        }
    };
    to.metrics.left_out(checked.rejected);
    to.metrics.unknown(checked.unknown);
    let host = names.first().map_or("", String::as_str);
    let first = to.named.first(host, &checked.unknown_names);
    if !first.is_empty() {
        tracing::info!(
            host,
            names = ?first,
            "a host sends metrics this release does not know, as a newer one does"
        );
    }
    if checked.kept == 0 {
        if checked.rejected > 0 {
            to.metrics.passed(Passed::Refused);
        }
        return partial_success(checked.rejected, checked.problem.as_deref(), None);
    }
    let sent = to
        .client
        .post(&to.url)
        .header(header::CONTENT_TYPE, "application/json")
        .body(checked.export)
        .send()
        .await;
    let response = match sent {
        Ok(response) => response,
        Err(error) => {
            to.metrics.passed(Passed::Failed);
            tracing::warn!(%error, "passing a host's metrics on failed");
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                "the metrics store did not answer",
            )
                .into_response();
        }
    };
    let status =
        StatusCode::from_u16(response.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let kind = response.headers().get(header::CONTENT_TYPE).cloned();
    let retry_after = response.headers().get(header::RETRY_AFTER).cloned();
    let answer = match response.bytes().await {
        Ok(answer) => answer,
        Err(error) => {
            to.metrics.passed(Passed::Failed);
            tracing::warn!(%error, "reading the metrics store's answer failed");
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                "the metrics store's answer was cut off",
            )
                .into_response();
        }
    };
    if !status.is_success() {
        to.metrics.passed(Passed::Failed);
        tracing::warn!(%status, "the metrics store refused a host's metrics");
    } else if checked.rejected > 0 {
        to.metrics.passed(Passed::Forwarded);
        return partial_success(checked.rejected, checked.problem.as_deref(), Some(&answer));
    } else {
        to.metrics.passed(Passed::Forwarded);
    }
    let mut answered = (status, answer).into_response();
    for (name, value) in [
        (header::CONTENT_TYPE, kind),
        (header::RETRY_AFTER, retry_after),
    ] {
        if let Some(value) = value {
            answered.headers_mut().insert(name, value);
        }
    }
    answered
}

/// A successful answer that says `rejected` data points were not taken,
/// and why the first was, adding what the metrics store's own `answer`
/// says it rejected.
fn partial_success(
    rejected: u64,
    problem: Option<&str>,
    answer: Option<&[u8]>,
) -> axum::response::Response {
    let store = answer
        .and_then(|answer| serde_json::from_slice::<serde_json::Value>(answer).ok())
        .and_then(|answer| {
            let rejected = answer
                .pointer("/partialSuccess/rejectedDataPoints")?
                .clone();
            rejected
                .as_u64()
                .or_else(|| rejected.as_str().and_then(|text| text.parse().ok()))
        })
        .unwrap_or(0);
    let body = serde_json::json!({
        "partialSuccess": {
            "rejectedDataPoints": rejected.saturating_add(store).to_string(),
            "errorMessage": problem.unwrap_or_default(),
        }
    });
    (StatusCode::OK, axum::Json(body)).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_a_host_sends_unknown_is_named_once_and_within_bounds() {
        let set = |names: &[&str]| names.iter().map(|name| (*name).to_owned()).collect();
        let named = Named::default();
        assert_eq!(named.first("a", &set(&["one", "two"])), ["one", "two"]);
        assert_eq!(named.first("a", &set(&["one", "two"])).len(), 0);
        assert_eq!(named.first("a", &set(&["one", "three"])), ["three"]);
        assert_eq!(named.first("b", &set(&["one"])), ["one"]);

        let many = |from: usize| (from..from + 20).map(|at| format!("{at:03}")).collect();
        let told: usize = (0..100)
            .map(|at| named.first("c", &many(at * 20)).len())
            .sum();
        assert_eq!(told, host_metrics::UNKNOWN_NAMED);
        for host in 0..NAMED_HOSTS * 2 {
            assert_eq!(named.first(&host.to_string(), &set(&["one"])), ["one"]);
        }
        assert!(named.0.lock().unwrap().len() <= NAMED_HOSTS);
    }
}
