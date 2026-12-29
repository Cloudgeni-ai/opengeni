use opengeni_agent_engine::admission::JobClass;
use opengeni_agent_platform::NativePlatform;
use opengeni_agent_proto::v1::agent_event::Event;
use opengeni_agent_proto::v1::{AgentEvent, ControlRequest, ControlResponse};
use opengeni_agent_stream::RelayCredential;
use prost::Message as _;
use tokio::sync::Notify;
use tokio::task::JoinSet;

#[cfg(unix)]
use super::agent_update::native_update_blockers;
#[cfg(target_os = "linux")]
use super::agent_update::UPDATE_IDLE_RECHECK;
use super::agent_update::{start_verified_update, update_busy_code, update_unavailable_response};
use super::connection::{
    is_authentication_error, message_is_expected_credential_rotation, rpc_messages, ConnectedNats,
    GenerationEnds, DIAL_DEADLINE,
};
#[cfg(unix)]
use super::handover::hand_over_for_update;
#[cfg(unix)]
use super::lanes::{
    bulk_frame_sink, control_event_sink, report_retained_events, BulkLane, ControlLane,
    ServingControl,
};
use super::liveness::server_silent_by;
use super::requests::{
    classify, credential_renew_response, op_label, publish_response, spawn_admitted_rpc, Route,
};
use super::signals::{transport_loss_outcome, TransportLossKind, TransportLossSignal};
use super::*;
use crate::credential_renewal::RenewNowError;
use crate::uploads::update_drain::UpdateReservation;
#[cfg(unix)]
use opengeni_agent_platform::UpdateBlocker;

mod rotation;

#[test]
fn update_cleanup_failure_names_the_producer_and_recovery() {
    let drain = std::sync::Arc::new(UpdateDrain::default());
    let work = drain.reserve_work(None).unwrap();
    work.describe("exec request synthetic-request".into());
    let failure = work.mark_unsettled("process group 42: wait failed");
    let response = update_unavailable_response("update-request".into(), &drain);
    let error = response.error.unwrap();
    assert_eq!(error.detail["failure_code"], "update_cleanup_unconfirmed");
    assert!(error.message.contains("synthetic-request"));
    assert!(error.message.contains("process group 42"));
    assert!(error.message.contains("restart the agent service"));
    assert_eq!(error.detail["cleanup_reason"], error.message);
    failure.resolve();
    assert!(drain.unavailable_reason().is_none());
}

#[tokio::test]
async fn either_rpc_subscription_ending_ends_the_generation() {
    let mut messages = rpc_messages(futures::stream::empty(), futures::stream::pending());
    assert!(messages.next().await.is_none());
    let mut messages = rpc_messages(futures::stream::pending(), futures::stream::empty());
    assert!(messages.next().await.is_none());
}

#[test]
fn uploads_count_while_served_and_while_their_clients_keep_sending() {
    let activity = Arc::new(UploadActivity::default());
    let silence = Duration::from_secs(30);
    assert_eq!(
        activity.in_use_at(Instant::now(), 1, silence),
        0,
        "no upload traffic yet"
    );
    let serving = activity.serve();
    // A request being served counts however long it takes.
    assert_eq!(
        activity.in_use_at(Instant::now() + silence * 4, 0, silence),
        1
    );
    drop(serving);
    let ended = Instant::now();
    assert_eq!(activity.in_use_at(ended, 0, silence), 0);
    assert_eq!(
        activity.in_use_at(ended, 2, silence),
        2,
        "accepted transactions count while their clients keep sending"
    );
    assert_eq!(
        activity.in_use_at(ended + silence * 2, 2, silence),
        0,
        "an abandoned transaction stops counting after the silence"
    );
}

/// An accepted upload transaction is work in progress between its
/// requests, and stops being so once its client goes silent.
#[tokio::test]
async fn an_accepted_upload_is_work_in_progress_while_its_client_sends() {
    use opengeni_agent_platform::NativePlatform;

    let definition = SupervisorLink::new(
        "upload-activity",
        Arc::new(NativePlatform::with_root(std::env::temp_dir())),
        it::test_credentials("nats://127.0.0.1:9"),
    );
    let supervisor = Supervisor::new_links(&[definition], "0.0.0");
    let work = supervisor.work_in_progress(Duration::from_secs(30));
    let silent = supervisor.work_in_progress(Duration::ZERO);
    assert_eq!(work(), 0);

    let begin = supervisor
        .update_drain
        .reserve_work(Some(crate::uploads::update_drain::UploadIdentity {
            connection: "upload-activity".into(),
            operation: "fsw-activity".into(),
            epoch: 1,
        }))
        .expect("admitted");
    let accepted = begin.retain_upload();
    drop(supervisor.upload_activity.serve());
    drop(begin);
    assert_eq!(
        work(),
        1,
        "the accepted upload is in use between its requests"
    );
    std::thread::sleep(Duration::from_millis(5));
    assert_eq!(silent(), 0, "a silent upload is not in use");
    drop(accepted);
    assert_eq!(work(), 0, "a settled upload is not in use");
}

/// A running command is work in progress while it writes output within
/// the silence, and stops being so once it has been quiet for longer:
/// a dev server left running must not keep its sandbox awake forever.
#[cfg(unix)]
#[tokio::test]
async fn a_quiet_running_command_stops_being_work_in_progress() {
    use opengeni_agent_platform::NativePlatform;

    use crate::engine::StartOutcome;

    let definition = SupervisorLink::new(
        "quiet-command",
        Arc::new(NativePlatform::with_root(std::env::temp_dir())),
        it::test_credentials("nats://127.0.0.1:9"),
    );
    let supervisor = Supervisor::new_links(&[definition], "0.0.0");
    let silence = Duration::from_millis(300);
    let work = supervisor.work_in_progress(silence);
    let running = supervisor.running_commands();
    let engine = supervisor.engine.clone();
    let operation = opengeni_agent_engine::OpId::from("quiet-server");
    assert_eq!(running(), 0, "nothing runs yet");
    let ticket = engine
        .admit(&operation, JobClass::Heavy, "quiet-command")
        .await
        .expect("admitted");
    let outcome = engine.start_job(
        &operation,
        ticket,
        Vec::new(),
        None,
        0,
        || {
            let mut command = tokio::process::Command::new("/bin/sh");
            command.arg("-c").arg("printf listening; sleep 30");
            opengeni_agent_platform::spawn_contained(command, None)
        },
        |_| crate::job::Delivery::Taken,
        |exit| format!("{exit:?}").into_bytes(),
        |_, _| {},
    );
    let StartOutcome::Started(started) = outcome else {
        panic!("fresh command must start");
    };
    assert_eq!(work(), 1, "a command that just started is in use");
    assert_eq!(running(), 1, "a command that just started is running");

    tokio::time::sleep(silence * 2).await;
    assert_eq!(work(), 0, "a command quiet for the silence is not in use");
    assert_eq!(running(), 1, "a quiet command is still running");
    assert_eq!(
        engine.admission_snapshot().heavy_running,
        1,
        "it still runs"
    );
    let _ = started.mailbox.send(crate::job::JobCommand::Cancel).await;
    tokio::time::timeout(Duration::from_secs(10), async {
        while running() != 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("a cancelled command is no longer running");
}

/// A real async-nats client over TCP with its actual writer backpressured.
/// `Client::flush` settles socket writes, not a server or consumer ACK.
async fn paused_reply_transport() -> (
    async_nats::Client,
    tokio::sync::oneshot::Receiver<v1::ControlResponse>,
    tokio::sync::oneshot::Sender<()>,
    tokio::task::JoinHandle<()>,
) {
    use tokio::io::{AsyncBufReadExt as _, AsyncReadExt as _, AsyncWriteExt as _, BufReader};
    let socket = tokio::net::TcpSocket::new_v4().unwrap();
    // Bound the advertised receive window before accept. The host's
    // default buffering can otherwise settle every queued write while
    // this fixture's reader is paused, which is a legal flush completion.
    socket.set_recv_buffer_size(64 * 1024).unwrap();
    let receive_buffer = socket.recv_buffer_size().unwrap();
    assert!(
        receive_buffer <= 1024 * 1024,
        "fixture receive buffer: {receive_buffer}"
    );
    socket.bind(([127, 0, 0, 1], 0).into()).unwrap();
    let listener = socket.listen(1).unwrap();
    let port = listener.local_addr().unwrap().port();
    let (published, received) = tokio::sync::oneshot::channel();
    let (release, released) = tokio::sync::oneshot::channel();
    let (paused, waiting) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let (read, mut write) = socket.into_split();
        let mut read = BufReader::new(read);
        write.write_all(format!(
                "INFO {{\"server_id\":\"fixture\",\"version\":\"2.10.0\",\"proto\":1,\"host\":\"127.0.0.1\",\"port\":{port},\"max_payload\":67108864}}\r\n"
            ).as_bytes()).await.unwrap();
        let mut published = Some(published);
        let mut released = Some(released);
        let mut paused = Some(paused);
        loop {
            let mut line = String::new();
            if read.read_line(&mut line).await.unwrap() == 0 {
                break;
            }
            if line.starts_with("PUB ") {
                let length: usize = line.split_whitespace().last().unwrap().parse().unwrap();
                assert!(length <= 32 * 1024 * 1024);
                let mut body = vec![0; length + 2];
                read.read_exact(&mut body).await.unwrap();
                assert_eq!(&body[length..], b"\r\n");
                if line.split_whitespace().nth(1) == Some("fixture.backpressure") {
                    continue;
                }
                let response = v1::ControlResponse::decode(&body[..length]).unwrap();
                published.take().unwrap().send(response).unwrap();
            } else if line == "PING\r\n" {
                write.write_all(b"PONG\r\n").await.unwrap();
                if let Some(gate) = released.take() {
                    paused.take().unwrap().send(()).unwrap();
                    gate.await.unwrap();
                }
            }
        }
    });
    let client = async_nats::connect(format!("nats://127.0.0.1:{port}"))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), waiting)
        .await
        .unwrap()
        .unwrap();
    // Prove the actual writer is backpressured before testing ownership;
    // entry into the admitted task is not transport-pending evidence. Host
    // send buffering varies, so fill it within an explicit 256 MiB bound.
    let mut backpressured = false;
    for _ in 0..8 {
        match tokio::time::timeout(
            Duration::from_millis(100),
            client.publish_with_flush("fixture.backpressure", vec![0; 32 * 1024 * 1024].into()),
        )
        .await
        {
            Err(_) => {
                backpressured = true;
                break;
            }
            Ok(Ok(())) => {}
            Ok(Err(error)) => panic!("fixture publication did not settle: {error}"),
        }
    }
    assert!(
        backpressured,
        "fixture writer never blocked before its reader was released"
    );
    (client, received, release, server)
}

