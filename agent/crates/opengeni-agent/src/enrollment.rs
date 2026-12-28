//! Device-flow enrollment client (OAuth 2.0 device authorization, RFC 8628).
//!
//! This is the **single module that owns the enrollment HTTP wire shape** — the
//! reconciliation seam with the deployed M5 control-plane device-flow routes
//! (`apps/api/src/routes/enrollments.ts` + `apps/api/src/sandbox/enrollment.ts`).
//! The HTTP request/response structs ([`wire`]) are isolated here and match the
//! API's `@opengeni/contracts` Zod shapes EXACTLY: camelCase JSON keys, the
//! `/v1/...` paths, and the STRING poll-state enum the API returns. The structs
//! convert to/from the proto [`EnrollmentCredentials`](opengeni_agent_proto::v1::EnrollmentCredentials)
//! at their edges so the rest of the agent only ever sees proto types.
//!
//! ## Flow
//!
//! 1. The agent loads its durable ed25519 install keypair from disk, generating
//!    it only once when absent; the FULL public key (base64) is the `publicKey`
//!    the enrollment binds to (non-transferable).
//! 2. `POST /v1/enrollments/device/start` with `{ workspaceId, publicKey, os, arch,
//!    machineName?, canOfferDisplay, requestsScreenControl }` (camelCase) → a
//!    `userCode` + `verificationUri` the human visits to consent + authorize.
//! 3. The agent prints the code/URL and polls `POST /v1/enrollments/device/poll`
//!    with `{ deviceCode }` until the state is `authorized` (carrying
//!    [`EnrollmentCredentials`]), `denied`, `expired`, or `disabled`, honoring the
//!    server's poll interval (the API rate-limits via HTTP 429, not `slow_down`).
//! 4. The caller wraps the returned credentials in the deployment-aware local
//!    connection identity and persists them owner-only (see
//!    [`crate::config::save_connection`]).

use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::Engine as _;
use ed25519_dalek::Signer as _;
use ed25519_dalek::SigningKey;
use opengeni_agent_proto::v1::{Arch, EnrollmentCredentials, Os};
use rand::rngs::OsRng;
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// How long one enrollment request may take.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// How long polling outlasts failures when the server did not say when its code
/// expires.
const UNKNOWN_EXPIRY: Duration = Duration::from_secs(10 * 60);

/// Attempts at the proof that follows an approval.
const PROOF_ATTEMPTS: u32 = 4;
const PROOF_RETRY_DELAY: Duration = Duration::from_secs(2);

/// The endpoint paths, appended to the configured API base URL. Kept as
/// constants beside the wire structs so a path rename is also a one-file change.
const START_PATH: &str = "/v1/enrollments/device/start";
const POLL_PATH: &str = "/v1/enrollments/device/poll";
/// The non-interactive token-exchange endpoint (headless / fleet enroll). The
/// caller-held enroll token IS the grant — there is no human approve step — so
/// this exchanges it directly for the SAME credential shape the `poll` authorized
/// branch returns (spec §A2.3).
const EXCHANGE_PATH: &str = "/v1/enrollments/token/exchange";

/// `uninstall --purge` removes the machine it runs on from one deployment.
const REMOVE_PATH: &str = "/v1/enrollments/remove";
/// The durable machine-identity seed file inside the config dir. This is separate
/// from the per-workspace connection documents: refreshing one workspace's
/// credentials must not rotate the machine's ed25519 identity.
const INSTALL_IDENTITY_FILE: &str = "machine-identity.ed25519";
/// The serialized length of an ed25519 signing seed.
const INSTALL_IDENTITY_SEED_LEN: usize = 32;

/// What the user offered at install time, sent in the start request so the
/// consent page can present the right toggles.
#[derive(Debug, Clone, Copy)]
pub struct EnrollmentOffer {
    /// The host OS family.
    pub os: Os,
    /// The host CPU architecture.
    pub arch: Arch,
    /// Whether this machine can offer a graphical display (the API's
    /// `canOfferDisplay`; drives the screen-control consent toggle on the page).
    pub offers_display: bool,
    /// Whether the agent requests screen control / computer-use (the API's
    /// `requestsScreenControl`). The user's `allowScreenControl` at approve is the
    /// AUTHORITATIVE consent; this is only the agent's request. Default false.
    pub requests_screen_control: bool,
}

/// Inputs to a device-flow enrollment.
#[derive(Debug, Clone)]
pub struct EnrollmentRequest {
    /// The control-plane API base URL (e.g. `https://app.opengeni.ai`).
    pub api_base_url: String,
    /// The workspace (UUID) this machine enrolls into. REQUIRED by the API's
    /// device/start: the user who approves must hold a grant in THIS workspace, and
    /// that binding is what makes the (user-unauthenticated) start safe.
    pub workspace_id: String,
    /// A human-friendly machine name (hostname by default).
    pub machine_name: String,
    /// The OS/arch/display offer.
    pub offer: EnrollmentOffer,
}

/// Errors raised during enrollment.
#[derive(Debug, Error)]
pub enum EnrollmentError {
    /// The deployment cannot verify a proof from the machine's current clock.
    #[error("machine clock differs from the deployment; correct it before credential renewal")]
    ClockSkew,
    /// The authoritative deployment explicitly rejected this credential grant.
    #[error("enrollment requires an explicit reconnect")]
    ReconnectRequired,
    /// The HTTP client could not be built or a request failed at the transport
    /// level (DNS, TLS, connection).
    #[error("enrollment transport error: {0}")]
    Transport(#[from] reqwest::Error),
    /// The server returned a non-success status for an enrollment request.
    #[error("enrollment endpoint {path} returned HTTP {status}: {body}")]
    Status {
        /// The endpoint path that failed.
        path: String,
        /// The HTTP status code.
        status: u16,
        /// The (truncated) response body for diagnosis.
        body: String,
    },
    /// The user explicitly denied the enrollment at the verification page.
    #[error("enrollment denied by the user")]
    Denied,
    /// The device code expired before the user authorized.
    #[error("enrollment expired before authorization (the user did not complete the flow)")]
    Expired,
    /// The server reported AUTHORIZED but omitted the credentials.
    #[error("server reported authorized but returned no credentials")]
    MissingCredentials,
    /// The credential plane is disabled for this deployment (the API returns the
    /// `disabled` state when it has no signing secret to mint a bearer) — the agent
    /// cannot complete enrollment until the deployment provisions it.
    #[error("the control plane's credential issuance is disabled for this deployment")]
    Disabled,
}

impl EnrollmentError {
    /// Whether the same request may succeed shortly: the network dropped it, or
    /// the server was busy, restarting or limiting requests.
    fn passing(&self) -> bool {
        match self {
            Self::Transport(error) => !error.is_builder(),
            Self::Status { status, .. } => matches!(status, 408 | 429 | 500..=599),
            _ => false,
        }
    }
}

/// Errors raised while loading or persisting the durable install identity.
#[derive(Debug, Error)]
pub enum InstallIdentityError {
    /// A filesystem operation on the config dir/file failed.
    #[error("install identity io error at {path}: {source}")]
    Io {
        /// The path the failing operation touched.
        path: PathBuf,
        /// The underlying IO error.
        source: std::io::Error,
    },
    /// The persisted key file was present but was not a 32-byte ed25519 seed.
    #[error("malformed install identity at {path}: expected 32 bytes, got {len}")]
    Malformed {
        /// The key file path.
        path: PathBuf,
        /// The number of bytes found on disk.
        len: usize,
    },
}

impl InstallIdentityError {
    fn io(path: impl Into<PathBuf>, source: std::io::Error) -> Self {
        Self::Io {
            path: path.into(),
            source,
        }
    }
}

/// A consent-printable summary the caller shows the human before polling.
#[derive(Debug, Clone)]
pub struct PendingAuthorization {
    /// The short code the user types at the verification URL.
    pub user_code: String,
    /// Where the user goes to authorize.
    pub verification_uri: String,
    /// A pre-filled convenience URL embedding the code.
    pub verification_uri_complete: String,
}

/// An ed25519 install identity. The private key never leaves the machine; its
/// full public key (base64) is sent to the control plane as the enrollment
/// `publicKey` — the machine identity the enrollment binds to.
pub struct InstallIdentity {
    signing_key: SigningKey,
}

impl InstallIdentity {
    /// Renewal never creates a replacement identity for an existing grant.
    pub(crate) fn load_existing(config_dir: &Path) -> Result<Self, InstallIdentityError> {
        let path = config_dir.join(INSTALL_IDENTITY_FILE);
        let bytes = std::fs::read(&path).map_err(|e| InstallIdentityError::io(&path, e))?;
        Self::from_seed_bytes(&path, &bytes)
    }
    /// Generates a fresh ed25519 install keypair from the OS CSPRNG.
    #[must_use]
    pub fn generate() -> Self {
        Self {
            signing_key: SigningKey::generate(&mut OsRng),
        }
    }

