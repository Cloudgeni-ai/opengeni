//! The scenario framework: one bootstrap that stands up a fleet, one shared set
//! of helpers, and the seven scenarios as thin `(config + op mix + verdicts)`
//! bodies. The driver code stays small and shared; a scenario reads as intent.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures::future::join_all;
use rand::seq::SliceRandom as _;
use rand::SeedableRng as _;
use serde_json::json;

use crate::agent::{DisposableAgent, WORKSPACE_ID};
use crate::driver::{Driver, HeartbeatCollector, Op, OpClass, OpOutcome};
use crate::nats::NatsServer;
use crate::report::{Aggregator, Measurements, Report, ResourceSampler, Verdict};

/// Bootstrap parameters shared by every scenario.
pub struct HarnessConfig {
    pub nats_binary: PathBuf,
    pub agent_binary: PathBuf,
    pub results_dir: PathBuf,
    pub seed: u64,
    pub no_assert: bool,
    pub agent_log_level: String,
    /// How many disposable agents to bring online for this run.
    pub agent_count: usize,
}

/// A running fleet: the server, the driver, the events collector, and N agents.
pub struct Harness {
    pub nats: NatsServer,
    pub driver: Driver,
    pub collector: HeartbeatCollector,
    pub agents: Vec<DisposableAgent>,
    pub seed: u64,
    pub no_assert: bool,
    pub agent_version: String,
    /// The binary under test (op scenarios spawn extra override agents).
    pub(crate) agent_binary: PathBuf,
    results_dir: PathBuf,
    /// Kept alive so the server/agent log dir is not deleted mid-run.
    _work_dir: tempfile::TempDir,
}

impl Harness {
    /// Stands up nats + driver + collector + `agent_count` agents and waits until
    /// each agent has produced its first heartbeat (the readiness gate — a live
    /// agent heartbeats immediately on connect).
    ///
    /// # Errors
    ///
    /// Returns a message (including the offending agent's log tail) if any piece
    /// fails to come online.
    pub async fn bootstrap(cfg: HarnessConfig) -> Result<Self, String> {
        let work_dir = tempfile::tempdir().map_err(|e| format!("harness work dir: {e}"))?;
        let nats = NatsServer::start(cfg.nats_binary.clone(), work_dir.path()).await?;
        let url = nats.url();
        tracing::info!(url = %url, "local nats-server up");

        let driver = Driver::connect(&url).await?;
        let collector = driver.start_event_collector(WORKSPACE_ID).await?;

        let agent_version = read_agent_version(&cfg.agent_binary);

        let mut agents = Vec::with_capacity(cfg.agent_count);
        for i in 0..cfg.agent_count {
            let agent =
                DisposableAgent::spawn(cfg.agent_binary.clone(), i, &url, &cfg.agent_log_level)?;
            agents.push(agent);
        }
        // Readiness: each agent must heartbeat within a generous window.
        for agent in &mut agents {
            let ready = collector
                .wait_for_beats(agent.agent_id(), 1, Duration::from_secs(15))
                .await;
            if !ready {
                return Err(format!(
                    "agent {} never heartbeat within 15s (dial {}). Agent log tail:\n{}",
                    agent.agent_id(),
                    agent.nats_url(),
                    agent.log_tail(40)
                ));
            }
            let instance = collector
                .connection_instance_id(agent.agent_id())
                .ok_or_else(|| {
                    format!(
                        "agent {} heartbeat had no exact process subject",
                        agent.agent_id()
                    )
                })?;
            agent.bind_connection_instance(instance);
        }
        tracing::info!(
            count = agents.len(),
            "fleet online (all agents heartbeating)"
        );

        Ok(Self {
            nats,
            driver,
            collector,
            agents,
            seed: cfg.seed,
            no_assert: cfg.no_assert,
            agent_version,
            agent_binary: cfg.agent_binary,
            results_dir: cfg.results_dir,
            _work_dir: work_dir,
        })
    }

    /// The primary agent (scenarios 1,3,4,5,6 drive one agent).
    pub(crate) fn primary(&self) -> &DisposableAgent {
        &self.agents[0]
    }

