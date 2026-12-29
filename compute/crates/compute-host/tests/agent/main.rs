//! The host agent against a fake engine whose guest keeps memory and disk
//! state, so tests can check exactly what survives each kind of sleep,
//! crash and restart, and that the agent never drives a VM illegally.

use std::collections::{HashMap, HashSet};
use std::future::ready;
use std::os::fd::OwnedFd;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use compute_core::{HostPolicy, SandboxId};
use compute_engine::{
    CancellationToken, Completion, Engine, EngineError, ErrorKind, Found, LastWords, MemoryProfile,
    MemorySource, MemoryStats, Readable, RestoreFiles, SnapshotFiles, SnapshotKind, VmSpec, Writes,
};
use compute_host::client::Client;
use compute_host::protocol::{
    HostStatus, Id, LevelName, PriorityName, Reply, Request, SandboxConfig, SandboxStatus,
    SleepConfig,
};
use compute_host::{
    BusyRule, CommandAsks, Handle, HostAgent, HostConfig, NoStore, PagerConfig, Store, serve,
};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;
use tokio::sync::watch;
use tokio::task::{AbortHandle, JoinHandle};
use tokio::time::{Instant, sleep};

mod admission;
mod capture;
mod checkpoint;
mod checkpoint_gives_way;
mod commands;
mod disk_lengths;
mod disk_reading;
mod disk_relief;
mod first_files;
mod fleet;
mod going_down;
mod grow_disk;
mod images;
mod kernel;
mod leaving;
mod link;
mod memory;
mod observe;
mod only_copy;
mod pool;
mod ready;
mod rejoin;
mod requests;
#[path = "../support/required.rs"]
mod required;
mod restart;
mod restart_in_place;
mod roots;
mod sleep;
mod stopped;
mod stuck_disk;

/// Bytes of fake guest memory that hold its value. A memory image is as long
/// as the sandbox's memory, so the rest of it is a hole.
const FAKE_MEMORY: usize = 64 << 10;

/// Where in a fake memory image the latest restore notice the guest applied
/// starts, after its value: a real guest keeps it in its memory, so it moves
/// with each image to whichever host restores it.
const NOTICE_AT: usize = FAKE_MEMORY - 1024;

/// The page size of fake guest memory: what a diff holds or leaves out.
const FAKE_PAGE: usize = 4096;

/// The memory value of a guest that stopped (see [`guest`]).
const STOPPED: &str = "(stopped)";

/// How long each fake operation takes.
#[derive(Clone, Copy, Debug)]
struct Delays {
    boot: Duration,
    restore: Duration,
    snapshot: Duration,
    compress: Duration,
    /// How long a VM process takes to end once stopped.
    stop: Duration,
    /// How late the host hears that a VM process ended.
    exit_notice: Duration,
}

impl Default for Delays {
    fn default() -> Self {
        Self {
            boot: Duration::from_millis(5),
            restore: Duration::from_millis(5),
            snapshot: Duration::from_millis(5),
            compress: Duration::from_millis(5),
            stop: Duration::ZERO,
            exit_notice: Duration::ZERO,
        }
    }
}

/// What the fake saw, shared by every engine instance in a test so a
/// restarted agent sees VMs the previous one left running.
#[derive(Debug, Default)]
struct World {
    live: Mutex<HashSet<String>>,
    violations: Mutex<Vec<String>>,
    boots: AtomicUsize,
    /// Boots whose writable drive is scratch, offering its guest no flush.
    scratch_boots: AtomicUsize,
    restores: AtomicUsize,
    /// Restores still to refuse as a VMM does when it cannot load an image
    /// (with a memory-lost error), whatever the image holds.
    refuse_restores: Mutex<usize>,
    /// While set, this host is of another kind than the one that made any
    /// image: the engine says so of every runtime it is asked about, and
    /// refuses every restore, as a VMM does an image whose processor state
    /// does not fit.
    another_kind: AtomicBool,
    resumes: AtomicUsize,
    adopted: AtomicUsize,
    /// While set, a lost VM's logs are never read to the end, as on a host
    /// whose disk does not answer.
    unreadable_logs: AtomicBool,
    /// While set, every resume is refused before the guest runs.
    refuse_resumes: AtomicBool,
    /// While set, every boot fails as a launch does that could not prove
    /// the VMM it may have started is gone.
    stuck_boots: AtomicBool,
    /// While set, every boot waits before it starts its VM.
    hold_boots: AtomicBool,
    /// While set, a refused resume also makes the sandbox's directory
    /// read-only, as a failing disk would.
    freeze_on_refusal: AtomicBool,
    /// Whether a freeze took effect; it does not for root.
    froze: AtomicBool,
    /// While set, every resume lets the guest run and then reports the VM
    /// beyond control, with its process still alive.
    lose_resumes: AtomicBool,
    /// While set, cleaning up after a VM whose directory exists fails, as
    /// when its VMM cannot be proven gone.
    stuck_clean_ups: AtomicBool,
    /// While set, every guest answers a restore notice with something
    /// other than `ok` and ignores it.
    refuse_notices: AtomicBool,
    /// While set, every guest takes a restore notice but answers that it
    /// could not apply its seed.
    unseeded_notices: AtomicBool,
    /// Restore notices refused or answered without the seed applied.
    notices_turned_down: AtomicUsize,
    /// Restore notices for another sandbox not ordered above the one the
    /// guest applied last.
    notices_out_of_order: AtomicUsize,
    restoring: AtomicUsize,
    max_restoring: AtomicUsize,
    booting: AtomicUsize,
    max_booting: AtomicUsize,
    snapshotting: AtomicUsize,
    max_snapshotting: AtomicUsize,
    compress_cancelled: AtomicUsize,
    /// Snapshots taken: full, then diff.
    snapshots: [AtomicUsize; 2],
    /// While set, a snapshot is taken, then the VMM does not answer until
    /// it is cleared.
    stall_after_snapshots: AtomicBool,
    next_vm: AtomicU64,
    /// The latest VM process of every sandbox, by name, so a restarted
    /// agent can take it back and a test can crash it.
    vms: Mutex<HashMap<String, Process>>,
    /// VMs whose teardown is under way, by name.
    tearing_down: Mutex<HashSet<String>>,
    /// VMs that cannot be checked on, by name: adopting one fails as when
    /// its VMM does not answer.
    unadoptable: Mutex<HashSet<String>>,
    /// VMs held frozen, by name, as the guard leaves them once the lease
    /// has run out: adopting one fails as when its VMM does not answer,
    /// and the engine says it is held frozen while its process lives.
    held_frozen: Mutex<HashSet<String>>,
    /// How long taking back each VM a previous agent left running takes,
    /// as on a host whose VMMs answer slowly.
    adopt_delay: Mutex<Duration>,
    /// While set, no VM's processor time can be read.
    unreadable_cpu: AtomicBool,
    /// While set, no VM's traffic can be read.
    unreadable_io: AtomicBool,
    /// Bytes, calls and dirtied pages every VM counts as written, as its
    /// VMM's writes and discards to its disk; the tests that change a disk
    /// file as its guest would add to them.
    written: Mutex<Writes>,
    /// While set, no VM's writes ever return; see [`Engine::settle_writes`].
    unsettled: AtomicBool,
    /// While set, every pause moves a burst of data, as a VMM writing a
    /// snapshot does: work the host does, not the guest.
    transition_traffic: AtomicBool,
    /// Every traffic reading: which VM, and when, so a test can line up
    /// with the agent's sampling.
    readings: Mutex<Vec<(String, Instant)>>,
    /// Guarantees given to VMs after they started: which VM, its memory
    /// request in MiB and its processor weight.
    guarantees: Mutex<Vec<(String, u32, u16)>>,
    /// While set, no VM can be given new guarantees.
    refuse_guarantees: AtomicBool,
    /// What the VMs may still take together, as an engine that limits
    /// what they hold together reports it; `None` for no such limit.
    memory_room: Mutex<Option<u64>>,
    /// What `memory_wall` answers.
    memory_wall: Mutex<Option<compute_engine::MemoryWall>>,
    /// How often `memory_room` was read, once a sample, and `memory_wall`.
    memory_reads: [AtomicUsize; 2],
    /// The VM named first and the reserve of every `drop_kept_cache`.
    kept_cache_drops: Mutex<Vec<(String, u64)>>,
    /// Each VM started: its name and the memory limit it started under.
    started_limits: Mutex<Vec<(String, Option<u64>)>>,
    /// Each VM started: its name and the processor weight it started at.
    started_weights: Mutex<Vec<(String, u16)>>,
    /// Memory limits set on VMs after they started.
    limits_set: Mutex<Vec<(String, Option<u64>)>>,
    /// Each VM's mark as its sandbox's only copy, by name, as last set
    /// (see `Engine::set_only_copy`). A VM starts unmarked, and one that
    /// ends loses its mark unless `groups_left` is set.
    only_copies: Mutex<HashMap<String, bool>>,
    /// While set, a VM that ends leaves its group behind with its mark, as
    /// a group whose removal gives up while the kernel still holds it.
    groups_left: AtomicBool,
    /// Each time a VM was told its drives grew: which VM, how long its
    /// writable drives' files were then, and whether it was paused.
    drives_resized: Mutex<Vec<(String, Vec<u64>, bool)>>,
    /// While set, a VMM told its drives grew answers only once it is
    /// cleared; how many wait so is `resizes_waiting`.
    resizes_held: AtomicBool,
    resizes_waiting: AtomicUsize,
    /// Times a guest was asked to write its disks out.
    syncs: AtomicUsize,
    /// While set, a guest asked to write its disks out answers only once
    /// it is cleared, as one still trimming its disk.
    syncs_held: AtomicBool,
    /// While set, a guest asked to write its disks out does not say it
    /// did, as one that cannot.
    syncs_refused: AtomicBool,
    /// While set, a guest asked how many commands its agent runs never
    /// answers, as one wedged.
    running_unanswered: AtomicBool,
    /// While set, a guest asked how many commands keep it awake never
    /// answers, as one whose helper hangs.
    activity_unanswered: AtomicBool,
    /// While set, a guest asked so ends the connection without a word, as
    /// one of an earlier release that does not know the question.
    activity_unknown: AtomicBool,
    /// Times guests were asked so.
    activity_asks: AtomicUsize,
    /// While set, a paused VM's guest takes no connection, as with a real
    /// VMM, whose guest's processors do not run while it is paused.
    paused_take_nothing: AtomicBool,
    /// Each VM process's host-side vsock socket, in the order they started.
    vsocks: Mutex<Vec<PathBuf>>,
    /// How long a guest takes to take each connection, in milliseconds, as
    /// one on a slow host does.
    handshake_ms: AtomicU64,
    /// While set, a connection a guest is still taking when its VM is
    /// paused fails, but only a moment after the VM runs again: as with a
    /// VMM frozen with its guest, which gives up on the connection once it
    /// thaws.
    pause_fails_handshakes: AtomicBool,
    /// Connections guests are taking slowly now.
    handshaking: AtomicUsize,
    /// While set, no guest takes a connection, as when the guard froze
    /// every VM on the host.
    frozen: AtomicBool,
    /// What each VM holds of host memory as the fake reports it; 100 MiB
    /// unless set.
    resident: Mutex<Option<u64>>,
    /// How each running VM pages as the fake reports it; nothing read
    /// unless set.
    paging: Mutex<Option<MemoryStats>>,
    /// Whether the kernel may compress running VMs.
    compresses_running: AtomicBool,
    /// Memory bounds asked of VMs: which VM, its low and its high.
    bounds: Mutex<Vec<(String, u64, Option<u64>)>>,
    /// VM processes the kernel's out-of-memory killer ended, as the engine
    /// reports it; `None` for an engine that cannot tell.
    oom_kills: Mutex<Option<u64>>,
    /// What a guest answers a shrink with; `None` for a guest of a release
    /// before shrinking, which answers it as any line it does not know.
    shrink_answer: Mutex<Option<String>>,
    /// Every shrink a guest was asked, as the line it read.
    shrinks: Mutex<Vec<String>>,
}

