use opengeni_agent_engine::admission::ClassLimits;

use super::*;
use crate::job::JobOutcome;

fn tiny_admission(max_running: usize) -> AdmissionConfig {
    AdmissionConfig {
        light: ClassLimits::default(),
        heavy: ClassLimits {
            max_running: Some(max_running),
            max_queued: Some(2),
            queue_wait_max_ms: None,
        },
    }
}

fn test_engine(admission: AdmissionConfig) -> (Arc<Engine>, tempfile::TempDir) {
    let dir = tempfile::tempdir().expect("tempdir");
    let engine =
        Engine::with_admission(dir.path().join("spool"), HostCapacity::default(), admission);
    (engine, dir)
}

#[cfg(unix)]
fn sh(script: &str) -> ContainedExec {
    let mut cmd = tokio::process::Command::new("/bin/sh");
    cmd.arg("-c").arg(script);
    opengeni_agent_platform::spawn_contained(cmd, None).expect("spawn")
}

#[test]
fn budgets_scale_with_capacity_and_floor_below() {
    let small = EngineBudgets::derive(&HostCapacity {
        mem_available_bytes: 1024,
        disk_free_bytes: 1024,
        ..HostCapacity::default()
    });
    // A starved reading floors at the absolute defaults, never below.
    assert_eq!(small.retention_per_op.memory_max_bytes, 16 * 1024 * 1024);
    assert_eq!(small.retention_per_op.spool_max_bytes, 256 * 1024 * 1024);
    assert_eq!(small.retention_memory_bytes, 64 * 1024 * 1024);

    let big = EngineBudgets::derive(&HostCapacity {
        mem_available_bytes: 2 * 1024 * 1024 * 1024 * 1024,
        disk_free_bytes: 64 * 1024 * 1024 * 1024 * 1024,
        ..HostCapacity::default()
    });
    // A 2x host gets 2x budgets (rule R: fractions, not constants).
    assert_eq!(
        big.retention_per_op.memory_max_bytes as u64,
        2 * 1024 * 1024 * 1024 * 1024 / 64
    );
    assert_eq!(big.spool_budget_bytes, 64 * 1024 * 1024 * 1024 * 1024 / 4);
    assert_eq!(
        big.retention_memory_bytes,
        2 * 1024 * 1024 * 1024 * 1024 / 16
    );
}

#[test]
fn frame_size_is_derived_from_negotiated_max_payload() {
    let (engine, _dir) = test_engine(AdmissionConfig::default());
    assert_eq!(engine.max_frame_bytes(), FALLBACK_FRAME_BYTES);
    engine.set_negotiated_max_payload(1024 * 1024);
    assert_eq!(
        engine.max_frame_bytes(),
        1024 * 1024 - FRAME_ENVELOPE_MARGIN
    );
    // A degenerate negotiation falls back to the floor, never to zero.
    engine.set_negotiated_max_payload(1024);
    assert_eq!(engine.max_frame_bytes(), FALLBACK_FRAME_BYTES);
}

#[test]
fn shared_frame_size_uses_smallest_active_connection() {
    let (engine, _dir) = test_engine(AdmissionConfig::default());
    engine.set_link_max_payload("large", 4 * 1024 * 1024);
    engine.set_link_max_payload("small", 1024 * 1024);
    assert_eq!(
        engine.max_frame_bytes(),
        1024 * 1024 - FRAME_ENVELOPE_MARGIN
    );
    engine.clear_link_max_payload("small");
    assert_eq!(
        engine.max_frame_bytes(),
        4 * 1024 * 1024 - FRAME_ENVELOPE_MARGIN
    );
}

#[test]
fn identical_wire_operation_ids_are_distinct_across_connections() {
    let first = scoped_op_id("deployment-a", "call:0");
    let second = scoped_op_id("deployment-b", "call:0");
    assert_ne!(first, second);
    assert_eq!(first.as_str(), "deployment-a:call:0");
}

