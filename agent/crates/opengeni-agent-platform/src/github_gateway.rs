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

mod gh_program;
mod proxy;
mod renewal;

use std::collections::HashMap;
use std::ffi::OsString;
use std::future::Future;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use opengeni_agent_proto::v1;

#[cfg(unix)]
use std::os::unix::net::UnixListener;
#[cfg(windows)]
use uds_windows::UnixListener;

use self::gh_program::{effective_var, gh_config_dir, gh_uses_the_socket, has_github_login};
use self::proxy::{accept_loop, Connections, TCP_KEEPALIVE};
use self::renewal::{keep_pass_current, RenewTimes};
use crate::run_as::RunAsIdentity;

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
                    .use_preconfigured_tls(opengeni_agent_tls::http_client_config())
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

#[cfg(test)]
mod tests;
