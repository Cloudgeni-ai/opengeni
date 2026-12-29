//! The per-workspace links a supervisor runs.

use crate::config::StoredCredentials;
use opengeni_agent_platform::Platform;
use opengeni_agent_proto::v1;
use opengeni_agent_stream::RelayCredential;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Instant;
use tracing::info;

use super::lanes::{BulkLane, ControlLane};
use super::signals::ShutdownSignal;
use super::EpochCell;

/// What a link needs when the agent runs in a compute sandbox (see
/// [`crate::compute`]): it dials its host with no credential, and the relay
/// credential arrives from the host on [`crate::compute::RELAY_SUBJECT`].
#[derive(Clone, Debug)]
pub struct ComputeLink {
    /// The credential the link's relay hub presents, kept current from the
    /// host's messages.
    pub relay: RelayCredential,
}

/// Aborts a generation's helper task when the generation ends, however it
/// ends.
pub(super) struct AbortOnDrop(pub(super) tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Public, immutable definition of one independently authenticated connection.
/// The platform carries that connection's relay registrar while host-operation
/// containment is shared underneath (for `NativePlatform`, the cgroup manager is
/// an `Arc`).
pub struct SupervisorLink<P: Platform> {
    /// Stable local deployment/workspace identity.
    pub connection_id: String,
    /// Platform instance wired to this connection's relay credentials.
    pub platform: Arc<P>,
    /// Workspace-scoped control-plane credentials.
    pub credentials: StoredCredentials,
    /// Authoritative deployment origin persisted by a non-legacy enrollment.
    pub api_url: Option<String>,
    /// Persisted authentication recovery state for these exact credentials.
    pub authentication_state: Option<crate::config::AuthenticationState>,
    /// Random for this daemon process and stable across control/bulk reconnects.
    /// Auth-callout leases this exact value and operational subjects include it.
    pub connection_instance_id: String,
    /// Set when the agent runs in a compute sandbox behind its host.
    pub compute: Option<ComputeLink>,
    /// Shared with the relay hub so renewal updates future registrations in place.
    pub relay_credential: Option<RelayCredential>,
}

impl<P: Platform> Clone for SupervisorLink<P> {
    fn clone(&self) -> Self {
        Self {
            connection_id: self.connection_id.clone(),
            platform: self.platform.clone(),
            credentials: self.credentials.clone(),
            api_url: self.api_url.clone(),
            authentication_state: self.authentication_state,
            connection_instance_id: self.connection_instance_id.clone(),
            compute: self.compute.clone(),
            relay_credential: self.relay_credential.clone(),
        }
    }
}

impl<P: Platform> SupervisorLink<P> {
    /// Creates a connection definition.
    #[must_use]
    pub fn new(
        connection_id: impl Into<String>,
        platform: Arc<P>,
        credentials: StoredCredentials,
    ) -> Self {
        Self {
            connection_id: connection_id.into(),
            platform,
            credentials,
            api_url: None,
            authentication_state: None,
            connection_instance_id: uuid::Uuid::new_v4().to_string(),
            compute: None,
            relay_credential: None,
        }
    }

    /// Serve this link as an agent in a compute sandbox.
    #[must_use]
    pub fn with_compute(mut self, compute: ComputeLink) -> Self {
        self.compute = Some(compute);
        self
    }

    /// Attach the deployment origin that this exact link enrolled against.
    #[must_use]
    pub fn with_api_url(mut self, api_url: impl Into<String>) -> Self {
        self.api_url = Some(api_url.into());
        self
    }

    /// Suspend transport dialing while the connection store owns recovery.
    #[must_use]
    pub fn with_authentication_state(
        mut self,
        state: Option<crate::config::AuthenticationState>,
    ) -> Self {
        self.authentication_state = state;
        self
    }

    /// Use the process-wide runner identity. Credential-directory reconciliation
    /// must preserve it rather than looking like a competing daemon.
    #[must_use]
    pub fn with_connection_instance_id(mut self, instance_id: impl Into<String>) -> Self {
        self.connection_instance_id = instance_id.into();
        self
    }
}

/// One active workspace/deployment link and its connection-generation state.
/// Links share one host engine but own credentials, relay, epoch, and shutdown.
pub(super) struct WorkspaceLink<P: Platform> {
    pub(super) connection_id: String,
    pub(super) platform: Arc<P>,
    pub(super) creds: StoredCredentials,
    /// Refreshed login credential for the next dial; never tears down a live socket.
    pub(super) nats_bearer: tokio::sync::watch::Sender<String>,
    pub(super) relay_credential: Option<RelayCredential>,
    pub(super) api_url: Option<String>,
    pub(super) authentication_state: Option<crate::config::AuthenticationState>,
    pub(super) connection_instance_id: String,
    /// The queue group the current control subscriptions share. A planned
    /// handover keeps it while both sockets serve; every other dial takes a new
    /// one, because a server that has not noticed the old socket is dead still
    /// counts it as a member and would hand it a share of the requests.
    pub(super) rpc_queue: std::sync::Mutex<String>,
    pub(super) compute: Option<ComputeLink>,
    pub(super) epoch: Arc<EpochCell>,
    pub(super) shutdown: ShutdownSignal,
    /// A same-scope settings change replaces the link, not the runner.
    pub(super) reconfiguring: AtomicBool,
    /// The CURRENT generation's bulk frame channel (op-frame publishes ride a
    /// second NATS connection so saturated op flow cannot head-of-line-block
    /// control liveness — invariant #4). Job emit hooks read this per frame;
    /// `None` between generations (frames drop; replay heals — fire-and-forget
    /// by protocol design).
    pub(super) bulk_tx: BulkLane,
    /// The CURRENT generation's control connection, for work that outlives
    /// the generation it started on (see [`ControlLane`]).
    pub(super) control: ControlLane,
    /// Upload identity is local to this exact connection/process instance.
    pub(super) uploads: Arc<std::sync::Mutex<crate::uploads::Uploads>>,
    /// File transfers, which outlive a lost connection.
    pub(super) transfers: Arc<crate::transfers::Transfers>,
    pub(super) replies: Arc<std::sync::Mutex<crate::rpc_replay::Registry>>,
    /// Display sleep/wake and permission changes must not require a reconnect.
    /// OS probing runs off-loop; heartbeats only clone the last completed sample.
    pub(super) desktop_status: std::sync::RwLock<Option<v1::DesktopStatus>>,
}

fn new_rpc_queue() -> String {
    uuid::Uuid::new_v4().to_string()
}

impl<P: Platform> WorkspaceLink<P> {
    /// Leaves the queue group of a connection that ended.
    pub(super) fn renew_rpc_queue(&self) {
        *self.rpc_queue.lock().expect("rpc queue lock") = new_rpc_queue();
    }

    pub(super) fn from_definition(definition: SupervisorLink<P>) -> Self {
        Self {
            connection_id: definition.connection_id,
            platform: definition.platform,
            nats_bearer: tokio::sync::watch::channel(definition.credentials.nats_bearer.clone()).0,
            relay_credential: definition.relay_credential,
            creds: definition.credentials,
            api_url: definition.api_url,
            authentication_state: definition.authentication_state,
            connection_instance_id: definition.connection_instance_id,
            rpc_queue: std::sync::Mutex::new(new_rpc_queue()),
            compute: definition.compute,
            epoch: Arc::new(EpochCell::default()),
            shutdown: ShutdownSignal::default(),
            reconfiguring: AtomicBool::new(false),
            bulk_tx: Arc::new(std::sync::RwLock::new(None)),
            control: Arc::new(std::sync::RwLock::new(None)),
            uploads: Arc::new(std::sync::Mutex::new(crate::uploads::Uploads::default())),
            transfers: Arc::default(),
            replies: Arc::new(std::sync::Mutex::new(crate::rpc_replay::Registry::default())),
            desktop_status: std::sync::RwLock::new(None),
        }
    }

    /// Lets go of uploads whose sender is gone. An upload being served holds the
    /// registry through its filesystem work, so a busy registry waits for a later
    /// call instead of holding up the connection.
    pub(super) fn end_abandoned_uploads(&self, now: Instant) {
        let Ok(mut uploads) = self.uploads.try_lock() else {
            return;
        };
        let ended = uploads.end_abandoned(now);
        drop(uploads);
        if !ended.is_empty() {
            info!(count = ended.len(), "ended uploads their sender abandoned");
            tokio::task::spawn_blocking(move || drop(ended));
        }
    }

    /// Only an exact process subject at the same local connection and origin
    /// may inherit the lane captured by an existing op's frame sink. A changed
    /// bearer is deliberately not part of that identity: the new transport
    /// authenticates with it while retained ops keep their original subject.
    pub(super) fn same_frame_scope(&self, candidate: &SupervisorLink<P>) -> bool {
        self.connection_id == candidate.connection_id
            && self.api_url == candidate.api_url
            && self.creds.workspace_id == candidate.credentials.workspace_id
            && self.creds.agent_id == candidate.credentials.agent_id
            && self.connection_instance_id == candidate.connection_instance_id
            && self.subject_prefix()
                == format!(
                    "agent.{}.{}.connection.{}",
                    candidate.credentials.workspace_id,
                    candidate.credentials.agent_id,
                    candidate.connection_instance_id
                )
    }

    pub(super) fn replacing_definition(definition: SupervisorLink<P>, previous: &Self) -> Self {
        let reuse_lane = previous.same_frame_scope(&definition);
        let mut replacement = Self::from_definition(definition);
        if reuse_lane {
            // The previous serve task has cleared its sender before returning.
            // Rebinding this same Arc lets retained pumps replay through the
            // successor's authenticated bulk connection.
            replacement.bulk_tx = previous.bulk_tx.clone();
            replacement.control = previous.control.clone();
            replacement.replies = previous.replies.clone();
            replacement.transfers = previous.transfers.clone();
        }
        replacement
    }

    pub(super) fn refresh_credentials(&self, candidate: &SupervisorLink<P>) -> bool {
        if !self.same_frame_scope(candidate) {
            return false;
        }
        if candidate.credentials == self.creds
            && candidate.authentication_state == self.authentication_state
        {
            return true;
        }
        if self.authentication_state.is_some() || candidate.authentication_state.is_some() {
            return false;
        }
        let mut settings = candidate.credentials.clone();
        settings.nats_bearer.clone_from(&self.creds.nats_bearer);
        settings.relay_token.clone_from(&self.creds.relay_token);
        if settings != self.creds
            || !crate::enrollment::same_bearer_authority(
                &self.creds.nats_bearer,
                &candidate.credentials.nats_bearer,
            )
            || (candidate.credentials.relay_token != self.creds.relay_token
                && self.relay_credential.is_none())
        {
            return false;
        }
        self.nats_bearer.send_if_modified(|bearer| {
            if *bearer == candidate.credentials.nats_bearer {
                return false;
            }
            bearer.clone_from(&candidate.credentials.nats_bearer);
            true
        });
        if let Some(relay) = &self.relay_credential {
            relay.set(opengeni_agent_stream::RelayEndpoint {
                url: candidate.credentials.relay_url.clone(),
                token: candidate.credentials.relay_token.clone(),
                expires_at_ms: None,
            });
        }
        true
    }

    pub(super) fn subject_prefix(&self) -> String {
        format!(
            "agent.{}.{}.connection.{}",
            self.creds.workspace_id, self.creds.agent_id, self.connection_instance_id
        )
    }

    pub(super) fn rpc_subject(&self) -> String {
        format!("{}.rpc", self.subject_prefix())
    }

    pub(super) fn events_subject(&self) -> String {
        format!("{}.events", self.subject_prefix())
    }

    pub(super) fn hello_subject(&self) -> String {
        format!("{}.hello", self.subject_prefix())
    }

    pub(super) fn ack_subject(&self) -> String {
        format!("{}.ack", self.subject_prefix())
    }

    pub(super) fn op_subject(&self, op_id: &str) -> String {
        format!("{}.op.{op_id}", self.subject_prefix())
    }
}