#[tokio::test]
async fn reply_settlement_retains_work_after_its_generation_waiter_is_cancelled() {
    let (client, received, release, server) = paused_reply_transport().await;
    let drain = Arc::new(UpdateDrain::default());
    let mut waiters = JoinSet::new();
    let publisher = client.clone();
    let (started, executing) = tokio::sync::oneshot::channel();
    spawn_admitted_rpc(
        &mut waiters,
        drain.reserve_work(None).unwrap(),
        async move {
            started.send(()).unwrap();
            publish_response(
                &publisher,
                "fixture.reply".into(),
                v1::ControlResponse {
                    request_id: "synthetic-reply".into(),
                    ..Default::default()
                },
                "fs_read",
                1_048_576,
            )
            .await;
        },
    );
    tokio::time::timeout(Duration::from_secs(2), executing)
        .await
        .unwrap()
        .unwrap();
    waiters.shutdown().await;
    assert_eq!(drain.snapshot().unwrap().routed, 1);
    assert_eq!(
        drain.reserve_update("other-link"),
        UpdateReservation::Started
    );
    assert!(!drain.seal_update("other-link"));
    release.send(()).unwrap();
    let response = tokio::time::timeout(Duration::from_secs(5), received)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(response.request_id, "synthetic-reply");
    tokio::time::timeout(Duration::from_secs(2), async {
        while drain.snapshot().unwrap().routed != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(drain.seal_update("other-link"));
    drop(client);
    server.abort();
    let _ = server.await;
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn committed_upload_retains_its_final_reply_until_the_original_transport_settles() {
    use opengeni_agent_platform::NativePlatform;
    let directory = tempfile::tempdir().unwrap();
    let platform = Arc::new(NativePlatform::with_root(directory.path()));
    let drain = Arc::new(UpdateDrain::default());
    let bytes = b"synthetic upload";
    let start = v1::ControlRequest {
        request_id: "fsw-reply".into(),
        epoch: 7,
        op: Some(v1::control_request::Op::OpStart(v1::OpStart {
            op: Some(v1::op_start::Op::FsWrite(v1::FsWriteBegin {
                path: "document".into(),
                expected_absent: true,
                content_size: Some(bytes.len() as u64),
                content_digest: blake3::hash(bytes).to_hex().to_string(),
                ..Default::default()
            })),
            ..Default::default()
        })),
        ..Default::default()
    };
    let mut uploads = crate::uploads::Uploads::default();
    let begin = drain
        .reserve_work(crate::uploads::identity(&start, "fixture-link"))
        .unwrap();
    assert!(uploads
        .serve_reserved(platform.as_ref(), &start, &|| true, &begin)
        .error
        .is_none());
    drop(begin);
    assert_eq!(drain.snapshot().unwrap().uploads, 1);
    let chunk = v1::ControlRequest {
        request_id: "final-chunk".into(),
        epoch: 7,
        op: Some(v1::control_request::Op::WriteChunk(v1::WriteChunk {
            op_id: "fsw-reply".into(),
            bytes: bytes.to_vec().into(),
            last: true,
            ..Default::default()
        })),
        ..Default::default()
    };
    let reservation = drain
        .reserve_work(crate::uploads::identity(&chunk, "fixture-link"))
        .unwrap();
    let worker = reservation.clone();
    let (client, received, release, server) = paused_reply_transport().await;
    let mut waiters = JoinSet::new();
    let publisher = client.clone();
    let (committed, commit_done) = tokio::sync::oneshot::channel();
    spawn_admitted_rpc(&mut waiters, reservation, async move {
        let response = opengeni_agent_platform::spawn_blocking_reserved(move || {
            uploads.serve_reserved(platform.as_ref(), &chunk, &|| true, &worker)
        })
        .await
        .unwrap();
        committed.send(response.error.is_none()).unwrap();
        publish_response(
            &publisher,
            "fixture.reply".into(),
            response,
            "fs_write",
            1_048_576,
        )
        .await;
    });
    let successful = tokio::time::timeout(Duration::from_secs(2), commit_done)
        .await
        .unwrap()
        .unwrap();
    assert!(successful);
    assert_eq!(
        std::fs::read(directory.path().join("document")).unwrap(),
        bytes
    );
    waiters.shutdown().await;
    assert_eq!(drain.snapshot().unwrap().uploads, 0);
    assert_eq!(drain.snapshot().unwrap().routed, 1);
    assert_eq!(
        drain.reserve_update("other-link"),
        UpdateReservation::Started
    );
    assert!(!drain.seal_update("other-link"));
    release.send(()).unwrap();
    let response = tokio::time::timeout(Duration::from_secs(5), received)
        .await
        .unwrap()
        .unwrap();
    assert!(response.error.is_none(), "{response:?}");
    tokio::time::timeout(Duration::from_secs(2), async {
        while drain.snapshot().unwrap().routed != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(drain.seal_update("other-link"));
    drop(client);
    server.abort();
    let _ = server.await;
}

#[cfg(unix)]
async fn retained_update_result(
    engine: &Arc<Engine>,
    drain: &Arc<UpdateDrain>,
    scope: &str,
) -> (opengeni_agent_engine::OpId, crate::engine::StartedJob, u64) {
    use crate::engine::{scoped_op_id, StartOutcome};
    use crate::job::{JobExit, JobOutcome};

    let reservation = drain.reserve_work(None).expect("routed work admitted");
    let operation = scoped_op_id(scope, "synthetic-command");
    let ticket = engine
        .admit(&operation, JobClass::Heavy, scope)
        .await
        .expect("child admitted");
    let (exit_tx, exit_rx) = tokio::sync::oneshot::channel();
    let outcome = engine.start_job(
        &operation,
        ticket,
        Vec::new(),
        None,
        0,
        || {
            let mut command = tokio::process::Command::new("/bin/sh");
            command.arg("-c").arg("printf synthetic-result");
            opengeni_agent_platform::spawn_contained(command, None)
        },
        |_| crate::job::Delivery::Taken,
        |exit| format!("{exit:?}").into_bytes(),
        move |sequence, exit: &JobExit| {
            drop(reservation);
            let _ = exit_tx.send((sequence, exit.clone()));
        },
    );
    let StartOutcome::Started(started) = outcome else {
        panic!("fresh child must start");
    };
    let (sequence, exit) = tokio::time::timeout(Duration::from_secs(5), exit_rx)
        .await
        .expect("child completed")
        .expect("terminal receipt");
    assert_eq!(exit.outcome, JobOutcome::Exited { exit_code: 0 });
    assert_eq!(exit.stdout.total_bytes, 16);
    assert_eq!(exit.stdout.digest, blake3::hash(b"synthetic-result"));
    assert_eq!(started.handles.exit.get(), Some(&exit));
    (
        operation,
        started,
        sequence.expect("retained terminal frame"),
    )
}

#[cfg(unix)]
#[tokio::test]
async fn completion_reports_repeat_on_the_control_connection_until_delivery_ack() {
    let Some(bin) = it::find_nats_server() else {
        eprintln!("SKIP completion retry: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&bin, port);
    let client =
        it::connect_with_retry(&format!("nats://127.0.0.1:{port}"), Duration::from_secs(5)).await;
    let directory = tempfile::tempdir().unwrap();
    let engine = Engine::new(
        directory.path().join("spool"),
        opengeni_agent_engine::HostCapacity::default(),
    );
    let (operation, started, sequence) =
        retained_update_result(&engine, &Arc::new(UpdateDrain::default()), "scope-a").await;
    let subject = "test.completion.retry";
    let mut events = client.subscribe(subject).await.unwrap();
    client.flush().await.unwrap();
    // Each heartbeat (the first right after a connection is established)
    // repeats the completion until Opengeni acknowledges its delivery.
    for _heartbeat in 0..2 {
        report_retained_events(&engine, &client, "scope-a", subject)
            .await
            .unwrap();
        let message = tokio::time::timeout(Duration::from_secs(2), events.next())
            .await
            .expect("unacknowledged completion is reported again")
            .unwrap();
        let event = AgentEvent::decode(message.payload).unwrap();
        assert!(
            matches!(event.event, Some(Event::OperationCompleted(ref completed))
                if completed.op_id == "synthetic-command" && completed.exit.as_ref().unwrap().exit_code == 0)
        );
    }
    let ack = v1::AgentEventAck {
        ack: Some(v1::agent_event_ack::Ack::OperationCompleted(
            v1::OperationCompletedAck {
                op_id: "synthetic-command".into(),
            },
        )),
    }
    .encode_to_vec();
    assert!(crate::ops::handle_completion_ack_scoped(
        &engine,
        "other-scope",
        &ack
    ));
    assert_eq!(engine.retained_completions("scope-a").len(), 1);
    assert!(crate::ops::handle_completion_ack_scoped(
        &engine, "scope-a", &ack
    ));
    assert!(
        matches!(
            engine.query(&operation),
            opengeni_agent_engine::registry::QueryAnswer::Complete {
                final_acked: false,
                ..
            }
        ),
        "delivery receipt never releases output"
    );
    report_retained_events(&engine, &client, "scope-a", subject)
        .await
        .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(100), events.next())
            .await
            .is_err(),
        "acknowledged completions are no longer reported"
    );
    acknowledge_update_result(&engine, &operation, &started, sequence).await;
}

/// Regression: a command's completion notice rode the bulk lane behind
/// every queued output frame, so on a slow uplink it arrived minutes late
/// (or was dropped from a full lane until the next reconnect). It now goes
/// on the control connection, whatever the bulk lane holds.
#[cfg(unix)]
#[tokio::test]
async fn completion_notice_is_delivered_while_the_bulk_lane_is_saturated() {
    let Some(bin) = it::find_nats_server() else {
        eprintln!("SKIP completion notice: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&bin, port);
    let client =
        it::connect_with_retry(&format!("nats://127.0.0.1:{port}"), Duration::from_secs(5)).await;
    let directory = tempfile::tempdir().unwrap();
    let engine = Engine::new(
        directory.path().join("spool"),
        opengeni_agent_engine::HostCapacity::default(),
    );
    let (operation, started, sequence) =
        retained_update_result(&engine, &Arc::new(UpdateDrain::default()), "scope-a").await;
    let (op_id, exit) = engine.retained_completions("scope-a").pop().unwrap();
    let subject = "test.completion.notice";
    let mut events = client.subscribe(subject).await.unwrap();
    client.flush().await.unwrap();

    // A saturated bulk lane: full, and nothing drains it.
    let (tx, _undrained) = tokio::sync::mpsc::channel(1);
    tx.try_send(("queued.output".into(), vec![0; 1024]))
        .unwrap();
    let bulk: BulkLane = Arc::new(std::sync::RwLock::new(Some(tx)));
    assert!(
        matches!(
            bulk_frame_sink(bulk, subject.into(), engine.clone())(vec![1]),
            crate::job::Delivery::Full(_)
        ),
        "a notice on the saturated bulk lane never leaves"
    );

    let control: ControlLane = Arc::new(std::sync::RwLock::new(None));
    let serving = ServingControl::bind(&control, &client);
    crate::ops::completion_publisher(
        Some(control_event_sink(control.clone(), subject.into())),
        op_id.clone(),
    )(None, &exit);
    let message = tokio::time::timeout(Duration::from_secs(2), events.next())
        .await
        .expect("the completion notice arrives at once")
        .unwrap();
    let event = AgentEvent::decode(message.payload).unwrap();
    assert!(
        matches!(event.event, Some(Event::OperationCompleted(ref completed)) if completed.op_id == op_id)
    );

    // Between generations there is no control connection: nothing is
    // sent, and the next generation's first heartbeat reports it.
    drop(serving);
    control_event_sink(control, subject.into())(vec![2]);
    assert!(
        tokio::time::timeout(Duration::from_millis(100), events.next())
            .await
            .is_err()
    );
    acknowledge_update_result(&engine, &operation, &started, sequence).await;
}

/// A collector that attaches after the command produced its output (the
/// session moved to another machine meanwhile) receives the whole retained
/// backlog at once. The bulk lane is far narrower than that backlog; a
/// full lane must hold the replay back until it drains, never drop the
/// frames past its depth (nothing would ever send them again: the reader
/// has no later frame to notice the gap by).
#[cfg(unix)]
#[tokio::test]
async fn a_backlog_replay_wider_than_the_bulk_lane_loses_no_frame() {
    use opengeni_agent_platform::NativePlatform;

    let directory = tempfile::tempdir().unwrap();
    let engine = Engine::new(
        directory.path().join("spool"),
        opengeni_agent_engine::HostCapacity::default(),
    );
    let platform = Arc::new(NativePlatform::with_root(std::env::temp_dir()));
    // No live lane while the command runs: nobody reads it.
    let lane: BulkLane = Arc::new(std::sync::RwLock::new(None));
    let started = crate::ops::serve_op_start(
        &engine,
        &platform,
        bulk_frame_sink(lane.clone(), "test.op.backlog".into(), engine.clone()),
        "op-backlog".into(),
        v1::OpStart {
            op: Some(v1::op_start::Op::Exec(v1::ExecRequest {
                command: vec![
                    "for i in 1 2 3 4 5 6 7 8 9 10 11 12; do echo line$i; sleep 0.02; done".into(),
                ],
                shell: true,
                ..Default::default()
            })),
            window_bytes: 1 << 20,
            deadline_ms: 0,
            origin_id: "session-1".into(),
            connection_generation: 0,
        },
    )
    .await;
    assert!(started.error.is_none(), "{started:?}");
    let op = crate::engine::scoped_op_id("default", "op-backlog");
    tokio::time::timeout(Duration::from_secs(10), async {
        while !matches!(
            engine.query(&op),
            opengeni_agent_engine::registry::QueryAnswer::Complete { .. }
        ) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the command completes");

    // A collector attaches from the start through a lane four frames deep.
    let (tx, mut rx) = tokio::sync::mpsc::channel(4);
    *lane.write().unwrap() = Some(tx);
    let attach = crate::ops::serve_op_attach(
        &engine,
        "attach-1".into(),
        &v1::OpAttach {
            op_id: "op-backlog".into(),
            from_seq: 0,
            attach_generation: 2,
            window_bytes: 1 << 20,
        },
    );
    assert!(attach.error.is_none(), "{attach:?}");

    // The lane drains at its own pace; no second attach is ever sent.
    let mut seqs = Vec::new();
    let exit_seq = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let (_, bytes) = rx.recv().await.expect("lane open");
            tokio::time::sleep(Duration::from_millis(2)).await;
            let frame = v1::OpFrame::decode(bytes.as_slice()).unwrap();
            seqs.push(frame.seq);
            if matches!(frame.body, Some(v1::op_frame::Body::Exit(_))) {
                return frame.seq;
            }
        }
    })
    .await
    .expect("the exit frame arrives after the whole backlog");
    assert!(exit_seq > 4, "the backlog is wider than the lane");
    assert_eq!(
        seqs,
        (1..=exit_seq).collect::<Vec<_>>(),
        "every frame, in order"
    );
}

#[cfg(unix)]
async fn update_result_barrier(started: &crate::engine::StartedJob) {
    let completed = Arc::new(tokio::sync::Notify::new());
    started
        .mailbox
        .send(crate::job::JobCommand::Barrier {
            completed: completed.clone(),
        })
        .await
        .expect("retained result still routable");
    tokio::time::timeout(Duration::from_secs(5), completed.notified())
        .await
        .expect("prior mailbox commands applied");
}

#[cfg(unix)]
async fn acknowledge_update_result(
    engine: &Engine,
    operation: &opengeni_agent_engine::OpId,
    started: &crate::engine::StartedJob,
    sequence: u64,
) {
    use crate::job::JobCommand;
    use opengeni_agent_engine::registry::QueryAnswer;

    started
        .mailbox
        .send(JobCommand::Attach {
            generation: 2,
            from_seq: 0,
            window_bytes: 1 << 20,
        })
        .await
        .unwrap();
    started
        .mailbox
        .send(JobCommand::Ack {
            generation: 2,
            acked_seq: sequence,
            credit_bytes: 0,
            final_ack: true,
        })
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !matches!(
            engine.query(operation),
            QueryAnswer::Complete {
                final_acked: true,
                ..
            }
        ) || engine.route_command(operation, JobCommand::Detach { completed: None })
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("accepted final ack releases its route");
}

/// A running command an update can carry into its successor no longer
/// holds that update back; work it cannot carry still does.
#[cfg(unix)]
#[tokio::test]
async fn a_handover_update_waits_only_for_work_it_cannot_carry() {
    use crate::engine::{scoped_op_id, OpHandoverTag, StartOutcome};

    let directory = tempfile::tempdir().unwrap();
    let engine = Engine::new(
        directory.path().join("spool"),
        opengeni_agent_engine::HostCapacity::default(),
    );
    let drain = Arc::new(UpdateDrain::default());
    let start = |name: &'static str| {
        let engine = engine.clone();
        let drain = drain.clone();
        async move {
            let reservation = drain.reserve_work(None).expect("routed work admitted");
            let operation = scoped_op_id("scope-a", name);
            let ticket = engine
                .admit(&operation, JobClass::Heavy, "scope-a")
                .await
                .expect("admitted");
            let started =
                opengeni_agent_platform::with_work_reservation(Some(reservation.clone()), async {
                    engine.start_job(
                        &operation,
                        ticket,
                        Vec::new(),
                        None,
                        0,
                        || {
                            let mut command = tokio::process::Command::new("/bin/sh");
                            command.arg("-c").arg("sleep 30");
                            opengeni_agent_platform::spawn_contained(command, None)
                        },
                        |_| crate::job::Delivery::Taken,
                        |exit| format!("{exit:?}").into_bytes(),
                        |_, _| {},
                    )
                })
                .await;
            let StartOutcome::Started(started) = started else {
                panic!("fresh child must start");
            };
            (operation, started, reservation)
        }
    };
    let (carried_op, carried, carried_reservation) = start("carried").await;
    assert_eq!(
        drain.reserve_update("synthetic-update"),
        UpdateReservation::Started
    );
    // Before the job is handover-capable both kinds of update wait.
    assert_eq!(
        update_busy_code(&drain, &engine, true),
        Some("update_busy_work")
    );
    carried_reservation.mark_handover();
    drop(carried_reservation);
    engine.mark_handover_capable(
        &carried_op,
        &carried.handles,
        OpHandoverTag {
            scope: "scope-a".into(),
            request_id: "carried".into(),
            subject: "agent.w.a.connection.i.op.carried".into(),
            window_bytes: 0,
            connection_generation: 0,
        },
    );
    assert_eq!(engine.handover_counts(), (1, 1));
    assert_eq!(
        update_busy_code(&drain, &engine, false),
        Some("update_busy_work")
    );
    assert_eq!(update_busy_code(&drain, &engine, true), None);
    let blockers = native_update_blockers(&drain, &engine, true);
    assert_eq!(blockers, [] as [UpdateBlocker; 0]);
    assert!(native_update_blockers(&drain, &engine, false)
        .iter()
        .any(|blocker| blocker.kind == "native_heavy_running" && blocker.count == 1));
    assert!(!drain.seal_update("synthetic-update"));
    assert!(drain.seal_update_with_handover("synthetic-update"));
    drain.release_update("synthetic-update");

    // A command that cannot be carried still holds the update back.
    let (_, other, other_reservation) = start("other").await;
    assert_eq!(
        drain.reserve_update("synthetic-update"),
        UpdateReservation::Started
    );
    assert_eq!(
        update_busy_code(&drain, &engine, true),
        Some("update_busy_work")
    );
    assert!(!drain.seal_update_with_handover("synthetic-update"));
    drain.release_update("synthetic-update");
    drop(other_reservation);
    for started in [carried, other] {
        started
            .mailbox
            .send(crate::job::JobCommand::Cancel)
            .await
            .ok();
    }
}

#[cfg(unix)]
#[tokio::test]
async fn update_retained_result_requires_current_terminal_ack() {
    use crate::job::JobCommand;

    let directory = tempfile::tempdir().unwrap();
    let engine = Engine::new(
        directory.path().join("spool"),
        opengeni_agent_engine::HostCapacity::default(),
    );
    let drain = Arc::new(UpdateDrain::default());
    let (operation, started, sequence) = retained_update_result(&engine, &drain, "scope-a").await;
    assert_eq!(
        engine.admission_snapshot(),
        opengeni_agent_engine::admission::AdmissionSnapshot {
            light_running: 0,
            light_queued: 0,
            heavy_running: 0,
            heavy_queued: 0,
        }
    );
    assert_eq!(drain.snapshot().unwrap().routed, 0);
    assert_eq!(engine.live_ops(), 1);
    assert_eq!(
        drain.reserve_update("synthetic-update"),
        UpdateReservation::Started
    );
    assert!(drain.reserve_work(None).is_none());
    assert_eq!(
        update_busy_code(&drain, &engine, false),
        Some("update_busy_work")
    );
    for generation in [1, 2] {
        started
            .mailbox
            .send(JobCommand::Attach {
                generation,
                from_seq: 0,
                window_bytes: 1 << 20,
            })
            .await
            .unwrap();
    }
    started
        .mailbox
        .send(JobCommand::Ack {
            generation: 1,
            acked_seq: sequence,
            credit_bytes: 0,
            final_ack: true,
        })
        .await
        .unwrap();
    started
        .mailbox
        .send(JobCommand::Ack {
            generation: 2,
            acked_seq: sequence - 1,
            credit_bytes: 0,
            final_ack: true,
        })
        .await
        .unwrap();
    update_result_barrier(&started).await;
    assert_eq!(engine.live_ops(), 1);
    assert_eq!(
        update_busy_code(&drain, &engine, false),
        Some("update_busy_work")
    );
    acknowledge_update_result(&engine, &operation, &started, sequence).await;
    assert_eq!(engine.live_ops(), 0);
    assert_eq!(update_busy_code(&drain, &engine, false), None);
    drain.release_update("synthetic-update");
    assert!(drain.reserve_work(None).is_some());
}

#[cfg(unix)]
#[tokio::test]
async fn update_retained_results_wait_for_each_connection_scope() {
    let directory = tempfile::tempdir().unwrap();
    let engine = Engine::new(
        directory.path().join("spool"),
        opengeni_agent_engine::HostCapacity::default(),
    );
    let drain = Arc::new(UpdateDrain::default());
    let (first, first_job, first_sequence) =
        retained_update_result(&engine, &drain, "scope-a").await;
    let (second, second_job, second_sequence) =
        retained_update_result(&engine, &drain, "scope-b").await;
    assert_ne!(first, second);
    assert_eq!(
        engine.admission_snapshot(),
        opengeni_agent_engine::admission::AdmissionSnapshot {
            light_running: 0,
            light_queued: 0,
            heavy_running: 0,
            heavy_queued: 0,
        }
    );
    assert_eq!(
        drain.reserve_update("synthetic-update"),
        UpdateReservation::Started
    );
    assert_eq!(engine.live_ops(), 2);
    assert_eq!(
        update_busy_code(&drain, &engine, false),
        Some("update_busy_work")
    );
    acknowledge_update_result(&engine, &first, &first_job, first_sequence).await;
    assert_eq!(engine.live_ops(), 1);
    assert_eq!(
        update_busy_code(&drain, &engine, false),
        Some("update_busy_work")
    );
    assert!(drain.reserve_work(None).is_none());
    acknowledge_update_result(&engine, &second, &second_job, second_sequence).await;
    assert_eq!(engine.live_ops(), 0);
    assert_eq!(update_busy_code(&drain, &engine, false), None);
    drain.release_update("synthetic-update");
    assert!(drain.reserve_work(None).is_some());
}

#[tokio::test]
async fn update_retained_result_spawn_failure_does_not_block_update() {
    use crate::engine::StartOutcome;
    use opengeni_agent_engine::{registry::QueryAnswer, OpId};

    let directory = tempfile::tempdir().unwrap();
    let engine = Engine::new(
        directory.path().join("spool"),
        opengeni_agent_engine::HostCapacity::default(),
    );
    let drain = Arc::new(UpdateDrain::default());
    let operation = OpId::from("synthetic-spawn-failure");
    let ticket = engine
        .admit(&operation, JobClass::Heavy, "scope-a")
        .await
        .unwrap();
    let outcome = engine.start_job(
        &operation,
        ticket,
        Vec::new(),
        None,
        0,
        || Err(std::io::Error::other("synthetic spawn failure")),
        |_| crate::job::Delivery::Taken,
        |_| Vec::new(),
        |_, _| {},
    );
    assert!(matches!(outcome, StartOutcome::SpawnFailed { .. }));
    assert!(matches!(
        engine.query(&operation),
        QueryAnswer::Complete {
            final_acked: true,
            ..
        }
    ));
    assert_eq!(engine.live_ops(), 0);
    assert_eq!(
        engine.admission_snapshot(),
        opengeni_agent_engine::admission::AdmissionSnapshot {
            light_running: 0,
            light_queued: 0,
            heavy_running: 0,
            heavy_queued: 0,
        }
    );
    assert_eq!(
        drain.reserve_update("synthetic-update"),
        UpdateReservation::Started
    );
    assert_eq!(update_busy_code(&drain, &engine, false), None);
    drain.release_update("synthetic-update");
    assert!(drain.reserve_work(None).is_some());
}
#[tokio::test(flavor = "current_thread")]
#[allow(clippy::too_many_lines)] // real update router, progress receipts, and admission recovery
async fn update_defers_live_or_unreadable_interaction_controllers() {
    use opengeni_agent_platform::{
        BrowserControlBackend, BrowserControlEndpoint, NativePlatform, PlatformError,
        PlatformResult,
    };
    use std::sync::atomic::AtomicU8;

    struct InteractionProof(AtomicU8);
    #[async_trait::async_trait]
    impl BrowserControlBackend for InteractionProof {
        async fn begin_update(
            &self,
            _: &str,
        ) -> PlatformResult<opengeni_agent_platform::UpdateAdmission> {
            Ok(opengeni_agent_platform::UpdateAdmission {
                idle: self.is_idle().await?,
                blockers: Vec::new(),
            })
        }
        async fn release_update(&self, _: &str) -> PlatformResult<()> {
            Ok(())
        }
        async fn is_idle(&self) -> PlatformResult<bool> {
            match self.0.load(Ordering::Acquire) {
                0 => Ok(false),
                _ => Err(PlatformError::os("fixture controller unavailable")),
            }
        }
        async fn ensure(
            &self,
            _: &v1::BrowserControlEnsureRequest,
        ) -> PlatformResult<BrowserControlEndpoint> {
            Err(PlatformError::os("unused fixture ensure"))
        }
        async fn resolve(&self, _: &str, _: &str) -> PlatformResult<BrowserControlEndpoint> {
            Err(PlatformError::os("unused fixture resolve"))
        }
    }
    let Some(bin) = it::find_nats_server() else {
        eprintln!("SKIP interaction update regression: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&bin, port);
    let client =
        it::connect_with_retry(&format!("nats://127.0.0.1:{port}"), Duration::from_secs(5)).await;
    let directory = tempfile::tempdir().unwrap();
    let backend = Arc::new(InteractionProof(AtomicU8::new(0)));
    let definition = SupervisorLink::new(
        "interaction-update",
        Arc::new(NativePlatform::with_root(directory.path()).with_browser_control(backend.clone())),
        it::test_credentials(&format!("nats://127.0.0.1:{port}")),
    );
    let link = WorkspaceLink::from_definition(definition.clone());
    let supervisor = Supervisor::new_links(&[definition], "0.0.0");
    let mut inbound = client.subscribe("audit.interaction.in").await.unwrap();
    let mut replies = client.subscribe("audit.interaction.out").await.unwrap();
    let mut events = client.subscribe(link.events_subject()).await.unwrap();
    client.flush().await.unwrap();
    for (state, code) in [
        (0, "update_busy_interactions"),
        (1, "update_state_unavailable"),
    ] {
        backend.0.store(state, Ordering::Release);
        let operation_id = uuid::Uuid::new_v4().to_string();
        let request = ControlRequest {
            request_id: "interaction-update".into(),
            epoch: 0,
            resource_policy: None,
            op: Some(v1::control_request::Op::AgentUpdateApply(
                v1::AgentUpdateApplyRequest {
                    operation_id: operation_id.clone(),
                    target_version: "0.1.0".into(),
                    channel: "stable".into(),
                    expected_current_version: "0.0.0".into(),
                    expected_current_sha256: String::new(),
                    release_base_url: "http://127.0.0.1:1".into(),
                },
            )),
        };
        assert_eq!(supervisor.update_drain.snapshot().unwrap().routed, 0);
        assert_eq!(supervisor.update_drain.snapshot().unwrap().uploads, 0);
        let before = supervisor.engine.admission_snapshot();
        client
            .publish_with_reply(
                "audit.interaction.in",
                "audit.interaction.out",
                request.encode_to_vec().into(),
            )
            .await
            .unwrap();
        let message = tokio::time::timeout(Duration::from_secs(5), inbound.next())
            .await
            .unwrap()
            .unwrap();
        let mut tasks = JoinSet::new();
        supervisor
            .route_message(&link, &client, message, &mut tasks)
            .await;
        let reply = tokio::time::timeout(Duration::from_secs(5), replies.next())
            .await
            .unwrap()
            .unwrap();
        assert!(ControlResponse::decode(reply.payload.as_ref())
            .unwrap()
            .error
            .is_none());
        assert!(
            it::wait_for_event(&mut events, Duration::from_secs(5), |event| {
                matches!(&event.event, Some(Event::AgentUpdateProgress(progress))
                    if progress.operation_id == operation_id
                        && progress.stage == v1::AgentUpdateStage::WaitingForIdle as i32
                        && progress.error_code == code && progress.retryable)
            })
            .await
        );
        assert_eq!(supervisor.engine.admission_snapshot(), before);
        assert!(!supervisor.shutdown.is_requested());
        let continuation = supervisor
            .update_drain
            .reserve_work(None)
            .expect("deferred update reopens admission");
        drop(continuation);
        // The update stays accepted and keeps waiting; a different one is refused.
        assert!(supervisor.update_drain.is_accepted(&operation_id));
        assert_eq!(
            supervisor.reserve_update_operation("another", "another-enrollment"),
            UpdateReservation::Busy
        );
        supervisor.update_drain.finish_update(&operation_id);
    }
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "current_thread")]
async fn update_drain_reserves_unpolled_routed_work() {
    use opengeni_agent_platform::NativePlatform;
    let Some(bin) = it::find_nats_server() else {
        eprintln!("SKIP update drain transport regression: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&bin, port);
    let url = format!("nats://127.0.0.1:{port}");
    let client = it::connect_with_retry(&url, Duration::from_secs(5)).await;
    let dir = tempfile::tempdir_in("/dev/shm").unwrap();
    let definition = SupervisorLink::new(
        "audit-deferred",
        Arc::new(NativePlatform::with_root(dir.path())),
        it::test_credentials(&url),
    );
    let link = WorkspaceLink::from_definition(definition.clone());
    let supervisor = Supervisor::new_links(&[definition], "0.0.0");
    let mut inbound = client.subscribe("audit.deferred.in").await.unwrap();
    let mut responses = client.subscribe("audit.deferred.out").await.unwrap();
    client.flush().await.unwrap();
    let request = ControlRequest {
        request_id: "audit-mkdir".into(),
        epoch: 0,
        resource_policy: None,
        op: Some(v1::control_request::Op::FsMkdir(v1::FsMkdirRequest {
            path: "after-idle".into(),
            parents: false,
            mode: 0o700,
            run_as: String::new(),
        })),
    };
    client
        .publish_with_reply(
            "audit.deferred.in",
            "audit.deferred.out",
            request.encode_to_vec().into(),
        )
        .await
        .unwrap();
    let message = tokio::time::timeout(Duration::from_secs(5), inbound.next())
        .await
        .unwrap()
        .unwrap();
    let mut tasks = JoinSet::new();
    supervisor
        .route_message(&link, &client, message, &mut tasks)
        .await;
    // Current-thread runtime has not polled the just-spawned route task.
    assert_eq!(tasks.len(), 1);
    assert!(!dir.path().join("after-idle").exists());
    assert_eq!(
        supervisor.reserve_update_operation("audit-update", "enrollment"),
        UpdateReservation::Started
    );
    let idle = supervisor.engine.admission_snapshot();
    assert_eq!(
        (
            idle.light_running,
            idle.light_queued,
            idle.heavy_running,
            idle.heavy_queued
        ),
        (0, 0, 0, 0)
    );
    assert_eq!(supervisor.update_drain.snapshot().unwrap().routed, 1);
    // Engine counters alone were zero; synchronous routing reservation prevents apply.
    tokio::time::timeout(Duration::from_secs(5), tasks.join_next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let reply = tokio::time::timeout(Duration::from_secs(5), responses.next())
        .await
        .unwrap()
        .unwrap();
    let response = v1::ControlResponse::decode(reply.payload.as_ref()).unwrap();
    assert!(response.error.is_none(), "{response:?}");
    assert!(dir.path().join("after-idle").is_dir());
    assert_eq!(supervisor.update_drain.snapshot().unwrap().routed, 0);
    // Accepting an update waits for idle without fencing work; only the
    // idle attempt's fence closes admission.
    assert!(supervisor.update_drain.reserve_work(None).is_some());
    assert_eq!(
        supervisor.update_drain.fence_update("audit-update"),
        UpdateReservation::Started
    );
    assert!(supervisor.update_drain.reserve_work(None).is_none());
}

/// A generation lasts only as long as its broker credential, and its
/// connection is closed when it ends. An update waiting for idle outlives
/// it, and keeps reporting through the link's next connection.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "current_thread")]
#[allow(clippy::too_many_lines)] // one linear request, generation change and receipt
async fn update_progress_follows_the_current_connection() {
    use opengeni_agent_platform::NativePlatform;
    let Some(bin) = it::find_nats_server() else {
        eprintln!("SKIP update progress transport regression: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&bin, port);
    let url = format!("nats://127.0.0.1:{port}");
    let observer = it::connect_with_retry(&url, Duration::from_secs(5)).await;
    let first_generation = it::connect_with_retry(&url, Duration::from_secs(5)).await;
    let next_generation = it::connect_with_retry(&url, Duration::from_secs(5)).await;
    let dir = tempfile::tempdir_in("/dev/shm").unwrap();
    let definition = SupervisorLink::new(
        "update-progress-generations",
        Arc::new(NativePlatform::with_root(dir.path())),
        it::test_credentials(&url),
    );
    let link = WorkspaceLink::from_definition(definition.clone());
    let supervisor = Supervisor::new_links(&[definition], "0.0.0");
    let mut inbound = first_generation.subscribe("progress.in").await.unwrap();
    let mut replies = observer.subscribe("progress.out").await.unwrap();
    let mut events = observer.subscribe(link.events_subject()).await.unwrap();
    // Replies, events and the request below each come from another
    // connection: make sure the server already routes every subject.
    it::subscriptions_applied(&observer).await;
    it::subscriptions_applied(&first_generation).await;
    *link.control.write().unwrap() = Some(first_generation.clone());

    // Routed work keeps the update waiting for idle.
    let routed = supervisor.update_drain.reserve_work(None).unwrap();
    let operation = uuid::Uuid::new_v4().to_string();
    let request = ControlRequest {
        request_id: "update-progress".into(),
        epoch: 0,
        resource_policy: None,
        op: Some(v1::control_request::Op::AgentUpdateApply(
            v1::AgentUpdateApplyRequest {
                operation_id: operation.clone(),
                target_version: "0.1.0".into(),
                channel: "stable".into(),
                expected_current_version: "0.0.0".into(),
                expected_current_sha256: String::new(),
                release_base_url: "http://127.0.0.1:1".into(),
            },
        )),
    };
    observer
        .publish_with_reply(
            "progress.in",
            "progress.out",
            request.encode_to_vec().into(),
        )
        .await
        .unwrap();
    let message = tokio::time::timeout(Duration::from_secs(5), inbound.next())
        .await
        .unwrap()
        .unwrap();
    let mut tasks = JoinSet::new();
    supervisor
        .route_message(&link, &first_generation, message, &mut tasks)
        .await;
    tokio::time::timeout(Duration::from_secs(5), replies.next())
        .await
        .unwrap()
        .unwrap();
    let waiting_on = |kinds: &'static [&'static str]| {
        let operation = operation.clone();
        move |event: &AgentEvent| {
            matches!(&event.event, Some(Event::AgentUpdateProgress(p))
                    if p.operation_id == operation
                        && p.stage == v1::AgentUpdateStage::WaitingForIdle as i32
                        && p.error_code == "update_busy_work"
                        && p.blockers.iter().map(|b| b.kind.as_str()).eq(kinds.iter().copied()))
        }
    };
    assert!(
        it::wait_for_event(
            &mut events,
            Duration::from_secs(5),
            waiting_on(&["native_request"])
        )
        .await
    );

    // The generation the request arrived on ends and the link reconnects.
    *link.control.write().unwrap() = None;
    first_generation.close();
    *link.control.write().unwrap() = Some(next_generation.clone());

    // What holds the update changes; the update says so on the new connection.
    let light = supervisor
        .engine
        .admit(&"light-job".into(), JobClass::Light, "fixture")
        .await
        .unwrap();
    assert!(
        it::wait_for_event(
            &mut events,
            Duration::from_secs(5),
            waiting_on(&["native_light_running", "native_request"])
        )
        .await,
        "progress after the request's generation ended must reach the control plane"
    );
    assert!(supervisor.update_drain.is_accepted(&operation));

    // Cancel before the work settles: tests must never reach a real apply.
    supervisor.update_drain.finish_update(&operation);
    drop(light);
    drop(routed);
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "current_thread")]
#[allow(clippy::too_many_lines)] // real router, event receipt, and retained lifetime
async fn update_defers_busy_work_and_reopens_admission() {
    use opengeni_agent_platform::NativePlatform;
    let Some(bin) = it::find_nats_server() else {
        eprintln!("SKIP update busy transport regression: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&bin, port);
    let url = format!("nats://127.0.0.1:{port}");
    let client = it::connect_with_retry(&url, Duration::from_secs(5)).await;
    let dir = tempfile::tempdir_in("/dev/shm").unwrap();
    let definition = SupervisorLink::new(
        "audit-busy",
        Arc::new(NativePlatform::with_root(dir.path())),
        it::test_credentials(&url),
    );
    let link = WorkspaceLink::from_definition(definition.clone());
    let supervisor = Supervisor::new_links(&[definition], "0.0.0");
    let mut inbound = client.subscribe("audit.busy.in").await.unwrap();
    let mut replies = client.subscribe("audit.busy.out").await.unwrap();
    let mut events = client.subscribe(link.events_subject()).await.unwrap();
    client.flush().await.unwrap();
    for class in [None, Some(JobClass::Light), Some(JobClass::Heavy)] {
        // None models routed work not yet polled into engine admission.
        let routed = class
            .is_none()
            .then(|| supervisor.update_drain.reserve_work(None).unwrap());
        let ticket = if let Some(class) = class {
            Some(
                supervisor
                    .engine
                    .admit(&"retained-job".into(), class, "fixture")
                    .await
                    .unwrap(),
            )
        } else {
            None
        };
        let before = supervisor.engine.admission_snapshot();
        let operation = uuid::Uuid::new_v4().to_string();
        let request = ControlRequest {
            request_id: "update-busy".into(),
            epoch: 0,
            resource_policy: None,
            op: Some(v1::control_request::Op::AgentUpdateApply(
                v1::AgentUpdateApplyRequest {
                    operation_id: operation.clone(),
                    target_version: "0.1.0".into(),
                    channel: "stable".into(),
                    expected_current_version: "0.0.0".into(),
                    expected_current_sha256: String::new(),
                    release_base_url: "http://127.0.0.1:1".into(),
                },
            )),
        };
        client
            .publish_with_reply(
                "audit.busy.in",
                "audit.busy.out",
                request.encode_to_vec().into(),
            )
            .await
            .unwrap();
        let message = tokio::time::timeout(Duration::from_secs(5), inbound.next())
            .await
            .unwrap()
            .unwrap();
        let mut tasks = JoinSet::new();
        supervisor
            .route_message(&link, &client, message, &mut tasks)
            .await;
        let reply = tokio::time::timeout(Duration::from_secs(5), replies.next())
            .await
            .unwrap()
            .unwrap();
        assert!(ControlResponse::decode(reply.payload.as_ref())
            .unwrap()
            .error
            .is_none());
        assert!(
            it::wait_for_event(
                &mut events,
                Duration::from_secs(5),
                |event| matches!(&event.event, Some(Event::AgentUpdateProgress(p))
                    if p.operation_id == operation
                        && p.stage == v1::AgentUpdateStage::WaitingForIdle as i32
                        && p.error_code == "update_busy_work" && p.retryable)
            )
            .await
        );
        assert_eq!(
            supervisor.engine.admission_snapshot(),
            before,
            "accepted work must survive"
        );
        assert!(!supervisor.shutdown.is_requested());
        let next = supervisor
            .update_drain
            .reserve_work(None)
            .expect("waiting update leaves the host admitting work");
        drop(next);
        // Repeated idle attempts neither fail the update nor fence the host.
        tokio::time::sleep(UPDATE_IDLE_RECHECK * 5).await;
        assert!(supervisor.update_drain.is_accepted(&operation));
        assert!(supervisor.update_drain.reserve_work(None).is_some());
        assert_eq!(
            supervisor.engine.admission_snapshot(),
            before,
            "accepted work must survive"
        );
        // Cancel before the work settles: tests must never reach a real apply.
        supervisor.update_drain.finish_update(&operation);
        drop(ticket);
        drop(routed);
        // A later explicitly requested update can reserve the host again.
        assert_eq!(
            supervisor.reserve_update_operation("next", "enrollment"),
            UpdateReservation::Started
        );
        supervisor.update_drain.finish_update("next");
    }
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "current_thread")]
#[allow(clippy::too_many_lines)] // one linear real-router upload/update/reconnect scenario
async fn update_drain_defers_active_upload_and_preserves_continuation() {
    use opengeni_agent_platform::NativePlatform;
    let Some(bin) = it::find_nats_server() else {
        eprintln!("SKIP update drain transport regression: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&bin, port);
    let url = format!("nats://127.0.0.1:{port}");
    let client = it::connect_with_retry(&url, Duration::from_secs(5)).await;
    let dir = tempfile::tempdir_in("/dev/shm").unwrap();
    let definition = SupervisorLink::new(
        "audit-upload",
        Arc::new(NativePlatform::with_root(dir.path())),
        it::test_credentials(&url),
    );
    let link = WorkspaceLink::from_definition(definition.clone());
    let supervisor = Supervisor::new_links(&[definition], "0.0.0");
    let mut inbound = client.subscribe("audit.upload.in").await.unwrap();
    let mut responses = client.subscribe("audit.upload.out").await.unwrap();
    client.flush().await.unwrap();
    let bytes = b"synthetic-only";
    let mut tasks = JoinSet::new();
    let start = ControlRequest {
        request_id: "fsw-audit".into(),
        epoch: 7,
        resource_policy: None,
        op: Some(v1::control_request::Op::OpStart(v1::OpStart {
            op: Some(v1::op_start::Op::FsWrite(v1::FsWriteBegin {
                path: "document".into(),
                expected_absent: true,
                content_size: Some(bytes.len() as u64),
                content_digest: blake3::hash(bytes).to_hex().to_string(),
                ..Default::default()
            })),
            ..Default::default()
        })),
    };
    client
        .publish_with_reply(
            "audit.upload.in",
            "audit.upload.out",
            start.encode_to_vec().into(),
        )
        .await
        .unwrap();
    let message = tokio::time::timeout(Duration::from_secs(5), inbound.next())
        .await
        .unwrap()
        .unwrap();
    supervisor
        .route_message(&link, &client, message, &mut tasks)
        .await;
    tokio::time::timeout(Duration::from_secs(5), tasks.join_next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let reply = tokio::time::timeout(Duration::from_secs(5), responses.next())
        .await
        .unwrap()
        .unwrap();
    let started = v1::ControlResponse::decode(reply.payload.as_ref()).unwrap();
    assert!(started.error.is_none(), "{started:?}");
    // Transport-generation reply tasks may stop without deleting the upload.
    tasks.shutdown().await;
    assert_eq!(supervisor.update_drain.snapshot().unwrap().uploads, 1);
    let idle = supervisor.engine.admission_snapshot();
    assert_eq!(
        (
            idle.light_running,
            idle.light_queued,
            idle.heavy_running,
            idle.heavy_queued
        ),
        (0, 0, 0, 0)
    );
    let mut events = client.subscribe(link.events_subject()).await.unwrap();
    client.flush().await.unwrap();
    let update = ControlRequest {
        request_id: "update-audit".into(),
        epoch: 0,
        resource_policy: None,
        op: Some(v1::control_request::Op::AgentUpdateApply(
            v1::AgentUpdateApplyRequest {
                operation_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".into(),
                target_version: "0.1.0".into(),
                channel: "stable".into(),
                expected_current_version: "0.0.0".into(),
                expected_current_sha256: String::new(),
                release_base_url: "http://127.0.0.1:1".into(),
            },
        )),
    };
    client
        .publish_with_reply(
            "audit.upload.in",
            "audit.upload.out",
            update.encode_to_vec().into(),
        )
        .await
        .unwrap();
    let message = tokio::time::timeout(Duration::from_secs(5), inbound.next())
        .await
        .unwrap()
        .unwrap();
    supervisor
        .route_message(&link, &client, message, &mut tasks)
        .await;
    let reply = tokio::time::timeout(Duration::from_secs(5), responses.next())
        .await
        .unwrap()
        .unwrap();
    assert!(v1::ControlResponse::decode(reply.payload.as_ref())
        .unwrap()
        .error
        .is_none());
    assert!(it::wait_for_event(&mut events,Duration::from_secs(5),|event| matches!(&event.event,Some(Event::AgentUpdateProgress(progress)) if progress.stage == v1::AgentUpdateStage::WaitingForIdle as i32 && progress.error_code == "update_busy_uploads" && progress.retryable)).await);
    assert_eq!(supervisor.update_drain.snapshot().unwrap().uploads, 1);
    // A deferred update releases exclusive admission, without ending the upload.
    tokio::time::timeout(Duration::from_secs(5), async {
        while supervisor.update_drain.reserve_work(None).is_none() {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    })
    .await
    .expect("deferred update must release admission");
    // Cancel the waiting update before the upload settles: tests must
    // never reach a real apply. Then fence directly for the continuation.
    supervisor
        .update_drain
        .finish_update("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    assert_eq!(
        supervisor.update_drain.reserve_update("continuation-audit"),
        UpdateReservation::Started
    );
    let chunk = ControlRequest {
        request_id: "audit-chunk".into(),
        epoch: 7,
        resource_policy: None,
        op: Some(v1::control_request::Op::WriteChunk(v1::WriteChunk {
            op_id: "fsw-audit".into(),
            seq: 0,
            offset: 0,
            bytes: bytes.to_vec().into(),
            last: true,
        })),
    };
    client
        .publish_with_reply(
            "audit.upload.in",
            "audit.upload.out",
            chunk.encode_to_vec().into(),
        )
        .await
        .unwrap();
    let message = tokio::time::timeout(Duration::from_secs(5), inbound.next())
        .await
        .unwrap()
        .unwrap();
    supervisor
        .route_message(&link, &client, message, &mut tasks)
        .await;
    let reply = tokio::time::timeout(Duration::from_secs(5), responses.next())
        .await
        .unwrap()
        .unwrap();
    let response = v1::ControlResponse::decode(reply.payload.as_ref()).unwrap();
    assert!(response.error.is_none(), "{response:?}");
    assert_eq!(std::fs::read(dir.path().join("document")).unwrap(), bytes);
    tokio::time::timeout(Duration::from_secs(5), tasks.join_next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(supervisor.update_drain.snapshot().unwrap().uploads, 0);
    assert_eq!(supervisor.update_drain.snapshot().unwrap().routed, 0);
}

const TEST_CONNECTION_INSTANCE_ID: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

#[tokio::test(flavor = "current_thread")]
#[allow(clippy::too_many_lines)] // One fixture covers off-loop sampling and sleep/wake.
async fn desktop_sampler_recovers_without_reconnect_or_blocking_the_runtime() {
    use opengeni_agent_platform::{DesktopBackend, NativePlatform, PlatformResult};
    use opengeni_agent_stream::{RelayHub, RelayHubConfig};
    use std::sync::atomic::{AtomicBool, Ordering};

    struct WakeableDesktop {
        awake: Arc<AtomicBool>,
        entered: Arc<AtomicBool>,
        stalled: Arc<AtomicBool>,
        gate: std::sync::Mutex<Option<std::sync::mpsc::Receiver<()>>>,
    }
    #[async_trait::async_trait]
    impl DesktopBackend for WakeableDesktop {
        fn probe(&self) -> Option<v1::Display> {
            // An OS probe must not stall the control runtime.
            if let Some(gate) = self.gate.lock().unwrap().take() {
                self.entered.store(true, Ordering::SeqCst);
                self.stalled.store(
                    gate.recv_timeout(Duration::from_secs(2)).is_err(),
                    Ordering::SeqCst,
                );
            }
            self.awake.load(Ordering::SeqCst).then(|| v1::Display {
                id: "fixture".into(),
                width: 800,
                height: 600,
                r#virtual: false,
            })
        }
        fn capture_blocked_reason(&self) -> Option<String> {
            (!self.awake.load(Ordering::SeqCst)).then(|| "Display asleep".into())
        }
        async fn capture(&self) -> PlatformResult<opengeni_agent_platform::CapturedFrame> {
            unreachable!("capability sampling must never capture a frame")
        }
        async fn inject(&self, _: &v1::DesktopInput) -> PlatformResult<()> {
            unreachable!("capability sampling must never inject input")
        }
    }
    let awake = Arc::new(AtomicBool::new(false));
    let entered = Arc::new(AtomicBool::new(false));
    let stalled = Arc::new(AtomicBool::new(false));
    let (release, gate) = std::sync::mpsc::channel();
    let platform = Arc::new(
        NativePlatform::new()
            .with_desktop(Arc::new(WakeableDesktop {
                awake: awake.clone(),
                entered: entered.clone(),
                stalled: stalled.clone(),
                gate: std::sync::Mutex::new(Some(gate)),
            }))
            .with_stream_registry(Arc::new(RelayHub::new(RelayHubConfig {
                workspace_id: "fixture".into(),
                agent_id: "fixture".into(),
                credential: RelayCredential::fixed("ws://127.0.0.1:1", "unused"),
                allow_screen_control: false,
            }))),
    );
    let definition = SupervisorLink::new(
        "fixture",
        platform,
        it::test_credentials("nats://127.0.0.1:1"),
    );
    let supervisor = Supervisor::new_links(std::slice::from_ref(&definition), "test");
    let link = WorkspaceLink::from_definition(definition);
    link.epoch.store(42);
    let sample = supervisor.refresh_desktop_status(&link);
    tokio::pin!(sample);
    let assertions = async {
        while !entered.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(!stalled.load(Ordering::SeqCst), "OS probe blocked runtime");
        release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while link.desktop_status.read().unwrap().is_none() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            link.desktop_status
                .read()
                .unwrap()
                .as_ref()
                .unwrap()
                .unavailable_reason,
            "Display asleep"
        );
        awake.store(true, Ordering::SeqCst);
        tokio::time::timeout(Duration::from_secs(7), async {
            while !link
                .desktop_status
                .read()
                .unwrap()
                .as_ref()
                .unwrap()
                .available
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            link.desktop_status
                .read()
                .unwrap()
                .as_ref()
                .unwrap()
                .unavailable_reason,
            ""
        );
        assert_eq!(link.epoch.load(), 42);
    };
    tokio::select! {
        () = &mut sample => panic!("sampler unexpectedly ended"),
        () = assertions => {},
    }
}

#[test]
fn epoch_cell_round_trips() {
    let cell = EpochCell::default();
    assert_eq!(cell.load(), 0);
    cell.store(42);
    assert_eq!(cell.load(), 42);
}

#[test]
fn update_reservation_is_process_global_and_retry_idempotent() {
    use opengeni_agent_platform::NativePlatform;

    let platform = Arc::new(NativePlatform::new());
    let credentials = it::test_credentials("nats://127.0.0.1:1");
    let supervisor = Supervisor::new(platform, credentials, "test-0.0.0");
    assert_eq!(
        supervisor.reserve_update_operation("operation-one", "enrollment-a"),
        UpdateReservation::Started
    );
    assert_eq!(
        supervisor.reserve_update_operation("operation-one", "enrollment-a"),
        UpdateReservation::AlreadyAccepted
    );
    // Another enrollment of the same process waits for this one.
    assert_eq!(
        supervisor.reserve_update_operation("operation-two", "enrollment-b"),
        UpdateReservation::Busy
    );
    // The enrollment that asked replaces its own waiting update when it
    // asks again with a new operation (it gave the first one up as lost).
    assert_eq!(
        supervisor.reserve_update_operation("operation-three", "enrollment-a"),
        UpdateReservation::Started
    );
    assert!(!supervisor.update_drain.is_accepted("operation-one"));
}

#[test]
fn only_the_servers_own_answer_rejects_the_credentials() {
    use async_nats::{ConnectError, ConnectErrorKind, ServerError};
    use rustls::{pki_types::ServerName, CertificateError, ExtendedKeyPurpose};

    let rejected = |kind, answer| is_authentication_error(&ConnectError::with_source(kind, answer));
    assert!(rejected(
        ConnectErrorKind::AuthorizationViolation,
        ServerError::AuthorizationViolation
    ));
    for (message, denied) in [
        ("User Authentication Expired", true),
        ("Auth Violation", true),
        ("Authentication Error", true),
        // An unfinished handshake does not prove the credentials were rejected.
        ("Authentication Timeout", false),
        ("authorization timed out", false),
        ("maximum connections exceeded", false),
    ] {
        let answer = ServerError::Other(message.to_string());
        assert_eq!(rejected(ConnectErrorKind::Io, answer), denied, "{message}");
    }

    // A refused certificate, as the client reports it, can use the same words.
    for reason in [
        CertificateError::InvalidPurposeContext {
            required: ExtendedKeyPurpose::ServerAuth,
            presented: vec![ExtendedKeyPurpose::ClientAuth],
        },
        CertificateError::NotValidForNameContext {
            expected: ServerName::try_from("nats.example.com").unwrap(),
            presented: vec!["DnsName(\"authentication.example.com\")".to_string()],
        },
    ] {
        let refused = std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            rustls::Error::InvalidCertificate(reason),
        );
        let error = ConnectError::from(refused);
        assert!(error.to_string().contains("authentication"), "{error}");
        assert!(!is_authentication_error(&error), "{error}");
    }
    assert!(!is_authentication_error(&ConnectError::from(
        std::io::Error::from(std::io::ErrorKind::ConnectionRefused)
    )));
    assert!(!is_authentication_error(&ConnectError::new(
        ConnectErrorKind::TimedOut
    )));
}

#[test]
fn rejected_bearer_guidance_is_forceful_and_deployment_specific() {
    assert_eq!(
            rejected_bearer_reconnect_command(
                Some("https://app.opengeni.ai"),
                "9c7b6e0e-7e3b-4aa3-9530-f3d914c08736",
            ),
            "opengeni-agent connect --force --api-url https://app.opengeni.ai --workspace-id 9c7b6e0e-7e3b-4aa3-9530-f3d914c08736",
        );
    assert_eq!(
            rejected_bearer_reconnect_command(None, "workspace-id"),
            "opengeni-agent connect --force --api-url https://app.opengeni.ai --workspace-id workspace-id",
        );
    assert_eq!(
        rejected_bearer_reconnect_command(Some("https://safe.example\nmalicious"), "workspace-id"),
        "opengeni-agent connect --force --api-url <api-url> --workspace-id workspace-id",
    );
}

#[test]
fn recognizes_only_the_scheduled_nats_credential_expiry_event() {
    assert!(message_is_expected_credential_rotation(
        "User Authentication Expired"
    ));
    assert!(message_is_expected_credential_rotation(
        "nats: user authentication expired"
    ));
    assert!(!message_is_expected_credential_rotation(
        "Authorization Violation"
    ));
    assert!(!message_is_expected_credential_rotation("broken pipe"));
}

#[test]
fn op_label_covers_every_oneof_variant() {
    use v1::control_request::Op;
    let cases = [
        Op::Ping(v1::PingRequest::default()),
        Op::FsRead(v1::FsReadRequest::default()),
        Op::Metrics(v1::MetricsRequest::default()),
    ];
    for op in cases {
        let req = ControlRequest {
            request_id: "r".to_string(),
            epoch: 0,
            resource_policy: None,
            op: Some(op),
        };
        assert_ne!(op_label(&req), "none");
    }
    let empty = ControlRequest::default();
    assert_eq!(op_label(&empty), "none");
}

#[test]
fn classify_routes_liveness_and_classed_work() {
    use v1::control_request::Op;

    let request = |op| ControlRequest {
        request_id: "r".to_string(),
        epoch: 0,
        resource_policy: None,
        op: Some(op),
    };
    // Liveness never enters admission.
    assert!(matches!(
        classify(&request(Op::Ping(v1::PingRequest {
            nonce: 1,
            ..Default::default()
        }))),
        Route::Liveness
    ));
    // Fs ops are light.
    assert!(matches!(
        classify(&request(Op::FsRead(v1::FsReadRequest::default()))),
        Route::Work(JobClass::Light)
    ));
    assert!(matches!(
        classify(&ControlRequest::default()),
        Route::Work(JobClass::Light)
    ));
    // Credential renewal is served by the supervisor outside host admission.
    let renew = request(Op::CredentialRenew(v1::CredentialRenewRequest {}));
    assert!(matches!(classify(&renew), Route::CredentialRenew));
    assert_eq!(op_label(&renew), "credential_renew");
}

#[test]
fn credential_renew_replies_carry_consent_or_a_stable_failure_code() {
    let ok = credential_renew_response("r1".into(), Ok(true));
    assert!(ok.error.is_none());
    assert!(matches!(
        ok.result,
        Some(v1::control_response::Result::CredentialRenew(
            v1::CredentialRenewResponse {
                renewed: true,
                consented_screen_control: true,
            }
        ))
    ));
    for (failure, code, retryable) in [
        (RenewNowError::Renewal, "renewal_failed", true),
        (
            RenewNowError::ConnectionMissing,
            "connection_missing",
            false,
        ),
        (RenewNowError::LocalState, "local_state_unavailable", false),
    ] {
        let response = credential_renew_response("r2".into(), Err(failure));
        assert!(response.result.is_none());
        let error = response.error.expect("error");
        assert_eq!(error.retryable, retryable);
        assert_eq!(
            error.detail.get("failure_code").map(String::as_str),
            Some(code)
        );
    }
}

#[tokio::test]
async fn shutdown_signal_latches_and_wakes_registered_waiters() {
    let signal = ShutdownSignal::default();
    assert!(!signal.is_requested(), "not requested initially");
    let mut first = std::pin::pin!(signal.notified());
    let mut second = std::pin::pin!(signal.notified());
    assert!(futures::poll!(first.as_mut()).is_pending());
    assert!(futures::poll!(second.as_mut()).is_pending());
    signal.request();
    assert!(futures::poll!(first.as_mut()).is_ready());
    assert!(futures::poll!(second.as_mut()).is_ready());
    assert!(signal.is_requested(), "request latches permanently");
}

#[tokio::test]
async fn shutdown_signal_observes_request_before_first_poll_and_after_cancellation() {
    for update in [false, true] {
        let signal = ShutdownSignal::default();
        // A select branch can be constructed after a false loop-top check,
        // then first polled only after another thread requests shutdown.
        assert!(!signal.is_requested());
        let waiter = signal.notified();
        if update {
            signal.request_update();
        } else {
            signal.request();
        }
        let mut waiter = std::pin::pin!(waiter);
        assert!(futures::poll!(waiter.as_mut()).is_ready());
        assert_eq!(signal.is_update(), update);

        let mut late = std::pin::pin!(signal.notified());
        assert!(futures::poll!(late.as_mut()).is_ready());
    }

    let signal = ShutdownSignal::default();
    {
        let mut cancelled = std::pin::pin!(signal.notified());
        assert!(futures::poll!(cancelled.as_mut()).is_pending());
    }
    signal.request();
    let mut replacement = std::pin::pin!(signal.notified());
    assert!(futures::poll!(replacement.as_mut()).is_ready());
}

#[test]
fn a_stop_wins_over_a_restart_until_the_restart_is_sealed() {
    // Stop, then restart: stays a stop.
    let signal = ShutdownSignal::default();
    signal.request();
    assert!(!signal.request_restart());
    assert!(!signal.is_update());
    // Restart, then stop before the handover decision: a stop.
    let signal = ShutdownSignal::default();
    assert!(signal.request_restart());
    assert!(signal.is_requested());
    signal.request();
    assert!(!signal.seal_update());
    assert!(!signal.is_update());
    // Restart sealed at the handover decision, then stop: still a restart.
    let signal = ShutdownSignal::default();
    assert!(signal.request_restart());
    assert!(signal.is_manual_restart());
    assert!(signal.seal_update());
    signal.request();
    assert!(signal.is_update());
    assert!(signal.is_manual_restart());
    // A verified update is sealed from the start.
    let signal = ShutdownSignal::default();
    assert!(signal.request_update());
    assert!(!signal.is_manual_restart());
    signal.request();
    assert!(signal.is_update());
    assert!(signal.request_restart());
    // A verified update takes over a pending restart.
    let signal = ShutdownSignal::default();
    assert!(signal.request_restart());
    assert!(signal.request_update());
    signal.request();
    assert!(signal.is_update());
}

#[test]
fn a_verified_update_does_not_override_a_stop() {
    let signal = ShutdownSignal::default();
    signal.request();
    assert!(!start_verified_update(&signal));
    assert!(!signal.is_update());
    let signal = ShutdownSignal::default();
    assert!(start_verified_update(&signal));
    assert!(signal.is_update());
}

#[tokio::test]
async fn transport_loss_signal_latches_and_wakes_registered_waiters() {
    let signal = TransportLossSignal::default();
    assert!(!signal.is_requested(), "transport starts healthy");

    let mut first = std::pin::pin!(signal.notified());
    let mut second = std::pin::pin!(signal.notified());
    assert!(futures::poll!(first.as_mut()).is_pending());
    assert!(futures::poll!(second.as_mut()).is_pending());
    signal.request(TransportLossKind::Disconnected);
    assert!(futures::poll!(first.as_mut()).is_ready());
    assert!(futures::poll!(second.as_mut()).is_ready());

    assert!(
        signal.is_requested(),
        "transport loss remains visible to later loop-top checks"
    );
    assert_eq!(signal.kind(), Some(TransportLossKind::Disconnected));
}

#[tokio::test]
async fn transport_loss_signal_observes_request_before_first_poll_and_after_cancellation() {
    for kind in [
        TransportLossKind::Disconnected,
        TransportLossKind::CredentialRotation,
    ] {
        let signal = TransportLossSignal::default();
        assert!(!signal.is_requested());
        let waiter = signal.notified();
        signal.request(kind);
        let mut waiter = std::pin::pin!(waiter);
        assert!(futures::poll!(waiter.as_mut()).is_ready());
        assert_eq!(signal.kind(), Some(kind));

        let mut late = std::pin::pin!(signal.notified());
        assert!(futures::poll!(late.as_mut()).is_ready());
    }

    let signal = TransportLossSignal::default();
    {
        let mut cancelled = std::pin::pin!(signal.notified());
        assert!(futures::poll!(cancelled.as_mut()).is_pending());
    }
    signal.request(TransportLossKind::Disconnected);
    let mut replacement = std::pin::pin!(signal.notified());
    assert!(futures::poll!(replacement.as_mut()).is_ready());
}

#[test]
fn credential_rotation_outranks_a_later_generic_disconnect() {
    let signal = TransportLossSignal::default();
    signal.request(TransportLossKind::CredentialRotation);
    signal.request(TransportLossKind::Disconnected);

    assert_eq!(signal.kind(), Some(TransportLossKind::CredentialRotation));
    assert!(matches!(
        transport_loss_outcome("control", &signal),
        ConnectionOutcome::CredentialRotation
    ));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn connected_nats_latches_transport_loss_after_server_exit() {
    use opengeni_agent_platform::NativePlatform;

    let Some(nats_bin) = it::find_nats_server() else {
        eprintln!("SKIP connected_nats_latches_transport_loss_after_server_exit: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let mut server = it::NatsServerGuard::spawn(&nats_bin, port);
    let url = format!("nats://127.0.0.1:{port}");
    let credentials = it::test_credentials(&url);
    let platform = Arc::new(NativePlatform::new());
    let link = WorkspaceLink::from_definition(
        SupervisorLink::new("transport-loss-test", platform.clone(), credentials.clone())
            .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID),
    );
    let supervisor = Supervisor::new(platform, credentials, "test-0.0.0");
    let ConnectedNats {
        client: _client,
        transport_lost,
        owner: _owner,
    } = supervisor
        .connect(&link)
        .await
        .expect("connect to local NATS");

    server.stop();
    if !transport_lost.is_requested() {
        tokio::time::timeout(Duration::from_secs(5), transport_lost.notified())
            .await
            .expect("disconnect event should signal generation loss");
    }
    assert!(
        transport_lost.is_requested(),
        "a real NATS disconnect must remain latched"
    );
}

/// Old work may keep client handles indefinitely. Repeated generation
/// replacement must still leave exactly the current control/bulk pair open.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn retired_generations_close_sockets_even_with_retained_client_clones() {
    use opengeni_agent_platform::NativePlatform;

    let Some(bin) = it::find_nats_server() else {
        return;
    };
    let port = it::free_local_port();
    let monitor = it::free_local_port();
    let _server = it::NatsServerGuard::spawn_authenticated(&bin, port, monitor);
    let mut credentials = it::test_credentials(&format!("nats://127.0.0.1:{port}"));
    credentials.nats_bearer = "accepted-test-token".into();
    let platform = Arc::new(NativePlatform::new());
    let link = WorkspaceLink::from_definition(
        SupervisorLink::new("generation-owner", platform.clone(), credentials.clone())
            .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID),
    );
    let supervisor = Supervisor::new(platform, credentials, "test-0.0.0");
    let http = reqwest::Client::new();
    let monitor_url = format!("http://127.0.0.1:{monitor}/connz");
    let ready = Instant::now() + Duration::from_secs(5);
    while http.get(&monitor_url).send().await.is_err() {
        assert!(Instant::now() < ready, "NATS monitor ready");
        tokio::task::yield_now().await;
    }
    let mut old_handles = Vec::new();
    for _ in 0..10 {
        let control = supervisor.connect(&link).await.expect("control");
        let bulk = supervisor.connect(&link).await.expect("bulk");
        old_handles.push(control.client.clone());
        old_handles.push(bulk.client.clone());
        // Exercise library reconnect too: cancellation must own that task,
        // not merely enqueue a drain behind its next successful dial.
        control.client.force_reconnect().await.expect("disconnect");
        drop(control);
        drop(bulk);
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let state: serde_json::Value = http
                .get(&monitor_url)
                .send()
                .await
                .expect("monitor")
                .json()
                .await
                .expect("connection JSON");
            if state["num_connections"] == 0 {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "retired sockets still open: {state}"
            );
            tokio::task::yield_now().await;
        }
    }
    for old in old_handles {
        assert!(
            old.flush().await.is_err(),
            "old handles cannot reconnect or publish"
        );
    }
}

/// A dead bulk lane must end the whole logical connection generation even
/// while control subscriptions and heartbeats remain healthy. This is the
/// split-generation regression: without the explicit signal branch the
/// generation stayed online indefinitely and every op-frame publish failed on
/// a closed channel.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bulk_transport_loss_ends_the_connection_generation() {
    use opengeni_agent_platform::NativePlatform;

    let Some(nats_bin) = it::find_nats_server() else {
        eprintln!("SKIP bulk_transport_loss_ends_the_connection_generation: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&nats_bin, port);
    let url = format!("nats://127.0.0.1:{port}");
    let credentials = it::test_credentials(&url);
    let platform = Arc::new(NativePlatform::new());
    let link = WorkspaceLink::from_definition(
        SupervisorLink::new("bulk-loss-test", platform.clone(), credentials.clone())
            .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID),
    );
    let supervisor = Supervisor::new(platform, credentials, "test-0.0.0");
    let ConnectedNats {
        client: control_client,
        transport_lost: control_transport_lost,
        owner: _control_owner,
    } = supervisor
        .connect(&link)
        .await
        .expect("connect control lane");
    let ConnectedNats {
        client: bulk_client,
        transport_lost: bulk_transport_lost,
        owner: _bulk_owner,
    } = supervisor.connect(&link).await.expect("connect bulk lane");
    let subscription = control_client
        .subscribe(link.rpc_subject())
        .await
        .expect("subscribe rpc");
    let ack_subscription = control_client
        .subscribe(link.ack_subject())
        .await
        .expect("subscribe ack");

    let mut reconnect = supervisor.reconnect.subscribe();
    let mut rpc_tasks = tokio::task::JoinSet::new();
    let generation = supervisor.serve_connection_generation(
        &link,
        &control_client,
        subscription,
        ack_subscription,
        &mut rpc_tasks,
        GenerationEnds {
            control_lost: control_transport_lost,
            bulk_lost: bulk_transport_lost.clone(),
            reconnect: &mut reconnect,
            rotation: None,
        },
    );
    let sever_bulk = async move {
        tokio::time::sleep(Duration::from_millis(50)).await;
        bulk_client
            .force_reconnect()
            .await
            .expect("force only the bulk client to disconnect");
        // Keep the last client handle alive until its asynchronous event
        // callback observes the forced disconnect. Dropping it immediately
        // after queuing Reconnect can close the client task before the
        // callback runs, leaving the generation wait nondeterministically
        // pending instead of testing the intended transport event.
        if !bulk_transport_lost.is_requested() {
            tokio::time::timeout(Duration::from_secs(5), bulk_transport_lost.notified())
                .await
                .expect("bulk disconnect event should signal generation loss");
        }
    };
    let (outcome, ()) = tokio::join!(generation, sever_bulk);

    assert!(matches!(
        outcome,
        ConnectionOutcome::Disconnected(reason) if reason == "bulk transport disconnected"
    ));
}

/// The symmetric half of the generation fence: a control-only disconnect
/// also ends the pair while the independently connected bulk client stays
/// alive.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn control_transport_loss_ends_the_connection_generation() {
    use opengeni_agent_platform::NativePlatform;

    let Some(nats_bin) = it::find_nats_server() else {
        eprintln!("SKIP control_transport_loss_ends_the_connection_generation: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&nats_bin, port);
    let url = format!("nats://127.0.0.1:{port}");
    let credentials = it::test_credentials(&url);
    let platform = Arc::new(NativePlatform::new());
    let link = WorkspaceLink::from_definition(
        SupervisorLink::new("control-loss-test", platform.clone(), credentials.clone())
            .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID),
    );
    let supervisor = Supervisor::new(platform, credentials, "test-0.0.0");
    let ConnectedNats {
        client: control_client,
        transport_lost: control_transport_lost,
        owner: _control_owner,
    } = supervisor
        .connect(&link)
        .await
        .expect("connect control lane");
    let ConnectedNats {
        client: _bulk_client,
        transport_lost: bulk_transport_lost,
        owner: _bulk_owner,
    } = supervisor.connect(&link).await.expect("connect bulk lane");
    let subscription = control_client
        .subscribe(link.rpc_subject())
        .await
        .expect("subscribe rpc");
    let ack_subscription = control_client
        .subscribe(link.ack_subject())
        .await
        .expect("subscribe ack");

    let control_to_sever = control_client.clone();
    let mut reconnect = supervisor.reconnect.subscribe();
    let mut rpc_tasks = tokio::task::JoinSet::new();
    let generation = supervisor.serve_connection_generation(
        &link,
        &control_client,
        subscription,
        ack_subscription,
        &mut rpc_tasks,
        GenerationEnds {
            control_lost: control_transport_lost,
            bulk_lost: bulk_transport_lost,
            reconnect: &mut reconnect,
            rotation: None,
        },
    );
    let sever_control = async move {
        tokio::time::sleep(Duration::from_millis(50)).await;
        control_to_sever
            .force_reconnect()
            .await
            .expect("force only the control client to disconnect");
    };
    let (outcome, ()) = tokio::join!(generation, sever_control);

    assert!(matches!(
        outcome,
        ConnectionOutcome::Disconnected(reason) if reason == "control transport disconnected"
    ));
}

/// End-to-end regression test for the going-offline-on-clean-shutdown bug: a
/// real supervisor over a real local nats-server must publish a `GoingOffline`
/// event when a clean shutdown is requested DURING an active connection.
///
/// Before the fix, the outer supervise loop's biased `shutdown.notified()`
/// branch returned before `serve_connection_generation` could announce, so this
/// test would time out waiting for the event.
///
/// Self-contained (no harness crate). Skips gracefully when no `nats-server`
/// binary is available so a dev's `cargo test` never fails for that reason; CI
/// that provides `nats-server` (as the load harness already requires) catches
/// the regression.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn clean_shutdown_publishes_going_offline_during_active_connection() {
    use opengeni_agent_platform::NativePlatform;

    let Some(nats_bin) = it::find_nats_server() else {
        eprintln!(
            "SKIP clean_shutdown_publishes_going_offline: no nats-server on PATH or /nix/store"
        );
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&nats_bin, port);
    let url = format!("nats://127.0.0.1:{port}");

    let definition = SupervisorLink::new(
        "clean-shutdown-test",
        Arc::new(NativePlatform::new()),
        it::test_credentials(&url),
    )
    .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID);
    let link = WorkspaceLink::from_definition(definition.clone());

    // A watcher on this exact process generation's outbound events subject.
    let client = it::connect_with_retry(&url, Duration::from_secs(5)).await;
    let mut events = client
        .subscribe(link.events_subject())
        .await
        .expect("subscribe to events subject");

    // A disposable supervisor over the real native platform, dialing the local
    // no-auth server (which accepts the throwaway bearer).
    let supervisor = Supervisor::new_links(&[definition], "test-0.0.0");
    let shutdown = supervisor.shutdown_handle();
    let run = tokio::spawn(async move { supervisor.run().await });

    // Only meaningful once a connection is LIVE (the bug races an active
    // connection), so wait for the first heartbeat before stopping.
    assert!(
        it::wait_for_event(&mut events, Duration::from_secs(10), |e| matches!(
            e.event,
            Some(Event::Heartbeat(_))
        ))
        .await,
        "agent should heartbeat once connected"
    );

    // Clean shutdown during the active connection.
    shutdown.request();

    assert!(
        it::wait_for_event(&mut events, Duration::from_secs(5), |e| matches!(
            e.event,
            Some(Event::GoingOffline(_))
        ))
        .await,
        "a clean shutdown during an active connection must publish GoingOffline"
    );

    // And the run loop returns cleanly.
    assert!(
        tokio::time::timeout(Duration::from_secs(5), run)
            .await
            .is_ok(),
        "supervisor.run should return after a clean shutdown"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[allow(clippy::await_holding_lock)]
#[allow(clippy::too_many_lines)] // one real multi-link transport lifecycle
async fn rejected_link_stops_dialing_and_recovers_without_interrupting_healthy_links() {
    use opengeni_agent_platform::NativePlatform;
    use tokio::io::AsyncWriteExt as _;
    let Some(nats_bin) = it::find_nats_server() else {
        panic!("authentication regression requires nats-server");
    };
    let (_lock, dir) = crate::config::tests::with_temp_config();
    crate::enrollment::InstallIdentity::load_or_generate(dir.path()).unwrap();
    let renewal_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_url = format!("http://{}", renewal_listener.local_addr().unwrap());
    let renewal_server = tokio::spawn(async move {
        let (mut socket, _) = renewal_listener.accept().await.unwrap();
        crate::credential_renewal::tests::read_renewal_request(&mut socket).await;
        socket
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        renewal_listener
    });
    let port = it::free_local_port();
    let monitor_port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn_authenticated(&nats_bin, port, monitor_port);
    let url = format!("nats://127.0.0.1:{port}");
    let client = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match async_nats::ConnectOptions::new()
                .token("accepted-test-token".into())
                .connect(&url)
                .await
            {
                Ok(client) => break client,
                Err(_) => tokio::time::sleep(Duration::from_millis(20)).await,
            }
        }
    })
    .await
    .expect("authenticated test broker should start");
    let platform = Arc::new(NativePlatform::new());
    let mut rejected_credentials = it::test_credentials(&url);
    rejected_credentials.nats_bearer = "rejected-test-token".into();
    let stored = crate::config::StoredConnection::new(&api_url, rejected_credentials.clone());
    crate::config::save_connection(&stored).unwrap();
    let rejected = SupervisorLink::new(
        stored.connection_id.clone(),
        platform.clone(),
        rejected_credentials,
    )
    .with_api_url(stored.api_url.clone())
    .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID);
    let mut healthy_credentials = it::test_credentials(&url);
    healthy_credentials.nats_bearer = "accepted-test-token".into();
    healthy_credentials.workspace_id = "healthy-workspace".into();
    let healthy = SupervisorLink::new("healthy", platform, healthy_credentials)
        .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID);
    let healthy_link = WorkspaceLink::from_definition(healthy.clone());
    let mut healthy_events = client
        .subscribe(healthy_link.events_subject())
        .await
        .unwrap();
    let rejected_link = WorkspaceLink::from_definition(rejected.clone());
    let mut rejected_events = client
        .subscribe(rejected_link.events_subject())
        .await
        .unwrap();
    let mut supervisor = Supervisor::new_links(&[rejected.clone(), healthy.clone()], "test");
    supervisor.refused_retry_wait = Duration::from_millis(200);
    let shutdown = supervisor.shutdown_handle();
    let (updates, receiver) = tokio::sync::watch::channel(vec![rejected.clone(), healthy.clone()]);
    let run = tokio::spawn(async move { supervisor.run_with_updates(receiver).await });
    assert!(
        it::wait_for_event(
            &mut healthy_events,
            Duration::from_secs(10),
            |event| matches!(event.event, Some(Event::Heartbeat(_)))
        )
        .await
    );
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if crate::config::load_connection(&stored.connection_id)
                .unwrap()
                .unwrap()
                .authentication_state
                == Some(crate::config::AuthenticationState::RenewalRequired)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("rejected credential must be suspended");
    let monitor = format!("http://127.0.0.1:{monitor_port}/varz");
    let before: serde_json::Value = reqwest::get(&monitor).await.unwrap().json().await.unwrap();
    // Exercise the periodic renewal path and the same state reconciliation
    // as the file watcher, not just the short quiet interval after rejection.
    let mut diagnostics = crate::credential_renewal::RenewalDiagnostics::default();
    crate::credential_renewal::renew_due_connections(&mut diagnostics)
        .await
        .unwrap();
    let listener = renewal_server.await.unwrap();
    for _ in 0..3 {
        let saved = crate::config::load_connection(&stored.connection_id)
            .unwrap()
            .unwrap();
        assert_eq!(
            saved.authentication_state,
            Some(crate::config::AuthenticationState::ReconnectRequired)
        );
        let mut suspended = rejected.clone();
        suspended.authentication_state = saved.authentication_state;
        updates.send(vec![suspended, healthy.clone()]).unwrap();
        crate::credential_renewal::renew_due_connections(&mut diagnostics)
            .await
            .unwrap();
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(100), listener.accept())
            .await
            .is_err(),
        "paused connection must not retry HTTP renewal either"
    );
    tokio::time::sleep(Duration::from_secs(4)).await;
    let after: serde_json::Value = reqwest::get(&monitor).await.unwrap().json().await.unwrap();
    assert_eq!(
        before["total_connections"], after["total_connections"],
        "no rejected transport redials or healthy-link restarts"
    );
    let mut recovered = rejected;
    recovered.credentials.nats_bearer = "accepted-test-token".into();
    recovered.authentication_state = Some(crate::config::AuthenticationState::ReconnectRequired);
    updates
        .send(vec![recovered.clone(), healthy.clone()])
        .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(300), rejected_events.next())
            .await
            .is_err(),
        "a persisted terminal state must not dial, even with a transport that would accept it"
    );
    recovered.authentication_state = None;
    updates.send(vec![recovered, healthy.clone()]).unwrap();
    assert!(
        it::wait_for_event(
            &mut rejected_events,
            Duration::from_secs(10),
            |event| matches!(event.event, Some(Event::Heartbeat(_)))
        )
        .await
    );
    // Removing the recovered connection must still leave the healthy link
    // online, with no reconnect of that sibling.
    updates.send(vec![healthy]).unwrap();
    assert!(
        it::wait_for_event(
            &mut healthy_events,
            Duration::from_secs(10),
            |event| matches!(event.event, Some(Event::Heartbeat(_)))
        )
        .await
    );
    shutdown.request();
    tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

/// Real-transport proof of the live reconciliation contract: two independent
/// workspace links are online concurrently, removing one announces only that
/// link offline, and the other still answers control RPC immediately.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn removing_one_live_connection_keeps_the_other_serving() {
    use opengeni_agent_platform::NativePlatform;

    let Some(nats_bin) = it::find_nats_server() else {
        eprintln!("SKIP removing_one_live_connection_keeps_the_other_serving: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&nats_bin, port);
    let url = format!("nats://127.0.0.1:{port}");
    let client = it::connect_with_retry(&url, Duration::from_secs(5)).await;

    let mut first_credentials = it::test_credentials(&url);
    first_credentials.workspace_id = "workspace-a".to_string();
    first_credentials.agent_id = "agent-a".to_string();
    let mut second_credentials = it::test_credentials(&url);
    second_credentials.workspace_id = "workspace-b".to_string();
    second_credentials.agent_id = "agent-b".to_string();
    let platform = Arc::new(NativePlatform::with_root(std::env::temp_dir()));
    let first = SupervisorLink::new("connection-a", platform.clone(), first_credentials)
        .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID);
    let second = SupervisorLink::new("connection-b", platform, second_credentials)
        .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID);
    let first_link = WorkspaceLink::from_definition(first.clone());
    let second_link = WorkspaceLink::from_definition(second.clone());

    let mut first_events = client
        .subscribe(first_link.events_subject())
        .await
        .expect("subscribe first events");
    let mut second_events = client
        .subscribe(second_link.events_subject())
        .await
        .expect("subscribe second events");
    let supervisor = Supervisor::new_links(&[first.clone(), second.clone()], "test-0.0.0");
    let shutdown = supervisor.shutdown_handle();
    let (updates_tx, updates_rx) = tokio::sync::watch::channel(vec![first, second.clone()]);
    let run = tokio::spawn(async move { supervisor.run_with_updates(updates_rx).await });

    for events in [&mut first_events, &mut second_events] {
        assert!(
            it::wait_for_event(events, Duration::from_secs(10), |event| matches!(
                event.event,
                Some(Event::Heartbeat(_))
            ))
            .await,
            "both links should become live"
        );
    }

    updates_tx
        .send(vec![second])
        .expect("publish connection removal");
    assert!(
        it::wait_for_event(&mut first_events, Duration::from_secs(5), |event| matches!(
            event.event,
            Some(Event::GoingOffline(_))
        ))
        .await,
        "removed link should announce only itself offline"
    );

    let ping = ControlRequest {
        request_id: "still-live".to_string(),
        epoch: 0,
        resource_policy: None,
        op: Some(v1::control_request::Op::Ping(v1::PingRequest {
            nonce: 42,
            ..Default::default()
        })),
    };
    let reply = tokio::time::timeout(
        Duration::from_secs(5),
        client.request(second_link.rpc_subject(), ping.encode_to_vec().into()),
    )
    .await
    .expect("remaining link responds promptly")
    .expect("ping request succeeds");
    let response = ControlResponse::decode(reply.payload.as_ref()).expect("ping response");
    assert!(response.error.is_none());
    assert_eq!(response.request_id, "still-live");

    shutdown.request();
    tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .expect("multi-link supervisor stops")
        .expect("run task")
        .expect("clean supervisor result");
}

/// Compute mode over a real nats-server playing the sandbox's host: the
/// link dials with no credential, advertises nothing to renew, follows the
/// relay credential the host sends, refuses renewal, takes a self-update
/// as a connected machine does (a sandbox's disk outlives its image's
/// agent), and reconnects at once when asked (its host lost its
/// connections).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[allow(clippy::too_many_lines)] // one linear wire scenario
async fn a_compute_link_serves_through_its_host_without_a_credential() {
    use opengeni_agent_platform::NativePlatform;

    let Some(nats_bin) = it::find_nats_server() else {
        eprintln!(
            "SKIP a_compute_link_serves_through_its_host_without_a_credential: no nats-server"
        );
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&nats_bin, port);
    let url = format!("nats://127.0.0.1:{port}");
    let host = it::connect_with_retry(&url, Duration::from_secs(5)).await;

    let mut credentials = it::test_credentials(&url);
    credentials.nats_bearer = String::new();
    let relay = RelayCredential::pending();
    let definition = SupervisorLink::new(
        "compute-test",
        Arc::new(NativePlatform::with_root(std::env::temp_dir())),
        credentials,
    )
    .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID)
    .with_compute(ComputeLink {
        relay: relay.clone(),
    });
    let link = WorkspaceLink::from_definition(definition.clone());
    let mut hellos = host
        .subscribe(link.hello_subject())
        .await
        .expect("subscribe hello");
    let supervisor = Supervisor::new_links(&[definition], "test-0.0.0");
    let shutdown = supervisor.shutdown_handle();
    let reconnect = supervisor.reconnect_handle();
    let run = tokio::spawn(async move { supervisor.run().await });

    let hello = it::next_hello(&mut hellos).await;
    let capabilities = hello.capabilities.expect("capabilities");
    assert!(!capabilities.credential_renew, "nothing to renew");
    assert!(capabilities.consented_whole_machine);

    // The host sends the relay credential; the link's streams then use it.
    host.publish(
            crate::compute::RELAY_SUBJECT,
            br#"{"url": "wss://relay.example/stream", "token": "ogr_from_host", "expires_at_ms": 18446744073709551615}"#
                .as_slice()
                .into(),
        )
        .await
        .expect("publish relay credential");
    let endpoint = relay
        .current_within(Duration::from_secs(5))
        .await
        .expect("credential from the host");
    assert_eq!(endpoint.token, "ogr_from_host");
    assert_eq!(endpoint.url, "wss://relay.example/stream");

    let request = |id: &str, op| ControlRequest {
        request_id: id.to_string(),
        epoch: 0,
        resource_policy: None,
        op: Some(op),
    };
    let renewal = it::ask(
        &host,
        link.rpc_subject(),
        request(
            "renew",
            v1::control_request::Op::CredentialRenew(v1::CredentialRenewRequest {}),
        ),
    )
    .await;
    let error = renewal.error.expect("renewal refused");
    assert!(!error.retryable);
    assert!(
        error.message.contains("renewal_unsupported"),
        "{}",
        error.message
    );

    // Nothing listens on the release address: the accepted update fails
    // its download in the background and changes nothing.
    let operation_id = uuid::Uuid::new_v4().to_string();
    let update = it::ask(
        &host,
        link.rpc_subject(),
        request(
            "update",
            v1::control_request::Op::AgentUpdateApply(v1::AgentUpdateApplyRequest {
                operation_id: operation_id.clone(),
                target_version: "9.9.9".to_string(),
                channel: "stable".to_string(),
                expected_current_version: "test-0.0.0".to_string(),
                expected_current_sha256: String::new(),
                release_base_url: format!("http://127.0.0.1:{}", it::free_local_port()),
            }),
        ),
    )
    .await;
    assert!(update.error.is_none(), "{:?}", update.error);
    let Some(v1::control_response::Result::AgentUpdateApply(accepted)) = update.result else {
        panic!("not an update answer: {:?}", update.result);
    };
    assert!(accepted.accepted);
    assert_eq!(accepted.operation_id, operation_id);
    assert_eq!(accepted.current_version, "test-0.0.0");

    // The host lost the link's connections: the link drops its own and
    // says hello again at once, far inside the outage back-off.
    let asked = Instant::now();
    reconnect.request();
    let _ = it::next_hello(&mut hellos).await;
    assert!(
        asked.elapsed() < Duration::from_secs(2),
        "reconnected in {:?}",
        asked.elapsed()
    );
    let ping = it::ask(
        &host,
        link.rpc_subject(),
        request(
            "after-reconnect",
            v1::control_request::Op::Ping(v1::PingRequest {
                nonce: 7,
                ..Default::default()
            }),
        ),
    )
    .await;
    assert!(ping.error.is_none(), "{:?}", ping.error);

    shutdown.request();
    tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .expect("compute supervisor stops")
        .expect("run task")
        .expect("clean supervisor result");
}

/// A reconnect asked for while a link waits out its outage back-off
/// dials at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reconnect_cuts_the_outage_back_off_short() {
    use opengeni_agent_platform::NativePlatform;

    let Some(nats_bin) = it::find_nats_server() else {
        eprintln!("SKIP a_reconnect_cuts_the_outage_back_off_short: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let url = format!("nats://127.0.0.1:{port}");
    let mut credentials = it::test_credentials(&url);
    credentials.nats_bearer = String::new();
    let definition = SupervisorLink::new(
        "compute-backoff-test",
        Arc::new(NativePlatform::with_root(std::env::temp_dir())),
        credentials,
    )
    .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID)
    .with_compute(ComputeLink {
        relay: RelayCredential::pending(),
    });
    let link = WorkspaceLink::from_definition(definition.clone());
    let supervisor = Supervisor::new_links(&[definition], "test-0.0.0");
    let shutdown = supervisor.shutdown_handle();
    let reconnect = supervisor.reconnect_handle();
    // No server yet: the link fails its dials and backs off further each
    // time.
    let run = tokio::spawn(async move { supervisor.run().await });
    tokio::time::sleep(Duration::from_secs(6)).await;

    let _server = it::NatsServerGuard::spawn(&nats_bin, port);
    let host = it::connect_with_retry(&url, Duration::from_secs(5)).await;
    let mut hellos = host
        .subscribe(link.hello_subject())
        .await
        .expect("subscribe hello");
    it::subscriptions_applied(&host).await;
    let asked = Instant::now();
    reconnect.request();
    let _ = it::next_hello(&mut hellos).await;
    // The fast-phase back-off waits up to 3 s; a natural retry beats this
    // bound rarely.
    assert!(
        asked.elapsed() < Duration::from_millis(400),
        "dialed in {:?}",
        asked.elapsed()
    );

    shutdown.request();
    tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .expect("supervisor stops")
        .expect("run task")
        .expect("clean supervisor result");
}

/// A dial the server never answers (it accepts the socket but sends no
/// `INFO`, as a host restored under its agent may) gives way to a
/// reconnect, for the control and the bulk connection alike, and a stop
/// during the bulk dial is still announced.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reconnect_abandons_a_dial_the_server_never_answers() {
    use opengeni_agent_platform::NativePlatform;

    let Some(nats_bin) = it::find_nats_server() else {
        eprintln!("SKIP a_reconnect_abandons_a_dial_the_server_never_answers: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&nats_bin, port);
    let upstream = format!("127.0.0.1:{port}");
    let host = it::connect_with_retry(&format!("nats://{upstream}"), Duration::from_secs(5)).await;
    let mut gate = it::SilentGate::start(upstream).await;

    let mut credentials = it::test_credentials(&format!("nats://{}", gate.addr));
    credentials.nats_bearer = String::new();
    let definition = SupervisorLink::new(
        "compute-stalled-dial-test",
        Arc::new(NativePlatform::with_root(std::env::temp_dir())),
        credentials,
    )
    .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID)
    .with_compute(ComputeLink {
        relay: RelayCredential::pending(),
    });
    let link = WorkspaceLink::from_definition(definition.clone());
    let mut hellos = host
        .subscribe(link.hello_subject())
        .await
        .expect("subscribe hello");
    let mut events = host
        .subscribe(link.events_subject())
        .await
        .expect("subscribe events");
    it::subscriptions_applied(&host).await;

    let supervisor = Supervisor::new_links(&[definition], "test-0.0.0");
    let shutdown = supervisor.shutdown_handle();
    let reconnect = supervisor.reconnect_handle();
    let run = tokio::spawn(async move { supervisor.run().await });

    // The control dial waits on a server that never speaks.
    gate.accepted().await;
    let asked = Instant::now();
    reconnect.request();
    gate.accepted().await;
    assert!(
        asked.elapsed() < Duration::from_secs(1),
        "control dial abandoned after {:?}",
        asked.elapsed()
    );

    // The control connection gets through; the bulk dial is held. The
    // hello waits for both lanes, so none is sent meanwhile.
    gate.forward(1);
    reconnect.request();
    gate.accepted().await;
    gate.accepted().await;
    it::assert_no_hello(&mut hellos, Duration::from_millis(500), "bulk dial held").await;
    gate.forward(1);
    let asked = Instant::now();
    reconnect.request();
    gate.accepted().await;
    assert!(
        asked.elapsed() < Duration::from_secs(1),
        "bulk dial abandoned after {:?}",
        asked.elapsed()
    );
    gate.accepted().await;
    it::assert_no_hello(
        &mut hellos,
        Duration::from_millis(500),
        "redialed bulk held",
    )
    .await;

    // Both lanes get through: the hello follows.
    gate.forward(2);
    reconnect.request();
    gate.accepted().await;
    gate.accepted().await;
    let _ = it::next_hello(&mut hellos).await;

    // A stop during a held bulk dial is announced on the control
    // connection, and the run ends.
    reconnect.request();
    gate.accepted().await;
    gate.forward(1);
    reconnect.request();
    gate.accepted().await;
    gate.accepted().await;
    shutdown.request();
    assert!(
        it::wait_for_event(&mut events, Duration::from_secs(5), |e| matches!(
            e.event,
            Some(Event::GoingOffline(_))
        ))
        .await,
        "a stop during the bulk dial must publish GoingOffline"
    );
    tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .expect("supervisor stops")
        .expect("run task")
        .expect("clean supervisor result");
}

/// A compute host refuses a link it does not serve yet (a stale epoch, an
/// invalid ticket) with the authorization error a control plane gives a
/// rejected credential. A compute link has no credential to renew, so the
/// refusal must not park it: it reconnects as soon as its host asks, for
/// the control and the bulk connection alike.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_compute_link_refused_by_its_host_reconnects_when_asked() {
    use opengeni_agent_platform::NativePlatform;

    let Some(nats_bin) = it::find_nats_server() else {
        eprintln!("SKIP a_compute_link_refused_by_its_host_reconnects_when_asked: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&nats_bin, port);
    let upstream = format!("127.0.0.1:{port}");
    let host = it::connect_with_retry(&format!("nats://{upstream}"), Duration::from_secs(5)).await;
    let mut gate = it::SilentGate::refusing(upstream).await;

    let mut credentials = it::test_credentials(&format!("nats://{}", gate.addr));
    credentials.nats_bearer = String::new();
    let definition = SupervisorLink::new(
        "compute-refused-test",
        Arc::new(NativePlatform::with_root(std::env::temp_dir())),
        credentials,
    )
    .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID)
    .with_compute(ComputeLink {
        relay: RelayCredential::pending(),
    });
    let link = WorkspaceLink::from_definition(definition.clone());
    let mut hellos = host
        .subscribe(link.hello_subject())
        .await
        .expect("subscribe hello");
    it::subscriptions_applied(&host).await;

    let supervisor = Supervisor::new_links(&[definition], "test-0.0.0");
    let shutdown = supervisor.shutdown_handle();
    let reconnect = supervisor.reconnect_handle();
    let run = tokio::spawn(async move { supervisor.run().await });

    // The host refuses the control connection, then serves it again
    // (the hello waits for the bulk lane, which it refuses).
    gate.accepted().await;
    gate.forward(1);
    let asked = Instant::now();
    reconnect.request();
    gate.accepted().await;
    assert!(
        asked.elapsed() < Duration::from_secs(2),
        "control reconnected after {:?}",
        asked.elapsed()
    );

    // The host refuses the bulk connection, then serves both again.
    gate.accepted().await;
    gate.forward(2);
    let asked = Instant::now();
    reconnect.request();
    let _ = it::next_hello(&mut hellos).await;
    assert!(
        asked.elapsed() < Duration::from_secs(2),
        "bulk reconnected after {:?}",
        asked.elapsed()
    );
    let ping = it::ask(
        &host,
        link.rpc_subject(),
        ControlRequest {
            request_id: "after-refusal".to_string(),
            epoch: 0,
            resource_policy: None,
            op: Some(v1::control_request::Op::Ping(v1::PingRequest {
                nonce: 9,
                ..Default::default()
            })),
        },
    )
    .await;
    assert!(ping.error.is_none(), "{:?}", ping.error);

    shutdown.request();
    tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .expect("supervisor stops")
        .expect("run task")
        .expect("clean supervisor result");
}

/// A machine link behind `gate`, as a personal machine dials its server.
fn gated_machine_link(id: &str, gate: &it::SilentGate) -> SupervisorLink<NativePlatform> {
    SupervisorLink::new(
        id,
        Arc::new(NativePlatform::with_root(std::env::temp_dir())),
        it::test_credentials(&format!("nats://{}", gate.addr)),
    )
    .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID)
}

/// The control plane's rule for who holds a machine's connection: another
/// process is refused until this long after the holder's last heartbeat.
const CONNECTION_LEASE: Duration = Duration::from_secs(20);

/// An agent that was killed and started again at once is back online soon after
/// the server lets go of the killed process, not at the next renewal check.
#[tokio::test]
async fn an_agent_restarted_after_a_kill_is_online_within_thirty_seconds() {
    let Some(nats_bin) = it::find_nats_server() else {
        eprintln!("SKIP an_agent_restarted_after_a_kill_is_online: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&nats_bin, port);
    let upstream = format!("127.0.0.1:{port}");
    let host = it::connect_with_retry(&format!("nats://{upstream}"), Duration::from_secs(5)).await;
    let mut gate = it::SilentGate::refusing(upstream).await;
    let definition = gated_machine_link("machine-killed-test", &gate);
    let link = WorkspaceLink::from_definition(definition.clone());
    let mut hellos = host
        .subscribe(link.hello_subject())
        .await
        .expect("subscribe hello");
    it::subscriptions_applied(&host).await;

    // The killed process still holds the connection, so the first dial is refused.
    let started = tokio::time::Instant::now();
    let supervisor = Supervisor::new_links(&[definition], "test-0.0.0");
    let shutdown = supervisor.shutdown_handle();
    let run = tokio::spawn(async move { supervisor.run().await });
    gate.accepted().await;
    it::settled().await;

    // From here only timers move the machine on, so virtual time is exact. The
    // gate lets it in from now on; the assertions say when it may use that.
    gate.forward(2);
    tokio::time::pause();
    tokio::time::timeout(Duration::from_secs(600), gate.next())
        .await
        .expect("the machine dials again");
    let redialed = started.elapsed();
    tokio::time::resume();
    assert!(
        redialed > CONNECTION_LEASE && redialed < Duration::from_secs(30),
        "dialed again after {redialed:?}"
    );
    let _ = it::next_hello(&mut hellos).await;

    shutdown.request();
    tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .expect("supervisor stops")
        .expect("run task")
        .expect("clean supervisor result");
}

/// A login that really is rejected gets one extra try, then pauses until its
/// credentials are renewed.
#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn a_rejected_login_is_tried_once_more_and_then_pauses() {
    let (_lock, _dir) = crate::config::tests::with_temp_config();
    // It lets nothing through, so it needs no server behind it.
    let mut gate = it::SilentGate::refusing("127.0.0.1:9".to_owned()).await;
    let credentials = it::test_credentials(&format!("nats://{}", gate.addr));
    let stored =
        crate::config::StoredConnection::new("https://api.example.test", credentials.clone());
    crate::config::save_connection(&stored).unwrap();
    let state = || {
        crate::config::load_connection(&stored.connection_id)
            .unwrap()
            .unwrap()
            .authentication_state
    };
    let definition = gated_machine_link(&stored.connection_id, &gate);
    let mut supervisor = Supervisor::new_links(&[definition], "test-0.0.0");
    supervisor.refused_retry_wait = Duration::from_secs(1);
    let shutdown = supervisor.shutdown_handle();
    let run = tokio::spawn(async move { supervisor.run().await });

    gate.accepted().await;
    it::settled().await;
    assert_eq!(state(), None, "one refusal is not yet a rejected login");
    gate.accepted().await;
    tokio::time::timeout(Duration::from_secs(5), async {
        while state() != Some(crate::config::AuthenticationState::RenewalRequired) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the second refusal pauses the connection");
    assert!(
        tokio::time::timeout(Duration::from_secs(4), gate.next())
            .await
            .is_err(),
        "a rejected login was tried a third time"
    );

    shutdown.request();
    tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .expect("supervisor stops")
        .expect("run task")
        .expect("clean supervisor result");
}

/// Two live agents with one enrollment: the one that holds the connection keeps
/// it, undisturbed by the other's extra try.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[allow(clippy::await_holding_lock)]
async fn a_second_live_agent_does_not_take_the_connection() {
    let Some(nats_bin) = it::find_nats_server() else {
        eprintln!("SKIP a_second_live_agent_does_not_take_the_connection: no nats-server");
        return;
    };
    let (_lock, _dir) = crate::config::tests::with_temp_config();
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&nats_bin, port);
    let upstream = format!("127.0.0.1:{port}");
    let host = it::connect_with_retry(&format!("nats://{upstream}"), Duration::from_secs(5)).await;
    // The server gives the connection to the first agent, both its sockets, and
    // refuses everyone else while that one is alive.
    let mut gate = it::SilentGate::refusing(upstream).await;
    gate.forward(2);
    let stored = crate::config::StoredConnection::new(
        "https://api.example.test",
        it::test_credentials(&format!("nats://{}", gate.addr)),
    );
    crate::config::save_connection(&stored).unwrap();
    let first = gated_machine_link(&stored.connection_id, &gate);
    let second = gated_machine_link(&stored.connection_id, &gate)
        .with_connection_instance_id("cccccccc-cccc-4ccc-8ccc-cccccccccccc");
    let held = WorkspaceLink::from_definition(first.clone());
    let mut hellos = host
        .subscribe(format!("agent.{}.>", held.creds.workspace_id))
        .await
        .expect("subscribe to both agents");
    it::subscriptions_applied(&host).await;

    let holder = Supervisor::new_links(&[first], "test-0.0.0");
    let stop_holder = holder.shutdown_handle();
    let holder = tokio::spawn(async move { holder.run().await });
    gate.accepted().await;
    gate.accepted().await;
    let _ = tokio::time::timeout(Duration::from_secs(10), hellos.next())
        .await
        .expect("the first agent says hello");

    let mut other = Supervisor::new_links(&[second], "test-0.0.0");
    other.refused_retry_wait = Duration::from_millis(500);
    let stop_other = other.shutdown_handle();
    let other = tokio::spawn(async move { other.run().await });
    gate.accepted().await;
    gate.accepted().await;
    assert!(
        tokio::time::timeout(Duration::from_secs(4), gate.next())
            .await
            .is_err(),
        "an agent dialed after the second one paused"
    );
    let ping = it::ask(
        &host,
        held.rpc_subject(),
        ControlRequest {
            request_id: "still-held".to_string(),
            epoch: 0,
            resource_policy: None,
            op: Some(v1::control_request::Op::Ping(v1::PingRequest {
                nonce: 7,
                ..Default::default()
            })),
        },
    )
    .await;
    assert!(ping.error.is_none(), "{:?}", ping.error);

    stop_other.request();
    stop_holder.request();
    for run in [other, holder] {
        tokio::time::timeout(Duration::from_secs(5), run)
            .await
            .expect("supervisor stops")
            .expect("run task")
            .expect("clean supervisor result");
    }
}

/// The live connection reaches a server whose root only the system trusts, with
/// its first dial, over a WebSocket and over NATS's own TLS.
#[tokio::test]
async fn a_machine_connects_to_a_server_whose_root_only_the_system_trusts() {
    use opengeni_agent_tls::testing;
    use std::io::{Read as _, Write as _};
    use tokio_tungstenite::tungstenite;

    const INFO: &[u8] = b"INFO {\"server_id\":\"s\",\"version\":\"2.10.0\",\"max_payload\":1048576,\"tls_required\":true}\r\n";
    let Some(trusted) = testing::in_processes_with_and_without_the_root(concat!(
        "supervisor::tests::",
        "a_machine_connects_to_a_server_whose_root_only_the_system_trusts"
    )) else {
        return;
    };
    let websocket = testing::serve_tls(|stream| {
        let mut socket = tungstenite::accept(stream).unwrap();
        socket
            .send(tungstenite::Message::Binary(INFO.to_vec()))
            .unwrap();
        while let Ok(message) = socket.read() {
            if message.into_data().windows(4).any(|bytes| bytes == b"PING") {
                let pong = tungstenite::Message::Binary(b"PONG\r\n".to_vec());
                socket.send(pong).unwrap();
            }
        }
    });
    let native = testing::serve_tls_after(INFO, |mut stream| {
        let mut bytes = [0; 4096];
        while let Ok(read @ 1..) = stream.read(&mut bytes) {
            if bytes[..read].windows(4).any(|bytes| bytes == b"PING") {
                stream.write_all(b"PONG\r\n").unwrap();
                stream.flush().unwrap();
            }
        }
    });
    for url in [format!("wss://{websocket}"), format!("tls://{native}")] {
        let credentials = it::test_credentials(&url);
        let platform = Arc::new(NativePlatform::with_root(std::env::temp_dir()));
        let link = WorkspaceLink::from_definition(
            SupervisorLink::new("system-root-test", platform.clone(), credentials.clone())
                .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID),
        );
        let supervisor = Supervisor::new(platform, credentials, "test-0.0.0");
        match supervisor.connect(&link).await {
            Ok(_) => assert!(trusted, "nobody trusts this root"),
            Err(error) => {
                assert!(!trusted, "{url}: {error}");
                assert!(error.to_string().contains("UnknownIssuer"), "{error}");
            }
        }
    }
}

/// A server or proxy that accepts a machine's socket and never answers does
/// not hold the machine offline: the dial is given up and made again.
#[tokio::test(start_paused = true)]
async fn a_machine_gives_up_a_dial_the_server_never_answers() {
    // It lets nothing through, so it needs no server behind it.
    let mut gate = it::SilentGate::start("127.0.0.1:9".to_owned()).await;
    let definition = gated_machine_link("machine-stalled-dial-test", &gate);
    let supervisor = Supervisor::new_links(&[definition], "test-0.0.0");
    let shutdown = supervisor.shutdown_handle();
    let run = tokio::spawn(async move { supervisor.run().await });

    gate.next().await;
    let held = tokio::time::Instant::now();
    tokio::time::timeout(Duration::from_secs(600), gate.next())
        .await
        .expect("the machine dials again");
    assert!(
        held.elapsed() < DIAL_DEADLINE + Duration::from_secs(10),
        "dialed again after {:?}",
        held.elapsed()
    );

    shutdown.request();
    run.await
        .expect("run task")
        .expect("clean supervisor result");
}

/// A machine whose network silently drops its connections (a sleep, a new
/// network, a lost NAT mapping) notices and dials again, though the sockets
/// still look open.
#[tokio::test]
async fn a_machine_redials_when_its_server_stops_answering() {
    let Some(nats_bin) = it::find_nats_server() else {
        eprintln!("SKIP a_machine_redials_when_its_server_stops_answering: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&nats_bin, port);
    let upstream = format!("127.0.0.1:{port}");
    let host = it::connect_with_retry(&format!("nats://{upstream}"), Duration::from_secs(5)).await;
    let mut gate = it::SilentGate::start(upstream).await;
    let definition = gated_machine_link("machine-dead-link-test", &gate);
    let link = WorkspaceLink::from_definition(definition.clone());
    let mut hellos = host
        .subscribe(link.hello_subject())
        .await
        .expect("subscribe hello");
    it::subscriptions_applied(&host).await;

    gate.forward(2);
    let supervisor = Supervisor::new_links(&[definition], "test-0.0.0");
    let shutdown = supervisor.shutdown_handle();
    let run = tokio::spawn(async move { supervisor.run().await });
    gate.accepted().await;
    gate.accepted().await;
    let _ = it::next_hello(&mut hellos).await;

    // From here only timers move the machine on, so virtual time is exact.
    gate.freeze();
    gate.forward(2);
    tokio::time::pause();
    let frozen = tokio::time::Instant::now();
    gate.next().await;
    let noticed = frozen.elapsed();
    tokio::time::resume();
    assert!(
        noticed < Duration::from_secs(90),
        "dialed again after {noticed:?}"
    );
    let _ = it::next_hello(&mut hellos).await;

    // The server still holds the dead connection's subscriptions, and must not
    // give it any of the machine's requests.
    let mut pings = JoinSet::new();
    for nonce in 0..60_u64 {
        let host = host.clone();
        let subject = link.rpc_subject();
        let ping = ControlRequest {
            request_id: format!("after-redial-{nonce}"),
            epoch: 0,
            resource_policy: None,
            op: Some(v1::control_request::Op::Ping(v1::PingRequest {
                nonce,
                ..Default::default()
            })),
        };
        pings.spawn(async move {
            tokio::time::timeout(
                Duration::from_secs(5),
                host.request(subject, ping.encode_to_vec().into()),
            )
            .await
            .is_ok_and(|reply| reply.is_ok())
        });
    }
    let answered = pings.join_all().await.into_iter().filter(|ok| *ok).count();
    assert_eq!(answered, 60, "requests after the redial went unanswered");

    shutdown.request();
    tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .expect("supervisor stops")
        .expect("run task")
        .expect("clean supervisor result");
}

/// An answering server is never taken for a dead one, however quiet the link;
/// one that stops answering is, and sooner after the machine slept.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_a_server_that_stops_answering_is_silent() {
    let Some(nats_bin) = it::find_nats_server() else {
        eprintln!("SKIP only_a_server_that_stops_answering_is_silent: no nats-server");
        return;
    };
    let step = Duration::from_millis(100);
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&nats_bin, port);
    let upstream = format!("127.0.0.1:{port}");
    let _ready =
        it::connect_with_retry(&format!("nats://{upstream}"), Duration::from_secs(5)).await;
    let gate = it::SilentGate::start(upstream).await;
    gate.forward(1);
    let client = async_nats::connect(format!("nats://{}", gate.addr))
        .await
        .expect("connect through the gate");

    // Awake, and with a clock that says it slept in every step.
    let hours_slept = std::sync::atomic::AtomicU64::new(0);
    let sleepy = || {
        let hours = hours_slept.fetch_add(1, Ordering::Relaxed);
        std::time::UNIX_EPOCH + Duration::from_secs(3600 * hours)
    };
    let quiet = step * 30;
    assert!(
        tokio::time::timeout(
            quiet,
            server_silent_by(&client, step, std::time::SystemTime::now)
        )
        .await
        .is_err(),
        "an idle answering server was taken for a dead one"
    );
    assert!(
        tokio::time::timeout(quiet, server_silent_by(&client, step, sleepy))
            .await
            .is_err(),
        "a machine that slept dropped a healthy connection"
    );

    gate.freeze();
    // Awake: three steps, then twelve silent ones. Slept once, in the first
    // step: that one and three silent ones.
    let once = std::sync::atomic::AtomicBool::new(false);
    let slept_once = || {
        let awake = std::time::SystemTime::now();
        if once.swap(true, Ordering::Relaxed) {
            awake
        } else {
            awake - Duration::from_secs(3600)
        }
    };
    let asked = Instant::now();
    tokio::time::timeout(step * 40, server_silent_by(&client, step, slept_once))
        .await
        .expect("a dead connection is noticed after a sleep");
    let after_sleep = asked.elapsed();
    assert!(after_sleep < step * 10, "noticed after {after_sleep:?}");
    let asked = Instant::now();
    tokio::time::timeout(
        step * 60,
        server_silent_by(&client, step, std::time::SystemTime::now),
    )
    .await
    .expect("a dead connection is noticed");
    let awake = asked.elapsed();
    assert!(awake >= step * 15, "noticed after only {awake:?}");
}

/// A large reply still leaving over a slow network holds back the server's
/// answer; that link is kept until the bytes stop moving.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_link_still_sending_a_large_reply_is_not_silent() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind slow server");
    let addr = listener.local_addr().expect("slow server address");
    let (stall, mut stalled) = tokio::sync::watch::channel(false);
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.expect("accept");
        socket
            .write_all(
                b"INFO {\"server_id\":\"slow\",\"version\":\"2.10.0\",\"proto\":1,\"max_payload\":1048576}\r\n",
            )
            .await
            .expect("info");
        let mut buffer = vec![0_u8; 256 * 1024];
        let _ = socket.read(&mut buffer).await.expect("connect");
        socket.write_all(b"PONG\r\n").await.expect("pong");
        // It takes bytes steadily and answers nothing more.
        while !*stalled.borrow_and_update() {
            let _ = socket.read(&mut buffer).await.expect("slow read");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        std::future::pending::<()>().await;
    });
    // A short queue, so the sender waits for the link instead of piling up.
    let client = async_nats::ConnectOptions::new()
        .client_capacity(2)
        .connect(format!("nats://{addr}"))
        .await
        .expect("connect to the slow server");
    let sender = client.clone();
    let sending = tokio::spawn(async move {
        let reply = vec![0_u8; 1024 * 1024];
        while sender
            .publish("fixture.reply", reply.clone().into())
            .await
            .is_ok()
        {}
    });

    let step = Duration::from_millis(250);
    let mut silent = std::pin::pin!(server_silent_by(&client, step, std::time::SystemTime::now));
    assert!(
        tokio::time::timeout(step * 20, &mut silent).await.is_err(),
        "a link still sending was taken for a dead one"
    );
    stall.send(true).expect("slow server running");
    tokio::time::timeout(step * 80, &mut silent)
        .await
        .expect("a link that stopped sending is dead");
    sending.abort();
    server.abort();
}

/// The operating system can hold a whole reply that a slow link is still
/// sending, so nothing moves here while the answer waits behind it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_large_reply_the_system_still_holds_earns_more_time() {
    let Some(nats_bin) = it::find_nats_server() else {
        eprintln!("SKIP a_large_reply_the_system_still_holds_earns_more_time: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&nats_bin, port);
    let upstream = format!("127.0.0.1:{port}");
    let _ready =
        it::connect_with_retry(&format!("nats://{upstream}"), Duration::from_secs(5)).await;
    let gate = it::SilentGate::start(upstream).await;
    gate.forward(1);
    let client = async_nats::connect(format!("nats://{}", gate.addr))
        .await
        .expect("connect through the gate");
    gate.freeze();

    let step = Duration::from_millis(100);
    let mut silent = std::pin::pin!(server_silent_by(&client, step, std::time::SystemTime::now));
    assert!(
        tokio::time::timeout(step, &mut silent).await.is_err(),
        "the check has only begun"
    );
    client
        .publish("fixture.reply", vec![0_u8; 1024 * 1024].into())
        .await
        .expect("queue a large reply");
    // Without the reply it gives up after fifteen steps.
    assert!(
        tokio::time::timeout(step * 22, &mut silent).await.is_err(),
        "a link with a large reply on its way was taken for a dead one"
    );
    tokio::time::timeout(step * 80, &mut silent)
        .await
        .expect("a dead connection is noticed despite the reply");
}

/// A stop that came while nothing waited for one (as while a hello is
/// being prepared, between the control and the bulk dial) still ends a
/// later dial the server never answers, whether the process or the
/// link was asked to stop.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stop_before_a_dial_ends_a_dial_the_server_never_answers() {
    use opengeni_agent_platform::NativePlatform;

    // It lets nothing through, so it needs no server behind it.
    let gate = it::SilentGate::start("127.0.0.1:9".to_owned()).await;
    for link_stops in [false, true] {
        let mut credentials = it::test_credentials(&format!("nats://{}", gate.addr));
        credentials.nats_bearer = String::new();
        let definition = SupervisorLink::new(
            "compute-stop-before-dial-test",
            Arc::new(NativePlatform::with_root(std::env::temp_dir())),
            credentials,
        )
        .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID)
        .with_compute(ComputeLink {
            relay: RelayCredential::pending(),
        });
        let link = WorkspaceLink::from_definition(definition.clone());
        let supervisor = Supervisor::new_links(&[definition], "test-0.0.0");
        let mut reconnect = supervisor.reconnect.subscribe();
        if link_stops {
            link.shutdown.request();
        } else {
            supervisor.shutdown_handle().request();
        }
        let dialed = tokio::time::timeout(
            Duration::from_secs(2),
            supervisor.dial(&link, &mut reconnect),
        )
        .await
        .expect("a stop already asked for ends the dial");
        assert!(
            matches!(dialed, Err(ConnectionOutcome::CleanShutdown)),
            "link_stops={link_stops}"
        );
    }
}

/// The op-stream wire round trip against a REAL nats-server + real
/// supervisor: OpStart over rpc → OpFrames on the op subject (via the bulk
/// connection) → cumulative + final OpAck on the ack subject → OpQuery.
/// This is the end-to-end proof of the served protocol (invariant #1's
/// delivery half: every byte arrives, digest-verified).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[allow(clippy::too_many_lines)] // one linear wire scenario; splitting would hide the story
async fn op_stream_full_wire_round_trip() {
    use opengeni_agent_platform::NativePlatform;

    let Some(nats_bin) = it::find_nats_server() else {
        eprintln!("SKIP op_stream_full_wire_round_trip: no nats-server on PATH or /nix/store");
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&nats_bin, port);
    let url = format!("nats://127.0.0.1:{port}");
    let client = it::connect_with_retry(&url, Duration::from_secs(5)).await;

    let definition = SupervisorLink::new(
        "op-stream-wire-test",
        Arc::new(NativePlatform::with_root(std::env::temp_dir())),
        it::test_credentials(&url),
    )
    .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID);
    let link = WorkspaceLink::from_definition(definition.clone());
    let op_id = "wire-op-1";
    // Subscription-before-start (protocol invariant).
    let mut op_frames = client
        .subscribe(link.op_subject(op_id))
        .await
        .expect("subscribe op subject");
    let mut events = client
        .subscribe(link.events_subject())
        .await
        .expect("subscribe events");

    let supervisor = Supervisor::new_links(&[definition], "test-0.0.0");
    let shutdown = supervisor.shutdown_handle();
    let run = tokio::spawn(async move { supervisor.run().await });
    assert!(
        it::wait_for_event(&mut events, Duration::from_secs(10), |e| matches!(
            e.event,
            Some(Event::Heartbeat(_))
        ))
        .await,
        "agent online"
    );

    // OpStart{exec} over the rpc subject.
    let start = ControlRequest {
        request_id: op_id.to_string(),
        epoch: 0,
        resource_policy: None,
        op: Some(v1::control_request::Op::OpStart(v1::OpStart {
            op: Some(v1::op_start::Op::Exec(v1::ExecRequest {
                command: vec!["printf over-the-wire".to_string()],
                shell: true,
                ..Default::default()
            })),
            window_bytes: 0,
            deadline_ms: 0,
            origin_id: "session-e2e".to_string(),
            connection_generation: 0,
        })),
    };
    let reply = tokio::time::timeout(
        Duration::from_secs(10),
        client.request(link.rpc_subject(), start.encode_to_vec().into()),
    )
    .await
    .expect("OpStarted within timeout")
    .expect("request ok");
    let started = v1::ControlResponse::decode(reply.payload.as_ref()).expect("decodes");
    match started.result {
        Some(v1::control_response::Result::OpStart(s)) => {
            assert!(s.accepted, "fresh op accepted");
        }
        other => panic!("expected OpStarted, got {other:?} / {:?}", started.error),
    }

    // Collect frames off the op subject until the Exit frame.
    let mut stdout = Vec::new();
    let (exit, exit_seq) = loop {
        let msg = tokio::time::timeout(Duration::from_secs(10), op_frames.next())
            .await
            .expect("frame within timeout")
            .expect("op subject open");
        let frame = v1::OpFrame::decode(msg.payload.as_ref()).expect("frame decodes");
        assert_eq!(frame.op_id, op_id);
        match frame.body {
            Some(v1::op_frame::Body::Data(d)) if d.channel == v1::OpChannel::Stdout as i32 => {
                stdout.extend_from_slice(&d.bytes);
            }
            Some(v1::op_frame::Body::Exit(e)) => {
                break (e, frame.seq);
            }
            _ => {}
        }
    };
    assert_eq!(stdout, b"over-the-wire");
    assert_eq!(exit.exit_code, 0);
    assert_eq!(
        exit.digests.get("stdout").map(String::as_str),
        Some(blake3::hash(b"over-the-wire").to_hex().as_str()),
        "digest proves byte-exact wire assembly"
    );

    // Final cumulative ack on the ack subject (generation 1 = the
    // runner-side initial attachment).
    client
        .publish(
            link.ack_subject(),
            v1::OpAck {
                op_id: op_id.to_string(),
                acked_seq: exit_seq,
                credit_bytes: 1 << 20,
                r#final: true,
                attach_generation: 1,
                detach: false,
            }
            .encode_to_vec()
            .into(),
        )
        .await
        .expect("ack publish");

    // OpQuery answers COMPLETE with the terminal record.
    let query = ControlRequest {
        request_id: "q-wire-1".to_string(),
        epoch: 0,
        resource_policy: None,
        op: Some(v1::control_request::Op::OpQuery(v1::OpQuery {
            op_id: op_id.to_string(),
        })),
    };
    let reply = tokio::time::timeout(
        Duration::from_secs(5),
        client.request(link.rpc_subject(), query.encode_to_vec().into()),
    )
    .await
    .expect("status within timeout")
    .expect("request ok");
    let status = v1::ControlResponse::decode(reply.payload.as_ref()).expect("decodes");
    match status.result {
        Some(v1::control_response::Result::OpStatus(s)) => {
            assert_eq!(s.state, v1::OpState::Complete as i32);
            assert_eq!(s.exit.expect("terminal record").exit_code, 0);
            assert_eq!(s.next_seq, exit_seq + 1);
        }
        other => panic!("expected OpStatus, got {other:?} / {:?}", status.error),
    }

    shutdown.request();
    let _ = tokio::time::timeout(Duration::from_secs(5), run).await;
}

