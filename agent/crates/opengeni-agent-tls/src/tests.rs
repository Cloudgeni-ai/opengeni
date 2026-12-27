use std::io;
use std::net::TcpStream;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::ClientConnection;

use super::roots::Roots;
use super::testing::{certificates, serve_tls, PRIVATE_LEAF, PRIVATE_ROOT};
use super::{is_untrusted_issuer, retry};

/// The chain a public site sent on 26 December 2026: a leaf, `WE1`, and
/// `GTS Root R4` cross-signed by `GlobalSign Root CA`.
const PUBLIC_CHAIN: &[u8] = include_bytes!("../testdata/public-chain.pem");
const PUBLIC_CHAIN_VALID_AT: Duration = Duration::from_secs(1_798_243_200);
/// The private root's name with another key, of the same and of another type.
const SAME_NAME_RSA_ROOT: &[u8] = include_bytes!("../testdata/ip-ca-rsa-key.pem");
const SAME_NAME_EC_ROOT: &[u8] = include_bytes!("../testdata/ip-ca-ec-key.pem");

const WAIT: Duration = Duration::from_secs(10);

type Read = io::Result<Vec<CertificateDer<'static>>>;

/// Roots whose store gives `reads` in turn, then the last of them again, and the
/// number of reads so far.
fn roots(reads: Vec<fn() -> Read>) -> (Arc<Roots>, Arc<AtomicUsize>) {
    let count = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&count);
    let load = move || {
        let read = counted.fetch_add(1, Ordering::SeqCst);
        reads[read.min(reads.len() - 1)]()
    };
    (Roots::new(Box::new(load), WAIT), count)
}

/// Roots whose store answers nothing until a message is sent.
fn roots_with_held_read(wait: Duration) -> (Arc<Roots>, mpsc::Sender<()>) {
    let (release, released) = mpsc::channel();
    let released = Mutex::new(released);
    let load = move || {
        let _ = released.lock().unwrap().recv();
        Ok(certificates(PRIVATE_ROOT))
    };
    (Roots::new(Box::new(load), wait), release)
}

fn verify(
    roots: &Arc<Roots>,
    chain: &[u8],
    name: &'static str,
    at: UnixTime,
) -> Result<(), rustls::Error> {
    let chain = certificates(chain);
    roots
        .server_verifier()
        .verify_server_cert(
            &chain[0],
            &chain[1..],
            &ServerName::try_from(name).unwrap(),
            &[],
            at,
        )
        .map(|_| ())
}

fn verify_public(roots: &Arc<Roots>) -> Result<(), rustls::Error> {
    let at = UnixTime::since_unix_epoch(PUBLIC_CHAIN_VALID_AT);
    verify(roots, PUBLIC_CHAIN, "cloudflare.com", at)
}

fn verify_private(roots: &Arc<Roots>) -> Result<(), rustls::Error> {
    verify(roots, PRIVATE_LEAF, "localhost", UnixTime::now())
}

/// Shakes hands with the server at `address` through a configuration of `roots`.
fn dial(roots: &Arc<Roots>, address: &str) -> io::Result<()> {
    let name = ServerName::try_from("localhost").unwrap();
    let mut tls = ClientConnection::new(Arc::new(roots.client_config()), name).unwrap();
    let mut tcp = TcpStream::connect(address)?;
    while tls.is_handshaking() {
        tls.complete_io(&mut tcp)?;
    }
    Ok(())
}

/// Dials like the agent does, and gives the number of attempts with the result.
async fn dial_retrying(roots: &Arc<Roots>, address: &str) -> (usize, io::Result<()>) {
    let mut attempts = 0;
    let result = retry(
        roots,
        || {
            attempts += 1;
            std::future::ready(dial(roots, address))
        },
        |error, _| is_untrusted_issuer(error),
    )
    .await;
    (attempts, result)
}