/// What a fake VM process is, independent of any agent's handle to it.
#[derive(Clone, Debug)]
struct Process {
    /// Which VM process this is, as [`Engine::process_identity`] names it.
    serial: u64,
    vsock: PathBuf,
    memory: Arc<Mutex<String>>,
    /// The image as the guest's memory was when this process started or
    /// last took a snapshot: a diff holds only the pages changed since, as
    /// a real VMM's does, so a diff merged over the wrong base loses
    /// memory.
    snapped: Arc<Mutex<Vec<u8>>>,
    /// The latest restore notice the guest applied, which its memory images
    /// carry.
    applied: Arc<Mutex<Option<String>>>,
    /// The sandbox's memory size: the length of every image it writes.
    memory_len: u64,
    paused: Arc<Mutex<bool>>,
    exit: watch::Sender<bool>,
    guest: AbortHandle,
    work: Arc<Mutex<Work>>,
    /// What [`Engine::hold`] keeps for it, which ends with it.
    held: Arc<Mutex<Option<OwnedFd>>>,
}

impl World {
    fn violation(&self, text: String) {
        self.violations.lock().unwrap().push(text);
    }

    /// VM `name` ended: its group goes with its mark, unless groups are
    /// left behind.
    fn vm_ended(&self, name: &str) {
        if !self.groups_left.load(Ordering::SeqCst) {
            self.only_copies.lock().unwrap().remove(name);
        }
    }

    /// Simulates a VMM crash: its guest stops answering at once, as a real
    /// one does, before the agent has noticed.
    fn crash(&self, name: &str) {
        if let Some(process) = self.vms.lock().unwrap().get(name) {
            process.guest.abort();
            // Aborting ends the guest's listener only at the task's next
            // turn; until then a connection by path would still be taken.
            let _ = std::fs::remove_file(&process.vsock);
            let _ = process.exit.send(true);
        }
    }
}

#[derive(Clone, Debug)]
struct Fake {
    world: Arc<World>,
    delays: Delays,
}

#[derive(Debug)]
struct FakeVm {
    name: String,
    /// The sandbox's directory on the host.
    sandbox_dir: PathBuf,
    process: Process,
}

impl std::ops::Deref for FakeVm {
    type Target = Process;

    fn deref(&self) -> &Process {
        &self.process
    }
}

/// What a fake VM's guest is told to be doing.
#[derive(Debug, Default)]
struct Work {
    /// One full processor while busy.
    cpu: Meter,
    /// A byte of traffic every microsecond while streaming.
    io: Meter,
    /// Commands started through the guest's helper still running, which
    /// keep it awake whatever they do.
    commands: u32,
    /// Commands its agent runs that write nothing and use next to no
    /// processor, which do not keep it awake: what it says when asked
    /// `running` as its sandbox pauses.
    running: u32,
    /// Until when the guest takes no connection, as one far behind on a
    /// busy host.
    stalled_until: Option<Instant>,
    /// Whether its console's last words are its kernel saying it halted,
    /// as a real guest's are once it halts or powers off. This VM
    /// process's console: a restored one starts a new one.
    said_halted: bool,
}

/// Time a fake VM spent on one kind of work.
#[derive(Debug, Default)]
struct Meter {
    used: Duration,
    busy_since: Option<Instant>,
}

impl Meter {
    fn total(&self) -> Duration {
        self.used
            + self
                .busy_since
                .map_or(Duration::ZERO, |since| since.elapsed())
    }