fn renewal_test_bearer(generation: u64, expiry: u64) -> String {
    use base64::Engine as _;
    let claims = serde_json::json!({
        "workspaceId": "test-workspace", "agentId": "test-agent",
        "enrollmentId": "test-agent", "subjectPrefix": "agent.test-workspace.test-agent",
        "credentialGeneration": generation, "exp": expiry,
    });
    format!(
        "oge_{}.test-signature",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(claims.to_string())
    )
}

#[tokio::test]
async fn only_token_renewal_refreshes_credentials_without_retiring_the_link() {
    use opengeni_agent_platform::NativePlatform;
    let mut credentials = it::test_credentials("nats://127.0.0.1:1");
    credentials.nats_bearer = renewal_test_bearer(1, 100);
    let mut definition =
        SupervisorLink::new("renewal", Arc::new(NativePlatform::new()), credentials);
    let relay = RelayCredential::fixed("http://127.0.0.1:9", "old");
    definition.relay_credential = Some(relay.clone());
    let link = WorkspaceLink::from_definition(definition.clone());
    let mut credential_updates = link.nats_bearer.subscribe();
    let mut renewed = definition.clone();
    renewed.credentials.nats_bearer = renewal_test_bearer(1, 200);
    renewed.credentials.relay_token = "new".into();
    assert!(link.refresh_credentials(&renewed));
    // A login refusal waiting on the old bearer must wake even if renewal
    // arrived before it registered its wait; repeated snapshots do not wake.
    credential_updates.changed().await.unwrap();
    assert!(link.refresh_credentials(&renewed));
    assert!(!credential_updates.has_changed().unwrap());
    assert_eq!(*link.nats_bearer.borrow(), renewed.credentials.nats_bearer);
    assert_eq!(relay.current().await.unwrap().token, "new");
    assert!(!link.shutdown.is_requested());

    for candidate in [
        {
            let mut changed = renewed.clone();
            changed.credentials.nats_bearer = renewal_test_bearer(2, 300);
            changed
        },
        {
            let mut changed = renewed.clone();
            changed.credentials.nats_urls = vec!["nats://other.test".into()];
            changed
        },
        {
            let mut changed = renewed.clone();
            changed.credentials.consented_screen_control = true;
            changed
        },
        {
            let mut changed = renewed.clone();
            changed.authentication_state =
                Some(crate::config::AuthenticationState::RenewalRequired);
            changed
        },
        {
            let mut changed = renewed.clone();
            changed.credentials.nats_bearer = "malformed".into();
            changed
        },
    ] {
        assert!(!link.refresh_credentials(&candidate));
    }
    assert_eq!(*link.nats_bearer.borrow(), renewed.credentials.nats_bearer);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[allow(clippy::too_many_lines)] // one live command spanning credential renewal
async fn live_credential_renewal_keeps_the_connection_and_inflight_command() {
    use opengeni_agent_platform::NativePlatform;
    let Some(bin) = it::find_nats_server() else {
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&bin, port);
    let url = format!("nats://127.0.0.1:{port}");
    let client = it::connect_with_retry(&url, Duration::from_secs(5)).await;
    let directory = tempfile::tempdir().unwrap();
    let platform = Arc::new(NativePlatform::with_root(directory.path()));
    let mut credentials = it::test_credentials(&url);
    credentials.nats_bearer = renewal_test_bearer(1, 100);
    let definition = SupervisorLink::new("live-renewal", platform, credentials)
        .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID);
    let link = WorkspaceLink::from_definition(definition.clone());
    let mut events = client.subscribe(link.events_subject()).await.unwrap();
    let mut frames = client
        .subscribe(link.op_subject("renewal-inflight"))
        .await
        .unwrap();
    it::subscriptions_applied(&client).await;
    let supervisor = Supervisor::new_links(std::slice::from_ref(&definition), "test");
    let shutdown = supervisor.shutdown_handle();
    let (updates, rx) = tokio::sync::watch::channel(vec![definition.clone()]);
    let run = tokio::spawn(async move { supervisor.run_with_updates(rx).await });
    assert!(
        it::wait_for_event(&mut events, Duration::from_secs(10), |event| matches!(
            event.event,
            Some(Event::Heartbeat(_))
        ))
        .await
    );
    let request = ControlRequest {
            request_id: "renewal-inflight".into(),
            epoch: 0,
            resource_policy: None,
            op: Some(v1::control_request::Op::OpStart(v1::OpStart {
                op: Some(v1::op_start::Op::Exec(v1::ExecRequest {
                    // Windows runs shell commands through cmd.exe, which has
                    // no `;` separator: there `touch` would get the rest of
                    // the line as file names and the marker never appear.
                    // `printf` is not part of Windows; the cmd.exe builtin
                    // `set /p` prints its prompt without a newline. It ends
                    // with errorlevel 1 when its input is empty, hence the
                    // `exit /b 0`, written right after the text so no space
                    // joins the output.
                    command: vec![if cfg!(windows) {
                        "echo started> renewal-started && ping -n 2 127.0.0.1 > nul && (<nul set /p =renewed& exit /b 0)"
                    } else {
                        "touch renewal-started; sleep 1; printf renewed"
                    }
                    .into()],
                    shell: true,
                    ..Default::default()
                })),
                window_bytes: 1 << 20,
                ..Default::default()
            })),
        };
    let requester = client.clone();
    let subject = link.rpc_subject();
    let pending = tokio::spawn(async move {
        requester
            .request(subject, request.encode_to_vec().into())
            .await
    });
    let deadline = Instant::now() + Duration::from_secs(5);
    while !directory.path().join("renewal-started").exists() {
        assert!(Instant::now() < deadline, "command started");
        tokio::task::yield_now().await;
    }
    let mut renewed = definition;
    renewed.credentials.nats_bearer = renewal_test_bearer(1, 200);
    updates.send(vec![renewed]).unwrap();
    let reply = pending.await.unwrap().unwrap();
    let reply = ControlResponse::decode(reply.payload.as_ref()).unwrap();
    assert!(reply.error.is_none(), "{reply:?}");
    let mut output = Vec::new();
    loop {
        let message = tokio::time::timeout(Duration::from_secs(5), frames.next())
            .await
            .unwrap()
            .unwrap();
        let frame = v1::OpFrame::decode(message.payload.as_ref()).unwrap();
        match frame.body {
            Some(v1::op_frame::Body::Data(data)) => output.extend_from_slice(&data.bytes),
            Some(v1::op_frame::Body::Exit(exit)) => {
                assert_eq!(exit.exit_code, 0);
                break;
            }
            _ => {}
        }
    }
    assert_eq!(output, b"renewed");
    // A refresh must not publish GoingOffline or another Hello. The next
    // heartbeat comes from the original generation, after the update.
    loop {
        let message = tokio::time::timeout(Duration::from_secs(10), events.next())
            .await
            .unwrap()
            .unwrap();
        let event = AgentEvent::decode(message.payload.as_ref()).unwrap();
        assert!(
            !matches!(event.event, Some(Event::GoingOffline(_))),
            "renewal retired the live connection"
        );
        if matches!(event.event, Some(Event::Heartbeat(_))) {
            break;
        }
    }
    shutdown.request();
    tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[test]
fn replacement_reuses_only_the_exact_frame_scope() {
    use opengeni_agent_platform::NativePlatform;

    let directory = tempfile::tempdir().expect("synthetic host directory");
    let platform = Arc::new(NativePlatform::with_root(directory.path()));
    let mut credentials = it::test_credentials("nats://127.0.0.1:1");
    credentials.workspace_id = "example-workspace-a".into();
    credentials.agent_id = "example-agent-a".into();
    let definition = SupervisorLink::new("example-connection-a", platform, credentials)
        .with_api_url("https://example.test")
        .with_connection_instance_id("example-instance-a");
    let original = WorkspaceLink::from_definition(definition.clone());

    let mut refreshed = definition.clone();
    refreshed.credentials.nats_bearer = "example-refreshed-bearer".into();
    let successor = WorkspaceLink::replacing_definition(refreshed, &original);
    assert!(Arc::ptr_eq(&original.bulk_tx, &successor.bulk_tx));
    assert!(Arc::ptr_eq(&original.replies, &successor.replies));
    assert!(!Arc::ptr_eq(&original.epoch, &successor.epoch));
    assert!(!Arc::ptr_eq(&original.uploads, &successor.uploads));

    let mut different_instance = definition.clone();
    different_instance.connection_instance_id = "example-instance-b".into();
    let successor = WorkspaceLink::replacing_definition(different_instance, &original);
    assert!(!Arc::ptr_eq(&original.bulk_tx, &successor.bulk_tx));
    assert!(!Arc::ptr_eq(&original.replies, &successor.replies));

    let mut different_workspace = definition.clone();
    different_workspace.credentials.workspace_id = "example-workspace-b".into();
    let successor = WorkspaceLink::replacing_definition(different_workspace, &original);
    assert!(!Arc::ptr_eq(&original.bulk_tx, &successor.bulk_tx));

    let mut different_agent = definition.clone();
    different_agent.credentials.agent_id = "example-agent-b".into();
    let successor = WorkspaceLink::replacing_definition(different_agent, &original);
    assert!(!Arc::ptr_eq(&original.bulk_tx, &successor.bulk_tx));

    let mut different_origin = definition.clone();
    different_origin.api_url = Some("https://other.example.test".into());
    let successor = WorkspaceLink::replacing_definition(different_origin, &original);
    assert!(!Arc::ptr_eq(&original.bulk_tx, &successor.bulk_tx));

    let mut different_connection = definition;
    different_connection.connection_id = "example-connection-b".into();
    let successor = WorkspaceLink::replacing_definition(different_connection, &original);
    assert!(!Arc::ptr_eq(&original.bulk_tx, &successor.bulk_tx));
}

/// A completed op still owns its original frame sink when local credentials
/// refresh. The replacement link must make that sink publish into the new
/// bulk generation for the same exact process subject.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[allow(clippy::too_many_lines)] // one real transport replacement and replay
async fn credential_refresh_replays_retained_op_on_the_same_subject() {
    use opengeni_agent_platform::NativePlatform;

    let Some(nats_bin) = it::find_nats_server() else {
        eprintln!("SKIP credential_refresh_replays_retained_op: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&nats_bin, port);
    let url = format!("nats://127.0.0.1:{port}");
    let client = it::connect_with_retry(&url, Duration::from_secs(5)).await;
    let directory = tempfile::tempdir().expect("synthetic host directory");
    let platform = Arc::new(NativePlatform::with_root(directory.path()));
    let mut first_creds = it::test_credentials(&url);
    first_creds.workspace_id = "example-workspace-a".into();
    first_creds.agent_id = "example-agent-a".into();
    let mut second_creds = it::test_credentials(&url);
    second_creds.workspace_id = "example-workspace-b".into();
    second_creds.agent_id = "example-agent-b".into();
    let first = SupervisorLink::new("example-connection-a", platform.clone(), first_creds)
        .with_connection_instance_id("example-instance-a");
    let second = SupervisorLink::new("example-connection-b", platform, second_creds)
        .with_connection_instance_id("example-instance-b");
    let first_link = WorkspaceLink::from_definition(first.clone());
    let second_link = WorkspaceLink::from_definition(second.clone());
    let op_id = "example-retained-op";
    let mut frames = client
        .subscribe(first_link.op_subject(op_id))
        .await
        .expect("subscribe before start");
    let mut first_events = client
        .subscribe(first_link.events_subject())
        .await
        .expect("first events");
    let mut second_events = client
        .subscribe(second_link.events_subject())
        .await
        .expect("second events");
    let supervisor = Supervisor::new_links(&[first.clone(), second.clone()], "test-0.0.0");
    let shutdown = supervisor.shutdown_handle();
    let (updates_tx, updates_rx) = tokio::sync::watch::channel(vec![first.clone(), second.clone()]);
    let run = tokio::spawn(async move { supervisor.run_with_updates(updates_rx).await });
    for events in [&mut first_events, &mut second_events] {
        assert!(
            it::wait_for_event(events, Duration::from_secs(10), |event| {
                matches!(event.event, Some(Event::Heartbeat(_)))
            })
            .await,
            "both workspaces become live"
        );
    }

    let start = ControlRequest {
        request_id: op_id.into(),
        epoch: 0,
        resource_policy: None,
        op: Some(v1::control_request::Op::OpStart(v1::OpStart {
            op: Some(v1::op_start::Op::Exec(v1::ExecRequest {
                command: vec!["printf retained-example".into()],
                shell: true,
                ..Default::default()
            })),
            window_bytes: 1 << 20,
            deadline_ms: 0,
            origin_id: "example-session".into(),
            connection_generation: 0,
        })),
    };
    let started = client
        .request(first_link.rpc_subject(), start.encode_to_vec().into())
        .await
        .expect("start request");
    let started = ControlResponse::decode(started.payload.as_ref()).expect("start response");
    assert!(matches!(started.result, Some(v1::control_response::Result::OpStart(s)) if s.accepted));
    let mut initial = Vec::new();
    loop {
        let message = tokio::time::timeout(Duration::from_secs(5), frames.next())
            .await
            .expect("initial frame deadline")
            .expect("initial frame");
        let frame = v1::OpFrame::decode(message.payload.as_ref()).expect("frame decodes");
        match frame.body {
            Some(v1::op_frame::Body::Data(data)) => initial.extend_from_slice(&data.bytes),
            Some(v1::op_frame::Body::Exit(exit)) => {
                assert_eq!(exit.exit_code, 0);
                break;
            }
            _ => {}
        }
    }
    assert_eq!(initial, b"retained-example");

    let mut refreshed = first;
    refreshed.credentials.nats_bearer = "example-refreshed-bearer".into();
    assert_eq!(
        refreshed.connection_instance_id,
        first_link.connection_instance_id
    );
    updates_tx
        .send(vec![refreshed.clone(), second.clone()])
        .expect("credential refresh");
    assert!(
        it::wait_for_event(&mut first_events, Duration::from_secs(10), |event| {
            assert!(
                !matches!(event.event, Some(Event::GoingOffline(_))),
                "replacing the transport must not release its exact runner's claim"
            );
            matches!(&event.event, Some(Event::Heartbeat(heartbeat)) if heartbeat.seq == 1)
        })
        .await,
        "replacement generation becomes live"
    );

    let attach = ControlRequest {
        request_id: "example-attach".into(),
        epoch: 0,
        resource_policy: None,
        op: Some(v1::control_request::Op::OpAttach(v1::OpAttach {
            op_id: op_id.into(),
            from_seq: 0,
            attach_generation: 2,
            window_bytes: 1 << 20,
        })),
    };
    let reply = client
        .request(first_link.rpc_subject(), attach.encode_to_vec().into())
        .await
        .expect("attach request");
    let reply = ControlResponse::decode(reply.payload.as_ref()).expect("attach response");
    assert!(
        matches!(reply.result, Some(v1::control_response::Result::OpStatus(s))
            if s.state == v1::OpState::Complete as i32)
    );
    let mut replayed = Vec::new();
    loop {
        let message = tokio::time::timeout(Duration::from_secs(3), frames.next())
            .await
            .expect("retained replay frame deadline")
            .expect("replayed frame");
        let frame = v1::OpFrame::decode(message.payload.as_ref()).expect("replay decodes");
        match frame.body {
            Some(v1::op_frame::Body::Data(data)) => replayed.extend_from_slice(&data.bytes),
            Some(v1::op_frame::Body::Exit(exit)) => {
                assert_eq!(exit.exit_code, 0);
                break;
            }
            _ => {}
        }
    }
    assert_eq!(replayed, b"retained-example");

    let ping = ControlRequest {
        request_id: "example-other-workspace".into(),
        epoch: 0,
        resource_policy: None,
        op: Some(v1::control_request::Op::Ping(v1::PingRequest {
            nonce: 7,
            ..Default::default()
        })),
    };
    let response = client
        .request(second_link.rpc_subject(), ping.encode_to_vec().into())
        .await
        .expect("other workspace remains live");
    assert!(ControlResponse::decode(response.payload.as_ref())
        .expect("ping response")
        .error
        .is_none());

    // Removing the link ends its authority to inherit the old frame sink.
    // Re-adding the same definition must create a fresh lane while leaving
    // the other workspace's link live.
    updates_tx
        .send(vec![second.clone()])
        .expect("remove first link");
    assert!(
        it::wait_for_event(&mut first_events, Duration::from_secs(5), |event| {
            matches!(event.event, Some(Event::GoingOffline(_)))
        })
        .await,
        "removed generation goes offline"
    );
    updates_tx
        .send(vec![refreshed, second])
        .expect("re-add first link");
    assert!(
        it::wait_for_event(&mut first_events, Duration::from_secs(10), |event| {
            matches!(event.event, Some(Event::Heartbeat(_)))
        })
        .await,
        "re-added generation becomes live"
    );
    let reattach = ControlRequest {
        request_id: "example-reattach".into(),
        epoch: 0,
        resource_policy: None,
        op: Some(v1::control_request::Op::OpAttach(v1::OpAttach {
            op_id: op_id.into(),
            from_seq: 0,
            attach_generation: 3,
            window_bytes: 1 << 20,
        })),
    };
    let reply = client
        .request(first_link.rpc_subject(), reattach.encode_to_vec().into())
        .await
        .expect("reattach request");
    let reply = ControlResponse::decode(reply.payload.as_ref()).expect("reattach response");
    assert!(
        matches!(reply.result, Some(v1::control_response::Result::OpStatus(s))
            if s.state == v1::OpState::Complete as i32)
    );
    assert!(
        tokio::time::timeout(Duration::from_secs(1), frames.next())
            .await
            .is_err(),
        "removed connection must not inherit a retained frame sink"
    );
    shutdown.request();
    tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .expect("supervisor stops")
        .expect("run task")
        .expect("clean stop");
}

/// Real control RPC proof: bounded chunks, exact epoch, private staging,
/// terminal receipt, and lost final acknowledgement replay without frames.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn transactional_write_full_wire_round_trip() {
    transactional_write_wire_round_trip(7).await;
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn machine_transactional_write_full_wire_round_trip() {
    transactional_write_wire_round_trip(0).await;
}

/// The desktop app's switch wins over the enrollment: no consent is
/// reported or used for computer-use input, and no macOS permission state.
#[tokio::test]
async fn screen_control_turned_off_overrides_the_enrollment_consent() {
    use opengeni_agent_platform::NativePlatform;

    let dir = tempfile::tempdir().expect("synthetic directory");
    let mut credentials = it::test_credentials("nats://127.0.0.1:9");
    credentials.consented_screen_control = true;
    let definition = SupervisorLink::new(
        "screen-control-off-test",
        Arc::new(NativePlatform::with_root(dir.path())),
        credentials,
    )
    .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID);
    let link = WorkspaceLink::from_definition(definition.clone());

    let on = Supervisor::new_links(std::slice::from_ref(&definition), "test-0.0.0");
    assert!(on.capabilities(&link).await.consented_screen_control);
    assert!(on.ctx(&link, 1024).consented_screen_control);

    let off = Supervisor::new_links(std::slice::from_ref(&definition), "test-0.0.0")
        .with_screen_control_turned_off();
    let capabilities = off.capabilities(&link).await;
    assert!(!capabilities.consented_screen_control);
    assert!(capabilities.mac_permissions.is_none());
    assert!(!off.ctx(&link, 1024).consented_screen_control);
}

#[cfg(target_os = "linux")]
#[allow(clippy::too_many_lines)] // one linear wire scenario
async fn transactional_write_wire_round_trip(epoch: u32) {
    use opengeni_agent_platform::NativePlatform;
    use v1::{control_request::Op, control_response::Result as ResultBody};

    let Some(nats_bin) = it::find_nats_server() else {
        eprintln!("SKIP transactional_write_full_wire_round_trip: no nats-server");
        return;
    };
    let dir = tempfile::tempdir().expect("synthetic directory");
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&nats_bin, port);
    let url = format!("nats://127.0.0.1:{port}");
    let client = it::connect_with_retry(&url, Duration::from_secs(5)).await;
    // Normal enrollment has no persisted machine epoch. The wire test must
    // exercise that production state, not inject an otherwise unset value.
    let credentials = it::test_credentials(&url);
    assert_eq!(credentials.last_known_epoch, 0);
    let definition = SupervisorLink::new(
        "upload-wire-test",
        Arc::new(NativePlatform::with_root(dir.path())),
        credentials,
    )
    .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID);
    let link = WorkspaceLink::from_definition(definition.clone());
    let mut events = client
        .subscribe(link.events_subject())
        .await
        .expect("events");
    let mut frames = client
        .subscribe(link.op_subject("fsw-wire-test"))
        .await
        .expect("frames");
    let supervisor = Supervisor::new_links(&[definition], "test-0.0.0");
    let capabilities = supervisor.capabilities(&link).await;
    assert!(capabilities.transactional_fs_write);
    assert!(capabilities.transactional_fs_write_machine);
    assert!(capabilities.credential_renew);
    let shutdown = supervisor.shutdown_handle();
    let run = tokio::spawn(async move { supervisor.run().await });
    assert!(
        it::wait_for_event(&mut events, Duration::from_secs(10), |e| matches!(
            e.event,
            Some(Event::Heartbeat(_))
        ))
        .await,
        "agent online"
    );

    let call = |op, epoch| {
        let client = client.clone();
        let subject = link.rpc_subject();
        async move {
            let request = ControlRequest {
                request_id: "fsw-wire-test".into(),
                epoch,
                resource_policy: None,
                op: Some(op),
            };
            let reply = tokio::time::timeout(
                Duration::from_secs(10),
                client.request(subject, request.encode_to_vec().into()),
            )
            .await
            .expect("RPC deadline")
            .expect("RPC reply");
            ControlResponse::decode(reply.payload.as_ref()).expect("decoded reply")
        }
    };
    let bytes = vec![b'x'; 2 * 1024 * 1024 + 11];
    let start = Op::OpStart(v1::OpStart {
        op: Some(v1::op_start::Op::FsWrite(v1::FsWriteBegin {
            path: "document".into(),
            expected_absent: true,
            content_size: Some(bytes.len() as u64),
            content_digest: blake3::hash(&bytes).to_hex().to_string(),
            ..Default::default()
        })),
        ..Default::default()
    });
    assert!(call(start.clone(), epoch).await.error.is_none());
    assert_eq!(
        call(start, epoch + 1)
            .await
            .error
            .expect("epoch fence")
            .code,
        v1::ErrorCode::Fenced as i32
    );
    assert!(!dir.path().join("document").exists());
    for (seq, body) in bytes.chunks(512 * 1024).enumerate() {
        let offset = seq * 512 * 1024;
        let last = offset + body.len() == bytes.len();
        let chunk = Op::WriteChunk(v1::WriteChunk {
            op_id: "fsw-wire-test".into(),
            seq: seq as u64,
            offset: offset as u64,
            bytes: body.to_vec().into(),
            last,
        });
        assert_eq!(
            call(chunk.clone(), epoch + 1)
                .await
                .error
                .expect("stale fence")
                .code,
            v1::ErrorCode::Fenced as i32
        );
        let response = call(chunk.clone(), epoch).await;
        assert!(
            matches!(response.result, Some(ResultBody::WriteChunk(_))),
            "{:?}",
            response.error
        );
        assert!(
            call(chunk, epoch).await.error.is_none(),
            "lost acknowledgement replay"
        );
        if !last {
            assert!(!dir.path().join("document").exists());
        }
    }
    let query = call(
        Op::OpQuery(v1::OpQuery {
            op_id: "fsw-wire-test".into(),
        }),
        epoch,
    )
    .await;
    let Some(ResultBody::OpStatus(status)) = query.result else {
        panic!("query status");
    };
    assert_eq!(status.state, v1::OpState::Complete as i32);
    assert_eq!(status.write_offset, bytes.len() as u64);
    assert_eq!(
        status.exit.expect("receipt").digests["content"],
        blake3::hash(&bytes).to_hex().to_string()
    );
    assert_eq!(
        std::fs::read(dir.path().join("document")).expect("published"),
        bytes
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(50), frames.next())
            .await
            .is_err(),
        "uploads emit no OpFrames"
    );
    shutdown.request();
    tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .expect("shutdown")
        .expect("supervisor")
        .expect("clean run");
}

