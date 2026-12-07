//! Google Cloud access tokens for the control service, from one cached
//! source ([`Tokens`]) that the host group ([`group`](crate::group)) and,
//! with federation, the archive bucket share.
//!
//! Tokens come from the metadata server (the instance's own service
//! account, or a GKE workload's); for a service off Google Cloud, from a
//! service account's key, with which it signs its own token requests; or,
//! with no key at all, through workload identity federation (an
//! `external_account` credentials file): a token another issuer gives the
//! service, such as the Kubernetes service account token AKS projects into
//! its pod, is exchanged at Google's Security Token Service for a federated
//! access token, and that, when the file names a service account to
//! impersonate, for the account's own token. The subject token is read from
//! its file at each exchange, so the kubelet's rotation of it is followed.

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::Context as _;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use compute_storage::store::ChunkStore;
use ring::rand::SystemRandom;
use ring::signature::{RSA_PKCS1_SHA256, RsaKeyPair};
use rustls::pki_types::PrivatePkcs8KeyDer;
use rustls::pki_types::pem::PemObject as _;
use serde::Deserialize;

/// Where the metadata server is.
pub const METADATA: &str = "http://169.254.169.254";
/// What a key's token is for: the Compute Engine API.
const COMPUTE_SCOPE: &str = "https://www.googleapis.com/auth/compute";
/// What a federated token is for: every API its account's roles allow, as
/// it serves both the Compute Engine API and the archive bucket.
const CLOUD_PLATFORM_SCOPE: &str = "https://www.googleapis.com/auth/cloud-platform";
/// How long a signed token request is good for, at most an hour.
const ASSERTION_LIFETIME: u64 = 3600;
/// How long an impersonated token is asked for when the file names no
/// lifetime: an hour, the most Google gives without an organisation policy.
const IMPERSONATED_LIFETIME: u64 = 3600;
/// How long before its expiry a token is fetched again.
const TOKEN_SLACK: Duration = Duration::from_secs(60);
/// How much of a refused token request's answer an error keeps.
const REFUSAL_SHOWN: usize = 512;

/// Where the API tokens come from.
#[derive(Debug)]
pub enum Credentials {
    /// The metadata server at this URL ([`METADATA`] outside tests).
    Metadata(String),
    /// A service account's key.
    Key(Box<ServiceAccountKey>),
    /// Workload identity federation: no key, a token from another issuer.
    Federated(Box<ExternalAccount>),
}

impl Credentials {
    /// Reads a credentials file's contents: a service account's key, or an
    /// `external_account` file of workload identity federation.
    ///
    /// # Errors
    ///
    /// Another kind of file, or one of these that is not whole.
    pub fn from_json(json: &[u8]) -> anyhow::Result<Self> {
        #[derive(Deserialize)]
        struct Kind {
            #[serde(rename = "type")]
            kind: String,
        }
        let Kind { kind } = serde_json::from_slice(json).context("a credentials file")?;
        match kind.as_str() {
            "external_account" => Ok(Self::Federated(Box::new(ExternalAccount::from_json(json)?))),
            _ => Ok(Self::Key(Box::new(ServiceAccountKey::from_json(json)?))),
        }
    }

    /// Reads the credentials file at `path` ([`Self::from_json`]).
    pub fn from_file(path: &Path) -> anyhow::Result<Self> {
        let json = std::fs::read(path).with_context(|| format!("reading {}", path.display()))?;
        Self::from_json(&json).with_context(|| format!("the credentials file {}", path.display()))
    }

    /// Whether its tokens serve every API (federation's do), not only the
    /// Compute Engine API.
    #[must_use]
    pub fn serves_storage(&self) -> bool {
        matches!(self, Self::Federated(_))
    }
}

/// A service account's key, as Google Cloud writes it to a key file
/// (`gcloud iam service-accounts keys create`). Its account signs its own
/// token requests (OAuth 2.0's JWT bearer grant).
pub struct ServiceAccountKey {
    email: String,
    key_id: Option<String>,
    token_uri: String,
    key: RsaKeyPair,
}

impl fmt::Debug for ServiceAccountKey {
    /// Never shows the key.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ServiceAccountKey")
            .field("email", &self.email)
            .field("key_id", &self.key_id)
            .field("token_uri", &self.token_uri)
            .finish_non_exhaustive()
    }
}

#[derive(Deserialize)]
struct KeyFile {
    #[serde(rename = "type")]
    kind: String,
    client_email: String,
    #[serde(default)]
    private_key_id: Option<String>,
    private_key: String,
    token_uri: String,
}