    /// Loads the durable machine identity from `config_dir`, or generates and
    /// persists it if this is the first enrollment on the machine.
    ///
    /// The stored bytes are the 32-byte ed25519 signing seed, written to
    /// `machine-identity.ed25519` with owner-only permissions on Unix. This file
    /// is separate from the enrollment credentials so `enroll --force` can refresh
    /// workspace grants without changing the machine public key.
    ///
    /// # Errors
    ///
    /// Returns [`InstallIdentityError`] when the key file cannot be read/written
    /// or is malformed.
    pub fn load_or_generate(config_dir: &Path) -> Result<Self, InstallIdentityError> {
        let path = config_dir.join(INSTALL_IDENTITY_FILE);
        match std::fs::read(&path) {
            Ok(bytes) => Self::from_seed_bytes(&path, &bytes),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir_all(config_dir)
                    .map_err(|source| InstallIdentityError::io(config_dir, source))?;
                let generated = Self::generate();
                match create_identity_file(&path, &generated.signing_key.to_bytes()) {
                    Ok(()) => Ok(generated),
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                        let bytes = std::fs::read(&path)
                            .map_err(|source| InstallIdentityError::io(&path, source))?;
                        Self::from_seed_bytes(&path, &bytes)
                    }
                    Err(e) => Err(InstallIdentityError::io(&path, e)),
                }
            }
            Err(e) => Err(InstallIdentityError::io(path, e)),
        }
    }

    fn from_seed_bytes(path: &Path, bytes: &[u8]) -> Result<Self, InstallIdentityError> {
        let seed: [u8; INSTALL_IDENTITY_SEED_LEN] =
            bytes
                .try_into()
                .map_err(|_| InstallIdentityError::Malformed {
                    path: path.to_path_buf(),
                    len: bytes.len(),
                })?;
        Ok(Self {
            signing_key: SigningKey::from_bytes(&seed),
        })
    }

    /// The base64 (standard, no-pad) encoding of the FULL 32-byte ed25519 public
    /// key — the `publicKey` the API's device/start binds the enrollment to. This
    /// is the complete public key (not a hash/fingerprint of it).
    #[must_use]
    pub fn public_key_base64(&self) -> String {
        base64::engine::general_purpose::STANDARD_NO_PAD
            .encode(self.signing_key.verifying_key().to_bytes())
    }

    /// Signs a challenge with the install private key (base64-encoded), for
    /// proof-of-possession during renewal of an existing approved enrollment.
    #[must_use]
    pub fn sign_base64(&self, challenge: &[u8]) -> String {
        let sig = self.signing_key.sign(challenge);
        base64::engine::general_purpose::STANDARD_NO_PAD.encode(sig.to_bytes())
    }
}

/// The envelope expiry is only a scheduling hint; the server validates its MAC
/// and the install signature. Missing/malformed local tokens are not authority.
pub(crate) fn renewal_due(bearer: &str, now: u64) -> bool {
    bearer_expiry(bearer).is_some_and(|expiry| expiry <= now.saturating_add(7 * 24 * 3600))
}

fn bearer_expiry(bearer: &str) -> Option<u64> {
    let (payload, _) = bearer.strip_prefix("oge_")?.split_once('.')?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload)
        .ok()?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    value.get("exp")?.as_u64()
}

/// Local renewal detection only, never authentication: all claims except expiry
/// must stay identical. Unknown/malformed envelopes take the full reconnect path.
pub(crate) fn same_bearer_authority(previous: &str, next: &str) -> bool {
    fn authority(bearer: &str) -> Option<serde_json::Value> {
        let (payload, _) = bearer.strip_prefix("oge_")?.split_once('.')?;
        let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(payload)
            .ok()?;
        let mut value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
        let claims = value.as_object_mut()?;
        claims.get("credentialGeneration")?.as_u64()?;
        claims.remove("exp")?.as_u64()?;
        Some(value)
    }
    match (authority(previous), authority(next)) {
        (Some(previous), Some(next)) => previous == next,
        _ => false,
    }
}

/// The deployment's correlation id for a failed request, so the failure can be
/// matched to its server log entry. Only a plain token is accepted, so a server
/// cannot place arbitrary text in the machine's log.
fn correlation_id(response: &reqwest::Response) -> Option<String> {
    let value = response
        .headers()
        .get("x-opengeni-correlation-id")?
        .to_str()
        .ok()?;
    (!value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'))
    .then(|| value.to_owned())
}

/// A client builder for the control plane, trusting the agent's shared roots.
fn http_client() -> reqwest::ClientBuilder {
    reqwest::Client::builder().use_preconfigured_tls(opengeni_agent_tls::http_client_config())
}

/// Refresh only this approved enrollment. The install key proves possession even
/// when the machine was offline longer than the transport credential lifetime.
pub(crate) async fn renew_connection(
    connection: &crate::config::StoredConnection,
    identity: &InstallIdentity,
    now: u64,
) -> Result<crate::config::StoredConnection, EnrollmentError> {
    let bearer = &connection.credentials.nats_bearer;
    let proof = format!("opengeni:enrollment-renew:v1\n{now}\n{bearer}");
    let client = http_client()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let url = join_url(&connection.api_url, "/v1/enrollments/renew");
    let body = serde_json::json!({
        "bearer": bearer, "signedAt": now,
        "signature": identity.sign_base64(proof.as_bytes()),
    });
    let mut response =
        opengeni_agent_tls::retry_untrusted(|| client.post(&url).json(&body).send()).await?;
    // Do not include an untrusted response body (potential credential echo) in logs.
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let correlation = correlation_id(&response);
        // Older servers' generic 401 also covers clock skew and configuration
        // outages. Only the new closed code is a definitive terminal decision.
        if status == 401 {
            let mut body = Vec::new();
            while let Some(chunk) = response.chunk().await? {
                if body.len() + chunk.len() > 4096 {
                    body.clear();
                    break;
                }
                body.extend_from_slice(&chunk);
            }
            match serde_json::from_slice::<serde_json::Value>(&body)
                .ok()
                .and_then(|value| {
                    value
                        .get("code")
                        .and_then(|code| code.as_str())
                        .map(str::to_owned)
                })
                .as_deref()
            {
                Some("enrollment_reconnect_required") => {
                    return Err(EnrollmentError::ReconnectRequired)
                }
                Some("enrollment_clock_skew") => return Err(EnrollmentError::ClockSkew),
                _ => {}
            }
        }
        return Err(EnrollmentError::Status {
            path: "/v1/enrollments/renew".into(),
            status,
            body: match correlation {
                Some(id) => format!("credential renewal unavailable (correlation id {id})"),
                None => "credential renewal unavailable".into(),
            },
        });
    }
    let wire = response.json::<wire::ExchangeResponse>().await?;
    let mut credentials = crate::config::StoredCredentials::from_proto(
        wire.credentials.into_proto(),
        connection.credentials.update_channel.clone(),
    );
    if credentials.agent_id != connection.credentials.agent_id
        || credentials.workspace_id != connection.credentials.workspace_id
        || bearer_expiry(&credentials.nats_bearer)
            .is_none_or(|expiry| expiry <= now.saturating_add(7 * 24 * 3600))
    {
        return Err(EnrollmentError::MissingCredentials);
    }
    credentials
        .resume_token
        .clone_from(&connection.credentials.resume_token);
    credentials.last_known_epoch = connection.credentials.last_known_epoch;
    let mut renewed = connection.clone();
    renewed.credentials = credentials;
    renewed.authentication_state = None;
    Ok(renewed)
}

/// What a deployment did when this machine asked to be removed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum OwnRemoval {
    /// The machine is removed (deactivated) there now.
    Removed,
    /// It had been removed before.
    AlreadyRemoved,
    /// The deployment kept it, for this reason (for example work still running).
    Kept(String),
}

