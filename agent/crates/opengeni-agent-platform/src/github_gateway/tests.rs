use std::io::{BufRead, BufReader, Read};
use std::net::TcpListener;
use std::sync::mpsc;

#[cfg(windows)]
use super::gh_program::find_gh;
#[cfg(unix)]
use super::gh_program::is_gh_itself;
use super::gh_program::{version_at_least, MIN_GH_VERSION};
use super::proxy::ChunkedReader;
#[cfg(windows)]
use super::proxy::Connection;
use super::renewal::RENEWAL_ROUTE;
use super::*;
#[cfg(unix)]
use std::os::unix::net::UnixStream;
#[cfg(windows)]
use uds_windows::UnixStream;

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

/// The upload's body is a stream that can't be read twice, and the first request
/// of a process is the one that finds the root.
#[test]
fn an_upload_arrives_whole_at_a_gateway_whose_root_only_the_system_trusts() {
    let Some(trusted) =
        opengeni_agent_tls::testing::in_processes_with_and_without_the_root(concat!(
            "github_gateway::tests::",
            "an_upload_arrives_whole_at_a_gateway_whose_root_only_the_system_trusts"
        ))
    else {
        return;
    };
    let (sender, seen) = mpsc::channel();
    let origin = opengeni_agent_tls::testing::serve_https(move |_, body| {
        sender.send(body.to_vec()).expect("seen");
        (200, b"{}".to_vec())
    });
    let mut upstream = gateway("127.0.0.1", "pass-u");
    if let Upstream::Gateway { base, .. } = &mut upstream {
        *base = base.replace("http://127.0.0.1", &origin);
    }
    let guard = started(upstream);
    let body: Vec<u8> = (0..=250).cycle().take(300_000).collect();
    let mut request = format!(
        "POST /repos/o/r/releases/1/assets HTTP/1.1\r\nHost: uploads.github.com\r\nContent-Length: {}\r\n\r\n",
        body.len()
    )
    .into_bytes();
    request.extend_from_slice(&body);
    let response = send(&guard, &request);
    if trusted {
        assert!(response.starts_with("HTTP/1.1 200 OK"), "{response}");
        assert!(seen.recv().expect("upload") == body, "sent once and whole");
    } else {
        assert!(response.starts_with("HTTP/1.1 502 "), "{response}");
    }
    assert!(seen.try_recv().is_err());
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
        Upstream::Gateway { base, pass, .. } => Some((base, pass.lock().expect("pass").clone())),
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
    let held =
        fake_gh_script("[ \"$1\" = --warm-up ] && exit; /bin/sleep 30 & echo 'gh version 2.40.1'");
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
    // A script the command's execution policy refuses isn't run, and
    // can't use the command's login: the current gh.cmd decides.
    for (script_version, policy, guard) in [
        ("1.11.0", "Bypass", false),
        ("2.40.1", "Bypass", true),
        ("1.11.0", "Restricted", true),
    ] {
        let both = tempfile::tempdir().expect("both");
        let ran = both.path().join("ran");
        std::fs::write(both.path().join("gh.cmd"), "@echo gh version 2.40.1\r\n").expect("gh.cmd");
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
    let address = closing_upstream(b"HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\n\r\nall of it");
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
