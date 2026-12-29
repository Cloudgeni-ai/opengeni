//! VMM processes the host agent watches but does not parent.
//!
//! The jailer forks Firecracker into its own PID namespace and session and
//! exits, so the VMM is never a child of the host agent: it survives the
//! agent stopping, crashing or being upgraded, and the init process reaps
//! it. The agent instead holds a pidfd, which names exactly one process for
//! as long as the descriptor is open (a recycled pid can never be confused
//! with it), becomes readable when that process exits, and can signal it.

use std::fs;
use std::io;
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, OwnedFd};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use rustix::process::{Pid, PidfdFlags, Signal};
use tokio::io::Interest;
use tokio::io::unix::AsyncFd;
use tokio::sync::watch;

/// What the out-of-memory killer adds to the badness of a process that
/// keeps a VM alive, in thousandths of the host's memory: it ends nearly
/// anything else first. Not -1000, which would make it unkillable and turn
/// a host with nothing else left into a kernel panic.
pub(crate) const OOM_SCORE_ADJ: i32 = -900;

/// Makes process `pid` one of the out-of-memory killer's last choices; see
/// [`OOM_SCORE_ADJ`]. Lowering it needs `CAP_SYS_RESOURCE`. `pid` must be
/// the caller's own child, not yet reaped, so the number cannot name
/// another process; for any other use [`Process::protect_from_oom`].
pub(crate) fn protect_from_oom(pid: Pid) -> io::Result<()> {
    open_oom_score_adj(pid)?.write_all(OOM_SCORE_ADJ.to_string().as_bytes())
}

fn open_oom_score_adj(pid: Pid) -> io::Result<fs::File> {
    fs::OpenOptions::new()
        .write(true)
        .open(format!("/proc/{}/oom_score_adj", pid.as_raw_pid()))
}

/// How long before memory that could not be taken back at once is asked for
/// again.
const RELEASE_AGAIN: Duration = Duration::from_millis(1);

/// Whether a VMM process is still alive.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Exit {
    /// Still running.
    Running,
    /// Ended.
    Exited,
}

/// One VMM process, pinned by a pidfd.
#[derive(Debug)]
pub(crate) struct Process {
    pid: Pid,
    pidfd: Arc<AsyncFd<OwnedFd>>,
    exit: watch::Receiver<Exit>,
}

impl Process {
    /// Pins process `pid` and starts watching for its exit. Must be called
    /// within a Tokio runtime.
    pub fn open(pid: Pid) -> io::Result<Self> {
        let pidfd = rustix::process::pidfd_open(pid, PidfdFlags::NONBLOCK)?;
        // SAFETY: an `OwnedFd` returns the descriptor it owns from every
        // `as_raw_fd` call and keeps it open until dropped, which only
        // happens when the `AsyncFd` is.
        let pidfd = unsafe { AsyncFd::register_with_interest(pidfd, Interest::READABLE) }
            .map_err(io::Error::from)?;
        let pidfd = Arc::new(pidfd);
        let (exit_tx, exit) = watch::channel(Exit::Running);
        let watched = Arc::clone(&pidfd);
        tokio::spawn(async move {
            // A pidfd turns readable once its process has exited. An error
            // here only means the runtime is shutting down.
            let _ = watched.readable().await;
            let _ = exit_tx.send(Exit::Exited);
        });
        Ok(Self { pid, pidfd, exit })
    }

    pub fn pid(&self) -> Pid {
        self.pid
    }

    pub fn exit(&self) -> watch::Receiver<Exit> {
        self.exit.clone()
    }

    pub fn is_running(&self) -> bool {
        *self.exit.borrow() == Exit::Running
    }

    /// This process's procfs files, to be read off the async runtime.
    pub(crate) fn procfs(&self) -> Procfs {
        Procfs {
            pid: self.pid,
            pidfd: Arc::clone(&self.pidfd),
        }
    }

