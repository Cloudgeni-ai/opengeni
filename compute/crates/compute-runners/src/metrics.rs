//! What a pool tells Prometheus: `GET /metrics` on a listener of its own
//! (`--metrics-listen`), in Prometheus's text format.
//!
//! How the warm template in use stands to its branch, how its refreshes
//! ended, and whether this replica leads. Only the replica that leads says
//! how the template stands, so a standby that saw it long ago tells
//! nothing old.
//!
//! The template's age is told only while its branch has a commit it lacks:
//! on a quiet branch there is nothing to build, and an old template is a
//! good one. It counts from the time in the template's name, or from the
//! first commit it lacks when that came later, so neither a restart nor a
//! new leader starts it over.
//!
//! A branch that cannot be read is told apart: what was last seen of it
//! may no longer be so, and no refresh can start.

use std::fmt::Write as _;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::Router;
use axum::http::header;
use axum::routing::get;
use tokio::sync::watch;

/// The text format's content type.
const CONTENT_TYPE: &str = "text/plain; version=0.0.4; charset=utf-8";

/// How the pool's warm template stands to its branch, as last looked at.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Standing {
    /// Not looked at yet.
    #[default]
    Unknown,
    /// The pool has none: runners start from the base template.
    Missing,
    /// It had the branch's head, last `seen` at this time (in seconds).
    Current { seen: u64 },
    /// The branch has commits it lacks, `since` this time (in seconds), or
    /// later while the first of them is not `known`.
    Behind { since: u64, known: bool },
}

/// How a refresh of the warm template ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refreshed {
    /// Runners start from the template it made.
    Made,
    /// Its clone, its prepare command or its save failed, or ran out of
    /// time.
    Failed,
    /// Compute gave it no sandbox to build in.
    NotStarted,
    /// This replica stopped leading while it ran.
    CutShort,
}

impl Refreshed {
    const ALL: [Self; 4] = [Self::Made, Self::Failed, Self::NotStarted, Self::CutShort];

    fn label(self) -> &'static str {
        match self {
            Self::Made => "made",
            Self::Failed => "failed",
            Self::NotStarted => "not_started",
            Self::CutShort => "cut_short",
        }
    }
}

/// One replica's metrics of its pool.
#[derive(Debug)]
pub struct Metrics {
    pool: String,
    /// Whether the pool keeps a warm template.
    warm: bool,
    leading: watch::Receiver<bool>,
    standing: Mutex<Standing>,
    /// Whether the branch could be read when last looked at.
    read: Mutex<Option<bool>>,
    refreshed: [AtomicU64; Refreshed::ALL.len()],
}

impl Metrics {
    /// Those of the pool named `pool`, which keeps a `warm` template or
    /// none, on a replica that leads while `leading` says so.
    #[must_use]
    pub fn new(pool: &str, warm: bool, leading: watch::Receiver<bool>) -> Self {
        Self {
            pool: pool.into(),
            warm,
            leading,
            standing: Mutex::default(),
            read: Mutex::default(),
            refreshed: Default::default(),
        }
    }

    /// Takes in how the template in use stands.
    pub fn stands(&self, standing: Standing) {
        *self.standing.lock().unwrap_or_else(PoisonError::into_inner) = standing;
    }