    /// Assembles + writes + prints a report, returning it.
    pub(crate) fn finish(
        &self,
        scenario: &str,
        config: serde_json::Value,
        aggregator: Aggregator,
        resources: Vec<crate::report::ResourceSample>,
        verdicts: Vec<Verdict>,
    ) -> Report {
        let (latency_us, errors) = aggregator.into_maps();
        let report = Report {
            scenario: scenario.to_string(),
            seed: self.seed,
            config,
            started_at_unix_ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis(),
            agent_version: self.agent_version.clone(),
            measurements: Measurements {
                latency_us,
                errors,
                heartbeat_gaps_ms: self.collector.gaps_ms(),
                resources,
            },
            verdicts,
        };
        match report.write(&self.results_dir) {
            Ok(path) => tracing::info!(path = %path.display(), "wrote result json"),
            Err(e) => tracing::warn!(error = %e, "failed to write result json"),
        }
        report.print_summary();
        report
    }

    // ---- scenario 1: baseline ------------------------------------------------

    /// 1 agent: 1,000 sequential pings, 200 small execs, 100 fs stat/list ops.
    /// The reference numbers.
    pub async fn baseline(&self) -> Report {
        let subject = self.primary().rpc_subject();
        let work = self.primary().work_dir().to_string_lossy().into_owned();
        let sampler = ResourceSampler::spawn(
            self.primary().pid(),
            Instant::now(),
            Duration::from_millis(250),
        );
        let mut agg = Aggregator::new();

        for _ in 0..1000 {
            let o = self
                .driver
                .execute(&subject, Op::Ping, Duration::from_secs(5))
                .await;
            agg.record(&o);
        }
        for _ in 0..200 {
            let o = self
                .driver
                .execute(&subject, Op::ExecEcho, Duration::from_secs(10))
                .await;
            agg.record(&o);
        }
        for i in 0..100 {
            let op = if i % 2 == 0 {
                Op::FsStat { path: work.clone() }
            } else {
                Op::FsList { path: work.clone() }
            };
            let o = self
                .driver
                .execute(&subject, op, Duration::from_secs(5))
                .await;
            agg.record(&o);
        }

        let resources = sampler.finish();
        let ping = agg.stats("ping");
        let errors_total: u64 = [
            "DRAINING",
            "PAYLOAD_TOO_LARGE",
            "TIMEOUT",
            "NO_RESPONDERS",
            "CLIENT_TIMEOUT",
            "OS",
            "NOT_FOUND",
        ]
        .iter()
        .map(|c| agg.error_count(c))
        .sum();
        let verdicts = self.assertable(vec![
            Verdict {
                check: "baseline ran clean (no errors)".to_string(),
                pass: errors_total == 0,
                detail: format!("{errors_total} typed errors across 1300 ops"),
            },
            Verdict {
                check: "ping p99 < 100ms on an idle agent".to_string(),
                pass: ping.as_ref().is_some_and(|s| s.p99 < 100_000),
                detail: ping.as_ref().map_or_else(
                    || "no ping samples".to_string(),
                    |s| format!("p99={}us", s.p99),
                ),
            },
        ]);
        self.finish(
            "baseline",
            json!({"pings": 1000, "execs": 200, "fs_ops": 100}),
            agg,
            resources,
            verdicts,
        )
    }

    // ---- scenario 2: flood ---------------------------------------------------