#[tokio::test]
async fn detach_scope_waits_through_a_full_mailbox_for_the_pump_receipt() {
    let (engine, _dir) = test_engine(AdmissionConfig::default());
    let op = scoped_op_id("deployment-a", "slow-pump");
    let (sender, mut receiver) = mpsc::channel(1);
    engine
        .routes
        .lock()
        .expect("routes lock")
        .insert(op, sender.clone());

    // Fill the mailbox so detach_scope must wait for pump capacity before
    // it can even enqueue the generation fence.
    sender
        .send(JobCommand::Ack {
            generation: 1,
            acked_seq: 0,
            credit_bytes: 0,
            final_ack: false,
        })
        .await
        .expect("prefill mailbox");

    let detach = {
        let engine = engine.clone();
        tokio::spawn(async move { engine.detach_scope("deployment-a").await })
    };
    tokio::task::yield_now().await;
    assert!(
        !detach.is_finished(),
        "a full pump mailbox must hold the generation fence"
    );

    assert!(matches!(
        receiver.recv().await,
        Some(JobCommand::Ack { .. })
    ));
    let completed = match receiver.recv().await {
        Some(JobCommand::Detach {
            completed: Some(completed),
        }) => completed,
        other => panic!("expected receipt-bearing detach, got {other:?}"),
    };
    tokio::task::yield_now().await;
    assert!(
        !detach.is_finished(),
        "enqueue alone is not proof that the pump applied detach"
    );

    completed.notify_one();
    tokio::time::timeout(std::time::Duration::from_secs(1), detach)
        .await
        .expect("detach scope completes after the pump receipt")
        .expect("detach task did not panic");
}

#[tokio::test]
async fn detach_scope_accepts_route_closure_as_terminal_proof() {
    let (engine, _dir) = test_engine(AdmissionConfig::default());
    let op = scoped_op_id("deployment-a", "dead-pump");
    let (sender, receiver) = mpsc::channel(1);
    engine
        .routes
        .lock()
        .expect("routes lock")
        .insert(op, sender);
    drop(receiver);

    tokio::time::timeout(
        std::time::Duration::from_secs(1),
        engine.detach_scope("deployment-a"),
    )
    .await
    .expect("a dead pump cannot strand generation teardown");
}

#[cfg(unix)]
#[tokio::test]
async fn detached_active_job_cannot_emit_into_a_successor_lane_before_reattach() {
    let (engine, _dir) = test_engine(AdmissionConfig::default());
    let op = scoped_op_id("deployment-a", "streaming-op");
    let ticket = engine
        .admit(&op, JobClass::Heavy, "o")
        .await
        .expect("admit");

    // Mirrors the supervisor's shared bulk-lane cell: each emission reads
    // whichever generation sender is currently installed.
    let lane: Arc<RwLock<Option<mpsc::UnboundedSender<Frame>>>> = Arc::new(RwLock::new(None));
    let (first_tx, mut first_rx) = mpsc::unbounded_channel();
    *lane.write().expect("lane lock") = Some(first_tx);
    let emit_lane = lane.clone();
    let outcome = engine.start_job(
        &op,
        ticket,
        Vec::new(),
        None,
        0,
        || {
            Ok::<_, std::io::Error>(sh(
                "i=0; while [ $i -lt 200 ]; do printf '%08d' $i; i=$((i+1)); sleep 0.005; done",
            ))
        },
        move |frame| {
            if let Some(sender) = emit_lane.read().expect("lane lock").as_ref() {
                let _ = sender.send(frame);
            }
            crate::job::Delivery::Taken
        },
        |_| Vec::new(),
        |_, _| {},
    );
    let StartOutcome::Started(started) = outcome else {
        panic!("fresh op must start");
    };
    started
        .mailbox
        .send(JobCommand::Attach {
            generation: 1,
            from_seq: 0,
            window_bytes: 1 << 20,
        })
        .await
        .expect("initial attach");
    let first = tokio::time::timeout(std::time::Duration::from_secs(2), first_rx.recv())
        .await
        .expect("first generation emits in time")
        .expect("first lane remains open");

    engine.detach_scope("deployment-a").await;
    let (successor_tx, mut successor_rx) = mpsc::unbounded_channel();
    *lane.write().expect("lane lock") = Some(successor_tx);

    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), successor_rx.recv(),)
            .await
            .is_err(),
        "a detached old pump must not emit through the successor lane"
    );

    started
        .mailbox
        .send(JobCommand::Attach {
            generation: 2,
            from_seq: first.seq,
            window_bytes: 1 << 20,
        })
        .await
        .expect("successor attach");
    let replayed = tokio::time::timeout(std::time::Duration::from_secs(2), successor_rx.recv())
        .await
        .expect("reattached generation emits in time")
        .expect("successor lane remains open");
    assert!(
        replayed.seq > first.seq,
        "successor resumes strictly after the acknowledged floor"
    );

    engine.cancel(&op);
}

#[tokio::test]
async fn default_admission_admits_immediately() {
    let (engine, _dir) = test_engine(AdmissionConfig::default());
    let mut tickets = Vec::new();
    for i in 0..100 {
        let op = OpId::new(format!("op-{i}"));
        let ticket = engine
            .admit(&op, JobClass::Heavy, "origin")
            .await
            .expect("unbounded default admits");
        // Hold every ticket simultaneously: the normal default must support
        // at least 100 concurrent agent operations without an artificial
        // queue or fixed process-count gate.
        tickets.push(ticket);
    }
    assert_eq!(tickets.len(), 100);
}

