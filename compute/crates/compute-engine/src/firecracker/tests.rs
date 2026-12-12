use super::runtime::{Format, cpu_model, host_label, runtime_of};
use super::*;
use crate::spec::{Drive, Network};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixListener;

/// The core retries a transient failure at once, so a launch reports one
/// only when nothing it started can still run.
#[test]
fn a_launch_that_could_not_clean_up_is_fatal() {
    let cleaned = launch_failed("boot", "attaching failed".into(), Ok(()));
    assert_eq!(cleaned.kind, ErrorKind::Transient);
    let stuck = launch_failed(
        "boot",
        "attaching failed".into(),
        Err(io::Error::other("the cgroup is still populated")),
    );
    assert_eq!(stuck.kind, ErrorKind::Fatal);
}

#[test]
fn the_runtime_names_the_processor_model() {
    let cpuinfo = "processor\t: 0\nvendor_id\t: AuthenticAMD\nmodel name\t: AMD EPYC 9B14\n";
    assert_eq!(cpu_model(cpuinfo), "AMD EPYC 9B14");
    assert_eq!(cpu_model("processor : 0\n"), "an unknown processor");
    assert!(runtime_of(Path::new("/nonexistent/firecracker")).is_err());
    assert_eq!(
        host_label("AMD EPYC 9B14", "6.12.106"),
        " on AMD EPYC 9B14 under Linux 6.12.106"
    );
    assert_eq!(host_label("AMD EPYC 9B14", ""), " on AMD EPYC 9B14");
}

fn binary(runtime: &str) -> Binary {
    Binary {
        path: PathBuf::from("/usr/bin/firecracker"),
        runtime: runtime.to_owned(),
        format: Format::of_runtime(runtime),
    }
}

/// Firecracker loads snapshots of its own major format version up to its
/// own minor one, whatever processor the label names.
#[test]
fn snapshot_formats_parse_and_read_like_firecracker() {
    let format = |text| Format::parse(text).unwrap();
    assert_eq!(format("v8.1.0"), format("8.1.0"));
    assert_eq!(format("v12.0.3").to_string(), "v12.0.3");
    for bad in ["", "v8", "v8.1", "v8.1.0.1", "vx.1.0", "8.1.0-rc1"] {
        assert_eq!(Format::parse(bad), None, "{bad:?}");
    }
    assert!(format("v8.2.0").reads(format("v8.1.5")));
    assert!(format("v8.2.0").reads(format("v8.2.9")));
    assert!(!format("v8.1.0").reads(format("v8.2.0")));
    assert!(!format("v12.0.0").reads(format("v8.0.0")));
    assert_eq!(
        Format::of_runtime("Firecracker snapshot format v8.0.0 on AMD EPYC 9B14"),
        Some(format("v8.0.0"))
    );
    assert_eq!(
        Format::of_runtime(
            "Firecracker snapshot format v8.0.0 on AMD EPYC 9B14 under Linux 6.18.4"
        ),
        Some(format("v8.0.0"))
    );
    assert_eq!(
        Format::of_runtime("Firecracker v1.13.1 on AMD EPYC 9B14"),
        None
    );
    assert_eq!(Format::of_runtime(""), None);
}