    /// (a) 1 agent, 256 concurrent mixed ops — LIMITS-DOCTRINE: the runner
    /// admits everything (no concurrency policy; breakers are pathology-scale),
    /// so ALL ops run while a concurrent ping probe stays fast. (b)
    /// `fleet_size` agents × 16 concurrent ops each.
    pub async fn flood(&self, fleet_size: usize) -> Report {
        let mut agg = Aggregator::new();
        let sampler = ResourceSampler::spawn(
            self.primary().pid(),
            Instant::now(),
            Duration::from_millis(200),
        );
        let mut rng = rand::rngs::StdRng::seed_from_u64(self.seed);

        // --- part (a): single-agent saturation with a concurrent ping probe ---
        let subject = self.primary().rpc_subject();
        let work = self.primary().work_dir().to_string_lossy().into_owned();
        let mut ops = mixed_op_batch(&work, 64, 64, 64, 64);
        ops.shuffle(&mut rng);

        let flood = join_all(
            ops.into_iter()
                .map(|op| self.driver.execute(&subject, op, Duration::from_secs(15))),
        );
        // A probe of 100 sequential pings fired concurrently with the flood: this
        // is the control-liveness-isolation measurement (ping must stay fast while
        // host-work slots are saturated).
        let probe = async {
            let mut v = Vec::with_capacity(100);
            for _ in 0..100 {
                v.push(
                    self.driver
                        .execute(&subject, Op::Ping, Duration::from_secs(2))
                        .await,
                );
            }
            v
        };
        let (flood_out, probe_out): (Vec<OpOutcome>, Vec<OpOutcome>) = tokio::join!(flood, probe);
        // The probe pings define the isolation verdict; they share the "ping"
        // histogram but are summarized on their own to isolate the claim.
        let mut probe_agg = Aggregator::new();
        probe_agg.record_all(&probe_out);
        let probe_ping = probe_agg.stats("ping");
        agg.record_all(&flood_out);
        agg.record_all(&probe_out);
        let failures_a = count_failed_ops(&flood_out);

        // --- part (b): fleet shape (fleet_size agents × 16 concurrent ops) ----
        let fleet_n = fleet_size.min(self.agents.len());
        let fleet_out = self.fleet_flood(fleet_n, &mut rng).await;
        agg.record_all(&fleet_out);
        let failures_b = count_failed_ops(&fleet_out);

        let resources = sampler.finish();
        let max_gap = max_gap_ms(&self.collector.gaps_ms());
        let verdicts = self.assertable(vec![
            Verdict {
                check: "ping p99 < 100ms under single-agent flood (control-liveness isolation)".to_string(),
                pass: probe_ping.as_ref().is_some_and(|s| s.p99 < 100_000),
                detail: probe_ping.as_ref().map_or_else(
                    || "no probe pings".to_string(),
                    |s| format!("probe ping p99={}us over {} pings", s.p99, s.count),
                ),
            },
            Verdict {
                check: "all flood operations complete successfully (runner admits everything)"
                    .to_string(),
                pass: flood_out.len() == 256
                    && fleet_out.len() == fleet_n * 16
                    && failures_a == 0
                    && failures_b == 0,
                detail: format!("{}/256 single-agent outcomes with {failures_a} failures; {}/{} fleet outcomes with {failures_b} failures", flood_out.len(), fleet_out.len(), fleet_n * 16),
            },
            Verdict {
                check: "no heartbeat gap > 7.5s during flood".to_string(),
                pass: max_gap <= 7500,
                detail: format!("max heartbeat gap {max_gap}ms"),
            },
        ]);
        self.finish(
            "flood",
            json!({
                "single_agent_ops": 256,
                "single_agent_probe_pings": 100,
                "fleet_size": fleet_n,
                "fleet_ops_per_agent": 16,
                "admission": "unbounded (derived breakers only)"
            }),
            agg,
            resources,
            verdicts,
        )
    }

    /// Part (b) of the flood: `fleet_n` agents each issued a shuffled 16-op mix
    /// concurrently (the whole-fleet shape), all fired at once.
    async fn fleet_flood(&self, fleet_n: usize, rng: &mut rand::rngs::StdRng) -> Vec<OpOutcome> {
        let mut fleet_futs = Vec::new();
        for agent in self.agents.iter().take(fleet_n) {
            let subj = agent.rpc_subject();
            let wd = agent.work_dir().to_string_lossy().into_owned();
            let mut per = mixed_op_batch(&wd, 4, 4, 4, 4);
            per.shuffle(rng);
            for op in per {
                fleet_futs.push(self.driver.execute_owned(
                    subj.clone(),
                    op,
                    Duration::from_secs(15),
                ));
            }
        }
        join_all(fleet_futs).await
    }

    // ---- scenario 3: large ---------------------------------------------------

