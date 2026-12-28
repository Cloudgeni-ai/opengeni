//! Keeping the gateway pass current while the command runs.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::{usable_pass, ProxyState};

/// The gateway route that trades a current pass for a fresh one
/// (`apps/api/src/routes/personal-github-gateway.ts`).
pub(super) const RENEWAL_ROUTE: &str = "/v1/github/personal/gateway/pass";

/// When the proxy renews the command's pass.
#[derive(Clone, Copy)]
pub(super) struct RenewTimes {
    /// The first renewal, after the command starts.
    pub(super) first: Duration,
    /// The shortest wait between renewals, and the wait after one that
    /// failed or was refused (the gateway was unreachable, busy or briefly
    /// unable to check the pass).
    pub(super) min: Duration,
    /// The longest the pass a command starts with lasts: a refused renewal
    /// is tried again until then.
    pub(super) lifetime: Duration,
}

impl RenewTimes {
    /// A command's pass has at least two minutes left when it starts.
    pub(super) const DEFAULT: Self = Self {
        first: Duration::from_secs(60),
        min: Duration::from_secs(15),
        lifetime: Duration::from_secs(300),
    };
}

/// A renewed pass is renewed again this long before it expires.
pub(super) const RENEW_LEAD: Duration = Duration::from_secs(120);

/// The longest a renewal request may take.
pub(super) const RENEW_TIMEOUT: Duration = Duration::from_secs(30);

/// The largest renewal answer read; real ones are under a kilobyte.
pub(super) const MAX_RENEWAL_BYTES: usize = 64 * 1024;

/// What one renewal came to.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Renewal {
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
pub(super) async fn keep_pass_current(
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
pub(super) async fn renew_pass(state: &ProxyState, base: &str, pass: &Mutex<String>) -> Renewal {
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
        let mut response = opengeni_agent_tls::retry_untrusted(|| {
            client
                .post(format!("{base}{RENEWAL_ROUTE}"))
                .header(reqwest::header::AUTHORIZATION, format!("Bearer {current}"))
                .header(reqwest::header::CONTENT_LENGTH, "0")
                .send()
        })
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