    fn set_busy(&mut self, busy: bool) {
        match (busy, self.busy_since) {
            (true, None) => self.busy_since = Some(Instant::now()),
            (false, Some(since)) => {
                self.used += since.elapsed();
                self.busy_since = None;
            }
            _ => {}
        }
    }
}

impl Fake {
    /// Takes back the VM a previous agent left running for `spec`, if
    /// any.
    fn adopt_now(&self, spec: &VmSpec) -> Result<Option<(FakeVm, Found)>, EngineError> {
        if self.world.unadoptable.lock().unwrap().contains(&spec.name)
            || self.world.held_frozen.lock().unwrap().contains(&spec.name)
        {
            return Err(EngineError::new(
                ErrorKind::Transient,
                "adopt",
                "the VMM did not answer",
            ));
        }
        let process = self
            .world
            .vms
            .lock()
            .unwrap()
            .get(&spec.name)
            .filter(|process| !*process.exit.borrow())
            .cloned();
        Ok(process.map(|process| {
            self.world.adopted.fetch_add(1, Ordering::Relaxed);
            let found = if *process.paused.lock().unwrap() {
                Found::Paused
            } else {
                Found::Running
            };
            let vm = FakeVm {
                name: spec.name.clone(),
                sandbox_dir: spec.dir.parent().unwrap().to_owned(),
                process,
            };
            (vm, found)
        }))
    }

    fn launch(&self, spec: &VmSpec, memory: String, applied: Option<String>) -> FakeVm {
        let name = spec.name.clone();
        self.world
            .started_limits
            .lock()
            .unwrap()
            .push((name.clone(), spec.memory_limit));
        self.world
            .started_weights
            .lock()
            .unwrap()
            .push((name.clone(), spec.cpu_weight));
        if !self.world.live.lock().unwrap().insert(name.clone()) {
            self.world.violation(format!("two VMs at once for {name}"));
        }
        // Into the group an earlier VM left, if any: the engine clears its
        // mark first.
        self.world
            .only_copies
            .lock()
            .unwrap()
            .insert(name.clone(), false);
        if self.world.tearing_down.lock().unwrap().contains(&name) {
            self.world.violation(format!(
                "a VM for {name} started during an old one's teardown"
            ));
        }
        let vsock = spec.vsock_path();
        self.world.vsocks.lock().unwrap().push(vsock.clone());
        std::fs::create_dir_all(&spec.dir).unwrap();
        let _ = std::fs::remove_file(&vsock);
        let listener = UnixListener::bind(&vsock).unwrap();
        let memory = Arc::new(Mutex::new(memory));
        let applied = Arc::new(Mutex::new(applied));
        let work = Arc::new(Mutex::new(Work::default()));
        let paused = Arc::new(Mutex::new(false));
        let (exit, mut exited) = watch::channel(false);
        let guest = tokio::spawn(guest(
            listener,
            GuestState {
                memory: Arc::clone(&memory),
                applied: Arc::clone(&applied),
                disk: spec.drives[0].path.clone(),
                notice: Arc::default(),
                work: Arc::clone(&work),
                paused: Arc::clone(&paused),
                world: Arc::clone(&self.world),
            },
        ));
        let world = Arc::clone(&self.world);
        let dead = name.clone();
        let socket = vsock.clone();
        let abort = guest.abort_handle();
        tokio::spawn(async move {
            let _ = exited.wait_for(|exited| *exited).await;
            abort.abort();
            let _ = std::fs::remove_file(&socket);
            world.live.lock().unwrap().remove(&dead);
            world.vm_ended(&dead);
        });
        let process = Process {
            serial: self.world.next_vm.fetch_add(1, Ordering::Relaxed),
            vsock,
            memory,
            snapped: Arc::default(),
            applied,
            memory_len: spec.memory_bytes(),
            paused,
            exit,
            guest: guest.abort_handle(),
            work,
            held: Arc::default(),
        };
        self.world
            .vms
            .lock()
            .unwrap()
            .insert(name.clone(), process.clone());
        FakeVm {
            name,
            sandbox_dir: spec.dir.parent().unwrap().to_owned(),
            process,
        }
    }

    fn alive(vm: &FakeVm, op: &'static str) -> Result<(), EngineError> {
        if *vm.exit.borrow() {
            Err(EngineError::new(ErrorKind::MemoryLost, op, "VMM gone"))
        } else {
            Ok(())
        }
    }

    fn expect_paused(&self, vm: &FakeVm, op: &str, paused: bool) {
        if *vm.paused.lock().unwrap() != paused {
            self.world.violation(format!(
                "{op} on {} while {}",
                vm.name,
                if paused { "running" } else { "paused" }
            ));
        }
    }

    /// Pauses or resumes a live VM, recording a violation if it already was.
    fn set_paused(&self, vm: &FakeVm, op: &'static str, paused: bool) -> Result<(), EngineError> {
        Self::alive(vm, op)?;
        self.expect_paused(vm, op, !paused);
        *vm.paused.lock().unwrap() = paused;
        Ok(())
    }
}

/// A guest: answers shell-like lines on any port, and remembers the restore
/// notice this VM process was given, if any, as well as the latest one its
/// memory has applied (`applied`, which images carry).
///
/// After `halt` it has stopped without a word, as a guest whose kernel
/// hangs: its VM runs on, but its kernel takes no connection. That is in
/// its memory ([`STOPPED`]), so every image saved since carries the
/// stopped guest; only a boot from its disk starts it again. After
/// `poweroff` it has stopped the same way and said it halted, as a real
/// guest that halts or powers off does on x86 Firecracker; `say-halted`
/// only says it, and the guest runs on.
async fn guest(listener: UnixListener, state: GuestState) {
    while let Ok((stream, _)) = listener.accept().await {
        let state = state.clone();
        tokio::spawn(async move {
            let (read, mut write) = stream.into_split();
            let mut lines = BufReader::new(read).lines();
            match lines.next_line().await {
                Ok(Some(line)) if line.starts_with("CONNECT ") => {}
                _ => return,
            }
            if !state.handshake().await {
                return;
            }
            // A guest that takes no connection: its VMM drops it.
            if !state.takes_connections() {
                return;
            }
            if write.write_all(b"OK 1073741824\n").await.is_err() {
                return;
            }
            let mut flood = None;
            while let Ok(Some(line)) = lines.next_line().await {
                if line == "sync" {
                    state.world.syncs.fetch_add(1, Ordering::SeqCst);
                    while state.world.syncs_held.load(Ordering::SeqCst) {
                        sleep(Duration::from_millis(5)).await;
                    }
                    if state.world.syncs_refused.load(Ordering::SeqCst) {
                        if write.write_all(b"cannot\n").await.is_err() {
                            break;
                        }
                        continue;
                    }
                }
                if line == "running" && state.world.running_unanswered.load(Ordering::SeqCst) {
                    std::future::pending::<()>().await;
                }
                if line == "activity" {
                    state.world.activity_asks.fetch_add(1, Ordering::SeqCst);
                    if state.world.activity_unanswered.load(Ordering::SeqCst) {
                        std::future::pending::<()>().await;
                    }
                    if state.world.activity_unknown.load(Ordering::SeqCst) {
                        break;
                    }
                }
                let Some(reply) = state.answer(&line, &mut flood) else {
                    break;
                };
                if write
                    .write_all(format!("{reply}\n").as_bytes())
                    .await
                    .is_err()
                    || flood.is_some()
                {
                    break;
                }
            }
            if let Some(size) = flood {
                flood_both_ways(lines.into_inner(), write, size).await;
            }
        });
    }
}

/// What a guest keeps: its memory and disk, what it was told and what it
/// runs.
#[derive(Clone)]
struct GuestState {
    memory: Arc<Mutex<String>>,
    applied: Arc<Mutex<Option<String>>>,
    disk: PathBuf,
    notice: Arc<Mutex<Option<String>>>,
    work: Arc<Mutex<Work>>,
    paused: Arc<Mutex<bool>>,
    world: Arc<World>,
}

