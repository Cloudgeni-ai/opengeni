//! A GitHub gateway proxy private to one command, so `gh` acts as the person
//! through Your GitHub.
//!
//! When an [`v1::ExecRequest`] carries `github_gateway`, the agent starts this
//! proxy for that command only. It listens on a Unix socket in a fresh `0700`
//! directory and the command's `GH_CONFIG_DIR` points at a `config.yml` that
//! sends every `gh` request over that socket (`http_unix_socket`). Requests for
//! `api.github.com` and `uploads.github.com` go to the Opengeni personal GitHub
//! gateway with the command's pass as the bearer; whatever token `gh` sent is
//! dropped. Any other host (a log or archive download GitHub redirected to) is
//! fetched directly, without credentials. This mirrors the managed sandboxes'
//! JavaScript proxy (`GH_GATEWAY_PROXY_SCRIPT` in `@opengeni/runtime`).
//!
//! The pass is read from the request's own environment (never the agent's),
//! kept in memory only and never logged. It lasts a few minutes, so while the
//! command runs the proxy trades it at the gateway for a fresh one shortly
//! before it expires; the gateway renews a pass only while the chat turn it
//! was made for is still running. Renewed passes stay in the proxy's memory.
//! Dropping the returned guard (the
//! command ended, was killed, timed out or was cancelled) stops the proxy and
//! removes its directory, and cancels the upstream requests still open.

use std::collections::HashMap;
use std::ffi::OsString;
use std::future::Future;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::task::{Context, Poll};
use std::time::Duration;

use opengeni_agent_proto::v1;

#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};
#[cfg(windows)]
use uds_windows::{UnixListener, UnixStream};

use crate::run_as::RunAsIdentity;

/// The gateway route for each GitHub host `gh` talks to.
const ROUTES: [(&str, &str); 2] = [
    ("api.github.com", "/v1/github/personal/gateway/api"),
    ("uploads.github.com", "/v1/github/personal/gateway/uploads"),
];
/// The gateway route that trades a current pass for a fresh one
/// (`apps/api/src/routes/personal-github-gateway.ts`).
const RENEWAL_ROUTE: &str = "/v1/github/personal/gateway/pass";
/// When the proxy renews the command's pass.
#[derive(Clone, Copy)]
struct RenewTimes {
    /// The first renewal, after the command starts.
    first: Duration,
    /// The shortest wait between renewals, and the wait after one that
    /// failed or was refused (the gateway was unreachable, busy or briefly
    /// unable to check the pass).
    min: Duration,
    /// The longest the pass a command starts with lasts: a refused renewal
    /// is tried again until then.
    lifetime: Duration,
}

impl RenewTimes {
    /// A command's pass has at least two minutes left when it starts.
    const DEFAULT: Self = Self {
        first: Duration::from_secs(60),
        min: Duration::from_secs(15),
        lifetime: Duration::from_secs(300),
    };
}

/// A renewed pass is renewed again this long before it expires.
const RENEW_LEAD: Duration = Duration::from_secs(120);
/// The longest a renewal request may take.
const RENEW_TIMEOUT: Duration = Duration::from_secs(30);
/// The largest renewal answer read; real ones are under a kilobyte.
const MAX_RENEWAL_BYTES: usize = 64 * 1024;

/// Hop-by-hop and credential headers never forwarded in either direction.
const DROPPED_HEADERS: [&str; 10] = [
    "authorization",
    "connection",
    "host",
    "keep-alive",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

/// The token `gh` gets when the machine has no github.com login of its own,
/// so it starts. The proxy drops it like any other token, and GitHub refuses
/// it. It is new for every command: gh keys its response cache on its
/// token, so commands never share cached answers through it.
fn placeholder_token() -> String {
    format!("opengeni-gateway-{}", short_id())
}

/// The `hosts.yml` written when the machine has no github.com login: the
/// placeholder reaches `gh` only, not the other programs the command runs.
fn placeholder_hosts(token: &str) -> String {
    format!(
        "github.com:\n    users:\n        opengeni:\n            oauth_token: {token}\n    oauth_token: {token}\n    user: opengeni\n    git_protocol: https\n"
    )
}

/// The most of the machine's `hosts.yml` read to find its github.com login.
const MAX_HOSTS_BYTES: u64 = 64 * 1024;

/// Sent when the request names no usable pass, mirroring the managed proxy.
const MISSING_PASS_MESSAGE: &str =
    "GitHub access is unavailable for this session. Run the command again in a new message.";
/// Sent when the gateway refuses the pass: the proxy renews it while the
/// command runs, but only while the chat turn that started the command does.
const PASS_REFUSED_MESSAGE: &str = "Opengeni: the Your GitHub credentials for this command were refused or have expired. Run the gh command again.";
const UNREACHABLE_MESSAGE: &str = "The GitHub gateway is unreachable. Try again.";
const BUSY_MESSAGE: &str = "Too many GitHub requests at once from this command. Try again.";

const MAX_CONNECTIONS: usize = 64;
const MAX_HEAD_BYTES: usize = 64 * 1024;
const MAX_HEADERS: usize = 128;
const READ_TIMEOUT: Duration = Duration::from_secs(300);
/// After answering, the proxy closes its side and reads what `gh` still
/// sends (an unread request) for at most this long and this much before it
/// closes the connection, so the answer is not lost to a reset: Windows, and
/// Linux too, reset a connection closed with unread data.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_DRAIN_BYTES: usize = 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// Bounds a stalled upstream while the command runs: the wait for an
/// answer's head, and each wait for more of its body. The command's end
/// cancels every upstream request at once. (Short in this crate's unit
/// tests.)
const UPSTREAM_IDLE_TIMEOUT: Duration = if cfg!(test) {
    Duration::from_secs(2)
} else {
    Duration::from_secs(30 * 60)
};
/// An upload (`uploads.github.com`, release assets) waits for the whole body
/// and the answer's head at once, so it gets this much longer bound.
const UPSTREAM_UPLOAD_TIMEOUT: Duration = Duration::from_secs(12 * 60 * 60);
/// Detects a gateway or download connection that died silently (for example
/// after the machine slept), so its thread does not wait forever.
const TCP_KEEPALIVE: Duration = Duration::from_secs(30);
const MAX_ACCEPT_BACKOFF: Duration = Duration::from_secs(1);
/// How often an idle listener checks whether its command ended. It is never
/// woken by connecting to it: the command's account could have replaced the
/// socket. A connection is accepted as soon as it arrives on Unix; Windows
/// checks for one this often.
#[cfg(unix)]
const ACCEPT_POLL: Duration = Duration::from_millis(250);
#[cfg(windows)]
const ACCEPT_POLL: Duration = Duration::from_millis(100);
/// The gateway's answer when it can't open the pass (in practice: it
/// expired), from `apps/api/src/routes/personal-github-gateway.ts`.
const GATEWAY_PASS_REFUSAL: &[u8] = b"GitHub access for this command is unavailable.";
/// The largest gateway 401 body passed on; a larger one is never cut short
/// silently but answered as unreachable. Real ones are a few hundred bytes.
const MAX_UNAUTHORIZED_BYTES: u64 = 1024 * 1024;

/// The socket's file name inside the proxy directory; short, because a Unix
/// socket path is limited to about a hundred bytes.
const SOCKET_NAME: &str = "gh.sock";

/// Where a gateway host's requests go.
#[derive(Clone)]
enum Upstream {
    /// The Opengeni gateway at `base` (scheme, host and path, no trailing
    /// slash), authenticated with the current `pass`. When `renewable` (the
    /// proxy's own pass, never in the command's environment), the proxy
    /// renews it while the command runs; a command's own pass isn't renewed.
    Gateway {
        base: String,
        pass: Arc<Mutex<String>>,
        renewable: bool,
    },
    /// The person's GitHub identity is unavailable: answer with this.
    Unavailable { status: u16, message: String },
}

/// A pass as sent in `Authorization`: printable ASCII, a sensible length.
fn usable_pass(pass: &str) -> bool {
    !pass.is_empty() && pass.len() <= 8 * 1024 && pass.bytes().all(|byte| byte.is_ascii_graphic())
}

/// The proxy's shared state, owned by its listener and connection threads.
struct ProxyState {
    upstream: Upstream,
    /// Scheme for hosts other than GitHub's: always `https`, except in tests.
    direct_scheme: &'static str,
    stop: Arc<AtomicBool>,
    /// Turns true (or its sender is gone) when the command ends: upstream
    /// requests waiting on it are cancelled.
    stopped: tokio::sync::watch::Receiver<bool>,
    active: AtomicUsize,
    /// Built on first use, on a proxy thread: most commands never run `gh`.
    client: OnceLock<Option<reqwest::Client>>,
    /// The open connections from `gh`, shut down when the command ends.
    connections: Arc<Connections>,
}

/// The proxy's open connections, so teardown can end the ones still in use.
#[derive(Default)]
struct Connections {
    open: Mutex<HashMap<u64, Connection>>,
    next: AtomicU64,
}

/// One of `gh`'s connections, shared by its reader, its writer and the list
/// teardown uses. The socket is never duplicated: on Windows a duplicate can
/// be inheritable, so a process another command starts could keep it.
#[derive(Clone)]
struct Connection(Arc<UnixStream>);

impl Connection {
    fn new(stream: UnixStream) -> Self {
        Self(Arc::new(stream))
    }
}

impl std::ops::Deref for Connection {
    type Target = UnixStream;

    fn deref(&self) -> &UnixStream {
        &self.0
    }
}

impl Read for Connection {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        (&*self.0).read(buffer)
    }
}

impl Write for Connection {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        (&*self.0).write(buffer)
    }

    fn flush(&mut self) -> io::Result<()> {
        (&*self.0).flush()
    }
}

impl Connections {
    /// Registers a connection; `None` (and the connection shut) once the proxy
    /// has stopped.
    fn track(&self, stream: &Connection, stop: &AtomicBool) -> Option<u64> {
        let mut open = self
            .open
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // Teardown sets `stop` before it takes the lock, so a connection
        // registered after it drained the map sees the flag here.
        if stop.load(Ordering::SeqCst) {
            let _ = stream.shutdown(std::net::Shutdown::Both);
            return None;
        }
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        open.insert(id, stream.clone());
        Some(id)
    }

    fn forget(&self, id: u64) {
        self.open
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&id);
    }

    fn shut_all(&self) {
        let open = std::mem::take(
            &mut *self
                .open
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        );
        for stream in open.into_values() {
            let _ = stream.shutdown(std::net::Shutdown::Both);
        }
    }
}

impl ProxyState {
    fn client(&self) -> Option<&reqwest::Client> {
        self.client
            .get_or_init(|| {
                reqwest::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .connect_timeout(CONNECT_TIMEOUT)
                    .tcp_keepalive(TCP_KEEPALIVE)
                    .no_gzip()
                    .no_brotli()
                    .no_deflate()
                    .build()
                    .ok()
            })
            .as_ref()
    }

    /// Runs one step of an upstream request (sending it, or reading more of
    /// its answer) on the proxy runtime. `None` when `limit` passed first, or
    /// the command ended: the step is then dropped, which cancels the request
    /// and closes its upstream connection.
    fn upstream<T>(&self, limit: Duration, step: impl Future<Output = T>) -> Option<T> {
        let mut stopped = self.stopped.clone();
        runtime()?.block_on(async move {
            tokio::select! {
                result = tokio::time::timeout(limit, step) => result.ok(),
                _ = stopped.wait_for(|stopped| *stopped) => None,
            }
        })
    }
}

/// The runtime upstream requests run on, shared by every command's proxy.
/// Proxy threads drive their own requests (`block_on`); its workers run the
/// connections.
fn runtime() -> Option<&'static tokio::runtime::Runtime> {
    static RUNTIME: OnceLock<Option<tokio::runtime::Runtime>> = OnceLock::new();
    RUNTIME
        .get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .thread_name("gh-gateway-io")
                .enable_all()
                .build()
                .ok()
        })
        .as_ref()
}

/// Stops a command's proxy and removes its directory when dropped.
pub struct GitHubGatewayGuard {
    stop: Arc<AtomicBool>,
    stopped: tokio::sync::watch::Sender<bool>,
    connections: Arc<Connections>,
    #[cfg_attr(not(test), allow(dead_code))]
    socket: PathBuf,
    directory: PathBuf,
    keep_directory: bool,
}

impl std::fmt::Debug for GitHubGatewayGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GitHubGatewayGuard")
            .field("directory", &self.directory)
            .finish_non_exhaustive()
    }
}

impl GitHubGatewayGuard {
    /// The directory `GH_CONFIG_DIR` names.
    #[must_use]
    pub fn directory(&self) -> &Path {
        &self.directory
    }

    /// Stops the proxy of a command that keeps running without this process
    /// (handed to a restarted agent), but keeps its directory: `gh` there
    /// still reads the configuration and fails on the closed socket instead of
    /// reaching GitHub with whatever login the command has.
    #[must_use]
    pub fn stop_keeping_directory(mut self) -> PathBuf {
        self.keep_directory = true;
        self.directory.clone()
    }

    /// Takes over the kept directory of a command a predecessor of this
    /// agent handed over, so it is removed when that command ends. Only a
    /// proxy directory this account created is taken: an `ogh-` directory
    /// (not a link) directly in a temporary directory the proxy uses.
    #[must_use]
    pub fn adopt_kept_directory(directory: &Path) -> Option<Self> {
        let name = directory.file_name()?.to_str()?;
        let parent = directory.parent()?;
        let in_temp = parent == std::env::temp_dir() || (cfg!(unix) && parent == Path::new("/tmp"));
        if !name.starts_with("ogh-") || !in_temp {
            return None;
        }
        let metadata = directory.symlink_metadata().ok()?;
        if !metadata.is_dir() {
            return None;
        }
        #[cfg(unix)]
        if std::os::unix::fs::MetadataExt::uid(&metadata) != nix::unistd::geteuid().as_raw() {
            return None;
        }
        Some(Self {
            stop: Arc::new(AtomicBool::new(true)),
            stopped: tokio::sync::watch::channel(true).0,
            connections: Arc::new(Connections::default()),
            socket: directory.join(SOCKET_NAME),
            directory: directory.to_path_buf(),
            keep_directory: false,
        })
    }
}

impl Drop for GitHubGatewayGuard {
    fn drop(&mut self) {
        // The listener sees the flag within `ACCEPT_POLL` and closes the
        // socket; the connections still open end now, so their threads finish
        // with the command, and their upstream requests are cancelled.
        self.stop.store(true, Ordering::SeqCst);
        self.stopped.send_replace(true);
        self.connections.shut_all();
        if !self.keep_directory {
            let _ = std::fs::remove_dir_all(&self.directory);
        }
    }
}