/// Only proof gives an image up: a format every kept binary names and
/// none reads. An unnamed format, or a binary too old to name its own,
/// leaves the question open, and one made on another processor is read but
/// made elsewhere. An image goes to the binary that made it, else to one
/// that reads its format.
#[test]
fn an_image_is_unreadable_only_when_no_binary_reads_its_format() {
    let new = binary("Firecracker snapshot format v12.1.0 on Intel Xeon");
    let old = binary("Firecracker snapshot format v8.0.0 on Intel Xeon");
    let legacy = binary("Firecracker v1.13.1 on Intel Xeon");
    let current = [&new];
    let both = [&new, &old];
    let with_legacy = [&new, &legacy];

    assert_eq!(readable(&current, &new.runtime), Readable::Yes);
    let elsewhere = "Firecracker snapshot format v12.0.0 on AMD EPYC";
    assert!(matches!(
        readable(&current, elsewhere),
        Readable::Elsewhere(why) if why.contains("AMD EPYC") && why.contains("Intel Xeon")
    ));
    assert_eq!(
        chosen(&current, elsewhere).map(|binary| &binary.runtime),
        Some(&new.runtime)
    );
    assert!(matches!(
        readable(&current, &old.runtime),
        Readable::No(why) if why.contains("v8.0.0") && why.contains("v12.1.0")
    ));
    assert_eq!(readable(&both, &old.runtime), Readable::Yes);
    assert_eq!(
        chosen(&both, &old.runtime).map(|binary| &binary.runtime),
        Some(&old.runtime)
    );
    assert_eq!(
        chosen(&both, "Firecracker snapshot format v8.0.0 on AMD EPYC")
            .map(|binary| &binary.runtime),
        Some(&old.runtime)
    );
    assert_eq!(readable(&current, &legacy.runtime), Readable::Unknown);
    assert_eq!(readable(&current, ""), Readable::Unknown);
    assert_eq!(readable(&with_legacy, &old.runtime), Readable::Unknown);
    assert_eq!(chosen(&current, &legacy.runtime).map(|_| ()), None);
}

/// The processor state KVM saves depends on the host kernel, and an image
/// made under a newer one can hold registers an older one refuses. So an
/// image made under another kernel is read but made elsewhere, while the
/// binary that made it still restores it; so may be an image labelled
/// before labels named the kernel.
#[test]
fn an_image_made_under_another_kernel_is_made_elsewhere() {
    let new = binary("Firecracker snapshot format v12.1.0 on Intel Xeon under Linux 6.12.106");
    let old = binary("Firecracker snapshot format v8.0.0 on Intel Xeon under Linux 6.12.106");
    let both = [&new, &old];

    assert_eq!(readable(&both, &new.runtime), Readable::Yes);
    let newer_kernel = "Firecracker snapshot format v8.0.0 on Intel Xeon under Linux 6.18.47";
    assert!(matches!(
        readable(&both, newer_kernel),
        Readable::Elsewhere(why) if why.contains("6.18.47") && why.contains("6.12.106")
    ));
    assert_eq!(
        chosen(&both, newer_kernel).map(|binary| &binary.runtime),
        Some(&old.runtime),
        "the binary that made it, whatever the kernel"
    );
    let unlabelled = "Firecracker snapshot format v8.0.0 on Intel Xeon";
    assert!(matches!(
        readable(&both, unlabelled),
        Readable::Elsewhere(why) if why.contains("6.12.106")
    ));
    assert_eq!(
        chosen(&both, unlabelled).map(|binary| &binary.runtime),
        Some(&old.runtime)
    );
    let both_differ = "Firecracker snapshot format v12.0.0 on AMD EPYC under Linux 6.18.47";
    assert!(matches!(
        readable(&both, both_differ),
        Readable::Elsewhere(why) if why.contains("AMD EPYC")
    ));
}

/// Only a VMM that answered, or died loading, has judged the image; a lost
/// or late request has not, and must not cost the sandbox its memory.
#[test]
fn only_a_refusal_or_an_exit_while_loading_counts_against_an_image() {
    let refused = || ApiError::Status {
        method: "PUT",
        path: "/snapshot/load".into(),
        status: 400,
        body: "unsupported snapshot version".into(),
    };
    assert_eq!(load_failure(refused(), true).kind, ErrorKind::MemoryLost);
    assert_eq!(load_failure(refused(), false).kind, ErrorKind::MemoryLost);
    let lost = [
        ApiError::Connect(io::ErrorKind::ConnectionRefused.into()),
        ApiError::Io(io::ErrorKind::BrokenPipe.into()),
        ApiError::Timeout(Duration::from_secs(1)),
        ApiError::Malformed("no status line"),
    ];
    for error in lost {
        assert_eq!(load_failure(error, true).kind, ErrorKind::Transient);
    }
    let died = ApiError::Io(io::ErrorKind::BrokenPipe.into());
    assert_eq!(load_failure(died, false).kind, ErrorKind::MemoryLost);
}