impl GuestState {
    /// Takes as long to take a connection as the world says, and says
    /// whether the VMM still holds it then: not if the VM was paused
    /// meanwhile and paused VMs fail what they were taking, which only
    /// shows once the VM runs again.
    async fn handshake(&self) -> bool {
        let delay = Duration::from_millis(self.world.handshake_ms.load(Ordering::Relaxed));
        if delay.is_zero() {
            return true;
        }
        self.world.handshaking.fetch_add(1, Ordering::Relaxed);
        let until = Instant::now() + delay;
        let mut paused_meanwhile = false;
        while Instant::now() < until {
            paused_meanwhile |= *self.paused.lock().unwrap();
            sleep(Duration::from_millis(1)).await;
        }
        paused_meanwhile |= *self.paused.lock().unwrap();
        self.world.handshaking.fetch_sub(1, Ordering::Relaxed);
        if !(paused_meanwhile && self.world.pause_fails_handshakes.load(Ordering::Relaxed)) {
            return true;
        }
        // Not forever for a VM ended while paused.
        let ended = Instant::now() + Duration::from_secs(10);
        while *self.paused.lock().unwrap() && Instant::now() < ended {
            sleep(Duration::from_millis(1)).await;
        }
        // It gives up a moment after it runs again, once the agent holds
        // the VM again.
        sleep(Duration::from_millis(30)).await;
        false
    }

    /// Whether the guest takes a connection now: not once it has stopped,
    /// nor while it stalls, nor while it is paused if paused guests take
    /// none.
    fn takes_connections(&self) -> bool {
        let stalled = self
            .work
            .lock()
            .unwrap()
            .stalled_until
            .is_some_and(|until| Instant::now() < until);
        let paused =
            *self.paused.lock().unwrap() && self.world.paused_take_nothing.load(Ordering::Relaxed);
        let frozen = self.world.frozen.load(Ordering::Relaxed);
        *self.memory.lock().unwrap() != STOPPED && !stalled && !paused && !frozen
    }

    /// The answer to `line`, or `None` to end the connection. A `flood`
    /// sets `flood` to how many bytes to send.
    fn answer(&self, line: &str, flood: &mut Option<usize>) -> Option<String> {
        let Self {
            memory,
            applied,
            disk,
            notice,
            work,
            world,
            ..
        } = self;
        Some(match line.split_once(' ').unwrap_or((line, "")) {
            ("exit", _) => return None,
            // Sends that many bytes while it reads what the client sends
            // until it ends, then answers how much it read.
            ("flood", size) => {
                *flood = size.parse::<usize>().ok();
                "ok".into()
            }
            ("get", _) => memory.lock().unwrap().clone(),
            ("set", value) => {
                value.clone_into(&mut memory.lock().unwrap());
                "ok".into()
            }
            ("write", value) => {
                std::fs::write(disk, value).unwrap();
                "ok".into()
            }
            ("disk", _) => std::fs::read_to_string(disk).unwrap_or_default(),
            ("halt", _) => {
                STOPPED.clone_into(&mut memory.lock().unwrap());
                "ok".into()
            }
            ("poweroff", _) => {
                STOPPED.clone_into(&mut memory.lock().unwrap());
                work.lock().unwrap().said_halted = true;
                "ok".into()
            }
            ("say-halted", _) => {
                work.lock().unwrap().said_halted = true;
                "ok".into()
            }
            ("stall", millis) => {
                let until = Instant::now() + Duration::from_millis(millis.parse().unwrap());
                work.lock().unwrap().stalled_until = Some(until);
                "ok".into()
            }
            ("restored", fields) => answer_notice(fields, notice, applied, world),
            ("told-restored?", _) => notice.lock().unwrap().is_some().to_string(),
            // The sandbox id the last restore notice named.
            ("sandbox?", _) => notice
                .lock()
                .unwrap()
                .as_deref()
                .and_then(|fields| notice_field(fields, "sandbox"))
                .unwrap_or_default()
                .to_owned(),
            ("busy", _) => {
                work.lock().unwrap().cpu.set_busy(true);
                "ok".into()
            }
            ("quiet", _) => {
                work.lock().unwrap().cpu.set_busy(false);
                "ok".into()
            }
            ("stream", _) => {
                work.lock().unwrap().io.set_busy(true);
                "ok".into()
            }
            ("still", _) => {
                work.lock().unwrap().io.set_busy(false);
                "ok".into()
            }
            // A quiet command, such as `sleep 300 && deploy`.
            ("start-command", _) => {
                work.lock().unwrap().commands += 1;
                "ok".into()
            }
            ("end-command", _) => {
                let mut work = work.lock().unwrap();
                work.commands = work.commands.saturating_sub(1);
                "ok".into()
            }
            ("activity", _) => format!("commands {}", work.lock().unwrap().commands),
            // A silent command its agent runs, such as a long test run that
            // prints nothing, which counts for nothing toward staying awake.
            ("run-silent-command", _) => {
                work.lock().unwrap().running += 1;
                "ok".into()
            }
            ("end-silent-command", _) => {
                let mut work = work.lock().unwrap();
                work.running = work.running.saturating_sub(1);
                "ok".into()
            }
            ("running", _) => format!("running {}", work.lock().unwrap().running),
            // As a guest asked to free memory for the host answers, or one
            // older than that, which does not know the line.
            ("shrink", _) => {
                world.shrinks.lock().unwrap().push(line.to_owned());
                match world.shrink_answer.lock().unwrap().clone() {
                    Some(answer) => answer,
                    None => "unknown shrink".into(),
                }
            }
            // Counted, and held while the world says, as it is asked.
            ("sync", _) => "synced".into(),
            (other, _) => format!("unknown {other}"),
        })
    }
}

/// The value of `key` among a notice's `fields`.
fn notice_field<'a>(fields: &'a str, key: &str) -> Option<&'a str> {
    fields
        .split_whitespace()
        .find_map(|field| field.strip_prefix(key)?.strip_prefix('='))
}

/// A notice's order: its owner epoch, then its record's generation and
/// revision.
fn notice_order(fields: &str) -> Option<(u64, u64, u64)> {
    let (generation, revision) = notice_field(fields, "order")?.split_once('.')?;
    Some((
        notice_field(fields, "owner")?.parse().ok()?,
        generation.parse().ok()?,
        revision.parse().ok()?,
    ))
}

/// How a guest answers the restore notice `fields`, remembering it unless
/// it refuses. Like a real guest it refuses a notice ordered below the one
/// its memory applied last, wherever that was; it also refuses one for
/// another sandbox that is not ordered above it, which the host must never
/// send.
fn answer_notice(
    fields: &str,
    notice: &Mutex<Option<String>>,
    applied: &Mutex<Option<String>>,
    world: &World,
) -> String {
    let mut last = applied.lock().unwrap();
    let order = notice_order(fields).expect("every notice carries its order");
    let out_of_order = last.as_deref().is_some_and(|last| {
        let before = notice_order(last).unwrap();
        order < before
            || (order == before && notice_field(last, "sandbox") != notice_field(fields, "sandbox"))
    });
    if out_of_order {
        world.notices_out_of_order.fetch_add(1, Ordering::Relaxed);
    }
    if out_of_order || world.refuse_notices.load(Ordering::Relaxed) {
        world.notices_turned_down.fetch_add(1, Ordering::Relaxed);
        return "what?".into();
    }
    *last = Some(fields.to_owned());
    drop(last);
    *notice.lock().unwrap() = Some(fields.to_owned());
    if fields.contains(" seed=") && !world.unseeded_notices.load(Ordering::Relaxed) {
        "ok seeded".into()
    } else {
        world.notices_turned_down.fetch_add(1, Ordering::Relaxed);
        "ok".into()
    }
}

