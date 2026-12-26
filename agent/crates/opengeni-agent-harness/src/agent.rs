//! A disposable `opengeni-agent run` child with hand-written credentials.
//!
//! This never touches the machine's real enrollment. Each agent gets its own
//! `$OPENGENI_CONFIG_DIR` (a temp dir) holding one connection file matching the
//! agent's `StoredConnection` serde shape, so the `run` command loads it and
//! serves immediately (no device-flow enrollment). The bearer is a throwaway
//! string a no-auth local server accepts.

use std::path::{Path, PathBuf};

use nix::sys::signal::Signal;
use tokio::process::Child;

use crate::proc;

/// The fixed workspace id every disposable agent shares (so one wildcard events
/// subscription — `agent.<ws>.*.connection.*.events` — sees the whole fleet).
pub const WORKSPACE_ID: &str = "hx-ws";

/// A single disposable agent process and its scratch dirs.
pub struct DisposableAgent {
    binary: PathBuf,
    agent_id: String,
    nats_url: String,
    log_level: String,
    /// The `$OPENGENI_CONFIG_DIR` holding the connection file (kept alive here so
    /// it is not deleted until the agent is dropped).
    config_dir: tempfile::TempDir,
    /// The agent's cwd == its reported `workspace_root` (fs ops resolve here).
    work_dir: PathBuf,
    log_path: PathBuf,
    child: Option<Child>,
    pid: i32,
    /// Extra env for this agent (the op-scenario test-override knobs).
    extra_env: Vec<(String, String)>,
    /// Exact process generation discovered from the first heartbeat subject.
    /// It changes after a hard relaunch and is never guessed or persisted.
    connection_instance_id: Option<String>,
}

impl DisposableAgent {
    /// Creates the config + work dirs, writes credentials, and spawns `run`.
    ///
    /// # Errors
    ///
    /// Returns an error if the temp dirs or credentials cannot be written, or the
    /// agent binary cannot be spawned.
    pub fn spawn(
        binary: PathBuf,
        index: usize,
        nats_url: &str,
        log_level: &str,
    ) -> Result<Self, String> {
        Self::spawn_with_env(binary, index, nats_url, log_level, Vec::new())
    }

    /// Like [`spawn`](Self::spawn) with extra child env (the op-scenario
    /// `OPENGENI_RUNNER_TEST_OVERRIDES` knobs).
    ///
    /// # Errors
    ///
    /// Same as [`spawn`](Self::spawn).
    pub fn spawn_with_env(
        binary: PathBuf,
        index: usize,
        nats_url: &str,
        log_level: &str,
        extra_env: Vec<(String, String)>,
    ) -> Result<Self, String> {
        let agent_id = format!("hx-agent-{index}");
        let config_dir = tempfile::tempdir().map_err(|e| format!("config tempdir: {e}"))?;
        let work_dir = config_dir.path().join("work");
        std::fs::create_dir_all(&work_dir).map_err(|e| format!("work dir: {e}"))?;
        write_credentials(config_dir.path(), &agent_id, nats_url)?;

        let log_path = config_dir.path().join("agent.log");
        let mut agent = Self {
            binary,
            agent_id,
            nats_url: nats_url.to_string(),
            log_level: log_level.to_string(),
            config_dir,
            work_dir,
            log_path,
            child: None,
            pid: 0,
            extra_env,
            connection_instance_id: None,
        };
        agent.launch()?;
        Ok(agent)
    }

    /// Spawns the `run` child with the isolated config dir + scratch cwd.
    fn launch(&mut self) -> Result<(), String> {
        let mut envs = vec![
            (
                "OPENGENI_CONFIG_DIR".to_string(),
                self.config_dir.path().to_string_lossy().into_owned(),
            ),
            ("RUST_LOG".to_string(), self.log_level.clone()),
            // A stable shell so `shell:true` execs (the pipelines the large
            // scenario drives) are deterministic across hosts.
            ("SHELL".to_string(), "/bin/sh".to_string()),
        ];
        envs.extend(self.extra_env.iter().cloned());
        let (child, pid) = proc::spawn_grouped(
            &self.binary,
            &["run".to_string()],
            Some(&self.work_dir),
            &envs,
            // Inherit PATH etc. so the agent (and the commands it execs) resolve;
            // OPENGENI_CONFIG_DIR wins over any inherited HOME/XDG for the config.
            false,
            &self.log_path,
        )
        .map_err(|e| format!("failed to spawn opengeni-agent: {e}"))?;
        self.child = Some(child);
        self.pid = pid;
        Ok(())
    }

    /// SIGKILLs ONLY the agent process (a single-process kill — the faithful
    /// model of an OOM-kill/segfault/`kill -9 <pid>`), waiting for it to exit.
    /// The exec children the agent isolated into their own anchored process groups
    /// are deliberately NOT signalled — the point is to observe whether a
    /// hard-killed agent leaves them orphaned (it cannot run `kill_on_drop` on a
    /// SIGKILL).
    pub async fn kill_now(&mut self) {
        proc::signal_pid(self.pid, Signal::SIGKILL);
        if let Some(mut child) = self.child.take() {
            let _ = child.wait().await;
        }
        proc::unregister_pgid(self.pid);
    }

