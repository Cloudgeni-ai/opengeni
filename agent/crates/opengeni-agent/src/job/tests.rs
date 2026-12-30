use std::collections::BTreeMap;

use opengeni_agent_platform::spawn_contained;
use tokio::sync::oneshot;
use tokio::time::timeout;

use super::*;

/// Timeout for awaited events in real-time tests. Paused-clock tests use
/// [`PAUSED_WAIT`]: auto-advance would jump a small virtual timeout past a
/// pending REAL event (child I/O, SIGCHLD), so they need a huge virtual
/// budget that the pump's own timers walk through while the real event
/// lands. The budget buys REAL time proportional to the wakeup count
/// (virtual budget / 5s ticker steps × per-wakeup cost), so it is sized
/// generously: ~500k wakeups ≈ seconds of real margin even under a fully
/// loaded parallel test run.
const WAIT: Duration = Duration::from_secs(10);
const PAUSED_WAIT: Duration = Duration::from_secs(30 * 24 * 3600);
const PRODUCER_POLL: Duration = Duration::from_millis(5);
const PRODUCER_STABLE_FOR: Duration = Duration::from_millis(150);

struct JobBuilder {
    script: String,
    stdin: Vec<u8>,
    retention: RetentionConfig,
    deadline_after: Option<Duration>,
    config: JobConfig,
    wait: Duration,
    exit_payload_bytes: Option<usize>,
}

fn job(script: &str) -> JobBuilder {
    JobBuilder {
        script: script.to_string(),
        stdin: Vec::new(),
        retention: RetentionConfig::default(),
        deadline_after: None,
        config: JobConfig::default(),
        wait: WAIT,
        exit_payload_bytes: None,
    }
}

impl JobBuilder {
    fn stdin(mut self, bytes: &[u8]) -> Self {
        self.stdin = bytes.to_vec();
        self
    }

    fn frame_bytes(mut self, n: usize) -> Self {
        self.config.max_frame_bytes = n;
        self
    }

    fn retention(mut self, retention: RetentionConfig) -> Self {
        self.retention = retention;
        self
    }

    fn deadline_after(mut self, after: Duration) -> Self {
        self.deadline_after = Some(after);
        self
    }

    /// Use the huge virtual await budget (see [`PAUSED_WAIT`]).
    fn paused(mut self) -> Self {
        self.wait = PAUSED_WAIT;
        self
    }

    /// Encode Exit frames as a fixed blob of this size (drives the
    /// exit-cannot-be-retained path deterministically).
    fn exit_payload(mut self, bytes: usize) -> Self {
        self.exit_payload_bytes = Some(bytes);
        self
    }

    fn start(self) -> TestJob {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut cmd = tokio::process::Command::new("/bin/sh");
        cmd.arg("-c").arg(&self.script);
        cmd.current_dir(dir.path());
        let child = spawn_contained(cmd, None).expect("spawn test child");

        let (cmd_tx, cmd_rx) = mpsc::channel(64);
        let (frame_tx, frame_rx) = mpsc::unbounded_channel();
        let (exit_tx, exit_rx) = oneshot::channel();
        let exit_payload_bytes = self.exit_payload_bytes;
        let hooks = JobHooks::new(
            move |frame| {
                let _ = frame_tx.send(frame);
                Delivery::Taken
            },
            move |exit| match exit_payload_bytes {
                Some(n) => vec![0xEE; n],
                None => format!("{exit:?}").into_bytes(),
            },
            move |exit_seq, exit: &JobExit| {
                let _ = exit_tx.send((exit_seq, exit.clone()));
            },
        );
        let watermark = Arc::new(AtomicU64::new(0));
        let heard = Arc::new(OpHeard::default());
        let collection_failure = Arc::new(OnceLock::new());
        let params = JobParams {
            child,
            stdin: self.stdin,
            retention: self.retention,
            spool_budget: Arc::new(GlobalSpoolBudget::unlimited()),
            memory_budget: Arc::new(GlobalMemoryBudget::unlimited()),
            spool_dir: dir.path().join("spool"),
            deadline: self.deadline_after.map(|after| Instant::now() + after),
            config: self.config,
            watermark: watermark.clone(),
            heard: heard.clone(),
            collection_failure: collection_failure.clone(),
        };
        let task = tokio::spawn(run_job(params, cmd_rx, hooks));
        TestJob {
            commands: Some(cmd_tx),
            frames: frame_rx,
            exit: Some(exit_rx),
            task,
            dir,
            wait: self.wait,
            watermark,
            heard,
            collection_failure,
        }
    }
}

struct TestJob {
    commands: Option<mpsc::Sender<JobCommand>>,
    frames: mpsc::UnboundedReceiver<Frame>,
    exit: Option<oneshot::Receiver<(Option<u64>, JobExit)>>,
    task: tokio::task::JoinHandle<JobEnd>,
    dir: tempfile::TempDir,
    wait: Duration,
    watermark: Arc<AtomicU64>,
    heard: Arc<OpHeard>,
    collection_failure: Arc<OnceLock<JobFailure>>,
}

impl TestJob {
    async fn send(&self, cmd: JobCommand) {
        self.commands
            .as_ref()
            .expect("commands still held")
            .send(cmd)
            .await
            .expect("pump alive");
    }

    async fn attach(&self, generation: u64, from_seq: u64, window_bytes: u64) {
        self.send(JobCommand::Attach {
            generation,
            from_seq,
            window_bytes,
        })
        .await;
    }

    async fn ack(&self, generation: u64, acked_seq: u64, credit_bytes: u64) {
        self.send(JobCommand::Ack {
            generation,
            acked_seq,
            credit_bytes,
            final_ack: false,
        })
        .await;
    }

    async fn final_ack(&self, generation: u64, acked_seq: u64, credit_bytes: u64) {
        self.send(JobCommand::Ack {
            generation,
            acked_seq,
            credit_bytes,
            final_ack: true,
        })
        .await;
    }

    /// Waits until the pump has applied every command queued before this
    /// receipt. Used to release a child only after its attach is live.
    async fn barrier(&self) {
        let completed = Arc::new(Notify::new());
        self.send(JobCommand::Barrier {
            completed: completed.clone(),
        })
        .await;
        timeout(self.wait, completed.notified())
            .await
            .expect("pump reaches the test barrier");
    }

    async fn wait_for_watermark_at_least(&self, target: u64) -> u64 {
        timeout(self.wait, async {
            loop {
                let current = self.watermark.load(Ordering::Relaxed);
                if current >= target {
                    return current;
                }
                tokio::time::sleep(PRODUCER_POLL).await;
            }
        })
        .await
        .expect("pump reaches the expected watermark")
    }