/// A file fetch over the real transport: started once, it goes on while the
/// agent has no control connection.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_fetch_continues_across_a_reconnect() {
    use crate::transfers::tests::{start, storage, BODY};
    use opengeni_agent_platform::NativePlatform;
    use v1::control_request::Op;
    use v1::control_response::Result as ResultBody;

    let Some(nats_bin) = it::find_nats_server() else {
        eprintln!("SKIP a_file_fetch_continues_across_a_reconnect: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&nats_bin, port);
    let url = format!("nats://127.0.0.1:{port}");
    let client = it::connect_with_retry(&url, Duration::from_secs(5)).await;
    let dir = tempfile::tempdir().expect("workspace");
    let definition = SupervisorLink::new(
        "fetch-wire-test",
        Arc::new(NativePlatform::with_root(dir.path())),
        it::test_credentials(&url),
    )
    .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID);
    let link = WorkspaceLink::from_definition(definition.clone());
    let mut hellos = client
        .subscribe(link.hello_subject())
        .await
        .expect("hellos");
    let supervisor = Supervisor::new_links(&[definition], "test-0.0.0");
    assert!(supervisor.capabilities(&link).await.file_fetch);
    let shutdown = supervisor.shutdown_handle();
    let reconnect = supervisor.reconnect_handle();
    let in_use = supervisor.work_in_progress(Duration::ZERO);
    let run = tokio::spawn(async move { supervisor.run().await });
    let wait = Duration::from_secs(10);
    let connected = tokio::time::timeout(wait, hellos.next()).await;
    assert!(connected.expect("online").is_some());

    // Repeated while the agent is between two connections.
    let call = |op| {
        let request = ControlRequest {
            request_id: "xfer-wire-test".into(),
            op: Some(op),
            ..Default::default()
        };
        let (client, subject) = (client.clone(), link.rpc_subject());
        let answer = async move {
            loop {
                let payload = request.encode_to_vec().into();
                if let Ok(reply) = client.request(subject.clone(), payload).await {
                    return ControlResponse::decode(reply.payload.as_ref()).expect("decoded");
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        async move {
            let response = tokio::time::timeout(wait, answer).await.expect("answer");
            match response.result {
                Some(ResultBody::OpStart(started)) => started.status.expect("status"),
                Some(ResultBody::OpStatus(status)) => status,
                other => panic!("{other:?} {:?}", response.error),
            }
        }
    };
    let query = || {
        call(Op::OpQuery(v1::OpQuery {
            op_id: "xfer-wire-test".into(),
        }))
    };
    let (address, finish) = storage();
    call(start(&address)).await;
    while query().await.transferred_bytes == 0 {}
    assert_eq!(in_use(), 1, "it keeps a sandbox awake");

    reconnect.request();
    let reconnected = tokio::time::timeout(wait, hellos.next()).await;
    assert!(reconnected.expect("online again").is_some());
    assert_eq!(query().await.state(), v1::OpState::Running);
    finish.send(()).expect("storage");
    let ended = loop {
        let status = query().await;
        if status.state() != v1::OpState::Running {
            break status;
        }
    };
    let exit = ended.exit.expect("exit");
    assert_eq!(exit.file_fetch_outcome(), v1::FileFetchOutcome::Created);
    assert_eq!(std::fs::read(dir.path().join("file")).unwrap(), BODY);

    shutdown.request();
    tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .expect("shutdown")
        .expect("supervisor")
        .expect("clean run");
}

#[test]
fn control_receipts_survive_scope_removal_but_never_cross_authority() {
    use opengeni_agent_platform::NativePlatform;
    let directory = tempfile::tempdir().unwrap();
    let definition = SupervisorLink::new(
        "receipt-scope",
        Arc::new(NativePlatform::with_root(directory.path())),
        it::test_credentials("nats://127.0.0.1:1"),
    )
    .with_api_url("https://example.test");
    let supervisor = Supervisor::new_links(std::slice::from_ref(&definition), "test");
    let first = supervisor.retain_reply_scope(WorkspaceLink::from_definition(definition.clone()));
    let retained = first.replies.clone();
    drop(first);
    let readded = supervisor.retain_reply_scope(WorkspaceLink::from_definition(definition.clone()));
    assert!(Arc::ptr_eq(&retained, &readded.replies));
    let other = supervisor.retain_reply_scope(WorkspaceLink::from_definition(
        definition.with_api_url("https://other.example.test"),
    ));
    assert!(!Arc::ptr_eq(&retained, &other.replies));
}

/// Cross-language fixture for the real JWT-expiration probe. No-op in a
/// normal unit run; the runtime integration test owns the isolated broker.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn control_rotation_probe_agent() {
    use opengeni_agent_platform::{DesktopBackend, NativePlatform, PlatformResult};
    use std::sync::atomic::AtomicUsize;

    struct SlowInput {
        executions: AtomicUsize,
        root: std::path::PathBuf,
    }
    #[async_trait::async_trait]
    impl DesktopBackend for SlowInput {
        fn probe(&self) -> Option<v1::Display> {
            None
        }
        async fn capture(&self) -> PlatformResult<opengeni_agent_platform::CapturedFrame> {
            unreachable!("input probe only")
        }
        async fn inject(&self, _: &v1::DesktopInput) -> PlatformResult<()> {
            let number = self.executions.fetch_add(1, Ordering::SeqCst) + 1;
            let wall_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis();
            std::fs::write(
                self.root.join(format!("execution-{number}")),
                wall_ms.to_string(),
            )
            .unwrap();
            tokio::time::sleep(Duration::from_millis(1500)).await;
            Ok(())
        }
    }
    let Ok(url) = std::env::var("OPENGENI_ROTATION_PROBE_NATS") else {
        return;
    };
    let _ = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::INFO)
        .try_init();
    let root = std::path::PathBuf::from(
        std::env::var("OPENGENI_ROTATION_PROBE_ROOT").expect("probe root"),
    );
    let input = Arc::new(SlowInput {
        executions: AtomicUsize::new(0),
        root: root.clone(),
    });
    let mut credentials = it::test_credentials(&url);
    if let Ok(bearer) = std::env::var("OPENGENI_ROTATION_PROBE_BEARER") {
        credentials.nats_bearer = bearer;
    }
    credentials.consented_screen_control = true;
    let definition = SupervisorLink::new(
        "rotation-probe",
        Arc::new(NativePlatform::with_root(&root).with_desktop(input)),
        credentials,
    )
    .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID);
    let supervisor =
        Supervisor::new_links(&[definition], "test-0.0.0").with_spool_root(root.join("spool"));
    let shutdown = supervisor.shutdown_handle();
    let run = tokio::spawn(async move { supervisor.run().await });
    let deadline = Instant::now() + Duration::from_secs(150);
    while !root.join("stop").exists() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    shutdown.request();
    tokio::time::timeout(Duration::from_secs(10), run)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

/// The first non-idempotent move commits, but nobody receives its reply.
/// Restart the actual broker, replace the enrollment transport credentials,
/// and retrieve the original reply: executing again would return NOT_FOUND.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[allow(clippy::too_many_lines)]
async fn control_reply_survives_broker_restart_and_credential_replacement() {
    use opengeni_agent_platform::{DesktopBackend, NativePlatform, PlatformResult};
    use std::sync::atomic::AtomicUsize;

    struct PendingInput {
        executions: AtomicUsize,
        started: Notify,
        release: tokio::sync::watch::Receiver<bool>,
    }
    #[async_trait::async_trait]
    impl DesktopBackend for PendingInput {
        fn probe(&self) -> Option<v1::Display> {
            None
        }
        async fn capture(&self) -> PlatformResult<opengeni_agent_platform::CapturedFrame> {
            unreachable!("synthetic input only")
        }
        async fn inject(&self, _: &v1::DesktopInput) -> PlatformResult<()> {
            self.executions.fetch_add(1, Ordering::SeqCst);
            self.started.notify_one();
            let mut release = self.release.clone();
            release.wait_for(|released| *released).await.unwrap();
            Ok(())
        }
    }

    let Some(bin) = it::find_nats_server() else {
        eprintln!("SKIP control reply recovery: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let mut server = it::NatsServerGuard::spawn(&bin, port);
    let url = format!("nats://127.0.0.1:{port}");
    let client = it::connect_with_retry(&url, Duration::from_secs(5)).await;
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("source");
    let destination = directory.path().join("destination");
    std::fs::write(&source, b"exactly once").unwrap();
    let (release_input, release) = tokio::sync::watch::channel(false);
    let input = Arc::new(PendingInput {
        executions: AtomicUsize::new(0),
        started: Notify::new(),
        release,
    });
    let mut credentials = it::test_credentials(&url);
    credentials.consented_screen_control = true;
    let definition = SupervisorLink::new(
        "reply-recovery-test",
        Arc::new(NativePlatform::with_root(directory.path()).with_desktop(input.clone())),
        credentials,
    )
    .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID);
    let link = WorkspaceLink::from_definition(definition.clone());
    let mut events = client.subscribe(link.events_subject()).await.unwrap();
    let supervisor = Supervisor::new_links(std::slice::from_ref(&definition), "test-0.0.0");
    let shutdown = supervisor.shutdown_handle();
    let (updates_tx, updates_rx) = tokio::sync::watch::channel(vec![definition.clone()]);
    let run = tokio::spawn(async move { supervisor.run_with_updates(updates_rx).await });
    assert!(
        it::wait_for_event(&mut events, Duration::from_secs(10), |event| {
            matches!(event.event, Some(Event::Heartbeat(_)))
        })
        .await
    );

    let ping = ControlRequest {
        request_id: "probe".into(),
        op: Some(v1::control_request::Op::Ping(v1::PingRequest {
            nonce: 0,
            control_replay_window_ms: 120_000,
        })),
        ..Default::default()
    };
    let probe = client
        .request(link.rpc_subject(), ping.encode_to_vec().into())
        .await
        .unwrap();
    assert_eq!(
        probe
            .headers
            .as_ref()
            .unwrap()
            .get("Opengeni-Control-Replay")
            .unwrap()
            .as_str(),
        "2"
    );
    let Some(v1::control_response::Result::Ping(lease)) =
        ControlResponse::decode(probe.payload.as_ref())
            .unwrap()
            .result
    else {
        panic!("lease response")
    };
    let delivery = format!(
        "{}.replay.{}",
        link.rpc_subject(),
        lease.control_replay_tokens[0]
    );
    let request = ControlRequest {
        request_id: "move-once".into(),
        op: Some(v1::control_request::Op::FsMove(v1::FsMoveRequest {
            run_as: String::new(),
            from: source.to_string_lossy().into_owned(),
            to: destination.to_string_lossy().into_owned(),
            overwrite: false,
        })),
        ..Default::default()
    };
    client
        .publish_with_reply(
            delivery.clone(),
            "_INBOX.abandoned",
            request.encode_to_vec().into(),
        )
        .await
        .unwrap();
    client.flush().await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !destination.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the original request executed");

    // Refusals must reply, not leave a machine looking online while every
    // caller waits for its transport timeout. None licenses fresh execution.
    let mut short_ping = ping.clone();
    let Some(v1::control_request::Op::Ping(short)) = &mut short_ping.op else {
        unreachable!()
    };
    short.control_replay_window_ms = 1;
    let short_reply = client
        .request(link.rpc_subject(), short_ping.encode_to_vec().into())
        .await
        .unwrap();
    let Some(v1::control_response::Result::Ping(short_lease)) =
        ControlResponse::decode(short_reply.payload).unwrap().result
    else {
        panic!("short lease response")
    };
    tokio::time::sleep(Duration::from_millis(20)).await;
    let mut changed = request.clone();
    changed.request_id = "changed-request".into();
    for (target, payload, failure) in [
        (
            format!(
                "{}.replay.{}",
                link.rpc_subject(),
                short_lease.control_replay_tokens[0]
            ),
            request.encode_to_vec(),
            "control_delivery_expired",
        ),
        (
            format!(
                "{}.replay.9999999999999.{}",
                link.rpc_subject(),
                uuid::Uuid::new_v4()
            ),
            request.encode_to_vec(),
            "control_delivery_expired",
        ),
        (
            delivery.clone(),
            changed.encode_to_vec(),
            "control_delivery_conflict",
        ),
    ] {
        let refusal = tokio::time::timeout(
            Duration::from_secs(1),
            client.request(target, payload.into()),
        )
        .await
        .expect("rejection must reply promptly")
        .unwrap();
        let error = ControlResponse::decode(refusal.payload)
            .unwrap()
            .error
            .unwrap();
        assert_eq!(error.code, v1::ErrorCode::Protocol as i32);
        assert!(!error.retryable);
        assert_eq!(error.detail["failure_code"], failure);
        assert_eq!(error.detail["outcome_unknown"], "true");
    }

    let probe = client
        .request(link.rpc_subject(), ping.encode_to_vec().into())
        .await
        .unwrap();
    let Some(v1::control_response::Result::Ping(lease)) =
        ControlResponse::decode(probe.payload.as_ref())
            .unwrap()
            .result
    else {
        panic!("lease response")
    };
    let input_delivery = format!(
        "{}.replay.{}",
        link.rpc_subject(),
        lease.control_replay_tokens[0]
    );
    let input_request = ControlRequest {
        request_id: "input-once".into(),
        op: Some(v1::control_request::Op::DesktopInput(
            v1::DesktopInputRequest::default(),
        )),
        ..Default::default()
    };
    client
        .publish_with_reply(
            input_delivery.clone(),
            "_INBOX.abandoned",
            input_request.encode_to_vec().into(),
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), input.started.notified())
        .await
        .expect("input accepted before disconnect");

    server.stop();
    // Let the actual supervisor observe loss before bringing the broker back.
    tokio::time::sleep(Duration::from_millis(100)).await;
    server = it::NatsServerGuard::spawn(&bin, port);
    let recovered = it::connect_with_retry(&url, Duration::from_secs(5)).await;
    let mut refreshed = definition;
    refreshed.credentials.nats_bearer = "refreshed-synthetic-bearer".into();
    updates_tx.send(vec![refreshed]).unwrap();
    let reply = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            match recovered
                .request(delivery.clone(), request.encode_to_vec().into())
                .await
            {
                Ok(reply) => break reply,
                Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        }
    })
    .await
    .expect("retained reply after resubscription");
    let response = ControlResponse::decode(reply.payload).unwrap();
    assert!(
        response.error.is_none(),
        "must not repeat the move: {response:?}"
    );
    assert!(matches!(
        response.result,
        Some(v1::control_response::Result::FsMove(_))
    ));
    assert_eq!(std::fs::read(destination).unwrap(), b"exactly once");
    assert!(!source.exists());
    // Resend while the original non-idempotent input is STILL executing.
    // Both requests must join the same pending result across generations.
    let first = recovered.request(input_delivery.clone(), input_request.encode_to_vec().into());
    let second = recovered.request(input_delivery, input_request.encode_to_vec().into());
    let recover_input = async { tokio::join!(first, second) };
    tokio::pin!(recover_input);
    assert!(
        tokio::time::timeout(Duration::from_millis(50), &mut recover_input)
            .await
            .is_err()
    );
    assert_eq!(input.executions.load(Ordering::SeqCst), 1);
    release_input.send(true).unwrap();
    let (first, second) = tokio::time::timeout(Duration::from_secs(5), recover_input)
        .await
        .unwrap();
    for reply in [first.unwrap(), second.unwrap()] {
        let response = ControlResponse::decode(reply.payload).unwrap();
        assert!(response.error.is_none(), "{response:?}");
        assert!(matches!(
            response.result,
            Some(v1::control_response::Result::DesktopInput(_))
        ));
    }
    assert_eq!(input.executions.load(Ordering::SeqCst), 1);
    shutdown.request();
    tokio::time::timeout(Duration::from_secs(10), run)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    drop(server);
}