impl ServiceAccountKey {
    /// Reads a key file's contents.
    ///
    /// # Errors
    ///
    /// It is not a service account key file (federation's files are read
    /// by [`Credentials::from_json`]), or its key is not an RSA key in
    /// PKCS #8.
    pub fn from_json(json: &[u8]) -> anyhow::Result<Self> {
        let file: KeyFile = serde_json::from_slice(json).context("a service account key file")?;
        anyhow::ensure!(
            file.kind == "service_account",
            "a credentials file of type {:?}, not a service account key",
            file.kind
        );
        let der = PrivatePkcs8KeyDer::from_pem_slice(file.private_key.as_bytes())
            .map_err(|error| anyhow::anyhow!("the key file's private key: {error}"))?;
        let key = RsaKeyPair::from_pkcs8(der.secret_pkcs8_der())
            .map_err(|error| anyhow::anyhow!("the key file's private key: {error}"))?;
        Ok(Self {
            email: file.client_email,
            key_id: file.private_key_id,
            token_uri: file.token_uri,
            key,
        })
    }

    /// The signed token request for the Compute Engine API at Unix time
    /// `now`.
    fn assertion(&self, now: u64) -> anyhow::Result<String> {
        let mut header = serde_json::json!({"alg": "RS256", "typ": "JWT"});
        if let Some(kid) = &self.key_id {
            header["kid"] = kid.as_str().into();
        }
        let claims = serde_json::json!({
            "iss": self.email,
            "scope": COMPUTE_SCOPE,
            "aud": self.token_uri,
            "iat": now,
            "exp": now + ASSERTION_LIFETIME,
        });
        let signed = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(header.to_string()),
            URL_SAFE_NO_PAD.encode(claims.to_string())
        );
        let mut signature = vec![0; self.key.public().modulus_len()];
        self.key
            .sign(
                &RSA_PKCS1_SHA256,
                &SystemRandom::new(),
                signed.as_bytes(),
                &mut signature,
            )
            .map_err(|_| anyhow::anyhow!("signing a token request failed"))?;
        Ok(format!("{signed}.{}", URL_SAFE_NO_PAD.encode(signature)))
    }
}

/// Workload identity federation's credentials file (`type`
/// `external_account`, as `gcloud iam workload-identity-pools
/// create-cred-config` writes one), with a subject token from a file.
#[derive(Debug)]
pub struct ExternalAccount {
    /// The pool provider the subject token is exchanged at, as
    /// `//iam.googleapis.com/projects/N/locations/global/workloadIdentityPools/P/providers/R`.
    audience: String,
    subject_token_type: String,
    token_url: String,
    /// The account's `generateAccessToken` URL, when the federated token is
    /// exchanged for a service account's.
    impersonation_url: Option<String>,
    lifetime: u64,
    subject: SubjectToken,
}

/// Where the subject token is read.
#[derive(Debug)]
struct SubjectToken {
    file: PathBuf,
    /// The JSON field holding it, when the file is JSON; text otherwise.
    field: Option<String>,
}

#[derive(Deserialize)]
struct ExternalFile {
    audience: String,
    subject_token_type: String,
    token_url: String,
    #[serde(default)]
    service_account_impersonation_url: Option<String>,
    #[serde(default)]
    service_account_impersonation: Option<ImpersonationFile>,
    credential_source: SourceFile,
}

#[derive(Deserialize)]
struct ImpersonationFile {
    #[serde(default)]
    token_lifetime_seconds: Option<u64>,
}

#[derive(Deserialize)]
struct SourceFile {
    #[serde(default)]
    file: Option<PathBuf>,
    #[serde(default)]
    format: Option<FormatFile>,
}

#[derive(Deserialize)]
struct FormatFile {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    subject_token_field_name: Option<String>,
}

impl ExternalAccount {
    /// Reads an `external_account` file's contents.
    ///
    /// # Errors
    ///
    /// A field is missing, or its subject token comes from anywhere but a
    /// file (a URL, an executable or AWS are not supported).
    pub fn from_json(json: &[u8]) -> anyhow::Result<Self> {
        let file: ExternalFile =
            serde_json::from_slice(json).context("a workload identity federation file")?;
        let Some(path) = file.credential_source.file else {
            anyhow::bail!(
                "only a subject token from a file (credential_source.file) is supported, such as \
                 a projected Kubernetes service account token"
            );
        };
        let field = match file.credential_source.format {
            None => None,
            Some(format) if format.kind == "text" => None,
            Some(format) if format.kind == "json" => Some(
                format
                    .subject_token_field_name
                    .context("a json subject token names its subject_token_field_name")?,
            ),
            Some(format) => anyhow::bail!("a subject token of format {:?}", format.kind),
        };
        let lifetime = file
            .service_account_impersonation
            .and_then(|impersonation| impersonation.token_lifetime_seconds)
            .unwrap_or(IMPERSONATED_LIFETIME);
        anyhow::ensure!(
            (600..=43_200).contains(&lifetime),
            "an impersonated token lives 600 to 43200 seconds, not {lifetime}"
        );
        Ok(Self {
            audience: file.audience,
            subject_token_type: file.subject_token_type,
            token_url: file.token_url,
            impersonation_url: file
                .service_account_impersonation_url
                .filter(|url| !url.is_empty()),
            lifetime,
            subject: SubjectToken { file: path, field },
        })
    }

