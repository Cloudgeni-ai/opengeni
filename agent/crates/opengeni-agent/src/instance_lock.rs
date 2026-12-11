//! Single-instance guard: at most ONE agent process per machine.
//!
//! Every process claims a generation-fenced NATS subject
//! (`agent.<ws>.<id>.connection.<instance>.rpc`). Two `run` processes on one
//! machine are still an operator mistake: one is denied by the control plane, but
//! the local lock avoids noisy duplicate reconnect loops and needless contention. This
//! is not theoretical — it was observed live (twice): a Finder/Raycast launch (now
//! run-by-default when enrolled, see [`run_default`](crate::run_default)) racing a
//! terminal `opengeni-agent run` produced a second full agent sharing the identity
//! for 16+ minutes.
//!
//! The fix is an OS-level advisory lock (`flock(LOCK_EX | LOCK_NB)`) on a per-user
//! lock file next to the credentials (same config dir, [`config::config_dir`]).
//! The FIRST `run` takes it and holds it for the whole process lifetime; a SECOND
//! `run` fails the non-blocking acquire and exits cleanly (a launcher double-click
//! of an already-running agent is a no-op, not an error). The lock is released when
//! the holding process exits — the OS drops the `flock` when the fd closes, so a
//! crash never leaves a stale lock wedged.
//!
//! Only `run` (explicit and run-by-default) takes the lock. `connect`,
//! `connections`, `disconnect`, `uninstall`, `service`, and `update` legitimately
//! run BESIDE a live agent and must not.
//!
//! Windows has no `flock`; there the lock is the standard library's whole-file
//! `LockFileEx` lock. It also answers "is the agent running?" for `status` and
//! `stop` without taking the lock: while it is held, reading the lock file fails
//! with a lock violation.
//!
//! On Unix the holder also says in the file whether it restarts onto its
//! installed binary on [`RESTART_SIGNAL`], with a token that changes with every
//! process image, so `opengeni-agent restart` can ask a hand-started agent to
//! restart and see it come back (see [`running_in`]). The file's contents are
//! only a description: before a pid in it is signalled, [`verify_holder`]
//! checks that it is a live `opengeni-agent` of the same user (and, on Linux,
//! the process that holds the lock).

use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::time::Duration;

use thiserror::Error;

/// The lock file name inside the config dir, next to the connection store.
const LOCK_FILE: &str = "agent.lock";

/// The signal a running agent restarts onto its installed binary on, as named
/// in the lock file by an agent that handles it.
#[cfg(unix)]
pub const RESTART_SIGNAL: nix::sys::signal::Signal = nix::sys::signal::Signal::SIGUSR2;

/// The lock-file line of an agent that handles [`RESTART_SIGNAL`].
#[cfg(unix)]
const RESTART_LINE: &str = "restart=SIGUSR2";

/// The lock-file prefix of the token naming the holder's process image.
#[cfg(unix)]
const IMAGE_PREFIX: &str = "image=";

/// The lock-file prefix of the holder's agent version.
#[cfg(unix)]
const VERSION_PREFIX: &str = "version=";

/// The lock-file line of an agent a desktop app runs as its helper.
#[cfg(unix)]
const APP_HOST_LINE: &str = "host=app";

/// The file name every agent binary is installed under.
#[cfg(unix)]
const AGENT_BINARY: &str = "opengeni-agent";

/// How long `acquire_in` waits for a lock that this pid's previous process
/// image still holds: an exec in place releases it with the old image's file
/// descriptor, but a child forked at that moment, or a `restart` probe, can
/// hold the same lock a little longer.
#[cfg(unix)]
const OWN_LOCK_GRACE: Duration = Duration::from_secs(2);