    async fn next_frame(&mut self) -> Frame {
        timeout(self.wait, self.frames.recv())
            .await
            .expect("frame within the await budget")
            .expect("frame channel open")
    }

    /// Asserts NOTHING is emitted for `quiet` (real-time tests only).
    async fn no_frame_for(&mut self, quiet: Duration) {
        if let Ok(frame) = timeout(quiet, self.frames.recv()).await {
            panic!("expected emission silence, got {frame:?}");
        }
    }

    async fn collect_until_exit(&mut self) -> Vec<Frame> {
        let mut frames = Vec::new();
        loop {
            let frame = self.next_frame().await;
            let done = frame.body.is_exit();
            frames.push(frame);
            if done {
                return frames;
            }
        }
    }

    async fn wait_exit(&mut self) -> (Option<u64>, JobExit) {
        timeout(self.wait, self.exit.take().expect("exit awaited once"))
            .await
            .expect("exit within the await budget")
            .expect("exit hook fired")
    }

    async fn join(self) {
        timeout(self.wait, self.task)
            .await
            .expect("task ends within the await budget")
            .expect("pump task must not panic");
    }
}

/// A fixed-size producer with no per-frame child processes. The two files
/// bracket each stdout write: once `started == completed + 1` remains
/// stable, the shell is parked inside that write rather than merely slow
/// between repeated `fork+exec` calls.
fn blocking_producer_script(frame_bytes: usize) -> String {
    format!(
        "payload=$(printf '%{frame_bytes}s' ''); \
             while [ ! -f producer.go ]; do :; done; \
             i=0; while [ $i -lt 200 ]; do \
               printf '%s\\n' \"$i\" >> producer-started.txt; \
               printf '%s' \"$payload\"; \
               printf '%s\\n' \"$i\" >> producer-completed.txt; \
               i=$((i+1)); \
             done"
    )
}

/// The read size for tests that need a window filled exactly. The shell may put
/// one payload in the pipe in several writes (macOS does), and a read
/// returns what is there so far. Reads of a size that divides those writes are
/// always full. Larger ones can come up short, and then the next full read no
/// longer fits what is left of the window: it is held back, and the window is
/// never filled.
const EVEN_READ: usize = 512;

/// Collects frames until they fill a window of `window` bytes.
async fn collect_window(job: &mut TestJob, window: u64) -> Vec<Frame> {
    let mut frames = Vec::new();
    // One limit for all of them: progress frames keep coming when data does not.
    let filled = timeout(job.wait, async {
        while data_total(&frames) < window {
            frames.push(job.next_frame().await);
        }
    })
    .await;
    assert!(
        filled.is_ok(),
        "{} of {window} bytes arrived",
        data_total(&frames)
    );
    frames
}

fn producer_counts(job: &TestJob) -> (usize, usize) {
    let lines = |name: &str| {
        std::fs::read_to_string(job.dir.path().join(name))
            .map_or(0, |source| source.lines().count())
    };
    (
        lines("producer-started.txt"),
        lines("producer-completed.txt"),
    )
}

fn release_producer(job: &TestJob) {
    std::fs::write(job.dir.path().join("producer.go"), b"go")
        .expect("release producer after attach barrier");
}

/// Waits for a stable in-write producer witness while simultaneously
/// asserting that the pump's read watermark remains pinned. Requiring at
/// least three completed writes proves post-gate bytes are already queued
/// in the pipe, so a broken read gate has runnable work independent of the
/// producer's scheduling rate.
async fn wait_for_parked_producer(job: &TestJob, expected_watermark: u64) -> usize {
    timeout(job.wait, async {
        let mut stable: Option<((usize, usize), Instant)> = None;
        loop {
            assert_eq!(
                job.watermark.load(Ordering::Relaxed),
                expected_watermark,
                "the pump read past its closed gate"
            );
            let counts = producer_counts(job);
            if counts.1 >= 3 && counts.0 == counts.1 + 1 {
                match stable {
                    Some((candidate, since))
                        if candidate == counts && since.elapsed() >= PRODUCER_STABLE_FOR =>
                    {
                        return counts.1;
                    }
                    Some((candidate, _)) if candidate == counts => {}
                    _ => stable = Some((counts, Instant::now())),
                }
            } else {
                stable = None;
            }
            tokio::time::sleep(PRODUCER_POLL).await;
        }
    })
    .await
    .expect("producer parks in stdout write while the read gate is closed")
}

/// Orders frames by seq, asserting duplicate seqs (replay overlap) carry
/// identical bodies, and concatenates one channel's Data payloads.
fn reassemble(frames: &[Frame], channel: Channel) -> Vec<u8> {
    let mut by_seq: BTreeMap<u64, &Frame> = BTreeMap::new();
    for frame in frames {
        if let Some(previous) = by_seq.insert(frame.seq, frame) {
            assert_eq!(
                previous, frame,
                "replayed frame must be byte-identical to the original"
            );
        }
    }
    let mut bytes = Vec::new();
    for frame in by_seq.values() {
        if let FrameBody::Data {
            channel: c,
            bytes: b,
        } = &frame.body
        {
            if *c == channel {
                bytes.extend_from_slice(b);
            }
        }
    }
    bytes
}

/// Asserts the deduped seqs run consecutively from 1 (uniform gap
/// detection: every frame kind consumes exactly one seq).
fn assert_consecutive_from_one(frames: &[Frame]) {
    let mut seqs: Vec<u64> = frames.iter().map(|f| f.seq).collect();
    seqs.sort_unstable();
    seqs.dedup();
    let expected: Vec<u64> = (1..=u64::try_from(seqs.len()).expect("fits")).collect();
    assert_eq!(seqs, expected, "seqs must be consecutive from 1");
}

fn data_total(frames: &[Frame]) -> u64 {
    let mut by_seq: BTreeMap<u64, u64> = BTreeMap::new();
    for frame in frames {
        if let FrameBody::Data { bytes, .. } = &frame.body {
            by_seq.insert(frame.seq, u64::try_from(bytes.len()).expect("fits"));
        }
    }
    by_seq.values().sum()
}

