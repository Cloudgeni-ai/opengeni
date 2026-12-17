//! A Google Cloud managed instance group of hosts, which the leader grows
//! before spare memory runs out and shrinks by removing a drained host,
//! and whose instances it fences before it gives up on one.
//!
//! The service reads the group's target size and base instance name, sets
//! its size, removes an instance from it, and resets, reads and starts its
//! instances, through the Compute Engine API, with tokens from
//! [`Tokens`](crate::gcp_auth::Tokens). Hosts belong to the group by name:
//! the group names its instances after its base name.
//!
//! A group is zonal (`projects/P/zones/Z/instanceGroupManagers/N`), its
//! instances all in its zone, or regional
//! (`projects/P/regions/R/instanceGroupManagers/N`), its instances spread
//! over the zones its distribution policy names. An instance's name is
//! unique only within its zone, so a regional group takes each instance's
//! zone from its own listing, which names the instance it manages, and
//! acts on the instance there: another machine of the same name in another
//! zone is never taken for it. One the group does not list is acted on
//! only where it is the one instance of that name in the group's zones.
//! An operation on the group itself is the region's, one on an instance
//! its zone's.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::Context as _;
use compute_protocol::fleet::Boot;
use serde::Deserialize;

pub use crate::gcp_auth::{Credentials, METADATA, ServiceAccountKey, Tokens};

/// Where the Compute Engine API is.
pub const COMPUTE_API: &str = "https://compute.googleapis.com";

mod managed;
pub use managed::ManagedGroup;

/// Cloud operations only. One elected leader owns policy, draining and
/// lease recovery across all providers. A failed fence is never proof.
#[async_trait::async_trait]
pub trait HostGroup: std::fmt::Debug + Send + Sync {
    async fn describe(&self) -> anyhow::Result<Described>;
    async fn members(&self) -> anyhow::Result<Vec<Member>>;
    async fn resize(&self, size: u32) -> anyhow::Result<()>;
    async fn remove(&self, name: &str) -> anyhow::Result<()>;
    async fn made(&self, name: &str) -> anyhow::Result<Option<Made>>;
    async fn may_hold_memory(&self, name: &str, boot: Option<&Boot>) -> anyhow::Result<bool>;
    async fn fence(
        &self,
        name: &str,
        boot: Option<&Boot>,
        within: Duration,
    ) -> anyhow::Result<Fenced>;
    async fn start(&self, name: &str) -> anyhow::Result<Started>;
    /// Zero for groups whose hosts bootstrap their own identity.
    fn enrollment_concurrency(&self) -> u32 {
        0
    }
    async fn enroll(&self, _member: &Member) -> anyhow::Result<()> {
        Ok(())
    }
}

#[async_trait::async_trait]
impl HostGroup for GcpGroup {
    async fn describe(&self) -> anyhow::Result<Described> {
        self.describe().await
    }
    async fn members(&self) -> anyhow::Result<Vec<Member>> {
        self.members().await
    }
    async fn resize(&self, size: u32) -> anyhow::Result<()> {
        self.resize(size).await
    }
    async fn remove(&self, name: &str) -> anyhow::Result<()> {
        self.remove(name).await
    }
    async fn made(&self, name: &str) -> anyhow::Result<Option<Made>> {
        self.made(name).await
    }
    async fn may_hold_memory(&self, name: &str, boot: Option<&Boot>) -> anyhow::Result<bool> {
        self.may_hold_memory(name, boot).await
    }
    async fn fence(
        &self,
        name: &str,
        boot: Option<&Boot>,
        within: Duration,
    ) -> anyhow::Result<Fenced> {
        self.fence(name, boot, within).await
    }
    async fn start(&self, name: &str) -> anyhow::Result<Started> {
        self.start(name).await
    }
}

/// Where a group is, and so its instances.
#[derive(Debug)]
enum Location {
    /// A zonal group's zone, as `projects/p/zones/z`.
    Zone(String),
    /// A regional group's region, as `projects/p/regions/r`, and the zones
    /// it spreads over and its instances are in, as its listing last said.
    Region {
        region: String,
        zones: Mutex<Option<Vec<String>>>,
        /// Each listed instance's zone, as `projects/p/zones/z`, by name.
        found: Mutex<HashMap<String, String>>,
    },
}