    /// Lowers what the out-of-memory killer counts against this process by
    /// `adj` thousandths of what it counts against (`oom_score_adj`), such
    /// as [`OOM_SCORE_ADJ`]. The file is opened by number, then written
    /// only if the pinned process has not exited since: a procfs file
    /// names the process that had the number when it was opened, and the
    /// number cannot pass to another before the pinned process exits.
    pub fn protect_from_oom(&self, adj: i32) -> io::Result<()> {
        let mut file = open_oom_score_adj(self.pid)?;
        self.still_running()?;
        file.write_all(adj.clamp(-999, 1000).to_string().as_bytes())
    }

    /// Names this process apart from every other the host has run or will
    /// run: the boot it runs in, its number, and when it started in that
    /// boot, which no later process with the same number shares. Its
    /// procfs file is opened by number and read only if the pinned process
    /// has not exited since, as in [`Self::protect_from_oom`]. Reads two
    /// small kernel files.
    pub fn identity(&self) -> io::Result<String> {
        let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id")?;
        let mut file = fs::File::open(format!("/proc/{}/stat", self.pid.as_raw_pid()))?;
        self.still_running()?;
        let mut stat = String::new();
        file.read_to_string(&mut stat)?;
        let started =
            start_time(&stat).ok_or_else(|| io::Error::other("unreadable process start time"))?;
        Ok(format!(
            "{}/{}/{started}",
            boot.trim(),
            self.pid.as_raw_pid()
        ))
    }

    /// Fails if the pinned process has exited, so its number may name
    /// another process by now.
    fn still_running(&self) -> io::Result<()> {
        still_running(&self.pidfd)
    }

    /// Kills the process, and has the kernel take back its memory at once,
    /// without waiting for its threads to end. One that was taking memory
    /// while its group is past its `memory.high` first goes on reclaiming
    /// some: with the host short that takes seconds, and is when a VM is
    /// ended for its memory.
    ///
    /// The kernel can be asked only while a thread still has that memory.
    /// Once none has, whoever still looks at it frees it, such as a reclaim
    /// or a monitor, as slowly as that one gets a processor: on a busy host
    /// up to 3.6 s. So a thread of its own kills and asks right after,
    /// [ahead of the others](hurry). A kernel that cannot (before Linux
    /// 5.15) leaves it to the threads. Succeeds if the process has already
    /// exited.
    pub async fn kill_and_release(&self) -> io::Result<()> {
        let (killed, was_killed) = tokio::sync::oneshot::channel();
        let process = Arc::clone(&self.pidfd);
        let started = std::thread::Builder::new()
            .name("vm-release".into())
            .spawn(move || {
                // The agent said at its start if the kernel refuses.
                let _ = hurry();
                let done = kill(&process);
                let failed = done.is_err();
                let mut released = process_mrelease(process.get_ref());
                // Nobody waits any more when the stop was given up.
                let _ = killed.send(done);
                // Another holds what it needs for a moment.
                while !failed
                    && let Err(rustix::io::Errno::AGAIN | rustix::io::Errno::INTR) = released
                {
                    std::thread::sleep(RELEASE_AGAIN);
                    released = process_mrelease(process.get_ref());
                }
            });
        match started {
            Ok(_) => was_killed.await.map_err(io::Error::other)?,
            Err(_) => kill(&self.pidfd),
        }
    }

    /// Resolves once the process has exited.
    pub async fn exited(&self) {
        let mut exit = self.exit.clone();
        let _ = exit.wait_for(|exit| *exit == Exit::Exited).await;
    }
}

/// The procfs files of a pinned [`Process`], each opened by number and
/// handed out only if the process has not exited since, as in
/// [`Process::protect_from_oom`]: a file names the process that had the
/// number when it was opened, so one handed out is the pinned process's
/// for good.
#[derive(Clone, Debug)]
pub(crate) struct Procfs {
    pid: Pid,
    pidfd: Arc<AsyncFd<OwnedFd>>,
}

impl Procfs {
    /// Opens `/proc/<pid>/<name>` for reading.
    pub(crate) fn open(&self, name: &str) -> io::Result<fs::File> {
        let file = fs::File::open(format!("/proc/{}/{name}", self.pid.as_raw_pid()))?;
        still_running(&self.pidfd)?;
        Ok(file)
    }
}