#[tokio::test]
async fn a_public_server_is_trusted_without_reading_the_store() {
    let (roots, reads) = roots(vec![|| panic!("nothing needs the store")]);
    verify_public(&roots).expect("bundled root");
    assert_eq!(reads.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_root_only_the_system_trusts_works_on_the_same_dial_and_is_read_once() {
    let (roots, reads) = roots(vec![|| Ok(certificates(PRIVATE_ROOT))]);
    let address = serve_tls(drop);

    let (attempts, result) = dial_retrying(&roots, &address).await;
    result.expect("the system trusts this root");
    assert_eq!(attempts, 2);
    for _ in 0..3 {
        let (attempts, result) = dial_retrying(&roots, &address).await;
        result.expect("still trusted");
        assert_eq!(attempts, 1);
    }
    assert_eq!(reads.load(Ordering::SeqCst), 1);
    verify_public(&roots).expect("the bundled roots still count");
}

#[tokio::test]
async fn an_unknown_issuer_is_refused_whatever_the_store_holds() {
    let address = serve_tls(drop);
    let other: fn() -> Read = || Ok(certificates(PUBLIC_CHAIN));
    for store in [
        || Ok(Vec::new()),
        other,
        || Err(io::Error::other("I/O error")),
    ] {
        let (roots, _) = roots(vec![store]);
        let (_, result) = dial_retrying(&roots, &address).await;
        let error = result.expect_err("nobody trusts this root");
        assert!(is_untrusted_issuer(&error), "{error:?}");
        assert_eq!(
            error.to_string(),
            "invalid peer certificate: UnknownIssuer",
            "rustls's own words"
        );
    }
}

#[tokio::test]
async fn other_faults_in_a_certificate_are_refused_and_read_nothing() {
    let (roots, reads) = roots(vec![|| Ok(certificates(PRIVATE_ROOT))]);
    dial_retrying(&roots, &serve_tls(drop))
        .await
        .1
        .expect("trusted root");

    let wrong_name = verify(&roots, PRIVATE_LEAF, "example.com", UnixTime::now());
    let year_2100 = UnixTime::since_unix_epoch(Duration::from_secs(4_102_444_800));
    let expired = verify(&roots, PRIVATE_LEAF, "localhost", year_2100);
    for refused in [wrong_name, expired] {
        assert!(!is_untrusted_issuer(&refused.expect_err("refused")));
    }
    assert_eq!(reads.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_root_added_or_renewed_while_running_is_picked_up() {
    let before: [fn() -> Read; 4] = [
        || Ok(Vec::new()),
        || Err(io::Error::other("I/O error")),
        || Ok(certificates(SAME_NAME_RSA_ROOT)),
        || Ok(certificates(SAME_NAME_EC_ROOT)),
    ];
    let address = serve_tls(drop);
    for store in before {
        let (roots, reads) = roots(vec![store, || Ok(certificates(PRIVATE_ROOT))]);
        let refused = dial_retrying(&roots, &address).await.1;
        assert!(is_untrusted_issuer(&refused.expect_err("not there yet")));
        let next = dial_retrying(&roots, &address).await.1;
        next.expect("there now");
        assert_eq!(reads.load(Ordering::SeqCst), 2);
    }
}

#[tokio::test]
async fn a_root_removed_from_the_store_is_no_longer_trusted_after_the_next_read() {
    let (roots, _) = roots(vec![|| Ok(certificates(PRIVATE_ROOT)), || Ok(Vec::new())]);
    let address = serve_tls(drop);
    dial_retrying(&roots, &address).await.1.expect("trusted");

    let before = roots.progress();
    // Another server is refused, as it leaves out the chain to its root.
    let leaf = PUBLIC_CHAIN.split_inclusive(|byte| *byte == b'\n');
    let leaf: Vec<u8> = leaf
        .take_while(|line| !line.starts_with(b"-----END"))
        .chain([&b"-----END CERTIFICATE-----\n"[..]])
        .flatten()
        .copied()
        .collect();
    let at = UnixTime::since_unix_epoch(PUBLIC_CHAIN_VALID_AT);
    verify(&roots, &leaf, "cloudflare.com", at).expect_err("no chain");
    assert!(roots.changed_since(before).await);
    verify_private(&roots).expect_err("no longer trusted");
}

#[tokio::test(flavor = "current_thread")]
async fn a_slow_store_holds_up_neither_the_runtime_nor_other_servers() {
    let (roots, release) = roots_with_held_read(WAIT);
    let address = serve_tls(drop);
    let started = Instant::now();
    let refused = dial_retrying(&roots, &address);
    let meanwhile = async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        verify_public(&roots).expect("bundled root");
        verify_private(&roots).expect_err("the read has not ended");
        assert!(started.elapsed() < WAIT / 2, "the runtime stood still");
        release.send(()).unwrap();
    };
    let ((attempts, result), ()) = tokio::join!(refused, meanwhile);
    result.expect("trusted once the store was read");
    assert_eq!(attempts, 2);
}

#[tokio::test]
async fn a_store_that_never_answers_ends_in_the_servers_refusal() {
    let (roots, release) = roots_with_held_read(Duration::from_millis(50));
    let address = serve_tls(drop);
    let (attempts, result) = dial_retrying(&roots, &address).await;
    assert!(is_untrusted_issuer(&result.expect_err("refused")));
    assert_eq!(attempts, 1);
    let before = roots.progress();
    assert!(!roots.changed_since_blocking(before));

    // What it finds at last serves the dials after it.
    release.send(()).unwrap();
    while !roots.changed_since(before).await {}
    assert_eq!(dial_retrying(&roots, &address).await.0, 1);
}

#[tokio::test]
async fn a_read_that_panics_does_not_stop_later_ones() {
    let (roots, _) = roots(vec![|| panic!("the system's library failed"), || {
        Ok(certificates(PRIVATE_ROOT))
    }]);
    let address = serve_tls(drop);
    dial_retrying(&roots, &address)
        .await
        .1
        .expect_err("refused");
    dial_retrying(&roots, &address).await.1.expect("read again");
}

#[tokio::test]
async fn only_a_refusal_for_the_issuer_repeats_a_request() {
    let (roots, _) = roots(vec![|| Ok(certificates(PRIVATE_ROOT))]);
    // Another connection is refused while this request fails on its own.
    let mut attempts = 0;
    let request = || {
        attempts += 1;
        let _ = verify_private(&roots);
        std::future::ready(Err::<(), _>(io::Error::from(
            io::ErrorKind::ConnectionReset,
        )))
    };
    retry(&roots, request, |error, _| is_untrusted_issuer(error))
        .await
        .expect_err("reported");
    assert_eq!(
        attempts, 1,
        "a request that may have arrived is not repeated"
    );
}

#[tokio::test]
async fn a_dial_that_hides_the_refusal_is_repeated() {
    let (roots, _) = roots(vec![|| Ok(certificates(PRIVATE_ROOT))]);
    // The refused address came first, and a later one's error is reported.
    let dial = || std::future::ready(verify_private(&roots).map_err(|_| "network unreachable"));
    retry(&roots, dial, |_, refused| refused)
        .await
        .expect("trusted on the second dial");
}

#[test]
fn an_http_client_names_http_1_1_in_the_handshake() {
    assert_eq!(super::http_client_config().alpn_protocols, [b"http/1.1"]);
    assert_eq!(
        super::client_config().alpn_protocols,
        <[Vec<u8>; 0]>::default()
    );
}