    /// How the template in use stands, as last told.
    #[must_use]
    pub fn standing(&self) -> Standing {
        *self.standing.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Takes in whether the branch could be read, or that this replica
    /// does not look at it.
    pub fn reads(&self, read: Option<bool>) {
        *self.read.lock().unwrap_or_else(PoisonError::into_inner) = read;
    }

    /// Counts one refresh.
    pub fn refreshed(&self, how: Refreshed) {
        self.refreshed[how as usize].fetch_add(1, Ordering::Relaxed);
    }

    /// Serves `GET /metrics`.
    pub fn router(self: Arc<Self>) -> Router {
        Router::new().route(
            "/metrics",
            get(move || async move {
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_or(0, |since| since.as_secs());
                ([(header::CONTENT_TYPE, CONTENT_TYPE)], self.render(now))
            }),
        )
    }

    /// The metrics at `now`, in seconds.
    #[must_use]
    pub fn render(&self, now: u64) -> String {
        let mut out = String::new();
        let leads = *self.leading.borrow();
        family(
            &mut out,
            "compute_runners_leader",
            "gauge",
            "1 on the replica that holds the pool's scale set, 0 on one standing by.",
        );
        self.sample(&mut out, "compute_runners_leader", None, u64::from(leads));
        if !self.warm {
            return out;
        }
        let standing = if leads {
            self.standing()
        } else {
            Standing::Unknown
        };
        if standing != Standing::Unknown {
            family(
                &mut out,
                "compute_runners_warm_template_missing",
                "gauge",
                "1 while the pool has no warm template and its runners start from the base template, from the replica that leads.",
            );
            self.sample(
                &mut out,
                "compute_runners_warm_template_missing",
                None,
                u64::from(standing == Standing::Missing),
            );
        }
        let behind = match standing {
            Standing::Unknown | Standing::Missing => None,
            Standing::Current { .. } => Some(0),
            Standing::Behind { since, .. } => Some(now.saturating_sub(since)),
        };
        if let Some(behind) = behind {
            family(
                &mut out,
                "compute_runners_warm_template_behind_seconds",
                "gauge",
                "How long the warm template in use has lacked a commit its branch has, 0 while it has them all, from the replica that leads. As last read: the branch is looked at when a refresh is due.",
            );
            self.sample(
                &mut out,
                "compute_runners_warm_template_behind_seconds",
                None,
                behind,
            );
        }
        let read = *self.read.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(read) = read.filter(|_| leads) {
            family(
                &mut out,
                "compute_runners_warm_branch_unread",
                "gauge",
                "1 while the branch the warm template follows cannot be read, so that no refresh starts, from the replica that leads.",
            );
            self.sample(
                &mut out,
                "compute_runners_warm_branch_unread",
                None,
                u64::from(!read),
            );
        }
        family(
            &mut out,
            "compute_runners_warm_refreshes_total",
            "counter",
            "Refreshes of the warm template by this replica, by result: made, failed, not_started (compute gave it no sandbox) or cut_short (this replica stopped leading).",
        );
        for how in Refreshed::ALL {
            self.sample(
                &mut out,
                "compute_runners_warm_refreshes_total",
                Some(how.label()),
                self.refreshed[how as usize].load(Ordering::Relaxed),
            );
        }
        out
    }

    /// One sample of the pool's, whose name needs no escaping
    /// (lowercase letters, digits and `-`).
    fn sample(&self, out: &mut String, name: &str, result: Option<&str>, value: u64) {
        let result = result.map_or_else(String::new, |result| format!(",result=\"{result}\""));
        let _ = writeln!(out, "{name}{{pool=\"{}\"{result}}} {value}", self.pool);
    }
}

fn family(out: &mut String, name: &str, kind: &str, help: &str) {
    let _ = writeln!(out, "# HELP {name} {help}");
    let _ = writeln!(out, "# TYPE {name} {kind}");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn samples(metrics: &Metrics, now: u64) -> Vec<String> {
        let text = metrics.render(now);
        let samples = text.lines().filter(|line| !line.starts_with('#'));
        samples.map(str::to_owned).collect()
    }

    #[test]
    fn only_the_replica_that_leads_says_how_the_template_stands() {
        let (leading, leads) = watch::channel(false);
        let metrics = Metrics::new("ci", true, leads);
        metrics.stands(Standing::Behind {
            since: 1000,
            known: true,
        });
        metrics.reads(Some(false));
        metrics.refreshed(Refreshed::Failed);
        let refreshes = [
            r#"compute_runners_warm_refreshes_total{pool="ci",result="made"} 0"#,
            r#"compute_runners_warm_refreshes_total{pool="ci",result="failed"} 1"#,
            r#"compute_runners_warm_refreshes_total{pool="ci",result="not_started"} 0"#,
            r#"compute_runners_warm_refreshes_total{pool="ci",result="cut_short"} 0"#,
        ];
        let mut standby = vec![r#"compute_runners_leader{pool="ci"} 0"#];
        standby.extend(refreshes);
        assert_eq!(samples(&metrics, 1600), standby);

        leading.send_replace(true);
        let mut leader = vec![
            r#"compute_runners_leader{pool="ci"} 1"#,
            r#"compute_runners_warm_template_missing{pool="ci"} 0"#,
            r#"compute_runners_warm_template_behind_seconds{pool="ci"} 600"#,
            r#"compute_runners_warm_branch_unread{pool="ci"} 1"#,
        ];
        leader.extend(refreshes);
        assert_eq!(samples(&metrics, 1600), leader);
    }

    #[test]
    fn a_template_that_has_the_branchs_head_is_not_behind_and_a_missing_one_has_no_age() {
        let (_leading, leads) = watch::channel(true);
        let metrics = Metrics::new("ci", true, leads);
        assert!(!metrics.render(5000).contains("warm_template"));
        metrics.stands(Standing::Current { seen: 4000 });
        assert!(
            metrics
                .render(5000)
                .contains("behind_seconds{pool=\"ci\"} 0\n")
        );
        metrics.stands(Standing::Missing);
        let text = metrics.render(5000);
        assert!(text.contains("template_missing{pool=\"ci\"} 1\n"), "{text}");
        assert!(!text.contains("behind_seconds"), "{text}");
    }

    #[test]
    fn a_pool_without_a_warm_template_says_only_whether_it_leads() {
        let (_leading, leads) = watch::channel(true);
        let metrics = Metrics::new("ci", false, leads);
        assert_eq!(
            samples(&metrics, 0),
            [r#"compute_runners_leader{pool="ci"} 1"#]
        );
    }

    #[tokio::test]
    async fn they_are_served_as_prometheus_reads_them() {
        let (_leading, leads) = watch::channel(true);
        let metrics = Arc::new(Metrics::new("ci", false, leads));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/metrics", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, metrics.router()).await.unwrap() });
        let response = reqwest::get(url).await.unwrap();
        assert_eq!(response.headers()["content-type"], CONTENT_TYPE);
        let text = response.text().await.unwrap();
        assert!(
            text.contains("compute_runners_leader{pool=\"ci\"} 1\n"),
            "{text}"
        );
    }
}