/// Why a single-instance lock could not be taken.
#[derive(Debug, Error)]
pub enum LockError {
    /// Another `opengeni-agent run` process already holds the lock. `holder_pid`
    /// is the pid recorded in the lock file by the holder at acquire time, or
    /// `None` if it could not be read (stale/racy content is tolerated — the pid
    /// is only used to make the "already running" message more helpful).
    #[error("another opengeni-agent instance holds the lock")]
    Contended {
        /// The pid the holder wrote into the lock file, best-effort.
        holder_pid: Option<u32>,
    },
    /// The config directory backing the lock file could not be resolved.
    #[error("could not resolve the config directory for the lock: {0}")]
    Config(#[from] crate::config::ConfigError),
    /// A filesystem operation on the lock file/dir failed (create/open).
    #[error("lock io error at {path}: {source}")]
    Io {
        /// The path the failing op touched.
        path: PathBuf,
        /// The underlying IO error.
        source: std::io::Error,
    },
}

impl LockError {
    fn io(path: impl Into<PathBuf>, source: std::io::Error) -> Self {
        Self::Io {
            path: path.into(),
            source,
        }
    }
}

/// A held single-instance lock. Keep this alive for the process lifetime: dropping
/// it releases the lock (the OS also releases it automatically when the process
/// exits, which is what makes a crashed holder self-heal).
#[must_use = "the lock is released as soon as this guard is dropped"]
pub struct InstanceLock {
    // The `flock` lives on the open file description; holding the owned handle
    // holds the lock. `nix::fcntl::Flock` owns the `File` and unlocks on drop.
    #[cfg(unix)]
    flock: nix::fcntl::Flock<std::fs::File>,
    // Non-unix: the open handle holds the whole-file lock; closing it unlocks.
    #[cfg(not(unix))]
    _file: std::fs::File,
}

#[cfg(unix)]
impl InstanceLock {
    /// Records that this process restarts onto its installed binary on
    /// [`RESTART_SIGNAL`]. Call only once the signal is handled: until then it
    /// would end the process.
    pub fn advertise_restart(&mut self) {
        let image = uuid::Uuid::new_v4();
        write_holder(
            &mut self.flock,
            &format!(
                "{}\n{RESTART_LINE}\n{IMAGE_PREFIX}{image}\n{VERSION_PREFIX}{}\n",
                std::process::id(),
                env!("CARGO_PKG_VERSION"),
            ),
        );
    }
}

#[cfg(unix)]
impl InstanceLock {
    /// Records that a desktop app runs this agent as its helper and starts it
    /// again when it exits, so it is left to the app.
    pub fn record_app_host(&mut self) {
        write_holder(
            &mut self.flock,
            &format!("{}\n{APP_HOST_LINE}\n", std::process::id()),
        );
    }
}

/// The agent holding the lock, as its lock file describes it.
#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Holder {
    /// The holder's pid, if it recorded one.
    pub pid: Option<u32>,
    /// Whether it restarts onto its installed binary on [`RESTART_SIGNAL`].
    pub restarts: bool,
    /// A token naming the holder's process image; a restart changes it.
    pub image: Option<String>,
    /// The holder's agent version, if it recorded one.
    pub version: Option<String>,
    /// Whether a desktop app runs it (and would start it again).
    pub app: bool,
}

#[cfg(unix)]
impl Holder {
    fn parse(contents: &str) -> Self {
        let mut lines = contents.lines();
        let pid = lines.next().and_then(|line| line.trim().parse().ok());
        let mut holder = Self::bare(pid);
        for line in lines {
            let line = line.trim();
            if line == RESTART_LINE {
                holder.restarts = true;
            } else if let Some(image) = line.strip_prefix(IMAGE_PREFIX) {
                holder.image = Some(image.to_owned());
            } else if let Some(version) = line.strip_prefix(VERSION_PREFIX) {
                holder.version = Some(version.to_owned());
            } else if line == APP_HOST_LINE {
                holder.app = true;
            }
        }
        holder
    }

    /// A holder known only by its pid.
    fn bare(pid: Option<u32>) -> Self {
        Self {
            pid,
            restarts: false,
            image: None,
            version: None,
            app: false,
        }
    }
}