    /// The subject token, as its file holds it now.
    fn subject_token(&self) -> anyhow::Result<String> {
        let SubjectToken { file, field } = &self.subject;
        let text = std::fs::read_to_string(file)
            .with_context(|| format!("reading the subject token {}", file.display()))?;
        let token = match field {
            None => text.trim().to_owned(),
            Some(field) => serde_json::from_str::<serde_json::Value>(&text)
                .with_context(|| format!("the subject token file {}", file.display()))?
                .get(field)
                .and_then(serde_json::Value::as_str)
                .with_context(|| format!("{} holds no {field:?}", file.display()))?
                .to_owned(),
        };
        anyhow::ensure!(
            !token.is_empty(),
            "the subject token {} is empty",
            file.display()
        );
        Ok(token)
    }
}

#[derive(Deserialize)]
struct Token {
    access_token: String,
    expires_in: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Impersonated {
    access_token: String,
}

/// Access tokens from [`Credentials`], each kept until it nears its expiry
/// and fetched by one caller at a time: callers that find it stale wait for
/// the one fetch instead of each making their own.
pub struct Tokens {
    http: reqwest::Client,
    credentials: Credentials,
    cached: tokio::sync::Mutex<Option<(String, Instant)>>,
}

impl fmt::Debug for Tokens {
    /// Never shows a token.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Tokens")
            .field("credentials", &self.credentials)
            .finish_non_exhaustive()
    }
}

impl Tokens {
    /// Tokens from `credentials`.
    pub fn new(credentials: Credentials) -> anyhow::Result<Self> {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .context("an HTTP client")?;
        Ok(Self {
            http,
            credentials,
            cached: tokio::sync::Mutex::new(None),
        })
    }

    /// Where they come from.
    #[must_use]
    pub fn credentials(&self) -> &Credentials {
        &self.credentials
    }

    /// A current access token.
    pub async fn token(&self) -> anyhow::Result<String> {
        let mut cached = self.cached.lock().await;
        if let Some((token, until)) = &*cached
            && Instant::now() < *until
        {
            return Ok(token.clone());
        }
        // A token's life is counted from before it was asked for, so its
        // expiry here errs early.
        let asked = Instant::now();
        let (token, lifetime) = self.fetch().await?;
        let until = asked + lifetime.saturating_sub(TOKEN_SLACK);
        *cached = Some((token.clone(), until));
        Ok(token)
    }

    /// A new token and how long it lives.
    async fn fetch(&self) -> anyhow::Result<(String, Duration)> {
        let request = match &self.credentials {
            Credentials::Metadata(metadata) => self
                .http
                .get(format!(
                    "{}/computeMetadata/v1/instance/service-accounts/default/token",
                    metadata.trim_end_matches('/')
                ))
                .header("Metadata-Flavor", "Google"),
            Credentials::Key(key) => {
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .context("the clock is before 1970")?
                    .as_secs();
                let body = form_urlencoded::Serializer::new(String::new())
                    .append_pair("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer")
                    .append_pair("assertion", &key.assertion(now)?)
                    .finish();
                self.form(&key.token_uri, body)
            }
            Credentials::Federated(account) => return self.federated(account).await,
        };
        let token: Token = request.send().await?.error_for_status()?.json().await?;
        Ok((token.access_token, Duration::from_secs(token.expires_in)))
    }

    fn form(&self, url: &str, body: String) -> reqwest::RequestBuilder {
        self.http
            .post(url)
            .header(
                reqwest::header::CONTENT_TYPE,
                "application/x-www-form-urlencoded",
            )
            .body(body)
    }

