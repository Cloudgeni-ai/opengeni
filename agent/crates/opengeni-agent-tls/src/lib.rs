//! The one source of root certificates for every TLS connection the agent makes
//! to another machine: enrollment, the live connection, streams, updates,
//! Codemode and the GitHub gateway.
//!
//! A server is trusted when its certificate chains to a bundled Mozilla root or
//! to a root in the system's own store. Neither is enough alone. Windows adds
//! many public roots to its store only when its own verifier first meets them,
//! and a private root, such as a company's inspecting proxy, is only in the
//! system's store.
//!
//! Reading the store can take many seconds on macOS, so nothing waits for it
//! while the bundled roots are enough: the store is first read when a server is
//! refused because no trusted root vouches for it. The read runs on a thread of
//! its own, one at a time, and serves the whole process. Every later refusal of
//! that kind reads again, so a root added or renewed since is picked up without
//! a restart. If the store can't be read, the roots trusted so far stay.
//!
//! Dials go through [`retry_untrusted`], [`retry_untrusted_blocking`] or
//! [`redial_untrusted`], which wait for that read and try once more if it
//! changed the roots.

mod roots;
#[cfg(any(test, feature = "test-support"))]
pub mod testing;

use std::error::Error;
use std::future::Future;
use std::io;
use std::sync::Arc;

use rustls::{CertificateError, ClientConfig};

use roots::{shared, Roots};

/// A TLS configuration that trusts the shared roots, including those read later.
#[must_use]
pub fn client_config() -> ClientConfig {
    shared().client_config()
}

/// [`client_config`] for an HTTP/1.1 client: it names that protocol in the
/// handshake, as reqwest does with the configuration it builds itself.
#[must_use]
pub fn http_client_config() -> ClientConfig {
    let mut config = client_config();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    config
}

/// Runs `attempt`. If its server was refused for an untrusted issuer, waits
/// until the system's store has been read and, if that changed the roots, runs
/// it once more.
///
/// Safe for requests that must not be sent twice: the refused server got nothing
/// but a handshake. A client that follows redirects may send its request again
/// to a server that had answered it with one.
///
/// # Errors
///
/// The error of the last attempt.
pub async fn retry_untrusted<T, E, F>(attempt: impl FnMut() -> F) -> Result<T, E>
where
    E: Error + 'static,
    F: Future<Output = Result<T, E>>,
{
    retry(shared(), attempt, |error, _| is_untrusted_issuer(error)).await
}

/// [`retry_untrusted`] for a dial that may be repeated whatever it failed on. It
/// also covers a dial that tries several addresses and reports only the last
/// one's error.
///
/// # Errors
///
/// The error of the last attempt.
pub async fn redial_untrusted<T, E, F>(attempt: impl FnMut() -> F) -> Result<T, E>
where
    F: Future<Output = Result<T, E>>,
{
    retry(shared(), attempt, |_, refused| refused).await
}

/// [`retry_untrusted`] for a blocking client. Never call it on an async thread.
///
/// # Errors
///
/// The error of the last attempt.
pub fn retry_untrusted_blocking<T, E>(mut attempt: impl FnMut() -> Result<T, E>) -> Result<T, E>
where
    E: Error + 'static,
{
    let roots = shared();
    let before = roots.progress();
    match attempt() {
        Err(error) if is_untrusted_issuer(&error) && roots.changed_since_blocking(before) => {
            attempt()
        }
        result => result,
    }
}

async fn retry<T, E, F>(
    roots: &Arc<Roots>,
    mut attempt: impl FnMut() -> F,
    may_retry: impl Fn(&E, bool) -> bool,
) -> Result<T, E>
where
    F: Future<Output = Result<T, E>>,
{
    let before = roots.progress();
    let result = attempt().await;
    let retry = match &result {
        Ok(_) => false,
        Err(error) => may_retry(error, roots.refused_since(before)),
    };
    if retry && roots.changed_since(before).await {
        return attempt().await;
    }
    result
}

/// Whether no trusted root vouches for the server's certificate.
fn is_untrusted_issuer(error: &(dyn Error + 'static)) -> bool {
    let mut next = Some(error);
    while let Some(error) = next {
        if let Some(error) = error.downcast_ref::<rustls::Error>() {
            return is_missing_root(error);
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

/// Whether a root missing from the last read explains the refusal. A root renewed
/// under the same name gives one of the signature errors: the old one matches by
/// name, but its key didn't sign the chain.
fn is_missing_root(error: &rustls::Error) -> bool {
    matches!(
        error,
        rustls::Error::InvalidCertificate(
            CertificateError::UnknownIssuer
                | CertificateError::BadSignature
                | CertificateError::UnsupportedSignatureAlgorithmForPublicKeyContext { .. }
        )
    )
}

#[cfg(test)]
mod tests;