/// Role of a re-executed test process in the in-place update handover test.
#[cfg(unix)]
const HANDOVER_ROLE_ENV: &str = "OPENGENI_TEST_HANDOVER_ROLE";
#[cfg(unix)]
const HANDOVER_CHILD_TEST: &str = "supervisor::tests::handover_exec_child";

#[cfg(unix)]
fn handover_test_supervisor(
    directory: &std::path::Path,
    url: &str,
    instance: &str,
) -> (
    Arc<Supervisor<opengeni_agent_platform::NativePlatform>>,
    Arc<opengeni_agent_platform::NativePlatform>,
) {
    use opengeni_agent_platform::NativePlatform;
    let platform = Arc::new(NativePlatform::with_root(directory));
    let definition =
        SupervisorLink::new("handover-test", platform.clone(), it::test_credentials(url))
            .with_connection_instance_id(instance);
    let supervisor = Supervisor::new_links(&[definition], "test-0.0.0")
        .with_spool_root(directory.join("spool"))
        .with_update_handover(directory.join("handover.json"), instance);
    (Arc::new(supervisor), platform)
}

#[cfg(unix)]
#[tokio::test]
async fn update_handover_rechecks_cleanup_after_the_initial_seal() {
    let directory = tempfile::tempdir().unwrap();
    let (supervisor, platform) = handover_test_supervisor(
        directory.path(),
        "nats://127.0.0.1:1",
        TEST_CONNECTION_INSTANCE_ID,
    );
    let work = supervisor.update_drain.reserve_work(None).unwrap();
    work.mark_handover();
    assert_eq!(
        supervisor.update_drain.reserve_update("update"),
        UpdateReservation::Started
    );
    assert!(supervisor.update_drain.seal_update_with_handover("update"));
    work.require_settlement();
    let failure = work.mark_unsettled("synthetic cleanup during download");
    let handover = supervisor.handover.as_ref().unwrap();
    assert_eq!(
        hand_over_for_update(
            &supervisor.engine,
            handover,
            platform.as_ref(),
            &supervisor.frame_lanes,
            "test-0.0.0",
            &supervisor.update_drain,
            "update",
        )
        .await,
        Err("update_cleanup_unconfirmed")
    );
    assert!(!directory.path().join("handover.json").exists());
    assert!(!handover.is_pending());
    failure.resolve();
    let retry = hand_over_for_update(
        &supervisor.engine,
        handover,
        platform.as_ref(),
        &supervisor.frame_lanes,
        "test-0.0.0",
        &supervisor.update_drain,
        "update",
    );
    tokio::pin!(retry);
    assert!(tokio::time::timeout(Duration::from_millis(50), &mut retry)
        .await
        .is_err());
    assert!(!handover.is_pending());
    drop(work);
    tokio::time::timeout(Duration::from_secs(5), retry)
        .await
        .unwrap()
        .unwrap();
    assert!(handover.is_pending());
}

