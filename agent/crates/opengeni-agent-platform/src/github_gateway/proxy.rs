//! The per-command proxy: reading a request, forwarding it, and writing the response.

use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Read, Write};
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;
#[cfg(windows)]
use uds_windows::{UnixListener, UnixStream};

use super::{
    ProxyState, Upstream, BUSY_MESSAGE, DRAIN_TIMEOUT, MAX_CONNECTIONS, MAX_DRAIN_BYTES,
    MAX_HEADERS, MAX_HEAD_BYTES, MISSING_PASS_MESSAGE, PASS_REFUSED_MESSAGE, READ_TIMEOUT,
    UNREACHABLE_MESSAGE, UPSTREAM_IDLE_TIMEOUT,
};

/// The gateway route for each GitHub host `gh` talks to.
pub(super) const ROUTES: [(&str, &str); 2] = [
    ("api.github.com", "/v1/github/personal/gateway/api"),
    ("uploads.github.com", "/v1/github/personal/gateway/uploads"),
];

/// Hop-by-hop and credential headers never forwarded in either direction.
pub(super) const DROPPED_HEADERS: [&str; 10] = [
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

/// An upload (`uploads.github.com`, release assets) waits for the whole body
/// and the answer's head at once, so it gets this much longer bound.
pub(super) const UPSTREAM_UPLOAD_TIMEOUT: Duration = Duration::from_secs(12 * 60 * 60);

/// Detects a gateway or download connection that died silently (for example
/// after the machine slept), so its thread does not wait forever.
pub(super) const TCP_KEEPALIVE: Duration = Duration::from_secs(30);

pub(super) const MAX_ACCEPT_BACKOFF: Duration = Duration::from_secs(1);

/// How often an idle listener checks whether its command ended. It is never
/// woken by connecting to it: the command's account could have replaced the
/// socket. A connection is accepted as soon as it arrives on Unix; Windows
/// checks for one this often.
#[cfg(unix)]
pub(super) const ACCEPT_POLL: Duration = Duration::from_millis(250);

#[cfg(windows)]
pub(super) const ACCEPT_POLL: Duration = Duration::from_millis(100);

/// The gateway's answer when it can't open the pass (in practice: it
/// expired), from `apps/api/src/routes/personal-github-gateway.ts`.
pub(super) const GATEWAY_PASS_REFUSAL: &[u8] = b"GitHub access for this command is unavailable.";

/// The largest gateway 401 body passed on; a larger one is never cut short
/// silently but answered as unreachable. Real ones are a few hundred bytes.
pub(super) const MAX_UNAUTHORIZED_BYTES: u64 = 1024 * 1024;

/// The proxy's open connections, so teardown can end the ones still in use.
#[derive(Default)]
pub(super) struct Connections {
    pub(super) open: Mutex<HashMap<u64, Connection>>,
    pub(super) next: AtomicU64,
}

/// One of `gh`'s connections, shared by its reader, its writer and the list
/// teardown uses. The socket is never duplicated: on Windows a duplicate can
/// be inheritable, so a process another command starts could keep it.
#[derive(Clone)]
pub(super) struct Connection(pub(super) Arc<UnixStream>);

impl Connection {
    pub(super) fn new(stream: UnixStream) -> Self {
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
    pub(super) fn track(&self, stream: &Connection, stop: &AtomicBool) -> Option<u64> {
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

    pub(super) fn forget(&self, id: u64) {
        self.open
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&id);
    }

    pub(super) fn shut_all(&self) {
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

/// Accepts `gh`'s connections until the command ends. A failing accept (for
/// example too many open files) is retried with a backoff, never given up.
pub(super) fn accept_loop(listener: &UnixListener, state: &Arc<ProxyState>) {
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
pub(super) fn wait_for_connection(listener: &UnixListener) {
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
pub(super) fn wait_for_connection(_listener: &UnixListener) {
    std::thread::sleep(ACCEPT_POLL);
}

/// A parsed request head.
pub(super) struct RequestHead {
    pub(super) method: String,
    pub(super) target: String,
    pub(super) headers: Vec<(String, Vec<u8>)>,
}

impl RequestHead {
    pub(super) fn header(&self, name: &str) -> Option<&[u8]> {
        self.headers
            .iter()
            .find(|(candidate, _)| candidate.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_slice())
    }
}

pub(super) fn read_head(reader: &mut impl BufRead) -> io::Result<Option<RequestHead>> {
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
pub(super) fn serve(stream: UnixStream, state: &ProxyState) -> io::Result<()> {
    let stream = Connection::new(stream);
    let Some(id) = state.connections.track(&stream, &state.stop) else {
        return Ok(());
    };
    let result = serve_request(stream, state);
    state.connections.forget(id);
    result
}

pub(super) fn serve_request(stream: Connection, state: &ProxyState) -> io::Result<()> {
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
pub(super) fn close_after_answer(stream: &UnixStream, timeout: Duration) {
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

pub(super) fn respond_error(writer: &mut impl Write, status: u16, message: &str) -> io::Result<()> {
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
pub(super) fn serde_json_message(message: &str) -> String {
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

pub(super) fn is_dropped(name: &str) -> bool {
    DROPPED_HEADERS
        .iter()
        .any(|dropped| dropped.eq_ignore_ascii_case(name))
}

#[allow(clippy::needless_pass_by_value)] // the request body reader moves into the upstream body
pub(super) fn forward(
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
    let body = request_body(reader, content_length, chunked)?;
    let request = || {
        let builder = client
            .request(method.clone(), url.clone())
            .headers(headers.clone());
        match (&body, content_length) {
            (Some(body), Some(length)) => builder
                .header(reqwest::header::CONTENT_LENGTH, length)
                .body(reqwest::Body::wrap(body.clone())),
            (Some(body), None) => builder.body(reqwest::Body::wrap(body.clone())),
            (None, Some(_)) => builder.body(Vec::<u8>::new()),
            (None, None) => builder,
        }
        .send()
    };
    // The wait for the answer includes sending the body, so an upload gets
    // long enough for a large asset over a slow link.
    let limit = if host == "uploads.github.com" {
        UPSTREAM_UPLOAD_TIMEOUT
    } else {
        UPSTREAM_IDLE_TIMEOUT
    };
    let sent = state.upstream(limit, opengeni_agent_tls::retry_untrusted(request));
    // The answer may come before the whole body was read: stop reading it.
    drop(body);
    let Some(Ok(response)) = sent else {
        return respond_error(writer, 502, UNREACHABLE_MESSAGE);
    };
    // The gateway refusing the pass gets the reason gh can act on; every
    // other answer, and its own reason, is passed on unchanged.
    if route.is_some() && response.status() == reqwest::StatusCode::UNAUTHORIZED {
        return answer_unauthorized(writer, response, state);
    }
    write_response(writer, response, head_request, state)
}

/// The body that follows the head `gh` sent, or `None` when there is none.
fn request_body(
    reader: BufReader<Connection>,
    content_length: Option<u64>,
    chunked: bool,
) -> io::Result<Option<RequestBody>> {
    match content_length {
        _ if chunked => RequestBody::spawn(ChunkedReader::new(reader), None).map(Some),
        Some(length) if length > 0 => {
            RequestBody::spawn(reader.take(length), Some(length)).map(Some)
        }
        _ => Ok(None),
    }
}

/// The next piece of an upstream answer's body: `None` at its end. An error
/// when the upstream failed or stalled for `UPSTREAM_IDLE_TIMEOUT`, or the
/// command ended.
pub(super) fn next_chunk(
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
/// request runs, and passed on as it arrives. A clone goes on where the others
/// are: a request refused in the TLS handshake has read nothing, so its body can
/// still be sent whole.
#[derive(Clone)]
pub(super) struct RequestBody {
    pub(super) chunks: Arc<Mutex<tokio::sync::mpsc::Receiver<io::Result<bytes::Bytes>>>>,
    pub(super) length: Option<u64>,
}

impl RequestBody {
    /// Reads `source` (`length` bytes, when given) on a new thread. A body
    /// that ends early fails the upstream request. The thread ends with the
    /// body, when the request is dropped, or when the command's end closes
    /// `gh`'s connection.
    pub(super) fn spawn(
        mut source: impl Read + Send + 'static,
        length: Option<u64>,
    ) -> io::Result<Self> {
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
        Ok(Self {
            chunks: Arc::new(Mutex::new(chunks)),
            length,
        })
    }
}

impl http_body::Body for RequestBody {
    type Data = bytes::Bytes;
    type Error = io::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<http_body::Frame<bytes::Bytes>, io::Error>>> {
        self.chunks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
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
pub(super) fn answer_unauthorized(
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
pub(super) fn upstream_headers(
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
pub(super) fn write_response(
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
pub(super) struct ChunkedReader<R> {
    pub(super) inner: R,
    pub(super) remaining: u64,
    pub(super) done: bool,
}

impl<R: BufRead> ChunkedReader<R> {
    pub(super) fn new(inner: R) -> Self {
        Self {
            inner,
            remaining: 0,
            done: false,
        }
    }

    pub(super) fn read_line(&mut self) -> io::Result<String> {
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