#[tokio::test]
async fn happy_path_streams_both_channels_with_exact_digests() {
    let mut job = job("printf hello; printf oops >&2; exit 3").start();
    job.attach(1, 0, 1 << 20).await;

    let frames = job.collect_until_exit().await;
    assert_eq!(reassemble(&frames, Channel::Stdout), b"hello");
    assert_eq!(reassemble(&frames, Channel::Stderr), b"oops");
    assert_consecutive_from_one(&frames);

    let (exit_seq, exit) = job.wait_exit().await;
    assert_eq!(exit.outcome, JobOutcome::Exited { exit_code: 3 });
    assert_eq!(exit.stdout.total_bytes, 5);
    assert_eq!(exit.stdout.digest, blake3::hash(b"hello"));
    assert_eq!(exit.stderr.total_bytes, 4);
    assert_eq!(exit.stderr.digest, blake3::hash(b"oops"));
    assert_eq!(
        exit_seq,
        Some(frames.last().expect("exit frame").seq),
        "lifecycle exit_seq matches the emitted Exit frame"
    );

    job.final_ack(1, exit_seq.unwrap(), 1 << 20).await;
    job.join().await;
}

#[tokio::test]
async fn stdin_is_delivered_and_closed() {
    let mut job = job("cat").stdin(b"stdin-bytes").start();
    job.attach(1, 0, 1 << 20).await;

    let frames = job.collect_until_exit().await;
    assert_eq!(reassemble(&frames, Channel::Stdout), b"stdin-bytes");

    let (exit_seq, exit) = job.wait_exit().await;
    assert_eq!(exit.outcome, JobOutcome::Exited { exit_code: 0 });
    assert_eq!(exit.stdout.digest, blake3::hash(b"stdin-bytes"));
    job.final_ack(1, exit_seq.unwrap(), 1 << 20).await;
    job.join().await;
}

/// A job is heard when it starts and whenever its child writes output.
/// The progress frames it appends while silent do not count.
#[tokio::test]
async fn a_job_is_heard_when_it_writes_output_and_silent_otherwise() {
    let mut builder = job("sleep 3; printf late; sleep 30");
    builder.config.progress_interval = Duration::from_millis(50);
    let mut job = builder.start();
    assert!(
        job.heard.silent_for(Instant::now()) < Duration::from_secs(1),
        "a job is heard when it starts"
    );

    // Silent but ticking: the pump appends progress frames meanwhile.
    job.wait_for_watermark_at_least(3).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let quiet = job.heard.silent_for(Instant::now());
    assert!(
        quiet >= Duration::from_millis(500),
        "progress frames are not output: silent for {quiet:?}"
    );

    timeout(WAIT, async {
        while job.heard.silent_for(Instant::now()) >= Duration::from_millis(500) {
            tokio::time::sleep(PRODUCER_POLL).await;
        }
    })
    .await
    .expect("the late output is heard");
    job.send(JobCommand::Cancel).await;
    let _ = job.wait_exit().await;
}

#[test]
fn a_fresh_stamp_is_heard_now_and_never_runs_backwards() {
    let heard = OpHeard::default();
    let now = Instant::now();
    assert!(heard.silent_for(now) < Duration::from_secs(1));
    let later = now + Duration::from_secs(700);
    assert!(heard.silent_for(later) >= Duration::from_secs(699));
    heard.after_base_ms.store(5_000, Ordering::Relaxed);
    heard.touch();
    assert_eq!(
        heard.after_base_ms.load(Ordering::Relaxed),
        5_000,
        "a stale touch never moves the stamp back"
    );
    assert_eq!(
        heard.silent_for(heard.base),
        Duration::ZERO,
        "a stamp ahead of now is silent for zero"
    );
}

#[tokio::test]
async fn detached_run_retains_all_emits_nothing_and_replays_post_exit() {
    let mut job = job("printf payload").start();

    // The whole run happens with no consumer attached.
    let (exit_seq, exit) = job.wait_exit().await;
    assert_eq!(exit.outcome, JobOutcome::Exited { exit_code: 0 });
    assert_eq!(exit_seq, Some(2), "data seq 1, exit seq 2");
    assert_eq!(
        job.watermark.load(Ordering::Relaxed),
        2,
        "the shared watermark mirrors the high seq for OpStatus.next_seq"
    );
    job.no_frame_for(Duration::from_millis(150)).await;

    // A late consumer collects the completed op by attach + replay.
    job.attach(1, 0, 1 << 20).await;
    let first = job.collect_until_exit().await;
    assert_eq!(reassemble(&first, Channel::Stdout), b"payload");
    assert_eq!(first.last().expect("exit").seq, 2);

    // An equal-generation re-attach (redelivered OpAttach) replays
    // idempotently.
    job.attach(1, 0, 1 << 20).await;
    let second = job.collect_until_exit().await;
    assert_eq!(first, second, "equal-generation replay is identical");

    job.final_ack(1, 2, 1 << 20).await;
    job.join().await;
}

#[tokio::test]
async fn detach_and_reattach_mid_stream_reassembles_byte_exact() {
    let expected: Vec<u8> = (0..2000)
        .flat_map(|i| format!("{i:0100}").into_bytes())
        .collect();
    let mut job = job("i=0; while [ $i -lt 2000 ]; do printf '%0100d' $i; i=$((i+1)); done")
        .frame_bytes(4096)
        .start();

    job.attach(1, 0, 16 * 1024).await;
    let mut frames = Vec::new();
    let mut acked = 0u64;

    // Consume + cumulatively ack until mid-stream, then vanish.
    while data_total(&frames) < 50_000 {
        let frame = job.next_frame().await;
        acked = frame.seq;
        job.ack(1, acked, 16 * 1024).await;
        frames.push(frame);
    }
    job.send(JobCommand::Detach { completed: None }).await;

    // Reconnect as the next consumer generation from the ack floor; the
    // window between our last ack and the detach replays (dedup-checked).
    job.attach(2, acked, 16 * 1024).await;
    loop {
        let frame = job.next_frame().await;
        let done = frame.body.is_exit();
        acked = frame.seq;
        job.ack(2, acked, 16 * 1024).await;
        frames.push(frame);
        if done {
            break;
        }
    }

    let stdout = reassemble(&frames, Channel::Stdout);
    assert_eq!(stdout.len(), expected.len());
    assert_eq!(stdout, expected, "byte-exact across detach/attach");
    let (exit_seq, exit) = job.wait_exit().await;
    assert_eq!(exit.stdout.total_bytes, 200_000);
    assert_eq!(exit.stdout.digest, blake3::hash(&expected));
    assert_eq!(exit.stdout.digest, blake3::hash(&stdout));

    job.final_ack(2, exit_seq.unwrap(), 16 * 1024).await;
    job.join().await;
}