    /// Relaunches after a [`kill_now`](Self::kill_now) (the child handle is
    /// already reaped).
    ///
    /// # Errors
    ///
    /// Propagates a spawn failure.
    pub fn relaunch(&mut self) -> Result<(), String> {
        self.connection_instance_id = None;
        self.launch()
    }

    /// Sends SIGTERM (the clean-stop path: the agent announces GoingOffline and
    /// exits 0) and waits for the process to exit.
    pub async fn stop_clean(&mut self) {
        proc::signal_pid(self.pid, Signal::SIGTERM);
        if let Some(mut child) = self.child.take() {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(10), child.wait()).await;
        }
        proc::unregister_pgid(self.pid);
    }

    /// The agent's stable id.
    #[must_use]
    pub fn agent_id(&self) -> &str {
        &self.agent_id
    }

    /// The RPC subject the driver issues ControlRequests on.
    #[must_use]
    pub fn rpc_subject(&self) -> String {
        format!("{}.rpc", self.subject_prefix())
    }

    /// Bind the exact process generation observed by the control-plane wildcard.
    pub fn bind_connection_instance(&mut self, connection_instance_id: String) {
        self.connection_instance_id = Some(connection_instance_id);
    }

    /// The exact live process generation. Readiness must bind this first.
    #[must_use]
    pub fn connection_instance_id(&self) -> &str {
        self.connection_instance_id
            .as_deref()
            .expect("agent heartbeat readiness must bind its connection instance")
    }

    /// Exact generation-fenced subject prefix.
    #[must_use]
    pub fn subject_prefix(&self) -> String {
        format!(
            "agent.{}.{}.connection.{}",
            WORKSPACE_ID,
            self.agent_id,
            self.connection_instance_id()
        )
    }

    /// The agent's scratch working directory (its reported workspace root).
    #[must_use]
    pub fn work_dir(&self) -> &Path {
        &self.work_dir
    }

    /// The current pid.
    #[must_use]
    pub fn pid(&self) -> i32 {
        self.pid
    }

    /// The captured agent log (for diagnosing a failed milestone/run).
    #[must_use]
    pub fn log_tail(&self, lines: usize) -> String {
        std::fs::read_to_string(&self.log_path)
            .map(|log| {
                let all: Vec<&str> = log.lines().collect();
                let start = all.len().saturating_sub(lines);
                all[start..].join("\n")
            })
            .unwrap_or_default()
    }

    /// The dial URL this agent uses (for logs).
    #[must_use]
    pub fn nats_url(&self) -> &str {
        &self.nats_url
    }

    /// The agent's config dir (the engine spools under `<config>/spool` —
    /// the detached-accumulation scenario inspects it).
    #[must_use]
    pub fn config_dir_path(&self) -> &Path {
        self.config_dir.path()
    }
}

impl Drop for DisposableAgent {
    fn drop(&mut self) {
        proc::signal_group(self.pid, Signal::SIGKILL);
        proc::unregister_pgid(self.pid);
    }
}

/// Writes `connections/<id>.json` matching the agent's `StoredConnection` serde
/// shape into `config_dir`. Field names/types and the id derivation mirror
/// `opengeni-agent/src/config.rs`; the bearer is a throwaway a no-auth server
/// accepts, and the API and relay URLs are a dead loopback port (no pty/desktop
/// ops are issued).
fn write_credentials(config_dir: &Path, agent_id: &str, nats_url: &str) -> Result<(), String> {
    const API_URL: &str = "http://127.0.0.1:9";
    let digest = blake3::hash(format!("{API_URL}\0{WORKSPACE_ID}").as_bytes()).to_hex();
    let connection_id = &digest[..20];
    let connection = serde_json::json!({
        "schema_version": 1,
        "connection_id": connection_id,
        "api_url": API_URL,
        "credentials": {
            "agent_id": agent_id,
            "workspace_id": WORKSPACE_ID,
            "nats_bearer": "hx-token",
            "nats_urls": [nats_url],
            "relay_url": API_URL,
            "relay_token": "",
            "update_pubkey": "",
            "consented_whole_machine": true,
            "consented_screen_control": false,
            "update_channel": "stable",
            "resume_token": "",
            "last_known_epoch": 0
        }
    });
    let connections = config_dir.join("connections");
    std::fs::create_dir_all(&connections).map_err(|e| format!("create connections: {e}"))?;
    let path = connections.join(format!("{connection_id}.json"));
    std::fs::write(
        &path,
        serde_json::to_vec_pretty(&connection).expect("connection serializes"),
    )
    .map_err(|e| format!("write {}: {e}", path.display()))
}
