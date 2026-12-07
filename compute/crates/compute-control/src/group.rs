//! A Google Cloud managed instance group of hosts, which the leader grows
//! before spare memory runs out and shrinks by removing a drained host,
//! and whose instances it fences before it gives up on one.
//!
//! The service reads the group's target size and base instance name, sets
//! its size, removes an instance from it, and resets, reads and starts its
//! instances, through the Compute Engine API. Its tokens come from the
//! metadata server (the
//! instance's own service account, or a GKE workload's), or, for a service
//! that runs off Google Cloud, from a service account key file, with
//! which it signs its own token requests ([`Credentials`]). Hosts belong to
//! the group by name: the group names its instances after its base name.
//! Only zonal groups are supported: their instances live in the group's
//! zone.

use std::fmt;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::Context as _;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use compute_protocol::fleet::Boot;
use ring::rand::SystemRandom;
use ring::signature::{RSA_PKCS1_SHA256, RsaKeyPair};
use rustls::pki_types::PrivatePkcs8KeyDer;
use rustls::pki_types::pem::PemObject as _;
use serde::Deserialize;

/// Where the Compute Engine API is.
pub const COMPUTE_API: &str = "https://compute.googleapis.com";
/// Where the metadata server is.
pub const METADATA: &str = "http://169.254.169.254";
/// What a key's token is for: the Compute Engine API.
const SCOPE: &str = "https://www.googleapis.com/auth/compute";
/// How long a signed token request is good for, at most an hour.
const ASSERTION_LIFETIME: u64 = 3600;

/// How long before its expiry a token is fetched again.
const TOKEN_SLACK: Duration = Duration::from_secs(60);

/// Where the group's API tokens come from.
#[derive(Debug)]
pub enum Credentials {
    /// The metadata server at this URL ([`METADATA`] outside tests).
    Metadata(String),
    /// A service account's key.
    Key(Box<ServiceAccountKey>),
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
    /// It is not a service account key file (other credential files, such
    /// as workload identity federation's, are not supported), or its key
    /// is not an RSA key in PKCS #8.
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
            "scope": SCOPE,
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

/// A managed instance group.
#[derive(Debug)]
pub struct GcpGroup {
    http: reqwest::Client,
    api: String,
    credentials: Credentials,
    /// Its resource path, such as
    /// `projects/p/zones/z/instanceGroupManagers/hosts`.
    path: String,
    token: Mutex<Option<(String, Instant)>>,
}

/// What the leader reads of the group.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Described {
    /// How many instances it is asked to have.
    pub target_size: u32,
    /// The name its instances' names start with, followed by a dash.
    pub base_instance_name: String,
    /// The instance template it makes new instances from.
    #[serde(default)]
    pub instance_template: Option<String>,
}

#[derive(Deserialize)]
struct Token {
    access_token: String,
    expires_in: u64,
}

/// What a fence found or did to a host's instance. In every case nothing
/// the host ran before the fence runs any more.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fenced {
    /// The instance no longer exists.
    Gone,
    /// It is stopped, and stays so until started.
    Stopped,
    /// It was reset: its memory is gone and it boots afresh, keeping its
    /// disks.
    Reset,
    /// Its machine restarted since the host's registration: the instance
    /// says it runs a later boot, so nothing the host ran then runs any
    /// more, and it is left as it is.
    Restarted,
}

#[derive(Deserialize)]
struct Instance {
    status: String,
}

/// When an instance was made, and from what, as the API reads it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MadeRead {
    creation_timestamp: String,
    /// The instance's unique id.
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    metadata: MetadataRead,
}

#[derive(Default, Deserialize)]
struct MetadataRead {
    #[serde(default)]
    items: Vec<MetadataItem>,
}

#[derive(Deserialize)]
struct MetadataItem {
    key: String,
    #[serde(default)]
    value: String,
}

/// When an instance was made, and the template its group made it from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Made {
    /// Milliseconds since the Unix epoch.
    pub at_ms: u64,
    /// The instance's unique id, if the cloud said: one made again under
    /// the same name has another.
    pub id: Option<String>,
    /// The template's name (the last part of its path), as the group noted
    /// it on the instance (`instance-template` metadata); none if not noted.
    pub template: Option<String>,
}

/// The name of instance template `path`: its last part, so that a path by
/// project number and a URL by project name compare equal.
#[must_use]
pub fn template_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// A guest attribute, as the API reads one.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GuestAttribute {
    variable_value: String,
}

/// The guest attribute a host writes the boot of its machine to.
const BOOT_ATTRIBUTE: &str = "compute/boot";