#[tokio::test]
async fn lost_ack_is_healed_by_a_repeated_cumulative_ack() {
    let mut job = job("i=0; while [ $i -lt 8 ]; do head -c 1024 /dev/zero; i=$((i+1)); done")
        .frame_bytes(1024)
        .start();
    job.attach(1, 0, 2048).await;

    // Two frames fill the window; the server's first ack is "lost".
    let mut frames = vec![job.next_frame().await, job.next_frame().await];
    assert_eq!(data_total(&frames), 2048);
    job.no_frame_for(Duration::from_millis(200)).await;

    // The server re-emits its cumulative ack (ruling M1) — flow resumes
    // with no other stimulus.
    job.ack(1, 2, 2048).await;
    frames.push(job.next_frame().await);
    // From here, ack-per-frame keeps the window open through the queued
    // remainder and the Exit frame.
    loop {
        let last = frames.last().expect("nonempty");
        if last.body.is_exit() {
            break;
        }
        job.ack(1, last.seq, 2048).await;
        frames.push(job.next_frame().await);
    }

    let zeros = vec![0u8; 8192];
    assert_eq!(reassemble(&frames, Channel::Stdout), zeros);
    let (exit_seq, exit) = job.wait_exit().await;
    assert_eq!(exit.stdout.digest, blake3::hash(&zeros));
    job.final_ack(1, exit_seq.unwrap(), 2048).await;
    job.join().await;
}

#[tokio::test]
async fn exhausted_window_throttles_the_child_end_to_end() {
    let script = blocking_producer_script(4096);
    let mut job = job(&script).frame_bytes(EVEN_READ).start();

    job.attach(1, 0, 8192).await;
    // Apply the attach before releasing the producer so detached reads
    // cannot race this gate witness.
    job.barrier().await;
    release_producer(&job);
    let mut frames = collect_window(&mut job, 8192).await;
    assert_eq!(data_total(&frames), 8192, "exactly one window was emitted");
    let sent = frames.last().expect("frames").seq;
    assert_eq!(sent, 16, "every read was full");

    // There is no overshoot here: the full frames exactly exhaust the
    // allowance. Wait for the pump-owned witness before asserting the
    // closed-gate value rather than sampling it opportunistically.
    assert_eq!(
        job.wait_for_watermark_at_least(sent).await,
        sent,
        "the allowance gate must close at the exhausted window"
    );

    // The stable started/completed difference proves the shell is parked
    // inside stdout write(2). Requiring already-queued post-gate writes
    // avoids assumptions about host pipe size or fork throughput.
    let parked_at = wait_for_parked_producer(&job, sent).await;
    assert!(
        parked_at < 200,
        "producer must be parked before completing: {parked_at}"
    );

    // Credit returns: the child un-blocks and finishes all 200 writes.
    job.ack(1, sent, 1 << 20).await;
    loop {
        let frame = job.next_frame().await;
        let done = frame.body.is_exit();
        job.ack(1, frame.seq, 1 << 20).await;
        frames.push(frame);
        if done {
            break;
        }
    }
    let spaces = vec![b' '; 200 * 4096];
    assert_eq!(reassemble(&frames, Channel::Stdout), spaces);
    let (exit_seq, exit) = job.wait_exit().await;
    assert_eq!(exit.outcome, JobOutcome::Exited { exit_code: 0 });
    assert_eq!(exit.stdout.total_bytes, 819_200);
    assert_eq!(exit.stdout.digest, blake3::hash(&spaces));
    assert_eq!(producer_counts(&job), (200, 200));
    job.final_ack(1, exit_seq.unwrap(), 1 << 20).await;
    job.join().await;
}

#[tokio::test]
async fn throttled_pump_still_services_cancel_and_ack_releases_queued_exit() {
    let mut job = job("while :; do head -c 4096 /dev/zero; done")
        .frame_bytes(4096)
        .start();
    job.attach(1, 0, 4096).await;

    let first = job.next_frame().await;
    assert_eq!(data_total(std::slice::from_ref(&first)), 4096);
    job.no_frame_for(Duration::from_millis(200)).await;

    // The mailbox must stay serviced while reads are gated shut.
    job.send(JobCommand::Cancel).await;
    let (exit_seq, exit) = job.wait_exit().await;
    assert_eq!(exit.outcome, JobOutcome::Cancelled);
    let exit_seq = exit_seq.expect("exit frame retained");

    // The window is still exhausted, so the post-kill drain and the Exit
    // frame are retained-unsent; the next ack replays them in order.
    let mut frames = vec![first];
    job.ack(1, 1, 1 << 20).await;
    frames.extend(job.collect_until_exit().await);
    assert_eq!(frames.last().expect("exit").seq, exit_seq);
    assert_consecutive_from_one(&frames);

    job.final_ack(1, exit_seq, 1 << 20).await;
    job.join().await;
}

#[tokio::test(start_paused = true)]
async fn progress_frames_flow_while_the_data_window_is_exhausted() {
    // 4 KiB fills the window exactly; the child then stays alive quietly.
    let mut job = job("head -c 4096 /dev/zero; sleep 300")
        .frame_bytes(4096)
        .paused()
        .start();
    job.attach(1, 0, 4096).await;

    // Under a paused clock, ticks may interleave before/around the real
    // child output — accumulate until the full 4096 data bytes arrived.
    let mut last_seq = 0;
    let mut data_bytes = 0usize;
    while data_bytes < 4096 {
        let frame = job.next_frame().await;
        last_seq = frame.seq;
        match &frame.body {
            FrameBody::Data { bytes, .. } => data_bytes += bytes.len(),
            body => assert_eq!(*body, FrameBody::Progress),
        }
    }
    assert_eq!(data_bytes, 4096);

    // The window is now exhausted (4096 unacked = window). Data cannot
    // move, but Progress keeps flowing — the M1 healing channel.
    for _ in 0..2 {
        let frame = job.next_frame().await;
        assert_eq!(
            frame.body,
            FrameBody::Progress,
            "credit-free progress must flow while throttled"
        );
        assert_eq!(frame.seq, last_seq + 1, "progress consumes a seq");
        last_seq = frame.seq;
    }

    job.send(JobCommand::Cancel).await;
    let (exit_seq, exit) = job.wait_exit().await;
    assert_eq!(exit.outcome, JobOutcome::Cancelled);
    assert_eq!(exit.stdout.total_bytes, 4096);
    job.final_ack(1, exit_seq.expect("retained"), 1 << 20).await;
    job.join().await;
}

#[tokio::test(start_paused = true)]
async fn deadline_kills_the_child_and_exits_timed_out() {
    let mut job = job("sleep 60")
        .deadline_after(Duration::from_secs(2))
        .paused()
        .start();
    job.attach(1, 0, 1 << 20).await;

    let (exit_seq, exit) = job.wait_exit().await;
    assert_eq!(exit.outcome, JobOutcome::TimedOut);
    assert!(
        exit.duration_ms >= 2000,
        "the deadline is absolute: {}ms",
        exit.duration_ms
    );
    let frames = job.collect_until_exit().await;
    assert_eq!(frames.last().map(|f| f.seq), exit_seq);
    job.final_ack(1, exit_seq.expect("retained"), 1 << 20).await;
    job.join().await;
}