/// The environment changes a command gets for its proxy, and the guard that
/// keeps the proxy running.
pub(crate) struct GatewayEnvironment {
    /// Variables to set in the child's environment.
    pub set: Vec<(&'static str, OsString)>,
    /// Variables to remove from the child's environment.
    pub remove: Vec<&'static str>,
    /// `None` when the proxy could not start; `gh` then fails instead of
    /// using the machine's own login.
    pub guard: Option<GitHubGatewayGuard>,
}

/// Whether this machine can run the proxy: a Unix socket binds in its
/// temporary directory. Checked once per agent process.
#[must_use]
pub fn proxy_supported() -> bool {
    static SUPPORTED: OnceLock<bool> = OnceLock::new();
    *SUPPORTED.get_or_init(|| {
        let Ok(directory) = create_private_directory(false) else {
            return false;
        };
        let bound = bind_listener(&directory.join(SOCKET_NAME)).is_ok();
        let _ = std::fs::remove_dir_all(&directory);
        bound
    })
}

/// How `gh` starts logged in to github.com. Whatever token it then sends,
/// the proxy drops.
#[derive(Debug, PartialEq, Eq)]
enum Login {
    /// The command already has `GH_TOKEN` or `GITHUB_TOKEN`.
    Environment,
    /// The machine's own `hosts.yml`, linked in, so Git that `gh` runs for
    /// the machine's other repositories keeps its credentials.
    Machine(PathBuf),
    /// No github.com login: the placeholder.
    Placeholder,
}

/// Starts the proxy for one command and returns its environment changes.
/// `env` is the request's environment; `run_as` the account the command runs
/// as, which then owns the proxy directory; `cwd` the command's working
/// directory, which a relative gh configuration directory is under.
pub(crate) fn prepare(
    request: &v1::GitHubGatewayProxy,
    env: &HashMap<String, String>,
    run_as: Option<&RunAsIdentity>,
    cwd: &Path,
) -> GatewayEnvironment {
    let lookup = |name: &str| effective_var(name, env, run_as);
    let upstream = resolve_upstream(request, env, false);
    let login = if ["GH_TOKEN", "GITHUB_TOKEN"]
        .iter()
        .any(|name| lookup(name).is_some_and(|value| !value.is_empty()))
    {
        Login::Environment
    } else {
        gh_config_dir(&lookup)
            .map(|dir| cwd.join(dir).join("hosts.yml"))
            .filter(|hosts| has_github_login(hosts, run_as))
            .map_or(Login::Placeholder, Login::Machine)
    };
    let quiet = [
        ("GH_PROMPT_DISABLED", OsString::from("1")),
        ("GH_NO_UPDATE_NOTIFIER", OsString::from("1")),
        ("GH_NO_EXTENSION_UPDATE_NOTIFIER", OsString::from("1")),
    ];
    // gh before 1.12 ignores the socket and would reach GitHub with the
    // command's own login. Without one it can only send the placeholder.
    let started = if login != Login::Placeholder && !gh_uses_the_socket(&lookup, env, cwd, run_as) {
        Err(io::Error::other(
            "the command's gh could not be confirmed to be 1.12 or later, which the proxy needs",
        ))
    } else {
        start(upstream, "https", &login, run_as, RenewTimes::DEFAULT)
    };
    match started {
        Ok(guard) => GatewayEnvironment {
            set: [("GH_CONFIG_DIR", guard.directory.clone().into_os_string())]
                .into_iter()
                .chain(quiet)
                .collect(),
            remove: vec!["GH_HOST"],
            guard: Some(guard),
        },
        Err(error) => {
            tracing::warn!(%error, "the GitHub gateway proxy is not used; gh fails for this command");
            // A configuration directory that does not exist and the
            // placeholder in `GH_TOKEN`, which gh (since 1.3) prefers to
            // `GITHUB_TOKEN`: gh fails rather than using the machine's own
            // login. `GITHUB_TOKEN` stays for the command's other programs.
            let missing = std::env::temp_dir().join(format!("ogh-unavailable-{}", short_id()));
            GatewayEnvironment {
                set: [
                    ("GH_CONFIG_DIR", missing.into_os_string()),
                    ("GH_TOKEN", OsString::from(placeholder_token())),
                ]
                .into_iter()
                .chain(quiet)
                .collect(),
                remove: vec!["GH_HOST"],
                guard: None,
            }
        }
    }
}

/// A gh binary (its real path, size and modification time) and the account
/// that runs it.
type GhBinary = (PathBuf, u64, Option<std::time::SystemTime>, Option<u32>);
/// What a version manager's shim picks its gh by: the working directory and
/// the variables in `gh_selection`.
type GhSelection = (PathBuf, Vec<(String, OsString)>);
/// A check is kept per binary when that binary is gh itself, and per
/// selection when it is a shim.
type GhKey = (GhBinary, Option<GhSelection>);
/// Whether it uses the socket, and until when that holds: a check that failed
/// or timed out is repeated after `GH_RECHECK_AFTER`.
type GhAnswer = (bool, Option<std::time::Instant>);
static CHECKED: OnceLock<Mutex<HashMap<GhKey, GhAnswer>>> = OnceLock::new();

/// How `gh --version` went.
#[derive(Debug, PartialEq, Eq)]
enum GhRun {
    /// It printed `gh version <this>`.
    Version(String),
    /// It succeeded but printed no version.
    Unreadable,
    /// It ran and failed (a broken version manager shim, a script PowerShell
    /// refuses): a gh that fails to run can't use the command's login either.
    Failed,
    /// It could not be started, or its exit could not be read: unknown, so it
    /// counts as too old.
    NotRun,
    /// It did not finish in time.
    TimedOut,
}

/// The oldest gh that sends its requests over `http_unix_socket`.
const MIN_GH_VERSION: (u64, u64) = (1, 12);
/// How long the version check may take.
const GH_VERSION_TIMEOUT: Duration = Duration::from_secs(5);
const GH_RECHECK_AFTER: Duration = Duration::from_secs(60);
/// The most checks remembered; past it they start over.
const MAX_GH_CHECKS: usize = 4096;

/// Whether the `gh` on the command's `PATH`, if any, sends its requests over
/// the proxy's socket. Checked by running `gh --version` (as the command's
/// account). A version that can't be read, or a check that timed out, counts
/// as too old, as does one that can't be started; a gh that runs and fails
/// (a broken version manager shim, a script PowerShell refuses) counts as no
/// gh. Either answer from a
/// check that failed or timed out is checked again after `GH_RECHECK_AFTER`.
/// The answer is kept for gh itself. A shim (a script, or a link to a version
/// manager) may pick another gh whenever its configuration changes, so it is
/// checked for every command, and only an answer that fails closed is kept
/// for a while.
fn gh_uses_the_socket(
    lookup: &dyn Fn(&str) -> Option<OsString>,
    request_env: &HashMap<String, String>,
    cwd: &Path,
    run_as: Option<&RunAsIdentity>,
) -> bool {
    find_gh(lookup, cwd)
        .into_iter()
        .all(|gh| this_gh_uses_the_socket(gh, lookup, request_env, cwd, run_as))
}

/// Whether `gh` sends its requests over the proxy's socket.
fn this_gh_uses_the_socket(
    gh: PathBuf,
    lookup: &dyn Fn(&str) -> Option<OsString>,
    request_env: &HashMap<String, String>,
    cwd: &Path,
    run_as: Option<&RunAsIdentity>,
) -> bool {
    // Resolving links reads no file, so a FIFO can't block it.
    let Ok(real) = std::fs::canonicalize(&gh) else {
        return true;
    };
    let Ok(metadata) = std::fs::metadata(&real) else {
        return true;
    };
    let binary: GhBinary = (
        real.clone(),
        metadata.len(),
        metadata.modified().ok(),
        run_as.map(|identity| identity.uid),
    );
    let selection: GhSelection = (cwd.to_path_buf(), gh_selection(lookup, request_env));
    let checked = CHECKED.get_or_init(Mutex::default);
    {
        let checked = checked
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for key in [
            (binary.clone(), None),
            (binary.clone(), Some(selection.clone())),
        ] {
            if let Some(&(uses, until)) = checked.get(&key) {
                if until.is_none_or(|until| std::time::Instant::now() < until) {
                    return uses;
                }
            }
        }
    }
    // The command's own environment, so a version manager's shim picks the
    // gh the command would: the run-as login environment, then the request's.
    let mut env: Vec<(OsString, OsString)> = run_as
        .map(|identity| {
            identity
                .login_env()
                .into_iter()
                .map(|(name, value)| (OsString::from(name), OsString::from(value)))
                .collect()
        })
        .unwrap_or_default();
    env.extend(
        request_env
            .iter()
            .map(|(name, value)| (OsString::from(name), OsString::from(value))),
    );
    #[cfg(target_os = "linux")]
    let check = move || {
        if let Some(identity) = run_as {
            let (gh, cwd) = (gh.clone(), cwd.to_path_buf());
            // A check that can't switch to the user fails closed.
            crate::run_as::on_identity_thread(identity, move || {
                Ok((gh_version(&gh, &cwd, env), is_gh_itself(&real)))
            })
            .unwrap_or((GhRun::TimedOut, false))
        } else {
            (gh_version(&gh, cwd, env), is_gh_itself(&real))
        }
    };
    #[cfg(not(target_os = "linux"))]
    let check = move || {
        let _ = run_as;
        (gh_version(&gh, cwd, env), is_gh_itself(&real))
    };
    // Commands start on the agent's runtime: let its other work move off
    // this thread while gh runs.
    let (version, gh_itself) = match tokio::runtime::Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(check)
        }
        _ => check(),
    };
    let later = Some(std::time::Instant::now() + GH_RECHECK_AFTER);
    let (uses, until) = match version {
        GhRun::Version(version) => (version_at_least(&version, MIN_GH_VERSION), None),
        GhRun::Unreadable => (false, None),
        GhRun::Failed => (true, later),
        GhRun::TimedOut | GhRun::NotRun => (false, later),
    };
    let key = if gh_itself {
        (binary, None)
    } else if !uses {
        (binary, Some(selection))
    } else {
        return uses;
    };
    let mut checked = checked
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if checked.len() >= MAX_GH_CHECKS {
        checked.clear();
    }
    checked.insert(key, (uses, if gh_itself { until } else { later }));
    uses
}

/// Whether `real` (a resolved path) is gh itself rather than a shim that
/// picks one: it is named `gh` (`gh.exe`), isn't a script, isn't in a
/// `shims` directory (proto, Scoop) and has no `gh.shim` beside it (Scoop).
/// Runs as the command's account, and never blocks on a FIFO.
fn is_gh_itself(real: &Path) -> bool {
    let named_gh = real.file_name().is_some_and(|name| {
        if cfg!(windows) {
            name.eq_ignore_ascii_case("gh.exe")
        } else {
            name == "gh"
        }
    });
    let in_shims = real
        .parent()
        .and_then(Path::file_name)
        .is_some_and(|dir| dir.eq_ignore_ascii_case("shims"));
    if !named_gh || in_shims || real.with_file_name("gh.shim").exists() {
        return false;
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, nix::libc::O_NONBLOCK);
    let Ok(mut file) = options.open(real) else {
        return false;
    };
    if !file.metadata().is_ok_and(|metadata| metadata.is_file()) {
        return false;
    }
    let mut start = [0_u8; 2];
    file.read_exact(&mut start).is_ok() && &start != b"#!"
}

/// The variables a version manager picks gh by: `PATH`, and the command's
/// `*_VERSION`, `ASDF_*`, `MISE_*` and `RTX_*` variables, sorted.
fn gh_selection(
    lookup: &dyn Fn(&str) -> Option<OsString>,
    request_env: &HashMap<String, String>,
) -> Vec<(String, OsString)> {
    let mut selection: Vec<(String, OsString)> = request_env
        .iter()
        .filter(|(name, _)| {
            let name = name.to_ascii_uppercase();
            name.ends_with("_VERSION")
                || ["ASDF_", "MISE_", "RTX_"]
                    .iter()
                    .any(|prefix| name.starts_with(prefix))
        })
        .map(|(name, value)| (name.clone(), OsString::from(value)))
        .collect();
    if let Some(path) = lookup("PATH") {
        selection.push(("PATH".to_string(), path));
    }
    selection.sort();
    selection
}

/// The `gh` the command's shell would run. On Unix that is the first on
/// `PATH`, where an empty entry is the working directory. On Windows,
/// `cmd.exe` looks in the working directory before `PATH` and PowerShell
/// only on `PATH`, so both are returned (once if they are the same).
fn find_gh(lookup: &dyn Fn(&str) -> Option<OsString>, cwd: &Path) -> Vec<PathBuf> {
    let Some(path) = lookup("PATH") else {
        return Vec::new();
    };
    let names: Vec<OsString> = if cfg!(windows) {
        let extensions = lookup("PATHEXT")
            .and_then(|value| value.into_string().ok())
            .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".to_string());
        extensions
            .split(';')
            .filter(|extension| !extension.is_empty())
            .map(|extension| OsString::from(format!("gh{extension}")))
            .collect()
    } else {
        vec![OsString::from("gh")]
    };
    let first_in = |dirs: Vec<PathBuf>| {
        dirs.into_iter()
            .flat_map(|dir| {
                let dir = cwd.join(dir);
                names
                    .iter()
                    .map(move |name| dir.join(name))
                    .collect::<Vec<_>>()
            })
            .find(|candidate| is_executable(candidate))
    };
    let on_path: Vec<PathBuf> = std::env::split_paths(&path)
        .filter(|dir| !cfg!(windows) || !dir.as_os_str().is_empty())
        .collect();
    let mut found: Vec<PathBuf> = Vec::new();
    let mut add = |gh: Option<PathBuf>| {
        if let Some(gh) = gh {
            if !found.contains(&gh) {
                found.push(gh);
            }
        }
    };
    if cfg!(windows) {
        let from_cwd = std::iter::once(PathBuf::new())
            .chain(on_path.iter().cloned())
            .collect();
        add(first_in(from_cwd));
    }
    add(first_in(on_path.clone()));
    if cfg!(windows) {
        // PowerShell also runs `gh.ps1`, whatever `PATHEXT` says: the one in
        // the first directory holding a gh it could run.
        let script = OsString::from("gh.ps1");
        add(on_path
            .iter()
            .map(|dir| cwd.join(dir))
            .find(|dir| {
                std::iter::once(&script)
                    .chain(&names)
                    .any(|name| is_executable(&dir.join(name)))
            })
            .map(|dir| dir.join(&script))
            .filter(|candidate| is_executable(candidate)));
    }
    found
}

fn is_executable(path: &Path) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        metadata.is_file()
    }
}

/// The command that runs `gh`: a PowerShell script runs through PowerShell,
/// as from its prompt.
fn gh_command(gh: &Path) -> std::process::Command {
    let script = cfg!(windows)
        && gh
            .extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("ps1"));
    if script {
        let system = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
        let mut command = std::process::Command::new(
            Path::new(&system).join("System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
        );
        command
            // The command's own execution policy applies: a script its
            // PowerShell would refuse isn't run, and counts as no gh.
            .args(["-NoProfile", "-NonInteractive", "-File"])
            .arg(gh);
        command
    } else {
        std::process::Command::new(gh)
    }
}

/// Runs `gh --version`.
fn gh_version(gh: &Path, cwd: &Path, env: Vec<(OsString, OsString)>) -> GhRun {
    let missing = std::env::temp_dir().join(format!("ogh-unavailable-{}", short_id()));
    let mut command = gh_command(gh);
    // Its own process group, so a shim's children end with it on a timeout.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    // Its own kill-on-close Job Object, so whatever it starts ends with it.
    #[cfg(windows)]
    let Ok(job) = opengeni_agent_windows_ffi::ProcessJob::new() else {
        return GhRun::TimedOut;
    };
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::os::windows::process::CommandExt::creation_flags(
            &mut command,
            opengeni_agent_windows_ffi::ProcessJob::SUSPENDED | CREATE_NO_WINDOW,
        );
    }
    let child = command
        .arg("--version")
        .current_dir(cwd)
        .envs(env)
        .env("GH_CONFIG_DIR", missing)
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("GH_PROMPT_DISABLED", "1")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn();
    let Ok(mut child) = child else {
        return GhRun::NotRun;
    };
    // Nothing runs until the suspended child is in its job.
    #[cfg(windows)]
    if job.assign_and_resume(child.id()).is_err() {
        let _ = child.kill();
        let _ = child.wait();
        return GhRun::TimedOut;
    }
    let deadline = std::time::Instant::now() + GH_VERSION_TIMEOUT;
    // Its output is read on another thread, so one deadline covers both the
    // exit and the output (a helper it started may keep the pipe open).
    let (sender, output) = std::sync::mpsc::channel();
    let reader = child.stdout.take().map(|stdout| {
        std::thread::Builder::new()
            .name("gh-version".to_string())
            .spawn(move || {
                let mut text = String::new();
                let _ = stdout.take(64 * 1024).read_to_string(&mut text);
                let _ = sender.send(text);
            })
    });
    // Its output first, then its exit: gh isn't collected before a timeout,
    // so its process group ID stays reserved for the kill below.
    let run = match reader {
        Some(Ok(_)) => match output
            .recv_timeout(deadline.saturating_duration_since(std::time::Instant::now()))
        {
            Err(_) => GhRun::TimedOut,
            Ok(text) => loop {
                match child.try_wait() {
                    Ok(Some(status)) if status.success() => {
                        break text
                            .find("gh version ")
                            .and_then(|at| {
                                text[at + "gh version ".len()..].split_whitespace().next()
                            })
                            .map_or(GhRun::Unreadable, |version| {
                                GhRun::Version(version.to_string())
                            });
                    }
                    Ok(Some(_)) => break GhRun::Failed,
                    Err(_) => break GhRun::NotRun,
                    Ok(None) if std::time::Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Ok(None) => break GhRun::TimedOut,
                }
            },
        },
        // No reader: the version is unknown.
        _ => GhRun::TimedOut,
    };
    // On a timeout, whatever it started ends with it. gh hasn't been
    // collected then, so its process ID can't have been reused.
    #[cfg(unix)]
    if run == GhRun::TimedOut {
        if let Ok(pid) = i32::try_from(child.id()) {
            let _ = nix::sys::signal::killpg(
                nix::unistd::Pid::from_raw(pid),
                nix::sys::signal::Signal::SIGKILL,
            );
        }
    }
    // A job can't be reused, so its leftovers end in every case.
    #[cfg(windows)]
    let _ = job.terminate();
    let _ = child.kill();
    let _ = child.wait();
    run
}