/// The agent side of [`a_running_command_continues_across_an_in_place_exec`]:
/// the predecessor serves, hands its running command over, and `exec`s
/// this same test binary as its successor, which continues it. A no-op in
/// an ordinary test run.
#[cfg(unix)]
#[test]
fn handover_exec_child() {
    let Ok(role) = std::env::var(HANDOVER_ROLE_ENV) else {
        return;
    };
    let directory = std::path::PathBuf::from(std::env::var("OPENGENI_TEST_HANDOVER_DIR").unwrap());
    let url = std::env::var("OPENGENI_TEST_HANDOVER_NATS").unwrap();
    let inherited = (role == "successor").then(|| {
        assert!(
            crate::handover::inherit_from_env().unwrap(),
            "a handover is inherited"
        );
        crate::handover::take_inherited().expect("inherited manifest")
    });
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let handover = runtime.block_on(async move {
        let instance = inherited
            .as_ref()
            .map_or(TEST_CONNECTION_INSTANCE_ID.to_string(), |manifest| {
                manifest.connection_instance_id.clone()
            });
        assert_eq!(instance, TEST_CONNECTION_INSTANCE_ID);
        let (supervisor, platform) = handover_test_supervisor(&directory, &url, &instance);
        if let Some(manifest) = inherited {
            assert_eq!(manifest.ops.len(), 1, "one running command handed over");
            supervisor.restore_lost_markers(manifest.lost_markers);
            assert_eq!(manifest.reply_leases.len(), 1, "unused tokens handed over");
            supervisor.restore_reply_leases(manifest.reply_leases);
            supervisor.adopt_handed_over(&platform, manifest.ops);
            let owned = supervisor.update_drain.snapshot().unwrap();
            assert_eq!(
                owned.routed, 1,
                "the adopted command owns a drain reservation"
            );
            assert_eq!(
                owned.handover, 1,
                "the adopted running command remains transferable"
            );
            std::fs::write(
                directory.join("successor-online"),
                std::process::id().to_string(),
            )
            .unwrap();
        }
        let runner = supervisor.clone();
        let run = tokio::spawn(async move { runner.run().await });
        if role == "predecessor" {
            while !directory.join("hand-over-now").exists() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            assert_eq!(
                supervisor.update_drain.reserve_update("fixture-update"),
                UpdateReservation::Started
            );
            hand_over_for_update(
                &supervisor.engine,
                supervisor.handover.as_ref().unwrap(),
                platform.as_ref(),
                &supervisor.frame_lanes,
                "test-0.0.0",
                &supervisor.update_drain,
                "fixture-update",
            )
            .await
            .expect("running command handed over");
            supervisor.shutdown.request_update();
        } else {
            // Never outlive an abandoned test.
            let deadline = Instant::now() + Duration::from_secs(120);
            while !directory.join("stop").exists() && Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            supervisor.shutdown.request();
        }
        run.await.unwrap().unwrap();
        supervisor.take_pending_handover()
    });
    drop(runtime);
    if let Some(handover) = handover {
        use std::os::unix::process::CommandExt as _;
        for exec in &handover.execs {
            exec.prepare_exec().unwrap();
        }
        let error = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                HANDOVER_CHILD_TEST,
                "--exact",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(HANDOVER_ROLE_ENV, "successor")
            .env(crate::handover::HANDOVER_ENV, &handover.env_value)
            .exec();
        panic!("exec failed: {error}");
    }
}

