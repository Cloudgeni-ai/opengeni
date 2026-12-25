//! Relay runtime configuration (env / CLI).
//!
//! Every value here is injected by the deploy IaC — the relay
//! holds NO hardcoded secret or endpoint. The two HMAC secrets are the load-bearing
//! ones: the `ogs_` viewer-token secret (the relay verifies the viewer's stream
//! token) and the `ogr_` producer-token secret (the relay verifies the agent's
//! relay token). They may be the same value when a single stream-token secret backs
//! both planes (the control-plane `resolveRelayTokenSecret` falls back to the
//! stream-token secret), so the relay accepts one OR both.

use std::time::Duration;

use clap::Parser;

/// Enough for the output that sockets and proxies hold (about 10 MB) at 34 KB/s, on
/// top of how long before its expiry a token is replaced.
const EXPIRED_BACKLOG_LIMIT: Duration = Duration::from_secs(5 * 60);

/// Half of the memory the chart gives a relay pod. The rest is for what is being sent.
const REPLAY_BUDGET_BYTES: usize = 256 * 1024 * 1024;

/// The relay edge configuration.
#[derive(Debug, Clone, Parser)]
#[command(
    name = "opengeni-relay",
    about = "The Opengeni stateless stream-relay edge (pty/desktop byte-pump)."
)]
pub struct RelayConfig {
    /// The `host:port` the wss listener binds.
    #[arg(long, env = "OPENGENI_RELAY_BIND", default_value = "0.0.0.0:8443")]
    pub bind: String,

    /// This replica's private IP, reachable by the other relays. The public
    /// listener's bound port is used. The chart sets this from the pod IP.
    /// Unset keeps standalone operation without routing hints.
    #[arg(long, env = "OPENGENI_RELAY_ADVERTISE_IP")]
    pub advertise_ip: Option<std::net::IpAddr>,

    /// An optional dedicated internal `host:port` for the Prometheus exposition.
    /// When set, `GET /metrics` is served ONLY on this listener and never on
    /// [`bind`](Self::bind), so an ingress that forwards every path of the public
    /// wss host to the relay cannot publish the metrics. It must use a different
    /// port than `bind`. Unset (or empty) keeps `/metrics` on the wss listener.
    #[arg(long, env = "OPENGENI_RELAY_METRICS_BIND")]
    pub metrics_bind: Option<String>,

    /// The HMAC secret the relay verifies the VIEWER's `ogs_` stream token with
    /// (the control plane's `resolveStreamTokenSecret`). Required for a viewer to
    /// connect; NEVER logged.
    #[arg(long, env = "OPENGENI_STREAM_TOKEN_SECRET", default_value = "")]
    pub stream_token_secret: String,

    /// The HMAC secret the relay verifies the AGENT's `ogr_` producer token with
    /// (the control plane's `resolveRelayTokenSecret`). When empty, falls back to
    /// [`stream_token_secret`](Self::stream_token_secret) (a single secret backing
    /// both planes). NEVER logged.
    #[arg(long, env = "OPENGENI_RELAY_TOKEN_SECRET", default_value = "")]
    pub relay_token_secret: String,

    /// The replay ring capacity of each direction of a terminal (frames retained for
    /// resume). Other streams carry whole pictures and keep only the newest.
    #[arg(long, env = "OPENGENI_RELAY_RING_FRAMES", default_value_t = 1024)]
    pub ring_frames: usize,

    /// The per-channel-direction replay ring byte bound (frame data retained for
    /// resume). The oldest frames leave first; the newest is always kept.
    #[arg(long, env = "OPENGENI_RELAY_RING_BYTES", default_value_t = 16 * 1024 * 1024)]
    pub ring_bytes: usize,

    /// The most messages waiting to be written to one connection. At this bound or
    /// the byte bound, pictures drop the oldest waiting frame, and terminal bytes
    /// and input make their sender wait.
    #[arg(long, env = "OPENGENI_RELAY_SPLICE_BUFFER", default_value_t = 256)]
    pub splice_buffer: usize,

    /// The most frame data (bytes) waiting to be written to one connection. A single
    /// larger frame is still sent when nothing else is waiting.
    #[arg(long, env = "OPENGENI_RELAY_SPLICE_BUFFER_BYTES", default_value_t = 4 * 1024 * 1024)]
    pub splice_buffer_bytes: usize,

    /// How long a full connection may take nothing (seconds) while terminal bytes or
    /// input wait for it. It is then disconnected so the sender can continue; it
    /// resumes from the replay ring when it reconnects.
    #[arg(long, env = "OPENGENI_RELAY_STALL_TIMEOUT_SECS", default_value_t = 10)]
    pub stall_timeout_secs: u64,