/// Whether `version` (`2.40.1`, `v1.12.0`) is at least `minimum`. A build
/// without a release number (`DEV`) is current.
fn version_at_least(version: &str, minimum: (u64, u64)) -> bool {
    let version = version.strip_prefix('v').unwrap_or(version);
    if !version.starts_with(|c: char| c.is_ascii_digit()) {
        return version.eq_ignore_ascii_case("dev");
    }
    let mut parts = version
        .split(|c: char| !c.is_ascii_digit())
        .map(|part| part.parse::<u64>().unwrap_or(0));
    let major = parts.next().unwrap_or(0);
    let minor = parts.next().unwrap_or(0);
    (major, minor) >= minimum
}

/// A variable as the child sees it: the request's value, then the run-as
/// login environment, then the agent's own. Windows names ignore case.
fn effective_var(
    name: &str,
    env: &HashMap<String, String>,
    run_as: Option<&RunAsIdentity>,
) -> Option<OsString> {
    let same = |candidate: &str| {
        if cfg!(windows) {
            candidate.eq_ignore_ascii_case(name)
        } else {
            candidate == name
        }
    };
    if let Some((_, value)) = env.iter().find(|(key, _)| same(key)) {
        return Some(OsString::from(value));
    }
    if let Some(identity) = run_as {
        if let Some((_, value)) = identity.login_env().into_iter().find(|(key, _)| same(key)) {
            return Some(OsString::from(value));
        }
    }
    std::env::var_os(name)
}

/// The directory gh reads its configuration from, resolved as gh does.
fn gh_config_dir(lookup: &dyn Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    let set = |name: &str| lookup(name).filter(|value| !value.is_empty());
    if let Some(dir) = set("GH_CONFIG_DIR") {
        return Some(PathBuf::from(dir));
    }
    if let Some(dir) = set("XDG_CONFIG_HOME") {
        return Some(PathBuf::from(dir).join("gh"));
    }
    if cfg!(windows) {
        if let Some(dir) = set("AppData") {
            return Some(PathBuf::from(dir).join("GitHub CLI"));
        }
    }
    let home = if cfg!(windows) {
        set("USERPROFILE")
    } else {
        set("HOME")
    };
    home.map(|home| PathBuf::from(home).join(".config").join("gh"))
}

/// Whether `hosts` is a regular file listing a github.com login. It is read
/// carefully, because the agent may run as root while the file belongs to
/// the command's account: never through a final symlink, never blocking on a
/// FIFO or device, at most `MAX_HOSTS_BYTES`, and only when that account owns
/// it.
fn has_github_login(hosts: &Path, run_as: Option<&RunAsIdentity>) -> bool {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(
        &mut options,
        nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK,
    );
    let Ok(file) = options.open(hosts) else {
        return false;
    };
    let Ok(metadata) = file.metadata() else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    if let Some(identity) = run_as {
        if std::os::unix::fs::MetadataExt::uid(&metadata) != identity.uid {
            return false;
        }
    }
    #[cfg(not(unix))]
    let _ = run_as;
    let mut contents = String::new();
    if file
        .take(MAX_HOSTS_BYTES)
        .read_to_string(&mut contents)
        .is_err()
    {
        return false;
    }
    contents
        .lines()
        .any(|line| line.trim_end() == "github.com:")
}

/// Where gateway requests go, from the request and the command's environment.
/// Only `https` origins are accepted (`allow_loopback_http` is for tests).
fn resolve_upstream(
    request: &v1::GitHubGatewayProxy,
    env: &HashMap<String, String>,
    allow_loopback_http: bool,
) -> Upstream {
    if !request.unavailable_message.trim().is_empty() {
        return Upstream::Unavailable {
            status: 403,
            message: request.unavailable_message.trim().to_string(),
        };
    }
    let command_pass = env
        .get(&request.pass_env)
        .map(|pass| pass.trim().to_string())
        .filter(|pass| !request.pass_env.is_empty() && usable_pass(pass));
    let (Some(command_pass), Some(base)) = (
        command_pass,
        gateway_base(&request.origin, allow_loopback_http),
    ) else {
        return Upstream::Unavailable {
            status: 401,
            message: MISSING_PASS_MESSAGE.to_string(),
        };
    };
    let own_pass = Some(request.pass.trim()).filter(|pass| usable_pass(pass));
    Upstream::Gateway {
        base,
        pass: Arc::new(Mutex::new(own_pass.map_or(command_pass, str::to_string))),
        renewable: own_pass.is_some(),
    }
}

/// The gateway base URL without a trailing slash, or `None` unless `origin` is
/// an `https` URL without credentials, query or fragment.
fn gateway_base(origin: &str, allow_loopback_http: bool) -> Option<String> {
    let url = reqwest::Url::parse(origin.trim()).ok()?;
    let loopback = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    let scheme_ok =
        url.scheme() == "https" || (allow_loopback_http && loopback && url.scheme() == "http");
    if !scheme_ok
        || url.host_str().is_none_or(str::is_empty)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let path = url.path().trim_end_matches('/');
    Some(format!("{}{path}", url.origin().ascii_serialization()))
}

fn short_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..16].to_string()
}

/// Creates the proxy directory, socket and configuration and starts the
/// listener.
fn start(
    upstream: Upstream,
    direct_scheme: &'static str,
    login: &Login,
    run_as: Option<&RunAsIdentity>,
    renew: RenewTimes,
) -> io::Result<GitHubGatewayGuard> {
    let directory = create_private_directory(run_as.is_some())?;
    // From here on the guard removes the directory on any failure.
    let stop = Arc::new(AtomicBool::new(false));
    let (stopped_sender, stopped) = tokio::sync::watch::channel(false);
    let connections = Arc::new(Connections::default());
    let socket = directory.join(SOCKET_NAME);
    let guard = GitHubGatewayGuard {
        stop: Arc::clone(&stop),
        stopped: stopped_sender,
        connections: Arc::clone(&connections),
        socket: socket.clone(),
        directory: directory.clone(),
        keep_directory: false,
    };
    let listener = bind_listener(&socket)?;
    listener.set_nonblocking(true)?;
    // Only the command's account may connect, whatever the agent's umask.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600))?;
    }
    let config = directory.join("config.yml");
    write_private_file(&config, config_yaml(&socket).as_bytes())?;
    let hosts = directory.join("hosts.yml");
    let linked = match login {
        Login::Machine(machine) => link(machine, &hosts),
        Login::Environment | Login::Placeholder => false,
    };
    if *login == Login::Placeholder || (matches!(login, Login::Machine(_)) && !linked) {
        write_private_file(&hosts, placeholder_hosts(&placeholder_token()).as_bytes())?;
    }
    // The command's account gets the socket and the files gh reads or
    // updates, never the directory: it stays the agent's, so that account
    // can't rename, replace or add entries, and the ownership changes below
    // and the teardown only ever touch what the agent created. It is opened
    // for the account (search only) after the last of them.
    #[cfg(unix)]
    if let Some(identity) = run_as {
        use std::os::unix::fs::PermissionsExt as _;
        for path in [&socket, &config, &hosts] {
            let is_link = path
                .symlink_metadata()
                .map(|metadata| metadata.file_type().is_symlink());
            if is_link.is_ok_and(|is_link| !is_link) {
                std::os::unix::fs::lchown(path, Some(identity.uid), Some(identity.gid))?;
            }
        }
        std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o711))?;
    }
    let renewal = match &upstream {
        Upstream::Gateway {
            base,
            pass,
            renewable: true,
        } => Some((base.clone(), Arc::clone(pass))),
        Upstream::Gateway { .. } | Upstream::Unavailable { .. } => None,
    };
    let state = Arc::new(ProxyState {
        upstream,
        direct_scheme,
        stop,
        stopped,
        active: AtomicUsize::new(0),
        client: OnceLock::new(),
        connections,
    });
    if let (Some((base, pass)), Some(runtime)) = (renewal, runtime()) {
        runtime.spawn(keep_pass_current(Arc::clone(&state), base, pass, renew));
    }
    std::thread::Builder::new()
        .name("gh-gateway".to_string())
        .spawn(move || accept_loop(&listener, &state))?;
    Ok(guard)
}

/// What one renewal came to.
#[derive(Debug, PartialEq, Eq)]
enum Renewal {
    /// The pass was replaced; the new one lasts this long.
    Renewed(Duration),
    /// The gateway could not be reached or was busy: try again soon.
    Retry,
    /// The gateway refused (the pass expired, the chat turn ended, Your
    /// GitHub was disconnected, it couldn't check the pass just then, or it
    /// is an older Opengeni without renewal, which a rolling deploy can
    /// mix with newer ones): tried again while the current pass lasts.
    Refused,
    /// An answer this proxy doesn't understand: the command keeps its pass
    /// until that expires.
    Gone,
}

/// Renews the command's pass until the command ends, the gateway gives an
/// answer the proxy doesn't understand, or the current pass expired with
/// every renewal refused.
async fn keep_pass_current(
    state: Arc<ProxyState>,
    base: String,
    pass: Arc<Mutex<String>>,
    renew: RenewTimes,
) {
    let mut stopped = state.stopped.clone();
    let renewals = async {
        // The pass in use lasts until at most this.
        let mut expires = tokio::time::Instant::now() + renew.lifetime;
        let mut wait = renew.first;
        loop {
            tokio::time::sleep(wait).await;
            wait = match renew_pass(&state, &base, &pass).await {
                Renewal::Renewed(lasts) => {
                    expires = tokio::time::Instant::now() + lasts;
                    lasts.saturating_sub(RENEW_LEAD).max(renew.min)
                }
                Renewal::Retry => renew.min,
                Renewal::Refused if tokio::time::Instant::now() + renew.min < expires => renew.min,
                Renewal::Refused | Renewal::Gone => return,
            };
        }
    };
    tokio::select! {
        () = renewals => {}
        _ = stopped.wait_for(|stopped| *stopped) => {}
    }
}

/// Trades the current pass for a fresh one at the gateway.
async fn renew_pass(state: &ProxyState, base: &str, pass: &Mutex<String>) -> Renewal {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Renewed {
        pass: String,
        expires_in: u64,
    }
    let Some(client) = state.client() else {
        return Renewal::Retry;
    };
    let current = pass
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone();
    let request = async {
        let mut response = client
            .post(format!("{base}{RENEWAL_ROUTE}"))
            .header(reqwest::header::AUTHORIZATION, format!("Bearer {current}"))
            .header(reqwest::header::CONTENT_LENGTH, "0")
            .send()
            .await
            .ok()?;
        let status = response.status();
        let mut body = Vec::new();
        if status.is_success() {
            while let Some(chunk) = response.chunk().await.ok()? {
                body.extend_from_slice(&chunk);
                if body.len() > MAX_RENEWAL_BYTES {
                    return None;
                }
            }
        }
        Some((status, body))
    };
    let Ok(Some((status, body))) = tokio::time::timeout(RENEW_TIMEOUT, request).await else {
        return Renewal::Retry;
    };
    if status.is_client_error() && status != reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Renewal::Refused;
    }
    if !status.is_success() {
        return Renewal::Retry;
    }
    match serde_json::from_slice::<Renewed>(&body) {
        Ok(renewed) if usable_pass(&renewed.pass) => {
            *pass
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = renewed.pass;
            Renewal::Renewed(Duration::from_secs(renewed.expires_in))
        }
        // Not an answer this proxy understands: keep the pass it has.
        _ => Renewal::Gone,
    }
}

/// Links the machine's `hosts.yml` into the proxy directory. `gh` may update
/// it through the link (as it would outside the chat); the proxy directory's
/// removal never touches it.
fn link(machine: &Path, hosts: &Path) -> bool {
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(machine, hosts).is_ok();
    #[cfg(windows)]
    let linked = std::os::windows::fs::symlink_file(machine, hosts).is_ok()
        || std::fs::hard_link(machine, hosts).is_ok();
    linked
}

/// A fresh directory only the agent (and later the command's account) can use.
/// For another account it is made in `/tmp`, which that account can reach
/// even when the agent's own temporary directory is private.
fn create_private_directory(for_other_account: bool) -> io::Result<PathBuf> {
    let root = if cfg!(unix) && for_other_account {
        PathBuf::from("/tmp")
    } else {
        std::env::temp_dir()
    };
    let mut last = None;
    for _ in 0..8 {
        let directory = root.join(format!("ogh-{}", short_id()));
        #[cfg(unix)]
        let created = {
            let mut builder = std::fs::DirBuilder::new();
            std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
            builder.create(&directory)
        };
        // Owned by the agent's account, with only its access: nothing
        // inherited from the temporary directory's access list.
        #[cfg(windows)]
        let created =
            opengeni_agent_windows_ffi::private_socket::create_owner_only_directory(&directory);
        match created {
            Ok(()) => return Ok(directory),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => last = Some(error),
            Err(error) => return Err(error),
        }
    }
    Err(last.unwrap_or_else(|| io::Error::other("no proxy directory")))
}

/// The proxy's listening socket at `path`. On Windows it is never
/// inheritable, so a process another command starts can't keep a copy (Unix
/// sockets are close-on-exec).
fn bind_listener(path: &Path) -> io::Result<UnixListener> {
    #[cfg(unix)]
    {
        UnixListener::bind(path)
    }
    #[cfg(windows)]
    {
        opengeni_agent_windows_ffi::private_socket::bind_unix_listener(path)
    }
}

fn write_private_file(path: &Path, contents: &[u8]) -> io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)?.write_all(contents)
}

/// gh's configuration: every request over the socket, Git over https, no
/// prompts.
fn config_yaml(socket: &Path) -> String {
    let quoted = socket.to_string_lossy().replace('\'', "''");
    format!("version: \"1\"\ngit_protocol: https\nprompt: disabled\nhttp_unix_socket: '{quoted}'\n")
}

/// Accepts `gh`'s connections until the command ends. A failing accept (for
/// example too many open files) is retried with a backoff, never given up.
fn accept_loop(listener: &UnixListener, state: &Arc<ProxyState>) {
    let mut backoff = Duration::from_millis(10);
    while !state.stop.load(Ordering::SeqCst) {
        let mut stream = match listener.accept() {
            Ok((stream, _)) => stream,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                wait_for_connection(listener);
                continue;
            }
            Err(_) => {
                std::thread::sleep(backoff);
                backoff = (backoff * 2).min(MAX_ACCEPT_BACKOFF);
                continue;
            }
        };
        backoff = Duration::from_millis(10);
        // Some systems hand the listener's non-blocking mode on.
        if stream.set_nonblocking(false).is_err() {
            continue;
        }
        if state.active.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
            state.active.fetch_sub(1, Ordering::SeqCst);
            let _ = stream.set_write_timeout(Some(Duration::from_secs(1)));
            let _ = respond_error(&mut stream, 503, BUSY_MESSAGE);
            // Briefly: this is the listener's own thread.
            close_after_answer(&stream, Duration::from_millis(250));
            continue;
        }
        let connection_state = Arc::clone(state);
        let spawned = std::thread::Builder::new()
            .name("gh-gateway-conn".to_string())
            .spawn(move || {
                let _ = serve(stream, &connection_state);
                connection_state.active.fetch_sub(1, Ordering::SeqCst);
            });
        if spawned.is_err() {
            state.active.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

/// Waits until a connection arrives or `ACCEPT_POLL` passes.
#[cfg(unix)]
fn wait_for_connection(listener: &UnixListener) {
    use nix::poll::{poll, PollFd, PollFlags, PollTimeout};
    use std::os::fd::AsFd as _;
    let mut descriptors = [PollFd::new(listener.as_fd(), PollFlags::POLLIN)];
    let timeout =
        u16::try_from(ACCEPT_POLL.as_millis()).map_or(PollTimeout::MAX, PollTimeout::from);
    if poll(&mut descriptors, timeout).is_err() {
        std::thread::sleep(ACCEPT_POLL);
    }
}

#[cfg(windows)]
fn wait_for_connection(_listener: &UnixListener) {
    std::thread::sleep(ACCEPT_POLL);
}

/// A parsed request head.
struct RequestHead {
    method: String,
    target: String,
    headers: Vec<(String, Vec<u8>)>,
}

impl RequestHead {
    fn header(&self, name: &str) -> Option<&[u8]> {
        self.headers
            .iter()
            .find(|(candidate, _)| candidate.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_slice())
    }
}

fn read_head(reader: &mut impl BufRead) -> io::Result<Option<RequestHead>> {
    let mut head = Vec::new();
    loop {
        let before = head.len();
        let read = reader
            .by_ref()
            .take((MAX_HEAD_BYTES + 1 - head.len()) as u64)
            .read_until(b'\n', &mut head)?;
        if read == 0 {
            return if head.is_empty() {
                Ok(None)
            } else {
                Err(io::ErrorKind::UnexpectedEof.into())
            };
        }
        if head.len() > MAX_HEAD_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "request head too large",
            ));
        }
        let line = &head[before..];
        if line == b"\r\n" || line == b"\n" {
            // A blank line before any request line is tolerated, as in HTTP/1.1.
            if before == 0 {
                head.clear();
                continue;
            }
            break;
        }
    }
    let mut headers = [httparse::EMPTY_HEADER; MAX_HEADERS];
    let mut request = httparse::Request::new(&mut headers);
    match request.parse(&head) {
        Ok(httparse::Status::Complete(_)) => {}
        _ => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "malformed request",
            ))
        }
    }
    let (Some(method), Some(target)) = (request.method, request.path) else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "malformed request",
        ));
    };
    Ok(Some(RequestHead {
        method: method.to_string(),
        target: target.to_string(),
        headers: request
            .headers
            .iter()
            .map(|header| (header.name.to_string(), header.value.to_vec()))
            .collect(),
    }))
}