/// Sends `size` bytes while it reads what the client sends until it ends,
/// then answers how much it read.
async fn flood_both_ways(
    mut read: BufReader<tokio::net::unix::OwnedReadHalf>,
    mut write: tokio::net::unix::OwnedWriteHalf,
    size: usize,
) {
    let (reply, mut got) = (vec![7; size], Vec::new());
    let (sent, read) = tokio::join!(write.write_all(&reply), read.read_to_end(&mut got));
    if sent.is_ok() && read.is_ok() {
        let _ = write
            .write_all(format!("got {}\n", got.len()).as_bytes())
            .await;
    }
}

impl Engine for Fake {
    type Vm = FakeVm;

    async fn boot(&self, spec: &VmSpec) -> Result<FakeVm, EngineError> {
        while self.world.hold_boots.load(Ordering::SeqCst) {
            sleep(Duration::from_millis(5)).await;
        }
        let now = self.world.booting.fetch_add(1, Ordering::SeqCst) + 1;
        self.world.max_booting.fetch_max(now, Ordering::SeqCst);
        sleep(self.delays.boot).await;
        self.world.booting.fetch_sub(1, Ordering::SeqCst);
        self.world.boots.fetch_add(1, Ordering::Relaxed);
        if spec.drives.iter().any(|drive| drive.scratch) {
            self.world.scratch_boots.fetch_add(1, Ordering::Relaxed);
        }
        if self.world.stuck_boots.load(Ordering::SeqCst) {
            return Err(EngineError::new(
                ErrorKind::Fatal,
                "boot",
                "attaching failed; then what it started could not be cleaned up",
            ));
        }
        Ok(self.launch(spec, String::new(), None))
    }

    fn memory_profile(&self) -> MemoryProfile {
        MemoryProfile::bare_metal()
    }