/// A test agent process, killed if the test fails before it stops.
#[cfg(unix)]
struct KillOnDrop(std::process::Child);

#[cfg(unix)]
impl Drop for KillOnDrop {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[cfg(unix)]
async fn next_frame(frames: &mut async_nats::Subscriber) -> v1::OpFrame {
    let message = tokio::time::timeout(Duration::from_secs(20), frames.next())
        .await
        .expect("frame within timeout")
        .expect("op subject open");
    v1::OpFrame::decode(message.payload.as_ref()).unwrap()
}

/// An in-place agent update keeps a running command: the agent process
/// `exec`s its successor image, which continues the same command (same
/// PID, same pipes), on the same op subject, with a byte-exact stream and
/// its real exit code. The server sees a reconnect, not a machine going
/// offline.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[allow(clippy::too_many_lines)] // one linear cross-exec scenario
async fn a_running_command_continues_across_an_in_place_exec() {
    use opengeni_agent_platform::NativePlatform;

    let Some(nats_bin) = it::find_nats_server() else {
        eprintln!("SKIP a_running_command_continues_across_an_in_place_exec: no nats-server");
        return;
    };
    let port = it::free_local_port();
    let _server = it::NatsServerGuard::spawn(&nats_bin, port);
    let url = format!("nats://127.0.0.1:{port}");
    let client = it::connect_with_retry(&url, Duration::from_secs(5)).await;
    let directory = tempfile::tempdir().unwrap();
    let link = WorkspaceLink::from_definition(
        SupervisorLink::new(
            "handover-test",
            Arc::new(NativePlatform::with_root(directory.path())),
            it::test_credentials(&url),
        )
        .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID),
    );
    let op_id = "handover-op-1";
    let mut op_frames = client.subscribe(link.op_subject(op_id)).await.unwrap();
    let mut events = client.subscribe(link.events_subject()).await.unwrap();