#[tokio::test(start_paused = true)]
async fn cancel_kills_the_child_and_exits_cancelled() {
    let mut job = job("sleep 60").paused().start();
    job.attach(1, 0, 1 << 20).await;
    job.send(JobCommand::Cancel).await;

    let (exit_seq, exit) = job.wait_exit().await;
    assert_eq!(exit.outcome, JobOutcome::Cancelled);
    let frames = job.collect_until_exit().await;
    assert_eq!(frames.last().map(|f| f.seq), exit_seq);
    job.final_ack(1, exit_seq.expect("retained"), 1 << 20).await;
    job.join().await;
}

#[tokio::test]
async fn stale_generation_acks_and_attaches_are_ignored_end_to_end() {
    let mut job = job("while :; do head -c 4096 /dev/zero; done")
        .frame_bytes(4096)
        .start();

    // The current consumer is generation 2 with a one-frame window.
    job.attach(2, 0, 4096).await;
    let first = job.next_frame().await;
    assert_eq!(first.seq, 1);
    job.no_frame_for(Duration::from_millis(150)).await;

    // A zombie generation-1 consumer acks with a huge grant: STRICT
    // fencing refuses it wholesale (design-review ruling 2026-07-10) —
    // no credit, no retention-floor movement, no catch-up. The pump
    // stays throttled.
    job.ack(1, 1, 1 << 20).await;
    job.no_frame_for(Duration::from_millis(250)).await;

    // A zombie re-attach is refused: no replay burst.
    job.attach(1, 0, 1 << 20).await;
    job.no_frame_for(Duration::from_millis(250)).await;

    // THE LOSS-PROOF PIN: the zombie ack moved NO retention floor — a
    // current-generation re-attach from 0 replays frame 1 byte-intact.
    job.attach(2, 0, 4096).await;
    let replayed = job.next_frame().await;
    assert_eq!(replayed.seq, 1, "zombie ack freed nothing; frame 1 replays");
    assert_eq!(replayed, first, "replay is byte-identical");
    job.no_frame_for(Duration::from_millis(150)).await; // window full again

    // The current generation's ack resumes the flow.
    job.ack(2, 1, 1 << 20).await;
    let resumed = job.next_frame().await;
    assert_eq!(resumed.seq, 2, "live flow resumed for the owning consumer");

    job.send(JobCommand::Cancel).await;
    let (exit_seq, exit) = job.wait_exit().await;
    assert_eq!(exit.outcome, JobOutcome::Cancelled);
    job.final_ack(2, exit_seq.expect("retained"), 1 << 20).await;
    job.join().await;
}

#[tokio::test]
async fn attach_replay_respects_the_window_and_resumes_on_credit() {
    // Run to completion fully detached: retention holds data seqs 1..=10
    // (1 KiB each) plus the Exit frame at seq 11.
    let mut job = job("i=0; while [ $i -lt 10 ]; do head -c 1024 /dev/zero; i=$((i+1)); done")
        .frame_bytes(1024)
        .start();
    let (exit_seq, _) = job.wait_exit().await;
    assert_eq!(exit_seq, Some(11));

    // A 3 KiB window admits exactly three replay frames; the pending-send
    // cursor holds the rest without buffering.
    job.attach(1, 0, 3 * 1024).await;
    for expected_seq in 1..=3 {
        assert_eq!(job.next_frame().await.seq, expected_seq);
    }
    job.no_frame_for(Duration::from_millis(200)).await;

    // Each cumulative ack resumes the replay exactly where it held.
    for (acked, batch) in [(3u64, 4..=6), (6, 7..=9)] {
        job.ack(1, acked, 3 * 1024).await;
        for expected_seq in batch {
            assert_eq!(job.next_frame().await.seq, expected_seq);
        }
        job.no_frame_for(Duration::from_millis(150)).await;
    }
    job.ack(1, 9, 3 * 1024).await;
    assert_eq!(job.next_frame().await.seq, 10);
    let exit_frame = job.next_frame().await;
    assert!(exit_frame.body.is_exit(), "small Exit fits the last window");
    assert_eq!(exit_frame.seq, 11);

    job.final_ack(1, 11, 3 * 1024).await;
    job.join().await;
}

#[tokio::test]
async fn retention_overflow_terminates_with_a_typed_exit() {
    // Retention is RECORD-denominated (payload + RECORD_OVERHEAD_BYTES per
    // frame, exported): size the memory cap for EXACTLY four 1 KiB data
    // frames, spooling disabled. The consumer grants credit far beyond
    // retention while never acking, so reads outrun frees — the typed
    // OP_OVERFLOW path; an oversized Exit payload pins the exit-not-
    // retainable edge on top.
    use opengeni_agent_engine::retention::RECORD_OVERHEAD_BYTES;
    let frame_cost = 1024 + RECORD_OVERHEAD_BYTES;
    let memory_max = usize::try_from(4 * frame_cost).expect("fits");
    let mut job = job("while :; do head -c 1024 /dev/zero; done")
        .frame_bytes(1024)
        .retention(RetentionConfig {
            memory_max_bytes: memory_max,
            memory_max_frames: 64,
            spool_max_bytes: 0,
            spool_segment_bytes: 4096,
        })
        .exit_payload(8192)
        .start();
    job.attach(1, 0, 1 << 20).await;

    let (exit_seq, exit) = job.wait_exit().await;
    match exit.outcome {
        JobOutcome::Failed(JobFailure::Overflow { retained_bytes }) => {
            assert_eq!(
                retained_bytes,
                5 * frame_cost,
                "the exact refused-append counter, record-denominated"
            );
        }
        other => panic!("expected typed overflow, got {other:?}"),
    }
    assert_eq!(
        exit_seq, None,
        "retention is exhausted, so even the Exit frame cannot be retained"
    );

    // Exactly the four retainable frames were emitted, in order; nothing
    // follows the typed death.
    for expected_seq in 1..=4 {
        assert_eq!(job.next_frame().await.seq, expected_seq);
    }
    job.no_frame_for(Duration::from_millis(150)).await;

    // The result is still collectable/finishable: a final ack at the
    // fence (= high watermark, since the exit frame was unretainable)
    // ends the task.
    job.final_ack(1, 4, 1 << 20).await;
    job.join().await;
}