#[derive(Deserialize)]
struct Operation {
    name: String,
    status: String,
    #[serde(default)]
    error: Option<serde_json::Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Managed {
    #[serde(default)]
    managed_instances: Vec<ManagedInstance>,
    #[serde(default)]
    next_page_token: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManagedInstance {
    instance: String,
    /// The instance's unique id (a number, written as a string); none
    /// while the group has not made it yet.
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    instance_status: Option<String>,
    /// What the group itself is doing to the instance, `NONE` when nothing
    /// (recreating it, as its autohealing does, or deleting, starting or
    /// stopping it).
    #[serde(default)]
    current_action: Option<String>,
}

/// What starting an instance came to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Started {
    /// It was asked to start.
    Asked,
    /// It no longer exists: the group deleted it, as it does to recreate
    /// it, and nothing is left to start.
    Gone,
}

/// One instance of the group.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Member {
    /// Its instance name.
    pub name: String,
    /// Its instance's unique id, if the group said: an instance the group
    /// makes again under the same name (recreating it) has a new one.
    pub id: Option<String>,
    /// Whether it is stopped.
    pub stopped: bool,
    /// Whether the group itself is doing nothing to it. One it is
    /// recreating, deleting or starting is left to it: starting it
    /// meanwhile races the group, and fails once the group has deleted it.
    pub idle: bool,
    /// Whether the group is removing it (deleting or abandoning it): it
    /// holds no place in the group's size, and what its host has counts
    /// for nothing.
    pub leaving: bool,
}

/// How often a fence looks again at an instance or operation.
const POLL_EVERY: Duration = Duration::from_secs(1);
/// How long removing an instance from the group may take to be accepted.
const REMOVE_WITHIN: Duration = Duration::from_secs(120);

impl GcpGroup {
    /// The group at resource `path`, reached through `api` ([`COMPUTE_API`]
    /// outside tests) with tokens from `credentials`.
    pub fn new(path: &str, api: &str, credentials: Credentials) -> anyhow::Result<Self> {
        anyhow::ensure!(
            path.starts_with("projects/")
                && path.contains("/zones/")
                && path.contains("/instanceGroupManagers/"),
            "a group is named projects/…/zones/…/instanceGroupManagers/…, not {path}"
        );
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .context("an HTTP client")?;
        Ok(Self {
            http,
            api: api.trim_end_matches('/').to_owned(),
            credentials,
            path: path.trim_matches('/').to_owned(),
            token: Mutex::new(None),
        })
    }