/// Removes this machine's enrollment behind `connection` from the deployment it
/// was made with (its own `api_url`, never another: the request carries its
/// credentials). The install key proves the request comes from the machine
/// itself, as for renewal, under a removal-only proof domain.
pub(crate) async fn remove_own_enrollment(
    connection: &crate::config::StoredConnection,
    identity: &InstallIdentity,
    now: u64,
) -> Result<OwnRemoval, EnrollmentError> {
    let bearer = &connection.credentials.nats_bearer;
    let proof = format!("opengeni:enrollment-remove:v1\n{now}\n{bearer}");
    let client = http_client()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let url = join_url(&connection.api_url, REMOVE_PATH);
    let body = serde_json::json!({
        "bearer": bearer, "signedAt": now,
        "signature": identity.sign_base64(proof.as_bytes()),
    });
    let response =
        opengeni_agent_tls::retry_untrusted(|| client.post(&url).json(&body).send()).await?;
    let status = response.status().as_u16();
    if !response.status().is_success() {
        let correlation = correlation_id(&response);
        let refusal = response
            .json::<wire::RemovalRefusal>()
            .await
            .ok()
            .and_then(|refusal| refusal.code);
        let body = match (status, refusal.as_deref()) {
            // An older deployment, or one without Connected Machines.
            (404, _) => "this deployment can't remove machines from the agent".to_owned(),
            (401, Some("enrollment_clock_skew")) => {
                "refused because this machine's clock is wrong; fix the clock".to_owned()
            }
            (401, _) => "the deployment did not recognize this machine's connection".to_owned(),
            _ => match correlation {
                Some(id) => format!("machine removal unavailable (correlation id {id})"),
                None => "machine removal unavailable".to_owned(),
            },
        };
        return Err(EnrollmentError::Status {
            path: REMOVE_PATH.into(),
            status,
            body,
        });
    }
    let body = response.json::<wire::RemovalResponse>().await?;
    Ok(match body.outcome.as_str() {
        "removed" => OwnRemoval::Removed,
        "already_removed" => OwnRemoval::AlreadyRemoved,
        _ => OwnRemoval::Kept(kept_reason(&body.message, &body.action)),
    })
}

/// Why a deployment kept the machine and what to do, from its own words when
/// they are short plain text.
fn kept_reason(message: &str, action: &str) -> String {
    const APP: &str = "Remove it on the Machines page in Opengeni.";
    let message = printable(message).unwrap_or("the deployment kept it.");
    // The credentials are gone after a purge, so the server's own action
    // (which may say to retry) no longer applies; only whether it gave one.
    match printable(action) {
        Some(_) => format!(
            "{message} Stop or detach the work, then remove it on the Machines page in Opengeni."
        ),
        None => format!("{message} {APP}"),
    }
}

/// A server-supplied text, only if it is short plain text.
fn printable(text: &str) -> Option<&str> {
    let text = text.trim();
    (!text.is_empty() && text.len() <= 300 && !text.chars().any(char::is_control)).then_some(text)
}

fn create_identity_file(
    path: &Path,
    seed: &[u8; INSTALL_IDENTITY_SEED_LEN],
) -> std::io::Result<()> {
    use std::io::Write as _;

    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(seed)?;
    file.sync_all()?;
    restrict_identity_permissions(path)?;
    Ok(())
}

#[cfg(unix)]
fn restrict_identity_permissions(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
}

#[cfg(not(unix))]
fn restrict_identity_permissions(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

/// Drives a full device-flow enrollment: start → print code/URL via `on_prompt`
/// → poll to completion. Returns the issued [`EnrollmentCredentials`].
///
/// The `on_prompt` callback receives the [`PendingAuthorization`] so the CLI can
/// print the user code + URL exactly once before polling begins (keeping IO out
/// of this transport module).
///
/// # Errors
///
/// Returns an [`EnrollmentError`] on a transport failure, a non-success status, a
/// user denial, expiry, or a malformed authorized response.
pub async fn enroll(
    req: &EnrollmentRequest,
    identity: &InstallIdentity,
    mut on_prompt: impl FnMut(&PendingAuthorization),
) -> Result<EnrollmentCredentials, EnrollmentError> {
    let client = http_client()
        .user_agent(concat!("opengeni-agent/", env!("CARGO_PKG_VERSION")))
        .timeout(REQUEST_TIMEOUT)
        .build()?;

    let start = start_device_auth(&client, req, identity).await?;
    let pending = PendingAuthorization {
        user_code: start.user_code.clone(),
        verification_uri: start.verification_uri.clone(),
        verification_uri_complete: start.verification_uri_complete.clone(),
    };
    on_prompt(&pending);

    let credentials = poll_until_resolved(&client, req, &start).await?;
    prove_new_enrollment(&req.api_base_url, identity, credentials).await
}

/// `POST /enrollments/device/start`. Isolated so the request/response field names
/// are reconcilable in one place against M5.
async fn start_device_auth(
    client: &reqwest::Client,
    req: &EnrollmentRequest,
    identity: &InstallIdentity,
) -> Result<wire::StartResponse, EnrollmentError> {
    let url = join_url(&req.api_base_url, START_PATH);
    let body = wire::StartRequest {
        workspace_id: req.workspace_id.clone(),
        public_key: identity.public_key_base64(),
        os: os_str(req.offer.os),
        arch: arch_str(req.offer.arch),
        machine_name: Some(req.machine_name.clone()),
        can_offer_display: req.offer.offers_display,
        requests_screen_control: req.offer.requests_screen_control,
    };
    let resp = opengeni_agent_tls::retry_untrusted(|| client.post(&url).json(&body).send()).await?;
    parse_json::<wire::StartResponse>(resp, START_PATH).await
}

/// Polls `POST /enrollments/device/poll` until the flow resolves, honoring the
/// server's poll interval. (The API rate-limits at the HTTP layer rather than
/// returning an RFC 8628 `slow_down` state, so there is no in-loop backoff bump.)
/// A failed poll is not an answer: the person may be approving right now, so
/// polling goes on through passing failures until the code expires.
async fn poll_until_resolved(
    client: &reqwest::Client,
    req: &EnrollmentRequest,
    start: &wire::StartResponse,
) -> Result<EnrollmentCredentials, EnrollmentError> {
    let url = join_url(&req.api_base_url, POLL_PATH);
    let interval = Duration::from_secs(u64::from(start.poll_interval_seconds.max(1)));
    tracing::debug!(
        expires_in_seconds = start.expires_in_seconds,
        poll_interval_seconds = start.poll_interval_seconds,
        "polling for device authorization"
    );

    let expiry = match start.expires_in_seconds {
        0 => UNKNOWN_EXPIRY,
        seconds => Duration::from_secs(u64::from(seconds)),
    };
    let expires_at = tokio::time::Instant::now() + expiry;

    loop {
        tokio::time::sleep(interval).await;

        let body = wire::PollRequest {
            device_code: start.device_code.clone(),
        };
        let answer = async {
            let resp = opengeni_agent_tls::retry_untrusted(|| client.post(&url).json(&body).send())
                .await?;
            parse_json::<wire::PollResponse>(resp, POLL_PATH).await
        };
        let poll = match answer.await {
            Ok(poll) => poll,
            Err(error) if error.passing() && tokio::time::Instant::now() < expires_at => {
                tracing::warn!(%error, "could not check the authorization; trying again");
                continue;
            }
            Err(error) => return Err(error),
        };

        // The API returns a STRING state enum (`pending`/`authorized`/`denied`/
        // `expired`/`disabled`), NOT the proto's integer. We map it here; the API
        // has no `slow_down` state (it rate-limits at the HTTP layer → 429, a
        // passing failure above).
        match poll.state {
            wire::PollState::Authorized => {
                return poll
                    .credentials
                    .map(wire::Credentials::into_proto)
                    .ok_or(EnrollmentError::MissingCredentials);
            }
            wire::PollState::Pending => { /* keep polling at the current interval */ }
            wire::PollState::Denied => return Err(EnrollmentError::Denied),
            wire::PollState::Expired => return Err(EnrollmentError::Expired),
            wire::PollState::Disabled => return Err(EnrollmentError::Disabled),
        }
    }
}

/// Exchanges a non-interactive enroll token for credentials (headless / fleet
/// path, spec §A2.3/§A2.4). The token IS the grant — there is no human approve —
/// so this is a single `POST /v1/enrollments/token/exchange` carrying the SAME
/// identity fields the device flow sends to `device/start` (`publicKey`, `os`,
/// `arch`, `machineName?`, the display/screen-control offer), plus the opaque
/// `token`. The workspace is NOT sent: it is encoded in (and authorized by) the
/// token itself, so `req.workspace_id` is ignored on this path.
///
/// The response's `credentials` is the EXISTING [`wire::Credentials`] shape (the
/// API's `EnrollmentCredentialsResponse`), reusing [`Credentials::into_proto`] —
/// identical to the `poll` authorized branch.
///
/// # Errors
///
/// Returns an [`EnrollmentError`] on a transport failure, a non-success status
/// (e.g. a 401 for an invalid/expired token), or a malformed response.
pub async fn exchange_token(
    req: &EnrollmentRequest,
    identity: &InstallIdentity,
    token: &str,
) -> Result<EnrollmentCredentials, EnrollmentError> {
    let client = http_client()
        .user_agent(concat!("opengeni-agent/", env!("CARGO_PKG_VERSION")))
        .timeout(REQUEST_TIMEOUT)
        .build()?;

    let url = join_url(&req.api_base_url, EXCHANGE_PATH);
    let body = wire::ExchangeRequest {
        token: token.to_string(),
        public_key: identity.public_key_base64(),
        os: os_str(req.offer.os),
        arch: arch_str(req.offer.arch),
        machine_name: Some(req.machine_name.clone()),
        can_offer_display: req.offer.offers_display,
        requests_screen_control: req.offer.requests_screen_control,
    };
    let resp = opengeni_agent_tls::retry_untrusted(|| client.post(&url).json(&body).send()).await?;
    let exchange = parse_json::<wire::ExchangeResponse>(resp, EXCHANGE_PATH).await?;
    prove_new_enrollment(
        &req.api_base_url,
        identity,
        exchange.credentials.into_proto(),
    )
    .await
}

/// Prove install-key possession immediately, before saving a new connection.
/// Enrollment alone accepts a public key; this existing signed renewal protocol
/// makes that key usable as verified abuse-detection evidence. Older APIs that
/// have no renewal endpoint retain their existing enrollment behavior.
///
/// The grant is already made and may not be given twice, so a passing failure
/// here is retried rather than throwing the approval away.
async fn prove_new_enrollment(
    api_url: &str,
    identity: &InstallIdentity,
    credentials: EnrollmentCredentials,
) -> Result<EnrollmentCredentials, EnrollmentError> {
    let mut attempt = 1;
    loop {
        match prove_once(api_url, identity, credentials.clone()).await {
            Err(error) if error.passing() && attempt < PROOF_ATTEMPTS => {
                tracing::warn!(%error, "could not confirm the enrollment; trying again");
                attempt += 1;
                tokio::time::sleep(PROOF_RETRY_DELAY).await;
            }
            result => return result,
        }
    }
}

async fn prove_once(
    api_url: &str,
    identity: &InstallIdentity,
    credentials: EnrollmentCredentials,
) -> Result<EnrollmentCredentials, EnrollmentError> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let bearer = &credentials.nats_credentials;
    let proof = format!("opengeni:enrollment-renew:v1\n{now}\n{bearer}");
    let client = http_client()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let url = join_url(api_url, "/v1/enrollments/renew");
    let body = serde_json::json!({"bearer": bearer, "signedAt": now,
            "signature": identity.sign_base64(proof.as_bytes())});
    let response =
        opengeni_agent_tls::retry_untrusted(|| client.post(&url).json(&body).send()).await?;
    if matches!(response.status().as_u16(), 404 | 405) {
        return Ok(credentials);
    }
    if !response.status().is_success() {
        return Err(EnrollmentError::Status {
            path: "/v1/enrollments/renew".into(),
            status: response.status().as_u16(),
            body: "initial machine proof unavailable".into(),
        });
    }
    let renewed = response
        .json::<wire::ExchangeResponse>()
        .await?
        .credentials
        .into_proto();
    if renewed.agent_id != credentials.agent_id || renewed.workspace_id != credentials.workspace_id
    {
        return Err(EnrollmentError::MissingCredentials);
    }
    Ok(renewed)
}