/// An image saved on a host whose KVM kept no realtime clock is told apart
/// from other refusals by Firecracker's answer, as a nested host without an
/// invariant TSC gives it, so the restore is tried once more without moving
/// the clock; any other refusal stands.
#[test]
fn a_refusal_for_a_missing_realtime_clock_is_told_apart() {
    let refusal = |status, body: &str| ApiError::Status {
        method: "PUT",
        path: "/snapshot/load".into(),
        status,
        body: body.into(),
    };
    let missing = r#"{"fault_message":"Load snapshot error: Failed to restore from snapshot: Failed to build microVM from snapshot: Failed to restore microVM state: clock_realtime requested but not present in the snapshot state"}"#;
    assert!(lacks_realtime_clock(&refusal(400, missing)));
    assert!(!lacks_realtime_clock(&refusal(
        400,
        r#"{"fault_message":"Load snapshot error: unsupported snapshot version"}"#
    )));
    assert!(!lacks_realtime_clock(&refusal(500, missing)));
    assert!(!lacks_realtime_clock(&ApiError::Timeout(
        Duration::from_secs(1)
    )));
}

/// A launch records its runtime beside the jail, so an agent that takes
/// the VMM back later knows which runtime its snapshots belong to.
#[test]
fn a_launch_leaves_its_runtime_for_a_later_agent() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("vm/firecracker/a/root");
    std::fs::create_dir_all(&root).unwrap();
    let spec = VmSpec {
        dir: root.clone(),
        logs: root.parent().unwrap().to_owned(),
        ..spec()
    };
    let jail = Jail::new(&spec).unwrap();
    assert_eq!(recorded_runtime(&jail), "", "unknown before any launch");
    record_runtime(&jail, "Firecracker snapshot format v12.0.0 on a").unwrap();
    record_runtime(&jail, "Firecracker snapshot format v13.0.0 on a").unwrap();
    assert_eq!(
        recorded_runtime(&jail),
        "Firecracker snapshot format v13.0.0 on a"
    );
    assert!(
        !root.join("vmm.runtime").exists(),
        "the VMM could change it"
    );
}

/// A trim that measured the previous launch's log and punches it out late
/// reaches only that file, never what the next launch has begun to write.
/// A VMM API that answers `PATCH /vm` with `patch` and `GET /` with
/// `get`.
fn vmm(patch: Answer, get: Answer) -> (Socket, Api) {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let socket = std::env::temp_dir().join(format!(
        "compute-engine-vmm-{}-{}.sock",
        std::process::id(),
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    let _ = std::fs::remove_file(&socket);
    let listener = UnixListener::bind(&socket).unwrap();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let mut request = vec![0_u8; 4096];
            let read = stream.read(&mut request).await.unwrap_or(0);
            let answer = if request[..read].starts_with(b"PATCH") {
                patch
            } else {
                get
            };
            match answer {
                Answer::Reply(reply) => {
                    let _ = stream.write_all(reply.as_bytes()).await;
                }
                Answer::Close => {}
                Answer::Hang => {
                    tokio::spawn(async move {
                        let _open = stream;
                        std::future::pending::<()>().await;
                    });
                }
            }
        }
    });
    let limit = Duration::from_millis(200);
    let api = Api::new(&socket).with_limits(limit, limit);
    (Socket(socket), api)
}

