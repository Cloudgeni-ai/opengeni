// Copyright 2020-2022 The NATS Authors
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

use crate::connector::ConnectorOptions;
use crate::rustls::pki_types::{CertificateDer, PrivateKeyDer};
use crate::tls;
use rustls_pki_types::pem::PemObject;
use std::io::{self, BufReader, ErrorKind};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{PoisonError, RwLock};
use tokio_rustls::rustls::{self, ClientConfig, RootCertStore};

/// Loads client certificates from a `.pem` file.
/// If the pem file is found, but does not contain any certificates, it will return
/// empty set of Certificates, not error.
/// Can be used to parse only client certificates from .pem file containing both client key and certs.
pub(crate) async fn load_certs(path: PathBuf) -> io::Result<Vec<CertificateDer<'static>>> {
    tokio::task::spawn_blocking(move || {
        let file = std::fs::File::open(path)?;
        let reader = BufReader::new(file);
        CertificateDer::pem_reader_iter(reader)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| {
                io::Error::new(
                    ErrorKind::InvalidData,
                    format!("could not load certificates: {}", e),
                )
            })
    })
    .await?
}

/// Loads client key from a `.pem` file.
/// Can be used to parse only client key from .pem file containing both client key and certs.
pub(crate) async fn load_key(path: PathBuf) -> io::Result<PrivateKeyDer<'static>> {
    tokio::task::spawn_blocking(move || {
        let file = std::fs::File::open(path)?;
        let mut reader = BufReader::new(file);
        PrivateKeyDer::from_pem_reader(&mut reader).map_err(|e| {
            io::Error::new(
                ErrorKind::InvalidData,
                format!("could not load private key: {}", e),
            )
        })
    })
    .await?
}

/// The certificates read from the platform's own trust store.
struct PlatformRoots {
    certs: RwLock<Option<Vec<CertificateDer<'static>>>>,
    refreshing: AtomicBool,
}

static PLATFORM_ROOTS: PlatformRoots = PlatformRoots::new();

impl PlatformRoots {
    const fn new() -> Self {
        Self {
            certs: RwLock::new(None),
            refreshing: AtomicBool::new(false),
        }
    }