/// Joins a base URL and a path without doubling or dropping the separating slash.
fn join_url(base: &str, path: &str) -> String {
    format!(
        "{}/{}",
        base.trim_end_matches('/'),
        path.trim_start_matches('/')
    )
}

/// Decodes a JSON response, turning a non-success status into a typed
/// [`EnrollmentError::Status`] with a truncated body for diagnosis.
async fn parse_json<T: for<'de> Deserialize<'de>>(
    resp: reqwest::Response,
    path: &str,
) -> Result<T, EnrollmentError> {
    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(EnrollmentError::Status {
            path: path.to_string(),
            status: status.as_u16(),
            body: body.chars().take(512).collect(),
        });
    }
    Ok(resp.json::<T>().await?)
}

/// Lowercase OS string for the start request (`linux`/`macos`/`windows`).
fn os_str(os: Os) -> String {
    match os {
        Os::Linux => "linux",
        Os::Macos => "macos",
        Os::Windows => "windows",
        Os::Unspecified => "unknown",
    }
    .to_string()
}

/// CPU architecture string for the start request.
fn arch_str(arch: Arch) -> String {
    match arch {
        Arch::X8664 => "x86_64",
        Arch::Aarch64 => "aarch64",
        Arch::Unspecified => "unknown",
    }
    .to_string()
}

/// The HTTP wire shapes — **the reconciliation point with the deployed M5 API**.
///
/// Every JSON field name the agent sends/receives lives here and matches the API's
/// `@opengeni/contracts` Zod shapes EXACTLY: camelCase keys (the structs carry Rust
/// snake_case fields with `#[serde(rename_all = "camelCase")]`), and the STRING
/// poll-state enum the API returns. The structs convert to/from the proto messages
/// at their edges so the rest of the agent only ever sees proto types.
mod wire {
    use super::{Deserialize, EnrollmentCredentials, Serialize};