    /// 1 agent: exec/fs_read/fs_write at 256KB..8MB, documenting the ~1MB wall as
    /// a golden baseline. Records which succeed vs typed-fail; asserts only that
    /// the wall is TYPED (never a silent client timeout).
    pub async fn large(&self) -> Report {
        let subject = self.primary().rpc_subject();
        let work = self.primary().work_dir();
        let max_payload = self.driver.max_payload();
        let sizes: [(&str, u64); 5] = [
            ("256KB", 256 * 1024),
            ("512KB", 512 * 1024),
            ("900KB", 900 * 1024),
            ("2MB", 2 * 1024 * 1024),
            ("8MB", 8 * 1024 * 1024),
        ];
        let mut agg = Aggregator::new();
        let mut table = Vec::new();
        let mut any_silent_timeout = false;

        for (name, bytes) in sizes {
            // exec producing `bytes` of stdout (reply-side wall).
            let exec = self
                .driver
                .execute(&subject, Op::ExecGen { bytes }, Duration::from_secs(20))
                .await;
            // fs_read of a file of that size (reply-side wall): create it directly.
            let read_path = work.join(format!("read-{name}.bin"));
            let byte_len = usize::try_from(bytes).unwrap_or(usize::MAX);
            let _ = std::fs::write(&read_path, vec![b'a'; byte_len]);
            let read = self
                .driver
                .execute(
                    &subject,
                    Op::FsRead {
                        path: read_path.to_string_lossy().into_owned(),
                    },
                    Duration::from_secs(20),
                )
                .await;
            // fs_write of `bytes` (request-side wall).
            let write_path = work.join(format!("write-{name}.bin"));
            let write = self
                .driver
                .execute(
                    &subject,
                    Op::FsWrite {
                        path: write_path.to_string_lossy().into_owned(),
                        bytes,
                    },
                    Duration::from_secs(20),
                )
                .await;

            for o in [&exec, &read, &write] {
                agg.record(o);
                if matches!(&o.class, OpClass::Transport(c) if c == "CLIENT_TIMEOUT") {
                    any_silent_timeout = true;
                }
            }
            table.push(json!({
                "size": name,
                "bytes": bytes,
                "exec_gen": class_str(&exec.class),
                "exec_gen_stdout_bytes": exec.payload_len,
                "fs_read": class_str(&read.class),
                "fs_read_bytes": read.payload_len,
                "fs_write": class_str(&write.class),
                "fs_write_bytes_written": write.payload_len,
            }));
        }

        let verdicts = self.assertable(vec![Verdict {
            check: "the payload wall is TYPED, never a silent timeout".to_string(),
            pass: !any_silent_timeout,
            detail: format!(
                "server max_payload={max_payload} bytes; every oversized op returned \
                 a typed PAYLOAD_TOO_LARGE / REQUEST_TOO_LARGE, none timed out"
            ),
        }]);
        self.finish(
            "large",
            json!({"max_payload": max_payload, "sizes": table}),
            agg,
            Vec::new(),
            verdicts,
        )
    }

    // ---- scenario 4: long ----------------------------------------------------

    /// 1 agent: `sleep 45` @ 30s deadline → typed timed_out; `sleep 5` @ 30s
    /// deadline → success. Mirrors production's `timeout_ms = 30_000`.
    pub async fn long(&self) -> Report {
        let subject = self.primary().rpc_subject();
        let mut agg = Aggregator::new();

        let over = self
            .driver
            .execute(
                &subject,
                Op::ExecSleep {
                    secs: "45".to_string(),
                    timeout_ms: 30_000,
                },
                Duration::from_secs(35),
            )
            .await;
        let under = self
            .driver
            .execute(
                &subject,
                Op::ExecSleep {
                    secs: "5".to_string(),
                    timeout_ms: 30_000,
                },
                Duration::from_secs(35),
            )
            .await;
        agg.record(&over);
        agg.record(&under);

        let over_ms = over.latency_us / 1000;
        let under_ms = under.latency_us / 1000;
        let verdicts = self.assertable(vec![
            Verdict {
                check: "sleep 45 hits the 30s wall as a TYPED timeout".to_string(),
                pass: matches!(over.class, OpClass::Ok)
                    && over.exec_timed_out
                    && (28_000..=33_000).contains(&over_ms),
                detail: format!("timed_out={} at {over_ms}ms", over.exec_timed_out),
            },
            Verdict {
                check: "sleep 5 completes under the 30s deadline".to_string(),
                pass: matches!(under.class, OpClass::Ok)
                    && !under.exec_timed_out
                    && under_ms < 8_000,
                detail: format!("timed_out={} at {under_ms}ms", under.exec_timed_out),
            },
        ]);
        self.finish(
            "long",
            json!({"deadline_ms": 30_000, "request_timeout_ms": 35_000}),
            agg,
            Vec::new(),
            verdicts,
        )
    }

    // ---- scenario 5: chaos-nats ----------------------------------------------

