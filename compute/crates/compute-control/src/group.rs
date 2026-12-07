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
//! unique only within its zone, so a regional group finds each instance's
//! zone: from the group's listing, or by looking in each of its zones, and
//! acts on the instance there. An operation on the group itself is the
//! region's, one on an instance its zone's.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::Context as _;
use compute_protocol::fleet::Boot;
use serde::Deserialize;

pub use crate::gcp_auth::{Credentials, METADATA, ServiceAccountKey, Tokens};

/// Where the Compute Engine API is.
pub const COMPUTE_API: &str = "https://compute.googleapis.com";

/// Where a group is, and so its instances.
#[derive(Debug)]
enum Location {
    /// A zonal group's zone, as `projects/p/zones/z`.
    Zone(String),
    /// A regional group's region, as `projects/p/regions/r`, and the zones
    /// it spreads over and its instances are in, once found.
    Region {
        region: String,
        zones: Mutex<Option<Vec<String>>>,
        /// Each instance's zone, as `projects/p/zones/z`, by name.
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

    /// Notes that instance `name` is in zone `zone` (`projects/p/zones/z`),
    /// for a regional group; or forgets where it was, without a zone.
    fn note_zone(&self, name: &str, zone: Option<&str>) {
        if let Location::Region { found, .. } = &self.location {
            let mut found = found
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match zone {
                Some(zone) => {
                    found.insert(name.to_owned(), zone.to_owned());
                }
                None => {
                    found.remove(name);
                }
            }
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
    /// group, where it was last found, or where looking in each of its
    /// zones finds it now.
    async fn zone_of(&self, name: &str) -> anyhow::Result<Option<String>> {
        let Location::Region { found, .. } = &self.location else {
            return Ok(Some(self.home().to_owned()));
        };
        if let Some(zone) = found
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(name)
        {
            return Ok(Some(zone.clone()));
        }
        Ok(self.find(name).await?.map(|(zone, _)| zone))
    }

    /// Looks for instance `name` in each of a regional group's zones: its
    /// zone and status where it is, `None` if none has it. An instance in
    /// none is gone only if every zone said so: an error proves nothing,
    /// so one zone that cannot be read does not stop the others from
    /// finding it, and fails the lookup only if none of them does.
    async fn find(&self, name: &str) -> anyhow::Result<Option<(String, String)>> {
        let mut unread = None;
        for zone in self.zones().await? {
            match self.status_in(&zone, name).await {
                Ok(Some(status)) => {
                    self.note_zone(name, Some(&zone));
                    return Ok(Some((zone, status)));
                }
                Ok(None) => {}
                Err(error) => {
                    unread.get_or_insert(error.context(format!("reading {name} in {zone}")));
                }
            }
        }
        if let Some(error) = unread {
            return Err(error);
        }
        self.note_zone(name, None);
        Ok(None)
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
    /// of the group's zones. A regional group's instance not where it was
    /// last found is looked for in each zone again.
    async fn status(&self, name: &str) -> anyhow::Result<Option<String>> {
        let known = match &self.location {
            Location::Zone(zone) => Some(zone.clone()),
            Location::Region { found, .. } => found
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(name)
                .cloned(),
        };
        if let Some(zone) = known {
            if let Some(status) = self.status_in(&zone, name).await? {
                return Ok(Some(status));
            }
            if matches!(self.location, Location::Zone(_)) {
                return Ok(None);
            }
            self.note_zone(name, None);
        }
        Ok(self.find(name).await?.map(|(_, status)| status))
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
                    stopped: managed.instance_status.as_deref() == Some("TERMINATED"),
                    idle: action.is_none_or(|action| action == "NONE"),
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
