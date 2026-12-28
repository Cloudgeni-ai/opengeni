//! End-to-end lifecycle against a real Firecracker on a KVM host.
//!
//! Runs only when `COMPUTE_TEST_LAB` names a directory prepared by
//! `compute/lab/host-setup.sh` (it holds `bin/firecracker`, `vmlinux` and
//! `base.ext4`, whose guest runs a shell on vsock port 52), and only as root.
//! With `COMPUTE_TEST_REQUIRE=lab`, as on a gate, a test that cannot run
//! fails instead of skipping.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use compute_engine::cgroup::{Cgroup, OnlyCopy};
use compute_engine::firecracker::{Firecracker, FirecrackerConfig, FirecrackerVm};
use compute_engine::{
    CancellationToken, Completion, Drive, Engine, Found, MemorySource, RestoreFiles, RoomKept,
    SnapshotFiles, SnapshotKind, VmSpec, vsock,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const SHELL_PORT: u32 = 52;
/// Seconds until a guest timer armed before a save comes due: after the
/// restore, which follows the save by a few seconds.
const TIMER_AFTER_RESTORE: u32 = 12;

fn lab() -> Option<PathBuf> {
    let lab = std::env::var_os("COMPUTE_TEST_LAB").map(PathBuf::from);
    if lab.is_none() {
        let required = std::env::var("COMPUTE_TEST_REQUIRE").unwrap_or_default();
        assert!(
            !required.split(',').any(|listed| listed.trim() == "lab"),
            "a required test cannot run: COMPUTE_TEST_LAB is not set"
        );
        eprintln!("skipped: set COMPUTE_TEST_LAB to run against Firecracker");
    }
    lab
}

/// Runs `script` in the guest shell and returns its output and the time to
/// the first byte of it.
async fn exec(uds: &Path, script: &str) -> std::io::Result<(String, Duration)> {
    let started = Instant::now();
    let mut stream = vsock::connect(uds, SHELL_PORT).await?;
    stream
        .write_all(format!("{script}\nexit\n").as_bytes())
        .await?;
    let mut first = [0_u8; 1];
    let read = stream.read(&mut first).await?;
    let first_byte = started.elapsed();
    let mut output = first[..read].to_vec();
    stream.read_to_end(&mut output).await?;
    Ok((String::from_utf8_lossy(&output).into_owned(), first_byte))
}

async fn wait_for_shell(uds: &Path, timeout: Duration) -> Duration {
    let started = Instant::now();
    loop {
        if let Ok((output, _)) = exec(uds, "echo ready").await
            && output.contains("ready")
        {
            return started.elapsed();
        }
        assert!(
            started.elapsed() < timeout,
            "guest shell not ready within {timeout:?}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Fails unless the guest's wall clock agrees with the host's to the second.
async fn assert_guest_clock_is_current(uds: &Path) {
    let (output, _) = exec(uds, "date +%s").await.unwrap();
    let guest: u64 = output.trim().parse().unwrap();
    let host = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    assert!(
        guest.abs_diff(host) <= 1,
        "guest clock {guest} is not the host's {host}"
    );
}

/// The host's wall clock, in seconds.
fn host_now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs_f64()
}

/// Seconds since the guest booted, by its monotonic clock (`/proc/uptime`
/// reads the boot-time clock, which moves with the monotonic one in a guest
/// that never suspends itself), and the host's time when the reading arrived:
/// the guest shell takes a while to close after it answers.
async fn guest_uptime(uds: &Path) -> (f64, f64) {
    let asked = host_now();
    let (output, first_byte) = exec(uds, "cut -d' ' -f1 /proc/uptime").await.unwrap();
    (
        output.trim().parse().unwrap(),
        asked + first_byte.as_secs_f64(),
    )
}

/// Starts a guest timer: `sleep`, which counts on the monotonic clock, then
/// writes to `file` the guest's uptime when it started and when it fired.
async fn arm_guest_timer(uds: &Path, seconds: u32, file: &str) {
    exec(
        uds,
        &format!(
            "(up() {{ cut -d' ' -f1 /proc/uptime; }}; start=$(up); sleep {seconds}; \
             echo $start $(up) > {file}.part; mv {file}.part {file}) \
             < /dev/null > /dev/null 2>&1 &"
        ),
    )
    .await
    .unwrap();
}

/// The guest's uptime when the timer writing `file` started, and when it
/// fired.
async fn guest_timer_fired(uds: &Path, file: &str) -> (f64, f64) {
    let started = Instant::now();
    loop {
        let (output, _) = exec(uds, &format!("cat {file} 2>/dev/null")).await.unwrap();
        if let Some((start, fired)) = output.trim().split_once(' ') {
            return (start.parse().unwrap(), fired.parse().unwrap());
        }
        assert!(
            started.elapsed() < Duration::from_secs(60),
            "guest timer {file} never fired"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Processor time is what the host's activity rule reads: guest work must show
/// up in it, and a paused VM must use none. Leaves the VM running.
async fn assert_processor_time_follows_work(engine: &Firecracker, vm: &FirecrackerVm, uds: &Path) {
    let used_since = |earlier: Duration| {
        engine
            .cpu_time(vm)
            .unwrap()
            .checked_sub(earlier)
            .expect("processor time went backwards")
    };
    // The loop spins until the clock has passed two second boundaries, so for
    // at least one full second.
    let before = engine.cpu_time(vm).unwrap();
    exec(
        uds,
        "end=$(($(date +%s) + 2)); while [ $(date +%s) -lt $end ]; do :; done",
    )
    .await
    .unwrap();
    let busy = used_since(before);
    assert!(
        busy >= Duration::from_millis(500),
        "at least a second of guest work showed only {busy:?} of processor time"
    );
    engine.pause(vm).await.unwrap();
    let before = engine.cpu_time(vm).unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let paused = used_since(before);
    engine.resume(vm).await.unwrap();
    assert!(
        paused < Duration::from_millis(30),
        "a paused VM used {paused:?} of processor time"
    );
    eprintln!("processor time: busy loop {busy:?}, paused 300 ms {paused:?}");
}

/// Traffic is the other half of the activity rule: a guest writing its disk
/// must show up in it, and a paused VM must stay well under the default
/// 4 KiB a second. Leaves the VM running.
async fn assert_traffic_follows_io(engine: &Firecracker, vm: &FirecrackerVm, uds: &Path) {
    let before = engine.io_bytes(vm).unwrap();
    exec(
        uds,
        "dd if=/dev/zero of=/var/tmp/io-probe bs=1M count=8 conv=fsync 2>/dev/null; \
         rm -f /var/tmp/io-probe; sync",
    )
    .await
    .unwrap();
    let written = engine.io_bytes(vm).unwrap().saturating_sub(before);
    assert!(
        written >= 8 << 20,
        "writing 8 MiB to disk showed only {written} bytes of traffic"
    );
    engine.pause(vm).await.unwrap();
    let before = engine.io_bytes(vm).unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let paused = engine.io_bytes(vm).unwrap().saturating_sub(before);
    engine.resume(vm).await.unwrap();
    assert!(paused < 1024, "a paused VM moved {paused} bytes in 300 ms");
    eprintln!("traffic: 8 MiB write {written} bytes, paused 300 ms {paused} bytes");
}

/// The host books a running disk by what its VMM writes: every byte a
/// guest writes to its disk counts among the VMM's writes once they have
/// returned, which the VMM answers for promptly. Leaves the VM running.
async fn assert_disk_writes_are_counted(engine: &Firecracker, vm: &FirecrackerVm, uds: &Path) {
    let before = engine.writes(vm).unwrap();
    exec(
        uds,
        "dd if=/dev/urandom of=/var/tmp/write-probe bs=1M count=16 conv=fsync 2>/dev/null; sync",
    )
    .await
    .unwrap();
    let asked = Instant::now();
    engine.settle_writes(vm).await.unwrap();
    let settled = asked.elapsed();
    let wrote = engine.writes(vm).unwrap().since(before);
    exec(uds, "rm -f /var/tmp/write-probe; sync").await.unwrap();
    assert!(
        wrote.bytes >= 16 << 20 && wrote.calls > 0,
        "writing 16 MiB to disk counted only {wrote:?}"
    );
    assert!(
        settled < Duration::from_millis(100),
        "an idle VM's writes took {settled:?} to settle"
    );
    eprintln!("writes: 16 MiB write counted {wrote:?}, settled in {settled:?}");
}

/// Bytes the host's file `disk` takes on its file system.
fn allocated(disk: &Path) -> u64 {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(disk).unwrap().blocks() * 512
}

/// What the guest frees on its disk, the host gets back once the guest
/// trims it: the drive takes discards, and keeps taking them in a VM
/// restored from a snapshot.
async fn assert_trimmed_space_returns(uds: &Path, disk: &Path) {
    const PROBE: u64 = 64 << 20;
    exec(uds, "head -c 64M /dev/urandom > /root/trim-probe && sync")
        .await
        .unwrap();
    let written = allocated(disk);
    let (output, _) = exec(
        uds,
        "rm /root/trim-probe && sync && fstrim -m 1M / && echo trimmed",
    )
    .await
    .unwrap();
    assert!(output.contains("trimmed"), "fstrim failed: {output}");
    let trimmed = allocated(disk);
    eprintln!(
        "trim: the disk took {} MiB with a 64 MiB file, {} MiB once it was deleted and trimmed",
        written >> 20,
        trimmed >> 20
    );
    assert!(
        written.saturating_sub(trimmed) >= PROBE * 3 / 4,
        "trimming gave back only {} of 64 MiB",
        written.saturating_sub(trimmed) >> 20
    );
}

/// A VM's spec in the jail layout the jailer expects, with its own copy of
/// the base disk and a hard link to the lab kernel.
fn jailed_spec(lab: &Path, name: &str, uid: u32) -> VmSpec {
    jailed_spec_in(lab, &lab.join("rust-test/vm/firecracker"), name, uid)
}

/// [`jailed_spec`] with the VM's directory under `root`, which must end in
/// `firecracker` as the jail expects and may be on another file system
/// than the lab: the base disk is then copied block by block and the
/// kernel copied too.
fn jailed_spec_in(lab: &Path, root: &Path, name: &str, uid: u32) -> VmSpec {
    let dir = root.join(name);
    let jail = dir.join("root");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&jail).unwrap();
    let rootfs = jail.join("rootfs.ext4");
    let copied = std::process::Command::new("cp")
        .arg("--reflink=auto")
        .arg("--sparse=always")
        .arg(lab.join("base.ext4"))
        .arg(&rootfs)
        .status()
        .unwrap();
    assert!(copied.success());
    let kernel = jail.join("vmlinux");
    std::fs::hard_link(lab.join("vmlinux"), &kernel)
        .or_else(|_| std::fs::copy(lab.join("vmlinux"), &kernel).map(drop))
        .unwrap();
    VmSpec {
        name: name.to_owned(),
        dir: jail,
        logs: dir,
        uid,
        gid: uid,
        vcpus: 2,
        memory_mib: 2048,
        memory_request_mib: 2048,
        cpu_weight: 200,
        memory_limit: None,
        kernel,
        boot_args: "console=ttyS0 reboot=k panic=1 quiet loglevel=1".into(),
        drives: vec![Drive {
            id: "rootfs".into(),
            path: rootfs,
            root: true,
            read_only: false,
            scratch: false,
        }],
        network: None,
        free_page_reporting: true,
    }
}

fn engine(lab: &Path) -> Firecracker {
    Firecracker::new(FirecrackerConfig {
        firecracker: lab.join("bin/firecracker"),
        retained: Vec::new(),
        jailer: lab.join("bin/jailer"),
        cgroup_parent: "/sys/fs/cgroup/compute-test".into(),
    })
    .unwrap()
}

/// Owner and command name of process `pid`.
fn owner_and_name(pid: i32) -> (u32, String) {
    use std::os::unix::fs::MetadataExt;
    let owner = std::fs::metadata(format!("/proc/{pid}")).unwrap().uid();
    let name = std::fs::read_to_string(format!("/proc/{pid}/comm")).unwrap();
    (owner, name.trim().to_owned())
}

/// Runs `program` with `args`, failing the test unless it succeeds, and
/// returns its output.
fn run(program: &str, args: &[&str]) -> String {
    let output = std::process::Command::new(program)
        .args(args)
        .output()
        .unwrap_or_else(|error| panic!("{program}: {error}"));
    assert!(
        output.status.success(),
        "{program} {args:?}: {}: {}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).into_owned()
}

/// An XFS file system on a device-mapper target over a loop device, whose
/// power can be cut: [`PowerCut::cut`] swaps the target for one that fails
/// every request, without flushing anything first, so whatever the host
/// had not yet made durable never reaches the device, as when a host loses
/// power; [`PowerCut::restore`] mounts again what the device holds.
struct PowerCut {
    image: PathBuf,
    mount: PathBuf,
    target: String,
    device: String,
    sectors: String,
}

impl PowerCut {
    fn new(lab: &Path, name: &str) -> Self {
        let dir = lab.join("rust-test/power-cut");
        std::fs::create_dir_all(&dir).unwrap();
        let image = dir.join(format!("{name}.img"));
        let mount = dir.join(name);
        std::fs::create_dir_all(&mount).unwrap();
        let image_path = image.to_str().unwrap();
        run("truncate", &["--size=16G", image_path]);
        let device = run("losetup", &["--find", "--show", image_path])
            .trim()
            .to_owned();
        let sectors = run("blockdev", &["--getsz", &device]).trim().to_owned();
        let disk = Self {
            image,
            mount,
            target: format!("compute-test-{name}"),
            device,
            sectors,
        };
        run(
            "dmsetup",
            &["create", &disk.target, "--table", &disk.table("linear")],
        );
        run("mkfs.xfs", &["-q", &disk.mapped()]);
        disk.mount();
        disk
    }

    fn mapped(&self) -> String {
        format!("/dev/mapper/{}", self.target)
    }

    fn table(&self, kind: &str) -> String {
        if kind == "linear" {
            format!("0 {} linear {} 0", self.sectors, self.device)
        } else {
            format!("0 {} error", self.sectors)
        }
    }

    fn mount(&self) {
        run("mount", &[&self.mapped(), self.mount.to_str().unwrap()]);
    }

    fn swap(&self, kind: &str, flush: bool) {
        let mut suspend = vec!["suspend"];
        if !flush {
            // Neither waits for nor freezes the file system: a freeze
            // would write back the very data the cut is to lose.
            suspend.extend(["--noflush", "--nolockfs"]);
        }
        suspend.push(&self.target);
        run("dmsetup", &suspend);
        run(
            "dmsetup",
            &["load", &self.target, "--table", &self.table(kind)],
        );
        run("dmsetup", &["resume", &self.target]);
    }

    fn cut(&self) {
        self.swap("error", false);
    }

    /// Unmounts what the cut left, dropping the host's page cache of it,
    /// gives the device back and mounts it again: the file system recovers
    /// from its log, as after a reboot.
    fn restore(&self) {
        let mount = self.mount.to_str().unwrap();
        let unmounted = std::process::Command::new("umount")
            .arg(mount)
            .status()
            .unwrap();
        if !unmounted.success() {
            run("umount", &["--lazy", mount]);
        }
        self.swap("linear", true);
        self.mount();
    }
}

impl Drop for PowerCut {
    fn drop(&mut self) {
        let check = self.mount.with_extension("check");
        let _ = std::process::Command::new("umount")
            .arg(&check)
            .stderr(std::process::Stdio::null())
            .status();
        let _ = std::fs::remove_dir(&check);
        let _ = std::process::Command::new("umount")
            .arg("--lazy")
            .arg(&self.mount)
            .status();
        let _ = std::process::Command::new("dmsetup")
            .args(["remove", &self.target])
            .status();
        let _ = std::process::Command::new("losetup")
            .args(["--detach", &self.device])
            .status();
        let _ = std::fs::remove_file(&self.image);
        let _ = std::fs::remove_dir(&self.mount);
    }
}

/// What the guest writes before its host's power is cut: each line of a
/// log, each file and its directory entry is made durable with `fsync`
/// before the next, and the count is printed only once the last returned.
const DURABLE_WRITES: &str = r#"python3 - <<'PY'
import os
os.makedirs("/root/power-cut", exist_ok=True)
log = os.open("/root/power-cut.log", os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
files = os.open("/root/power-cut", os.O_RDONLY)
for i in range(1, 201):
    os.write(log, b"%d\n" % i)
    os.fsync(log)
    f = os.open("/root/power-cut/%d" % i, os.O_WRONLY | os.O_CREAT, 0o644)
    os.write(f, os.urandom(8192))
    os.fsync(f)
    os.close(f)
    os.fsync(files)
print("durable", i)
PY"#;

/// What a guest made durable survives its host losing power: the drive
/// passes the guest's flushes on to the host's disk, so every `fsync` that
/// returned before the cut finds its data there after it, and the guest's
/// file system needs nothing beyond replaying its journal. With
/// Firecracker's default drives (`Unsafe`) the same run lost every write
/// since the boot (`compute/docs/measurements.md`, "Disk flushes").
#[tokio::test(flavor = "multi_thread")]
async fn what_a_guest_made_durable_survives_its_host_losing_power() {
    let Some(lab) = lab() else { return };
    let name = format!("power-cut-test-{}", std::process::id());
    let disk = PowerCut::new(&lab, &name);
    let spec = jailed_spec_in(&lab, &disk.mount.join("vm/firecracker"), &name, 3_900_005);
    let rootfs = spec.drives[0].path.clone();
    let uds = spec.vsock_path();
    let engine = engine(&lab);
    let vm = engine.boot(&spec).await.unwrap();
    wait_for_shell(&uds, Duration::from_secs(60)).await;
    // What the boot wrote is made durable outside the guest too, so only
    // the writes below are at stake.
    exec(&uds, "sync").await.unwrap();
    run("sync", &["--file-system", rootfs.to_str().unwrap()]);
    let (output, _) = exec(&uds, DURABLE_WRITES).await.unwrap();
    assert!(
        output.contains("durable 200"),
        "the guest's writes: {output}"
    );

    disk.cut();
    // The VMM ends either way; releasing what it held may meet the cut.
    if let Err(error) = engine.stop(vm).await {
        eprintln!("power cut: stopping the VM after the cut: {error}");
    }
    disk.restore();

    // Mounting replays the guest's journal, as the guest's kernel would.
    let check = disk.mount.with_extension("check");
    std::fs::create_dir_all(&check).unwrap();
    run(
        "mount",
        &[
            "-o",
            "loop",
            rootfs.to_str().unwrap(),
            check.to_str().unwrap(),
        ],
    );
    let log = std::fs::read_to_string(check.join("root/power-cut.log")).unwrap_or_default();
    let files = std::fs::read_dir(check.join("root/power-cut")).map_or(0, |entries| {
        entries
            .filter(|entry| {
                entry
                    .as_ref()
                    .is_ok_and(|entry| entry.metadata().is_ok_and(|meta| meta.len() == 8192))
            })
            .count()
    });
    run("umount", &[check.to_str().unwrap()]);
    let fsck = std::process::Command::new("e2fsck")
        .args(["-f", "-n"])
        .arg(&rootfs)
        .output()
        .unwrap();
    eprintln!(
        "power cut: {} of 200 log lines and {files} of 200 files survived; e2fsck {}",
        log.lines().count(),
        fsck.status
    );
    assert_eq!(
        log.lines().map(str::to_owned).collect::<Vec<_>>(),
        (1..=200).map(|i| i.to_string()).collect::<Vec<_>>(),
        "durable log lines were lost"
    );
    assert_eq!(files, 200, "durable files were lost");
    assert!(
        fsck.status.success(),
        "the guest's file system needs repair after its journal's replay: {}",
        String::from_utf8_lossy(&fsck.stdout)
    );
    drop(disk);
}

#[tokio::test(flavor = "multi_thread")]
#[allow(clippy::too_many_lines)]
async fn boot_pause_compress_snapshot_restore() {
    let Some(lab) = lab() else { return };
    let name = format!("engine-test-{}", std::process::id());
    let engine = engine(&lab);
    assert!(
        engine
            .runtime()
            .starts_with("Firecracker snapshot format v"),
        "{}",
        engine.runtime()
    );
    let spec = jailed_spec(&lab, &name, 3_900_001);
    let dir = spec.logs.clone();
    let uds = spec.vsock_path();

    let started = Instant::now();
    let vm = engine.boot(&spec).await.unwrap();
    let booted = started.elapsed();
    assert_eq!(
        owner_and_name(vm.pid()),
        (spec.uid, "firecracker".to_owned())
    );
    let parent = std::fs::read_to_string(format!("/proc/{}/stat", vm.pid())).unwrap();
    let parent: i32 = parent
        .rsplit(')')
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    assert_ne!(
        parent,
        i32::try_from(std::process::id()).unwrap(),
        "the VMM is our child"
    );
    let ready = wait_for_shell(&uds, Duration::from_secs(60)).await;
    eprintln!("boot: VMM configured in {booted:?}, guest shell ready {ready:?} later");
    let (output, _) = exec(&uds, "echo marker > /root/marker && uname -r")
        .await
        .unwrap();
    assert_ne!(output.trim(), "");
    let awake = engine.resident_bytes(&vm).unwrap();
    assert_processor_time_follows_work(&engine, &vm, &uds).await;
    assert_traffic_follows_io(&engine, &vm, &uds).await;
    assert_disk_writes_are_counted(&engine, &vm, &uds).await;
    assert_trimmed_space_returns(&uds, &spec.drives[0].path).await;

    // A timer that comes due while the VM is paused fires as soon as it
    // resumes, and the guest's clocks count the paused time. Guest uptimes
    // map to host time through one reading of both clocks.
    let (uptime_before, host_before) = guest_uptime(&uds).await;
    let on_host = |uptime: f64| host_before + (uptime - uptime_before);
    arm_guest_timer(&uds, 1, "/root/timer-paused").await;
    let started = Instant::now();
    engine.pause(&vm).await.unwrap();
    let pause = started.elapsed();
    let started = Instant::now();
    let completion = engine
        .compress(&vm, &CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(completion, Completion::Finished);
    let compress = started.elapsed();
    let compressed = engine.resident_bytes(&vm).unwrap();
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let resumed_at = host_now();
    let started = Instant::now();
    engine.resume(&vm).await.unwrap();
    let (output, first_byte) = exec(&uds, "cat /root/marker").await.unwrap();
    assert_eq!(output.trim(), "marker");
    eprintln!(
        "pause {pause:?}; compress {compress:?}: {} MiB -> {} MiB; resume to first byte {first_byte:?}, done {:?}",
        awake >> 20,
        compressed >> 20,
        started.elapsed()
    );
    assert!(compressed < awake, "compression freed nothing");
    let (uptime_after, host_after) = guest_uptime(&uds).await;
    let (guest_passed, host_passed) = (uptime_after - uptime_before, host_after - host_before);
    let (_, fired) = guest_timer_fired(&uds, "/root/timer-paused").await;
    let after_resume = on_host(fired) - resumed_at;
    eprintln!(
        "across a pause: guest clock moved {guest_passed:.2} s while the host's moved \
         {host_passed:.2} s; a timer due while paused fired {after_resume:.2} s after resume"
    );
    assert!(
        (guest_passed - host_passed).abs() < 0.5,
        "the guest's clock moved {guest_passed} s across a pause that took {host_passed} s"
    );
    assert!(
        (-0.2..1.0).contains(&after_resume),
        "a timer due while paused fired {after_resume} s after resume"
    );

    let files = SnapshotFiles {
        state: spec.dir.join("vm.state"),
        memory: spec.dir.join("vm.mem"),
    };
    // The same across a save and restore: one timer comes due while the VM
    // is saved, one after it is back.
    let (uptime_before, host_before) = guest_uptime(&uds).await;
    let on_host = |uptime: f64| host_before + (uptime - uptime_before);
    arm_guest_timer(&uds, TIMER_AFTER_RESTORE, "/root/timer-later").await;
    arm_guest_timer(&uds, 1, "/root/timer-saved").await;
    engine.pause(&vm).await.unwrap();
    let started = Instant::now();
    // A fresh boot's memory source is all zeros, so its first diff stands
    // alone: every page the guest ever wrote is in it.
    engine
        .snapshot(&vm, &files, SnapshotKind::Diff)
        .await
        .unwrap();
    let snapshot = started.elapsed();
    engine.stop(vm).await.unwrap();
    // Long enough that a clock left standing during the save is caught below.
    tokio::time::sleep(Duration::from_secs(3)).await;
    let started = Instant::now();
    let restore_files = RestoreFiles {
        state: files.state.clone(),
        memory: MemorySource::File(files.memory.clone()),
        made_under: None,
    };
    let vm = engine.restore(&spec, &restore_files).await.unwrap();
    let restored_at = host_now();
    engine.resume(&vm).await.unwrap();
    let restore = started.elapsed();
    let (output, first_byte) = exec(&uds, "cat /root/marker").await.unwrap();
    assert_eq!(
        output.trim(),
        "marker",
        "state did not survive the snapshot"
    );
    assert_guest_clock_is_current(&uds).await;
    eprintln!(
        "snapshot {snapshot:?}; restore {restore:?}; first byte after restore {first_byte:?}; total {:?}",
        started.elapsed()
    );
    let (uptime_after, host_after) = guest_uptime(&uds).await;
    let (guest_passed, host_passed) = (uptime_after - uptime_before, host_after - host_before);
    let (_, overdue) = guest_timer_fired(&uds, "/root/timer-saved").await;
    let after_restore = on_host(overdue) - restored_at;
    let (start, fired) = guest_timer_fired(&uds, "/root/timer-later").await;
    let late_by = fired - start - f64::from(TIMER_AFTER_RESTORE);
    eprintln!(
        "across a save: guest clock moved {guest_passed:.2} s while the host's moved \
         {host_passed:.2} s; a timer due while saved fired {after_restore:.2} s after \
         restore; one due after it fired {late_by:.2} s late"
    );
    assert!(
        (guest_passed - host_passed).abs() < 1.0,
        "the guest's clock moved {guest_passed} s across a save that took {host_passed} s"
    );
    assert!(
        (-0.2..1.0).contains(&after_restore),
        "a timer due while saved fired {after_restore} s after restore"
    );
    // /proc/uptime counts hundredths: its two readings can understate the
    // time the timer slept by one, and the subtraction then lands a hair
    // below it (-1.8e-15 for a timer that fired on time).
    assert!(
        (-0.0101..0.5).contains(&late_by),
        "a timer due after the restore fired {late_by} s late"
    );
    assert_trimmed_space_returns(&uds, &spec.drives[0].path).await;

    let cgroup = vm.cgroup().path().to_owned();
    engine.stop(vm).await.unwrap();
    assert!(!cgroup.exists(), "cgroup left behind");
    std::fs::remove_dir_all(&dir).unwrap();
}

/// A VM outlives the engine instance that started it, and a new instance
/// takes it back with its guest's running programs intact, and with the
/// open file the first one had kept for it. The VM's end ends its holder,
/// and a holder left after its VMM died does not stop a clean-up.
#[tokio::test(flavor = "multi_thread")]
async fn a_new_engine_adopts_a_running_vm_without_disturbing_it() {
    let Some(lab) = lab() else { return };
    let name = format!("adopt-test-{}", std::process::id());
    let spec = jailed_spec(&lab, &name, 3_900_002);
    let uds = spec.vsock_path();
    let first = engine(&lab);
    let vm = first.boot(&spec).await.unwrap();
    wait_for_shell(&uds, Duration::from_secs(60)).await;
    // A process that lives only in guest memory.
    let (output, _) = exec(&uds, "(sleep 1000 &) ; pgrep -n sleep").await.unwrap();
    let guest_pid = output.trim().to_owned();
    assert_ne!(guest_pid, "");
    let pid = vm.pid();
    let disk = std::fs::File::open(&spec.drives[0].path).unwrap();
    first
        .hold(&vm, disk.try_clone().unwrap().into())
        .await
        .unwrap();
    // As an earlier agent may have rounded its request otherwise.
    let weight = std::path::Path::new("/sys/fs/cgroup/compute-test")
        .join(&name)
        .join("cpu.weight");
    std::fs::write(&weight, "7").unwrap();
    // The agent goes away: its handles are dropped, nothing is stopped.
    drop(vm);
    drop(first);

    let second = engine(&lab);
    let (vm, found) = second.adopt(&spec).await.unwrap().expect("VM not adopted");
    assert_eq!(found, Found::Running);
    assert_eq!(vm.pid(), pid);
    assert_eq!(
        std::fs::read_to_string(&weight).unwrap().trim(),
        spec.cpu_weight.to_string(),
        "an adopted VM gets today's processor share"
    );
    let kept = std::fs::File::from(second.held(&vm).await.unwrap().expect("nothing kept"));
    // One open file description: a status flag set through one descriptor
    // shows through the other.
    let flags = rustix::fs::fcntl_getfl(&kept).unwrap();
    assert!(!flags.contains(rustix::fs::OFlags::APPEND));
    rustix::fs::fcntl_setfl(&disk, flags | rustix::fs::OFlags::APPEND).unwrap();
    assert!(
        rustix::fs::fcntl_getfl(&kept)
            .unwrap()
            .contains(rustix::fs::OFlags::APPEND)
    );
    drop(kept);
    let (output, _) = exec(&uds, &format!("cat /proc/{guest_pid}/comm"))
        .await
        .unwrap();
    assert_eq!(output.trim(), "sleep", "the guest lost its programs");

    second.pause(&vm).await.unwrap();
    drop(vm);
    let (vm, found) = engine(&lab).adopt(&spec).await.unwrap().unwrap();
    assert_eq!(found, Found::Paused);
    second.resume(&vm).await.unwrap();
    let (output, _) = exec(&uds, "echo still here").await.unwrap();
    assert_eq!(output.trim(), "still here");

    let cgroup = vm.cgroup().path().to_owned();
    second.stop(vm).await.unwrap();
    assert!(!cgroup.exists(), "cgroup left behind");
    assert!(second.adopt(&spec).await.unwrap().is_none());

    // A VMM that dies leaves its holder behind, which ends with it.
    let vm = second.boot(&spec).await.unwrap();
    second
        .hold(&vm, disk.try_clone().unwrap().into())
        .await
        .unwrap();
    let pid = rustix::process::Pid::from_raw(vm.pid()).unwrap();
    rustix::process::kill_process(pid, rustix::process::Signal::KILL).unwrap();
    vm.exited().await;
    drop(vm);
    assert!(
        engine(&lab).adopt(&spec).await.unwrap().is_none(),
        "a dead VMM was taken back"
    );
    assert!(!cgroup.exists(), "the holder outlived its VM");
    for leftover in ["firecracker", "firecracker.pid", "dev", "api.sock"] {
        assert!(
            !spec.dir.join(leftover).exists(),
            "{leftover} left in the jail"
        );
    }
    std::fs::remove_dir_all(&spec.logs).unwrap();
}

/// A launch counts once the engine saw the VMM running: a jailer that fails
/// before starting one is no launch, a VMM that then refuses its snapshot is
/// one.
#[tokio::test(flavor = "multi_thread")]
async fn only_a_vmm_seen_running_counts_as_a_launch() {
    let Some(lab) = lab() else { return };
    let name = format!("launch-test-{}", std::process::id());
    let spec = jailed_spec(&lab, &name, 3_900_003);
    let failing = Firecracker::new(FirecrackerConfig {
        firecracker: lab.join("bin/firecracker"),
        retained: Vec::new(),
        jailer: "/bin/false".into(),
        cgroup_parent: "/sys/fs/cgroup/compute-test".into(),
    })
    .unwrap();
    let error = failing.boot(&spec).await.unwrap_err();
    assert!(!error.launched, "a jailer that failed counted: {error}");

    let state = spec.dir.join("vm.state");
    let memory = spec.dir.join("vm.mem");
    std::fs::write(&state, b"not a snapshot").unwrap();
    std::fs::write(&memory, vec![0_u8; 4096]).unwrap();
    let files = RestoreFiles {
        state,
        memory: MemorySource::File(memory),
        made_under: None,
    };
    let error = engine(&lab).restore(&spec, &files).await.unwrap_err();
    assert!(
        error.launched,
        "a VMM that refused its snapshot did not count: {error}"
    );
    std::fs::remove_dir_all(&spec.logs).unwrap();
}

/// A VM started into the group an earlier VM of its name left behind (a
/// group's removal gives up while the kernel still holds it) starts
/// unmarked, whatever mark as its sandbox's only copy that VM had: the
/// guard would otherwise leave running a VM whose sandbox has a copy.
#[tokio::test(flavor = "multi_thread")]
async fn a_vm_started_into_a_group_left_behind_starts_unmarked() {
    let Some(lab) = lab() else { return };
    let name = format!("mark-test-{}", std::process::id());
    let spec = jailed_spec(&lab, &name, 3_900_004);
    let engine = engine(&lab);
    let left = Cgroup::at(Path::new("/sys/fs/cgroup/compute-test").join(&name));
    let _ = std::fs::remove_dir(left.path());
    std::fs::create_dir(left.path()).unwrap();
    left.set_only_copy(true).unwrap();
    assert_eq!(left.only_copy().unwrap(), OnlyCopy::Yes);

    let vm = engine.boot(&spec).await.unwrap();
    assert_eq!(
        vm.cgroup().path(),
        left.path(),
        "started into the group left"
    );
    assert_eq!(vm.cgroup().only_copy().unwrap(), OnlyCopy::No);
    engine.set_only_copy(&vm, true).unwrap();
    assert_eq!(vm.cgroup().only_copy().unwrap(), OnlyCopy::Yes);

    let cgroup = vm.cgroup().path().to_owned();
    engine.stop(vm).await.unwrap();
    assert!(!cgroup.exists(), "cgroup left behind");
    std::fs::remove_dir_all(&spec.logs).unwrap();
}

/// Page cache charged to the VMs' group, as their disks and VMs that ended
/// leave it, is dropped once it fills the reserve under their limit, and
/// only by what the reserve lacks (ADR 24).
#[tokio::test(flavor = "multi_thread")]
async fn the_vms_reserve_is_kept_free_of_page_cache() {
    const MIB: u64 = 1 << 20;
    const RESERVE: u64 = 512 * MIB;
    let Some(lab) = lab() else { return };
    let parent = PathBuf::from(format!(
        "/sys/fs/cgroup/compute-test-room-{}",
        std::process::id()
    ));
    let engine = Firecracker::new(FirecrackerConfig {
        firecracker: lab.join("bin/firecracker"),
        retained: Vec::new(),
        jailer: lab.join("bin/jailer"),
        cgroup_parent: parent.clone(),
    })
    .unwrap();
    // 1 GiB of clean cache, written and read by a group under the VMs'
    // that then ends, leaving its cache to them: twice the reserve, so
    // that dropping all of it shows.
    let ended = parent.join("ended");
    std::fs::create_dir(&ended).unwrap();
    let file = lab.join(format!("room-cache-{}", std::process::id()));
    let script = format!(
        "echo $$ > {group}/cgroup.procs && dd if=/dev/zero of={file} bs=1M count=1024 \
         conv=fsync status=none && cat {file} > /dev/null",
        group = ended.display(),
        file = file.display(),
    );
    let status = std::process::Command::new("sh")
        .args(["-c", &script])
        .status()
        .unwrap();
    assert!(status.success(), "{script}: {status}");
    std::fs::remove_dir(&ended).unwrap();
    let current = || -> u64 {
        std::fs::read_to_string(parent.join("memory.current"))
            .unwrap()
            .trim()
            .parse()
            .unwrap()
    };
    let before = current();
    assert!(
        before >= 800 * MIB,
        "the cache was not left to the VMs' group: {before} bytes"
    );
    // A limit that leaves 128 MiB of the reserve free.
    let high = before + 128 * MIB;
    let engine = engine.with_memory_high(Some(high)).unwrap();
    let RoomKept::Dropping(asked) = engine.keep_memory_room(RESERVE) else {
        panic!("nothing was dropped with 128 MiB of a 512 MiB reserve free");
    };
    assert!(
        asked.abs_diff(RESERVE - 128 * MIB) <= 16 * MIB,
        "asked {asked} bytes"
    );
    let deadline = Instant::now() + Duration::from_secs(10);
    while high.saturating_sub(current()) + 16 * MIB < RESERVE {
        if engine.keep_memory_room(RESERVE) == RoomKept::Unsupported {
            eprintln!("skipped: this kernel cannot drop page cache alone (Linux 6.9)");
            break;
        }
        assert!(
            Instant::now() < deadline,
            "the reserve was never freed: {} bytes free of {RESERVE}",
            high.saturating_sub(current())
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let after = current();
    eprintln!(
        "room: asked {} MiB, dropped {} MiB of {} MiB, {} MiB of the reserve free",
        asked / MIB,
        before.saturating_sub(after) / MIB,
        before / MIB,
        high.saturating_sub(after) / MIB
    );
    if high.saturating_sub(after) + 16 * MIB >= RESERVE {
        // Some kernels take more than a write asks (Linux 7.0 with the
        // multi-generation LRU takes about half the cache per write), so
        // the drop is held only to leaving a good share of the cache.
        assert!(
            after >= before / 4,
            "dropped {} bytes of {before} for {asked} asked",
            before.saturating_sub(after)
        );
        assert_eq!(engine.keep_memory_room(RESERVE), RoomKept::Free);
    }
    let _ = engine.with_memory_high(None);
    let _ = std::fs::remove_file(&file);
    let _ = std::fs::remove_dir(&parent);
}

/// Page cache a VM keeps under its `memory.min` is not free room and is
/// left alone while the reserve is kept, until the host asks for it in
/// place of ending something: then it goes, only until the reserve is
/// free, and is counted as kept no more (ADR 44).
#[tokio::test(flavor = "multi_thread")]
async fn cache_a_vm_keeps_is_dropped_only_when_asked_for() {
    const MIB: u64 = 1 << 20;
    const RESERVE: u64 = 512 * MIB;
    let Some(lab) = lab() else { return };
    let parent = PathBuf::from(format!(
        "/sys/fs/cgroup/compute-test-kept-{}",
        std::process::id()
    ));
    let engine = Firecracker::new(FirecrackerConfig {
        firecracker: lab.join("bin/firecracker"),
        retained: Vec::new(),
        jailer: lab.join("bin/jailer"),
        cgroup_parent: parent.clone(),
    })
    .unwrap();
    let spec = jailed_spec(
        &lab,
        &format!("kept-test-{}", std::process::id()),
        3_900_006,
    );
    let vm = engine.boot(&spec).await.unwrap();
    // A neighbour that keeps 1 GiB of clean cache, all it holds, and lives
    // on.
    let neighbour = Cgroup::at(parent.join("neighbour"));
    std::fs::create_dir(neighbour.path()).unwrap();
    let file = lab.join(format!("kept-cache-{}", std::process::id()));
    let script = format!(
        "echo $$ > {group}/cgroup.procs && dd if=/dev/zero of={file} bs=1M count=1024 \
         conv=fsync status=none && cat {file} > /dev/null",
        group = neighbour.path().display(),
        file = file.display(),
    );
    let status = std::process::Command::new("sh")
        .args(["-c", &script])
        .status()
        .unwrap();
    assert!(status.success(), "{script}: {status}");
    std::fs::write(
        neighbour.path().join("memory.min"),
        (2048 * MIB).to_string(),
    )
    .unwrap();
    std::fs::write(parent.join("memory.min"), (4096 * MIB).to_string()).unwrap();
    let group = Cgroup::at(parent.clone());
    // Booting the VM read a gigabyte of images on some machines, which
    // nobody keeps: gone first, or dropping it would free the reserve alone.
    let deadline = Instant::now() + Duration::from_secs(10);
    let unkept = || {
        let kept = neighbour.droppable_cache().unwrap();
        group.droppable_cache().unwrap().saturating_sub(kept)
    };
    while unkept() > 64 * MIB && Instant::now() < deadline {
        let _ = group.drop_cache(unkept());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let before = group.memory_current().unwrap();
    // 128 MiB of the reserve free under the high, and the wall 256 above.
    let high = before + 128 * MIB;
    let engine = engine
        .with_memory_high(Some(high))
        .unwrap()
        .with_memory_max(Some(high + 256 * MIB))
        .unwrap();
    let wall = engine.memory_wall().unwrap().unwrap();
    assert!(wall.kept_cache >= 900 * MIB, "{wall:?}");
    // Cache nobody keeps, such as what booting the VM read, is room.
    let droppable = group.droppable_cache().unwrap();
    let unkept = droppable.saturating_sub(wall.kept_cache);
    assert!(
        wall.room <= (384 + 128) * MIB + unkept,
        "kept cache is no room: {wall:?}, {unkept} bytes kept by nobody"
    );
    engine.keep_memory_room(RESERVE);
    tokio::time::sleep(Duration::from_secs(1)).await;
    let kept = engine.memory_wall().unwrap().unwrap().kept_cache;
    assert!(kept >= 900 * MIB, "taken without being asked for: {kept}");

    engine.drop_kept_cache(&vm, RESERVE);
    let deadline = Instant::now() + Duration::from_secs(10);
    let free = || high.saturating_sub(group.memory_current().unwrap());
    while free() + 16 * MIB < RESERVE {
        if engine.keep_memory_room(RESERVE) == RoomKept::Unsupported {
            eprintln!("skipped: this kernel cannot drop page cache alone (Linux 6.9)");
            break;
        }
        assert!(Instant::now() < deadline, "{} bytes free", free());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let after = engine.memory_wall().unwrap().unwrap();
    eprintln!("kept: {wall:?}, after the drop {after:?}, {} free", free());
    assert!(after.kept_cache < wall.kept_cache);
    engine.stop(vm).await.unwrap();
    let _ = std::fs::remove_file(&file);
    let _ = std::fs::remove_dir(neighbour.path());
    let _ = std::fs::remove_dir(&parent);
    let _ = std::fs::remove_dir_all(&spec.logs);
}