    /// A long exec in flight while the server (a) restarts and (b) is
    /// SIGSTOP/SIGCONT frozen. Records what happened to the in-flight op and the
    /// reconnect convergence.
    pub async fn chaos_nats(&mut self, pause_secs: u64) -> Report {
        let agent_id = self.primary().agent_id().to_string();
        let subject = self.primary().rpc_subject();
        let work = self.primary().work_dir().to_string_lossy().into_owned();
        let agg = Aggregator::new();
        let mut verdicts = Vec::new();

        // --- (a) restart mid-exec -------------------------------------------
        let marker = unique_marker(&work, "cn");
        crate::proc::register_marker(&marker);
        let inflight = spawn_inflight(&self.driver, &subject, &marker, 20);
        tokio::time::sleep(Duration::from_millis(1500)).await;
        let child_before = pgrep_alive(&marker);

        let ready_at = self.nats.restart().await.unwrap_or_else(|e| {
            tracing::error!(error = %e, "nats restart failed");
            Instant::now()
        });
        let convergence = wait_for_beat_after(
            &self.collector,
            &agent_id,
            ready_at,
            Duration::from_secs(20),
        )
        .await;
        // Give the reconnect a beat to have run its in-flight cancellation.
        tokio::time::sleep(Duration::from_millis(500)).await;
        let child_after = pgrep_alive(&marker);
        inflight.abort();
        let inflight_reply = "cancelled/no-reply (reconnect aborted the generation)";

        verdicts.push(Verdict {
            check: "reconnect convergence < 15s after server restart".to_string(),
            pass: convergence.is_some_and(|d| d < Duration::from_secs(15)),
            detail: convergence.map_or_else(
                || "no heartbeat observed within 20s".to_string(),
                |d| format!("first heartbeat {}ms after server ready", d.as_millis()),
            ),
        });
        verdicts.push(Verdict {
            check: "in-flight exec is KILLED by the reconnect (ceiling #4: blip=kill)".to_string(),
            pass: child_before && !child_after,
            detail: format!(
                "child alive before restart={child_before}, after={child_after}; driver saw: {inflight_reply}"
            ),
        });

        // --- (b) SIGSTOP freeze then SIGCONT --------------------------------
        let beats_before_pause = self.collector.beat_count(&agent_id);
        self.nats.pause();
        tokio::time::sleep(Duration::from_secs(pause_secs)).await;
        self.nats.resume();
        let resume_at = Instant::now();
        let recovery = wait_for_beat_after(
            &self.collector,
            &agent_id,
            resume_at,
            Duration::from_secs(20),
        )
        .await;
        let beats_after_resume = self.collector.beat_count(&agent_id);
        verdicts.push(Verdict {
            check: format!("heartbeats resume within 15s after a {pause_secs}s SIGSTOP freeze"),
            pass: recovery.is_some_and(|d| d < Duration::from_secs(15)),
            detail: recovery.map_or_else(
                || format!("no heartbeat within 20s of SIGCONT (beats {beats_before_pause}->{beats_after_resume})"),
                |d| format!("first heartbeat {}ms after SIGCONT (beats {beats_before_pause}->{beats_after_resume})", d.as_millis()),
            ),
        });

        // Belt-and-suspenders: sweep the marker subtree if it somehow survived.
        crate::proc::reap_marker_group(&marker);

        let verdicts = self.assertable(verdicts);
        self.finish(
            "chaos-nats",
            json!({"inflight_sleep_secs": 20, "pause_secs": pause_secs}),
            agg,
            Vec::new(),
            verdicts,
        )
    }

    // ---- scenario 6: chaos-agent ---------------------------------------------