/// Serves one request per connection: every response says `connection:
/// close`, so `gh` opens a new connection for its next request.
fn serve(stream: UnixStream, state: &ProxyState) -> io::Result<()> {
    let stream = Connection::new(stream);
    let Some(id) = state.connections.track(&stream, &state.stop) else {
        return Ok(());
    };
    let result = serve_request(stream, state);
    state.connections.forget(id);
    result
}

fn serve_request(stream: Connection, state: &ProxyState) -> io::Result<()> {
    stream.set_read_timeout(Some(READ_TIMEOUT))?;
    let mut writer = stream.clone();
    let mut reader = BufReader::new(stream);
    // Every answer ends with an explicit close: the body reader can still
    // hold the connection after the answer is sent.
    let result = match read_head(&mut reader) {
        Ok(Some(head)) => forward(head, reader, &mut writer, state),
        Ok(None) => Ok(()),
        Err(_) => respond_error(&mut writer, 400, "Bad request."),
    };
    let _ = writer.flush();
    close_after_answer(&writer, DRAIN_TIMEOUT);
    result
}

/// Ends the answer (`connection: close`) and lets `gh` see all of it: closes
/// the proxy's sending side, then discards what `gh` still sends until it
/// closes its side, `timeout` passes or `MAX_DRAIN_BYTES` were read.
fn close_after_answer(stream: &UnixStream, timeout: Duration) {
    let _ = stream.shutdown(std::net::Shutdown::Write);
    let deadline = std::time::Instant::now() + timeout;
    let mut buffer = [0u8; 16 * 1024];
    let mut drained = 0;
    let mut reader = stream;
    while drained < MAX_DRAIN_BYTES {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        if left.is_zero() || stream.set_read_timeout(Some(left)).is_err() {
            break;
        }
        match reader.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(read) => drained += read,
        }
    }
    let _ = stream.shutdown(std::net::Shutdown::Both);
}

fn respond_error(writer: &mut impl Write, status: u16, message: &str) -> io::Result<()> {
    let body = serde_json_message(message);
    let reason = reqwest::StatusCode::from_u16(status)
        .ok()
        .and_then(|code| code.canonical_reason())
        .unwrap_or("");
    write!(
        writer,
        "HTTP/1.1 {status} {reason}\r\ncontent-type: application/json; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        body.len()
    )?;
    writer.write_all(body.as_bytes())?;
    writer.flush()
}

/// `{"message": <message>}` with the message JSON-escaped.
fn serde_json_message(message: &str) -> String {
    let mut escaped = String::with_capacity(message.len() + 16);
    for character in message.chars() {
        match character {
            '"' => escaped.push_str("\\\""),
            '\\' => escaped.push_str("\\\\"),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write as _;
                let _ = write!(escaped, "\\u{:04x}", c as u32);
            }
            c => escaped.push(c),
        }
    }
    format!("{{\"message\":\"{escaped}\"}}")
}

fn is_dropped(name: &str) -> bool {
    DROPPED_HEADERS
        .iter()
        .any(|dropped| dropped.eq_ignore_ascii_case(name))
}

#[allow(clippy::needless_pass_by_value)] // the request body reader moves into the upstream body
fn forward(
    head: RequestHead,
    reader: BufReader<Connection>,
    writer: &mut Connection,
    state: &ProxyState,
) -> io::Result<()> {
    if !head.target.starts_with('/') {
        return respond_error(writer, 400, "Bad request.");
    }
    let host_header = head
        .header("host")
        .and_then(|value| std::str::from_utf8(value).ok())
        .unwrap_or("")
        .trim()
        .to_string();
    let host = host_header
        .rsplit_once(':')
        .filter(|(_, port)| !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()))
        .map_or(host_header.as_str(), |(name, _)| name)
        .to_ascii_lowercase();
    let route = ROUTES
        .iter()
        .find(|(gateway_host, _)| *gateway_host == host)
        .map(|(_, route)| *route);

    let content_length = head.header("content-length").map(|value| {
        std::str::from_utf8(value)
            .ok()
            .and_then(|value| value.trim().parse::<u64>().ok())
    });
    let chunked = head.header("transfer-encoding").is_some_and(|value| {
        String::from_utf8_lossy(value)
            .to_ascii_lowercase()
            .contains("chunked")
    });
    if matches!(content_length, Some(None)) || (chunked && content_length.is_some()) {
        return respond_error(writer, 400, "Bad request.");
    }
    let content_length = content_length.flatten();

    let (url, authorization) = match route {
        Some(route) => match &state.upstream {
            Upstream::Gateway { base, pass, .. } => (
                format!("{base}{route}{}", head.target),
                Some(format!(
                    "Bearer {}",
                    pass.lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                )),
            ),
            Upstream::Unavailable { status, message } => {
                return respond_error(writer, *status, message);
            }
        },
        None if !host.is_empty() => (
            format!("{}://{host_header}{}", state.direct_scheme, head.target),
            None,
        ),
        None => return respond_error(writer, 400, "Bad request."),
    };
    let Ok(url) = reqwest::Url::parse(&url) else {
        return respond_error(writer, 400, "Bad request.");
    };
    let Ok(method) = reqwest::Method::from_bytes(head.method.as_bytes()) else {
        return respond_error(writer, 400, "Bad request.");
    };
    let Some(client) = state.client() else {
        return respond_error(writer, 502, UNREACHABLE_MESSAGE);
    };

    let Ok((headers, expects_continue)) = upstream_headers(&head, authorization.as_deref()) else {
        return respond_error(writer, 401, MISSING_PASS_MESSAGE);
    };
    if expects_continue {
        writer.write_all(b"HTTP/1.1 100 Continue\r\n\r\n")?;
        writer.flush()?;
    }

    let head_request = method == reqwest::Method::HEAD;
    let mut builder = client.request(method, url).headers(headers);
    if chunked {
        builder = builder.body(reqwest::Body::wrap(RequestBody::spawn(
            ChunkedReader::new(reader),
            None,
        )?));
    } else if let Some(length) = content_length {
        if length > 0 {
            builder = builder
                .header(reqwest::header::CONTENT_LENGTH, length)
                .body(reqwest::Body::wrap(RequestBody::spawn(
                    reader.take(length),
                    Some(length),
                )?));
        } else {
            builder = builder.body(Vec::<u8>::new());
        }
    }
    // The wait for the answer includes sending the body, so an upload gets
    // long enough for a large asset over a slow link.
    let limit = if host == "uploads.github.com" {
        UPSTREAM_UPLOAD_TIMEOUT
    } else {
        UPSTREAM_IDLE_TIMEOUT
    };
    let Some(Ok(response)) = state.upstream(limit, builder.send()) else {
        return respond_error(writer, 502, UNREACHABLE_MESSAGE);
    };
    // The gateway refusing the pass gets the reason gh can act on; every
    // other answer, and its own reason, is passed on unchanged.
    if route.is_some() && response.status() == reqwest::StatusCode::UNAUTHORIZED {
        return answer_unauthorized(writer, response, state);
    }
    write_response(writer, response, head_request, state)
}

/// The next piece of an upstream answer's body: `None` at its end. An error
/// when the upstream failed or stalled for `UPSTREAM_IDLE_TIMEOUT`, or the
/// command ended.
fn next_chunk(
    response: &mut reqwest::Response,
    state: &ProxyState,
) -> io::Result<Option<bytes::Bytes>> {
    loop {
        match state.upstream(UPSTREAM_IDLE_TIMEOUT, response.chunk()) {
            Some(Ok(Some(chunk))) if chunk.is_empty() => {}
            Some(Ok(chunk)) => return Ok(chunk),
            Some(Err(_)) | None => {
                return Err(io::Error::other("the upstream answer did not complete"))
            }
        }
    }
}

/// A request body `gh` sends, read on its own thread while the upstream
/// request runs, and passed on as it arrives.
struct RequestBody {
    chunks: tokio::sync::mpsc::Receiver<io::Result<bytes::Bytes>>,
    length: Option<u64>,
}

impl RequestBody {
    /// Reads `source` (`length` bytes, when given) on a new thread. A body
    /// that ends early fails the upstream request. The thread ends with the
    /// body, when the request is dropped, or when the command's end closes
    /// `gh`'s connection.
    fn spawn(mut source: impl Read + Send + 'static, length: Option<u64>) -> io::Result<Self> {
        let (sender, chunks) = tokio::sync::mpsc::channel(2);
        std::thread::Builder::new()
            .name("gh-gateway-body".to_string())
            .spawn(move || {
                let mut buffer = vec![0u8; 64 * 1024];
                let mut sent = 0u64;
                loop {
                    let item = match source.read(&mut buffer) {
                        Ok(0) if length.is_some_and(|length| sent < length) => {
                            Err(io::ErrorKind::UnexpectedEof.into())
                        }
                        Ok(0) => return,
                        Ok(read) => {
                            sent += read as u64;
                            Ok(bytes::Bytes::copy_from_slice(&buffer[..read]))
                        }
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                        Err(error) => Err(error),
                    };
                    let failed = item.is_err();
                    if sender.blocking_send(item).is_err() || failed {
                        return;
                    }
                }
            })?;
        Ok(Self { chunks, length })
    }
}

impl http_body::Body for RequestBody {
    type Data = bytes::Bytes;
    type Error = io::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<http_body::Frame<bytes::Bytes>, io::Error>>> {
        self.chunks
            .poll_recv(cx)
            .map(|chunk| chunk.map(|chunk| chunk.map(http_body::Frame::data)))
    }

    fn size_hint(&self) -> http_body::SizeHint {
        self.length.map_or_else(
            http_body::SizeHint::default,
            http_body::SizeHint::with_exact,
        )
    }
}

/// A gateway 401: when it is the gateway's refusal of the pass, tells gh to
/// run the command again; otherwise passes the answer on as it came.
fn answer_unauthorized(
    writer: &mut Connection,
    mut response: reqwest::Response,
    state: &ProxyState,
) -> io::Result<()> {
    let headers = response.headers().clone();
    let mut body = Vec::new();
    while let Some(chunk) = next_chunk(&mut response, state)? {
        body.extend_from_slice(&chunk);
        if body.len() as u64 > MAX_UNAUTHORIZED_BYTES {
            return respond_error(writer, 502, UNREACHABLE_MESSAGE);
        }
    }
    if body
        .windows(GATEWAY_PASS_REFUSAL.len())
        .any(|window| window == GATEWAY_PASS_REFUSAL)
    {
        return respond_error(writer, 401, PASS_REFUSED_MESSAGE);
    }
    let mut head = b"HTTP/1.1 401 Unauthorized\r\n".to_vec();
    for (name, value) in &headers {
        if is_dropped(name.as_str()) || name == reqwest::header::CONTENT_LENGTH {
            continue;
        }
        head.extend_from_slice(name.as_str().as_bytes());
        head.extend_from_slice(b": ");
        head.extend_from_slice(value.as_bytes());
        head.extend_from_slice(b"\r\n");
    }
    head.extend_from_slice(
        format!(
            "content-length: {}\r\nconnection: close\r\n\r\n",
            body.len()
        )
        .as_bytes(),
    );
    writer.write_all(&head)?;
    writer.write_all(&body)?;
    writer.flush()
}

/// The headers sent upstream: `gh`'s own minus hop-by-hop and credential
/// headers, plus the pass for the gateway. Credentials are never sent to
/// another host: its requests lose `authorization` and `cookie`.
fn upstream_headers(
    head: &RequestHead,
    authorization: Option<&str>,
) -> Result<(reqwest::header::HeaderMap, bool), ()> {
    let mut headers = reqwest::header::HeaderMap::new();
    let mut expects_continue = false;
    for (name, value) in &head.headers {
        if is_dropped(name) || name.eq_ignore_ascii_case("content-length") {
            continue;
        }
        if name.eq_ignore_ascii_case("expect") {
            expects_continue = true;
            continue;
        }
        if authorization.is_none() && name.eq_ignore_ascii_case("cookie") {
            continue;
        }
        if authorization.is_some() && name.eq_ignore_ascii_case("accept-encoding") {
            continue;
        }
        let (Ok(name), Ok(value)) = (
            reqwest::header::HeaderName::from_bytes(name.as_bytes()),
            reqwest::header::HeaderValue::from_bytes(value),
        ) else {
            continue;
        };
        headers.append(name, value);
    }
    if let Some(authorization) = authorization {
        let mut value = reqwest::header::HeaderValue::from_str(authorization).map_err(|_| ())?;
        value.set_sensitive(true);
        headers.insert(reqwest::header::AUTHORIZATION, value);
        headers.insert(
            reqwest::header::ACCEPT_ENCODING,
            reqwest::header::HeaderValue::from_static("identity"),
        );
    }
    Ok((headers, expects_continue))
}

/// Streams the upstream response back to `gh`, without hop-by-hop headers.
/// A body without a length is sent chunked, and its last chunk only once the
/// whole body arrived: if the upstream fails part way, `gh` sees the
/// connection end early (as it does for a sized body) and reports an error
/// instead of keeping a truncated body.
fn write_response(
    writer: &mut Connection,
    mut response: reqwest::Response,
    head_request: bool,
    state: &ProxyState,
) -> io::Result<()> {
    let status = response.status();
    let bodiless = head_request
        || status.is_informational()
        || status == reqwest::StatusCode::NO_CONTENT
        || status == reqwest::StatusCode::NOT_MODIFIED;
    let chunked = !bodiless
        && !response
            .headers()
            .contains_key(reqwest::header::CONTENT_LENGTH);
    let mut head_bytes = format!(
        "HTTP/1.1 {} {}\r\n",
        status.as_u16(),
        status.canonical_reason().unwrap_or("")
    )
    .into_bytes();
    for (name, value) in response.headers() {
        if is_dropped(name.as_str()) {
            continue;
        }
        head_bytes.extend_from_slice(name.as_str().as_bytes());
        head_bytes.extend_from_slice(b": ");
        head_bytes.extend_from_slice(value.as_bytes());
        head_bytes.extend_from_slice(b"\r\n");
    }
    if chunked {
        head_bytes.extend_from_slice(b"transfer-encoding: chunked\r\n");
    }
    head_bytes.extend_from_slice(b"connection: close\r\n\r\n");
    writer.write_all(&head_bytes)?;
    if bodiless {
        return writer.flush();
    }
    while let Some(chunk) = next_chunk(&mut response, state)? {
        if chunked {
            write!(writer, "{:x}\r\n", chunk.len())?;
            writer.write_all(&chunk)?;
            writer.write_all(b"\r\n")?;
        } else {
            writer.write_all(&chunk)?;
        }
    }
    if chunked {
        writer.write_all(b"0\r\n\r\n")?;
    }
    writer.flush()
}