/// The agent running from config dir `dir`, or `None` when none holds its lock.
///
/// On Linux the kernel's lock table names the holder, so nothing is locked and
/// a pid the file records but that does not hold the lock is never returned.
/// The table names the file by device and inode, but its device can differ
/// from the one `stat` reports (btrfs subvolumes), so it is matched by inode
/// and the holder confirmed by having this very file open. When the table
/// can't be read or the holder can't be inspected (another user's process),
/// it probes the lock as other systems do.
///
/// Elsewhere it probes with a non-blocking shared lock that is released at
/// once; an agent starting in that instant retries (see [`acquire_in`]) only
/// when it is the same process restarting, so a racing fresh start can still
/// exit as a duplicate, which only a person or tool racing a start can cause.
///
/// # Errors
///
/// [`LockError::Io`] when the lock file exists but cannot be opened or probed.
#[cfg(unix)]
pub fn running_in(dir: &Path) -> Result<Option<Holder>, LockError> {
    let path = dir.join(LOCK_FILE);
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::MetadataExt as _;

        let metadata = match std::fs::metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(LockError::io(&path, error)),
        };
        if let Ok(table) = std::fs::read_to_string("/proc/locks") {
            let candidates = flock_candidates(&table, metadata.ino());
            // Nothing holds a lock on any file with this inode.
            if candidates.is_empty() {
                return Ok(None);
            }
            if let Some(pid) = candidates
                .into_iter()
                .find(|pid| has_open(*pid, metadata.dev(), metadata.ino()))
            {
                let recorded = Holder::parse(&std::fs::read_to_string(&path).unwrap_or_default());
                // A description written by another pid is not this holder's.
                return Ok(Some(if recorded.pid == Some(pid) {
                    recorded
                } else {
                    Holder::bare(Some(pid))
                }));
            }
        }
    }
    probe_lock(&path)
}

/// The pids holding a `flock` on a file with this inode, from the kernel's
/// lock table (`/proc/locks`). Waiters (`->` lines) hold nothing.
#[cfg(target_os = "linux")]
fn flock_candidates(table: &str, inode: u64) -> Vec<u32> {
    table
        .lines()
        .filter_map(|line| {
            let fields: Vec<&str> = line.split_whitespace().collect();
            // `N: FLOCK ADVISORY WRITE <pid> <maj:min:ino> <start> <end>`
            match fields.as_slice() {
                [_, "FLOCK", _, _, pid, id, ..]
                    if id.rsplit(':').next().and_then(|ino| ino.parse().ok()) == Some(inode) =>
                {
                    pid.parse().ok()
                }
                _ => None,
            }
        })
        .collect()
}

/// Whether process `pid` has the file `dev`/`inode` open.
#[cfg(target_os = "linux")]
fn has_open(pid: u32, dev: u64, inode: u64) -> bool {
    use std::os::unix::fs::MetadataExt as _;
    let Ok(entries) = std::fs::read_dir(format!("/proc/{pid}/fd")) else {
        return false;
    };
    entries.flatten().any(|entry| {
        std::fs::metadata(entry.path())
            .is_ok_and(|metadata| metadata.dev() == dev && metadata.ino() == inode)
    })
}

/// Finds the holder by trying a non-blocking shared lock, released at once.
#[cfg(unix)]
fn probe_lock(path: &Path) -> Result<Option<Holder>, LockError> {
    use nix::errno::Errno;
    use nix::fcntl::{Flock, FlockArg};

    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(LockError::io(path, error)),
    };
    match Flock::lock(file, FlockArg::LockSharedNonblock) {
        Ok(_free) => Ok(None),
        Err((_file, errno)) if errno == Errno::EWOULDBLOCK => Ok(Some(Holder::parse(
            &std::fs::read_to_string(path).unwrap_or_default(),
        ))),
        Err((_file, errno)) => Err(LockError::io(
            path,
            std::io::Error::from_raw_os_error(errno as i32),
        )),
    }
}