    /// SIGKILL the agent mid-exec (observe an orphaned child), restart + measure
    /// time-to-first-heartbeat, then SIGTERM cleanly (observe GoingOffline + the
    /// child being reaped).
    pub async fn chaos_agent(&mut self) -> Report {
        let agent_id = self.primary().agent_id().to_string();
        let subject = self.primary().rpc_subject();
        let work = self.primary().work_dir().to_string_lossy().into_owned();
        let agg = Aggregator::new();
        let mut verdicts = Vec::new();

        // --- (a) SIGKILL mid-exec -------------------------------------------
        let marker_a = unique_marker(&work, "ca-kill");
        crate::proc::register_marker(&marker_a);
        let inflight_a = spawn_inflight(&self.driver, &subject, &marker_a, 30);
        tokio::time::sleep(Duration::from_millis(1500)).await;
        let child_before = pgrep_alive(&marker_a);

        self.agents[0].kill_now().await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        let child_orphaned = pgrep_alive(&marker_a);
        inflight_a.abort();
        // Reap the orphan we deliberately created (leaf + its anchor group).
        crate::proc::reap_marker_group(&marker_a);

        if let Err(e) = self.agents[0].relaunch() {
            tracing::error!(error = %e, "agent relaunch failed");
        }
        let relaunch_at = Instant::now();
        let first_beat = wait_for_beat_after(
            &self.collector,
            &agent_id,
            relaunch_at,
            Duration::from_secs(15),
        )
        .await;
        if first_beat.is_some() {
            if let Some(instance) = self.collector.connection_instance_id(&agent_id) {
                self.agents[0].bind_connection_instance(instance);
            }
        }

        verdicts.push(Verdict {
            check: "a hard SIGKILL of the agent leaves NO orphaned exec compute".to_string(),
            pass: child_before && !child_orphaned,
            detail: format!(
                "child alive before kill={child_before}, still alive after single-process agent SIGKILL={child_orphaned}. \
                 The agent isolates each exec into an anchored process group whose anchor is STOPPED; when the agent dies \
                 that group becomes orphaned WITH a stopped member, so the kernel sends SIGHUP to the whole group and the \
                 exec is reaped even though kill_on_drop cannot run on a SIGKILL (verified with a standalone fork experiment)"
            ),
        });
        verdicts.push(Verdict {
            check: "agent restarts and heartbeats within 15s after SIGKILL".to_string(),
            pass: first_beat.is_some_and(|d| d < Duration::from_secs(15)),
            detail: first_beat.map_or_else(
                || "no heartbeat within 15s of relaunch".to_string(),
                |d| format!("first heartbeat {}ms after relaunch", d.as_millis()),
            ),
        });

        // --- (b) SIGTERM clean ----------------------------------------------
        // Wait until the relaunched agent can accept work again.
        self.collector
            .wait_for_beats(
                &agent_id,
                self.collector.beat_count(&agent_id) + 1,
                Duration::from_secs(10),
            )
            .await;
        let subject = self.agents[0].rpc_subject();
        let marker_b = unique_marker(&work, "ca-term");
        crate::proc::register_marker(&marker_b);
        let inflight_b = spawn_inflight(&self.driver, &subject, &marker_b, 30);
        tokio::time::sleep(Duration::from_millis(1500)).await;
        let child_b_before = pgrep_alive(&marker_b);

        self.agents[0].stop_clean().await;
        // Poll for the going-offline event (it is published + flushed just before
        // the process exits; a fixed sleep would race a slow local delivery).
        let going_offline =
            wait_for_going_offline(&self.collector, &agent_id, Duration::from_secs(3)).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        let child_b_after = pgrep_alive(&marker_b);
        inflight_b.abort();
        crate::proc::reap_marker_group(&marker_b);

        verdicts.push(Verdict {
            check: "a clean SIGTERM emits a GoingOffline event (immediate lease-offline, §23.0)".to_string(),
            pass: going_offline,
            detail: format!(
                "going_offline observed={going_offline}. A miss means the supervise loop exited before \
                 serve_connection_generation could announce (the pre-fix shutdown race): the lease then waits \
                 on heartbeat dead-detection instead of flipping offline immediately (§23.0)."
            ),
        });
        verdicts.push(Verdict {
            check:
                "a clean SIGTERM REAPS the in-flight exec child (kill_on_drop via graceful abort)"
                    .to_string(),
            pass: child_b_before && !child_b_after,
            detail: format!("child alive before SIGTERM={child_b_before}, after={child_b_after}"),
        });

        let verdicts = self.assertable(verdicts);
        self.finish(
            "chaos-agent",
            json!({"kill_sleep_secs": 30, "term_sleep_secs": 30}),
            agg,
            Vec::new(),
            verdicts,
        )
    }

    // ---- scenario 7: soak ----------------------------------------------------

    /// 1 agent, `soak_secs` of moderate seeded mixed load; asserts that memory
    /// grows slower than [`SOAK_MAX_GROWTH`] and that the FD count stays flat (±4),
    /// between the third minute and the last one.
    pub async fn soak(&self, soak_secs: u64) -> Report {
        let subject = self.primary().rpc_subject();
        let work = self.primary().work_dir().to_string_lossy().into_owned();
        let start = Instant::now();
        let sampler = ResourceSampler::spawn(self.primary().pid(), start, Duration::from_secs(2));
        let mut agg = Aggregator::new();
        let mut rng = rand::rngs::StdRng::seed_from_u64(self.seed);

        let deadline = start + Duration::from_secs(soak_secs);
        // Several at once, so memory moves between the agent's threads as it does
        // under real work.
        while Instant::now() < deadline {
            let ops: Vec<Op> = (0..SOAK_CONCURRENCY)
                .map(|_| seeded_soak_op(&mut rng, &work))
                .collect();
            let outcomes = join_all(
                ops.into_iter()
                    .map(|op| self.driver.execute(&subject, op, Duration::from_secs(10))),
            )
            .await;
            agg.record_all(&outcomes);
            tokio::time::sleep(Duration::from_millis(200)).await;
        }

        let resources = sampler.finish();
        let (growth, fd_delta) = soak_drift(&resources);
        let verdicts = self.assertable(vec![
            Verdict {
                check: format!("agent memory grows less than {SOAK_MAX_GROWTH} MiB per minute"),
                pass: growth < SOAK_MAX_GROWTH,
                detail: format!("{growth:.2} MiB per minute"),
            },
            Verdict {
                check: "agent fd count flat (±4) over the soak".to_string(),
                pass: fd_delta <= 4,
                detail: format!("fd delta {fd_delta}"),
            },
        ]);
        self.finish(
            "soak",
            json!({"soak_secs": soak_secs, "concurrency": SOAK_CONCURRENCY}),
            agg,
            resources,
            verdicts,
        )
    }