    async fn token(&self) -> anyhow::Result<String> {
        {
            let token = self
                .token
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some((token, until)) = &*token
                && Instant::now() < *until
            {
                return Ok(token.clone());
            }
        }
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
                self.http
                    .post(&key.token_uri)
                    .header(
                        reqwest::header::CONTENT_TYPE,
                        "application/x-www-form-urlencoded",
                    )
                    .body(body)
            }
        };
        let token: Token = request.send().await?.error_for_status()?.json().await?;
        let until =
            Instant::now() + Duration::from_secs(token.expires_in).saturating_sub(TOKEN_SLACK);
        *self
            .token
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some((token.access_token.clone(), until));
        Ok(token.access_token)
    }

    /// The group's target size and base name.
    pub async fn describe(&self) -> anyhow::Result<Described> {
        let token = self.token().await?;
        let url = format!("{}/compute/v1/{}", self.api, self.path);
        Ok(self
            .http
            .get(url)
            .bearer_auth(token)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?)
    }

    /// Asks the group for `size` instances in all.
    pub async fn resize(&self, size: u32) -> anyhow::Result<()> {
        let token = self.token().await?;
        let url = format!("{}/compute/v1/{}/resize", self.api, self.path);
        self.http
            .post(url)
            .query(&[("size", size)])
            .bearer_auth(token)
            .header(reqwest::header::CONTENT_LENGTH, 0)
            .send()
            .await?
            .error_for_status()?;
        Ok(())
    }

    /// Deletes instance `name` from the group, which leaves the group one
    /// smaller: the group does not replace it. Returns once the group has
    /// accepted it, within [`REMOVE_WITHIN`]; the machine itself goes
    /// after that. An instance the group no longer lists is skipped, so
    /// asking again is safe. Needs only what resizing the group needs
    /// (`compute.instanceGroupManagers.update`).
    pub async fn remove(&self, name: &str) -> anyhow::Result<()> {
        let token = self.token().await?;
        let url = format!("{}/compute/v1/{}/deleteInstances", self.api, self.path);
        let body = serde_json::json!({
            "instances": [format!("{}/instances/{name}", self.zone())],
            "skipInstancesOnValidationError": true,
        });
        let operation: Operation = self
            .http
            .post(url)
            .bearer_auth(token)
            .json(&body)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        self.finish(operation, Instant::now() + REMOVE_WITHIN).await
    }

    /// The zone's resource path, such as `projects/p/zones/z`.
    fn zone(&self) -> &str {
        self.path
            .split("/instanceGroupManagers/")
            .next()
            .unwrap_or(&self.path)
    }

    fn instance_url(&self, name: &str) -> String {
        format!("{}/compute/v1/{}/instances/{name}", self.api, self.zone())
    }

    /// The status of instance `name`, or `None` if it does not exist.
    async fn status(&self, name: &str) -> anyhow::Result<Option<String>> {
        let token = self.token().await?;
        let response = self
            .http
            .get(self.instance_url(name))
            .bearer_auth(token)
            .send()
            .await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let instance: Instance = response.error_for_status()?.json().await?;
        Ok(Some(instance.status))
    }

    /// When instance `name` was made, and from which template, or `None` if
    /// it does not exist: the age and source of what its host runs (image,
    /// kernel and bundle). Needs only `compute.instances.get`, which
    /// fencing needs too.
    pub async fn made(&self, name: &str) -> anyhow::Result<Option<Made>> {
        let token = self.token().await?;
        let response = self
            .http
            .get(self.instance_url(name))
            .bearer_auth(token)
            .send()
            .await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let made: MadeRead = response.error_for_status()?.json().await?;
        let at = time::OffsetDateTime::parse(
            &made.creation_timestamp,
            &time::format_description::well_known::Rfc3339,
        )
        .with_context(|| format!("{name}'s creation time {:?}", made.creation_timestamp))?;
        let template = made
            .metadata
            .items
            .into_iter()
            .find(|item| item.key == "instance-template")
            .map(|item| template_name(&item.value).to_owned());
        Ok(Some(Made {
            at_ms: u64::try_from(at.unix_timestamp_nanos() / 1_000_000).unwrap_or(0),
            id: made.id,
            template,
        }))
    }

    /// Whether instance `name` may still hold the memory of its host's
    /// registration from the machine's boot `boot`, if the registration
    /// named one: it runs, or may (starting, as one resuming from a
    /// suspend does, suspended, or being repaired), and it has not
    /// restarted since ([`Self::restarted_since`]). One gone, stopped or
    /// stopping holds nothing.
    pub async fn may_hold_memory(&self, name: &str, boot: Option<&Boot>) -> anyhow::Result<bool> {
        let holds = self
            .status(name)
            .await?
            .is_some_and(|status| !matches!(status.as_str(), "TERMINATED" | "STOPPING"));
        Ok(holds && !self.restarted_since(name, boot).await)
    }

    /// Whether instance `name`'s machine has restarted since boot `boot`:
    /// its guest attribute names a boot counted later ([`Boot::follows`]).
    /// Only software on the machine writes it, its host's agent as it
    /// starts, which names a boot only once the attribute took it and
    /// counts each boot on from the one there, so a boot counted later
    /// there means the one named has ended, and every VM with it. One
    /// counted earlier may be one written before the registration, so it
    /// proves nothing; nor does a boot to compare missing, or an attribute
    /// that cannot be read.
    pub async fn restarted_since(&self, name: &str, boot: Option<&Boot>) -> bool {
        let Some(boot) = boot else {
            return false;
        };
        match self.boot(name).await {
            Ok(Some(now)) => now.follows(boot),
            Ok(None) => false,
            Err(error) => {
                tracing::warn!(%error, %name, "reading an instance's boot failed");
                false
            }
        }
    }

    /// The boot instance `name`'s host last wrote to its guest attribute,
    /// or `None` if there is none to read (guest attributes off, or not
    /// written yet).
    async fn boot(&self, name: &str) -> anyhow::Result<Option<Boot>> {
        let token = self.token().await?;
        let response = self
            .http
            .get(format!("{}/getGuestAttributes", self.instance_url(name)))
            .query(&[("variableKey", BOOT_ATTRIBUTE)])
            .bearer_auth(token)
            .send()
            .await?;
        // Not written, the instance gone, or guest attributes off.
        if matches!(
            response.status(),
            reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::BAD_REQUEST
        ) {
            return Ok(None);
        }
        let attribute: GuestAttribute = response.error_for_status()?.json().await?;
        let boot = serde_json::from_str(&attribute.variable_value)
            .with_context(|| format!("reading the boot {:?}", attribute.variable_value))?;
        Ok(Some(boot))
    }

    /// Asks for `action` (`reset`, `stop` or `start`) on instance `name`.
    async fn act(&self, name: &str, action: &str) -> anyhow::Result<Operation> {
        let token = self.token().await?;
        Ok(self
            .http
            .post(format!("{}/{action}", self.instance_url(name)))
            .bearer_auth(token)
            .header(reqwest::header::CONTENT_LENGTH, 0)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?)
    }

    /// Waits for `operation` to be done, until `deadline`; an error if it
    /// failed or did not finish in time.
    async fn finish(&self, mut operation: Operation, deadline: Instant) -> anyhow::Result<()> {
        loop {
            if operation.status == "DONE" {
                return match operation.error {
                    None => Ok(()),
                    Some(error) => Err(anyhow::anyhow!(
                        "operation {} failed: {error}",
                        operation.name
                    )),
                };
            }
            anyhow::ensure!(
                Instant::now() < deadline,
                "operation {} not done in time",
                operation.name
            );
            tokio::time::sleep(POLL_EVERY).await;
            let token = self.token().await?;
            let url = format!(
                "{}/compute/v1/{}/operations/{}",
                self.api,
                self.zone(),
                operation.name
            );
            operation = self
                .http
                .get(url)
                .bearer_auth(token)
                .send()
                .await?
                .error_for_status()?
                .json()
                .await?;
        }
    }

    /// Makes sure nothing that ran on instance `name` under its host's
    /// registration from the machine's boot `boot` (if it named one) runs
    /// any more, within `within`: resets it once it runs, stops it if it is
    /// suspended (which would keep its memory), and finds it already
    /// fenced only if it is stopped or gone, or if it runs or is suspended
    /// under a later boot ([`Self::restarted_since`]). Meanwhile it waits:
    /// while the instance starts, stops, suspends or is repaired. A
    /// starting instance is not taken as fenced, since one resuming from a
    /// suspend passes through the same states with its memory kept. An
    /// error proves nothing: the host may still run.
    pub async fn fence(
        &self,
        name: &str,
        boot: Option<&Boot>,
        within: Duration,
    ) -> anyhow::Result<Fenced> {
        let deadline = Instant::now() + within;
        loop {
            let Some(status) = self.status(name).await? else {
                return Ok(Fenced::Gone);
            };
            if matches!(status.as_str(), "RUNNING" | "SUSPENDED")
                && self.restarted_since(name, boot).await
            {
                return Ok(Fenced::Restarted);
            }
            match status.as_str() {
                "TERMINATED" => return Ok(Fenced::Stopped),
                "RUNNING" => {
                    let operation = self.act(name, "reset").await?;
                    self.finish(operation, deadline).await?;
                    return Ok(Fenced::Reset);
                }
                "SUSPENDED" => {
                    let operation = self.act(name, "stop").await?;
                    self.finish(operation, deadline).await?;
                }
                // Starting or resuming (`PROVISIONING`, `STAGING`),
                // stopping, suspending or being repaired: look again.
                _ => {}
            }
            anyhow::ensure!(
                Instant::now() < deadline,
                "{name} still {status} after {within:?}"
            );
            tokio::time::sleep(POLL_EVERY).await;
        }
    }

    /// Starts stopped instance `name`, without waiting for it to run. An
    /// instance that no longer exists is [`Started::Gone`], not an error.
    pub async fn start(&self, name: &str) -> anyhow::Result<Started> {
        let token = self.token().await?;
        let response = self
            .http
            .post(format!("{}/start", self.instance_url(name)))
            .bearer_auth(token)
            .header(reqwest::header::CONTENT_LENGTH, 0)
            .send()
            .await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(Started::Gone);
        }
        response.error_for_status()?;
        Ok(Started::Asked)
    }

    /// The group's instances, as its manager lists them.
    pub async fn members(&self) -> anyhow::Result<Vec<Member>> {
        let mut members = Vec::new();
        let mut page: Option<String> = None;
        loop {
            let token = self.token().await?;
            let mut request = self
                .http
                .post(format!(
                    "{}/compute/v1/{}/listManagedInstances",
                    self.api, self.path
                ))
                .bearer_auth(token)
                .header(reqwest::header::CONTENT_LENGTH, 0);
            if let Some(page) = &page {
                request = request.query(&[("pageToken", page)]);
            }
            let managed: Managed = request.send().await?.error_for_status()?.json().await?;
            members.extend(managed.managed_instances.into_iter().filter_map(|managed| {
                let name = managed.instance.rsplit('/').next()?.to_owned();
                let action = managed.current_action.as_deref();
                Some(Member {
                    name,
                    id: managed.id,
                    stopped: managed.instance_status.as_deref() == Some("TERMINATED"),
                    // A refresh changes nothing the host runs, and one that
                    // needs a restart to apply (a new template's metadata,
                    // under an update policy that allows only refreshes)
                    // stays listed for good: it holds nothing up.
                    idle: action.is_none_or(|action| matches!(action, "NONE" | "REFRESHING")),
                    leaving: matches!(action, Some("DELETING" | "ABANDONING")),
                })
            }));
            match managed.next_page_token {
                Some(next) if !next.is_empty() => page = Some(next),
                _ => return Ok(members),
            }
        }
    }
}