/// How the fake VMM answers a request.
#[derive(Clone, Copy)]
enum Answer {
    Reply(&'static str),
    /// Drops the connection without answering.
    Close,
    /// Keeps the connection open and never answers.
    Hang,
}

/// Removes the socket file when the test ends.
struct Socket(PathBuf);

impl Drop for Socket {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

const NO_CONTENT: &str = "HTTP/1.1 204 \r\n\r\n";
const REFUSED: &str = "HTTP/1.1 400 \r\ncontent-length: 2\r\n\r\n{}";
const RUNNING: &str = "HTTP/1.1 200 \r\ncontent-length: 19\r\n\r\n{\"state\":\"Running\"}";
const PAUSED: &str = "HTTP/1.1 200 \r\ncontent-length: 18\r\n\r\n{\"state\":\"Paused\"}";

async fn resume(api: &Api, alive: bool) -> Result<(), ErrorKind> {
    set_run_state(api, || alive, "resume", RunState::Running)
        .await
        .map_err(|error| error.kind)
}

#[tokio::test]
async fn a_run_state_change_fails_only_when_nothing_changed() {
    use Answer::{Close, Hang, Reply};
    let (_s1, api) = vmm(Reply(NO_CONTENT), Close);
    assert_eq!(resume(&api, true).await, Ok(()));
    let (_s2, api) = vmm(Reply(REFUSED), Reply(PAUSED));
    assert_eq!(
        resume(&api, true).await,
        Err(ErrorKind::Transient),
        "refused"
    );
    // The answer is lost: the VMM says what actually happened.
    let (_s3, api) = vmm(Close, Reply(RUNNING));
    assert_eq!(resume(&api, true).await, Ok(()), "it did resume");
    let (_s4, api) = vmm(Close, Reply(PAUSED));
    assert_eq!(resume(&api, true).await, Err(ErrorKind::Transient));
    // The answer is late: likewise.
    let (_s5, api) = vmm(Hang, Reply(RUNNING));
    assert_eq!(resume(&api, true).await, Ok(()), "it did resume");
    // Nobody can say whether the guest ran.
    let (_s6, api) = vmm(Close, Close);
    assert_eq!(resume(&api, true).await, Err(ErrorKind::MemoryLost));
    assert_eq!(resume(&api, false).await, Err(ErrorKind::MemoryLost));
    // A VMM that stops answering is beyond control, and noticing that
    // takes no longer than the deadlines.
    let (_s7, api) = vmm(Hang, Hang);
    let started = std::time::Instant::now();
    assert_eq!(resume(&api, true).await, Err(ErrorKind::MemoryLost));
    assert!(started.elapsed() < Duration::from_secs(2));
    // Never sent: nothing changed.
    let gone = Api::new(std::env::temp_dir().join("compute-engine-no-such-vmm.sock"));
    assert_eq!(resume(&gone, true).await, Err(ErrorKind::Transient));
}

/// A VMM frozen with every other VM, by the guard while the host's lease
/// has run out, cannot answer: its request waits for the thaw instead of
/// failing, then has its own time again, however long the freeze lasted.
#[tokio::test]
async fn time_a_vmm_spends_frozen_does_not_count_toward_its_deadline() {
    let dir = tempfile::tempdir().unwrap();
    let (vms, own) = (dir.path().join("vms"), dir.path().join("vms/vm"));
    fs::create_dir_all(&own).unwrap();
    let freeze = |value: &str| fs::write(vms.join("cgroup.freeze"), value).unwrap();
    freeze("1");
    fs::write(own.join("cgroup.freeze"), "0").unwrap();
    // Asked of the group above, with this VM's process ending or not yet
    // frozen: held all the same.
    fs::write(own.join("cgroup.events"), "populated 1\nfrozen 0\n").unwrap();
    let (_socket, api) = vmm(Answer::Hang, Answer::Hang);
    let api = api.held_by(Cgroup::at(&own));
    let started = std::time::Instant::now();
    let call = tokio::spawn(async move { api.call("GET", "/", None).await });
    // Many times its 200 ms deadline.
    tokio::time::sleep(Duration::from_millis(1_000)).await;
    assert!(!call.is_finished(), "a frozen VMM's request kept waiting");
    freeze("0");
    let error = call.await.unwrap().unwrap_err();
    assert!(matches!(error, ApiError::Timeout(_)), "{error}");
    let took = started.elapsed();
    assert!(
        took >= Duration::from_millis(1_050) && took < Duration::from_secs(3),
        "after the thaw it had its own time, then failed: {took:?}"
    );

    // One never frozen fails at its deadline, as before.
    let (_socket, api) = vmm(Answer::Hang, Answer::Hang);
    let api = api.held_by(Cgroup::at(&own));
    let started = std::time::Instant::now();
    assert!(matches!(
        api.call("GET", "/", None).await,
        Err(ApiError::Timeout(_))
    ));
    assert!(started.elapsed() < Duration::from_millis(600));
}

/// A VM's group under one that holds every VM, with nothing frozen yet:
/// the outer group, whose `cgroup.freeze` the test writes, and the VM's.
fn vms_group(dir: &Path) -> (PathBuf, Cgroup) {
    let (vms, own) = (dir.join("vms"), dir.join("vms/vm"));
    fs::create_dir_all(&own).unwrap();
    fs::write(vms.join("cgroup.freeze"), "0").unwrap();
    fs::write(own.join("cgroup.freeze"), "0").unwrap();
    fs::write(own.join("cgroup.events"), "populated 1\nfrozen 0\n").unwrap();
    (vms, Cgroup::at(own))
}

/// A freeze that comes just before a request's deadline holds it too: the
/// deadline is only found passed by a look that finds the VMM running.
#[tokio::test]
async fn a_freeze_just_before_the_deadline_holds_the_request() {
    let dir = tempfile::tempdir().unwrap();
    let (vms, own) = vms_group(dir.path());
    let (_socket, api) = vmm(Answer::Hang, Answer::Hang);
    let api = api.held_by(own);
    let started = std::time::Instant::now();
    let call = tokio::spawn(async move { api.call("GET", "/", None).await });
    // 150 ms of its 200 ms, then frozen for longer than all of it.
    tokio::time::sleep(Duration::from_millis(150)).await;
    fs::write(vms.join("cgroup.freeze"), "1").unwrap();
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert!(!call.is_finished(), "the request waited out the freeze");
    fs::write(vms.join("cgroup.freeze"), "0").unwrap();
    let error = call.await.unwrap().unwrap_err();
    assert!(matches!(error, ApiError::Timeout(_)), "{error}");
    assert!(started.elapsed() >= Duration::from_millis(750));
}

/// Time a frozen VMM's request goes unlooked at, because the host's
/// executor is busy, is frozen time all the same.
#[tokio::test]
async fn a_busy_executor_does_not_spend_a_frozen_vmms_time() {
    let dir = tempfile::tempdir().unwrap();
    let (vms, own) = vms_group(dir.path());
    fs::write(vms.join("cgroup.freeze"), "1").unwrap();
    let (_socket, api) = vmm(Answer::Hang, Answer::Hang);
    let api = api.held_by(own);
    let call = tokio::spawn(async move { api.call("GET", "/", None).await });
    tokio::time::sleep(Duration::from_millis(120)).await;
    // Nothing else runs on this test's one thread meanwhile, twice.
    std::thread::sleep(Duration::from_millis(350));
    tokio::time::sleep(Duration::from_millis(50)).await;
    std::thread::sleep(Duration::from_millis(350));
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!call.is_finished(), "the frozen VMM's request kept waiting");
    fs::write(vms.join("cgroup.freeze"), "0").unwrap();
    let error = call.await.unwrap().unwrap_err();
    assert!(matches!(error, ApiError::Timeout(_)), "{error}");
}

/// Makes a group's `memory.pressure` report its processes waiting for
/// memory all the time, as when the kernel slows them, until dropped.
/// It reports them far ahead of the clock, so that any one report between
/// two looks covers all the time between them. It writes from a task on
/// the test's own clock, which the tests using it pause: a writer of its
/// own on a busy machine was held up past a whole look, and that look
/// then rightly counted the time. The first report is there before it
/// returns.
struct Waiting(tokio::task::JoinHandle<()>);

impl Waiting {
    fn start(group: &Path) -> Self {
        let group = group.to_owned();
        let started = tokio::time::Instant::now();
        let report = move |group: &Path| {
            // A thousand times the time passed.
            let total = started.elapsed().as_micros() * 1_000;
            let next = group.join("memory.pressure.next");
            fs::write(
                &next,
                format!(
                    "some avg10=100.00 avg60=100.00 avg300=100.00 total={total}\n\
                     full avg10=0.00 avg60=0.00 avg300=0.00 total=0\n"
                ),
            )
            .unwrap();
            fs::rename(&next, group.join("memory.pressure")).unwrap();
        };
        report(&group);
        Self(tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(5)).await;
                report(&group);
            }
        }))
    }
}