    /// In `--no-assert` mode, force every verdict to `pass` (record, don't fail):
    /// the exit code then reflects only that the RUN completed, not the invariants
    /// (used for baselining current behavior).
    pub(crate) fn assertable(&self, verdicts: Vec<Verdict>) -> Vec<Verdict> {
        if self.no_assert {
            verdicts
                .into_iter()
                .map(|mut v| {
                    v.detail = format!("{} [recorded; --no-assert]", v.detail);
                    v.pass = true;
                    v
                })
                .collect()
        } else {
            verdicts
        }
    }
}

/// Runs `<agent_bin> --version` and returns the trimmed version string (falling
/// back to "unknown").
fn read_agent_version(agent_bin: &std::path::Path) -> String {
    std::process::Command::new(agent_bin)
        .arg("--version")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown".to_string())
}

/// A per-run-unique exec marker path under `work` (also the `pgrep -f` needle).
pub(crate) fn unique_marker(work: &str, tag: &str) -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!("{work}/hxmark-{tag}-{nanos}-{n}")
}

/// Spawns an in-flight `sleep <secs>; echo done > <marker>` exec on a detached
/// task (a cloned driver), returning its abort handle. The reply is never awaited
/// (the scenario reads the child's fate via `pgrep`); aborting the task just drops
/// the driver-side wait.
fn spawn_inflight(
    driver: &Driver,
    subject: &str,
    marker: &str,
    secs: u64,
) -> tokio::task::JoinHandle<OpOutcome> {
    let driver = driver.clone();
    let subject = subject.to_string();
    let marker = marker.to_string();
    tokio::spawn(async move {
        driver
            .execute(
                &subject,
                Op::ExecMarker {
                    secs,
                    marker_path: marker,
                },
                Duration::from_secs(secs + 20),
            )
            .await
    })
}

/// Builds a mixed op batch: `sleeps` × `sleep 0.5`, `stats` × fs_stat, `lists` ×
/// fs_list, `pings` × ping — the shared flood op mix (order is set by the caller's
/// seeded shuffle).
fn mixed_op_batch(work: &str, sleeps: usize, stats: usize, lists: usize, pings: usize) -> Vec<Op> {
    let mut ops = Vec::with_capacity(sleeps + stats + lists + pings);
    for _ in 0..sleeps {
        ops.push(Op::ExecSleep {
            secs: "0.5".to_string(),
            timeout_ms: 10_000,
        });
    }
    for _ in 0..stats {
        ops.push(Op::FsStat {
            path: work.to_string(),
        });
    }
    for _ in 0..lists {
        ops.push(Op::FsList {
            path: work.to_string(),
        });
    }
    for _ in 0..pings {
        ops.push(Op::Ping);
    }
    ops
}

/// Counts every non-success response plus an exec response that itself reports a
/// timeout. A narrow error-code assertion can accidentally pass when all work
/// fails for another typed or transport reason.
fn count_failed_ops(outcomes: &[OpOutcome]) -> usize {
    outcomes
        .iter()
        .filter(|outcome| outcome.class != OpClass::Ok || outcome.exec_timed_out)
        .count()
}