/// Puts the calling thread ahead of every ordinary one, for work that takes
/// a fraction of a second and that the whole host waits for. As far as the
/// kernel lets it: without the right to, it goes on as it is, at most at a
/// better nice value, and this tells what the kernel answered.
///
/// The kernel is asked itself: musl, which the released agent is linked
/// with, has a `sched_setscheduler` that only ever fails.
fn hurry() -> io::Result<()> {
    // The kernel's `sched_param` is this one number.
    let first: libc::c_int = 1;
    // SAFETY: the call names the calling thread by 0 and reads `first`,
    // which outlives it.
    let done = unsafe {
        libc::syscall(
            libc::SYS_sched_setscheduler,
            0,
            libc::SCHED_FIFO,
            &raw const first,
        )
    };
    if done == 0 {
        return Ok(());
    }
    let refused = io::Error::last_os_error();
    // SAFETY: names the calling thread by 0 and touches no memory.
    unsafe { libc::setpriority(libc::PRIO_PROCESS, 0, -20) };
    Err(refused)
}

/// Whether the thread that ends a VM can go ahead of every ordinary one
/// here, tried on a thread of its own; otherwise what the kernel answered.
/// Without it a busy host may get an ended VM's memory back seconds late.
pub fn ends_vms_first() -> io::Result<()> {
    std::thread::Builder::new()
        .spawn(hurry)?
        .join()
        .map_err(|_| io::Error::other("the thread that tried it panicked"))?
}

/// Kills the process `pidfd` pins. Succeeds if it has already exited.
fn kill(pidfd: &AsyncFd<OwnedFd>) -> io::Result<()> {
    match rustix::process::pidfd_send_signal(pidfd.get_ref(), Signal::KILL) {
        Ok(()) | Err(rustix::io::Errno::SRCH) => Ok(()),
        Err(error) => Err(error.into()),
    }
}

/// Fails if the process `pidfd` pins has exited, so its number may name
/// another process by now.
fn still_running(pidfd: &AsyncFd<OwnedFd>) -> io::Result<()> {
    let mut ready = [rustix::event::PollFd::new(
        pidfd.get_ref(),
        rustix::event::PollFlags::IN,
    )];
    let zero = rustix::event::Timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    if rustix::event::poll(&mut ready, Some(&zero))? > 0 {
        return Err(io::Error::from_raw_os_error(
            rustix::io::Errno::SRCH.raw_os_error(),
        ));
    }
    Ok(())
}

/// Takes back the memory of the killed process `pidfd` pins; see
/// [`Process::kill_and_release`].
fn process_mrelease(pidfd: &OwnedFd) -> rustix::io::Result<()> {
    // SAFETY: the call takes a descriptor, open while `pidfd` is borrowed,
    // and flags, of which there are none; it touches no memory of ours.
    let done = unsafe { libc::syscall(libc::SYS_process_mrelease, pidfd.as_raw_fd(), 0) };
    if done == 0 {
        Ok(())
    } else {
        Err(
            rustix::io::Errno::from_io_error(&io::Error::last_os_error())
                .unwrap_or(rustix::io::Errno::NOSYS),
        )
    }
}

/// Makes `command` start its process in a process group of its own, so
/// signals aimed at the agent's group (such as Ctrl-C) never reach a VM or
/// its pager.
///
/// A process group, unlike a `setsid` hook run before exec, lets the
/// standard library start the process with `posix_spawn`. A hook would make
/// it `fork` the whole agent, which locks every allocator arena and the
/// agent's address space while page tables are copied: under a burst of
/// wakes, every other agent thread then waits.
pub(crate) fn detach(command: &mut tokio::process::Command) {
    command.process_group(0);
}

/// Whether process `pid` currently belongs to the cgroup at `relative`
/// (its path below the cgroup v2 mount, starting with `/`).
pub(crate) fn in_cgroup(pid: Pid, relative: &Path) -> io::Result<bool> {
    let membership = match fs::read_to_string(format!("/proc/{}/cgroup", pid.as_raw_pid())) {
        Ok(membership) => membership,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error),
    };
    Ok(membership
        .lines()
        .filter_map(|line| line.strip_prefix("0::"))
        .any(|path| Path::new(path) == relative))
}