#[tokio::test]
async fn breaker_queues_then_promotes_on_release() {
    let (engine, _dir) = test_engine(tiny_admission(1));
    let first = engine
        .admit(&OpId::from("a"), JobClass::Heavy, "o")
        .await
        .expect("first admitted");

    let engine2 = engine.clone();
    let queued =
        tokio::spawn(async move { engine2.admit(&OpId::from("b"), JobClass::Heavy, "o").await });
    tokio::task::yield_now().await;

    drop(first); // release → promotion delivers the queued ticket
    let ticket = tokio::time::timeout(std::time::Duration::from_secs(5), queued)
        .await
        .expect("promotion within timeout")
        .expect("task ok")
        .expect("admitted after release");
    drop(ticket);
}

#[tokio::test]
async fn cancelled_queued_waiter_does_not_leak_the_slot() {
    let (engine, _dir) = test_engine(tiny_admission(1));
    let first = engine
        .admit(&OpId::from("a"), JobClass::Heavy, "o")
        .await
        .expect("admitted");

    // A queued waiter whose future is dropped (JoinSet abort).
    let engine2 = engine.clone();
    let doomed = tokio::spawn(async move {
        engine2
            .admit(&OpId::from("dead"), JobClass::Heavy, "o")
            .await
    });
    tokio::task::yield_now().await;
    doomed.abort();
    let _ = doomed.await;

    // Releasing the running slot promotes the dead waiter, whose bounced
    // ticket must free the slot again — so a THIRD admit succeeds.
    drop(first);
    let third = engine
        .admit(&OpId::from("c"), JobClass::Heavy, "o")
        .await
        .expect("slot recovered from the dead waiter");
    drop(third);
}

#[tokio::test]
async fn queue_breaker_refuses_typed() {
    let (engine, _dir) = test_engine(tiny_admission(1));
    let _held = engine
        .admit(&OpId::from("a"), JobClass::Heavy, "o")
        .await
        .expect("admitted");
    // Fill the tiny queue breaker (2), then the third trips it.
    let mut parked = Vec::new();
    for name in ["q1", "q2"] {
        let engine2 = engine.clone();
        let op = OpId::from(name);
        parked.push(tokio::spawn(async move {
            engine2.admit(&op, JobClass::Heavy, "o").await
        }));
    }
    tokio::task::yield_now().await;
    let refused = engine.admit(&OpId::from("q3"), JobClass::Heavy, "o").await;
    assert!(matches!(refused, Err(RefusalReason::QueueFull)));
    for task in parked {
        task.abort();
    }
}

// Drives REAL /bin/sh children (unix-only by nature; the #349 CI lesson).
#[cfg(unix)]
#[tokio::test]
async fn a_running_op_is_quiet_once_it_writes_nothing_for_the_silence() {
    use std::time::Duration;

    let (engine, _dir) = test_engine(AdmissionConfig::default());
    let silence = Duration::from_millis(300);
    let mut jobs = Vec::new();
    for (id, script) in [
        ("quiet", "printf once; sleep 30"),
        ("talking", "while :; do printf x; sleep 0.05; done"),
        ("finished", "exit 0"),
    ] {
        let op = OpId::from(id);
        let ticket = engine
            .admit(&op, JobClass::Heavy, "o")
            .await
            .expect("admit");
        let (exit_tx, exit_rx) = oneshot::channel();
        let outcome = engine.start_job(
            &op,
            ticket,
            Vec::new(),
            None,
            0,
            || Ok::<_, std::io::Error>(sh(script)),
            |_frame| crate::job::Delivery::Taken,
            |exit| format!("{exit:?}").into_bytes(),
            move |_, _: &JobExit| {
                let _ = exit_tx.send(());
            },
        );
        let StartOutcome::Started(job) = outcome else {
            panic!("fresh id must start");
        };
        jobs.push((job, exit_rx));
    }
    assert_eq!(engine.quiet_running(silence), 0, "every op was just heard");

    let (_, finished) = jobs.pop().expect("the finished op");
    tokio::time::timeout(Duration::from_secs(10), finished)
        .await
        .expect("exit in time")
        .expect("exit delivered");
    tokio::time::sleep(silence * 2).await;
    assert_eq!(
        engine.quiet_running(silence),
        1,
        "only the op that stopped writing is quiet; a finished op is not running"
    );
    assert_eq!(engine.admission_snapshot().heavy_running, 2);
    assert_eq!(engine.quiet_running(Duration::from_secs(600)), 0);

    for (job, _) in &jobs {
        let _ = job.mailbox.send(JobCommand::Cancel).await;
    }
    for (_, exit) in jobs {
        let _ = tokio::time::timeout(Duration::from_secs(10), exit).await;
    }
}