/// Checks that `pid`, named as the holder of the lock in `dir`, may be
/// signalled: a live `opengeni-agent` process of this user. As root it also
/// requires a lock file root owns, so a user's file can't point root at a
/// process.
///
/// # Errors
///
/// A human-facing reason the process must not be signalled.
#[cfg(unix)]
pub fn verify_holder(dir: &Path, pid: u32) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt as _;

    let euid = nix::unistd::geteuid().as_raw();
    let path = dir.join(LOCK_FILE);
    let owner = std::fs::metadata(&path)
        .map_err(|error| format!("could not read {}: {error}", path.display()))?
        .uid();
    if euid == 0 && owner != 0 {
        return Err(format!(
            "{} belongs to another user; run this as that user, not as root.",
            path.display()
        ));
    }
    let (uid, executable) = process_identity(pid)
        .ok_or_else(|| format!("process {pid} is not running or can't be inspected."))?;
    if uid != euid {
        return Err(format!("process {pid} belongs to another user."));
    }
    if !is_agent_binary(&executable) {
        return Err(format!(
            "process {pid} is not opengeni-agent ({executable})."
        ));
    }
    Ok(())
}

/// Whether an executable path (as the OS reports it) is an agent binary.
#[cfg(unix)]
fn is_agent_binary(executable: &str) -> bool {
    // Linux marks a replaced executable `… (deleted)`.
    let executable = executable.trim().trim_end_matches(" (deleted)");
    Path::new(executable)
        .file_name()
        .is_some_and(|name| name == AGENT_BINARY)
}

/// The owner uid and executable path of a live process.
#[cfg(target_os = "linux")]
fn process_identity(pid: u32) -> Option<(u32, String)> {
    use std::os::unix::fs::MetadataExt as _;
    let proc_dir = PathBuf::from(format!("/proc/{pid}"));
    let uid = std::fs::metadata(&proc_dir).ok()?.uid();
    let executable = std::fs::read_link(proc_dir.join("exe")).ok()?;
    Some((uid, executable.to_string_lossy().into_owned()))
}

/// The owner uid and executable path of a live process, from `ps` (on macOS
/// its `comm` column is the executable path the kernel recorded at exec).
#[cfg(all(unix, not(target_os = "linux")))]
fn process_identity(pid: u32) -> Option<(u32, String)> {
    let output = std::process::Command::new("/bin/ps")
        .args(["-o", "uid=", "-o", "comm=", "-p", &pid.to_string()])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let (uid, executable) = text.trim().split_once(char::is_whitespace)?;
    Some((uid.parse().ok()?, executable.trim().to_owned()))
}

/// Acquires the single-instance lock in the agent's config dir. Convenience over
/// [`acquire_in`] using [`config::config_dir`](crate::config::config_dir).
///
/// # Errors
///
/// [`LockError::Contended`] if another instance holds it, [`LockError::Config`] if
/// the config dir cannot be resolved, or [`LockError::Io`] on a filesystem failure.
pub fn acquire() -> Result<InstanceLock, LockError> {
    let dir = crate::config::config_dir()?;
    acquire_in(&dir)
}