#[tokio::test]
async fn dropping_the_mailbox_cancels_a_running_job() {
    let mut job = job("sleep 60").start();
    job.commands = None; // the supervisor abandons the op
    let (_, exit) = job.wait_exit().await;
    assert_eq!(exit.outcome, JobOutcome::Cancelled);
    job.join().await;
}

/// A consumer that stops following (its turn yielded, its read ended)
/// must not leave the runner sending to an unsubscribed subject: those
/// frames share the machine's bulk connection with every other command's
/// output and completion. The child still runs to completion unthrottled,
/// and a later attach replays everything byte-exact.
#[tokio::test]
async fn an_unfollowed_op_stops_sending_drains_its_child_and_replays_on_attach() {
    let script = blocking_producer_script(4096);
    let mut job = job(&script).frame_bytes(EVEN_READ).start();

    job.attach(1, 0, 8192).await;
    job.barrier().await;
    release_producer(&job);
    let first = collect_window(&mut job, 8192).await;
    assert_eq!(data_total(&first), 8192, "exactly one window was emitted");
    let sent = first.last().expect("frames").seq;
    assert_eq!(sent, 16, "every read was full");
    assert_eq!(job.wait_for_watermark_at_least(sent).await, sent);

    // A stale generation cannot unfollow for the live consumer.
    job.send(JobCommand::Unfollow {
        generation: 0,
        acked_seq: 0,
    })
    .await;
    job.barrier().await;
    assert_eq!(
        job.watermark.load(Ordering::Relaxed),
        sent,
        "still throttled"
    );

    job.send(JobCommand::Unfollow {
        generation: 1,
        acked_seq: 0,
    })
    .await;
    let (exit_seq, exit) = job.wait_exit().await;
    assert_eq!(exit.outcome, JobOutcome::Exited { exit_code: 0 });
    assert_eq!(exit.stdout.total_bytes, 819_200);
    assert_eq!(
        producer_counts(&job),
        (200, 200),
        "the child was never parked"
    );
    job.no_frame_for(Duration::from_millis(150)).await;

    job.attach(2, 0, 1 << 30).await;
    let replay = job.collect_until_exit().await;
    assert_eq!(reassemble(&replay, Channel::Stdout), vec![b' '; 200 * 4096]);
    assert_eq!(
        replay.last().expect("exit").seq,
        exit_seq.expect("exit seq")
    );
    job.final_ack(2, exit_seq.expect("exit seq"), 1 << 20).await;
    job.join().await;
}

/// Unfollowing keeps the unlimited-credit retention contract: an unread
/// noisy command ends typed at its quota instead of parking forever.
#[tokio::test]
async fn an_unfollowed_noisy_op_ends_typed_at_its_retention_quota() {
    use opengeni_agent_engine::retention::RECORD_OVERHEAD_BYTES;
    let frame_cost = 1024 + RECORD_OVERHEAD_BYTES;
    let mut job = job("while :; do head -c 1024 /dev/zero; done")
        .frame_bytes(1024)
        .retention(RetentionConfig {
            memory_max_bytes: usize::try_from(4 * frame_cost).expect("fits"),
            memory_max_frames: 64,
            spool_max_bytes: 0,
            spool_segment_bytes: 4096,
        })
        .start();
    job.attach(1, 0, 0).await;
    job.send(JobCommand::Unfollow {
        generation: 1,
        acked_seq: 0,
    })
    .await;
    let (_, exit) = job.wait_exit().await;
    assert!(
        matches!(
            exit.outcome,
            JobOutcome::Failed(JobFailure::Overflow { .. })
        ),
        "expected typed overflow, got {:?}",
        exit.outcome
    );
    while let Ok(frame) = job.frames.try_recv() {
        assert!(
            !matches!(frame.body, FrameBody::Data { .. }),
            "nothing follows the op, so no data was sent: {frame:?}"
        );
    }
    job.final_ack(1, job.watermark.load(Ordering::Relaxed), 1 << 20)
        .await;
    job.join().await;
}

#[tokio::test]
async fn overshoot_frame_closes_the_read_gate_end_to_end() {
    // Window 1536, frames <= 1024: frame 1 (1024) sends; frame 2 cannot
    // (allowance 512) and is retained UNSENT — the pump is now behind.
    // The read gate must CLOSE (caught-up requirement): the pump stops
    // reading, so retention never grows past the overshoot frame and the
    // producer parks in stdout write(2). Credit + catch-up then resume.
    let script = blocking_producer_script(1024);
    let mut job = job(&script).frame_bytes(1024).start();

    job.attach(1, 0, 1536).await;
    // Apply the attach before releasing the producer so detached reads
    // cannot race this gate witness.
    job.barrier().await;
    release_producer(&job);
    let first = job.next_frame().await;
    assert_eq!(first.body.payload_len(), 1024);
    job.no_frame_for(Duration::from_millis(200)).await;

    // Do not let this pass at watermark 1: wait until the retained seq 2
    // overshoot actually exists, then require it to be the last read.
    assert_eq!(
        job.wait_for_watermark_at_least(2).await,
        2,
        "the overshoot frame must be the last read before the gate closes"
    );

    // The stable started/completed difference proves the shell is parked
    // inside stdout write(2). Requiring already-queued post-gate writes
    // avoids assumptions about host pipe size or fork throughput.
    let parked_at = wait_for_parked_producer(&job, 2).await;
    assert!(
        parked_at < 200,
        "producer must be parked before completing: {parked_at}"
    );

    // Credit resumes: catch-up sends the retained overshoot frame first,
    // then the stream completes in order.
    let mut frames = vec![first];
    job.ack(1, 1, 1 << 20).await;
    loop {
        let frame = job.next_frame().await;
        let done = frame.body.is_exit();
        job.ack(1, frame.seq, 1 << 20).await;
        frames.push(frame);
        if done {
            break;
        }
    }
    assert_consecutive_from_one(&frames);
    let spaces = vec![b' '; 200 * 1024];
    assert_eq!(reassemble(&frames, Channel::Stdout), spaces);
    let (exit_seq, exit) = job.wait_exit().await;
    assert_eq!(exit.stdout.digest, blake3::hash(&spaces));
    assert_eq!(producer_counts(&job), (200, 200));
    job.final_ack(1, exit_seq.expect("retained"), 1 << 20).await;
    job.join().await;
}