    let mut agent = KillOnDrop(
        std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                HANDOVER_CHILD_TEST,
                "--exact",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(HANDOVER_ROLE_ENV, "predecessor")
            .env("OPENGENI_TEST_HANDOVER_DIR", directory.path())
            .env("OPENGENI_TEST_HANDOVER_NATS", &url)
            .spawn()
            .unwrap(),
    );
    assert!(
        it::wait_for_event(&mut events, Duration::from_secs(15), |e| matches!(
            e.event,
            Some(Event::Heartbeat(_))
        ))
        .await,
        "predecessor online"
    );

    let go = directory.path().join("go");
    let start = ControlRequest {
            request_id: op_id.to_string(),
            epoch: 0,
            resource_policy: None,
            op: Some(v1::control_request::Op::OpStart(v1::OpStart {
                op: Some(v1::op_start::Op::Exec(v1::ExecRequest {
                    command: vec![
                        "echo before; while [ ! -e \"$GO\" ]; do sleep 0.05; done; echo after >&2; echo after; exit 7"
                            .to_string(),
                    ],
                    shell: true,
                    env: [("GO".to_string(), go.display().to_string())].into(),
                    ..Default::default()
                })),
                window_bytes: 0,
                deadline_ms: 0,
                origin_id: "session-handover".to_string(),
                connection_generation: 0,
            })),
        };
    let reply = tokio::time::timeout(
        Duration::from_secs(10),
        client.request(link.rpc_subject(), start.encode_to_vec().into()),
    )
    .await
    .unwrap()
    .unwrap();
    let started = v1::ControlResponse::decode(reply.payload.as_ref()).unwrap();
    assert!(
        matches!(started.result, Some(v1::control_response::Result::OpStart(ref s)) if s.accepted),
        "{started:?}"
    );

    let mut stdout = Vec::new();
    let mut frames = std::collections::BTreeMap::new();
    // The command is mid-run when the update hands it over.
    loop {
        let frame = next_frame(&mut op_frames).await;
        if let Some(v1::op_frame::Body::Data(data)) = &frame.body {
            if data.channel == v1::OpChannel::Stdout as i32 {
                stdout.extend_from_slice(&data.bytes);
            }
        }
        frames.insert(frame.seq, frame);
        if stdout == b"before\n" {
            break;
        }
    }
    // Opengeni prefetches delivery tokens from the predecessor and uses
    // one of them before the update.
    let replay_ping = |request_id: &str| ControlRequest {
        request_id: request_id.into(),
        op: Some(v1::control_request::Op::Ping(v1::PingRequest {
            nonce: 0,
            control_replay_window_ms: 0,
        })),
        ..Default::default()
    };
    let lease_request = ControlRequest {
        request_id: "handover-lease".into(),
        op: Some(v1::control_request::Op::Ping(v1::PingRequest {
            nonce: 0,
            control_replay_window_ms: 240_000,
        })),
        ..Default::default()
    };
    let leased = tokio::time::timeout(
        Duration::from_secs(10),
        client.request(link.rpc_subject(), lease_request.encode_to_vec().into()),
    )
    .await
    .unwrap()
    .unwrap();
    let Some(v1::control_response::Result::Ping(lease)) =
        ControlResponse::decode(leased.payload.as_ref())
            .unwrap()
            .result
    else {
        panic!("lease response")
    };
    let delivery = |token: &str| format!("{}.replay.{token}", link.rpc_subject());
    let used = delivery(&lease.control_replay_tokens[0]);
    let before = replay_ping("used-before-update").encode_to_vec();
    let reply = tokio::time::timeout(
        Duration::from_secs(10),
        client.request(used.clone(), before.clone().into()),
    )
    .await
    .unwrap()
    .unwrap();
    let reply = ControlResponse::decode(reply.payload.as_ref()).unwrap();
    assert!(reply.error.is_none(), "{reply:?}");
    std::fs::write(directory.path().join("hand-over-now"), b"").unwrap();
    let online = directory.path().join("successor-online");
    let deadline = Instant::now() + Duration::from_secs(30);
    while !online.exists() {
        assert!(Instant::now() < deadline, "successor never came online");
        assert!(
            agent.0.try_wait().unwrap().is_none(),
            "agent process exited"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(
        std::fs::read_to_string(&online).unwrap(),
        agent.0.id().to_string(),
        "the successor is the same process, replaced in place"
    );
    // Everything the predecessor published has arrived by now; none of
    // it may announce the machine going offline.
    while let Ok(Some(message)) =
        tokio::time::timeout(Duration::from_millis(300), events.next()).await
    {
        let event = AgentEvent::decode(message.payload.as_ref()).unwrap();
        assert!(
            !matches!(event.event, Some(Event::GoingOffline(_))),
            "a handover is a reconnect, not going offline"
        );
    }
    assert!(
        it::wait_for_event(&mut events, Duration::from_secs(15), |e| {
            assert!(!matches!(e.event, Some(Event::GoingOffline(_))));
            matches!(e.event, Some(Event::Heartbeat(_)))
        })
        .await,
        "successor online"
    );
    // The successor admits a token the predecessor issued and no
    // delivery used, so a call right after the update just works...
    let reply = tokio::time::timeout(
        Duration::from_secs(10),
        client.request(
            delivery(&lease.control_replay_tokens[1]),
            replay_ping("first-after-update").encode_to_vec().into(),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    let reply = ControlResponse::decode(reply.payload.as_ref()).unwrap();
    assert!(
        reply.error.is_none(),
        "a carried token is admitted: {reply:?}"
    );
    // ...while one the predecessor admitted stays refused: only that
    // image knew whether its delivery ran.
    let reply = tokio::time::timeout(Duration::from_secs(10), client.request(used, before.into()))
        .await
        .unwrap()
        .unwrap();
    let reply = ControlResponse::decode(reply.payload.as_ref()).unwrap();
    assert_eq!(
        reply
            .error
            .as_ref()
            .and_then(|error| error.detail.get("failure_code"))
            .map(String::as_str),
        Some("control_delivery_expired"),
        "{reply:?}"
    );
    // As after any reconnect, the server re-attaches the op; the
    // continued job replays what it retained (seq-idempotent).
    let attach = ControlRequest {
        request_id: "handover-attach".into(),
        epoch: 0,
        resource_policy: None,
        op: Some(v1::control_request::Op::OpAttach(v1::OpAttach {
            op_id: op_id.into(),
            from_seq: 0,
            attach_generation: 2,
            window_bytes: 1 << 20,
        })),
    };
    let reply = tokio::time::timeout(
        Duration::from_secs(10),
        client.request(link.rpc_subject(), attach.encode_to_vec().into()),
    )
    .await
    .unwrap()
    .unwrap();
    let attached = ControlResponse::decode(reply.payload.as_ref()).unwrap();
    assert!(attached.error.is_none(), "{attached:?}");
    std::fs::write(&go, b"").unwrap();

    let (exit, exit_seq) = loop {
        let frame = next_frame(&mut op_frames).await;
        let seq = frame.seq;
        let exit = match &frame.body {
            Some(v1::op_frame::Body::Exit(exit)) => Some(exit.clone()),
            _ => None,
        };
        if let Some(previous) = frames.get(&seq) {
            assert_eq!(previous, &frame, "a replayed frame is identical");
        }
        frames.insert(seq, frame);
        if let Some(exit) = exit {
            break (exit, seq);
        }
    };
    let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
    for frame in frames.values() {
        if let Some(v1::op_frame::Body::Data(data)) = &frame.body {
            if data.channel == v1::OpChannel::Stdout as i32 {
                stdout.extend_from_slice(&data.bytes);
            } else {
                stderr.extend_from_slice(&data.bytes);
            }
        }
    }
    assert_eq!(stdout, b"before\nafter\n");
    assert_eq!(stderr, b"after\n");
    assert_eq!(exit.exit_code, 7, "the command's own exit status: {exit:?}");
    assert_eq!(
        exit.digests.get("stdout").map(String::as_str),
        Some(blake3::hash(b"before\nafter\n").to_hex().as_str()),
        "the digest spans both process images"
    );
    let seqs: Vec<u64> = frames.keys().copied().collect();
    let expected: Vec<u64> = (seqs[0]..=exit_seq).collect();
    assert_eq!(seqs, expected, "one contiguous stream across the update");

    client
        .publish(
            link.ack_subject(),
            v1::OpAck {
                op_id: op_id.to_string(),
                acked_seq: exit_seq,
                credit_bytes: 1 << 20,
                r#final: true,
                attach_generation: 2,
                detach: false,
            }
            .encode_to_vec()
            .into(),
        )
        .await
        .unwrap();
    std::fs::write(directory.path().join("stop"), b"").unwrap();
    let deadline = Instant::now() + Duration::from_secs(15);
    let status = loop {
        if let Some(status) = agent.0.try_wait().unwrap() {
            break status;
        }
        assert!(Instant::now() < deadline, "successor did not stop");
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert!(status.success(), "successor exited cleanly: {status:?}");
}

/// Test-only integration helpers (a throwaway local nats-server + event
/// waiting), kept out of the unit tests above so they stay pure.
mod it {
    use std::path::{Path, PathBuf};
    use std::process::{Child, Command, Stdio};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use futures::StreamExt as _;
    use opengeni_agent_proto::v1::AgentEvent;
    use prost::Message as _;

    use crate::config::StoredCredentials;

    /// Locates a `nats-server` binary on `$PATH`, else scans `/nix/store`
    /// (this project's dev/CI hosts are NixOS). `None` → the caller skips,
    /// except where `OPENGENI_AGENT_REQUIRE_NATS=1` (CI's Linux leg): there
    /// a missing server fails the test.
    pub fn find_nats_server() -> Option<PathBuf> {
        let found = search_nats_server();
        assert!(
            found.is_some() || std::env::var("OPENGENI_AGENT_REQUIRE_NATS").as_deref() != Ok("1"),
            "OPENGENI_AGENT_REQUIRE_NATS=1 but no nats-server is on PATH or in /nix/store"
        );
        found
    }

    fn search_nats_server() -> Option<PathBuf> {
        if let Some(path) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&path) {
                let candidate = dir.join(format!("nats-server{}", std::env::consts::EXE_SUFFIX));
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        for entry in std::fs::read_dir("/nix/store").ok()?.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.contains("nats-server") && !name.ends_with(".drv") {
                let candidate = entry.path().join("bin").join("nats-server");
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        None
    }

    /// A free localhost TCP port (bind `:0`, read it back).
    pub fn free_local_port() -> u16 {
        std::net::TcpListener::bind("127.0.0.1:0")
            .expect("bind ephemeral port")
            .local_addr()
            .expect("local addr")
            .port()
    }

    /// A listener that passes the connections it is allowed through to a
    /// real server and holds the rest open in silence, like a server that
    /// accepts a socket and never sends `INFO`.
    pub struct SilentGate {
        pub addr: std::net::SocketAddr,
        accepted: tokio::sync::mpsc::UnboundedReceiver<()>,
        forwards: Arc<Mutex<usize>>,
        /// Counts freezes; a connection passed before one stops passing bytes.
        freezes: tokio::sync::watch::Sender<u32>,
        task: tokio::task::JoinHandle<()>,
    }

    impl SilentGate {
        pub async fn start(upstream: String) -> Self {
            Self::start_with(upstream, false).await
        }

        /// Refuses the connections it is not allowed to pass with the
        /// authorization error a host gives a link it does not serve.
        pub async fn refusing(upstream: String) -> Self {
            Self::start_with(upstream, true).await
        }

        async fn start_with(upstream: String, refuse: bool) -> Self {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                .await
                .expect("bind gate");
            let addr = listener.local_addr().expect("gate address");
            let (tell, accepted) = tokio::sync::mpsc::unbounded_channel();
            let forwards = Arc::new(Mutex::new(0_usize));
            let allowed = forwards.clone();
            let (freezes, frozen) = tokio::sync::watch::channel(0_u32);
            let task = tokio::spawn(async move {
                while let Ok((mut socket, _)) = listener.accept().await {
                    let forward = {
                        let mut left = allowed.lock().expect("gate forwards");
                        left.checked_sub(1).map(|rest| *left = rest).is_some()
                    };
                    let _ = tell.send(());
                    let upstream = upstream.clone();
                    let mut frozen = frozen.clone();
                    frozen.mark_unchanged();
                    tokio::spawn(async move {
                        if forward {
                            if let Ok(mut server) = tokio::net::TcpStream::connect(upstream).await {
                                tokio::select! {
                                    _ = tokio::io::copy_bidirectional(&mut socket, &mut server) => {}
                                    Ok(()) = frozen.changed() => std::future::pending().await,
                                }
                            }
                        } else if refuse {
                            use tokio::io::{AsyncReadExt, AsyncWriteExt};
                            let _ = socket
                                    .write_all(
                                        b"INFO {\"server_id\":\"refusing-host\",\"version\":\"2.10.0\",\"proto\":1,\"max_payload\":1048576}\r\n",
                                    )
                                    .await;
                            let mut connect = [0_u8; 4096];
                            let _ = socket.read(&mut connect).await;
                            let _ = socket
                                .write_all(b"-ERR 'Authorization Violation'\r\n")
                                .await;
                            let _ = socket.shutdown().await;
                        } else {
                            let _ = tokio::io::copy(&mut socket, &mut tokio::io::sink()).await;
                        }
                    });
                }
            });
            Self {
                addr,
                accepted,
                forwards,
                freezes,
                task,
            }
        }

        /// Stops passing bytes on the connections open now, without closing
        /// them, like a network that drops everything.
        pub fn freeze(&self) {
            self.freezes.send_modify(|count| *count += 1);
        }

        /// Lets the next `n` connections through to the server.
        pub fn forward(&self, n: usize) {
            *self.forwards.lock().expect("gate forwards") += n;
        }

        /// Waits for the next connection without a deadline, for a test on
        /// virtual time.
        pub async fn next(&mut self) {
            self.accepted.recv().await.expect("gate open");
        }

        /// Waits, within five seconds, for the next connection.
        pub async fn accepted(&mut self) {
            tokio::time::timeout(Duration::from_secs(5), self.accepted.recv())
                .await
                .expect("a dial in time")
                .expect("gate open");
        }
    }

    impl Drop for SilentGate {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    /// A no-auth `nats-server` child, killed on drop.
    pub struct NatsServerGuard(Child);

    impl NatsServerGuard {
        pub fn spawn_authenticated(bin: &Path, port: u16, monitor_port: u16) -> Self {
            Self(
                Command::new(bin)
                    .args([
                        "-a",
                        "127.0.0.1",
                        "-p",
                        &port.to_string(),
                        "-m",
                        &monitor_port.to_string(),
                        "--auth",
                        "accepted-test-token",
                    ])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .expect("spawn authenticated nats-server"),
            )
        }
        pub fn spawn(bin: &Path, port: u16) -> Self {
            let child = Command::new(bin)
                .args(["-a", "127.0.0.1", "-p", &port.to_string()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("spawn nats-server");
            Self(child)
        }

        pub fn stop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }

        /// A server whose credential-lifetime subject is an ordinary one, so
        /// a test client can answer it and choose when sockets are swapped.
        /// It picks its own port, so two tests never share one server and
        /// each other's lifetimes. Returns that port too.
        pub async fn spawn_answering_user_info(bin: &Path, directory: &Path) -> (Self, u16) {
            let config = directory.join("nats.conf");
            std::fs::write(&config, "listen: 127.0.0.1:-1\nno_system_account: true\n")
                .expect("write nats config");
            let server = Self(
                Command::new(bin)
                    .arg("-c")
                    .arg(&config)
                    .arg("--ports_file_dir")
                    .arg(directory)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .expect("spawn nats-server"),
            );
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                if let Some(port) = listening_port(directory) {
                    return (server, port);
                }
                assert!(Instant::now() < deadline, "nats-server named no port");
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
    }

    impl Drop for NatsServerGuard {
        fn drop(&mut self) {
            self.stop();
        }
    }

    /// The port in the `*.ports` file a server wrote to `directory`, once it
    /// is there and complete: `{"nats":["nats://127.0.0.1:43083"]}`.
    fn listening_port(directory: &Path) -> Option<u16> {
        let file = std::fs::read_dir(directory)
            .expect("read server directory")
            .map(|entry| entry.expect("server directory entry").path())
            .find(|path| path.extension().is_some_and(|kind| kind == "ports"))?;
        let ports: serde_json::Value = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
        ports["nats"][0].as_str()?.rsplit(':').next()?.parse().ok()
    }

    /// Gives a refusal already on its way time to reach the agent.
    pub async fn settled() {
        tokio::time::sleep(Duration::from_millis(300)).await;
    }

    /// Connects, retrying until the just-spawned server is ready.
    pub async fn connect_with_retry(url: &str, timeout: Duration) -> async_nats::Client {
        let deadline = Instant::now() + timeout;
        loop {
            match async_nats::connect(url).await {
                Ok(client) => return client,
                Err(e) if Instant::now() < deadline => {
                    let _ = e;
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                Err(e) => panic!("could not connect to test nats-server: {e}"),
            }
        }
    }

    /// Returns once the server applies every subscription `client` made
    /// before this call. `flush` only writes them to the socket, and the
    /// server reads each connection on its own, so a message another
    /// connection publishes right after `flush` can be routed first and
    /// dropped. The server handles one connection's operations in order
    /// and answers a PING after them.
    pub async fn subscriptions_applied(client: &async_nats::Client) {
        tokio::time::timeout(Duration::from_secs(5), client.round_trip())
            .await
            .expect("server answer in time")
            .expect("connection open");
    }

    /// The next `Hello` on a hello subject, within ten seconds.
    pub async fn next_hello(
        hellos: &mut async_nats::Subscriber,
    ) -> opengeni_agent_proto::v1::Hello {
        let message = tokio::time::timeout(Duration::from_secs(10), hellos.next())
            .await
            .expect("a hello in time")
            .expect("hello subscription open");
        opengeni_agent_proto::v1::Hello::decode(message.payload.as_ref()).expect("hello")
    }

    /// Fails if a `Hello` arrives on a hello subject within `quiet`.
    pub async fn assert_no_hello(
        hellos: &mut async_nats::Subscriber,
        quiet: Duration,
        while_: &str,
    ) {
        if let Ok(message) = tokio::time::timeout(quiet, hellos.next()).await {
            panic!("a hello arrived while {while_}: {message:?}");
        }
    }

    /// Sends one control request and decodes its answer, within five
    /// seconds. An agent says hello before it subscribes to its RPC
    /// subject, so a request sent right after a hello may find no one
    /// yet: that is retried until the deadline.
    pub async fn ask(
        client: &async_nats::Client,
        subject: String,
        request: opengeni_agent_proto::v1::ControlRequest,
    ) -> opengeni_agent_proto::v1::ControlResponse {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let reply = loop {
            let sent = tokio::time::timeout_at(
                deadline,
                client.request(subject.clone(), request.encode_to_vec().into()),
            )
            .await
            .expect("an answer in time");
            match sent {
                Ok(reply) => break reply,
                Err(error)
                    if error.kind() == async_nats::RequestErrorKind::NoResponders
                        && tokio::time::Instant::now() < deadline =>
                {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Err(error) => panic!("request: {error}"),
            }
        };
        opengeni_agent_proto::v1::ControlResponse::decode(reply.payload.as_ref()).expect("response")
    }

    /// Waits until an `AgentEvent` matching `pred` arrives, or `timeout` elapses.
    pub async fn wait_for_event(
        sub: &mut async_nats::Subscriber,
        timeout: Duration,
        pred: impl Fn(&AgentEvent) -> bool,
    ) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return false;
            }
            match tokio::time::timeout(remaining, sub.next()).await {
                Ok(Some(msg)) => {
                    if AgentEvent::decode(msg.payload.as_ref()).is_ok_and(|e| pred(&e)) {
                        return true;
                    }
                }
                Ok(None) | Err(_) => return false,
            }
        }
    }

    /// Throwaway credentials pointing at the local server.
    pub fn test_credentials(url: &str) -> StoredCredentials {
        StoredCredentials {
            agent_id: "hx-test-agent".to_string(),
            workspace_id: "hx-test-ws".to_string(),
            nats_bearer: "test-bearer".to_string(),
            nats_urls: vec![url.to_string()],
            relay_url: "http://127.0.0.1:9".to_string(),
            relay_token: String::new(),
            update_pubkey: String::new(),
            control_verification_keys: Vec::new(),
            consented_whole_machine: true,
            consented_screen_control: false,
            update_channel: "stable".to_string(),
            resume_token: String::new(),
            last_known_epoch: 0,
        }
    }
}