/// Parses a pid file the jailer wrote.
pub(crate) fn parse_pid(text: &str) -> Option<Pid> {
    text.trim()
        .parse::<i32>()
        .ok()
        .filter(|pid| *pid > 0)
        .and_then(Pid::from_raw)
}

/// When a process started, in clock ticks since boot: field 22 of its
/// `/proc/<pid>/stat`, `text`. The command name (field 2) is in
/// parentheses and may hold spaces and parentheses itself, so fields are
/// counted from the last closing one, after which field 3 comes.
pub(crate) fn start_time(text: &str) -> Option<u64> {
    let (_, after_name) = text.rsplit_once(')')?;
    after_name.split_whitespace().nth(22 - 3)?.parse().ok()
}

/// When a process that has not ended started (see [`start_time`]), or
/// `None` for one that has ended and is not yet reaped: its state (field
/// 3) is zombie (`Z`) or dead (`X`).
pub(crate) fn running_since(text: &str) -> Option<u64> {
    let (_, after_name) = text.rsplit_once(')')?;
    let state = after_name.split_whitespace().next()?;
    if matches!(state, "Z" | "X" | "x") {
        return None;
    }
    start_time(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pid_files_hold_one_positive_number() {
        assert_eq!(parse_pid("4242").map(Pid::as_raw_pid), Some(4242));
        assert_eq!(parse_pid(" 17\n").map(Pid::as_raw_pid), Some(17));
        assert!(parse_pid("").is_none());
        assert!(parse_pid("0").is_none());
        assert!(parse_pid("-3").is_none());
        assert!(parse_pid("12 13").is_none());
    }

    #[tokio::test]
    async fn a_detached_process_leads_a_group_of_its_own() {
        let mut command = tokio::process::Command::new("sleep");
        command.arg("30").kill_on_drop(true);
        detach(&mut command);
        let mut child = command.spawn().unwrap();
        let pid = Pid::from_raw(i32::try_from(child.id().unwrap()).unwrap()).unwrap();
        assert_eq!(rustix::process::getpgid(Some(pid)).unwrap(), pid);
        assert_ne!(rustix::process::getpgrp(), pid);
        child.kill().await.unwrap();
    }

    #[tokio::test]
    async fn a_pidfd_sees_its_process_exit_and_survives_pid_reuse() {
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let pid = Pid::from_raw(i32::try_from(child.id()).unwrap()).unwrap();
        let process = Process::open(pid).unwrap();
        assert!(process.is_running());
        kill(&process.pidfd).unwrap();
        process.exited().await;
        assert!(!process.is_running());
        let _ = child.wait();
        // Signalling a reaped process through its pidfd never reaches a
        // process that reused the pid.
        kill(&process.pidfd).unwrap();
    }

    #[tokio::test]
    async fn only_a_killed_process_has_its_memory_taken_back() {
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        // Until it runs its own program it may still share our memory, which
        // the kernel takes from neither.
        let comm = format!("/proc/{}/comm", child.id());
        while fs::read_to_string(&comm).unwrap() != "sleep\n" {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let pid = Pid::from_raw(i32::try_from(child.id()).unwrap()).unwrap();
        let process = Process::open(pid).unwrap();
        let running = process_mrelease(process.pidfd.get_ref());
        assert_eq!(running, Err(rustix::io::Errno::INVAL));
        assert!(process.is_running());
        kill(&process.pidfd).unwrap();
        // It may have ended by itself by now.
        let killed = process_mrelease(process.pidfd.get_ref());
        assert!(
            matches!(
                killed,
                Ok(()) | Err(rustix::io::Errno::SRCH | rustix::io::Errno::AGAIN)
            ),
            "{killed:?}"
        );
        process.kill_and_release().await.unwrap();
        process.exited().await;
        let _ = child.wait();
    }

    /// Needs the right to, which root has: the gate runs it as root, with
    /// `lab` in `COMPUTE_TEST_REQUIRE`, built as the agent is released.
    #[test]
    fn a_thread_in_a_hurry_goes_ahead_of_every_ordinary_one() {
        let (hurried, policy) = std::thread::spawn(|| {
            let hurried = hurry();
            // SAFETY: names the calling thread by 0 and touches no memory.
            let policy = unsafe { libc::syscall(libc::SYS_sched_getscheduler, 0) };
            (hurried, policy)
        })
        .join()
        .unwrap();
        assert_eq!(ends_vms_first().is_ok(), hurried.is_ok());
        let required = std::env::var("COMPUTE_TEST_REQUIRE").unwrap_or_default();
        match hurried {
            Ok(()) => assert_eq!(policy, i64::from(libc::SCHED_FIFO)),
            Err(refused) => {
                assert_eq!(refused.raw_os_error(), Some(libc::EPERM), "{refused}");
                assert_eq!(policy, i64::from(libc::SCHED_OTHER));
                assert!(
                    !required.split(',').any(|need| need == "lab"),
                    "root may go ahead: {refused}"
                );
                eprintln!("skipped: needs the right to SCHED_FIFO");
            }
        }
    }

    #[test]
    fn a_start_time_is_read_past_any_command_name() {
        let tail = "S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 987654 19 20";
        assert_eq!(
            start_time(&format!("42 (firecracker) {tail}")),
            Some(987_654)
        );
        assert_eq!(start_time(&format!("42 (a) b (c)) {tail}")), Some(987_654));
        assert_eq!(start_time("42 (firecracker) S 1 2"), None);
        assert_eq!(start_time("garbage"), None);
    }

    #[test]
    fn a_process_that_ended_has_no_start_time_while_it_runs() {
        let tail = "1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 987654 19 20";
        assert_eq!(
            running_since(&format!("42 (a) Z) S {tail}")),
            Some(987_654),
            "the state follows the last parenthesis"
        );
        assert_eq!(running_since(&format!("42 (a) D {tail}")), Some(987_654));
        assert_eq!(running_since(&format!("42 (a) Z {tail}")), None);
        assert_eq!(running_since(&format!("42 (a) X {tail}")), None);
        assert_eq!(running_since("garbage"), None);
    }

    #[tokio::test]
    async fn a_process_identity_is_its_own_and_ends_with_it() {
        let spawn = || {
            std::process::Command::new("sleep")
                .arg("30")
                .spawn()
                .unwrap()
        };
        let (mut first, mut second) = (spawn(), spawn());
        let open = |child: &std::process::Child| {
            Process::open(Pid::from_raw(i32::try_from(child.id()).unwrap()).unwrap()).unwrap()
        };
        let (one, two) = (open(&first), open(&second));
        let identity = one.identity().unwrap();
        assert_eq!(one.identity().unwrap(), identity, "an identity is stable");
        assert_ne!(two.identity().unwrap(), identity);
        let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap();
        assert!(identity.starts_with(&format!("{}/{}/", boot.trim(), first.id())));
        let files = one.procfs();
        assert!(files.open("maps").is_ok());
        for (process, child) in [(&one, &mut first), (&two, &mut second)] {
            kill(&process.pidfd).unwrap();
            process.exited().await;
            // Not yet reaped, so its number still has procfs files.
            assert!(
                process.procfs().open("maps").is_err(),
                "the files of a process that exited are not handed out"
            );
            let _ = child.wait();
        }
        assert!(files.open("maps").is_err());
        assert!(
            one.identity().is_err(),
            "a process that exited is named no more"
        );
    }

    #[test]
    fn this_process_is_in_its_own_cgroup() {
        let me = Pid::from_raw(i32::try_from(std::process::id()).unwrap()).unwrap();
        let own = fs::read_to_string("/proc/self/cgroup").unwrap();
        let path = own
            .lines()
            .find_map(|line| line.strip_prefix("0::"))
            .unwrap();
        assert!(in_cgroup(me, Path::new(path)).unwrap());
        assert!(!in_cgroup(me, Path::new("/not-this-one")).unwrap());
    }
}