#[tokio::test]
async fn final_ack_below_the_exit_frame_is_refused_as_final() {
    // PROTOCOL v1.1: `final=true` is honored only with acked_seq >=
    // exit_seq — a "final" that does not cover the terminal frame proves
    // the consumer has NOT consumed the result; it applies as a plain
    // ack (loudly) and the pump keeps lingering.
    let mut job = job("printf fenced").start();
    let (exit_seq, _) = job.wait_exit().await;
    let exit_seq = exit_seq.expect("retained"); // data 1, exit 2
    assert_eq!(exit_seq, 2);

    job.attach(1, 0, 1 << 20).await;
    let _ = job.collect_until_exit().await;

    // A final that only covers the data frame: refused as final.
    job.final_ack(1, exit_seq - 1, 1 << 20).await;
    // The pump must still be alive and serving (replay works).
    job.attach(1, 0, 1 << 20).await;
    let replay = job.collect_until_exit().await;
    assert_eq!(replay.last().expect("exit").seq, exit_seq);

    // A final at the fence ends the task.
    job.final_ack(1, exit_seq, 1 << 20).await;
    job.join().await;
}

#[tokio::test]
async fn post_exit_replay_failure_is_surfaced_typed_not_swallowed() {
    // Force the retained frames onto the disk spool, complete the op,
    // then destroy the spool behind the pump's back: the terminal record
    // must survive, the collection failure must surface TYPED through the
    // shared slot, and the op must still be finishable by a final ack at
    // the fence (the consumer takes the record via status, not frames).
    let mut job = job("head -c 4096 /dev/zero")
        .frame_bytes(1024)
        .retention(RetentionConfig {
            memory_max_bytes: 128, // spill immediately
            memory_max_frames: 2,
            spool_max_bytes: 1024 * 1024,
            spool_segment_bytes: 4096,
        })
        .start();
    let (exit_seq, exit) = job.wait_exit().await;
    assert_eq!(exit.outcome, JobOutcome::Exited { exit_code: 0 });
    let exit_seq = exit_seq.expect("retained");

    // Destroy the spool segments out from under the retention log.
    std::fs::remove_dir_all(job.dir.path().join("spool")).expect("spool dir exists");

    // Attach: the replay read hits the missing segments.
    job.attach(1, 0, 1 << 20).await;
    for _ in 0..200 {
        if job.collection_failure.get().is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    match job.collection_failure.get() {
        Some(JobFailure::SpoolIo { .. }) => {}
        other => panic!("expected a typed SpoolIo collection failure, got {other:?}"),
    }

    // The op remains finishable: a final ack at the fence ends the task.
    job.final_ack(1, exit_seq, 1 << 20).await;
    job.join().await;
}

#[tokio::test(start_paused = true)]
async fn detached_progress_ticks_are_retained_with_uniform_seqs() {
    let mut job = job("sleep 300").paused().start();

    // No consumer ever attaches; two 5s silences pass.
    tokio::time::sleep(Duration::from_secs(12)).await;
    job.send(JobCommand::Cancel).await;

    let (exit_seq, exit) = job.wait_exit().await;
    assert_eq!(exit.outcome, JobOutcome::Cancelled);
    let exit_seq = exit_seq.expect("retained");
    assert!(
        exit_seq >= 3,
        "at least two progress ticks precede the exit"
    );

    // A late consumer sees the full uniform sequence: progress frames
    // consumed seqs while detached, so gap detection has no blind spots.
    job.attach(1, 0, 1 << 20).await;
    let frames = job.collect_until_exit().await;
    assert_consecutive_from_one(&frames);
    assert_eq!(frames.last().expect("exit").seq, exit_seq);
    for frame in &frames[..frames.len() - 1] {
        assert_eq!(frame.body, FrameBody::Progress);
    }

    job.final_ack(1, exit_seq, 1 << 20).await;
    job.join().await;
}

/// Every output byte reconstructed from frames, deduplicated by seq.
fn channel_bytes(frames: &[Frame], wanted: Channel) -> Vec<u8> {
    let mut by_seq = BTreeMap::new();
    for frame in frames {
        by_seq.insert(frame.seq, frame.body.clone());
    }
    let mut out = Vec::new();
    for body in by_seq.values() {
        if let FrameBody::Data { channel, bytes } = body {
            if *channel == wanted {
                out.extend_from_slice(bytes);
            }
        }
    }
    out
}

/// A job handed over mid-stream (stdin still being fed, output still
/// coming, some frames unacknowledged) resumes in a successor pump with
/// the same sequence numbers and produces byte-exact output, digests and
/// its own exit code. The child is never restarted or signaled.
#[cfg(unix)]
#[tokio::test]
#[allow(clippy::too_many_lines)] // one linear mid-stream handover scenario
async fn a_job_handed_over_mid_stream_resumes_byte_exact() {
    // More stdin than a pipe holds, so the feed is still writing at
    // handover: the child echoes the first line, waits, then drains the rest.
    let mut stdin = b"first\n".to_vec();
    stdin.extend(std::iter::repeat_n(b'x', 256 * 1024));
    let script = "read line; echo \"got $line\"; sleep 1; \
            for i in $(seq 1 30); do echo \"line $i\"; echo \"err $i\" >&2; sleep 0.05; done; \
            wc -c; exit 7";
    let mut job = job(script).stdin(&stdin).start();
    job.attach(1, 0, 1 << 20).await;
    let first = job.next_frame().await;
    assert_eq!(
        first.body,
        FrameBody::Data {
            channel: Channel::Stdout,
            bytes: b"got first\n".to_vec()
        }
    );
    // Wait for some more output, acknowledge only the first frame.
    job.wait_for_watermark_at_least(4).await;
    job.ack(1, first.seq, 1 << 20).await;
    let mut seen = vec![first.clone()];
    while let Ok(Some(frame)) = timeout(Duration::from_millis(50), job.frames.recv()).await {
        seen.push(frame);
    }

    let (reply, receipt) = oneshot::channel();
    job.send(JobCommand::Handover { reply }).await;
    let handover = timeout(WAIT, receipt)
        .await
        .expect("handover reply")
        .expect("pump answered")
        .expect("job handed over");
    assert_eq!(
        timeout(WAIT, &mut job.task)
            .await
            .expect("pump ends")
            .unwrap(),
        JobEnd::HandedOver
    );
    let exec = handover.exec.clone().expect("live process parts");
    assert!(exec.running, "the child keeps running across the handover");
    assert!(
        exec.stdin_fd.is_some()
            && handover
                .state
                .stdin
                .as_ref()
                .is_some_and(|rest| !rest.is_empty()),
        "the stdin feed is carried mid-write"
    );
    // The carried state survives serialization, as through a manifest.
    let handover: JobHandover =
        serde_json::from_str(&serde_json::to_string(&handover).unwrap()).unwrap();

    let child = opengeni_agent_platform::ContainedExec::adopt(&exec, None).expect("adopt");
    let (cmd_tx, cmd_rx) = mpsc::channel(64);
    let (frame_tx, mut frames) = mpsc::unbounded_channel();
    let (exit_tx, exit_rx) = oneshot::channel();
    let hooks = JobHooks::new(
        move |frame| {
            let _ = frame_tx.send(frame);
            Delivery::Taken
        },
        |exit| format!("{exit:?}").into_bytes(),
        move |exit_seq, exit: &JobExit| {
            let _ = exit_tx.send((exit_seq, exit.clone()));
        },
    );
    let params = ResumeParams {
        state: handover.state,
        child: Some(child),
        retention: RetentionConfig::default(),
        spool_budget: Arc::new(GlobalSpoolBudget::unlimited()),
        memory_budget: Arc::new(GlobalMemoryBudget::unlimited()),
        spool_dir: job.dir.path().join("spool"),
        config: JobConfig::default(),
        watermark: Arc::new(AtomicU64::new(0)),
        heard: Arc::default(),
        collection_failure: Arc::new(OnceLock::new()),
    };
    let resumed = tokio::spawn(async move {
        run_job_resumed(params, cmd_rx, hooks)
            .await
            .map_err(|(_, error)| error)
    });
    // The old consumer generation is fenced; a newer one resumes after
    // what it acknowledged.
    cmd_tx
        .send(JobCommand::Attach {
            generation: 2,
            from_seq: first.seq,
            window_bytes: 1 << 20,
        })
        .await
        .unwrap();
    let mut replayed = Vec::new();
    loop {
        let frame = timeout(WAIT, frames.recv())
            .await
            .expect("frame")
            .expect("open");
        let done = frame.body.is_exit();
        replayed.push(frame);
        if done {
            break;
        }
    }
    assert_eq!(
        replayed[0].seq,
        first.seq + 1,
        "replay continues the same sequence"
    );
    for frame in &seen[1..] {
        assert!(
            replayed.iter().any(|again| again == frame),
            "an unacknowledged frame is replayed unchanged"
        );
    }
    let (exit_seq, exit) = timeout(WAIT, exit_rx).await.expect("exit").unwrap();
    assert_eq!(exit_seq, Some(replayed.last().unwrap().seq));
    assert_eq!(exit.outcome, JobOutcome::Exited { exit_code: 7 });

    let mut all = vec![first];
    all.extend(replayed);
    let stdout = channel_bytes(&all, Channel::Stdout);
    let stderr = channel_bytes(&all, Channel::Stderr);
    let mut expected_out = b"got first\n".to_vec();
    let mut expected_err = Vec::new();
    for i in 1..=30 {
        expected_out.extend(format!("line {i}\n").bytes());
        expected_err.extend(format!("err {i}\n").bytes());
    }
    // `wc -c` saw every remaining stdin byte exactly once.
    let rest = stdin.len() - b"first\n".len();
    let tail = String::from_utf8(stdout[expected_out.len()..].to_vec()).unwrap();
    assert_eq!(tail.trim(), rest.to_string());
    assert_eq!(&stdout[..expected_out.len()], &expected_out[..]);
    assert_eq!(stderr, expected_err);
    assert_eq!(exit.stdout.total_bytes, stdout.len() as u64);
    assert_eq!(exit.stdout.digest, blake3::hash(&stdout));
    assert_eq!(exit.stderr.digest, blake3::hash(&stderr));

    cmd_tx
        .send(JobCommand::Ack {
            generation: 2,
            acked_seq: exit_seq.unwrap(),
            credit_bytes: 1 << 20,
            final_ack: true,
        })
        .await
        .unwrap();
    assert_eq!(
        timeout(WAIT, resumed).await.unwrap().unwrap().unwrap(),
        JobEnd::FinalAcked
    );
}

/// A completed job lingering for collection is handed over without any
/// process parts and keeps serving its retained result.
#[cfg(unix)]
#[tokio::test]
async fn a_lingering_job_hands_over_its_result() {
    let mut job = job("sleep 60 >/dev/null 2>&1 & echo done; exit 3").start();
    let (exit_seq, exit) = job.wait_exit().await;
    assert!(exit.background_children_stopped);
    let exit_seq = exit_seq.expect("exit retained");
    let (reply, receipt) = oneshot::channel();
    job.send(JobCommand::Handover { reply }).await;
    let handover = timeout(WAIT, receipt).await.unwrap().unwrap().unwrap();
    assert!(handover.exec.is_none());
    assert!(
        handover
            .state
            .exit()
            .unwrap()
            .unwrap()
            .1
            .background_children_stopped
    );
    assert_eq!(
        handover
            .state
            .exit()
            .unwrap()
            .map(|(seq, exit)| (seq, exit.outcome)),
        Some((Some(exit_seq), exit.outcome))
    );

    let (cmd_tx, cmd_rx) = mpsc::channel(64);
    let (frame_tx, mut frames) = mpsc::unbounded_channel();
    let hooks = JobHooks::new(
        move |frame| {
            let _ = frame_tx.send(frame);
            Delivery::Taken
        },
        |exit| format!("{exit:?}").into_bytes(),
        |_, _| panic!("a lingering job's lifecycle hook already ran"),
    );
    let params = ResumeParams {
        state: handover.state,
        child: None,
        retention: RetentionConfig::default(),
        spool_budget: Arc::new(GlobalSpoolBudget::unlimited()),
        memory_budget: Arc::new(GlobalMemoryBudget::unlimited()),
        spool_dir: job.dir.path().join("spool"),
        config: JobConfig::default(),
        watermark: Arc::new(AtomicU64::new(0)),
        heard: Arc::default(),
        collection_failure: Arc::new(OnceLock::new()),
    };
    let resumed = tokio::spawn(run_job_resumed(params, cmd_rx, hooks));
    cmd_tx
        .send(JobCommand::Attach {
            generation: 2,
            from_seq: 0,
            window_bytes: 1 << 20,
        })
        .await
        .unwrap();
    let mut replayed = Vec::new();
    loop {
        let frame = timeout(WAIT, frames.recv()).await.unwrap().unwrap();
        let done = frame.body.is_exit();
        replayed.push(frame);
        if done {
            break;
        }
    }
    assert_eq!(channel_bytes(&replayed, Channel::Stdout), b"done\n");
    assert_eq!(replayed.last().unwrap().seq, exit_seq);
    cmd_tx
        .send(JobCommand::Ack {
            generation: 2,
            acked_seq: exit_seq,
            credit_bytes: 1 << 20,
            final_ack: true,
        })
        .await
        .unwrap();
    assert!(matches!(
        timeout(WAIT, resumed).await.unwrap().unwrap(),
        Ok(JobEnd::FinalAcked)
    ));
}