    /// Per-token leaky-bucket burst capacity (bytes).
    #[arg(long, env = "OPENGENI_RELAY_RATE_BURST_BYTES", default_value_t = 16 * 1024 * 1024)]
    pub rate_burst_bytes: u64,

    /// Per-token leaky-bucket sustained refill (bytes/second).
    #[arg(long, env = "OPENGENI_RELAY_RATE_BYTES_PER_SEC", default_value_t = 8 * 1024 * 1024)]
    pub rate_bytes_per_sec: u64,

    /// How long a half-open channel (one side connected, awaiting its peer) is held
    /// before it is reaped (seconds). Bounds the relay's transient state. A desktop
    /// nobody has watched for this long is closed on its machine too. The default is
    /// a viewer token's lifetime, so a viewer that lost its connection finds the
    /// stream again for as long as its token could open it.
    #[arg(long, env = "OPENGENI_RELAY_PAIR_TIMEOUT_SECS", default_value_t = 120)]
    pub pair_timeout_secs: u64,

    /// The longest a machine's connection may outlive its token while the relay still
    /// reads what the machine sent earlier, where its renewal may be waiting. Not an
    /// operator setting; tests shorten it.
    #[arg(skip = EXPIRED_BACKLOG_LIMIT)]
    pub expired_backlog_limit: Duration,

    /// How much frame data all replay rings may hold together before terminals that
    /// nobody has watched for the pair timeout give up older output. Not an operator
    /// setting; tests shrink it.
    #[arg(skip = REPLAY_BUDGET_BYTES)]
    pub replay_budget_bytes: usize,
}

impl RelayConfig {
    /// The dedicated metrics listener bind, when one is configured. An empty or
    /// blank value counts as unset, so a templated-but-empty env var keeps the
    /// single-listener layout instead of failing to bind.
    #[must_use]
    pub fn metrics_listener_bind(&self) -> Option<&str> {
        self.metrics_bind
            .as_deref()
            .map(str::trim)
            .filter(|bind| !bind.is_empty())
    }

    /// The secret the relay verifies the agent's `ogr_` producer token with: the
    /// explicit relay-token secret, else the stream-token secret (a single secret
    /// backing both planes).
    #[must_use]
    pub fn effective_relay_token_secret(&self) -> &str {
        if self.relay_token_secret.is_empty() {
            &self.stream_token_secret
        } else {
            &self.relay_token_secret
        }
    }
}

impl RelayConfig {
    /// A config with both token secrets set to `secret` and small bounds — the seam
    /// the integration/e2e tests (and a local `cargo run` smoke) build a relay from
    /// without parsing env. Not used by the production `main` (which `parse()`s from
    /// env); kept out of `#[cfg(test)]` only because integration tests compile the
    /// crate as an external dependency and cannot see test-gated items.
    #[must_use]
    pub fn for_test(secret: &str) -> Self {
        Self {
            bind: "127.0.0.1:0".to_string(),
            advertise_ip: None,
            metrics_bind: None,
            stream_token_secret: secret.to_string(),
            relay_token_secret: secret.to_string(),
            ring_frames: 64,
            ring_bytes: 1024 * 1024,
            splice_buffer: 16,
            splice_buffer_bytes: 1024 * 1024,
            stall_timeout_secs: 1,
            rate_burst_bytes: 1024 * 1024,
            rate_bytes_per_sec: 1024 * 1024,
            pair_timeout_secs: 5,
            expired_backlog_limit: EXPIRED_BACKLOG_LIMIT,
            replay_budget_bytes: REPLAY_BUDGET_BYTES,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_token_secret_falls_back_to_stream_secret() {
        let mut cfg = RelayConfig::for_test("shared");
        cfg.relay_token_secret = String::new();
        assert_eq!(cfg.effective_relay_token_secret(), "shared");
        cfg.relay_token_secret = "explicit".to_string();
        assert_eq!(cfg.effective_relay_token_secret(), "explicit");
    }

    #[test]
    fn metrics_listener_is_opt_in_and_ignores_blank_values() {
        let mut cfg = RelayConfig::for_test("shared");
        assert_eq!(cfg.metrics_listener_bind(), None);
        cfg.metrics_bind = Some("  ".to_string());
        assert_eq!(cfg.metrics_listener_bind(), None);
        cfg.metrics_bind = Some("0.0.0.0:9464".to_string());
        assert_eq!(cfg.metrics_listener_bind(), Some("0.0.0.0:9464"));
    }

    #[test]
    fn metrics_listener_bind_is_a_cli_flag() {
        // The explicit flag wins over OPENGENI_RELAY_METRICS_BIND, so this holds
        // whatever the ambient environment carries.
        let cfg = RelayConfig::try_parse_from(["opengeni-relay", "--metrics-bind", "0.0.0.0:9464"])
            .unwrap();
        assert_eq!(cfg.metrics_listener_bind(), Some("0.0.0.0:9464"));
    }
}