    /// Exchanges the subject token for a federated token, and that for the
    /// impersonated account's when the file names one.
    async fn federated(&self, account: &ExternalAccount) -> anyhow::Result<(String, Duration)> {
        let body = form_urlencoded::Serializer::new(String::new())
            .append_pair(
                "grant_type",
                "urn:ietf:params:oauth:grant-type:token-exchange",
            )
            .append_pair("audience", &account.audience)
            .append_pair("scope", CLOUD_PLATFORM_SCOPE)
            .append_pair(
                "requested_token_type",
                "urn:ietf:params:oauth:token-type:access_token",
            )
            .append_pair("subject_token", &account.subject_token()?)
            .append_pair("subject_token_type", &account.subject_token_type)
            .finish();
        let response = self.form(&account.token_url, body).send().await?;
        let federated: Token = refused_says(response, "exchanging the subject token")
            .await?
            .json()
            .await?;
        let Some(url) = &account.impersonation_url else {
            return Ok((
                federated.access_token,
                Duration::from_secs(federated.expires_in),
            ));
        };
        let response = self
            .http
            .post(url)
            .bearer_auth(&federated.access_token)
            .json(&serde_json::json!({
                "scope": [CLOUD_PLATFORM_SCOPE],
                "lifetime": format!("{}s", account.lifetime),
            }))
            .send()
            .await?;
        let impersonated: Impersonated =
            refused_says(response, "impersonating the service account")
                .await?
                .json()
                .await?;
        // It lives as long as it was asked to.
        Ok((
            impersonated.access_token,
            Duration::from_secs(account.lifetime),
        ))
    }
}

impl compute_storage::gcp_tokens::GcpTokens for Tokens {
    fn token(
        &self,
    ) -> futures::future::BoxFuture<'_, Result<String, compute_storage::gcp_tokens::TokenError>>
    {
        Box::pin(async move { Tokens::token(self).await.map_err(Into::into) })
    }
}

/// Federated tokens from the credentials file at `path`, if it is
/// federation's (`external_account`); `None` for any other file, which is
/// left to what reads it already (the group's key, or the object store
/// library's own credential chain for the archive), so those work as they
/// did.
///
/// # Errors
///
/// The file cannot be read, or is federation's but not whole.
pub fn federated(path: &Path) -> anyhow::Result<Option<Arc<Tokens>>> {
    #[derive(Deserialize)]
    struct Kind {
        #[serde(rename = "type", default)]
        kind: String,
    }
    let json = std::fs::read(path).with_context(|| format!("reading {}", path.display()))?;
    let Ok(Kind { kind }) = serde_json::from_slice(&json) else {
        return Ok(None);
    };
    if kind != "external_account" {
        return Ok(None);
    }
    let account = ExternalAccount::from_json(&json)
        .with_context(|| format!("the credentials file {}", path.display()))?;
    Ok(Some(Arc::new(Tokens::new(Credentials::Federated(
        Box::new(account),
    ))?)))
}

/// [`federated`] for the file `GOOGLE_APPLICATION_CREDENTIALS` names, if
/// it names one and something of `urls` is in Cloud Storage (`gs://`):
/// the file is read only when Google Cloud is used, so one a service
/// does not need (another cloud's archive) cannot stop it starting.
pub fn federated_from_env(urls: &[&str]) -> anyhow::Result<Option<Arc<Tokens>>> {
    if !urls.iter().any(|url| in_cloud_storage(url)) {
        return Ok(None);
    }
    match std::env::var_os("GOOGLE_APPLICATION_CREDENTIALS") {
        Some(path) if !path.is_empty() => federated(Path::new(&path)),
        _ => Ok(None),
    }
}

/// Whether store `url` is in Cloud Storage, which alone takes Google
/// Cloud's tokens.
#[must_use]
pub fn in_cloud_storage(url: &str) -> bool {
    url.starts_with("gs://")
}

/// The archive store at `url`: a Cloud Storage one with `tokens` when they
/// serve storage (federation's), so the group and the archive share one
/// token source; any other as [`ChunkStore::from_url`] opens it.
pub fn chunk_store(url: &str, tokens: Option<&Arc<Tokens>>) -> anyhow::Result<ChunkStore> {
    let store = match tokens.filter(|tokens| tokens.credentials().serves_storage()) {
        Some(tokens) => ChunkStore::from_url_with_gcp_tokens(url, tokens.clone()),
        None => ChunkStore::from_url(url),
    };
    store
        .with_context(|| format!("the archive store {url}"))?
        .with_context(|| format!("{url} names no object store"))
}

/// `response` if it succeeded; otherwise an error with what the token
/// service said, which names why (an audience or subject it refused).
async fn refused_says(
    response: reqwest::Response,
    what: &str,
) -> anyhow::Result<reqwest::Response> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let said = response.text().await.unwrap_or_default();
    let said: String = said.chars().take(REFUSAL_SHOWN).collect();
    anyhow::bail!("{what} was refused ({status}): {said}")
}
