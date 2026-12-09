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
//! kept in memory only and never logged. Dropping the returned guard (the
//! command ended, was killed, timed out or was cancelled) stops the proxy and
//! removes its directory.

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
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

/// The token `gh` is given when the machine has no GitHub login of its own, so
/// it does not refuse to start. The proxy drops it like any other token.
pub(crate) const PLACEHOLDER_TOKEN: &str = "opengeni-gateway";

/// Sent when the request names no usable pass, mirroring the managed proxy.
const MISSING_PASS_MESSAGE: &str =
    "GitHub access is unavailable for this session. Run the command again in a new message.";
const UNREACHABLE_MESSAGE: &str = "The GitHub gateway is unreachable. Try again.";

const MAX_CONNECTIONS: usize = 64;
const MAX_HEAD_BYTES: usize = 64 * 1024;
const MAX_HEADERS: usize = 128;
const READ_TIMEOUT: Duration = Duration::from_secs(300);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

/// The socket's file name inside the proxy directory; short, because a Unix
/// socket path is limited to about a hundred bytes.
const SOCKET_NAME: &str = "gh.sock";

/// Where a gateway host's requests go.
#[derive(Clone)]
enum Upstream {
    /// The Opengeni gateway at `base` (scheme, host and path, no trailing
    /// slash), authenticated with `pass`.
    Gateway { base: String, pass: String },
    /// The person's GitHub identity is unavailable: answer with this.
    Unavailable { status: u16, message: String },
}

/// The proxy's shared state, owned by its listener and connection threads.
struct ProxyState {
    upstream: Upstream,
    /// Scheme for hosts other than GitHub's: always `https`, except in tests.
    direct_scheme: &'static str,
    stop: Arc<AtomicBool>,
    active: AtomicUsize,
    /// Built on first use, on a proxy thread: most commands never run `gh`.
    client: OnceLock<Option<reqwest::blocking::Client>>,
}

impl ProxyState {
    fn client(&self) -> Option<&reqwest::blocking::Client> {
        self.client
            .get_or_init(|| {
                reqwest::blocking::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .timeout(None)
                    .connect_timeout(CONNECT_TIMEOUT)
                    .no_gzip()
                    .no_brotli()
                    .no_deflate()
                    .no_proxy()
                    .build()
                    .ok()
            })
            .as_ref()
    }
}

/// Stops a command's proxy and removes its directory when dropped.
pub struct GitHubGatewayGuard {
    stop: Arc<AtomicBool>,
    socket: PathBuf,
    directory: PathBuf,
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
}