    /// Body of `POST /v1/enrollments/device/start`. Matches the API's
    /// `DeviceEnrollmentStartRequest`. `exposure` defaults to `whole-machine`
    /// server-side (v1 only supports that), so we omit it.
    #[derive(Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct StartRequest {
        /// The workspace (UUID) this machine enrolls into (REQUIRED by the API).
        pub workspace_id: String,
        /// The agent's FULL ed25519 public key (base64) — the machine identity the
        /// enrollment binds to (the API's `publicKey`; NOT a fingerprint/hash).
        pub public_key: String,
        /// OS family (`linux`/`macos`/`windows`).
        pub os: String,
        /// CPU arch (`x86_64`/`aarch64`).
        pub arch: String,
        /// Human-friendly machine name (optional; serialized as `machineName`).
        #[serde(skip_serializing_if = "Option::is_none")]
        pub machine_name: Option<String>,
        /// Whether this machine can offer a display (the API's `canOfferDisplay`).
        pub can_offer_display: bool,
        /// Whether the agent requests screen control (the API's
        /// `requestsScreenControl`; the user's approve is the authoritative consent).
        pub requests_screen_control: bool,
    }

    /// Response of `POST /v1/enrollments/device/start`. Matches the API's
    /// `DeviceEnrollmentStartResponse` (camelCase). `intervalSeconds` is the poll
    /// cadence; `expiresInSeconds` is the device-code TTL.
    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct StartResponse {
        pub user_code: String,
        pub device_code: String,
        pub verification_uri: String,
        #[serde(default)]
        pub verification_uri_complete: String,
        #[serde(default)]
        pub expires_in_seconds: u32,
        #[serde(default = "default_poll_interval", rename = "intervalSeconds")]
        pub poll_interval_seconds: u32,
    }

    fn default_poll_interval() -> u32 {
        5
    }

    /// Body of `POST /v1/enrollments/device/poll`. Matches the API's
    /// `DeviceEnrollmentPollRequest` (`deviceCode`).
    #[derive(Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct PollRequest {
        pub device_code: String,
    }

    /// The poll state the API returns — a STRING enum (the API's
    /// `DeviceEnrollmentState`), NOT the proto's integer. The API has no `slow_down`
    /// state (it rate-limits at the HTTP layer → 429).
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub(super) enum PollState {
        Pending,
        Authorized,
        Denied,
        Expired,
        /// The deployment's credential-issuance plane is off (no signing secret).
        Disabled,
    }

    /// Response of `POST /v1/enrollments/device/poll`. Matches the API's
    /// `DeviceEnrollmentPollResponse`; `credentials` is present only when authorized.
    #[derive(Debug, Deserialize)]
    pub(super) struct PollResponse {
        pub state: PollState,
        #[serde(default)]
        pub credentials: Option<Credentials>,
    }

    /// Body of `POST /v1/enrollments/token/exchange` (spec §A2.3). Carries the
    /// SAME identity fields as [`StartRequest`] — the agent's `publicKey`, `os`,
    /// `arch`, optional `machineName`, and the display/screen-control offer —
    /// plus the opaque enroll `token` that authorizes the exchange. The workspace
    /// is NOT sent: it is encoded in the token. Like `StartRequest`, `exposure`
    /// is omitted (the API defaults it to `whole-machine` server-side, the only
    /// v1 exposure).
    #[derive(Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct ExchangeRequest {
        /// The opaque, short-TTL enroll token (the `oget_` token) — the grant.
        pub token: String,
        /// The agent's FULL ed25519 public key (base64) — the machine identity the
        /// enrollment binds to (same as `StartRequest::public_key`).
        pub public_key: String,
        /// OS family (`linux`/`macos`/`windows`).
        pub os: String,
        /// CPU arch (`x86_64`/`aarch64`).
        pub arch: String,
        /// Human-friendly machine name (optional; serialized as `machineName`).
        #[serde(skip_serializing_if = "Option::is_none")]
        pub machine_name: Option<String>,
        /// Whether this machine can offer a display (the API's `canOfferDisplay`).
        pub can_offer_display: bool,
        /// Whether the agent requests screen control (the API's
        /// `requestsScreenControl`).
        pub requests_screen_control: bool,
    }

    /// Response of `POST /v1/enrollments/token/exchange` (spec §A2.3). The
    /// `credentials` object is the SAME [`Credentials`] shape (the API's
    /// `EnrollmentCredentialsResponse`) the `poll` authorized branch returns, so
    /// the exchange reuses [`Credentials::into_proto`].
    #[derive(Debug, Deserialize)]
    pub(super) struct ExchangeResponse {
        pub credentials: Credentials,
    }

    /// Response of `POST /v1/enrollments/remove` (the API's
    /// `RemoveOwnEnrollmentResponse`).
    #[derive(Debug, Deserialize)]
    pub(super) struct RemovalResponse {
        pub outcome: String,
        #[serde(default)]
        pub message: String,
        #[serde(default)]
        pub action: String,
    }

    /// A refused `POST /v1/enrollments/remove`: only its code is read.
    #[derive(Debug, Deserialize)]
    pub(super) struct RemovalRefusal {
        #[serde(default)]
        pub code: Option<String>,
    }

    /// The credentials sub-object on an authorized poll. Matches the API's
    /// `EnrollmentCredentialsResponse` (camelCase). [`Credentials::into_proto`] is
    /// the single conversion site into the proto the agent consumes.
    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct Credentials {
        pub agent_id: String,
        pub workspace_id: String,
        /// The signed `oge_` bearer the agent presents as the NATS connect
        /// auth-token (the API's `bearer`). This IS the credential — there is no
        /// per-machine creds file (the API's `natsAccountCreds` merely echoes it).
        pub bearer: String,
        #[serde(default)]
        pub nats_urls: Vec<String>,
        #[serde(default)]
        pub relay_url: String,
        /// The agent's relay PRODUCER token (the `ogr_` token; M8b),
        /// presented on a `StreamOpen` when the agent registers a pty/desktop relay
        /// channel. Empty when the relay-token plane is unconfigured for the
        /// deployment (the agent then presents an empty token the relay rejects).
        #[serde(default)]
        pub relay_token: String,
        /// The minisign public key pinned for self-update verification (the API's
        /// `updatePublicKey`).
        #[serde(default, rename = "updatePublicKey")]
        pub update_pubkey: String,
        /// Keys the agent requires control request signatures from.
        #[serde(default)]
        pub control_verification_keys: Vec<String>,
        #[serde(default)]
        pub consented_whole_machine: bool,
        #[serde(default)]
        pub consented_screen_control: bool,
    }

    impl Credentials {
        /// Converts the wire credentials into the proto message the rest of the
        /// agent consumes. The proto's `nats_credentials` field carries the connect
        /// bearer (M-AUTH), so the API's `bearer` maps straight into it.
        pub(super) fn into_proto(self) -> EnrollmentCredentials {
            EnrollmentCredentials {
                agent_id: self.agent_id,
                workspace_id: self.workspace_id,
                nats_credentials: self.bearer,
                nats_urls: self.nats_urls,
                relay_url: self.relay_url,
                relay_token: self.relay_token,
                update_pubkey: self.update_pubkey,
                control_verification_keys: self.control_verification_keys,
                consented_whole_machine: self.consented_whole_machine,
                consented_screen_control: self.consented_screen_control,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_machine_enrolls_with_a_server_whose_root_only_the_system_trusts() {
        use opengeni_agent_tls::testing;

        let Some(trusted) = testing::in_processes_with_and_without_the_root(concat!(
            "enrollment::tests::",
            "a_machine_enrolls_with_a_server_whose_root_only_the_system_trusts"
        )) else {
            return;
        };
        let request = EnrollmentRequest {
            api_base_url: testing::serve_https(|path, _| {
                let granted = serde_json::json!({
                    "agentId":"a","workspaceId":"w","bearer":"b","natsUrls":[],
                    "relayUrl":"","relayToken":"","updatePublicKey":"",
                    "consentedWholeMachine":true,"consentedScreenControl":false
                });
                let answer = match path {
                    START_PATH => serde_json::json!({
                        "deviceCode": "d", "userCode": "u", "verificationUri": "v",
                        "intervalSeconds": 1, "expiresInSeconds": 600
                    }),
                    POLL_PATH => {
                        serde_json::json!({"state": "authorized", "credentials": granted})
                    }
                    _ => serde_json::json!({ "credentials": granted }),
                };
                (200, answer.to_string().into_bytes())
            }),
            workspace_id: "w".into(),
            machine_name: "m".into(),
            offer: EnrollmentOffer {
                os: Os::Linux,
                arch: Arch::X8664,
                offers_display: false,
                requests_screen_control: false,
            },
        };
        let identity = InstallIdentity::generate();
        let approved = enroll(&request, &identity, |_| {}).await;
        let exchanged = exchange_token(&request, &identity, "t").await;
        for enrolled in [approved, exchanged] {
            if trusted {
                let credentials = enrolled.expect("the system trusts this root");
                assert_eq!(credentials.agent_id, "a");
            } else {
                let error = enrolled.expect_err("nobody trusts this root");
                assert!(matches!(error, EnrollmentError::Transport(_)), "{error:?}");
            }
        }
    }

    // The person is approving on the page while the network or the server has a
    // bad moment; neither may cancel the installation.
    #[tokio::test]
    async fn an_enrollment_survives_passing_failures_but_not_a_refusal() {
        const RENEW_PATH: &str = "/v1/enrollments/renew";

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let request = EnrollmentRequest {
            api_base_url: format!("http://{}", listener.local_addr().unwrap()),
            workspace_id: "w".into(),
            machine_name: "m".into(),
            offer: EnrollmentOffer {
                os: Os::Linux,
                arch: Arch::X8664,
                offers_display: false,
                requests_screen_control: false,
            },
        };
        let listener = std::sync::Arc::new(listener);
        let server = tokio::spawn({
            let listener = std::sync::Arc::clone(&listener);
            async move {
                let start = serde_json::json!({
                    "deviceCode": "d", "userCode": "u", "verificationUri": "v",
                    "intervalSeconds": 1, "expiresInSeconds": 600
                });
                let granted = serde_json::json!({
                    "agentId":"a","workspaceId":"w","bearer":"b","natsUrls":[],
                    "relayUrl":"","relayToken":"","updatePublicKey":"",
                    "consentedWholeMachine":true,"consentedScreenControl":false
                });
                let authorized = serde_json::json!({"state": "authorized", "credentials": granted});
                let mut paths = Vec::new();
                for (status, body) in [
                    ("200 OK", start),
                    ("502 Bad Gateway", serde_json::json!({})),
                    ("429 Too Many Requests", serde_json::json!({})),
                    ("dropped", serde_json::json!({})),
                    ("200 OK", authorized),
                    ("503 Service Unavailable", serde_json::json!({})),
                    ("200 OK", serde_json::json!({"credentials": granted})),
                    ("401 Unauthorized", serde_json::json!({})),
                ] {
                    if status == "dropped" {
                        drop(listener.accept().await.unwrap());
                        continue;
                    }
                    let (line, _) = serve_once(&listener, status, body.to_string()).await;
                    paths.push(line.split(' ').nth(1).unwrap().to_owned());
                }
                paths
            }
        });
        let identity = InstallIdentity::generate();
        let credentials = enroll(&request, &identity, |_| {}).await.unwrap();
        assert_eq!(credentials.agent_id, "a");

        let refused = prove_new_enrollment(&request.api_base_url, &identity, credentials).await;
        assert!(matches!(
            refused,
            Err(EnrollmentError::Status { status: 401, .. })
        ));
        assert_eq!(
            server.await.unwrap(),
            [START_PATH, POLL_PATH, POLL_PATH, POLL_PATH, RENEW_PATH, RENEW_PATH, RENEW_PATH]
        );
    }

    #[tokio::test]
    async fn initial_enrollment_proves_key_and_keeps_older_servers_compatible() {
        use ed25519_dalek::{Signature, Verifier as _};
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        for status in [200, 401, 404] {
            let identity = InstallIdentity::generate();
            let key = identity.signing_key.verifying_key();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut bytes = Vec::new();
                let body = loop {
                    let mut buf = [0; 4096];
                    let n = socket.read(&mut buf).await.unwrap();
                    assert_ne!(n, 0);
                    bytes.extend_from_slice(&buf[..n]);
                    if let Some(end) = bytes.windows(4).position(|v| v == b"\r\n\r\n") {
                        let headers = std::str::from_utf8(&bytes[..end]).unwrap();
                        assert!(headers.starts_with("POST /v1/enrollments/renew HTTP/1.1"));
                        let length: usize = headers
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|v| v.trim().parse().unwrap())
                            })
                            .unwrap();
                        if bytes.len() >= end + 4 + length {
                            break serde_json::from_slice::<serde_json::Value>(
                                &bytes[end + 4..end + 4 + length],
                            )
                            .unwrap();
                        }
                    }
                };
                let signed_at = body["signedAt"].as_u64().unwrap();
                assert_eq!(body["bearer"], "original");
                let signature = base64::engine::general_purpose::STANDARD_NO_PAD
                    .decode(body["signature"].as_str().unwrap())
                    .unwrap();
                key.verify(
                    format!("opengeni:enrollment-renew:v1\n{signed_at}\noriginal").as_bytes(),
                    &Signature::from_slice(&signature).unwrap(),
                )
                .unwrap();
                let response = serde_json::json!({"credentials": {
                    "agentId":"a","workspaceId":"w","bearer":"renewed","natsUrls":[],
                    "relayUrl":"","relayToken":"","updatePublicKey":"",
                    "consentedWholeMachine":true,"consentedScreenControl":false
                }})
                .to_string();
                socket.write_all(format!("HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).as_bytes()).await.unwrap();
            });
            let result = prove_new_enrollment(
                &url,
                &identity,
                EnrollmentCredentials {
                    agent_id: "a".into(),
                    workspace_id: "w".into(),
                    nats_credentials: "original".into(),
                    ..Default::default()
                },
            )
            .await;
            server.await.unwrap();
            match status {
                200 => assert_eq!(result.unwrap().nats_credentials, "renewed"),
                404 => assert_eq!(result.unwrap().nats_credentials, "original"),
                _ => assert!(result.is_err()),
            }
        }
    }

    // A real HTTP exchange checks the native client's wire proof and persisted
    // continuation state independently of the server-side authorization tests.
    #[tokio::test]
    #[allow(clippy::too_many_lines)] // Keep the six HTTP cases and their fixture together.
    async fn renewal_http_preserves_connection_and_rejects_invalid_responses() {
        use ed25519_dalek::{Signature, Verifier as _};
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

        let identity = InstallIdentity::generate();
        let now = 10_000_000;
        let bearer = |expiry| {
            format!(
                "oge_{}.signature",
                base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .encode(format!("{{\"exp\":{expiry}}}"))
            )
        };
        for case in [
            "valid",
            "wrong_agent",
            "wrong_workspace",
            "expired",
            "denied",
            "redirect",
            "unavailable",
            "unavailable_bad_correlation",
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let old = bearer(now - 90 * 24 * 3600);
            let mut credentials = crate::config::StoredCredentials::from_proto(
                EnrollmentCredentials {
                    agent_id: "agent".into(),
                    workspace_id: "workspace".into(),
                    nats_credentials: old.clone(),
                    nats_urls: vec!["wss://old.example".into()],
                    relay_url: "https://relay.example".into(),
                    relay_token: "old-relay".into(),
                    update_pubkey: "update-key".into(),
                    control_verification_keys: Vec::new(),
                    consented_whole_machine: true,
                    consented_screen_control: false,
                },
                "beta",
            );
            credentials.resume_token = "retained-resume".into();
            credentials.last_known_epoch = 17;
            let connection = crate::config::StoredConnection::new(&url, credentials);
            let fresh = bearer(if case == "expired" {
                now
            } else {
                now + 30 * 24 * 3600
            });
            let wire = serde_json::json!({"credentials": {
                "agentId": if case == "wrong_agent" { "another" } else { "agent" },
                "workspaceId": if case == "wrong_workspace" { "another" } else { "workspace" },
                "bearer": fresh, "natsUrls": ["wss://new.example"],
                "relayUrl": "https://relay.example", "relayToken": "new-relay",
                "updatePublicKey": "update-key", "consentedWholeMachine": true,
                "consentedScreenControl": false
            }});
            let key = identity.signing_key.verifying_key();
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let body = loop {
                    let mut chunk = [0; 4096];
                    let count = socket.read(&mut chunk).await.unwrap();
                    assert_ne!(count, 0);
                    request.extend_from_slice(&chunk[..count]);
                    if let Some(header_end) =
                        request.windows(4).position(|part| part == b"\r\n\r\n")
                    {
                        let headers = std::str::from_utf8(&request[..header_end]).unwrap();
                        assert!(headers.starts_with("POST /v1/enrollments/renew HTTP/1.1"));
                        let length: usize = headers
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|v| v.trim().parse().unwrap())
                            })
                            .unwrap();
                        if request.len() >= header_end + 4 + length {
                            break serde_json::from_slice::<serde_json::Value>(
                                &request[header_end + 4..header_end + 4 + length],
                            )
                            .unwrap();
                        }
                    }
                };
                assert_eq!(body.as_object().unwrap().len(), 3);
                assert_eq!(body["bearer"], old);
                assert_eq!(body["signedAt"], now);
                let bytes = base64::engine::general_purpose::STANDARD_NO_PAD
                    .decode(body["signature"].as_str().unwrap())
                    .unwrap();
                let signature = Signature::from_slice(&bytes).unwrap();
                key.verify(
                    format!("opengeni:enrollment-renew:v1\n{now}\n{old}").as_bytes(),
                    &signature,
                )
                .unwrap();
                let (status, extra, response) = match case {
                    "denied" => ("401 Unauthorized", "", "DO-NOT-LOG-CREDENTIAL".into()),
                    "unavailable" => (
                        "500 Internal Server Error",
                        "X-OpenGeni-Correlation-Id: a697386b-36df-4bda-b1dd-da96b5146f89\r\n",
                        "DO-NOT-LOG-CREDENTIAL".into(),
                    ),
                    "unavailable_bad_correlation" => (
                        "500 Internal Server Error",
                        "X-OpenGeni-Correlation-Id: forged text; DO-NOT-LOG\r\n",
                        String::new(),
                    ),
                    "redirect" => (
                        "307 Temporary Redirect",
                        "Location: http://127.0.0.1:1/must-not-follow\r\n",
                        String::new(),
                    ),
                    _ => ("200 OK", "", wire.to_string()),
                };
                socket.write_all(format!("HTTP/1.1 {status}\r\n{extra}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).as_bytes()).await.unwrap();
            });
            let result = tokio::time::timeout(
                Duration::from_secs(5),
                renew_connection(&connection, &identity, now),
            )
            .await
            .unwrap();
            server.await.unwrap();
            if case == "valid" {
                let renewed = result.unwrap();
                assert_eq!(renewed.connection_id, connection.connection_id);
                assert_eq!(renewed.api_url, connection.api_url);
                assert_eq!(renewed.credentials.nats_bearer, fresh);
                assert_eq!(renewed.credentials.relay_token, "new-relay");
                assert_eq!(renewed.credentials.resume_token, "retained-resume");
                assert_eq!(renewed.credentials.last_known_epoch, 17);
                assert_eq!(renewed.credentials.update_channel, "beta");
                assert!(!renewed.credentials.consented_screen_control);
            } else {
                let error = result.unwrap_err().to_string();
                assert!(!error.contains("DO-NOT-LOG-CREDENTIAL"));
                if case == "redirect" {
                    assert!(error.contains("307"));
                }
                if case == "unavailable" {
                    assert!(error.contains("500"));
                    assert!(error.contains("correlation id a697386b-36df-4bda-b1dd-da96b5146f89"));
                }
                if case == "unavailable_bad_correlation" {
                    assert!(!error.contains("DO-NOT-LOG"));
                    assert!(!error.contains("correlation id"));
                }
            }
        }
    }

    #[test]
    fn renewal_is_due_before_expiry_and_after_long_offline_intervals() {
        let token = |exp| {
            format!(
                "oge_{}.signature",
                base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .encode(format!("{{\"exp\":{exp}}}"))
            )
        };
        let now = 10_000_000;
        assert!(!renewal_due(&token(now + 8 * 24 * 3600), now));
        assert!(renewal_due(&token(now + 7 * 24 * 3600), now));
        assert!(renewal_due(&token(now - 90 * 24 * 3600), now));
        for malformed in [
            "",
            "oge_bad.signature",
            "oge_e30.signature",
            "ogr_e30.signature",
        ] {
            assert!(!renewal_due(malformed, now));
        }
    }

    #[test]
    fn install_public_key_is_stable_per_identity() {
        let id = InstallIdentity::generate();
        assert_eq!(id.public_key_base64(), id.public_key_base64());
        // 32-byte ed25519 pubkey -> 43 base64 (no-pad) chars.
        assert_eq!(id.public_key_base64().len(), 43);
    }

    #[test]
    fn distinct_identities_have_distinct_public_keys() {
        assert_ne!(
            InstallIdentity::generate().public_key_base64(),
            InstallIdentity::generate().public_key_base64()
        );
    }

    #[test]
    fn load_or_generate_returns_same_key_on_second_call() {
        let dir = tempfile::tempdir().expect("tempdir");
        let first = InstallIdentity::load_or_generate(dir.path()).expect("first identity");
        let key_path = dir.path().join(INSTALL_IDENTITY_FILE);
        let first_key_bytes = std::fs::read(&key_path).expect("persisted key");

        let second = InstallIdentity::load_or_generate(dir.path()).expect("second identity");
        let second_key_bytes = std::fs::read(&key_path).expect("persisted key");

        assert_eq!(first_key_bytes.len(), INSTALL_IDENTITY_SEED_LEN);
        assert_eq!(first_key_bytes, second_key_bytes);
        assert_eq!(first.public_key_base64(), second.public_key_base64());
    }

    #[test]
    fn force_reenroll_keeps_the_persisted_machine_key_bytes() {
        let dir = tempfile::tempdir().expect("tempdir");
        let original = InstallIdentity::load_or_generate(dir.path()).expect("identity");
        let key_path = dir.path().join(INSTALL_IDENTITY_FILE);
        let original_key_bytes = std::fs::read(&key_path).expect("persisted key");

        // Simulate `enroll --force` replacing the workspace-scoped credentials
        // file. The machine identity lives in a separate file and must survive.
        std::fs::write(
            dir.path().join("credentials.json"),
            br#"{"agent_id":"new-agent","workspace_id":"new-workspace"}"#,
        )
        .expect("overwrite credentials");

        let after_force = InstallIdentity::load_or_generate(dir.path()).expect("identity");
        let after_force_key_bytes = std::fs::read(&key_path).expect("persisted key");

        assert_eq!(original_key_bytes, after_force_key_bytes);
        assert_eq!(
            original.public_key_base64(),
            after_force.public_key_base64()
        );
    }

    #[cfg(unix)]
    #[test]
    fn persisted_install_identity_is_0600() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("tempdir");
        InstallIdentity::load_or_generate(dir.path()).expect("identity");
        let mode = std::fs::metadata(dir.path().join(INSTALL_IDENTITY_FILE))
            .expect("metadata")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600, "install identity must be owner-only");
    }

    #[test]
    fn signature_round_trips_under_the_install_key() {
        use ed25519_dalek::{Signature, Verifier};
        let id = InstallIdentity::generate();
        let challenge = b"prove-possession";
        let sig_b64 = id.sign_base64(challenge);
        let sig_bytes = base64::engine::general_purpose::STANDARD_NO_PAD
            .decode(sig_b64)
            .expect("base64");
        let sig = Signature::from_slice(&sig_bytes).expect("sig");
        assert!(id
            .signing_key
            .verifying_key()
            .verify(challenge, &sig)
            .is_ok());
    }

    /// Serves one HTTP request with `status` and `body`, returning the request's
    /// first line and JSON body.
    async fn serve_once(
        listener: &tokio::net::TcpListener,
        status: &'static str,
        body: String,
    ) -> (String, serde_json::Value) {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        let (line, json) = loop {
            let mut chunk = [0; 4096];
            let count = socket.read(&mut chunk).await.unwrap();
            assert_ne!(count, 0);
            request.extend_from_slice(&chunk[..count]);
            if let Some(end) = request.windows(4).position(|part| part == b"\r\n\r\n") {
                let headers = std::str::from_utf8(&request[..end]).unwrap();
                let length: usize = headers
                    .lines()
                    .find_map(|line| {
                        line.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .map(|v| v.trim().parse().unwrap())
                    })
                    .unwrap();
                if request.len() >= end + 4 + length {
                    break (
                        headers.lines().next().unwrap().to_owned(),
                        serde_json::from_slice(&request[end + 4..end + 4 + length]).unwrap(),
                    );
                }
            }
        };
        socket
            .write_all(
                format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        (line, json)
    }

    // The uninstalling machine proves itself with its install key under the
    // removal-only domain, and every server answer maps to what it reports.
    #[tokio::test]
    async fn own_removal_signs_a_removal_proof_and_reports_each_outcome() {
        use ed25519_dalek::{Signature, Verifier as _};

        let identity = InstallIdentity::generate();
        let key = identity.signing_key.verifying_key();
        let now = 10_000_000;
        let removal = |outcome: &str, message: &str, action: &str| {
            serde_json::json!({ "outcome": outcome, "code": null, "message": message, "action": action })
                .to_string()
        };
        let cases = [
            (
                "200 OK",
                removal("removed", "Machine access was revoked.", ""),
                Ok(OwnRemoval::Removed),
            ),
            (
                "200 OK",
                removal("already_removed", "x", ""),
                Ok(OwnRemoval::AlreadyRemoved),
            ),
            // Blocked by work: the server's message, then what to do with no credentials left.
            (
                "200 OK",
                removal("blocked", "Work is still running.", "Stop it, then retry."),
                Ok(OwnRemoval::Kept(
                    "Work is still running. Stop or detach the work, then remove it on the Machines page in Opengeni.".into(),
                )),
            ),
            (
                "200 OK",
                removal("blocked", "line\nbreak", ""),
                Ok(OwnRemoval::Kept(
                    "the deployment kept it. Remove it on the Machines page in Opengeni.".into(),
                )),
            ),
            (
                "404 Not Found",
                String::new(),
                Err((404, "can't remove machines")),
            ),
            (
                "401 Unauthorized",
                r#"{"code":"enrollment_clock_skew","message":"DO-NOT-ECHO"}"#.into(),
                Err((401, "fix the clock")),
            ),
            (
                "401 Unauthorized",
                r#"{"code":"enrollment_not_recognized","message":"DO-NOT-ECHO"}"#.into(),
                Err((401, "did not recognize")),
            ),
            (
                "503 Service Unavailable",
                "DO-NOT-ECHO".into(),
                Err((503, "unavailable")),
            ),
        ];
        for (status, body, expected) in cases {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/", listener.local_addr().unwrap());
            let server = tokio::spawn(async move { serve_once(&listener, status, body).await });
            let connection = crate::config::StoredConnection::new(
                &url,
                crate::config::StoredCredentials::from_proto(
                    EnrollmentCredentials {
                        agent_id: "agent".into(),
                        workspace_id: "workspace".into(),
                        nats_credentials: "the-bearer".into(),
                        ..Default::default()
                    },
                    "stable",
                ),
            );
            let result = remove_own_enrollment(&connection, &identity, now).await;
            let (line, request) = server.await.unwrap();
            // Sent to the connection's own deployment.
            assert_eq!(line, "POST /v1/enrollments/remove HTTP/1.1");
            assert_eq!(request["bearer"], "the-bearer");
            assert_eq!(request["signedAt"], now);
            let signature = base64::engine::general_purpose::STANDARD_NO_PAD
                .decode(request["signature"].as_str().unwrap())
                .unwrap();
            let signature = Signature::from_slice(&signature).unwrap();
            key.verify(
                format!("opengeni:enrollment-remove:v1\n{now}\nthe-bearer").as_bytes(),
                &signature,
            )
            .unwrap();
            // A renewal proof never doubles as a removal proof.
            assert!(key
                .verify(
                    format!("opengeni:enrollment-renew:v1\n{now}\nthe-bearer").as_bytes(),
                    &signature,
                )
                .is_err());
            match (result, expected) {
                (Ok(outcome), Ok(expected)) => assert_eq!(outcome, expected),
                (Err(EnrollmentError::Status { status, body, .. }), Err((code, says))) => {
                    assert_eq!(status, code);
                    assert!(body.contains(says), "{body}");
                    assert!(!body.contains("DO-NOT-ECHO"));
                }
                (result, expected) => panic!("{status}: got {result:?}, expected {expected:?}"),
            }
        }
    }

    #[test]
    fn join_url_normalizes_slashes() {
        assert_eq!(
            join_url("https://api.test/", "/enrollments/device/start"),
            "https://api.test/enrollments/device/start"
        );
        assert_eq!(
            join_url("https://api.test", "enrollments/device/start"),
            "https://api.test/enrollments/device/start"
        );
    }

    #[test]
    fn wire_credentials_convert_to_proto() {
        // The API's EnrollmentCredentialsResponse JSON (camelCase): `bearer` is the
        // connect token, `updatePublicKey` is the pinned self-update key.
        let json = r#"{
            "agentId": "a", "workspaceId": "w",
            "bearer": "oge_bearer", "subjectPrefix": "agent.w.a",
            "natsUrls": ["tls://x:4222"], "relayUrl": "https://r",
            "relayToken": "ogr_x", "natsAccountCreds": "oge_bearer",
            "updatePublicKey": "k",
            "consentedWholeMachine": true, "consentedScreenControl": false
        }"#;
        let wire: wire::Credentials = serde_json::from_str(json).expect("parse");
        let proto = wire.into_proto();
        assert_eq!(proto.agent_id, "a");
        // The API's `bearer` maps into the proto's `nats_credentials` (the connect
        // auth-token under M-AUTH).
        assert_eq!(proto.nats_credentials, "oge_bearer");
        assert_eq!(proto.nats_urls, vec!["tls://x:4222".to_string()]);
        assert_eq!(proto.relay_token, "ogr_x");
        assert_eq!(proto.update_pubkey, "k");
        assert!(proto.consented_whole_machine);
        assert!(!proto.consented_screen_control);
    }

    #[test]
    fn poll_response_parses_authorized_with_credentials() {
        // The API returns a STRING state and a camelCase credentials object.
        let json = r#"{
            "state": "authorized",
            "credentials": {
                "agentId": "a", "workspaceId": "w", "bearer": "c",
                "subjectPrefix": "agent.w.a", "natsUrls": [], "relayUrl": "",
                "relayToken": "", "natsAccountCreds": "c", "updatePublicKey": "",
                "consentedWholeMachine": true, "consentedScreenControl": false
            }
        }"#;
        let poll: wire::PollResponse = serde_json::from_str(json).expect("parse");
        assert_eq!(poll.state, wire::PollState::Authorized);
        assert!(poll.credentials.is_some());
    }

    #[test]
    fn poll_response_parses_each_string_state() {
        for (raw, expected) in [
            ("pending", wire::PollState::Pending),
            ("authorized", wire::PollState::Authorized),
            ("denied", wire::PollState::Denied),
            ("expired", wire::PollState::Expired),
            ("disabled", wire::PollState::Disabled),
        ] {
            let json = format!(r#"{{ "state": "{raw}" }}"#);
            let poll: wire::PollResponse = serde_json::from_str(&json).expect("parse");
            assert_eq!(poll.state, expected, "state {raw}");
        }
    }

    #[test]
    fn start_response_uses_default_poll_interval_when_absent() {
        // The API's start response is camelCase; `intervalSeconds` is the poll
        // cadence, but the agent defaults to 5s if it is somehow absent.
        let json = r#"{
            "userCode": "ABCD-1234",
            "deviceCode": "dev",
            "verificationUri": "https://get.opengeni.ai/device"
        }"#;
        let start: wire::StartResponse = serde_json::from_str(json).expect("parse");
        assert_eq!(start.poll_interval_seconds, 5);
        assert_eq!(start.user_code, "ABCD-1234");
        assert_eq!(start.device_code, "dev");
    }

    #[test]
    fn start_response_reads_camelcase_interval_seconds() {
        let json = r#"{
            "userCode": "ABCD-1234", "deviceCode": "dev",
            "verificationUri": "https://x/device",
            "verificationUriComplete": "https://x/device?user_code=ABCD-1234",
            "intervalSeconds": 7, "expiresInSeconds": 600
        }"#;
        let start: wire::StartResponse = serde_json::from_str(json).expect("parse");
        assert_eq!(start.poll_interval_seconds, 7);
        assert_eq!(start.expires_in_seconds, 600);
    }

    #[test]
    fn start_request_serializes_camelcase_for_the_api() {
        let body = wire::StartRequest {
            workspace_id: "11111111-1111-1111-1111-111111111111".to_string(),
            public_key: "pubkey-b64".to_string(),
            os: "linux".to_string(),
            arch: "x86_64".to_string(),
            machine_name: Some("my-box".to_string()),
            can_offer_display: false,
            requests_screen_control: false,
        };
        let value: serde_json::Value = serde_json::to_value(&body).expect("serialize");
        // The API reads camelCase keys; assert the exact wire shape.
        assert_eq!(value["workspaceId"], "11111111-1111-1111-1111-111111111111");
        assert_eq!(value["publicKey"], "pubkey-b64");
        assert_eq!(value["machineName"], "my-box");
        assert_eq!(value["canOfferDisplay"], false);
        assert_eq!(value["requestsScreenControl"], false);
        // Dropped fields the API does not read must NOT appear.
        assert!(value.get("installFingerprint").is_none());
        assert!(value.get("updateChannel").is_none());
        assert!(value.get("offersDisplay").is_none());
    }

    #[test]
    fn exchange_request_serializes_camelcase_for_the_api() {
        // The exchange body carries the same identity fields as start, plus the
        // opaque enroll token, and the API reads camelCase keys (spec §A2.3).
        let body = wire::ExchangeRequest {
            token: "oget_secret".to_string(),
            public_key: "pubkey-b64".to_string(),
            os: "linux".to_string(),
            arch: "x86_64".to_string(),
            machine_name: Some("fleet-box".to_string()),
            can_offer_display: false,
            requests_screen_control: false,
        };
        let value: serde_json::Value = serde_json::to_value(&body).expect("serialize");
        assert_eq!(value["token"], "oget_secret");
        assert_eq!(value["publicKey"], "pubkey-b64");
        assert_eq!(value["os"], "linux");
        assert_eq!(value["arch"], "x86_64");
        assert_eq!(value["machineName"], "fleet-box");
        assert_eq!(value["canOfferDisplay"], false);
        assert_eq!(value["requestsScreenControl"], false);
        // The workspace is encoded in the token, never sent on the wire; and
        // `exposure` is omitted (the API defaults it server-side).
        assert!(value.get("workspaceId").is_none());
        assert!(value.get("exposure").is_none());
    }

    #[test]
    fn exchange_request_omits_machine_name_when_absent() {
        let body = wire::ExchangeRequest {
            token: "oget_secret".to_string(),
            public_key: "pubkey-b64".to_string(),
            os: "macos".to_string(),
            arch: "aarch64".to_string(),
            machine_name: None,
            can_offer_display: false,
            requests_screen_control: false,
        };
        let value: serde_json::Value = serde_json::to_value(&body).expect("serialize");
        assert!(value.get("machineName").is_none());
    }

    #[test]
    fn exchange_response_parses_credentials_into_proto() {
        // The API returns `{ credentials: EnrollmentCredentialsResponse }` —
        // identical to the poll authorized branch — so the exchange reuses the
        // same wire::Credentials parsing + into_proto conversion (spec §A2.3).
        let json = r#"{
            "credentials": {
                "agentId": "a", "workspaceId": "w", "bearer": "oge_bearer",
                "subjectPrefix": "agent.w.a", "natsUrls": ["tls://x:4222"],
                "relayUrl": "https://r", "relayToken": "ogr_x",
                "natsAccountCreds": "oge_bearer", "updatePublicKey": "k",
                "consentedWholeMachine": true, "consentedScreenControl": true
            }
        }"#;
        let exchange: wire::ExchangeResponse = serde_json::from_str(json).expect("parse");
        let proto = exchange.credentials.into_proto();
        assert_eq!(proto.agent_id, "a");
        assert_eq!(proto.workspace_id, "w");
        assert_eq!(proto.nats_credentials, "oge_bearer");
        assert_eq!(proto.nats_urls, vec!["tls://x:4222".to_string()]);
        assert_eq!(proto.relay_token, "ogr_x");
        assert_eq!(proto.update_pubkey, "k");
        assert!(proto.consented_whole_machine);
        assert!(proto.consented_screen_control);
    }

    #[test]
    fn poll_request_serializes_camelcase_device_code() {
        let body = wire::PollRequest {
            device_code: "dev-123".to_string(),
        };
        let value: serde_json::Value = serde_json::to_value(&body).expect("serialize");
        assert_eq!(value["deviceCode"], "dev-123");
        assert!(value.get("device_code").is_none());
    }

    #[test]
    fn os_and_arch_strings_are_lowercase_target_triples() {
        assert_eq!(os_str(Os::Linux), "linux");
        assert_eq!(os_str(Os::Macos), "macos");
        assert_eq!(arch_str(Arch::X8664), "x86_64");
        assert_eq!(arch_str(Arch::Aarch64), "aarch64");
    }
}