// Drives a REAL /bin/sh child (unix-only by nature; the #349 CI lesson).
#[cfg(unix)]
#[tokio::test]
async fn start_job_runs_a_real_child_and_never_reruns_a_known_id() {
    let (engine, _dir) = test_engine(AdmissionConfig::default());
    let op = OpId::from("job-1");
    let ticket = engine
        .admit(&op, JobClass::Heavy, "o")
        .await
        .expect("admit");
    let (exit_tx, exit_rx) = oneshot::channel();

    let outcome = engine.start_job(
        &op,
        ticket,
        Vec::new(),
        None,
        0,
        || Ok::<_, std::io::Error>(sh("printf out; exit 4")),
        |_frame| crate::job::Delivery::Taken,
        |exit| format!("{exit:?}").into_bytes(),
        move |seq, exit: &JobExit| {
            let _ = exit_tx.send((seq, exit.clone()));
        },
    );
    let StartOutcome::Started(started) = outcome else {
        panic!("fresh id must start");
    };

    let (exit_seq, exit) = tokio::time::timeout(std::time::Duration::from_secs(10), exit_rx)
        .await
        .expect("exit in time")
        .expect("exit delivered");
    assert_eq!(exit.outcome, JobOutcome::Exited { exit_code: 4 });
    assert_eq!(exit.stdout.total_bytes, 3);
    // Registry answers Complete; handles stash the record.
    assert!(matches!(
        engine.query(&op),
        QueryAnswer::Complete {
            final_acked: false,
            ..
        }
    ));
    assert_eq!(started.handles.exit.get(), Some(&exit));
    assert_eq!(
        started.handles.watermark.load(Ordering::Relaxed),
        exit_seq.expect("retained")
    );

    // A duplicate start NEVER re-runs: it attaches to the known phase.
    let ticket2 = engine
        .admit(&op, JobClass::Heavy, "o")
        .await
        .expect("admit");
    let dup = engine.start_job(
        &op,
        ticket2,
        Vec::new(),
        None,
        0,
        || -> Result<ContainedExec, std::io::Error> { panic!("a known op id must not spawn") },
        |_| crate::job::Delivery::Taken,
        |_| Vec::new(),
        |_, _| {},
    );
    match dup {
        StartOutcome::Known { answer, handles } => {
            assert!(matches!(answer, QueryAnswer::Complete { .. }));
            assert_eq!(
                handles
                    .expect("live handles")
                    .exit
                    .get()
                    .map(|e| &e.outcome),
                Some(&JobOutcome::Exited { exit_code: 4 })
            );
        }
        _ => panic!("expected Known"),
    }

    // Collection requires an attached consumer: strict generation fencing
    // refuses acks (including final) from a generation that never
    // attached. Attach as generation 1, then final-ack; the pump ends and
    // the wrapper marks the registry entry final-acked (JobEnd::FinalAcked).
    let _ = started
        .mailbox
        .send(JobCommand::Attach {
            generation: 1,
            from_seq: 0,
            window_bytes: 1 << 20,
        })
        .await;
    let _ = started
        .mailbox
        .send(JobCommand::Ack {
            generation: 1,
            acked_seq: u64::MAX,
            credit_bytes: 0,
            final_ack: true,
        })
        .await;
    for _ in 0..200 {
        if !engine.route_command(&op, JobCommand::Detach { completed: None }) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(
        !engine.route_command(&op, JobCommand::Detach { completed: None }),
        "route removed once the pump task ends"
    );
}

#[tokio::test]
async fn spawn_failure_completes_typed_and_spool_ledger_balances() {
    let (engine, _dir) = test_engine(AdmissionConfig::default());
    let op = OpId::from("bad-spawn");
    let ticket = engine
        .admit(&op, JobClass::Heavy, "o")
        .await
        .expect("admit");
    let outcome = engine.start_job(
        &op,
        ticket,
        Vec::new(),
        None,
        0,
        || Err(std::io::Error::other("no such program")),
        |_| crate::job::Delivery::Taken,
        |_| Vec::new(),
        |_, _| {},
    );
    assert!(matches!(outcome, StartOutcome::SpawnFailed { .. }));
    // The entry settled terminal (a late duplicate sees Complete, not a
    // ghost Running) and is GC-eligible (final-acked).
    assert!(matches!(
        engine.query(&op),
        QueryAnswer::Complete {
            final_acked: true,
            ..
        }
    ));
    assert_eq!(engine.spool_budget.used_bytes(), 0);
    assert_eq!(engine.memory_budget.used_bytes(), 0);
}

#[tokio::test]
async fn born_cancelled_spawns_nothing() {
    let (engine, _dir) = test_engine(AdmissionConfig::default());
    let op = OpId::from("cancelled-early");
    // Tombstone via the registry (the wire's OpCancel path).
    engine
        .registry
        .lock()
        .expect("registry")
        .cancel(&op, engine.now_ms());
    let ticket = engine
        .admit(&op, JobClass::Heavy, "o")
        .await
        .expect("admit");
    let outcome = engine.start_job(
        &op,
        ticket,
        Vec::new(),
        None,
        0,
        || -> Result<ContainedExec, std::io::Error> { panic!("a tombstoned op must not spawn") },
        |_| crate::job::Delivery::Taken,
        |_| Vec::new(),
        |_, _| {},
    );
    assert!(matches!(outcome, StartOutcome::BornCancelled));
}

#[cfg(unix)]
#[tokio::test]
async fn panicking_pump_still_cleans_up_route_and_ledger() {
    // The emit hook panics on the first frame: task and retention-log Drop
    // guards must still remove the route and release actual spool bytes.
    let (engine, _dir) = test_engine(AdmissionConfig::default());
    let op = OpId::from("panicky");
    let ticket = engine
        .admit(&op, JobClass::Heavy, "o")
        .await
        .expect("admit");
    let outcome = engine.start_job(
        &op,
        ticket,
        Vec::new(),
        None,
        0,
        || Ok::<_, std::io::Error>(sh("printf boom")),
        |_frame| panic!("emit hook panic (deliberate)"),
        |_| Vec::new(),
        |_, _| {},
    );
    let StartOutcome::Started(started) = outcome else {
        panic!("fresh id must start");
    };
    // Attach so the first frame is emitted (and panics the task).
    let _ = started
        .mailbox
        .send(JobCommand::Attach {
            generation: 1,
            from_seq: 0,
            window_bytes: 1 << 20,
        })
        .await;
    // Poll NON-destructively (a probe command like Detach would detach
    // the pump before the child's first output, and the hook never fires).
    let route_alive =
        |engine: &Arc<Engine>| engine.routes.lock().expect("routes lock").contains_key(&op);
    for _ in 0..500 {
        if !route_alive(&engine) && engine.spool_budget.used_bytes() == 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(!route_alive(&engine), "route removed on the panic path");
    assert_eq!(engine.spool_budget.used_bytes(), 0);
    assert_eq!(engine.memory_budget.used_bytes(), 0);
}

#[cfg(unix)]
#[tokio::test]
async fn starting_a_job_does_not_reserve_its_theoretical_spool_quota() {
    let (engine, _dir) = test_engine(AdmissionConfig::default());
    let op = OpId::from("legacy-early-release");
    let ticket = engine
        .admit(&op, JobClass::Heavy, "o")
        .await
        .expect("admit");
    let (exit_tx, exit_rx) = oneshot::channel();
    let outcome = engine.start_job(
        &op,
        ticket,
        Vec::new(),
        None,
        0,
        || Ok::<_, std::io::Error>(sh("printf done")),
        |_frame| crate::job::Delivery::Taken,
        |_| Vec::new(),
        move |seq, exit: &JobExit| {
            let _ = exit_tx.send((seq, exit.clone()));
        },
    );
    let StartOutcome::Started(started) = outcome else {
        panic!("fresh id must start");
    };
    let _ = tokio::time::timeout(std::time::Duration::from_secs(10), exit_rx)
        .await
        .expect("exit in time")
        .expect("exit delivered");
    assert_eq!(engine.spool_budget.used_bytes(), 0);
    assert!(
        engine.route_command(&op, JobCommand::Detach { completed: None }),
        "the pump still lingers (route alive) after exit"
    );
    // Normal teardown still works.
    let _ = started
        .mailbox
        .send(JobCommand::Attach {
            generation: 1,
            from_seq: 0,
            window_bytes: 1 << 20,
        })
        .await;
    let _ = started
        .mailbox
        .send(JobCommand::Ack {
            generation: 1,
            acked_seq: u64::MAX,
            credit_bytes: 0,
            final_ack: true,
        })
        .await;
}

#[test]
fn op_dir_names_are_filesystem_safe() {
    let name = op_dir_name(&OpId::from("call_abc:0/../../etc"));
    assert!(name.starts_with("op-"));
    assert!(name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
}