/// A managed instance group.
#[derive(Debug)]
pub struct GcpGroup {
    http: reqwest::Client,
    api: String,
    tokens: Arc<Tokens>,
    /// Its resource path, such as
    /// `projects/p/zones/z/instanceGroupManagers/hosts`.
    path: String,
    location: Location,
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

/// What a regional group's resource says of the zones it spreads over.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Distributed {
    #[serde(default)]
    distribution_policy: Option<DistributionPolicy>,
}

#[derive(Deserialize)]
struct DistributionPolicy {
    #[serde(default)]
    zones: Vec<DistributionZone>,
}

#[derive(Deserialize)]
struct DistributionZone {
    zone: String,
}

/// The resource path, `projects/…`, of a resource's URL or path.
fn resource_path(url: &str) -> Option<&str> {
    let at = url.find("projects/")?;
    Some(url[at..].trim_end_matches('/'))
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
        Self::with_tokens(path, api, Arc::new(Tokens::new(credentials)?))
    }

    /// The group at resource `path`, reached through `api` with `tokens`,
    /// which other clients, such as the archive's, may share.
    pub fn with_tokens(path: &str, api: &str, tokens: Arc<Tokens>) -> anyhow::Result<Self> {
        let path = path.trim_matches('/');
        let parts: Vec<&str> = path.split('/').collect();
        let location = match parts.as_slice() {
            [
                "projects",
                project,
                "zones",
                zone,
                "instanceGroupManagers",
                name,
            ] if [project, zone, name].iter().all(|part| !part.is_empty()) => {
                Location::Zone(format!("projects/{project}/zones/{zone}"))
            }
            [
                "projects",
                project,
                "regions",
                region,
                "instanceGroupManagers",
                name,
            ] if [project, region, name].iter().all(|part| !part.is_empty()) => Location::Region {
                region: format!("projects/{project}/regions/{region}"),
                zones: Mutex::new(None),
                found: Mutex::new(HashMap::new()),
            },
            _ => anyhow::bail!(
                "a group is named projects/…/zones/…/instanceGroupManagers/… or \
                 projects/…/regions/…/instanceGroupManagers/…, not {path}"
            ),
        };
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .context("an HTTP client")?;
        Ok(Self {
            http,
            api: api.trim_end_matches('/').to_owned(),
            tokens,
            path: path.to_owned(),
            location,
        })
    }

    async fn token(&self) -> anyhow::Result<String> {
        self.tokens.token().await
    }

    /// Where the group's own operations are: its zone's or its region's
    /// resource path.
    fn home(&self) -> &str {
        match &self.location {
            Location::Zone(zone) => zone,
            Location::Region { region, .. } => region,
        }
    }

    /// The zone of instance `name` as the group knows it: a zonal group's
    /// zone, or where a regional group's listing last put it.
    fn known_zone(&self, name: &str) -> Option<String> {
        match &self.location {
            Location::Zone(zone) => Some(zone.clone()),
            Location::Region { found, .. } => found
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(name)
                .cloned(),
        }
    }

    /// Forgets where a regional group's instance `name` was.
    fn forget_zone(&self, name: &str) {
        if let Location::Region { found, .. } = &self.location {
            found
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(name);
        }
    }

    /// The zones a regional group spreads over, as its distribution policy
    /// names them, read once: they never change.
    async fn zones(&self) -> anyhow::Result<Vec<String>> {
        let Location::Region { zones, .. } = &self.location else {
            return Ok(vec![self.home().to_owned()]);
        };
        if let Some(zones) = &*zones
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
        {
            return Ok(zones.clone());
        }
        let token = self.token().await?;
        let distributed: Distributed = self
            .http
            .get(format!("{}/compute/v1/{}", self.api, self.path))
            .bearer_auth(token)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        let read: Vec<String> = distributed
            .distribution_policy
            .map(|policy| policy.zones)
            .unwrap_or_default()
            .iter()
            .filter_map(|zone| resource_path(&zone.zone).map(str::to_owned))
            .collect();
        anyhow::ensure!(
            !read.is_empty(),
            "the regional group {} names no zones",
            self.path
        );
        *zones
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(read.clone());
        Ok(read)
    }

    /// The zone (`projects/p/zones/z`) instance `name` is in, or `None` if
    /// it is in none of the group's: a zonal group's zone; for a regional
    /// group, where its listing put it ([`Self::locate`]).
    async fn zone_of(&self, name: &str) -> anyhow::Result<Option<String>> {
        if let Some(zone) = self.known_zone(name) {
            return Ok(Some(zone));
        }
        self.locate(name).await
    }

    /// Where a regional group's instance `name` is, its zone not known:
    /// where the group's listing, read again, puts it. The listing names
    /// the instance the group manages, so a machine of the same name in
    /// another zone is never taken for it. One the group does not list
    /// (left out of it, or gone) is looked for in each of its zones, and
    /// found only where it is the one instance of that name: two of that
    /// name, or a zone that cannot be read, leave which one it is unknown,
    /// and fail the lookup, as a fence must not act on the wrong machine.
    /// `None` when every zone says it has none.
    async fn locate(&self, name: &str) -> anyhow::Result<Option<String>> {
        self.members()
            .await
            .context("listing the group's instances")?;
        if let Some(zone) = self.known_zone(name) {
            return Ok(Some(zone));
        }
        let mut holding = self
            .holding(name)
            .await
            .with_context(|| format!("{name} is not the group's"))?;
        anyhow::ensure!(
            holding.len() <= 1,
            "{name} is not the group's, and {} each hold an instance of that name: \
             which one it is is unknown",
            holding.join(" and ")
        );
        Ok(holding.pop())
    }

    /// The zones of the group's that hold an instance named `name`, every
    /// one of them read: one that cannot be read fails it, as it may hold
    /// one.
    async fn holding(&self, name: &str) -> anyhow::Result<Vec<String>> {
        let mut holding = Vec::new();
        let mut unread = None;
        for zone in self.zones().await? {
            match self.status_in(&zone, name).await {
                Ok(Some(_)) => holding.push(zone),
                Ok(None) => {}
                Err(error) => {
                    unread.get_or_insert(error.context(format!("reading {name} in {zone}")));
                }
            }
        }
        match unread {
            Some(error) => Err(error),
            None => Ok(holding),
        }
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
    /// after that. An instance the group no longer lists is skipped, and
    /// one in none of its zones is gone already, so asking again is safe.
    /// Needs only what resizing the group needs
    /// (`compute.instanceGroupManagers.update`).
    pub async fn remove(&self, name: &str) -> anyhow::Result<()> {
        let Some(zone) = self.zone_of(name).await? else {
            return Ok(());
        };
        let token = self.token().await?;
        let url = format!("{}/compute/v1/{}/deleteInstances", self.api, self.path);
        let body = serde_json::json!({
            "instances": [format!("{zone}/instances/{name}")],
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
        self.finish(operation, self.home(), Instant::now() + REMOVE_WITHIN)
            .await
    }

    /// Instance `name`'s URL in zone `zone` (`projects/p/zones/z`).
    fn instance_url(&self, zone: &str, name: &str) -> String {
        format!("{}/compute/v1/{zone}/instances/{name}", self.api)
    }

    /// The status of instance `name`, or `None` if it does not exist in any
    /// of the group's zones. A regional group's instance not where its
    /// listing put it is located again ([`Self::locate`]); not there either,
    /// it is gone only if no zone of the group has one of its name. One in
    /// another zone than the listing says, as while the group replaces it,
    /// or a zone that cannot be read, leave it unknown: an error, never
    /// gone.
    async fn status(&self, name: &str) -> anyhow::Result<Option<String>> {
        if let Some(zone) = self.known_zone(name) {
            if let Some(status) = self.status_in(&zone, name).await? {
                return Ok(Some(status));
            }
            if matches!(self.location, Location::Zone(_)) {
                return Ok(None);
            }
            self.forget_zone(name);
        }
        let Some(zone) = self.locate(name).await? else {
            return Ok(None);
        };
        if let Some(status) = self.status_in(&zone, name).await? {
            return Ok(Some(status));
        }
        self.forget_zone(name);
        let holding = self.holding(name).await?;
        anyhow::ensure!(
            holding.is_empty(),
            "{name} is not in {zone}, where the group lists it, but {} holds one of its \
             name: which one is the group's is unknown until its listing agrees",
            holding.join(" and ")
        );
        Ok(None)
    }

    /// The status of instance `name` in zone `zone`, or `None` if it does
    /// not exist there.
    async fn status_in(&self, zone: &str, name: &str) -> anyhow::Result<Option<String>> {
        let token = self.token().await?;
        let response = self
            .http
            .get(self.instance_url(zone, name))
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
        let Some(zone) = self.zone_of(name).await? else {
            return Ok(None);
        };
        let token = self.token().await?;
        let response = self
            .http
            .get(self.instance_url(&zone, name))
            .bearer_auth(token)
            .send()
            .await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            if !matches!(self.location, Location::Zone(_)) {
                // Not where a regional group's listing put it: located
                // afresh at the next read, never taken for gone.
                self.forget_zone(name);
                anyhow::bail!("{name} is not in {zone}, where the group's listing put it");
            }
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
        let Some(zone) = self.zone_of(name).await? else {
            return Ok(None);
        };
        let token = self.token().await?;
        let response = self
            .http
            .get(format!(
                "{}/getGuestAttributes",
                self.instance_url(&zone, name)
            ))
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

    /// Asks for `action` (`reset`, `stop` or `start`) on instance `name`,
    /// returning the operation and the zone it is in.
    async fn act(&self, name: &str, action: &str) -> anyhow::Result<(Operation, String)> {
        let zone = self
            .zone_of(name)
            .await?
            .with_context(|| format!("{name} is in none of the group's zones"))?;
        let token = self.token().await?;
        let operation = self
            .http
            .post(format!("{}/{action}", self.instance_url(&zone, name)))
            .bearer_auth(token)
            .header(reqwest::header::CONTENT_LENGTH, 0)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok((operation, zone))
    }

    /// Waits for `operation`, of zone or region `home`
    /// (`projects/p/zones/z` or `projects/p/regions/r`), to be done, until
    /// `deadline`; an error if it failed or did not finish in time.
    async fn finish(
        &self,
        mut operation: Operation,
        home: &str,
        deadline: Instant,
    ) -> anyhow::Result<()> {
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
                "{}/compute/v1/{home}/operations/{}",
                self.api, operation.name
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
                    let (operation, zone) = self.act(name, "reset").await?;
                    self.finish(operation, &zone, deadline).await?;
                    return Ok(Fenced::Reset);
                }
                "SUSPENDED" => {
                    let (operation, zone) = self.act(name, "stop").await?;
                    self.finish(operation, &zone, deadline).await?;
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
        let Some(zone) = self.zone_of(name).await? else {
            return Ok(Started::Gone);
        };
        let token = self.token().await?;
        let response = self
            .http
            .post(format!("{}/start", self.instance_url(&zone, name)))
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

    /// The group's instances, as its manager lists them. A regional group
    /// notes each one's zone, and forgets those of instances it no longer
    /// lists.
    pub async fn members(&self) -> anyhow::Result<Vec<Member>> {
        let mut members = Vec::new();
        let mut zones = HashMap::new();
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
                if let Some((zone, _)) =
                    resource_path(&managed.instance).and_then(|path| path.split_once("/instances/"))
                {
                    zones.insert(name.clone(), zone.to_owned());
                }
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
                _ => break,
            }
        }
        if let Location::Region { found, .. } = &self.location {
            *found
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = zones;
        }
        Ok(members)
    }
}
