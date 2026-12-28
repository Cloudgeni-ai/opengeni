//! What the tests of every crate that dials need: a TLS server whose certificate
//! only a private root vouches for, and a process whose system store holds it.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::{ServerConfig, ServerConnection, StreamOwned};

/// The private root that issued the test server's certificate.
pub const PRIVATE_ROOT: &[u8] =
    include_bytes!("../../../vendor/async-nats/tests/configs/certs/ip-ca.pem");
/// The test server's certificate, for `localhost` and the loopback addresses.
pub const PRIVATE_LEAF: &[u8] =
    include_bytes!("../../../vendor/async-nats/tests/configs/certs/ip-cert.pem");
const PRIVATE_LEAF_KEY: &[u8] =
    include_bytes!("../../../vendor/async-nats/tests/configs/certs/ip-key.pem");

const TEST_PROCESS: &str = "OPENGENI_AGENT_TLS_TEST_PROCESS";

/// The certificates in `pem`.
///
/// # Panics
///
/// If they can't be parsed.
#[must_use]
pub fn certificates(pem: &[u8]) -> Vec<CertificateDer<'static>> {
    CertificateDer::pem_slice_iter(pem)
        .collect::<Result<_, _>>()
        .expect("certificates")
}

/// Runs the calling test, named `test` with its module path, again in two
/// processes: one whose system store holds the private root, and one whose store
/// holds another. Returns `Some(trusted)` in those processes and `None` in the
/// caller, after both have passed.
///
/// `SSL_CERT_FILE` stands in for the system's store on every platform.
///
/// # Panics
///
/// If the test fails in one of them, or no test has that name.
#[must_use]
pub fn in_processes_with_and_without_the_root(test: &str) -> Option<bool> {
    if let Ok(trusted) = std::env::var(TEST_PROCESS) {
        return Some(trusted == "trusted");
    }
    let certs = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    for (role, store) in [
        (
            "trusted",
            "../../vendor/async-nats/tests/configs/certs/ip-ca.pem",
        ),
        ("untrusted", "testdata/public-chain.pem"),
    ] {
        let output = Command::new(std::env::current_exe().expect("test binary"))
            .args([test, "--exact", "--nocapture"])
            .env(TEST_PROCESS, role)
            .env("SSL_CERT_FILE", certs.join(store))
            .env_remove("SSL_CERT_DIR")
            .output()
            .expect("test process");
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "{role}: {stdout}\n{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    None
}

/// A connection the test server accepted, after its handshake.
pub type Accepted = StreamOwned<ServerConnection, TcpStream>;

/// Serves TLS on a loopback port with the private root's certificate, each
/// connection on its own thread, and returns `localhost:<port>`. Connections the
/// client refuses in the handshake never reach `serve`.
///
/// # Panics
///
/// If the server can't start.
pub fn serve_tls(serve: impl Fn(Accepted) + Send + Sync + 'static) -> String {
    serve_tls_after(b"", serve)
}

/// [`serve_tls`] for a protocol whose server sends `greeting` in the clear before
/// the handshake.
///
/// # Panics
///
/// If the server can't start.
pub fn serve_tls_after(
    greeting: &'static [u8],
    serve: impl Fn(Accepted) + Send + Sync + 'static,
) -> String {
    let config =
        ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .expect("protocol versions")
            .with_no_client_auth()
            .with_single_cert(
                certificates(PRIVATE_LEAF),
                PrivateKeyDer::from_pem_slice(PRIVATE_LEAF_KEY).expect("key"),
            )
            .expect("certificate");
    let config = Arc::new(config);
    let serve = Arc::new(serve);
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().expect("address").port();
    std::thread::spawn(move || {
        for tcp in listener.incoming().flatten() {
            let config = Arc::clone(&config);
            let serve = Arc::clone(&serve);
            std::thread::spawn(move || {
                let mut tcp = tcp;
                let _ = tcp.set_read_timeout(Some(Duration::from_secs(30)));
                if tcp.write_all(greeting).is_err() {
                    return;
                }
                let mut tls = ServerConnection::new(config).expect("server connection");
                while tls.is_handshaking() {
                    if tls.complete_io(&mut tcp).is_err() {
                        return;
                    }
                }
                serve(StreamOwned::new(tls, tcp));
            });
        }
    });
    format!("localhost:{port}")
}

/// Serves HTTPS with [`serve_tls`], one request per connection. `answer` gets the
/// request's path and body, and gives the status and body to answer with.
pub fn serve_https(
    answer: impl Fn(&str, &[u8]) -> (u16, Vec<u8>) + Send + Sync + 'static,
) -> String {
    let address = serve_tls(move |stream| {
        let _ = answer_one(stream, &answer);
    });
    format!("https://{address}")
}

fn answer_one(
    stream: Accepted,
    answer: impl Fn(&str, &[u8]) -> (u16, Vec<u8>),
) -> std::io::Result<()> {
    let mut stream = BufReader::new(stream);
    let mut line = String::new();
    stream.read_line(&mut line)?;
    let path = line.split(' ').nth(1).unwrap_or_default().to_string();
    let mut length = 0;
    loop {
        line.clear();
        if stream.read_line(&mut line)? == 0 || line == "\r\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                length = value.trim().parse().unwrap_or(0);
            }
        }
    }
    let mut body = vec![0; length];
    stream.read_exact(&mut body)?;
    let (status, body) = answer(&path, &body);
    let stream = stream.get_mut();
    write!(
        stream,
        "HTTP/1.1 {status} \r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        body.len()
    )?;
    stream.write_all(&body)?;
    stream.flush()?;
    stream.conn.send_close_notify();
    stream.flush()
}