/// Decodes an HTTP/1.1 chunked request body, discarding trailers.
struct ChunkedReader<R> {
    inner: R,
    remaining: u64,
    done: bool,
}

impl<R: BufRead> ChunkedReader<R> {
    fn new(inner: R) -> Self {
        Self {
            inner,
            remaining: 0,
            done: false,
        }
    }

    fn read_line(&mut self) -> io::Result<String> {
        let mut line = Vec::new();
        self.inner
            .by_ref()
            .take(8 * 1024)
            .read_until(b'\n', &mut line)?;
        if !line.ends_with(b"\n") {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "bad chunk"));
        }
        Ok(String::from_utf8_lossy(&line).trim().to_string())
    }
}

impl<R: BufRead> Read for ChunkedReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.done || buf.is_empty() {
            return Ok(0);
        }
        if self.remaining == 0 {
            let line = self.read_line()?;
            let size = line.split(';').next().unwrap_or("").trim();
            self.remaining = u64::from_str_radix(size, 16)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "bad chunk size"))?;
            if self.remaining == 0 {
                // Trailers end at a blank line.
                while !self.read_line()?.is_empty() {}
                self.done = true;
                return Ok(0);
            }
        }
        let limit = usize::try_from(self.remaining)
            .unwrap_or(usize::MAX)
            .min(buf.len());
        let read = self.inner.read(&mut buf[..limit])?;
        if read == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        self.remaining -= read as u64;
        if self.remaining == 0 && !self.read_line()?.is_empty() {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "bad chunk end"));
        }
        Ok(read)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::mpsc;

    /// One request a fake upstream received.
    struct Seen {
        head: String,
        body: Vec<u8>,
    }

    impl Seen {
        fn header(&self, name: &str) -> Option<String> {
            self.head.lines().skip(1).find_map(|line| {
                let (key, value) = line.split_once(':')?;
                key.trim()
                    .eq_ignore_ascii_case(name)
                    .then(|| value.trim().to_string())
            })
        }

        fn request_line(&self) -> &str {
            self.head.lines().next().unwrap_or("")
        }
    }

    /// An HTTP/1.1 server on loopback that records each request and answers
    /// with `response`, serving requests on a connection until the client
    /// closes it (the proxy's client keeps connections alive).
    fn upstream(response: &'static [u8]) -> (String, mpsc::Receiver<Seen>) {
        upstream_answering(move |_| response.to_vec())
    }

    /// Like [`upstream`], answering each request with what `answer` returns.
    fn upstream_answering(
        answer: impl Fn(&Seen) -> Vec<u8> + Send + Sync + 'static,
    ) -> (String, mpsc::Receiver<Seen>) {
        let answer = Arc::new(answer);
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind upstream");
        let address = listener.local_addr().expect("address").to_string();
        let (sender, receiver) = mpsc::channel();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { return };
                let sender = sender.clone();
                let answer = Arc::clone(&answer);
                std::thread::spawn(move || {
                    let mut writer = stream.try_clone().expect("clone");
                    let mut reader = BufReader::new(stream);
                    loop {
                        let mut head = String::new();
                        loop {
                            let mut line = String::new();
                            if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                                break;
                            }
                            head.push_str(&line);
                        }
                        if head.is_empty() {
                            return;
                        }
                        let seen = Seen {
                            head,
                            body: Vec::new(),
                        };
                        let body = if let Some(length) = seen.header("content-length") {
                            let mut body = vec![0; length.parse().expect("length")];
                            reader.read_exact(&mut body).expect("body");
                            body
                        } else if seen
                            .header("transfer-encoding")
                            .is_some_and(|value| value.contains("chunked"))
                        {
                            let mut body = Vec::new();
                            ChunkedReader::new(&mut reader)
                                .read_to_end(&mut body)
                                .expect("chunked body");
                            body
                        } else {
                            Vec::new()
                        };
                        let seen = Seen { body, ..seen };
                        let response = answer(&seen);
                        let _ = sender.send(seen);
                        if writer.write_all(&response).is_err() {
                            return;
                        }
                    }
                });
            }
        });
        (address, receiver)
    }

    const OK_RESPONSE: &[u8] = b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 17\r\nconnection: keep-alive\r\nkeep-alive: timeout=5\r\nx-github-request-id: abc\r\n\r\n{\"login\":\"octo\"}\n";

    fn gateway(address: &str, pass: &str) -> Upstream {
        let request = v1::GitHubGatewayProxy {
            origin: format!("http://{address}"),
            pass_env: "OPENGENI_PERSONAL_GIT_PASS_0".to_string(),
            unavailable_message: String::new(),
            pass: String::new(),
        };
        let env = HashMap::from([("OPENGENI_PERSONAL_GIT_PASS_0".to_string(), pass.to_string())]);
        resolve_upstream(&request, &env, true)
    }

    /// A gateway whose proxy has its own pass `proxy_pass` beside the
    /// command's `command_pass`.
    fn proxy_gateway(address: &str, command_pass: &str, proxy_pass: &str) -> Upstream {
        let request = v1::GitHubGatewayProxy {
            origin: format!("http://{address}"),
            pass_env: "OPENGENI_PERSONAL_GIT_PASS_0".to_string(),
            unavailable_message: String::new(),
            pass: proxy_pass.to_string(),
        };
        let env = HashMap::from([(
            "OPENGENI_PERSONAL_GIT_PASS_0".to_string(),
            command_pass.to_string(),
        )]);
        resolve_upstream(&request, &env, true)
    }

    /// Sends one raw request over the proxy socket; returns the whole response.
    fn send(guard: &GitHubGatewayGuard, request: &[u8]) -> String {
        let mut stream = UnixStream::connect(&guard.socket).expect("connect proxy");
        // A stuck proxy fails the test instead of hanging it.
        stream
            .set_read_timeout(Some(Duration::from_secs(30)))
            .expect("timeout");
        stream.write_all(request).expect("write request");
        String::from_utf8_lossy(&read_answer(&stream).expect("read response")).into_owned()
    }

    /// Reads one answer (after any `100 Continue`) as gh does, by its framing
    /// (length, chunks, or the connection's end when it has neither); returns
    /// it as sent, or as far as it came. On Windows a socket's end can reach
    /// the peer late while a process started meanwhile (other tests start
    /// many) holds an inherited handle to it, so only an answer without
    /// framing waits for it.
    fn read_answer(stream: &UnixStream) -> io::Result<Vec<u8>> {
        let mut reader = BufReader::new(stream);
        let mut raw = Vec::new();
        let head = loop {
            let head_start = raw.len();
            loop {
                let start = raw.len();
                if reader.read_until(b'\n', &mut raw)? == 0 {
                    return Ok(raw);
                }
                if &raw[start..] == b"\r\n" {
                    break;
                }
            }
            let head = String::from_utf8_lossy(&raw[head_start..]).to_ascii_lowercase();
            if !head.starts_with("http/1.1 100 ") {
                break head;
            }
        };
        let header = |name: &str| {
            head.lines()
                .find_map(|line| line.strip_prefix(&format!("{name}:")))
                .map(|value| value.trim().to_string())
        };
        let status = head.split(' ').nth(1).unwrap_or("");
        if status == "204" || status == "304" {
            return Ok(raw);
        }
        if let Some(length) = header("content-length") {
            let length: u64 = length.parse().map_err(|_| io::ErrorKind::InvalidData)?;
            reader.take(length).read_to_end(&mut raw)?;
        } else if header("transfer-encoding").is_some_and(|value| value.contains("chunked")) {
            // Kept as sent; an answer that ends before its last chunk is
            // returned as far as it came.
            loop {
                let start = raw.len();
                if reader.read_until(b'\n', &mut raw)? == 0 {
                    break;
                }
                let size = String::from_utf8_lossy(&raw[start..]);
                let size = usize::from_str_radix(size.trim().split(';').next().unwrap_or(""), 16)
                    .map_err(|_| io::ErrorKind::InvalidData)?;
                if size == 0 {
                    let start = raw.len();
                    while reader.read_until(b'\n', &mut raw)? > 0 && raw.len() - start > 2 {}
                    break;
                }
                let mut chunk = Vec::new();
                let read = reader
                    .by_ref()
                    .take(size as u64 + 2)
                    .read_to_end(&mut chunk)?;
                raw.extend_from_slice(&chunk);
                if read < size + 2 {
                    break;
                }
            }
        } else {
            reader.read_to_end(&mut raw)?;
        }
        Ok(raw)
    }

    /// Renewals not due while a test runs.
    const RENEW_LATER: RenewTimes = RenewTimes {
        first: Duration::from_secs(3600),
        min: Duration::from_secs(3600),
        lifetime: Duration::from_secs(3600),
    };
    /// Renewals every so often, of a pass that starts out lasting a second.
    const RENEW_SOON: RenewTimes = RenewTimes {
        first: Duration::from_millis(150),
        min: Duration::from_millis(150),
        lifetime: Duration::from_millis(1000),
    };

    fn started(upstream: Upstream) -> GitHubGatewayGuard {
        start(upstream, "http", &Login::Placeholder, None, RENEW_LATER).expect("proxy starts")
    }

    fn started_renewing(upstream: Upstream) -> GitHubGatewayGuard {
        start(upstream, "http", &Login::Placeholder, None, RENEW_SOON).expect("proxy starts")
    }

    #[test]
    fn api_requests_reach_the_gateway_with_the_pass_and_never_gh_s_token() {
        let (address, seen) = upstream(OK_RESPONSE);
        let guard = started(gateway(&address, "pass-a"));
        let response = send(
            &guard,
            b"GET /user?per_page=1 HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token machine-login\r\nProxy-Authorization: x\r\nAccept-Encoding: gzip\r\nUser-Agent: GitHub CLI\r\nConnection: close\r\n\r\n",
        );
        let request = seen.recv().expect("upstream request");
        assert_eq!(
            request.request_line(),
            "GET /v1/github/personal/gateway/api/user?per_page=1 HTTP/1.1"
        );
        assert_eq!(
            request.header("authorization").as_deref(),
            Some("Bearer pass-a")
        );
        assert_eq!(
            request.header("accept-encoding").as_deref(),
            Some("identity")
        );
        assert_eq!(request.header("user-agent").as_deref(), Some("GitHub CLI"));
        assert!(request.header("proxy-authorization").is_none());
        assert!(!request.head.contains("machine-login"));
        assert_eq!(request.header("host").as_deref(), Some(address.as_str()));

        assert!(response.starts_with("HTTP/1.1 200 OK\r\n"), "{response}");
        assert!(response.contains("x-github-request-id: abc\r\n"));
        assert!(response.contains("connection: close\r\n"));
        assert!(!response.contains("keep-alive"));
        assert!(response.ends_with("{\"login\":\"octo\"}\n"));
    }

    /// A fake gateway that renews `pass-0` to `pass-1`, `pass-1` to
    /// `pass-2` and so on, with passes lasting `expires_in` seconds; and
    /// answers anything else with [`OK_RESPONSE`].
    fn renewing_gateway(expires_in: u64) -> (String, mpsc::Receiver<Seen>) {
        let renewing = renewing_answer(expires_in);
        upstream_answering(move |seen| {
            if !seen
                .request_line()
                .starts_with("POST /v1/github/personal/gateway/pass ")
            {
                return OK_RESPONSE.to_vec();
            }
            renewing(seen)
        })
    }

    /// The fake gateway's answer to a renewal: `pass-N` becomes `pass-N+1`,
    /// lasting `expires_in` seconds; any other pass is refused.
    fn renewing_answer(expires_in: u64) -> impl Fn(&Seen) -> Vec<u8> + Send + Sync + 'static {
        move |seen| {
            let current = seen.header("authorization").unwrap_or_default();
            let Some(number) = current
                .strip_prefix("Bearer pass-")
                .and_then(|n| n.parse::<u32>().ok())
            else {
                return b"HTTP/1.1 401 Unauthorized\r\ncontent-length: 2\r\n\r\n{}".to_vec();
            };
            let body = format!(
                "{{\"pass\":\"pass-{}\",\"expiresAt\":\"2026-12-12T00:05:00.000Z\",\"expiresIn\":{expires_in}}}",
                number + 1
            );
            format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}",
                body.len()
            )
            .into_bytes()
        }
    }

    /// The next upstream request that isn't a renewal.
    fn next_gh_request(seen: &mpsc::Receiver<Seen>) -> Seen {
        loop {
            let request = seen
                .recv_timeout(Duration::from_secs(10))
                .expect("upstream request");
            if !request.request_line().contains(RENEWAL_ROUTE) {
                return request;
            }
        }
    }

    #[test]
    fn the_pass_is_renewed_while_the_command_runs() {
        let (address, seen) = renewing_gateway(1);
        let guard = started_renewing(proxy_gateway(&address, "command-pass", "pass-0"));
        // The first renewal trades the proxy's own pass, never the command's;
        // each later one trades the pass the one before it got.
        let mut renewals = Vec::new();
        while renewals.len() < 2 {
            let request = seen
                .recv_timeout(Duration::from_secs(10))
                .expect("a renewal");
            assert_eq!(
                request.request_line(),
                "POST /v1/github/personal/gateway/pass HTTP/1.1"
            );
            renewals.push(request.header("authorization").expect("bearer"));
        }
        assert_eq!(renewals, ["Bearer pass-0", "Bearer pass-1"]);
        // gh's requests carry a renewed pass, never the expired one.
        let response = send(
            &guard,
            b"GET /user HTTP/1.1\r\nHost: api.github.com\r\nConnection: close\r\n\r\n",
        );
        assert!(response.starts_with("HTTP/1.1 200 OK\r\n"), "{response}");
        let request = next_gh_request(&seen);
        // At least the first renewal's pass: the second renewal sent it.
        let bearer = request.header("authorization").expect("bearer");
        let number: u32 = bearer
            .strip_prefix("Bearer pass-")
            .and_then(|number| number.parse().ok())
            .expect("a numbered pass");
        assert!(number >= 1, "{bearer}");
        // The command's end stops renewing.
        drop(guard);
        std::thread::sleep(RENEW_SOON.min * 2);
        while seen.try_recv().is_ok() {}
        std::thread::sleep(RENEW_SOON.min * 3);
        assert!(seen.try_recv().is_err(), "renewed after the command ended");
    }

    #[test]
    fn a_command_s_own_pass_is_used_but_never_renewed() {
        // Without a pass of its own (an older Opengeni), the proxy uses the
        // command's, which a process in the command could have copied: the
        // gateway would refuse to renew it, so the proxy never asks.
        let (address, seen) = renewing_gateway(1);
        let guard = started_renewing(gateway(&address, "pass-0"));
        std::thread::sleep(RENEW_SOON.first * 4);
        assert!(seen.try_recv().is_err(), "renewed a command's own pass");
        send(
            &guard,
            b"GET /user HTTP/1.1\r\nHost: api.github.com\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(
            next_gh_request(&seen).header("authorization").as_deref(),
            Some("Bearer pass-0")
        );
    }

    #[test]
    fn a_refused_renewal_is_retried_until_the_pass_expires_and_the_pass_kept() {
        // The fake refuses a pass it can't number, as the gateway refuses an
        // expired pass or one whose chat turn ended.
        let (address, seen) = renewing_gateway(1);
        let guard = started_renewing(proxy_gateway(&address, "pass-0", "pass-x"));
        let mut refused = 0;
        while let Ok(request) = seen.recv_timeout(RENEW_SOON.min * 4) {
            assert_eq!(
                request.header("authorization").as_deref(),
                Some("Bearer pass-x")
            );
            refused += 1;
        }
        // Tried again while the pass could still be current, then never.
        assert!(refused >= 2, "{refused} renewals");
        assert!(refused <= 6, "{refused} renewals");
        std::thread::sleep(RENEW_SOON.min * 2);
        assert!(seen.try_recv().is_err(), "renewed again after a refusal");
        send(
            &guard,
            b"GET /user HTTP/1.1\r\nHost: api.github.com\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(
            next_gh_request(&seen).header("authorization").as_deref(),
            Some("Bearer pass-x")
        );
    }

    /// A gateway that answers the first renewals with `statuses`, then
    /// renews `pass-0` to `pass-1` and so on (passes lasting a second).
    fn gateway_failing_first(statuses: &'static [u16]) -> (String, mpsc::Receiver<Seen>) {
        let renewals = AtomicUsize::new(0);
        let renewing = renewing_answer(1);
        upstream_answering(move |seen| {
            if !seen.request_line().contains(RENEWAL_ROUTE) {
                return OK_RESPONSE.to_vec();
            }
            match statuses.get(renewals.fetch_add(1, Ordering::SeqCst)) {
                Some(status) => {
                    format!("HTTP/1.1 {status} Nope\r\ncontent-length: 2\r\n\r\n{{}}").into_bytes()
                }
                None => renewing(seen),
            }
        })
    }

    #[test]
    fn a_renewal_that_fails_for_a_while_is_retried_until_it_succeeds() {
        // A gateway error, a busy gateway, a refusal while it couldn't check
        // the pass and an older server during a rolling deploy (404) don't
        // end renewal: the next one succeeds.
        for statuses in [&[503u16, 502][..], &[429], &[401, 403], &[404]] {
            let (address, seen) = gateway_failing_first(statuses);
            let guard = started_renewing(proxy_gateway(&address, "command-pass", "pass-0"));
            let mut renewals = Vec::new();
            while renewals.len() < statuses.len() + 2 {
                let request = seen
                    .recv_timeout(Duration::from_secs(10))
                    .expect("a renewal");
                renewals.push(request.header("authorization").expect("bearer"));
            }
            // The failed ones offered the same pass; then it was renewed.
            let failed = vec!["Bearer pass-0".to_string(); statuses.len() + 1];
            assert_eq!(renewals[..=statuses.len()], failed[..], "{statuses:?}");
            assert_eq!(
                renewals[statuses.len() + 1],
                "Bearer pass-1",
                "{statuses:?}"
            );
            drop(guard);
        }
    }

    #[test]
    fn a_gateway_without_renewal_is_asked_only_while_the_pass_lasts() {
        // An older Opengeni has no renewal route (404). During a rolling
        // deploy only some servers have it, so a 404 is tried again like any
        // refusal, while the pass lasts; then the proxy keeps the pass it has.
        let (address, seen) = gateway_failing_first(&[404; 64]);
        let guard = started_renewing(proxy_gateway(&address, "command-pass", "pass-0"));
        let mut asked = 0;
        while let Ok(request) = seen.recv_timeout(RENEW_SOON.min * 4) {
            assert!(request.request_line().contains(RENEWAL_ROUTE));
            asked += 1;
        }
        assert!((2..=6).contains(&asked), "{asked} renewals");
        std::thread::sleep(RENEW_SOON.min * 2);
        assert!(
            seen.try_recv().is_err(),
            "asked again after the pass expired"
        );
        send(
            &guard,
            b"GET /user HTTP/1.1\r\nHost: api.github.com\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(
            next_gh_request(&seen).header("authorization").as_deref(),
            Some("Bearer pass-0")
        );
    }

    #[test]
    fn uploads_go_to_the_upload_route_with_a_chunked_body() {
        let (address, seen) = upstream(OK_RESPONSE);
        let guard = started(gateway(&address, "pass-u"));
        let response = send(
            &guard,
            b"POST /repos/o/r/releases/1/assets?name=a.txt HTTP/1.1\r\nHost: uploads.github.com:443\r\nTransfer-Encoding: chunked\r\nContent-Type: text/plain\r\n\r\n5\r\nhello\r\n6;ext=1\r\n world\r\n0\r\nx-trailer: y\r\n\r\n",
        );
        let request = seen.recv().expect("upstream request");
        assert_eq!(
            request.request_line(),
            "POST /v1/github/personal/gateway/uploads/repos/o/r/releases/1/assets?name=a.txt HTTP/1.1"
        );
        assert_eq!(request.body, b"hello world");
        assert_eq!(
            request.header("authorization").as_deref(),
            Some("Bearer pass-u")
        );
        assert!(response.starts_with("HTTP/1.1 200 OK"));
    }

    #[test]
    fn a_sized_body_is_forwarded_and_expect_continue_answered() {
        let (address, seen) = upstream(OK_RESPONSE);
        let guard = started(gateway(&address, "pass-b"));
        let response = send(
            &guard,
            b"PATCH /repos/o/r HTTP/1.1\r\nHost: api.github.com\r\nContent-Length: 11\r\nExpect: 100-continue\r\n\r\n{\"a\":\"b c\"}",
        );
        let request = seen.recv().expect("upstream request");
        assert_eq!(request.body, b"{\"a\":\"b c\"}");
        assert!(request.header("expect").is_none());
        assert!(response.starts_with("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK"));
    }

    #[test]
    fn other_hosts_are_fetched_without_credentials_or_cookies() {
        let (address, seen) = upstream(OK_RESPONSE);
        let guard = started(gateway(&address, "pass-c"));
        let request = format!(
            "GET /logs/1.zip?sig=x HTTP/1.1\r\nHost: {address}\r\nAuthorization: token machine-login\r\nCookie: session=1\r\nAccept: */*\r\n\r\n"
        );
        let response = send(&guard, request.as_bytes());
        let request = seen.recv().expect("upstream request");
        assert_eq!(request.request_line(), "GET /logs/1.zip?sig=x HTTP/1.1");
        assert!(request.header("authorization").is_none());
        assert!(request.header("cookie").is_none());
        assert!(!request.head.contains("pass-c"));
        assert!(response.starts_with("HTTP/1.1 200 OK"));
    }

    #[test]
    fn redirects_are_returned_to_gh_not_followed() {
        let (address, seen) = upstream(
            b"HTTP/1.1 302 Found\r\nlocation: https://objects.example.test/a\r\ncontent-length: 0\r\n\r\n",
        );
        let guard = started(gateway(&address, "pass-r"));
        let response = send(
            &guard,
            b"GET /repos/o/r/actions/runs/1/logs HTTP/1.1\r\nHost: api.github.com\r\n\r\n",
        );
        seen.recv().expect("one upstream request");
        assert!(seen.try_recv().is_err());
        assert!(response.starts_with("HTTP/1.1 302 Found"));
        assert!(response.contains("location: https://objects.example.test/a"));
    }

    #[test]
    fn an_unavailable_identity_answers_gh_with_the_reason_and_reaches_nothing() {
        let guard = started(Upstream::Unavailable {
            status: 403,
            message: "Opengeni: reconnect \"Your GitHub\".".to_string(),
        });
        let response = send(
            &guard,
            b"GET /user HTTP/1.1\r\nHost: api.github.com\r\n\r\n",
        );
        assert!(
            response.starts_with("HTTP/1.1 403 Forbidden\r\n"),
            "{response}"
        );
        assert!(response.ends_with("{\"message\":\"Opengeni: reconnect \\\"Your GitHub\\\".\"}"));
    }

    #[test]
    fn an_unreachable_gateway_is_a_502() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let address = listener.local_addr().expect("address").to_string();
        drop(listener);
        let guard = started(gateway(&address, "pass-d"));
        let response = send(
            &guard,
            b"GET /user HTTP/1.1\r\nHost: api.github.com\r\n\r\n",
        );
        assert!(
            response.starts_with("HTTP/1.1 502 Bad Gateway"),
            "{response}"
        );
        assert!(response.contains(UNREACHABLE_MESSAGE));
    }

    #[test]
    fn malformed_and_smuggling_requests_are_refused() {
        let guard = started(Upstream::Unavailable {
            status: 403,
            message: "x".to_string(),
        });
        for request in [
            &b"garbage\r\n\r\n"[..],
            b"GET http://api.github.com/user HTTP/1.1\r\nHost: api.github.com\r\n\r\n",
            b"POST /x HTTP/1.1\r\nHost: example.test\r\nContent-Length: 1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
            b"POST /x HTTP/1.1\r\nHost: example.test\r\nContent-Length: nope\r\n\r\n",
            b"GET /x HTTP/1.1\r\n\r\n",
        ] {
            assert!(send(&guard, request).starts_with("HTTP/1.1 400 "));
        }
    }

    #[test]
    fn only_https_gateways_with_a_pass_from_the_request_are_used() {
        let request = |origin: &str, pass_env: &str| v1::GitHubGatewayProxy {
            origin: origin.to_string(),
            pass_env: pass_env.to_string(),
            unavailable_message: String::new(),
            pass: String::new(),
        };
        let env = HashMap::from([
            ("PASS".to_string(), "secret".to_string()),
            ("EMPTY".to_string(), " ".to_string()),
            ("BAD".to_string(), "a\r\nb".to_string()),
        ]);
        let gateway_base = |upstream: Upstream| match upstream {
            Upstream::Gateway { base, pass, .. } => {
                Some((base, pass.lock().expect("pass").clone()))
            }
            Upstream::Unavailable { status, .. } => {
                assert_eq!(status, 401);
                None
            }
        };
        assert_eq!(
            gateway_base(resolve_upstream(
                &request("https://api.example.test/", "PASS"),
                &env,
                false
            )),
            Some(("https://api.example.test".to_string(), "secret".to_string()))
        );
        // The proxy's own pass wins over the command's and is the only one
        // renewed; an unusable one falls back to the command's, unrenewed.
        // Either way the command's pass must be there.
        let with_own = |own: &str, pass_env: &str| {
            let request = v1::GitHubGatewayProxy {
                pass: own.to_string(),
                ..request("https://api.example.test", pass_env)
            };
            match resolve_upstream(&request, &env, false) {
                Upstream::Gateway {
                    pass, renewable, ..
                } => Some((pass.lock().expect("pass").clone(), renewable)),
                Upstream::Unavailable { .. } => None,
            }
        };
        assert_eq!(with_own("own", "PASS"), Some(("own".to_string(), true)));
        assert_eq!(
            with_own("a\r\nb", "PASS"),
            Some(("secret".to_string(), false))
        );
        assert_eq!(with_own("own", "MISSING"), None);
        for (origin, pass_env) in [
            ("http://api.example.test", "PASS"),
            ("http://127.0.0.1:8000", "PASS"),
            ("https://user:pw@api.example.test", "PASS"),
            ("https://api.example.test?x=1", "PASS"),
            ("not a url", "PASS"),
            ("https://api.example.test", "EMPTY"),
            ("https://api.example.test", "BAD"),
            ("https://api.example.test", "MISSING"),
            ("https://api.example.test", ""),
        ] {
            assert!(
                gateway_base(resolve_upstream(&request(origin, pass_env), &env, false)).is_none(),
                "{origin} {pass_env}"
            );
        }
        // The agent's own environment is never a pass source.
        std::env::set_var("OPENGENI_TEST_AGENT_ONLY_PASS", "agent-secret");
        assert!(gateway_base(resolve_upstream(
            &request("https://api.example.test", "OPENGENI_TEST_AGENT_ONLY_PASS"),
            &env,
            false
        ))
        .is_none());
        // An unavailable message always wins.
        let mut unavailable = request("https://api.example.test", "PASS");
        unavailable.unavailable_message = "reconnect".to_string();
        assert!(matches!(
            resolve_upstream(&unavailable, &env, false),
            Upstream::Unavailable { status: 403, ref message } if message == "reconnect"
        ));
    }

    #[cfg(unix)]
    #[test]
    fn the_proxy_directory_is_private_and_gone_after_teardown() {
        use std::os::unix::fs::PermissionsExt as _;
        let guard = started(Upstream::Unavailable {
            status: 403,
            message: "x".to_string(),
        });
        let directory = guard.directory().to_path_buf();
        let socket = guard.socket.clone();
        let mode = std::fs::metadata(&directory)
            .expect("dir")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o700);
        let socket_mode = std::fs::metadata(&socket)
            .expect("socket")
            .permissions()
            .mode();
        assert_eq!(socket_mode & 0o777, 0o600);
        let config = std::fs::read_to_string(directory.join("config.yml")).expect("config");
        assert_eq!(
            config,
            format!(
                "version: \"1\"\ngit_protocol: https\nprompt: disabled\nhttp_unix_socket: '{}'\n",
                socket.display()
            )
        );
        let config_mode = std::fs::metadata(directory.join("config.yml"))
            .expect("config")
            .permissions()
            .mode();
        assert_eq!(config_mode & 0o777, 0o600);
        drop(guard);
        assert!(!directory.exists());
        assert!(UnixStream::connect(&socket).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn the_proxy_directory_is_the_agent_s_alone_and_its_sockets_are_never_inherited() {
        use opengeni_agent_windows_ffi::private_socket::socket_is_inheritable;
        let user = std::env::var("USERNAME")
            .expect("USERNAME")
            .to_ascii_lowercase();
        // The access entries icacls lists for `path`, without the path.
        let entries = |path: &Path| -> Vec<String> {
            let output = std::process::Command::new("icacls")
                .arg(path)
                .output()
                .expect("icacls");
            assert!(output.status.success(), "{output:?}");
            let listing = String::from_utf8_lossy(&output.stdout).to_ascii_lowercase();
            let shown = path.display().to_string().to_ascii_lowercase();
            listing
                .lines()
                .map(|line| line.strip_prefix(&shown).unwrap_or(line).trim().to_string())
                .filter(|entry| entry.contains(":("))
                .collect()
        };
        let guard = started(Upstream::Unavailable {
            status: 403,
            message: "x".to_string(),
        });
        // Only this account, for the directory and what is made in it; none
        // of the temporary directory's entries (marked "(I)") are inherited.
        let directory = entries(guard.directory());
        assert_eq!(directory.len(), 1, "{directory:?}");
        assert!(
            directory[0].contains(&format!("\\{user}:"))
                && directory[0].contains("(oi)(ci)")
                && directory[0].contains("(f)")
                && !directory[0].contains("(i)"),
            "{directory:?}"
        );
        for file in [guard.socket.clone(), guard.directory().join("config.yml")] {
            let file = entries(&file);
            assert_eq!(file.len(), 1, "{file:?}");
            assert!(file[0].contains(&format!("\\{user}:")), "{file:?}");
        }
        drop(guard);

        // The listener and the connections it accepts are never inherited by
        // a process another command starts (connections are shared, never
        // duplicated).
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join(SOCKET_NAME);
        let listener = bind_listener(&path).expect("listener");
        assert!(!socket_is_inheritable(&listener).expect("listener flags"));
        let _client = UnixStream::connect(&path).expect("connect");
        let (accepted, _) = listener.accept().expect("accept");
        assert!(!socket_is_inheritable(&accepted).expect("accepted flags"));
        let connection = Connection::new(accepted);
        let writer = connection.clone();
        assert!(!socket_is_inheritable(&*writer).expect("connection flags"));
    }

    #[test]
    fn concurrent_commands_get_their_own_proxy_and_pass() {
        let (address, seen) = upstream(OK_RESPONSE);
        let guards: Vec<_> = (0..4)
            .map(|index| started(gateway(&address, &format!("pass-{index}"))))
            .collect();
        let directories: std::collections::HashSet<_> = guards
            .iter()
            .map(|guard| guard.directory().to_path_buf())
            .collect();
        assert_eq!(directories.len(), 4);
        std::thread::scope(|scope| {
            for (index, guard) in guards.iter().enumerate() {
                scope.spawn(move || {
                    for _ in 0..5 {
                        let request =
                            format!("GET /whoami/{index} HTTP/1.1\r\nHost: api.github.com\r\n\r\n");
                        let response = send(guard, request.as_bytes());
                        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
                    }
                });
            }
        });
        let mut count = 0;
        while let Ok(request) = seen.try_recv() {
            let index = request
                .request_line()
                .split("/whoami/")
                .nth(1)
                .and_then(|rest| rest.split(' ').next())
                .expect("index")
                .to_string();
            assert_eq!(
                request.header("authorization"),
                Some(format!("Bearer pass-{index}"))
            );
            count += 1;
        }
        assert_eq!(count, 20);
        drop(guards);
        assert!(directories.iter().all(|directory| !directory.exists()));
    }

    /// An upstream that answers every request with `response` and then
    /// closes the connection (a body delimited by the connection's end).
    fn closing_upstream(response: &'static [u8]) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind upstream");
        let address = listener.local_addr().expect("address").to_string();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                std::thread::spawn(move || {
                    let mut reader = BufReader::new(stream.try_clone().expect("clone"));
                    let mut line = String::new();
                    while reader.read_line(&mut line).unwrap_or(0) > 0 && line != "\r\n" {
                        line.clear();
                    }
                    let _ = stream.write_all(response);
                    let _ = stream.shutdown(std::net::Shutdown::Both);
                });
            }
        });
        address
    }

    const GET_USER: &[u8] = b"GET /user HTTP/1.1\r\nHost: api.github.com\r\n\r\n";

    #[test]
    fn the_command_s_end_cancels_an_upstream_request_waiting_for_its_answer() {
        // Reads the whole upload, then never answers; reports when the
        // proxy closes the connection.
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind upstream");
        let address = listener.local_addr().expect("address").to_string();
        let (closed, upstream_closed) = mpsc::channel();
        std::thread::spawn(move || {
            let Ok((stream, _)) = listener.accept() else {
                return;
            };
            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            while reader.read_line(&mut line).unwrap_or(0) > 0 && line != "\r\n" {
                line.clear();
            }
            let mut rest = Vec::new();
            let _ = reader.read_to_end(&mut rest);
            let _ = closed.send(());
        });
        let guard = started(gateway(&address, "pass-s"));
        let mut stream = UnixStream::connect(&guard.socket).expect("connect");
        stream
            .set_read_timeout(Some(Duration::from_secs(30)))
            .expect("timeout");
        stream
            .write_all(b"POST /repos/o/r/releases/1/assets?name=a HTTP/1.1\r\nHost: uploads.github.com\r\nContent-Length: 3\r\n\r\nabc")
            .expect("write");
        std::thread::sleep(Duration::from_millis(200));
        let ended = std::time::Instant::now();
        drop(guard);
        // Within moments, not after the upload's 12-hour bound.
        upstream_closed
            .recv_timeout(Duration::from_secs(10))
            .expect("the upstream connection is closed");
        assert!(ended.elapsed() < UPSTREAM_IDLE_TIMEOUT);
    }

    #[test]
    fn gh_versions_are_compared_by_release() {
        assert!(version_at_least("2.106.1", MIN_GH_VERSION));
        assert!(version_at_least("v1.12.0", MIN_GH_VERSION));
        assert!(version_at_least("1.12.1-rc", MIN_GH_VERSION));
        assert!(version_at_least("DEV", MIN_GH_VERSION));
        assert!(!version_at_least("1.11.9", MIN_GH_VERSION));
        assert!(!version_at_least("0.99.0", MIN_GH_VERSION));
        assert!(!version_at_least("unknown", MIN_GH_VERSION));
    }

    /// A directory with a `gh` that prints `output` for `--version`.
    #[cfg(unix)]
    fn fake_gh(output: &str) -> tempfile::TempDir {
        fake_gh_script(&format!("printf '%s\\n' '{output}'"))
    }

    /// A directory with a `gh` that runs `script`.
    #[cfg(unix)]
    fn fake_gh_script(script: &str) -> tempfile::TempDir {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::tempdir().expect("gh dir");
        let gh = dir.path().join("gh");
        std::fs::write(&gh, format!("#!/bin/sh\n{script}\n")).expect("gh");
        std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).expect("mode");
        // A script just written can be briefly busy while another test's
        // child still holds it open; it runs once here before the check.
        for _ in 0..50 {
            if std::process::Command::new(&gh)
                .arg("--warm-up")
                .stdout(std::process::Stdio::null())
                .status()
                .is_ok()
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        dir
    }

    #[cfg(unix)]
    #[test]
    fn a_gh_too_old_for_the_socket_fails_instead_of_using_the_command_s_login() {
        let prepare_with = |gh: &tempfile::TempDir, token: &str| {
            let env = HashMap::from([
                ("PASS".to_string(), "secret".to_string()),
                ("PATH".to_string(), gh.path().display().to_string()),
                ("GH_TOKEN".to_string(), token.to_string()),
                ("GITHUB_TOKEN".to_string(), String::new()),
                (
                    "GH_CONFIG_DIR".to_string(),
                    gh.path().join("none").display().to_string(),
                ),
            ]);
            prepare(&gateway_request(), &env, None, Path::new("/"))
        };
        let set = |gateway: &GatewayEnvironment, name: &str| {
            gateway
                .set
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| value.clone())
        };

        for old in ["gh version 1.11.0 (2021-05-01)", "something else"] {
            let gh = fake_gh(old);
            let gateway = prepare_with(&gh, "machine-token");
            assert!(gateway.guard.is_none(), "{old}");
            let token = set(&gateway, "GH_TOKEN").expect("token");
            assert!(token.to_string_lossy().starts_with("opengeni-gateway-"));
            assert!(!Path::new(&set(&gateway, "GH_CONFIG_DIR").expect("dir")).exists());
            // gh prefers the placeholder; other programs keep GITHUB_TOKEN.
            assert_eq!(gateway.remove, ["GH_HOST"]);
        }

        let current = fake_gh("gh version 2.40.1 (2023-12-13)");
        assert!(prepare_with(&current, "machine-token").guard.is_some());
        // A helper holding the output open doesn't hold the command up.
        let held = fake_gh_script(
            "[ \"$1\" = --warm-up ] && exit; /bin/sleep 30 & echo 'gh version 2.40.1'",
        );
        let started = std::time::Instant::now();
        assert!(prepare_with(&held, "machine-token").guard.is_none());
        assert!(started.elapsed() < Duration::from_secs(15));
        // A gh that can't run (here a version manager's shim without a
        // version) can't use the command's login: the proxy starts, and the
        // command's other programs keep its tokens. A PATH without gh starts
        // the proxy too.
        let broken = fake_gh_script("echo 'No version is set for command gh' >&2; exit 126");
        let gateway = prepare_with(&broken, "machine-token");
        assert!(gateway.guard.is_some());
        assert!(set(&gateway, "GH_TOKEN").is_none());
        assert!(!gateway.remove.contains(&"GITHUB_TOKEN"));
        let no_gh = tempfile::tempdir().expect("no gh");
        assert!(prepare_with(&no_gh, "machine-token").guard.is_some());
        // The check sees the command's environment, as a shim would, and a
        // shim's choice by variable is checked for each choice.
        let chosen = fake_gh_script("printf 'gh version %s\\n' \"$GH_PICK_VERSION\"");
        let with_pick = |version: &str| {
            let env = HashMap::from([
                ("PASS".to_string(), "secret".to_string()),
                ("PATH".to_string(), chosen.path().display().to_string()),
                ("GH_TOKEN".to_string(), "machine-token".to_string()),
                ("GH_PICK_VERSION".to_string(), version.to_string()),
            ]);
            prepare(&gateway_request(), &env, None, Path::new("/"))
        };
        assert!(with_pick("2.40.1").guard.is_some());
        assert!(with_pick("1.11.0").guard.is_none());
        // An empty PATH entry is the working directory, as in the shell: an
        // old gh there comes before a current one later on PATH.
        let here = fake_gh("gh version 1.11.0 (2021-05-01)");
        let env = HashMap::from([
            ("PASS".to_string(), "secret".to_string()),
            ("PATH".to_string(), format!(":{}", current.path().display())),
            ("GH_TOKEN".to_string(), "machine-token".to_string()),
        ]);
        assert!(prepare(&gateway_request(), &env, None, here.path())
            .guard
            .is_none());
        assert!(prepare(&gateway_request(), &env, None, Path::new("/"))
            .guard
            .is_some());
        // A shim's configuration can change in the same directory: its next
        // command is checked again.
        let configured = tempfile::tempdir().expect("config");
        let pick = configured.path().join("pick");
        std::fs::write(&pick, "2.40.1").expect("pick");
        let shim = fake_gh_script(&format!(
            "read -r v < '{}'; printf 'gh version %s\\n' \"$v\"",
            pick.display()
        ));
        assert!(prepare_with(&shim, "machine-token").guard.is_some());
        std::fs::write(&pick, "1.11.0").expect("pick");
        assert!(prepare_with(&shim, "machine-token").guard.is_none());
        // Without a login of its own, an old gh can only send the placeholder.
        let old = fake_gh("gh version 1.0.0 (2020-09-16)");
        assert!(prepare_with(&old, "").guard.is_some());
    }

    #[cfg(unix)]
    #[test]
    fn a_shim_is_told_apart_from_gh_itself() {
        let dir = tempfile::tempdir().expect("dir");
        let gh = dir.path().join("gh");
        std::fs::write(&gh, b"\x7fELF binary").expect("gh");
        let script = dir.path().join("script");
        std::fs::create_dir(&script).expect("script dir");
        std::fs::write(script.join("gh"), "#!/bin/sh\n").expect("script");
        let manager = dir.path().join("mise");
        std::fs::write(&manager, b"\x7fELF binary").expect("mise");
        let shims = dir.path().join("shims");
        std::fs::create_dir(&shims).expect("shims");
        std::os::unix::fs::symlink(&manager, shims.join("gh")).expect("link");
        let linked = dir.path().join("linked");
        std::fs::create_dir(&linked).expect("linked");
        std::os::unix::fs::symlink(&gh, linked.join("gh")).expect("link");
        let fifo = dir.path().join("fifo");
        std::fs::create_dir(&fifo).expect("fifo dir");
        nix::unistd::mkfifo(&fifo.join("gh"), nix::sys::stat::Mode::S_IRWXU).expect("fifo");
        // proto's and Scoop's shims are binaries named gh.
        let proto = dir.path().join("proto").join("shims");
        std::fs::create_dir_all(&proto).expect("proto");
        std::fs::write(proto.join("gh"), b"\x7fELF binary").expect("proto gh");
        let scoop = dir.path().join("scoop");
        std::fs::create_dir(&scoop).expect("scoop");
        std::fs::write(scoop.join("gh"), b"\x7fELF binary").expect("scoop gh");
        std::fs::write(scoop.join("gh.shim"), "path = gh.exe\n").expect("gh.shim");
        let itself = |path: PathBuf| is_gh_itself(&std::fs::canonicalize(path).expect("canonical"));

        assert!(itself(gh));
        assert!(itself(linked.join("gh")));
        assert!(!itself(script.join("gh")));
        assert!(!itself(shims.join("gh")));
        assert!(!itself(proto.join("gh")));
        assert!(!itself(scoop.join("gh")));
        // A FIFO is not read (nor waited on).
        assert!(!itself(fifo.join("gh")));
    }

    #[cfg(windows)]
    #[test]
    fn a_gh_check_s_helpers_end_with_it_on_windows() {
        // cmd.exe runs the working directory's gh, PowerShell the one on
        // PATH: both are checked.
        let here = tempfile::tempdir().expect("here");
        let there = tempfile::tempdir().expect("there");
        std::fs::write(here.path().join("gh.cmd"), "@echo off\r\n").expect("here gh");
        std::fs::write(there.path().join("gh.exe"), b"MZ").expect("there gh");
        let path = OsString::from(there.path());
        let lookup = |name: &str| (name == "PATH").then(|| path.clone());
        let found = find_gh(&lookup, here.path());
        assert_eq!(found.len(), 2, "{found:?}");
        let found = find_gh(&lookup, there.path());
        assert_eq!(found.len(), 1, "{found:?}");
        // PowerShell also runs a gh.ps1 beside a gh it could run: an old one
        // there fails the command closed.
        let system = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
        // The first PowerShell start on a cold, busy CI machine can take
        // longer than the check allows, so it would end before the script
        // ran. This test is about which gh runs, not about that start: start
        // PowerShell once, untimed, before the timed checks.
        let _ = std::process::Command::new(
            Path::new(&system).join("System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
        )
        .args(["-NoProfile", "-NonInteractive", "-Command", "exit"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
        // A script the command's execution policy refuses isn't run, and
        // can't use the command's login: the current gh.cmd decides.
        for (script_version, policy, guard) in [
            ("1.11.0", "Bypass", false),
            ("2.40.1", "Bypass", true),
            ("1.11.0", "Restricted", true),
        ] {
            let both = tempfile::tempdir().expect("both");
            let ran = both.path().join("ran");
            std::fs::write(both.path().join("gh.cmd"), "@echo gh version 2.40.1\r\n")
                .expect("gh.cmd");
            std::fs::write(
                both.path().join("gh.ps1"),
                format!(
                    "Set-Content -Path '{}' -Value ran\r\nWrite-Output 'gh version {script_version}'\r\n",
                    ran.display()
                ),
            )
            .expect("gh.ps1");
            let env = HashMap::from([
                ("PASS".to_string(), "secret".to_string()),
                (
                    "PATH".to_string(),
                    format!("{};{system}\\System32", both.path().display()),
                ),
                ("PATHEXT".to_string(), ".COM;.EXE;.BAT;.CMD".to_string()),
                ("GH_TOKEN".to_string(), "machine-token".to_string()),
                (
                    "PSExecutionPolicyPreference".to_string(),
                    policy.to_string(),
                ),
            ]);
            let gateway = prepare(&gateway_request(), &env, None, both.path());
            assert_eq!(gateway.guard.is_some(), guard, "{script_version} {policy}");
            assert_eq!(ran.exists(), policy != "Restricted", "{policy}");
        }

        let dir = tempfile::tempdir().expect("gh dir");
        let finished = dir.path().join("helper-finished");
        // The helper keeps the output open after gh.cmd ends, and would
        // write `finished` after about 15 seconds.
        std::fs::write(
            dir.path().join("gh.cmd"),
            format!(
                "@echo off\r\nstart \"\" /b cmd /c \"ping -n 16 127.0.0.1 >nul & echo done> {}\"\r\necho gh version 2.40.1\r\n",
                finished.display()
            ),
        )
        .expect("gh");
        let system = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
        let env = HashMap::from([
            ("PASS".to_string(), "secret".to_string()),
            (
                "PATH".to_string(),
                format!("{};{system}\\System32", dir.path().display()),
            ),
            ("PATHEXT".to_string(), ".COM;.EXE;.BAT;.CMD".to_string()),
            ("GH_TOKEN".to_string(), "machine-token".to_string()),
        ]);
        let started = std::time::Instant::now();
        let gateway = prepare(&gateway_request(), &env, None, dir.path());
        assert!(gateway.guard.is_none());
        assert!(started.elapsed() < Duration::from_secs(15));
        std::thread::sleep(Duration::from_secs(25).saturating_sub(started.elapsed()));
        assert!(!finished.exists(), "the helper outlived the check");
    }

    #[test]
    fn a_body_without_a_length_is_chunked_and_ends_only_when_complete() {
        let address =
            closing_upstream(b"HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\n\r\nall of it");
        let guard = started(gateway(&address, "pass-s"));
        let response = send(&guard, GET_USER);
        assert!(
            response.contains("transfer-encoding: chunked\r\n"),
            "{response}"
        );
        assert!(
            response.ends_with("\r\n\r\n9\r\nall of it\r\n0\r\n\r\n"),
            "{response}"
        );

        // The upstream fails part way through a chunked body: gh never gets
        // the last chunk, so it cannot take the part for the whole.
        let address = closing_upstream(
            b"HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n4\r\npart\r\n10\r\ncut",
        );
        let guard = started(gateway(&address, "pass-t"));
        let response = send(&guard, GET_USER);
        assert!(response.contains("4\r\npart\r\n"), "{response}");
        assert!(!response.ends_with("0\r\n\r\n"), "{response}");

        // A sized body that ends early stays short of its length.
        let address = closing_upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\nshort");
        let guard = started(gateway(&address, "pass-v"));
        let response = send(&guard, GET_USER);
        assert!(response.contains("content-length: 100\r\n"), "{response}");
        assert!(!response.contains("transfer-encoding"), "{response}");
        let body = response.split("\r\n\r\n").nth(1).unwrap_or("");
        assert!(body.len() < 100, "{response}");

        // No body: no chunked framing.
        let address = closing_upstream(b"HTTP/1.1 204 No Content\r\n\r\n");
        let guard = started(gateway(&address, "pass-w"));
        let response = send(&guard, GET_USER);
        assert!(response.starts_with("HTTP/1.1 204"), "{response}");
        assert!(!response.contains("transfer-encoding"), "{response}");
    }

    #[test]
    fn a_refused_pass_tells_gh_to_run_again_and_other_401s_pass_unchanged() {
        let address = closing_upstream(
            b"HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\ncontent-length: 111\r\n\r\n{\"message\":\"GitHub access for this command is unavailable.\",\"documentation_url\":\"https://docs.github.com/rest\"}",
        );
        let guard = started(gateway(&address, "pass-x"));
        let response = send(&guard, GET_USER);
        assert!(
            response.starts_with("HTTP/1.1 401 Unauthorized\r\n"),
            "{response}"
        );
        assert!(response.contains("Run the gh command again"), "{response}");

        let address = closing_upstream(
            b"HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\ncontent-length: 41\r\n\r\n{\"message\":\"Run it again in a new turn.\"}",
        );
        let guard = started(gateway(&address, "pass-y"));
        let response = send(&guard, GET_USER);
        assert!(
            response.starts_with("HTTP/1.1 401 Unauthorized\r\n"),
            "{response}"
        );
        assert!(response.contains("content-length: 41\r\n"), "{response}");
        assert!(
            response.ends_with("{\"message\":\"Run it again in a new turn.\"}"),
            "{response}"
        );
    }

    #[test]
    fn teardown_ends_open_connections_and_excess_ones_are_answered_busy() {
        let guard = started(Upstream::Unavailable {
            status: 403,
            message: "x".to_string(),
        });
        // Connections that never send a request hold their threads.
        let held: Vec<UnixStream> = (0..MAX_CONNECTIONS)
            .map(|_| UnixStream::connect(&guard.socket).expect("connect"))
            .collect();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let response = loop {
            let mut stream = UnixStream::connect(&guard.socket).expect("connect");
            stream
                .set_read_timeout(Some(Duration::from_secs(30)))
                .expect("timeout");
            // The answer may come before the request is written.
            let _ = stream.write_all(GET_USER);
            // The whole answer arrives although the request is never read.
            let response = read_answer(&stream).expect("the whole answer");
            let response = String::from_utf8_lossy(&response).into_owned();
            if response.starts_with("HTTP/1.1 503 ") || std::time::Instant::now() > deadline {
                break response;
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        assert!(response.starts_with("HTTP/1.1 503 "), "{response}");
        assert!(response.contains(BUSY_MESSAGE));

        drop(guard);
        // Ended by the teardown, not by the 300-second read timeout. (On
        // Windows that end can reach the peer late; see `read_answer`.)
        if cfg!(unix) {
            for mut stream in held {
                // macOS refuses a socket option on a socket whose peer has
                // already shut it down (EINVAL), which is the end this checks.
                match stream.set_read_timeout(Some(Duration::from_secs(5))) {
                    Ok(()) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::InvalidInput => continue,
                    Err(error) => panic!("timeout: {error}"),
                }
                let mut rest = Vec::new();
                stream.read_to_end(&mut rest).expect("closed by teardown");
            }
        }
    }

    fn gateway_request() -> v1::GitHubGatewayProxy {
        v1::GitHubGatewayProxy {
            origin: "https://api.example.test".to_string(),
            pass_env: "PASS".to_string(),
            unavailable_message: String::new(),
            pass: String::new(),
        }
    }

    fn entries(directory: &Path) -> Vec<String> {
        let mut entries: Vec<String> = std::fs::read_dir(directory)
            .expect("dir")
            .map(|entry| {
                entry
                    .expect("entry")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        entries.sort();
        entries
    }

    #[test]
    fn gh_starts_with_a_placeholder_seen_only_by_gh_when_the_machine_has_no_login() {
        let home = tempfile::tempdir().expect("home");
        let env = HashMap::from([
            ("PASS".to_string(), "secret".to_string()),
            ("HOME".to_string(), home.path().display().to_string()),
            ("USERPROFILE".to_string(), home.path().display().to_string()),
            ("GH_CONFIG_DIR".to_string(), String::new()),
            ("XDG_CONFIG_HOME".to_string(), String::new()),
            ("AppData".to_string(), String::new()),
            ("GH_TOKEN".to_string(), String::new()),
            ("GITHUB_TOKEN".to_string(), String::new()),
        ]);
        let gateway = prepare(&gateway_request(), &env, None, Path::new("/"));
        let set: HashMap<&str, OsString> = gateway.set.iter().cloned().collect();
        let guard = gateway.guard.expect("proxy started");
        assert_eq!(set["GH_CONFIG_DIR"], guard.directory().as_os_str());
        assert_eq!(set["GH_PROMPT_DISABLED"], "1");
        // No token in the environment the command's other programs see.
        assert!(!set.contains_key("GH_TOKEN"));
        assert_eq!(gateway.remove, ["GH_HOST"]);
        assert_eq!(
            entries(guard.directory()),
            ["config.yml", "gh.sock", "hosts.yml"]
        );
        let hosts = std::fs::read_to_string(guard.directory().join("hosts.yml")).expect("hosts");
        let token = hosts
            .lines()
            .find_map(|line| line.trim().strip_prefix("oauth_token: "))
            .expect("token");
        assert!(token.starts_with("opengeni-gateway-"), "{hosts}");
        assert_eq!(hosts, placeholder_hosts(token));
        // gh keys its response cache on its token: another command's differs.
        let other = prepare(&gateway_request(), &env, None, Path::new("/"));
        let other = other.guard.expect("proxy started");
        let other = std::fs::read_to_string(other.directory().join("hosts.yml")).expect("hosts");
        assert!(!other.contains(token), "{other}");
    }

    #[test]
    fn a_command_with_its_own_token_gets_no_hosts_file() {
        let env = HashMap::from([
            ("PASS".to_string(), "secret".to_string()),
            ("GH_TOKEN".to_string(), "machine-token".to_string()),
            // No gh to check.
            ("PATH".to_string(), String::new()),
        ]);
        let gateway = prepare(&gateway_request(), &env, None, Path::new("/"));
        let guard = gateway.guard.expect("proxy started");
        assert_eq!(entries(guard.directory()), ["config.yml", "gh.sock"]);
    }

    #[test]
    fn the_proxy_is_supported_where_unix_sockets_bind() {
        assert!(proxy_supported());
    }

    #[test]
    fn gh_config_dir_is_resolved_like_gh_does() {
        let lookup = |vars: &'static [(&'static str, &'static str)]| {
            move |name: &str| {
                vars.iter()
                    .find(|(key, _)| *key == name)
                    .map(|(_, value)| OsString::from(*value))
            }
        };
        assert_eq!(
            gh_config_dir(&lookup(&[("GH_CONFIG_DIR", "/c"), ("HOME", "/h")])),
            Some(PathBuf::from("/c"))
        );
        assert_eq!(
            gh_config_dir(&lookup(&[("XDG_CONFIG_HOME", "/x"), ("HOME", "/h")])),
            Some(PathBuf::from("/x").join("gh"))
        );
        if cfg!(unix) {
            assert_eq!(
                gh_config_dir(&lookup(&[("HOME", "/h")])),
                Some(PathBuf::from("/h").join(".config").join("gh"))
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn only_a_regular_hosts_file_with_a_github_login_counts() {
        let machine = tempfile::tempdir().expect("machine config");
        let hosts = machine.path().join("hosts.yml");
        assert!(!has_github_login(&hosts, None));
        std::fs::write(&hosts, "# nothing\n").expect("hosts");
        assert!(!has_github_login(&hosts, None));
        std::fs::write(&hosts, "ghe.example.test:\n    user: octo\n").expect("hosts");
        assert!(!has_github_login(&hosts, None));
        std::fs::write(
            &hosts,
            "ghe.example.test:\n    user: o\ngithub.com:\n    user: octo\n",
        )
        .expect("hosts");
        assert!(has_github_login(&hosts, None));
        // Never through a symlink, a FIFO or a device.
        let link = machine.path().join("link.yml");
        std::os::unix::fs::symlink(&hosts, &link).expect("symlink");
        assert!(!has_github_login(&link, None));
        let fifo = machine.path().join("fifo.yml");
        nix::unistd::mkfifo(&fifo, nix::sys::stat::Mode::S_IRWXU).expect("fifo");
        assert!(!has_github_login(&fifo, None));
        assert!(!has_github_login(Path::new("/dev/zero"), None));
    }

    #[cfg(unix)]
    #[test]
    fn the_machine_login_is_linked_and_never_touched_by_teardown() {
        let home = tempfile::tempdir().expect("home");
        let machine = home.path().join(".config").join("gh");
        std::fs::create_dir_all(&machine).expect("gh dir");
        let hosts = machine.join("hosts.yml");
        std::fs::write(&hosts, "github.com:\n    user: octo\n").expect("hosts");
        let env = HashMap::from([
            ("PASS".to_string(), "secret".to_string()),
            ("HOME".to_string(), home.path().display().to_string()),
            ("GH_CONFIG_DIR".to_string(), String::new()),
            ("XDG_CONFIG_HOME".to_string(), String::new()),
            ("GH_TOKEN".to_string(), String::new()),
            ("GITHUB_TOKEN".to_string(), String::new()),
            ("PATH".to_string(), String::new()),
        ]);
        let gateway = prepare(&gateway_request(), &env, None, Path::new("/"));
        let guard = gateway.guard.expect("proxy started");
        let link = guard.directory().join("hosts.yml");
        assert_eq!(std::fs::read_link(&link).expect("symlink"), hosts);
        let directory = guard.directory().to_path_buf();
        drop(guard);
        assert!(!directory.exists());
        assert!(hosts.exists());
    }

    #[test]
    fn a_handed_over_command_keeps_a_directory_whose_socket_is_closed() {
        let guard = started(Upstream::Unavailable {
            status: 403,
            message: "x".to_string(),
        });
        let directory = guard.directory().to_path_buf();
        let socket = guard.socket.clone();
        assert_eq!(guard.stop_keeping_directory(), directory);
        assert!(directory.join("config.yml").exists());
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while UnixStream::connect(&socket).is_ok() {
            assert!(std::time::Instant::now() < deadline, "socket still open");
            std::thread::sleep(Duration::from_millis(20));
        }
        // The restarted agent removes it when the command ends.
        let adopted = GitHubGatewayGuard::adopt_kept_directory(&directory).expect("adopted");
        assert!(directory.exists());
        drop(adopted);
        assert!(!directory.exists());
    }

    #[test]
    fn only_a_kept_proxy_directory_is_adopted() {
        let temp = std::env::temp_dir();
        let other = tempfile::Builder::new()
            .prefix("not-ogh-")
            .tempdir_in(&temp)
            .expect("dir");
        assert!(GitHubGatewayGuard::adopt_kept_directory(other.path()).is_none());
        let nested = tempfile::tempdir().expect("dir");
        let nested = nested.path().join("ogh-nested");
        std::fs::create_dir(&nested).expect("dir");
        assert!(GitHubGatewayGuard::adopt_kept_directory(&nested).is_none());
        assert!(GitHubGatewayGuard::adopt_kept_directory(&temp.join("ogh-missing")).is_none());
        #[cfg(unix)]
        {
            let link = temp.join(format!("ogh-{}", short_id()));
            std::os::unix::fs::symlink(other.path(), &link).expect("link");
            assert!(GitHubGatewayGuard::adopt_kept_directory(&link).is_none());
            std::fs::remove_file(&link).expect("clean up");
        }
        assert!(other.path().exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_relative_gh_config_dir_is_under_the_command_s_directory() {
        let work = tempfile::tempdir().expect("work");
        let machine = work.path().join(".gh");
        std::fs::create_dir_all(&machine).expect("gh dir");
        std::fs::write(machine.join("hosts.yml"), "github.com:\n    user: octo\n").expect("hosts");
        let env = HashMap::from([
            ("PASS".to_string(), "secret".to_string()),
            ("GH_CONFIG_DIR".to_string(), ".gh".to_string()),
            ("GH_TOKEN".to_string(), String::new()),
            ("GITHUB_TOKEN".to_string(), String::new()),
            // No gh to check: not the machine's own gh from the agent's PATH.
            ("PATH".to_string(), String::new()),
        ]);
        let gateway = prepare(&gateway_request(), &env, None, work.path());
        let guard = gateway.guard.expect("proxy started");
        let link = guard.directory().join("hosts.yml");
        assert_eq!(
            std::fs::read_link(&link).expect("symlink"),
            machine.join("hosts.yml")
        );
    }

    /// The `gh` binary to drive through the proxy: `OPENGENI_TEST_GH`, else
    /// the first `gh` on `PATH` that is a program rather than a script (a
    /// wrapper may replace `GH_CONFIG_DIR`). `None` skips the test.
    fn real_gh() -> Option<PathBuf> {
        if let Some(path) = std::env::var_os("OPENGENI_TEST_GH") {
            return Some(PathBuf::from(path));
        }
        let name = if cfg!(windows) { "gh.exe" } else { "gh" };
        let gh = std::env::split_paths(&std::env::var_os("PATH")?)
            .map(|dir| dir.join(name))
            .find(|path| path.is_file())?;
        let mut start = [0u8; 2];
        let script = std::fs::File::open(&gh)
            .and_then(|mut file| file.read_exact(&mut start))
            .is_ok_and(|()| &start == b"#!");
        (!script).then_some(gh)
    }

    /// The real `gh` reaches the gateway, with the pass, through the socket
    /// (`http_unix_socket`), on every OS this runs on.
    #[test]
    fn the_real_gh_reaches_the_gateway_through_the_socket() {
        let Some(gh) = real_gh() else {
            eprintln!("gh is not installed; skipped");
            return;
        };
        let (address, seen) = upstream(OK_RESPONSE);
        let guard = started(gateway(&address, "pass-gh"));
        let config = std::fs::read_to_string(guard.directory().join("config.yml")).expect("config");
        let state = tempfile::tempdir().expect("gh state");
        for args in [
            &["api", "user"][..],
            &["api", "graphql", "-f", "query={viewer{login}}"],
        ] {
            let output = std::process::Command::new(&gh)
                .args(args)
                .env("GH_CONFIG_DIR", guard.directory())
                .env("GH_PROMPT_DISABLED", "1")
                .env("GH_NO_UPDATE_NOTIFIER", "1")
                .env("GH_NO_EXTENSION_UPDATE_NOTIFIER", "1")
                .env("XDG_STATE_HOME", state.path())
                .env("XDG_DATA_HOME", state.path())
                .env("XDG_CACHE_HOME", state.path())
                .env("LOCALAPPDATA", state.path())
                .env_remove("GH_HOST")
                .env_remove("GH_TOKEN")
                .env_remove("GITHUB_TOKEN")
                .env_remove("GH_ENTERPRISE_TOKEN")
                .env_remove("GITHUB_ENTERPRISE_TOKEN")
                .output()
                .expect("run gh");
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(
                output.status.success() && stdout.contains("octo"),
                "gh {args:?}: {stdout} {}",
                String::from_utf8_lossy(&output.stderr)
            );
            let request = seen
                .recv_timeout(Duration::from_secs(10))
                .expect("the gateway saw gh's request");
            assert!(
                request
                    .request_line()
                    .starts_with("GET /v1/github/personal/gateway/api/user ")
                    || request
                        .request_line()
                        .starts_with("POST /v1/github/personal/gateway/api/graphql "),
                "{}",
                request.request_line()
            );
            assert_eq!(
                request.header("authorization").as_deref(),
                Some("Bearer pass-gh")
            );
        }
        // gh wrote nothing there (no migration): a run-as user can't.
        assert_eq!(
            entries(guard.directory()),
            ["config.yml", "gh.sock", "hosts.yml"]
        );
        assert_eq!(
            std::fs::read_to_string(guard.directory().join("config.yml")).expect("config"),
            config
        );
    }

    /// When the proxy isn't used, the real `gh` sends only the placeholder,
    /// though the command's other programs keep its `GITHUB_TOKEN`.
    #[cfg(unix)]
    #[test]
    fn the_real_gh_prefers_the_fail_closed_placeholder_to_the_command_s_github_token() {
        let Some(gh) = real_gh() else {
            eprintln!("gh is not installed; skipped");
            return;
        };
        let old = fake_gh("gh version 1.11.0 (2021-05-01)");
        let env = HashMap::from([
            ("PASS".to_string(), "secret".to_string()),
            ("PATH".to_string(), old.path().display().to_string()),
            ("GITHUB_TOKEN".to_string(), "machine-token".to_string()),
        ]);
        let gateway = prepare(&gateway_request(), &env, None, Path::new("/"));
        assert!(gateway.guard.is_none());
        let state = tempfile::tempdir().expect("gh state");
        let mut command = std::process::Command::new(&gh);
        command
            .args(["auth", "token"])
            .env_clear()
            .env("HOME", state.path())
            .env("XDG_STATE_HOME", state.path())
            .env("XDG_DATA_HOME", state.path())
            .env("XDG_CACHE_HOME", state.path())
            .env("GITHUB_TOKEN", "machine-token");
        for (name, value) in &gateway.set {
            command.env(name, value);
        }
        let output = command.output().expect("run gh");
        let token = String::from_utf8_lossy(&output.stdout);
        assert!(token.trim().starts_with("opengeni-gateway-"), "{token}");
        assert!(!token.contains("machine-token"));
    }
}
