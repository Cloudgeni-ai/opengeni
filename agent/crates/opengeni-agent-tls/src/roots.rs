//! The shared roots, the verifier that uses them, and the reads that extend them.

use std::io;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError, RwLock};
use std::time::Duration;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::WebPkiServerVerifier;
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme};
use tokio::sync::Notify;

use crate::is_missing_root;

/// How long a refused dial waits for the store before it reports the refusal.
/// The read goes on, and what it finds serves later dials.
const STORE_WAIT: Duration = Duration::from_secs(20);

type Load = Box<dyn Fn() -> io::Result<Vec<CertificateDer<'static>>> + Send + Sync>;

/// The roots every connection of this process shares.
pub(crate) fn shared() -> &'static Arc<Roots> {
    static SHARED: OnceLock<Arc<Roots>> = OnceLock::new();
    SHARED.get_or_init(|| Roots::new(Box::new(rustls_native_certs::load_native_certs), STORE_WAIT))
}

/// What has happened to the roots so far. Two of them tell what happened between.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Progress {
    /// Servers refused because no trusted root vouches for them.
    refusals: u64,
    /// Reads that found other certificates than the one before.
    changes: u64,
    /// Whether a read is running.
    reading: bool,
}

/// The bundled roots together with those last read from the system's store.
pub(crate) struct Roots {
    provider: Arc<CryptoProvider>,
    load: Load,
    wait: Duration,
    current: RwLock<Trusted>,
    progress: Mutex<Progress>,
    read_ended: Condvar,
    read_ended_async: Notify,
}

/// One set of roots, and rustls's own verifier for it.
struct Trusted {
    system: Vec<CertificateDer<'static>>,
    verifier: Arc<WebPkiServerVerifier>,
}

impl Trusted {
    fn new(provider: &Arc<CryptoProvider>, system: Vec<CertificateDer<'static>>) -> Self {
        let mut roots = RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        roots.add_parsable_certificates(system.iter().cloned());
        let verifier =
            WebPkiServerVerifier::builder_with_provider(Arc::new(roots), Arc::clone(provider))
                .build()
                .expect("the bundled roots are never empty and no revocation list is given");
        Self { system, verifier }
    }
}

impl Roots {
    pub(crate) fn new(load: Load, wait: Duration) -> Arc<Self> {
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        Arc::new(Self {
            current: RwLock::new(Trusted::new(&provider, Vec::new())),
            provider,
            load,
            wait,
            progress: Mutex::default(),
            read_ended: Condvar::new(),
            read_ended_async: Notify::new(),
        })
    }

    pub(crate) fn server_verifier(self: &Arc<Self>) -> Arc<dyn ServerCertVerifier> {
        Arc::new(SharedVerifier(Arc::clone(self)))
    }

    pub(crate) fn client_config(self: &Arc<Self>) -> ClientConfig {
        ClientConfig::builder_with_provider(Arc::clone(&self.provider))
            .with_safe_default_protocol_versions()
            .expect("ring supports the default protocol versions")
            // Rustls names every verifier of one's own dangerous. This one leaves
            // each check to rustls's own, and only changes which roots it has.
            .dangerous()
            .with_custom_certificate_verifier(self.server_verifier())
            .with_no_client_auth()
    }

    pub(crate) fn progress(&self) -> Progress {
        *self.lock_progress()
    }

    pub(crate) fn refused_since(&self, before: Progress) -> bool {
        self.progress().refusals != before.refusals
    }

    /// Waits for the running read, if there is one, and tells whether the roots
    /// have changed since `before`.
    pub(crate) async fn changed_since(&self, before: Progress) -> bool {
        let ended = async {
            loop {
                // Registered before the look, so an end in between is not missed.
                let mut ended = std::pin::pin!(self.read_ended_async.notified());
                ended.as_mut().enable();
                if !self.progress().reading {
                    return;
                }
                ended.await;
            }
        };
        let _ = tokio::time::timeout(self.wait, ended).await;
        self.progress().changes != before.changes
    }

    /// [`Self::changed_since`] for a thread that may block.
    pub(crate) fn changed_since_blocking(&self, before: Progress) -> bool {
        let (progress, _) = self
            .read_ended
            .wait_timeout_while(self.lock_progress(), self.wait, |progress| progress.reading)
            .unwrap_or_else(PoisonError::into_inner);
        progress.changes != before.changes
    }

    /// Notes a refusal and has the store read, unless a read is already running.
    fn refused(self: &Arc<Self>) {
        {
            let mut progress = self.lock_progress();
            progress.refusals += 1;
            if progress.reading {
                return;
            }
            progress.reading = true;
        }
        // Ends the read however the thread ends, also when it can't start.
        let reading = Reading(Arc::clone(self));
        // A thread of its own: a read may outlast the runtime of a short command,
        // which must not wait for it.
        let started = std::thread::Builder::new()
            .name("system-roots".to_string())
            .spawn(move || reading.run());
        if let Err(error) = started {
            tracing::debug!(%error, "could not start reading the system's root certificates");
        }
    }

    fn verifier(&self) -> Arc<WebPkiServerVerifier> {
        let current = self.current.read().unwrap_or_else(PoisonError::into_inner);
        Arc::clone(&current.verifier)
    }

    fn lock_progress(&self) -> MutexGuard<'_, Progress> {
        self.progress.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// A running read of the system's store. Dropping it ends the read.
struct Reading(Arc<Roots>);

impl Reading {
    fn run(self) {
        let roots = &self.0;
        let mut system = match (roots.load)() {
            Ok(system) => system,
            Err(error) => {
                tracing::debug!(%error, "keeping the root certificates trusted so far");
                return;
            }
        };
        // Some stores have no order of their own.
        system.sort_unstable_by(|a, b| a.as_ref().cmp(b.as_ref()));
        let same = {
            let current = roots.current.read().unwrap_or_else(PoisonError::into_inner);
            current.system == system
        };
        if same {
            return;
        }
        // Fewer certificates replace more: a root may have been removed on purpose.
        let trusted = Trusted::new(&roots.provider, system);
        *roots
            .current
            .write()
            .unwrap_or_else(PoisonError::into_inner) = trusted;
        roots.lock_progress().changes += 1;
    }
}

impl Drop for Reading {
    fn drop(&mut self) {
        self.0.lock_progress().reading = false;
        self.0.read_ended.notify_all();
        self.0.read_ended_async.notify_waiters();
    }
}

/// Has rustls's own verifier check each server against the roots trusted at that
/// moment, so a client built earlier uses the ones read since.
struct SharedVerifier(Arc<Roots>);

impl std::fmt::Debug for SharedVerifier {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SharedVerifier").finish_non_exhaustive()
    }
}

impl ServerCertVerifier for SharedVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let verdict = self.0.verifier().verify_server_cert(
            end_entity,
            intermediates,
            server_name,
            ocsp_response,
            now,
        );
        if verdict.as_ref().is_err_and(is_missing_root) {
            self.0.refused();
        }
        verdict
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.0.verifier().verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.0.verifier().verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.verifier().supported_verify_schemes()
    }
}