    fn runtime(&self) -> &'static str {
        "fake"
    }

    fn reads(&self, made_under: &str) -> Readable {
        if self.world.another_kind.load(Ordering::SeqCst) {
            Readable::Elsewhere(format!("{made_under} is another kind of host"))
        } else if made_under == self.runtime() {
            Readable::Yes
        } else {
            Readable::Unknown
        }
    }

    fn process_identity(&self, vm: &FakeVm) -> Result<String, EngineError> {
        Self::alive(vm, "process_identity")?;
        Ok(format!("fake-{}", vm.serial))
    }

    async fn restore(&self, spec: &VmSpec, files: &RestoreFiles) -> Result<FakeVm, EngineError> {
        let now = self.world.restoring.fetch_add(1, Ordering::SeqCst) + 1;
        self.world.max_restoring.fetch_max(now, Ordering::SeqCst);
        sleep(self.delays.restore).await;
        self.world.restoring.fetch_sub(1, Ordering::SeqCst);
        let refuse = {
            let mut left = self.world.refuse_restores.lock().unwrap();
            left.checked_sub(1).map(|fewer| *left = fewer)
        }
        .or_else(|| self.world.another_kind.load(Ordering::SeqCst).then_some(()));
        if refuse.is_some() {
            // As Firecracker does: the VMM starts, then refuses the load.
            return Err(EngineError::new(
                ErrorKind::MemoryLost,
                "restore",
                "snapshot load refused",
            )
            .after_launch());
        }
        let MemorySource::File(path) = &files.memory else {
            panic!("a bare-metal host restores local images from files");
        };
        let mut memory = Vec::new();
        std::fs::File::open(path)
            .and_then(|file| {
                std::io::Read::read_to_end(
                    &mut std::io::Read::take(file, FAKE_MEMORY as u64),
                    &mut memory,
                )
            })
            .map_err(|error| EngineError::caused_by(ErrorKind::MemoryLost, "restore", error))?;
        let loaded = memory.clone();
        let (value, applied) = memory.split_at(memory.len().min(NOTICE_AT));
        let applied = String::from_utf8_lossy(applied)
            .trim_end_matches('\0')
            .to_owned();
        let memory = String::from_utf8_lossy(value)
            .trim_end_matches('\0')
            .to_owned();
        self.world.restores.fetch_add(1, Ordering::Relaxed);
        let vm = self.launch(
            spec,
            memory,
            Some(applied).filter(|notice| !notice.is_empty()),
        );
        // The VMM's record of changed pages starts from what it loaded.
        *vm.snapped.lock().unwrap() = loaded;
        *vm.paused.lock().unwrap() = true;
        Ok(vm)
    }

    fn pause(&self, vm: &FakeVm) -> impl Future<Output = Result<(), EngineError>> + Send {
        if self.world.transition_traffic.load(Ordering::SeqCst) {
            // A second of streaming: a million bytes.
            vm.work.lock().unwrap().io.used += Duration::from_secs(1);
        }
        ready(self.set_paused(vm, "pause", true))
    }

    fn resume(&self, vm: &FakeVm) -> impl Future<Output = Result<(), EngineError>> + Send {
        if self.world.refuse_resumes.load(Ordering::SeqCst) {
            if self.world.freeze_on_refusal.load(Ordering::SeqCst) {
                self.world
                    .froze
                    .store(freeze(&vm.sandbox_dir), Ordering::SeqCst);
            }
            return ready(Err(EngineError::new(
                ErrorKind::Transient,
                "resume",
                "refused",
            )));
        }
        let resumed = self.set_paused(vm, "resume", false);
        if resumed.is_ok() && self.world.lose_resumes.load(Ordering::SeqCst) {
            return ready(Err(EngineError::new(
                ErrorKind::MemoryLost,
                "resume",
                "no answer, and the VMM cannot say what happened",
            )));
        }
        if resumed.is_ok() {
            self.world.resumes.fetch_add(1, Ordering::Relaxed);
        }
        ready(resumed)
    }

    async fn compress(
        &self,
        vm: &FakeVm,
        cancel: &CancellationToken,
    ) -> Result<Completion, EngineError> {
        Self::alive(vm, "compress")?;
        self.expect_paused(vm, "compress", true);
        let deadline = Instant::now() + self.delays.compress;
        while Instant::now() < deadline {
            if cancel.is_cancelled() {
                self.world
                    .compress_cancelled
                    .fetch_add(1, Ordering::Relaxed);
                return Ok(Completion::Cancelled);
            }
            sleep(Duration::from_millis(2)).await;
        }
        Ok(Completion::Finished)
    }

    async fn snapshot(
        &self,
        vm: &FakeVm,
        files: &SnapshotFiles,
        kind: SnapshotKind,
    ) -> Result<(), EngineError> {
        Self::alive(vm, "snapshot")?;
        self.expect_paused(vm, "snapshot", true);
        let now = self.world.snapshotting.fetch_add(1, Ordering::SeqCst) + 1;
        self.world.max_snapshotting.fetch_max(now, Ordering::SeqCst);
        sleep(self.delays.snapshot).await;
        self.world.snapshotting.fetch_sub(1, Ordering::SeqCst);
        Self::alive(vm, "snapshot")?;
        let memory = vm.memory.lock().unwrap().clone();
        std::fs::write(&files.state, "state").unwrap();
        // Like a real engine, the image is as long as guest memory, and
        // sparse. A diff holding every page is still a valid diff.
        let mut image = memory.into_bytes();
        assert!(image.len() <= NOTICE_AT, "fake guest memory overflow");
        image.resize(NOTICE_AT, 0);
        let applied = vm.applied.lock().unwrap().clone().unwrap_or_default();
        image.extend_from_slice(applied.as_bytes());
        assert!(image.len() <= FAKE_MEMORY, "fake guest notice overflow");
        image.resize(FAKE_MEMORY, 0);
        let file = std::fs::File::create(&files.memory).unwrap();
        {
            let mut snapped = vm.snapped.lock().unwrap();
            snapped.resize(FAKE_MEMORY, 0);
            // A diff holds only the pages that changed since the last
            // snapshot or start, and leaves holes for the rest.
            for (index, page) in image.chunks(FAKE_PAGE).enumerate() {
                let start = index * FAKE_PAGE;
                if kind == SnapshotKind::Full || snapped[start..start + page.len()] != *page {
                    std::os::unix::fs::FileExt::write_all_at(&file, page, start as u64).unwrap();
                }
            }
            *snapped = image;
        }
        file.set_len(vm.memory_len).unwrap();
        self.world.snapshots[usize::from(kind == SnapshotKind::Diff)]
            .fetch_add(1, Ordering::Relaxed);
        while self.world.stall_after_snapshots.load(Ordering::SeqCst) {
            sleep(Duration::from_millis(2)).await;
        }
        Ok(())
    }

    async fn stop(&self, vm: FakeVm) -> Result<(), EngineError> {
        self.world
            .tearing_down
            .lock()
            .unwrap()
            .insert(vm.name.clone());
        sleep(self.delays.stop).await;
        let _ = vm.exit.send(true);
        vm.guest.abort();
        let _ = std::fs::remove_file(&vm.vsock);
        self.world.live.lock().unwrap().remove(&vm.name);
        self.world.vm_ended(&vm.name);
        self.world.tearing_down.lock().unwrap().remove(&vm.name);
        Ok(())
    }

    fn adopt(
        &self,
        spec: &VmSpec,
    ) -> impl Future<Output = Result<Option<(FakeVm, Found)>, EngineError>> + Send {
        let delay = *self.world.adopt_delay.lock().unwrap();
        let found = self.adopt_now(spec);
        // A VMM held frozen answers if it is thawed within the time it is
        // given to, as the guard thaws it a step after the lease runs.
        let thawing = self
            .world
            .held_frozen
            .lock()
            .unwrap()
            .contains(&spec.name)
            .then(|| (self.clone(), spec.clone()));
        async move {
            sleep(delay).await;
            if let Some((fake, spec)) = thawing {
                for _ in 0..100 {
                    if !fake.world.held_frozen.lock().unwrap().contains(&spec.name) {
                        return fake.adopt_now(&spec);
                    }
                    sleep(Duration::from_millis(2)).await;
                }
            }
            found
        }
    }

    fn hold(
        &self,
        vm: &FakeVm,
        file: OwnedFd,
    ) -> impl Future<Output = Result<(), EngineError>> + Send {
        *vm.held.lock().unwrap() = Some(file);
        ready(Ok(()))
    }

    fn held(
        &self,
        vm: &FakeVm,
    ) -> impl Future<Output = Result<Option<OwnedFd>, EngineError>> + Send {
        ready(
            vm.held
                .lock()
                .unwrap()
                .as_ref()
                .map(OwnedFd::try_clone)
                .transpose()
                .map_err(|error| EngineError::io("held", error)),
        )
    }

    async fn clean_up(&self, spec: &VmSpec) -> Result<(), EngineError> {
        if self.world.stuck_clean_ups.load(Ordering::Relaxed) && spec.dir.exists() {
            return Err(EngineError::new(
                ErrorKind::Fatal,
                "clean_up",
                "the VMM could not be proven gone",
            ));
        }
        self.world.crash(&spec.name);
        // Give the crash watcher a moment to release the name.
        for _ in 0..100 {
            if !self.world.live.lock().unwrap().contains(&spec.name) {
                break;
            }
            sleep(Duration::from_millis(1)).await;
        }
        Ok(())
    }

    fn resident_bytes(&self, _: &FakeVm) -> Result<u64, EngineError> {
        Ok(self.world.resident.lock().unwrap().unwrap_or(100 << 20))
    }

    fn memory_room(&self) -> Result<Option<u64>, EngineError> {
        self.world.memory_reads[0].fetch_add(1, Ordering::Relaxed);
        Ok(*self.world.memory_room.lock().unwrap())
    }

    fn memory_wall(&self) -> Result<Option<compute_engine::MemoryWall>, EngineError> {
        self.world.memory_reads[1].fetch_add(1, Ordering::Relaxed);
        Ok(*self.world.memory_wall.lock().unwrap())
    }

    fn drop_kept_cache(&self, first: &FakeVm, reserve: u64) {
        let mut drops = self.world.kept_cache_drops.lock().unwrap();
        drops.push((first.name.clone(), reserve));
        // It is gone at once.
        if let Some(wall) = self.world.memory_wall.lock().unwrap().as_mut() {
            wall.room += wall.kept_cache;
            wall.kept_cache = 0;
        }
    }

    fn memory_stats(&self, _: &FakeVm) -> Result<MemoryStats, EngineError> {
        self.world.paging.lock().unwrap().ok_or_else(|| {
            EngineError::new(
                ErrorKind::Transient,
                "memory_stats",
                "no paging set for the fake",
            )
        })
    }

    fn compresses_running(&self) -> bool {
        self.world.compresses_running.load(Ordering::SeqCst)
    }

    fn oom_kills(&self) -> Result<Option<u64>, EngineError> {
        Ok(*self.world.oom_kills.lock().unwrap())
    }

    fn bound_memory(&self, vm: &FakeVm, low: u64, high: Option<u64>) -> Result<(), EngineError> {
        self.world
            .bounds
            .lock()
            .unwrap()
            .push((vm.name.clone(), low, high));
        Ok(())
    }

    fn set_guarantees(
        &self,
        vm: &FakeVm,
        memory_request_mib: u32,
        cpu_weight: u16,
    ) -> Result<(), EngineError> {
        if self.world.refuse_guarantees.load(Ordering::SeqCst) {
            return Err(EngineError::new(
                ErrorKind::Transient,
                "set_guarantees",
                "cpu.weight not writable",
            ));
        }
        self.world.guarantees.lock().unwrap().push((
            vm.name.clone(),
            memory_request_mib,
            cpu_weight,
        ));
        Ok(())
    }

    fn set_memory_limit(&self, vm: &FakeVm, bytes: Option<u64>) -> Result<(), EngineError> {
        self.world
            .limits_set
            .lock()
            .unwrap()
            .push((vm.name.clone(), bytes));
        Ok(())
    }

    fn held_frozen(&self, spec: &VmSpec) -> Result<bool, EngineError> {
        let alive = self
            .world
            .vms
            .lock()
            .unwrap()
            .get(&spec.name)
            .is_some_and(|process| !*process.exit.borrow());
        Ok(alive && self.world.held_frozen.lock().unwrap().contains(&spec.name))
    }

    fn set_only_copy(&self, vm: &FakeVm, only: bool) -> Result<(), EngineError> {
        self.world
            .only_copies
            .lock()
            .unwrap()
            .insert(vm.name.clone(), only);
        Ok(())
    }

    fn resize_drives(
        &self,
        vm: &FakeVm,
        spec: &VmSpec,
    ) -> impl Future<Output = Result<(), EngineError>> + Send + 'static {
        // Read as the request is sent, as a VMM reads the files it opens.
        let drives: Vec<PathBuf> = spec
            .drives
            .iter()
            .filter(|drive| !drive.read_only)
            .map(|drive| drive.path.clone())
            .collect();
        let (name, paused, world) = (
            vm.name.clone(),
            Arc::clone(&vm.paused),
            Arc::clone(&self.world),
        );
        async move {
            if world.resizes_held.load(Ordering::SeqCst) {
                world.resizes_waiting.fetch_add(1, Ordering::SeqCst);
                while world.resizes_held.load(Ordering::SeqCst) {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                world.resizes_waiting.fetch_sub(1, Ordering::SeqCst);
            }
            if !world.live.lock().unwrap().contains(&name) {
                world.violation(format!("{name} was told its drives grew after it ended"));
            }
            let lengths = drives
                .iter()
                .map(|path| std::fs::metadata(path).map_or(0, |found| found.len()))
                .collect();
            let paused = *paused.lock().unwrap();
            world
                .drives_resized
                .lock()
                .unwrap()
                .push((name, lengths, paused));
            Ok(())
        }
    }

    fn cpu_time(&self, vm: &FakeVm) -> Result<Duration, EngineError> {
        if self.world.unreadable_cpu.load(Ordering::SeqCst) {
            return Err(EngineError::new(
                ErrorKind::Transient,
                "cpu_time",
                "cpu.stat unreadable",
            ));
        }
        Ok(vm.work.lock().unwrap().cpu.total())
    }

    fn halted(
        &self,
        vm: &FakeVm,
    ) -> impl Future<Output = Result<bool, EngineError>> + Send + 'static {
        let work = Arc::clone(&vm.work);
        async move { Ok(work.lock().unwrap().said_halted) }
    }

    /// What a real VM's logs would say, naming the VM, read once it is
    /// lost.
    fn last_words(&self, vm: &FakeVm) -> impl Future<Output = LastWords> + Send + 'static {
        let words = LastWords {
            guest: format!("{}: Kernel panic - not syncing", vm.name),
            vmm: "Vmm is stopping.".into(),
            pager: String::new(),
        };
        let unreadable = self.world.unreadable_logs.load(Ordering::SeqCst);
        async move {
            if unreadable {
                std::future::pending::<()>().await;
            }
            words
        }
    }

    fn io_bytes(&self, vm: &FakeVm) -> Result<u64, EngineError> {
        self.world
            .readings
            .lock()
            .unwrap()
            .push((vm.name.clone(), Instant::now()));
        if self.world.unreadable_io.load(Ordering::SeqCst) {
            return Err(EngineError::new(
                ErrorKind::Transient,
                "io_bytes",
                "io.stat unreadable",
            ));
        }
        let streamed = vm.work.lock().unwrap().io.total();
        Ok(u64::try_from(streamed.as_micros()).unwrap_or(u64::MAX))
    }

    fn writes(&self, _: &FakeVm) -> Result<Writes, EngineError> {
        Ok(*self.world.written.lock().unwrap())
    }

    fn settle_writes(
        &self,
        _: &FakeVm,
    ) -> impl Future<Output = Result<(), EngineError>> + Send + 'static {
        let unsettled = self.world.unsettled.load(Ordering::SeqCst);
        async move {
            if unsettled {
                std::future::pending::<()>().await;
            }
            Ok(())
        }
    }

    fn exited(&self, vm: &FakeVm) -> impl Future<Output = ()> + Send + 'static {
        let mut exit = vm.exit.subscribe();
        let late = self.delays.exit_notice;
        async move {
            let _ = exit.wait_for(|exited| *exited).await;
            sleep(late).await;
        }
    }
}