impl Drop for GitHubGatewayGuard {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        // Wake the listener so it sees the stop flag and closes the socket.
        let _ = UnixStream::connect(&self.socket);
        let _ = std::fs::remove_dir_all(&self.directory);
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

/// Starts the proxy for one command and returns its environment changes.
/// `env` is the request's environment; `run_as` the account the command runs
/// as, which then owns the proxy directory.
pub(crate) fn prepare(
    request: &v1::GitHubGatewayProxy,
    env: &HashMap<String, String>,
    run_as: Option<&RunAsIdentity>,
) -> GatewayEnvironment {
    let lookup = |name: &str| effective_var(name, env, run_as);
    let upstream = resolve_upstream(request, env, false);
    let machine_hosts = gh_config_dir(&lookup).map(|dir| dir.join("hosts.yml"));
    let env_token = ["GH_TOKEN", "GITHUB_TOKEN"]
        .iter()
        .any(|name| lookup(name).is_some_and(|value| !value.is_empty()));
    match start(upstream, "https", machine_hosts.as_deref(), run_as) {
        Ok((guard, linked_login)) => {
            let mut set = vec![
                ("GH_CONFIG_DIR", guard.directory.clone().into_os_string()),
                ("GH_PROMPT_DISABLED", OsString::from("1")),
                ("GH_NO_UPDATE_NOTIFIER", OsString::from("1")),
                ("GH_NO_EXTENSION_UPDATE_NOTIFIER", OsString::from("1")),
            ];
            if !linked_login && !env_token {
                set.push(("GH_TOKEN", OsString::from(PLACEHOLDER_TOKEN)));
            }
            GatewayEnvironment {
                set,
                remove: vec!["GH_HOST"],
                guard: Some(guard),
            }
        }
        Err(error) => {
            tracing::warn!(%error, "the GitHub gateway proxy could not start; gh fails for this command");
            // A configuration directory that does not exist and a placeholder
            // token: gh fails rather than using the machine's own login.
            let missing = std::env::temp_dir().join(format!("ogh-unavailable-{}", short_id()));
            GatewayEnvironment {
                set: vec![
                    ("GH_CONFIG_DIR", missing.into_os_string()),
                    ("GH_TOKEN", OsString::from(PLACEHOLDER_TOKEN)),
                    ("GH_PROMPT_DISABLED", OsString::from("1")),
                    ("GH_NO_UPDATE_NOTIFIER", OsString::from("1")),
                    ("GH_NO_EXTENSION_UPDATE_NOTIFIER", OsString::from("1")),
                ],
                remove: vec!["GH_HOST", "GITHUB_TOKEN"],
                guard: None,
            }
        }
    }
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
    let pass = env
        .get(&request.pass_env)
        .map(|pass| pass.trim().to_string())
        .filter(|pass| {
            !request.pass_env.is_empty()
                && !pass.is_empty()
                && pass.bytes().all(|byte| byte.is_ascii_graphic())
        });
    let (Some(pass), Some(base)) = (pass, gateway_base(&request.origin, allow_loopback_http))
    else {
        return Upstream::Unavailable {
            status: 401,
            message: MISSING_PASS_MESSAGE.to_string(),
        };
    };
    Upstream::Gateway { base, pass }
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
/// listener. Returns the guard and whether the machine's own gh login file
/// was linked in (so gh starts without a placeholder token and the machine's
/// `gh auth git-credential` keeps working for its other repositories).
fn start(
    upstream: Upstream,
    direct_scheme: &'static str,
    machine_hosts: Option<&Path>,
    run_as: Option<&RunAsIdentity>,
) -> io::Result<(GitHubGatewayGuard, bool)> {
    let directory = create_private_directory()?;
    // From here on the guard removes the directory on any failure.
    let stop = Arc::new(AtomicBool::new(false));
    let socket = directory.join(SOCKET_NAME);
    let guard = GitHubGatewayGuard {
        stop: Arc::clone(&stop),
        socket: socket.clone(),
        directory: directory.clone(),
    };
    let listener = UnixListener::bind(&socket)?;
    write_private_file(
        &directory.join("config.yml"),
        config_yaml(&socket).as_bytes(),
    )?;
    let linked_login = machine_hosts.is_some_and(|hosts| link_machine_login(hosts, &directory));
    #[cfg(unix)]
    if let Some(identity) = run_as {
        for path in [&directory, &socket, &directory.join("config.yml")] {
            std::os::unix::fs::lchown(path, Some(identity.uid), Some(identity.gid))?;
        }
    }
    #[cfg(not(unix))]
    let _ = run_as;
    let state = Arc::new(ProxyState {
        upstream,
        direct_scheme,
        stop,
        active: AtomicUsize::new(0),
        client: OnceLock::new(),
    });
    std::thread::Builder::new()
        .name("gh-gateway".to_string())
        .spawn(move || accept_loop(&listener, &state))?;
    Ok((guard, linked_login))
}

/// A fresh directory only the agent (and later the command's account) can use.
fn create_private_directory() -> io::Result<PathBuf> {
    let root = std::env::temp_dir();
    let mut last = None;
    for _ in 0..8 {
        let directory = root.join(format!("ogh-{}", short_id()));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        match builder.create(&directory) {
            Ok(()) => return Ok(directory),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => last = Some(error),
            Err(error) => return Err(error),
        }
    }
    Err(last.unwrap_or_else(|| io::Error::other("no proxy directory")))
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
    format!("git_protocol: https\nprompt: disabled\nhttp_unix_socket: '{quoted}'\n")
}

/// Links the machine's gh login file into the proxy directory, so gh starts
/// and the machine's `gh auth git-credential` helper still answers for its
/// own repositories. True only when it lists a host. The proxy drops any
/// token gh sends, so that login never reaches GitHub through gh.
fn link_machine_login(hosts: &Path, directory: &Path) -> bool {
    let Ok(contents) = std::fs::read_to_string(hosts) else {
        return false;
    };
    let lists_host = contents.lines().any(|line| {
        line.chars()
            .next()
            .is_some_and(|first| !first.is_whitespace() && first != '#' && first != '-')
            && line.contains(':')
    });
    drop(contents);
    if !lists_host {
        return false;
    }
    let link = directory.join("hosts.yml");
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(hosts, &link).is_ok();
    #[cfg(windows)]
    let linked = std::os::windows::fs::symlink_file(hosts, &link).is_ok()
        || std::fs::hard_link(hosts, &link).is_ok();
    linked
}

fn accept_loop(listener: &UnixListener, state: &Arc<ProxyState>) {
    let mut failures = 0u32;
    loop {
        let accepted = listener.accept();
        if state.stop.load(Ordering::SeqCst) {
            return;
        }
        let Ok((stream, _)) = accepted else {
            failures += 1;
            if failures > 100 {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
            continue;
        };
        failures = 0;
        if state.active.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
            state.active.fetch_sub(1, Ordering::SeqCst);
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

/// Serves one connection: gh's transport sends one request per connection.
fn serve(stream: UnixStream, state: &ProxyState) -> io::Result<()> {
    stream.set_read_timeout(Some(READ_TIMEOUT))?;
    let mut writer = stream.try_clone()?;
    let mut reader = BufReader::new(stream);
    let head = match read_head(&mut reader) {
        Ok(Some(head)) => head,
        Ok(None) => return Ok(()),
        Err(_) => return respond_error(&mut writer, 400, "Bad request."),
    };
    let result = forward(head, reader, &mut writer, state);
    let _ = writer.flush();
    let _ = writer.shutdown(std::net::Shutdown::Both);
    result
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
    reader: BufReader<UnixStream>,
    writer: &mut UnixStream,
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
            Upstream::Gateway { base, pass } => (
                format!("{base}{route}{}", head.target),
                Some(format!("Bearer {pass}")),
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

    let mut builder = client.request(method, url).headers(headers);
    if chunked {
        builder = builder.body(reqwest::blocking::Body::new(ChunkedReader::new(reader)));
    } else if let Some(length) = content_length {
        if length > 0 {
            builder = builder.body(reqwest::blocking::Body::sized(reader.take(length), length));
        } else {
            builder = builder.body(Vec::<u8>::new());
        }
    }
    let Ok(response) = builder.send() else {
        return respond_error(writer, 502, UNREACHABLE_MESSAGE);
    };
    write_response(writer, response)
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
fn write_response(
    writer: &mut UnixStream,
    mut response: reqwest::blocking::Response,
) -> io::Result<()> {
    let status = response.status();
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
    head_bytes.extend_from_slice(b"connection: close\r\n\r\n");
    writer.write_all(&head_bytes)?;
    io::copy(&mut response, writer)?;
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

    /// A one-request-per-connection HTTP/1.1 server on loopback that records
    /// each request and answers with `response`.
    fn upstream(response: &'static [u8]) -> (String, mpsc::Receiver<Seen>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind upstream");
        let address = listener.local_addr().expect("address").to_string();
        let (sender, receiver) = mpsc::channel();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { return };
                let sender = sender.clone();
                std::thread::spawn(move || {
                    let mut writer = stream.try_clone().expect("clone");
                    let mut reader = BufReader::new(stream);
                    let mut head = String::new();
                    loop {
                        let mut line = String::new();
                        if reader.read_line(&mut line).expect("line") == 0 || line == "\r\n" {
                            break;
                        }
                        head.push_str(&line);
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
                    let _ = sender.send(Seen { body, ..seen });
                    writer.write_all(response).expect("respond");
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
        };
        let env = HashMap::from([("OPENGENI_PERSONAL_GIT_PASS_0".to_string(), pass.to_string())]);
        resolve_upstream(&request, &env, true)
    }

    /// Sends one raw request over the proxy socket; returns the whole response.
    fn send(guard: &GitHubGatewayGuard, request: &[u8]) -> String {
        let mut stream = UnixStream::connect(&guard.socket).expect("connect proxy");
        stream.write_all(request).expect("write request");
        let mut response = Vec::new();
        stream.read_to_end(&mut response).expect("read response");
        String::from_utf8_lossy(&response).into_owned()
    }

    fn started(upstream: Upstream) -> GitHubGatewayGuard {
        start(upstream, "http", None, None).expect("proxy starts").0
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
        };
        let env = HashMap::from([
            ("PASS".to_string(), "secret".to_string()),
            ("EMPTY".to_string(), " ".to_string()),
            ("BAD".to_string(), "a\r\nb".to_string()),
        ]);
        let gateway_base = |upstream: Upstream| match upstream {
            Upstream::Gateway { base, pass } => Some((base, pass)),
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
        let config = std::fs::read_to_string(directory.join("config.yml")).expect("config");
        assert_eq!(
            config,
            format!(
                "git_protocol: https\nprompt: disabled\nhttp_unix_socket: '{}'\n",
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
                        assert!(send(guard, request.as_bytes()).starts_with("HTTP/1.1 200"));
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
    fn the_machine_login_is_linked_only_when_it_lists_a_host() {
        let machine = tempfile::tempdir().expect("machine config");
        let hosts = machine.path().join("hosts.yml");
        let guard = started(Upstream::Unavailable {
            status: 403,
            message: "x".to_string(),
        });
        assert!(!link_machine_login(&hosts, guard.directory()));
        std::fs::write(&hosts, "# nothing\n").expect("hosts");
        assert!(!link_machine_login(&hosts, guard.directory()));
        std::fs::write(
            &hosts,
            "github.com:\n    user: octo\n    git_protocol: https\n",
        )
        .expect("hosts");
        assert!(link_machine_login(&hosts, guard.directory()));
        let link = guard.directory().join("hosts.yml");
        assert_eq!(std::fs::read_link(&link).expect("symlink"), hosts);
        let directory = guard.directory().to_path_buf();
        drop(guard);
        assert!(!directory.exists());
        // Removing the proxy directory never touches the machine's own file.
        assert!(hosts.exists());
    }
}