/// Acquires the lock file inside `dir`, creating the directory if needed. Takes a
/// non-blocking exclusive `flock`; on contention returns [`LockError::Contended`]
/// with the holder's recorded pid (best-effort). On success records THIS process's
/// pid into the file so a later contender can name us.
///
/// The `dir` seam exists so tests can point at a temp dir (real acquisition,
/// isolated path) without touching the user's real config dir.
///
/// # Errors
///
/// See [`acquire`].
pub fn acquire_in(dir: &Path) -> Result<InstanceLock, LockError> {
    std::fs::create_dir_all(dir).map_err(|source| LockError::io(dir, source))?;
    let path = dir.join(LOCK_FILE);
    // read+write+create, but DO NOT truncate: on contention we must leave the
    // holder's pid intact (we never win the lock, so we never rewrite it).
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)
        .map_err(|source| LockError::io(&path, source))?;

    #[cfg(unix)]
    {
        use nix::errno::Errno;
        use nix::fcntl::{Flock, FlockArg};

        let deadline = std::time::Instant::now() + OWN_LOCK_GRACE;
        let mut file = file;
        loop {
            match Flock::lock(file, FlockArg::LockExclusiveNonblock) {
                Ok(mut flock) => {
                    record_pid(&mut flock);
                    return Ok(InstanceLock { flock });
                }
                // A non-blocking exclusive lock that fails with EWOULDBLOCK/EAGAIN
                // means another process holds it — that is our contention signal.
                // (`Flock::lock` hands the file back on error.) Any OTHER errno is a
                // genuine IO failure, surfaced as such.
                Err((returned, errno)) => {
                    if errno != Errno::EWOULDBLOCK {
                        return Err(LockError::io(
                            &path,
                            std::io::Error::from_raw_os_error(errno as i32),
                        ));
                    }
                    let holder_pid = read_holder_pid(&path);
                    // This pid's previous image (a restart in place) can still
                    // hold it for a moment; anyone else is a second agent.
                    if holder_pid != Some(std::process::id())
                        || std::time::Instant::now() >= deadline
                    {
                        return Err(LockError::Contended { holder_pid });
                    }
                    std::thread::sleep(Duration::from_millis(50));
                    file = returned;
                }
            }
        }
    }
    #[cfg(not(unix))]
    {
        use std::io::Write as _;
        match file.try_lock() {
            Ok(()) => {
                // Written through the locking handle, so the file is never empty
                // while held and a reader always meets the lock (see `is_held`).
                let mut holder = &file;
                let _ = file.set_len(0);
                let _ = holder.write_all(std::process::id().to_string().as_bytes());
                let _ = holder.flush();
                crate::windows_control::record_pid(dir);
                Ok(InstanceLock { _file: file })
            }
            Err(std::fs::TryLockError::WouldBlock) => Err(LockError::Contended {
                holder_pid: crate::windows_control::recorded_pid(dir),
            }),
            Err(std::fs::TryLockError::Error(source)) => Err(LockError::io(&path, source)),
        }
    }
}

/// Whether a running agent holds the lock in `dir`, without taking it (taking it,
/// even briefly, could turn away an agent that is starting at that moment).
#[cfg(windows)]
#[must_use]
pub fn is_held_in(dir: &Path) -> bool {
    use std::io::Read as _;
    // ERROR_LOCK_VIOLATION: the bytes are locked by another handle.
    const LOCK_VIOLATION: i32 = 33;
    let Ok(mut file) = std::fs::File::open(dir.join(LOCK_FILE)) else {
        return false;
    };
    let mut byte = [0_u8; 1];
    matches!(file.read(&mut byte), Err(error) if error.raw_os_error() == Some(LOCK_VIOLATION))
}

/// Records this process's pid into the (now-locked) lock file so a later contender
/// can name the holder. Best-effort: a write failure only degrades the contention
/// message, never the lock itself.
#[cfg(unix)]
fn record_pid(flock: &mut nix::fcntl::Flock<std::fs::File>) {
    write_holder(flock, &format!("{}\n", std::process::id()));
}

/// Replaces the lock file's contents. Best-effort: a write failure only
/// degrades what other processes learn about the holder, never the lock.
#[cfg(unix)]
fn write_holder(flock: &mut nix::fcntl::Flock<std::fs::File>, contents: &str) {
    use std::io::{Seek, SeekFrom, Write};
    // Method calls auto-deref through `Flock`'s `DerefMut` to the inner `File`.
    let _ = flock.set_len(0);
    let _ = flock.seek(SeekFrom::Start(0));
    let _ = flock.write_all(contents.as_bytes());
    let _ = flock.flush();
}