struct Lab {
    root: PathBuf,
    client: Client,
    world: Arc<World>,
    server: JoinHandle<()>,
    /// The agent's own handle, for requests the socket does not carry,
    /// such as the control service's.
    handle: Handle,
}

// A lab takes its host policy by value as tests build it, once per test:
// copying it costs nothing worth the references at every call.
#[allow(clippy::large_types_passed_by_value)]
impl Lab {
    /// Unix socket paths are short, so labs live directly under /tmp. The
    /// root is removed when the test process exits.
    fn root() -> PathBuf {
        Self::root_in(std::path::Path::new("/tmp"))
    }

    /// A lab directly under `dir`, which must be short, removed when the
    /// test process exits.
    fn root_in(dir: &std::path::Path) -> PathBuf {
        let root = roots::make(dir);
        std::fs::write(root.join("base.img"), "base").unwrap();
        std::fs::write(root.join("vmlinux"), "kernel").unwrap();
        root
    }

    async fn start(root: PathBuf, world: Arc<World>, delays: Delays, policy: HostPolicy) -> Self {
        Self::start_configured(root, world, delays, policy, |_| {}).await
    }

    /// The configuration of an agent on the lab at `root`.
    fn config(root: &std::path::Path, policy: HostPolicy) -> HostConfig {
        HostConfig {
            root: root.join("state"),
            kernel: root.join("vmlinux"),
            boot_args: String::new(),
            base_image: root.join("base.img"),
            policy,
            sample_every: Duration::from_millis(50),
            first_wake_within: HostConfig::FIRST_WAKE_WITHIN,
            disk_reading: None,
            stream_idle: HostConfig::STREAM_IDLE,
            hand_off_unwakeable: HostConfig::HAND_OFF_UNWAKEABLE,
            leaving_unwakeable: HostConfig::LEAVING_UNWAKEABLE,
            leaves_within: HostConfig::LEAVES_WITHIN,
            guest_ports: Vec::new(),
            restore_notice_port: None,
            guest_checks: compute_host::GuestChecks::DEFAULT,
            // As often as a lab's readings ask for.
            command_asks: CommandAsks {
                every: Duration::from_millis(100),
                quiet: Duration::from_millis(50),
                answer: Duration::from_secs(1),
                misses: 5,
            },
            first_uid: 1 << 30,
            network: None,
            busy: Some(BusyRule {
                cpu_percent: 50,
                io_bytes_per_second: 100_000,
                window: Duration::from_millis(100),
            }),
            can_compress: true,
            host_lock: None,
            pool: None,
            // Fake VMs never start one.
            pager: PagerConfig::new(root.join("no-pager")),
            about: compute_host::protocol::About::default(),
            lease: None,
            guard_freezes: None,
            observer: compute_host::observe::Observer::default(),
            summary_every: HostConfig::SUMMARY_EVERY,
            recovery_retry: Duration::from_millis(100),
            agent_link: None,
            processor_share: None,
            prepare: None,
        }
    }

    async fn start_configured(
        root: PathBuf,
        world: Arc<World>,
        delays: Delays,
        policy: HostPolicy,
        configure: impl FnOnce(&mut HostConfig),
    ) -> Self {
        let mut config = Self::config(&root, policy);
        configure(&mut config);
        Self::launch(root, world, delays, config, NoStore).await
    }

    /// A lab whose agent keeps sandboxes in `store`.
    async fn start_stored(root: PathBuf, world: Arc<World>, store: impl Store) -> Self {
        Self::start_stored_configured(root, world, store, |_| {}).await
    }

    /// A lab whose agent keeps sandboxes in `store`, configured by
    /// `configure`.
    async fn start_stored_configured(
        root: PathBuf,
        world: Arc<World>,
        store: impl Store,
        configure: impl FnOnce(&mut HostConfig),
    ) -> Self {
        let mut config = Self::config(&root, HostPolicy::default());
        configure(&mut config);
        Self::launch(root, world, Delays::default(), config, store).await
    }

    async fn launch(
        root: PathBuf,
        world: Arc<World>,
        delays: Delays,
        config: HostConfig,
        store: impl Store,
    ) -> Self {
        let engine = Fake {
            world: Arc::clone(&world),
            delays,
        };
        // Boxed: the agent's configuration is large, and so every lab's
        // future would be.
        let started = Box::pin(HostAgent::start(config, engine, store));
        let (handle, _agent) = started.await.unwrap();
        let api = handle.clone();
        let socket = root.join("host.sock");
        let _ = std::fs::remove_file(&socket);
        let listening = socket.clone();
        let server = tokio::spawn(async move {
            let _ = serve(api, &listening).await;
        });
        // Generous: on a loaded machine the server can take a while to bind.
        // The socket file appears at bind, before the server listens, so
        // wait for a request to succeed rather than for the file.
        let client = Client::new(&socket);
        let deadline = Instant::now() + Duration::from_secs(10);
        while client.call(&Request::Status).await.is_err() {
            assert!(Instant::now() < deadline, "the host API never came up");
            sleep(Duration::from_millis(1)).await;
        }
        Self {
            root,
            client,
            world,
            server,
            handle,
        }
    }