    fn cached(&self) -> Option<Vec<CertificateDer<'static>>> {
        self.certs
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Returns the platform's certificates, reading its store only until one
    /// read succeeds.
    ///
    /// Every dial used to read the store again. On macOS that is a synchronous
    /// trust-settings query that can block for many seconds and then fail
    /// transiently, which turned a routine credential rotation into a long
    /// outage and stalled the async worker running it. The read now runs on the
    /// blocking pool, and its successful result serves every later dial. A
    /// failure is not cached, so the next dial reads the store again.
    async fn get<F>(&'static self, load: F) -> io::Result<Vec<CertificateDer<'static>>>
    where
        F: FnOnce() -> io::Result<Vec<CertificateDer<'static>>> + Send + 'static,
    {
        if let Some(certs) = self.cached() {
            return Ok(certs);
        }
        self.read(load).await
    }

    async fn read<F>(&'static self, load: F) -> io::Result<Vec<CertificateDer<'static>>>
    where
        F: FnOnce() -> io::Result<Vec<CertificateDer<'static>>> + Send + 'static,
    {
        // Stored inside the closure, so a dial that gives up waiting doesn't
        // throw away what a slow read returns.
        tokio::task::spawn_blocking(move || {
            let certs = load()?;
            *self.certs.write().unwrap_or_else(PoisonError::into_inner) = Some(certs.clone());
            Ok(certs)
        })
        .await
        .map_err(io::Error::other)?
        .map_err(|err: io::Error| io::Error::other(format!("could not load platform certs: {err}")))
    }

    /// Reads the store again in the background, one read at a time. Dials keep
    /// using the certificates already read until it succeeds, so none waits.
    ///
    /// Returns the running read, or `None` when there is nothing to do: another
    /// one is running, or no read has succeeded and the next dial reads anyway.
    fn refresh<F>(&'static self, load: F) -> Option<tokio::task::JoinHandle<()>>
    where
        F: FnOnce() -> io::Result<Vec<CertificateDer<'static>>> + Send + 'static,
    {
        if self.cached().is_none() || self.refreshing.swap(true, Ordering::AcqRel) {
            return None;
        }
        Some(tokio::spawn(async move {
            if let Err(err) = self.read(load).await {
                tracing::debug!(error = %err, "keeping the platform certificates read earlier");
            }
            self.refreshing.store(false, Ordering::Release);
        }))
    }
}

/// The roots a server may chain to when the caller names none: the bundled
/// Mozilla roots together with the platform's own.
///
/// Neither is enough alone. Windows adds many public roots to its store only
/// when its own verifier first meets them, so on a new installation the store
/// lacks roots that public servers use. A private root, such as a company's
/// inspecting proxy, is only in the platform's store.
async fn default_roots<F>(platform: &'static PlatformRoots, load: F) -> RootCertStore
where
    F: FnOnce() -> io::Result<Vec<CertificateDer<'static>>> + Send + 'static,
{
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    match platform.get(load).await {
        Ok(certs) => {
            roots.add_parsable_certificates(certs);
        }
        // Trusting fewer roots can only refuse more servers.
        Err(err) => {
            tracing::warn!(error = %err, "dialing with the bundled root certificates only");
        }
    }
    roots
}

/// After a dial failed in a way that a root missing from the last read explains,
/// reads the platform's store again: the root may have been added or replaced
/// since. Other failures, and callers that name their own roots, never
/// cause a read.
pub(crate) fn refresh_roots_after(
    options: &ConnectorOptions,
    error: &(dyn std::error::Error + 'static),
) {
    if options.tls_client_config.is_none()
        && options.certificates.is_empty()
        && is_untrusted_issuer(error)
    {
        PLATFORM_ROOTS.refresh(rustls_native_certs::load_native_certs);
    }
}

/// Whether no trusted root vouches for the server's certificate. A root renewed
/// under the same name gives one of the signature errors: the old one matches by
/// name, but its key didn't sign the chain.
pub(crate) fn is_untrusted_issuer(error: &(dyn std::error::Error + 'static)) -> bool {
    let mut next = Some(error);
    while let Some(error) = next {
        if let Some(rustls::Error::InvalidCertificate(reason)) = error.downcast_ref() {
            return matches!(
                reason,
                rustls::CertificateError::UnknownIssuer
                    | rustls::CertificateError::BadSignature
                    | rustls::CertificateError::UnsupportedSignatureAlgorithmForPublicKeyContext { .. }
            );
        }
        // The `source` of an `io::Error` skips the error it wraps.
        next = match error
            .downcast_ref::<io::Error>()
            .and_then(io::Error::get_ref)
        {
            Some(inner) => Some(inner),
            None => error.source(),
        };
    }
    false
}

pub(crate) async fn config_tls(options: &ConnectorOptions) -> io::Result<ClientConfig> {
    // A caller-provided ClientConfig carries its own roots.
    if let Some(config) = &options.tls_client_config {
        return Ok(config.to_owned());
    }
    // The default roots apply only if the user did not specify any.
    let mut root_store = if options.certificates.is_empty() {
        default_roots(&PLATFORM_ROOTS, rustls_native_certs::load_native_certs).await
    } else {
        RootCertStore::empty()
    };

    // use provided ClientConfig or built it from options.
    let tls_config = {
        {
            // Include user-provided certificates.
            for cafile in &options.certificates {
                let trust_anchors = load_certs(cafile.to_owned())
                    .await?
                    .into_iter()
                    .map(|cert| {
                        rustls_webpki::anchor_from_trusted_cert(&cert).map(|ta| ta.to_owned())
                    })
                    .collect::<Result<Vec<_>, rustls_webpki::Error>>()
                    .map_err(|err| {
                        io::Error::new(
                            ErrorKind::InvalidInput,
                            format!("could not load certs: {err}"),
                        )
                    })?;
                root_store.extend(trust_anchors);
            }
            let builder = ClientConfig::builder().with_root_certificates(root_store);
            if let Some(cert) = options.client_cert.clone() {
                if let Some(key) = options.client_key.clone() {
                    let key = tls::load_key(key).await?;
                    let cert = tls::load_certs(cert).await?;
                    builder
                        .with_client_auth_cert(cert, key)
                        .map_err(|_| io::Error::other("could not add certificate or key"))
                } else {
                    Err(io::Error::other("found certificate, but no key"))
                }
            } else {
                // if there are no client certs provided, connect with just TLS.
                Ok(builder.with_no_client_auth())
            }
        }
    }?;
    Ok(tls_config)
}

#[cfg(test)]
mod platform_certs_tests {
    use super::*;
    use rustls::client::danger::ServerCertVerifier;
    use rustls::pki_types::{ServerName, UnixTime};
    use std::sync::atomic::AtomicUsize;
    use std::sync::Arc;
    use std::time::Duration;

    /// The chain a public site sent on 26 December 2026: a leaf, `WE1`, and
    /// `GTS Root R4` cross-signed by `GlobalSign Root CA`.
    const PUBLIC_CHAIN: &[u8] = include_bytes!("../tests/configs/certs/public-chain.pem");
    const PUBLIC_CHAIN_NAME: &str = "cloudflare.com";
    const PUBLIC_CHAIN_VALID_AT: Duration = Duration::from_secs(1_798_243_200);
    const PRIVATE_CA: &[u8] = include_bytes!("../tests/configs/certs/ip-ca.pem");
    /// The private CA's name with another key, of the same and of another type.
    const SAME_NAME_RSA_CA: &[u8] = include_bytes!("../tests/configs/certs/ip-ca-rsa-key.pem");
    const SAME_NAME_EC_CA: &[u8] = include_bytes!("../tests/configs/certs/ip-ca-ec-key.pem");
    const PRIVATE_LEAF: &[u8] = include_bytes!("../tests/configs/certs/ip-cert.pem");

    fn anchor(byte: u8) -> CertificateDer<'static> {
        CertificateDer::from(vec![byte; 4])
    }

    fn certs(pem: &[u8]) -> Vec<CertificateDer<'static>> {
        CertificateDer::pem_slice_iter(pem)
            .collect::<Result<_, _>>()
            .expect("certificates")
    }

    fn verify(
        roots: RootCertStore,
        chain: &[CertificateDer<'static>],
        name: &'static str,
        at: UnixTime,
    ) -> Result<(), rustls::Error> {
        rustls::client::WebPkiServerVerifier::builder(Arc::new(roots))
            .build()
            .expect("verifier")
            .verify_server_cert(
                &chain[0],
                &chain[1..],
                &ServerName::try_from(name).expect("server name"),
                &[],
                at,
            )
            .map(|_| ())
    }

    fn verify_public(roots: RootCertStore) -> Result<(), rustls::Error> {
        verify(
            roots,
            &certs(PUBLIC_CHAIN),
            PUBLIC_CHAIN_NAME,
            UnixTime::since_unix_epoch(PUBLIC_CHAIN_VALID_AT),
        )
    }

    fn verify_private(roots: RootCertStore) -> Result<(), rustls::Error> {
        verify(roots, &certs(PRIVATE_LEAF), "localhost", UnixTime::now())
    }

    #[tokio::test]
    async fn a_public_chain_is_trusted_when_the_platform_store_lacks_its_root() {
        static EMPTY: PlatformRoots = PlatformRoots::new();
        static UNREADABLE: PlatformRoots = PlatformRoots::new();

        // What a platform store without the root gave before: a refusal.
        let mut platform_only = RootCertStore::empty();
        platform_only.add_parsable_certificates(certs(PRIVATE_CA));
        let refused = verify_public(platform_only).expect_err("no root for it");
        assert!(is_untrusted_issuer(&refused));

        verify_public(default_roots(&EMPTY, || Ok(Vec::new())).await).expect("bundled root");
        verify_public(default_roots(&UNREADABLE, || Err(io::Error::other("I/O error"))).await)
            .expect("bundled root although the store can't be read");
        assert!(
            UNREADABLE.cached().is_none(),
            "the failed read is not cached"
        );
    }

    #[tokio::test]
    async fn a_private_chain_is_trusted_only_when_the_platform_store_has_its_root() {
        static WITH: PlatformRoots = PlatformRoots::new();
        static WITHOUT: PlatformRoots = PlatformRoots::new();

        verify_private(default_roots(&WITH, || Ok(certs(PRIVATE_CA))).await)
            .expect("root in the platform store");
        let refused = verify_private(default_roots(&WITHOUT, || Ok(Vec::new())).await)
            .expect_err("nobody trusts this root");
        assert!(is_untrusted_issuer(&refused));
    }

    #[tokio::test]
    async fn a_root_renewed_under_the_same_name_is_picked_up_after_a_refusal() {
        static RSA: PlatformRoots = PlatformRoots::new();
        static EC: PlatformRoots = PlatformRoots::new();

        for (roots, old) in [(&RSA, SAME_NAME_RSA_CA), (&EC, SAME_NAME_EC_CA)] {
            let refused = verify_private(default_roots(roots, || Ok(certs(old))).await)
                .expect_err("another key signed the chain");
            assert!(is_untrusted_issuer(&refused), "{refused:?}");

            roots
                .refresh(|| Ok(certs(PRIVATE_CA)))
                .expect("a read starts")
                .await
                .expect("joined");
            verify_private(
                default_roots(roots, || Err(io::Error::other("not read by a dial"))).await,
            )
            .expect("the renewed root is trusted");
        }
    }

    #[tokio::test]
    async fn a_root_added_while_running_is_picked_up_after_a_refusal() {
        static ROOTS: PlatformRoots = PlatformRoots::new();

        assert!(
            ROOTS.refresh(|| Ok(vec![anchor(9)])).is_none(),
            "the first dial reads the store itself"
        );
        verify_private(default_roots(&ROOTS, || Ok(Vec::new())).await).expect_err("not added yet");

        // One read at a time, and a failed one keeps the earlier certificates.
        let (release, released) = std::sync::mpsc::channel::<()>();
        let failing = ROOTS
            .refresh(move || {
                released.recv().expect("released");
                Err(io::Error::other("I/O error"))
            })
            .expect("a read starts");
        assert!(ROOTS.refresh(|| Ok(vec![anchor(9)])).is_none());
        assert_eq!(ROOTS.cached(), Some(Vec::new()), "dials don't wait for it");
        release.send(()).expect("still reading");
        failing.await.expect("joined");
        assert_eq!(ROOTS.cached(), Some(Vec::new()));

        ROOTS
            .refresh(|| Ok(certs(PRIVATE_CA)))
            .expect("the next refusal reads again")
            .await
            .expect("joined");
        verify_private(default_roots(&ROOTS, || Err(io::Error::other("not read by a dial"))).await)
            .expect("the added root is trusted");
    }

    #[tokio::test]
    async fn platform_certs_are_read_once_and_reused_after_the_first_success() {
        static ROOTS: PlatformRoots = PlatformRoots::new();
        static READS: AtomicUsize = AtomicUsize::new(0);

        let failed = ROOTS
            .get(|| {
                READS.fetch_add(1, Ordering::SeqCst);
                Err(io::Error::other("I/O error"))
            })
            .await
            .expect_err("a failed read is reported");
        assert!(failed.to_string().contains("could not load platform certs"));

        let first = ROOTS
            .get(|| {
                READS.fetch_add(1, Ordering::SeqCst);
                Ok(vec![anchor(1)])
            })
            .await
            .expect("a later read succeeds because the failure was not cached");
        assert_eq!(first, vec![anchor(1)]);

        for _ in 0..3 {
            let again = ROOTS
                .get(|| {
                    READS.fetch_add(1, Ordering::SeqCst);
                    Err(io::Error::other("the platform store is not read again"))
                })
                .await
                .expect("later dials reuse the loaded anchors");
            assert_eq!(again, vec![anchor(1)]);
        }
        assert_eq!(READS.load(Ordering::SeqCst), 2);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_slow_platform_read_does_not_block_the_async_runtime() {
        static ROOTS: PlatformRoots = PlatformRoots::new();
        let (release, released) = std::sync::mpsc::channel::<()>();
        // If the read ran on the runtime's only thread, nothing below could run
        // until this watchdog released it, and the elapsed-time check fails.
        let watchdog = release.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(5));
            let _ = watchdog.send(());
        });
        let started = std::time::Instant::now();

        let read = tokio::spawn(ROOTS.get(move || {
            released.recv().expect("released");
            Ok(vec![anchor(2)])
        }));
        tokio::task::yield_now().await;
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "the runtime stalled while the platform store was read"
        );
        let _ = release.send(());
        assert_eq!(read.await.expect("joined").expect("read"), vec![anchor(2)]);
    }
}