impl Drop for Waiting {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Once the VMs together pass the memory the host leaves them, the kernel
/// slows every VMM thread that takes more, and a VMM it slows answers
/// late: its request waits that out instead of failing, then has its own
/// time again.
#[tokio::test(start_paused = true)]
async fn time_a_vmm_waits_for_memory_does_not_count_toward_its_deadline() {
    let dir = tempfile::tempdir().unwrap();
    let (_vms, own) = vms_group(dir.path());
    let waiting = Waiting::start(own.path());
    let (_socket, api) = vmm(Answer::Hang, Answer::Hang);
    let api = api.held_by(own);
    let started = tokio::time::Instant::now();
    let call = tokio::spawn(async move { api.call("GET", "/", None).await });
    // Many times its 200 ms deadline.
    tokio::time::sleep(Duration::from_millis(1_000)).await;
    assert!(!call.is_finished(), "the slowed VMM's request kept waiting");
    drop(waiting);
    let error = call.await.unwrap().unwrap_err();
    assert!(matches!(error, ApiError::Timeout(_)), "{error}");
    // Its 200 ms counted from the first or second look (100 ms apart)
    // after the last report, depending on which came first at 1 s.
    let took = started.elapsed();
    assert!(
        took >= Duration::from_millis(1_200) && took < Duration::from_millis(1_400),
        "once no longer slowed it had its own time, then failed: {took:?}"
    );
}

/// A VMM stuck while its group waits for memory for good, as under a limit
/// of its own its guest keeps pushing against, still fails in the end: of
/// time it waits, only so much a request goes uncounted.
#[tokio::test(start_paused = true)]
async fn a_vmm_that_never_stops_waiting_for_memory_fails_in_the_end() {
    let dir = tempfile::tempdir().unwrap();
    let (_vms, own) = vms_group(dir.path());
    let _waiting = Waiting::start(own.path());
    let (_socket, api) = vmm(Answer::Hang, Answer::Hang);
    let api = api
        .held_by(own)
        .with_memory_wait_limit(Duration::from_millis(500));
    let started = tokio::time::Instant::now();
    let error = api.call("GET", "/", None).await.unwrap_err();
    assert!(matches!(error, ApiError::Timeout(_)), "{error}");
    let took = started.elapsed();
    assert!(
        took >= Duration::from_millis(700) && took < Duration::from_millis(800),
        "the 500 ms it may wait, then its 200 ms: {took:?}"
    );
}

/// What every boot adds for the keyboard controller; see [`KEYBOARD`].
const KEYS: &str = "i8042.noaux i8042.nomux i8042.dumbkbd";

#[test]
fn boot_pins_the_clock_source_restore_can_correct() {
    assert_eq!(
        boot_args("console=ttyS0 quiet", None),
        format!("console=ttyS0 quiet clocksource=kvm-clock {KEYS}")
    );
    assert_eq!(boot_args("", None), format!("clocksource=kvm-clock {KEYS}"));
    assert_eq!(
        boot_args("console=ttyS0 clocksource=tsc", None),
        format!("console=ttyS0 clocksource=tsc {KEYS}")
    );
}

/// A guest's kernel neither commands Firecracker's keyboard, which answers
/// none of its commands and so held every boot for half a second, nor looks
/// for a mouse or multiplexer behind it. A caller that sets anything of the
/// keyboard controller's itself keeps exactly its own.
#[test]
fn boot_skips_the_keyboard_probe_firecracker_never_answers() {
    assert_eq!(
        boot_args("console=ttyS0 reboot=k panic=1", None),
        format!("console=ttyS0 reboot=k panic=1 clocksource=kvm-clock {KEYS}")
    );
    assert_eq!(
        boot_args("reboot=k i8042.nokbd", None),
        "reboot=k i8042.nokbd clocksource=kvm-clock"
    );
}

#[test]
fn a_guest_reports_freed_memory_in_blocks_the_host_can_give_back() {
    assert_eq!(balloon::reporting_order(PageSize::Base), 0);
    assert_eq!(balloon::reporting_order(PageSize::Huge), 9);
    assert_eq!(
        boot_args("console=ttyS0", Some(PageSize::Huge)),
        format!("console=ttyS0 clocksource=kvm-clock {KEYS} page_reporting.page_reporting_order=9")
    );
    assert_eq!(
        boot_args("quiet", Some(PageSize::Base)),
        format!("quiet clocksource=kvm-clock {KEYS} page_reporting.page_reporting_order=0")
    );
    // The caller's own order stands, and a guest that reports nothing gets none.
    assert_eq!(
        boot_args(
            "page_reporting.page_reporting_order=3 clocksource=tsc",
            Some(PageSize::Huge)
        ),
        format!("page_reporting.page_reporting_order=3 clocksource=tsc {KEYS}")
    );
    assert_eq!(
        boot_args("quiet", None),
        format!("quiet clocksource=kvm-clock {KEYS}")
    );
}

#[test]
fn restore_takes_host_paths_from_the_spec_not_the_snapshot() {
    let jail_dir = "/lab/vm/firecracker/a/root";
    let mut spec = VmSpec {
        name: "a".into(),
        dir: jail_dir.into(),
        logs: "/lab/vm/firecracker/a".into(),
        uid: 4_000_000,
        gid: 4_000_000,
        vcpus: 1,
        memory_mib: 512,
        memory_request_mib: 512,
        cpu_weight: 100,
        memory_limit: None,
        kernel: format!("{jail_dir}/vmlinux").into(),
        boot_args: String::new(),
        drives: Vec::new(),
        network: None,
        free_page_reporting: true,
    };
    let files = RestoreFiles {
        state: format!("{jail_dir}/vm.state").into(),
        memory: MemorySource::File(format!("{jail_dir}/vm.mem").into()),
        made_under: None,
    };
    let jail = Jail::new(&spec).unwrap();
    let bare = MemoryProfile::bare_metal();
    let body = load_request(&spec, &jail, &files, bare, true).unwrap();
    assert_eq!(body["clock_realtime"], true);
    assert_eq!(body["resume_vm"], false);
    let clock_as_saved = load_request(&spec, &jail, &files, bare, false).unwrap();
    assert_eq!(clock_as_saved["clock_realtime"], false);
    assert_eq!(body["snapshot_path"], "/vm.state");
    assert_eq!(body["mem_backend"]["backend_path"], "/vm.mem");
    assert_eq!(body["vsock_override"]["uds_path"], "/vsock.sock");
    assert!(body.get("network_overrides").is_none());

    spec.network = Some(Network {
        tap: "tap0".into(),
        mac: "06:00:ac:10:00:02".into(),
        namespace: None,
    });
    let body = load_request(&spec, &jail, &files, bare, true).unwrap();
    assert_eq!(
        body["network_overrides"],
        json!([{ "iface_id": "eth0", "host_dev_name": "tap0" }])
    );

    let outside = RestoreFiles {
        state: "/elsewhere/vm.state".into(),
        memory: MemorySource::File(format!("{jail_dir}/vm.mem").into()),
        made_under: None,
    };
    assert!(load_request(&spec, &jail, &outside, bare, true).is_err());
}

fn spec() -> VmSpec {
    VmSpec {
        name: "a".into(),
        dir: "/lab/vm/firecracker/a/root".into(),
        logs: "/lab/vm/firecracker/a".into(),
        uid: 4_000_000,
        gid: 4_000_000,
        vcpus: 2,
        memory_mib: 512,
        memory_request_mib: 512,
        cpu_weight: 100,
        memory_limit: None,
        kernel: "/lab/vm/firecracker/a/root/vmlinux".into(),
        boot_args: String::new(),
        drives: Vec::new(),
        network: None,
        free_page_reporting: true,
    }
}

/// The host gets back what the guest frees on a disk it may write, and the
/// guest's flushes reach the host's disk; a read-only drive takes no
/// discard, which Firecracker refuses for one, and has nothing to flush. A
/// scratch drive takes discards but offers the guest no flush (ADR 48).
#[test]
fn writable_drives_take_the_guests_discards_and_flushes() {
    let mut drive = Drive {
        id: "rootfs".into(),
        path: "/lab/vm/firecracker/a/root/rootfs.ext4".into(),
        root: true,
        read_only: false,
        scratch: false,
    };
    let config = drive_config(&drive, Path::new("/rootfs.ext4"));
    assert_eq!(
        config,
        json!({
            "drive_id": "rootfs",
            "path_on_host": "/rootfs.ext4",
            "is_root_device": true,
            "is_read_only": false,
            "cache_type": "Writeback",
            "discard": true,
        })
    );
    drive.scratch = true;
    let config = drive_config(&drive, Path::new("/rootfs.ext4"));
    assert_eq!(
        config["cache_type"], "Unsafe",
        "a scratch drive takes no flushes"
    );
    assert_eq!(
        config["discard"], true,
        "it still gives back what the guest frees"
    );
    drive.scratch = false;
    drive.read_only = true;
    let config = drive_config(&drive, Path::new("/rootfs.ext4"));
    assert_eq!(config["is_read_only"], true);
    assert_eq!(config["discard"], false);
    assert_eq!(config["cache_type"], "Unsafe");
}

#[test]
fn the_profile_decides_page_size_and_dirty_tracking() {
    let bare = machine_config(&spec(), MemoryProfile::bare_metal());
    assert_eq!(bare["track_dirty_pages"], true);
    assert_eq!(bare["huge_pages"], "None");
    let nested = machine_config(&spec(), MemoryProfile::nested());
    assert_eq!(nested["track_dirty_pages"], false);
    assert_eq!(nested["huge_pages"], "2M");

    let jail = Jail::new(&spec()).unwrap();
    let paged = RestoreFiles {
        state: "/lab/vm/firecracker/a/root/vm.state".into(),
        memory: paged_source(),
        made_under: None,
    };
    let body = load_request(&spec(), &jail, &paged, MemoryProfile::nested(), true).unwrap();
    assert_eq!(body["mem_backend"]["backend_type"], "Uffd");
    assert_eq!(body["mem_backend"]["backend_path"], "/uffd.sock");
    assert_eq!(body["huge_pages"], "2M");
    assert_eq!(body["track_dirty_pages"], false);
    let body = load_request(&spec(), &jail, &paged, MemoryProfile::bare_metal(), true).unwrap();
    assert_eq!(body["huge_pages"], "None");
    assert_eq!(body["track_dirty_pages"], true);
}

#[test]
fn huge_pages_are_never_restored_from_a_mapped_file() {
    let mapped = MemorySource::File("/lab/vm/firecracker/a/root/vm.mem".into());
    assert_eq!(
        check_source(&mapped, MemoryProfile::nested()),
        Err(ProfileError::FileBackedHugePages)
    );
    assert_eq!(check_source(&mapped, MemoryProfile::bare_metal()), Ok(()));
    let paged = paged_source();
    assert_eq!(check_source(&paged, MemoryProfile::nested()), Ok(()));
}

#[test]
fn snapshots_are_durable_and_name_their_kind() {
    let jail = Jail::new(&spec()).unwrap();
    let files = SnapshotFiles {
        state: "/lab/vm/firecracker/a/root/diff.state".into(),
        memory: "/lab/vm/firecracker/a/root/diff.mem".into(),
    };
    let diff = create_request(&jail, &files, SnapshotKind::Diff).unwrap();
    assert_eq!(diff["snapshot_type"], "Diff");
    assert_eq!(diff["sync_snapshot_files"], true);
    assert_eq!(diff["mem_file_path"], "/diff.mem");
    assert_eq!(
        create_request(&jail, &files, SnapshotKind::Full).unwrap()["snapshot_type"],
        "Full"
    );
}

fn paged_source() -> MemorySource {
    MemorySource::Pager(crate::PagerSpec {
        socket: "/lab/vm/firecracker/a/root/uffd.sock".into(),
        dir: "/lab/vm/firecracker/a/pager".into(),
        program: "/usr/bin/compute-host".into(),
        args: vec!["pager".into()],
    })
}