/// Reads the holder pid the lock file records, tolerating stale/garbage content
/// (returns `None` rather than erroring — the pid is purely advisory).
#[cfg(unix)]
fn read_holder_pid(path: &Path) -> Option<u32> {
    Holder::parse(&std::fs::read_to_string(path).ok()?).pid
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// A fresh acquire in an empty dir succeeds and records our pid.
    #[test]
    fn acquire_succeeds_and_records_pid() {
        let dir = tempfile::tempdir().expect("tempdir");
        let lock = acquire_in(dir.path()).expect("first acquire");
        let recorded = read_holder_pid(&dir.path().join(LOCK_FILE));
        assert_eq!(recorded, Some(std::process::id()));
        drop(lock);
    }

    /// A SECOND acquire against the same dir while the first is held contends —
    /// even within one process, because two independent `open` file descriptions
    /// contend under `flock` (the exact same-machine race the guard exists for).
    /// The contention carries the first holder's recorded pid (this process).
    #[test]
    fn second_acquire_while_held_contends() {
        let dir = tempfile::tempdir().expect("tempdir");
        let _held = acquire_in(dir.path()).expect("first acquire");
        // `InstanceLock` wraps a non-`Debug` `Flock`, so match without formatting
        // the `Ok` value.
        match acquire_in(dir.path()) {
            Err(LockError::Contended { holder_pid }) => {
                assert_eq!(holder_pid, Some(std::process::id()));
            }
            Err(e) => panic!("expected Contended, got a different error: {e:?}"),
            Ok(_) => panic!("expected Contended, but the second acquire succeeded"),
        }
    }

    /// Dropping the guard releases the lock, so a subsequent acquire succeeds.
    #[test]
    fn lock_is_released_on_drop() {
        let dir = tempfile::tempdir().expect("tempdir");
        let first = acquire_in(dir.path()).expect("first acquire");
        drop(first);
        let _second = acquire_in(dir.path()).expect("re-acquire after drop");
    }

    /// Another process finds the holder without taking the lock from it, learns
    /// whether it restarts on the signal, and sees a new token per image.
    #[test]
    fn a_running_agent_is_found_and_says_whether_it_restarts() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert_eq!(running_in(dir.path()).expect("probe"), None);
        let mut held = acquire_in(dir.path()).expect("first acquire");
        let before = running_in(dir.path()).expect("probe").expect("held");
        assert_eq!(before.pid, Some(std::process::id()));
        assert!(!before.restarts);
        // The probe left the lock with its holder.
        assert!(matches!(
            acquire_in(dir.path()),
            Err(LockError::Contended { .. })
        ));
        held.advertise_restart();
        let advertised = running_in(dir.path()).expect("probe").expect("held");
        assert_eq!(advertised.pid, Some(std::process::id()));
        assert!(advertised.restarts);
        held.advertise_restart();
        let next = running_in(dir.path()).expect("probe").expect("held");
        assert!(next.image.is_some() && next.image != advertised.image);
        drop(held);
        assert_eq!(running_in(dir.path()).expect("probe"), None);
    }

    /// Lock files written by earlier agents (a bare pid) still name the holder.
    #[test]
    fn earlier_lock_files_parse_as_a_holder_that_does_not_restart() {
        assert_eq!(Holder::parse("4242"), Holder::bare(Some(4242)));
        assert_eq!(Holder::parse("garbage").pid, None);
    }

    #[test]
    fn the_lock_file_records_the_version() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut held = acquire_in(dir.path()).expect("acquire");
        held.advertise_restart();
        let holder = Holder::parse(&std::fs::read_to_string(dir.path().join(LOCK_FILE)).unwrap());
        assert_eq!(holder.version.as_deref(), Some(env!("CARGO_PKG_VERSION")));
    }

    /// A lock file naming another process, which holds no lock and is not an
    /// agent, never gets it signalled.
    #[test]
    fn a_forged_lock_file_names_no_agent_to_signal() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut victim = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn sleep");
        std::fs::write(
            dir.path().join(LOCK_FILE),
            format!("{}\n{RESTART_LINE}\n{IMAGE_PREFIX}forged\n", victim.id()),
        )
        .unwrap();
        // On Linux the kernel's lock table shows nobody holds it.
        #[cfg(target_os = "linux")]
        assert_eq!(running_in(dir.path()).expect("probe"), None);
        let refused = verify_holder(dir.path(), victim.id()).expect_err("not an agent");
        assert!(refused.contains("is not opengeni-agent"), "{refused}");
        // A pid nothing runs as is refused too.
        victim.kill().unwrap();
        victim.wait().unwrap();
        assert!(verify_holder(dir.path(), victim.id()).is_err());
    }

    /// The holder found through the lock table is the locking process, whatever
    /// pid the file's text names.
    #[cfg(target_os = "linux")]
    #[test]
    fn the_holder_is_the_process_the_kernel_says_holds_the_lock() {
        let dir = tempfile::tempdir().expect("tempdir");
        let _held = acquire_in(dir.path()).expect("acquire");
        std::fs::write(dir.path().join(LOCK_FILE), "1\nrestart=SIGUSR2\n").unwrap();
        let holder = running_in(dir.path()).expect("probe").expect("held");
        assert_eq!(holder, Holder::bare(Some(std::process::id())));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_lock_table_is_read_by_inode() {
        let table = "1: FLOCK  ADVISORY  WRITE 25577 fe:00:88 0 EOF\n\
                     1: -> FLOCK  ADVISORY  WRITE 99 fe:00:88 0 EOF\n\
                     2: POSIX  ADVISORY  WRITE 31 fe:00:90 0 EOF\n\
                     3: FLOCK  ADVISORY  WRITE 668 fe:00:130823 0 EOF\n\
                     4: FLOCK  ADVISORY  WRITE 700 00:2f:88 0 EOF\n";
        assert_eq!(flock_candidates(table, 88), vec![25577, 700]);
        assert_eq!(flock_candidates(table, 130_823), vec![668]);
        assert_eq!(flock_candidates(table, 90), Vec::<u32>::new());
        assert_eq!(flock_candidates(table, 8), Vec::<u32>::new());
    }

    /// btrfs: the lock table names the filesystem's device, `stat` a
    /// subvolume's. The holder is still found, by inode and its open file.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_holder_listed_under_another_device_is_found_by_its_open_file() {
        use std::os::unix::fs::MetadataExt as _;
        let dir = tempfile::tempdir().expect("tempdir");
        let _held = acquire_in(dir.path()).expect("acquire");
        let metadata = std::fs::metadata(dir.path().join(LOCK_FILE)).unwrap();
        let me = std::process::id();
        let table = format!(
            "1: FLOCK  ADVISORY  WRITE {me} 00:2f:{} 0 EOF\n",
            metadata.ino()
        );
        let candidates = flock_candidates(&table, metadata.ino());
        assert_eq!(candidates, vec![me]);
        assert!(has_open(me, metadata.dev(), metadata.ino()));
        // A process without the file open is not the holder.
        let mut other = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn sleep");
        assert!(!has_open(other.id(), metadata.dev(), metadata.ino()));
        other.kill().unwrap();
        other.wait().unwrap();
        // The probe used when the table can't confirm a holder finds it too.
        let probed = probe_lock(&dir.path().join(LOCK_FILE))
            .expect("probe")
            .expect("held");
        assert_eq!(probed.pid, Some(me));
    }

    #[test]
    fn an_app_hosted_agent_says_so() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut held = acquire_in(dir.path()).expect("acquire");
        held.record_app_host();
        let holder = running_in(dir.path()).expect("probe").expect("held");
        assert!(holder.app);
        assert!(!holder.restarts);
    }

    #[test]
    fn agent_binaries_are_recognized_by_name() {
        assert!(is_agent_binary("/home/u/.local/bin/opengeni-agent"));
        assert!(is_agent_binary(
            "/home/u/.local/bin/opengeni-agent (deleted)"
        ));
        assert!(is_agent_binary(
            "/Applications/Opengeni.app/Contents/MacOS/opengeni-agent"
        ));
        assert!(!is_agent_binary("/usr/bin/sleep"));
        assert!(!is_agent_binary("/tmp/opengeni-agent-evil"));
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;

    #[test]
    fn a_held_lock_turns_away_a_second_agent_and_reads_as_running() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert!(!is_held_in(dir.path()));
        let held = acquire_in(dir.path()).expect("first acquire");
        assert!(is_held_in(dir.path()));
        match acquire_in(dir.path()) {
            Err(LockError::Contended { holder_pid }) => {
                assert_eq!(holder_pid, Some(std::process::id()));
            }
            Err(e) => panic!("expected Contended, got a different error: {e:?}"),
            Ok(_) => panic!("expected Contended, but the second acquire succeeded"),
        }
        drop(held);
        assert!(!is_held_in(dir.path()));
        let _again = acquire_in(dir.path()).expect("re-acquire after drop");
    }
}