    async fn new(delays: Delays, policy: HostPolicy) -> Self {
        Self::start(Self::root(), Arc::default(), delays, policy).await
    }

    /// Stops serving; the agent stops once its last handle is gone.
    async fn stop(self) -> (PathBuf, Arc<World>) {
        drop(self.handle);
        self.server.abort();
        let _ = self.server.await;
        sleep(Duration::from_millis(20)).await;
        (self.root, self.world)
    }

    async fn create(&self, id: Id, sleep: SleepConfig) {
        let config = SandboxConfig {
            disk_mib: None,
            scratch_disk: false,
            reach: Vec::new(),
            image: None,
            vcpus: 1,
            memory_mib: 256,
            memory_request_mib: None,
            cpu_request_millis: None,
            sleep,
            link: None,
        };
        let reply = self
            .client
            .call(&Request::Create { id, config })
            .await
            .unwrap();
        assert_eq!(reply, Reply::Done);
    }

    async fn sleep_to(&self, id: Id, level: LevelName) -> Reply {
        self.client
            .call(&Request::Sleep {
                id,
                generation: None,
                level,
            })
            .await
            .unwrap()
    }

    async fn wake(&self, id: Id) -> Reply {
        self.client
            .call(&Request::Wake {
                id,
                generation: None,
                priority: PriorityName::Interactive,
            })
            .await
            .unwrap()
    }

    async fn remove(&self, id: Id) {
        let reply = self
            .client
            .call(&Request::Remove {
                id,
                generation: None,
            })
            .await
            .unwrap();
        assert_eq!(reply, Reply::Done);
    }

    fn sandbox(status: &HostStatus, id: Id) -> &compute_host::protocol::SandboxStatus {
        status
            .sandboxes
            .iter()
            .find(|sandbox| sandbox.id == id)
            .unwrap()
    }

    /// Runs guest shell lines in one connection and returns the replies.
    async fn run(&self, id: Id, lines: &[&str]) -> Vec<String> {
        let (reply, mut stream) = self
            .client
            .connect(id, None, 52, PriorityName::Interactive)
            .await
            .unwrap();
        assert!(matches!(reply, Reply::Connected { .. }), "{reply:?}");
        let mut script = lines.join("\n");
        script.push_str("\nexit\n");
        stream.get_mut().write_all(script.as_bytes()).await.unwrap();
        let mut output = String::new();
        stream.read_to_string(&mut output).await.unwrap();
        output.lines().map(str::to_owned).collect()
    }

    async fn status(&self) -> HostStatus {
        match self.client.call(&Request::Status).await.unwrap() {
            Reply::Status(status) => *status,
            other => panic!("{other:?}"),
        }
    }

    async fn wait_until(&self, what: &str, done: impl Fn(&HostStatus) -> bool) -> HostStatus {
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut last = None;
        loop {
            // A status that never comes times out too, showing the last
            // one that came.
            let Ok(status) = tokio::time::timeout_at(deadline, self.status()).await else {
                panic!("timed out waiting for {what}; the last status: {last:#?}");
            };
            if done(&status) {
                return status;
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for {what}: {status:#?}"
            );
            last = Some(status);
            sleep(Duration::from_millis(5)).await;
        }
    }

    async fn wait_level(&self, id: Id, level: LevelName) {
        self.wait_until(&format!("{id} at {level:?}"), |status| {
            status
                .sandboxes
                .iter()
                .any(|sandbox| sandbox.id == id && sandbox.level == level && sandbox.step.is_none())
        })
        .await;
    }

    fn assert_clean(&self) {
        let violations = self.world.violations.lock().unwrap();
        assert!(violations.is_empty(), "illegal engine use: {violations:#?}");
    }

    fn sandbox_dir(&self, id: Id) -> PathBuf {
        self.root.join("state/vm/firecracker").join(id.to_string())
    }

    /// The sandbox's durable record, as the agent last wrote it.
    fn record(&self, id: Id) -> serde_json::Value {
        let bytes = std::fs::read(self.sandbox_dir(id).join("sandbox.json")).unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    /// Whether the record vouches for a saved memory image.
    fn image(&self, id: Id) -> bool {
        self.record(id)["image"].as_bool().unwrap()
    }

    async fn current(&self, id: Id) -> SandboxStatus {
        self.status()
            .await
            .sandboxes
            .into_iter()
            .find(|sandbox| sandbox.id == id)
            .unwrap()
    }
}

fn id(n: u128) -> Id {
    Id(SandboxId((0x00c0_ffee << 64) | n))
}

fn vm_name(id: Id) -> String {
    id.to_string()
}

/// Never sleeps on its own.
const NEVER: SleepConfig = SleepConfig {
    pause_after_ms: None,
    save_after_ms: None,
    keep_memory: false,
    archive_after_ms: None,
    drop_after_ms: None,
    evict_after_ms: None,
    forget_after_ms: None,
    compress: false,
    earlier_compress: compute_host::protocol::Dropped,
    checkpoint_every_ms: None,
};

/// Pauses and saves quickly, and keeps the paused VM.
const SAVE_IN_PLACE: SleepConfig = SleepConfig {
    pause_after_ms: Some(30),
    save_after_ms: Some(60),
    keep_memory: true,
    ..NEVER
};

/// Pauses, saves and ends the VM process quickly.
const SAVE_QUICKLY: SleepConfig = SleepConfig {
    drop_after_ms: Some(90),
    ..SAVE_IN_PLACE
};

/// Pauses quickly and, as the rules of a sandbox whose memory is not kept
/// do, ends its VM process soon after with no memory of it saved.
const END_QUICKLY: SleepConfig = SleepConfig {
    pause_after_ms: Some(30),
    save_after_ms: Some(60),
    drop_after_ms: Some(90),
    ..NEVER
};

/// Pauses soon after the last activity.
const PAUSE_SOON: SleepConfig = SleepConfig {
    pause_after_ms: Some(200),
    ..NEVER
};

/// Makes `dir` read-only and returns whether that stops writes, which it
/// does not for root.
fn freeze(dir: &std::path::Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o555)).unwrap();
    let probe = dir.join("probe");
    if std::fs::write(&probe, b"").is_ok() {
        let _ = std::fs::remove_file(probe);
        return false;
    }
    true
}

fn thaw(dir: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o755)).unwrap();
}

/// An agent refuses a state root on a filesystem it cannot book saves on,
/// tmpfs here, naming those it can, before it takes its lock, makes a
/// directory or writes anything there.
#[tokio::test]
async fn a_state_root_it_cannot_book_saves_on_is_refused_untouched() {
    const TMPFS: u64 = 0x0102_1994;
    let shm = std::path::Path::new("/dev/shm");
    if !rustix::fs::statfs(shm).is_ok_and(|fs| u64::try_from(fs.f_type) == Ok(TMPFS)) {
        eprintln!("skipped: /dev/shm is not tmpfs");
        return;
    }
    // Short: sandbox socket paths under it must fit.
    let root = shm.join(format!("chr-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let mut config = Lab::config(&root, HostPolicy::default());
    config.host_lock = Some(root.join("host.lock"));
    let world = Arc::default();
    let engine = Fake {
        world: Arc::clone(&world),
        delays: Delays::default(),
    };
    let refused = HostAgent::start(config, engine, NoStore).await.err();
    let left: Vec<_> = std::fs::read_dir(&root)
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    std::fs::remove_dir_all(&root).unwrap();
    let refused = refused.expect("an agent started on tmpfs").to_string();
    assert!(refused.contains("ext4, XFS, btrfs"), "{refused}");
    assert!(
        left.is_empty(),
        "the refused state root was written to: {left:?}"
    );
}