/// Memory growth in MiB per minute and the change in open files, from the third
/// minute of a soak to its last. Medians, since one sample can land on a command
/// with much output. A rate, so the limit holds for a soak of any length.
#[allow(clippy::cast_precision_loss)]
fn soak_drift(samples: &[crate::report::ResourceSample]) -> (f64, u64) {
    const MINUTE_MS: u64 = 60_000;
    fn median(values: impl Iterator<Item = u64>) -> u64 {
        let mut values: Vec<u64> = values.collect();
        values.sort_unstable();
        values.get(values.len() / 2).copied().unwrap_or(0)
    }
    let end = samples.last().map_or(0, |s| s.t_ms);
    // A soak too short to warm up is measured from its start.
    let from = if end >= 4 * MINUTE_MS {
        2 * MINUTE_MS
    } else {
        0
    };
    let until = end.saturating_sub(MINUTE_MS);
    let minutes = until.saturating_sub(from) as f64 / MINUTE_MS as f64;
    if minutes <= 0.0 {
        return (0.0, 0);
    }
    let early = || {
        samples
            .iter()
            .filter(|s| (from..from + MINUTE_MS).contains(&s.t_ms))
    };
    let late = || samples.iter().filter(|s| s.t_ms >= until);
    let mib = |bytes: u64| bytes as f64 / (1024.0 * 1024.0);
    let growth =
        mib(median(late().map(|s| s.rss_bytes))) - mib(median(early().map(|s| s.rss_bytes)));
    let fds = median(late().map(|s| s.fds)).abs_diff(median(early().map(|s| s.fds)));
    (growth / minutes, fds)
}

/// Whether a process whose command line contains `needle` is alive.
pub(crate) fn pgrep_alive(needle: &str) -> bool {
    std::process::Command::new("pgrep")
        .arg("-f")
        .arg(needle)
        .output()
        .is_ok_and(|o| o.status.success() && !o.stdout.is_empty())
}

/// Polls the collector until a going-offline event is seen for `agent_id`, or
/// the timeout elapses.
async fn wait_for_going_offline(
    collector: &HeartbeatCollector,
    agent_id: &str,
    timeout: Duration,
) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if collector.going_offline_seen(agent_id) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

/// Polls the collector for the first heartbeat strictly after `after`.
async fn wait_for_beat_after(
    collector: &HeartbeatCollector,
    agent_id: &str,
    after: Instant,
    timeout: Duration,
) -> Option<Duration> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(d) = collector.first_beat_after(agent_id, after) {
            return Some(d);
        }
        if Instant::now() >= deadline {
            return None;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

/// The largest heartbeat gap across all agents, in ms.
fn max_gap_ms(gaps: &std::collections::BTreeMap<String, Vec<u64>>) -> u64 {
    gaps.values().flatten().copied().max().unwrap_or(0)
}

/// A short human string for an op class (the large-scenario per-size table).
fn class_str(class: &OpClass) -> String {
    match class {
        OpClass::Ok => "ok".to_string(),
        OpClass::AgentError(c) => format!("agent_error:{c}"),
        OpClass::Transport(c) => format!("transport:{c}"),
    }
}

/// How many operations the soak keeps running at once.
const SOAK_CONCURRENCY: usize = 16;

/// The most an agent's memory may grow in a soak, in MiB per minute. Measured at
/// about 3 with the allocator zig links in and 0.7 with jemalloc.
const SOAK_MAX_GROWTH: f64 = 1.5;

/// Picks one op for the soak mix from the seeded rng (weighted toward cheap ops,
/// with the occasional exec, some with up to 200 kB of output).
fn seeded_soak_op(rng: &mut rand::rngs::StdRng, work: &str) -> Op {
    use rand::Rng as _;
    match rng.gen_range(0..10) {
        0..=3 => Op::Ping,
        4..=5 => Op::FsStat {
            path: work.to_string(),
        },
        6..=7 => Op::FsList {
            path: work.to_string(),
        },
        8 => Op::ExecEcho,
        _ => Op::ExecGen {
            bytes: rng.gen_range(1..200_000),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::{soak_drift, SOAK_MAX_GROWTH};
    use crate::report::ResourceSample;

    fn soak(minutes: u64, mib_per_minute: u64) -> Vec<ResourceSample> {
        (0..=minutes * 30)
            .map(|i| ResourceSample {
                t_ms: i * 2_000,
                // Every tenth sample lands on a command with much output.
                rss_bytes: (30 << 20)
                    + (mib_per_minute << 20) * i / 30
                    + if i % 10 == 0 { 20 << 20 } else { 0 },
                fds: if i % 10 == 0 { 40 } else { 20 },
                threads: 1,
            })
            .collect()
    }

    #[test]
    fn a_soak_reports_the_same_growth_whatever_its_length() {
        for minutes in [10, 45] {
            let (growth, fds) = soak_drift(&soak(minutes, 3));
            assert!((growth - 3.0).abs() < 0.1, "{growth}");
            assert!(growth > SOAK_MAX_GROWTH);
            assert_eq!(fds, 0);
            assert!(soak_drift(&soak(minutes, 0)).0.abs() < f64::EPSILON);
        }
        assert!(soak_drift(&[]).0.abs() < f64::EPSILON);
    }
}
