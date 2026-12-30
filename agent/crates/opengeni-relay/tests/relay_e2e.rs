//! Local relay e2e (NO k8s) — a real `opengeni-relay` process (an in-process
//! [`BoundRelay`] on an ephemeral port) + a real PRODUCER (the `opengeni-agent-stream`
//! `RelayChannel`, the agent's own relay client, dialing real wss) + a real
//! CONSUMER (a viewer dialing raw `tokio-tungstenite` wss). It proves, over real
//! sockets through the actual relay code:
//!
//!   1. SPLICE: a frame the producer ships arrives at the viewer, and viewer input
//!      arrives at the producer (bidirectional, end-to-end).
//!   2. RESUME: a producer that drops + reconnects with `resume_from_seq` resumes;
//!      a viewer reconnecting replays the buffered tail.
//!   3. EPOCH FENCE: a stale-epoch viewer token is REJECTED (cannot reach a
//!      swapped-away box).
//!   4. CROSS-CHANNEL ISOLATION: channel A's viewer never sees channel B's frames.
//!   5. LIMITS: at a limit a desktop viewer skips to the newest picture (observable
//!      on the metrics), and terminal bytes wait and arrive complete.
//!   6. BROWSER VIEWS: through the agent's relay hub, a view opened while its
//!      page is busy pairs at once and gets its first frame once the page
//!      answers; a view that never becomes ready, or is closed, leaves no
//!      browserd subscription or relay channel behind.
//!   7. LIFETIME: a connection ends when its token expires, and a renewed one goes
//!      on without a missed frame or keystroke.
//!   8. UNWATCHED: the machine stops capturing a desktop nobody watches, a viewer
//!      that returns in time finds the same stream, and a terminal keeps running.
//!
//! The tokens are minted with the SAME HMAC envelope the relay verifies (the §10.5
//! contract — the cross-stack agreement with the TS mint is proven separately in
//! `cross_stack_token.rs`).

use std::time::Duration;

use base64::Engine as _;
use futures_util::{SinkExt as _, StreamExt as _};
use hmac::{Hmac, Mac};
use opengeni_agent_proto::v1;
use opengeni_agent_stream::channel::{ChannelConfig, RelayChannel};
use opengeni_agent_stream::codec::RelayMessage;
use opengeni_relay::{BoundRelay, RelayConfig, RelayMetrics};
use sha2::Sha256;
use tokio_tungstenite::tungstenite::Message as WsMessage;

type HmacSha256 = Hmac<Sha256>;

const SECRET: &str = "relay-e2e-secret";
const WORKSPACE: &str = "11111111-1111-4111-8111-111111111111";
const AGENT: &str = "44444444-4444-4444-8444-444444444444";
const PTY_PORT: u32 = 7681;
const DESKTOP_PORT: u32 = 6080;

/// Mint a token with the `ogs_`/`ogr_` HMAC envelope (the relay's verify mirror).
fn mint(prefix: &str, payload_json: &str) -> String {
    let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload_json);
    let mut mac = HmacSha256::new_from_slice(SECRET.as_bytes()).unwrap();
    mac.update(encoded.as_bytes());
    let sig = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    format!("{prefix}{encoded}.{sig}")
}

fn agent_token() -> String {
    agent_token_until(4_102_444_800)
}

fn agent_token_until(exp: u64) -> String {
    mint(
        "ogr_",
        &format!(r#"{{"workspaceId":"{WORKSPACE}","agentId":"{AGENT}","exp":{exp}}}"#),
    )
}

/// A viewer token whose client renews it on the open connection.
fn renewing_token(exp: u64, epoch: u64, mode: &str) -> String {
    viewer_token_until(exp, epoch, mode, r#","renews":true"#)
}

fn viewer_token_until(exp: u64, epoch: u64, mode: &str, extra: &str) -> String {
    mint(
        "ogs_",
        &format!(
            r#"{{"workspaceId":"{WORKSPACE}","sessionId":"22222222-2222-4222-8222-222222222222","viewerId":"33333333-3333-4333-8333-333333333333","leaseEpoch":{epoch},"mode":"{mode}","port":{PTY_PORT},"exp":{exp},"agentId":"{AGENT}","channelId":"ch-{PTY_PORT}"{extra}}}"#
        ),
    )
}

/// Unix seconds, `seconds` from now.
fn in_seconds(seconds: u64) -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + seconds
}

/// An input-granting (`control`) viewer token bound to this test's `ch-{port}`
/// stream — what the API mints for a terminal viewer holding `terminal:attach`.
fn viewer_token(epoch: u64, port: u32) -> String {
    viewer_token_with_mode(epoch, port, "control")
}

fn viewer_token_with_mode(epoch: u64, port: u32, mode: &str) -> String {
    mint(
        "ogs_",
        &format!(
            r#"{{"workspaceId":"{WORKSPACE}","sessionId":"22222222-2222-4222-8222-222222222222","viewerId":"33333333-3333-4333-8333-333333333333","leaseEpoch":{epoch},"mode":"{mode}","port":{port},"exp":4102444800,"agentId":"{AGENT}","channelId":"ch-{port}"}}"#
        ),
    )
}

/// Reserve an ephemeral localhost port for the relay PROCESS (close the probe
/// listener so the process can bind it). Another socket can take the port in
/// between; [`relay_process`] then fails loudly rather than talking to a stranger.
/// In-process relays use [`start_relay`], which has no such window.
async fn free_port() -> u16 {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    drop(l);
    port
}

/// Start an in-process relay on an ephemeral port + return (base_ws_url, shutdown,
/// metrics). The relay binds port 0 itself and holds it from then on, so its base
/// URL can only reach this relay (a port probed and released first could be taken
/// by another test's relay in between). Connections queue on the bound listener
/// until it serves, so no readiness wait is needed.
async fn start_relay(
    tune: impl FnOnce(&mut RelayConfig),
) -> (String, tokio::sync::oneshot::Sender<()>, RelayMetrics) {
    let mut config = RelayConfig::for_test(SECRET);
    config.bind = "127.0.0.1:0".to_string();
    tune(&mut config);
    let metrics = RelayMetrics::new();
    let relay = BoundRelay::bind(config, metrics.clone())
        .await
        .expect("bind the relay");
    let base = format!("ws://{}/stream", relay.local_addr());
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = relay
            .serve(async {
                let _ = rx.await;
            })
            .await;
    });
    (base, tx, metrics)
}

/// Build the producer's channel config (the agent's RelayChannel dials this).
fn producer_config(base: &str, port: u32) -> ChannelConfig {
    ChannelConfig {
        channel: v1::StreamChannel {
            channel_id: format!("ch-{port}"),
            workspace_id: WORKSPACE.to_string(),
            agent_id: AGENT.to_string(),
            kind: v1::StreamKind::Pty as i32,
            port,
            relay_route: None,
        },
        credential: opengeni_agent_stream::RelayCredential::fixed(base, agent_token()),
        activity: opengeni_agent_stream::ActivityStamp::untracked(),
    }
}

/// A raw viewer: dial wss, send the StreamOpen (role CLIENT), await the ack.
struct Viewer {
    socket: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    channel_id: String,
}

impl Viewer {
    async fn connect(
        base: &str,
        port: u32,
        epoch: u64,
        resume_from_seq: u64,
    ) -> Result<(Self, v1::StreamOpenAck), String> {
        Self::connect_routed(base, port, epoch, resume_from_seq, None).await
    }

    async fn connect_routed(
        base: &str,
        port: u32,
        epoch: u64,
        resume_from_seq: u64,
        route: Option<&str>,
    ) -> Result<(Self, v1::StreamOpenAck), String> {
        Self::connect_with_token(
            base,
            port,
            viewer_token(epoch, port),
            resume_from_seq,
            route,
        )
        .await
    }

    async fn connect_with_token(
        base: &str,
        port: u32,
        token: String,
        resume_from_seq: u64,
        route: Option<&str>,
    ) -> Result<(Self, v1::StreamOpenAck), String> {
        let channel_id = format!("ch-{port}");
        let mut url =
            format!("{base}?ws={WORKSPACE}&agent={AGENT}&port={port}&channel={channel_id}");
        if let Some(route) = route {
            url.push_str("&route=");
            url.push_str(route);
        }
        let (mut socket, _resp) = tokio_tungstenite::connect_async(&url)
            .await
            .map_err(|e| format!("dial: {e}"))?;
        let open = RelayMessage::Open(v1::StreamOpen {
            channel: Some(v1::StreamChannel {
                channel_id: channel_id.clone(),
                workspace_id: WORKSPACE.to_string(),
                agent_id: AGENT.to_string(),
                kind: v1::StreamKind::Pty as i32,
                port,
                relay_route: None,
            }),
            token,
            role: v1::StreamRole::Client as i32,
            resume_from_seq,
        });
        socket
            .send(WsMessage::Binary(open.encode()))
            .await
            .map_err(|e| format!("send open: {e}"))?;
        // Await the ack.
        match next_msg(&mut socket).await {
            Some(RelayMessage::OpenAck(ack)) => Ok((Self { socket, channel_id }, ack)),
            other => Err(format!("expected OpenAck, got {other:?}")),
        }
    }

    /// Present a new token on the open connection.
    async fn renew(&mut self, token: String) {
        self.renew_as(v1::StreamRole::Client, token).await;
    }

    async fn renew_as(&mut self, role: v1::StreamRole, token: String) {
        let open = RelayMessage::Open(v1::StreamOpen {
            channel: Some(v1::StreamChannel {
                channel_id: self.channel_id.clone(),
                workspace_id: WORKSPACE.to_string(),
                agent_id: AGENT.to_string(),
                kind: v1::StreamKind::Pty as i32,
                port: PTY_PORT,
                relay_route: None,
            }),
            token,
            role: role as i32,
            resume_from_seq: 0,
        });
        self.send(&open).await;
    }

    async fn recv_frame(&mut self) -> Option<v1::StreamFrame> {
        loop {
            match next_msg(&mut self.socket).await {
                Some(RelayMessage::Frame(f)) => return Some(f),
                Some(_) => {}
                None => return None,
            }
        }
    }

    async fn send_frame(&mut self, seq: u64, data: &[u8]) {
        let frame = RelayMessage::Frame(v1::StreamFrame {
            channel_id: self.channel_id.clone(),
            seq,
            data: prost::bytes::Bytes::copy_from_slice(data),
            produced_at_ms: 0,
        });
        self.send(&frame).await;
    }

    async fn send(&mut self, message: &RelayMessage) {
        let _ = self.socket.send(WsMessage::Binary(message.encode())).await;
    }
}

/// Read + decode the next binary relay message from a raw socket.
async fn next_msg(
    socket: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) -> Option<RelayMessage> {
    loop {
        match socket.next().await {
            Some(Ok(WsMessage::Binary(bytes))) => return RelayMessage::decode(&bytes).ok(),
            Some(Ok(WsMessage::Close(_)) | Err(_)) | None => return None,
            // A ping/pong/text/other frame: keep reading for the next binary.
            Some(Ok(_)) => {}
        }
    }
}

// ===========================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[allow(clippy::too_many_lines)] // One channel's replay/fence history must span all reconnects.
async fn different_replicas_share_pairing_replay_and_epoch_fences_without_affinity() {
    let (owner, _owner_shutdown, owner_metrics) = start_relay(|c| {
        c.advertise_ip = Some("127.0.0.1".parse().unwrap());
    })
    .await;
    let (edge, _edge_shutdown, edge_metrics) = start_relay(|c| {
        c.advertise_ip = Some("127.0.0.1".parse().unwrap());
    })
    .await;
    let mut producer = RelayChannel::register(producer_config(&owner, PTY_PORT))
        .await
        .unwrap();
    let route = producer
        .channel()
        .relay_route
        .clone()
        .expect("producer receives owner route");
    producer
        .send_frame(bytes::Bytes::from_static(b"before-viewer"))
        .await
        .unwrap();
    let (mut viewer, ack) = Viewer::connect_routed(&edge, PTY_PORT, 5, 0, Some(&route))
        .await
        .unwrap();
    assert!(ack.accepted);
    assert_eq!(ack.relay_route.as_deref(), Some(route.as_str()));
    assert_eq!(
        edge_metrics.live_channels(),
        0,
        "proxy does not create a second registry"
    );
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), viewer.recv_frame())
            .await
            .unwrap()
            .unwrap()
            .data
            .as_ref(),
        b"before-viewer"
    );
    viewer.send_frame(0, b"input-across-replicas").await;
    let incoming = tokio::time::timeout(Duration::from_secs(2), producer.recv())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(
        matches!(incoming, RelayMessage::Frame(f) if f.data.as_ref() == b"input-across-replicas")
    );
    let (_, stale) = Viewer::connect_routed(&edge, PTY_PORT, 4, 0, Some(&route))
        .await
        .unwrap();
    assert!(
        !stale.accepted,
        "the owner's epoch floor also fences a different ingress replica"
    );
    drop(viewer);
    producer
        .send_frame(bytes::Bytes::from_static(b"after-drop"))
        .await
        .unwrap();
    let (mut resumed, ack) = Viewer::connect_routed(&edge, PTY_PORT, 5, 1, Some(&route))
        .await
        .unwrap();
    assert!(ack.accepted);
    let frame = tokio::time::timeout(Duration::from_secs(2), resumed.recv_frame())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(frame.seq, 1);
    assert_eq!(frame.data.as_ref(), b"after-drop");
    let (_, wrong_channel) = Viewer::connect_routed(&edge, 6080, 5, 0, Some(&route))
        .await
        .unwrap();
    assert!(
        !wrong_channel.accepted,
        "route is bound to the full channel identity"
    );
    let (_, tampered) = Viewer::connect_routed(&edge, PTY_PORT, 5, 0, Some(&format!("{route}x")))
        .await
        .unwrap();
    assert!(!tampered.accepted);

    // Even a correctly signed route cannot cause an unauthenticated private
    // dial: the ingress edge rejects the ordinary viewer token first.
    let rejected_before = owner_metrics.opens_rejected();
    let url = format!(
        "{edge}?ws={WORKSPACE}&agent={AGENT}&port={PTY_PORT}&channel=ch-{PTY_PORT}&route={route}"
    );
    let (mut unauthorized, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    unauthorized
        .send(WsMessage::Binary(
            RelayMessage::Open(v1::StreamOpen {
                channel: Some(producer.channel().clone()),
                token: "invalid".into(),
                role: v1::StreamRole::Client as i32,
                resume_from_seq: 0,
            })
            .encode(),
        ))
        .await
        .unwrap();
    assert!(
        matches!(next_msg(&mut unauthorized).await, Some(RelayMessage::OpenAck(ack)) if !ack.accepted)
    );
    assert_eq!(owner_metrics.opens_rejected(), rejected_before);
    assert_eq!(edge_metrics.opens_rejected(), 1);

    // The producer can itself re-enter through the other edge while retaining
    // the original owner and its viewer. Replacing the producer generation must
    // not let the old socket teardown detach the replacement.
    let mut config = producer_config(&edge, PTY_PORT);
    config.channel.relay_route = Some(route.clone());
    let mut replacement = RelayChannel::register(config).await.unwrap();
    drop(producer);
    resumed.send_frame(1, b"after-producer-reconnect").await;
    let incoming = tokio::time::timeout(Duration::from_secs(2), replacement.recv())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(
        matches!(incoming, RelayMessage::Frame(f) if f.data.as_ref() == b"input-across-replicas")
    );
    let incoming = tokio::time::timeout(Duration::from_secs(2), replacement.recv())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(
        matches!(incoming, RelayMessage::Frame(f) if f.data.as_ref() == b"after-producer-reconnect")
    );
}

struct RelayProcess(std::process::Child);

// A machine decides that its connection is lost when pings go unanswered, so an
// idle channel must answer them, also when another replica owns it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_idle_channel_answers_pings_directly_and_through_another_replica() {
    let advertise = |c: &mut RelayConfig| c.advertise_ip = Some("127.0.0.1".parse().unwrap());
    let (owner, _owner_shutdown, _) = start_relay(advertise).await;
    let (edge, _edge_shutdown, edge_metrics) = start_relay(advertise).await;
    let producer = RelayChannel::register(producer_config(&owner, PTY_PORT))
        .await
        .unwrap();
    let route = producer.channel().relay_route.clone().unwrap();
    for base in [&owner, &edge] {
        let (mut viewer, ack) = Viewer::connect_routed(base, PTY_PORT, 5, 0, Some(&route))
            .await
            .unwrap();
        assert!(ack.accepted);
        for _ in 0..2 {
            viewer
                .socket
                .send(WsMessage::Ping(b"alive".to_vec()))
                .await
                .unwrap();
            let answer = tokio::time::timeout(Duration::from_secs(5), viewer.socket.next())
                .await
                .expect("the relay answers a ping");
            assert_eq!(answer.unwrap().unwrap(), WsMessage::Pong(b"alive".to_vec()));
        }
    }
    assert_eq!(edge_metrics.live_channels(), 0, "the edge only forwards");
}

impl Drop for RelayProcess {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Start the relay binary on `port` and wait until IT reports listening there.
/// Readiness comes from the child's own "relay listening" log line, not from a TCP
/// probe, which any other listener on the port would answer too; a child that ends
/// first (its bind failed) fails the test.
async fn relay_process(port: u16) -> RelayProcess {
    relay_process_with(port, &[]).await
}

/// [`relay_process`] with further arguments.
async fn relay_process_with(port: u16, extra: &[&str]) -> RelayProcess {
    use std::io::BufRead as _;
    let mut child = std::process::Command::new(env!("CARGO_BIN_EXE_opengeni-relay"))
        .args([
            "--bind",
            &format!("127.0.0.1:{port}"),
            "--advertise-ip",
            "127.0.0.1",
            "--stream-token-secret",
            SECRET,
        ])
        .args(extra)
        .env_remove("OPENGENI_RELAY_TOKEN_SECRET")
        .env_remove("RUST_LOG")
        .env("NO_COLOR", "1")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let stdout = child.stdout.take().expect("piped stdout");
    let process = RelayProcess(child);
    let listening = format!("addr=127.0.0.1:{port} ");
    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<bool>();
    // Reads the child's log until it ends, so the child never blocks on a full pipe.
    std::thread::spawn(move || {
        let mut ready_tx = Some(ready_tx);
        for line in std::io::BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            if line.contains("relay listening") && line.contains(&listening) {
                if let Some(tx) = ready_tx.take() {
                    let _ = tx.send(true);
                }
            }
        }
        if let Some(tx) = ready_tx.take() {
            let _ = tx.send(false);
        }
    });
    let ready = tokio::time::timeout(Duration::from_secs(10), ready_rx)
        .await
        .unwrap_or_else(|_| panic!("the relay process for port {port} did not report listening"));
    assert!(
        matches!(ready, Ok(true)),
        "the relay process for port {port} ended before listening"
    );
    process
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dead_owner_and_reused_pod_address_refresh_route_without_restarting_producer() {
    let owner_port = free_port().await;
    let owner_process = relay_process(owner_port).await;
    let owner_base = format!("ws://127.0.0.1:{owner_port}/stream");
    let (edge, _edge_shutdown, _) = start_relay(|c| {
        c.advertise_ip = Some("127.0.0.1".parse().unwrap());
    })
    .await;
    let initial = RelayChannel::register(producer_config(&owner_base, PTY_PORT))
        .await
        .unwrap();
    let old_route = initial.channel().relay_route.clone().unwrap();
    let mut config = producer_config(&edge, PTY_PORT);
    config.channel.relay_route = Some(old_route.clone());
    let mut producer = RelayChannel::register(config).await.unwrap();
    let descriptor = producer.descriptor_updates();
    drop(initial);
    drop(owner_process);

    let (_, unavailable) = Viewer::connect_routed(&edge, PTY_PORT, 0, 0, Some(&old_route))
        .await
        .unwrap();
    assert!(!unavailable.accepted);
    assert!(unavailable.error.unwrap().retryable);

    // An endpoint that accepts WebSocket but never acknowledges StreamOpen is
    // also unavailable; the edge must reject in bounded time rather than hang.
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", owner_port))
        .await
        .unwrap();
    let stalled = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(socket).await.unwrap();
        let _ = socket.next().await;
        std::future::pending::<()>().await;
    });
    let (_, unavailable) = tokio::time::timeout(
        Duration::from_secs(7),
        Viewer::connect_routed(&edge, PTY_PORT, 0, 0, Some(&old_route)),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(!unavailable.accepted);
    assert!(unavailable.error.unwrap().retryable);
    stalled.abort();
    let _ = stalled.await;

    // A process on the same IP:port is not the previous channel owner. It must
    // reject the stale incarnation, not form a forwarding loop or false pair.
    let _reused_address = relay_process(owner_port).await;
    let (_, rejected) = Viewer::connect_routed(&edge, PTY_PORT, 0, 0, Some(&old_route))
        .await
        .unwrap();
    assert!(!rejected.accepted);
    assert_eq!(
        rejected
            .error
            .unwrap()
            .detail
            .get("relay_owner_unavailable")
            .map(String::as_str),
        Some("true")
    );
    tokio::time::timeout(Duration::from_secs(3), producer.reconnect(Duration::ZERO))
        .await
        .unwrap()
        .unwrap();
    let new_route = descriptor
        .borrow()
        .as_ref()
        .unwrap()
        .relay_route
        .clone()
        .unwrap();
    assert_ne!(new_route, old_route);
    let (mut viewer, ack) = Viewer::connect_routed(&edge, PTY_PORT, 0, 0, Some(&new_route))
        .await
        .unwrap();
    assert!(ack.accepted);
    producer
        .send_frame(bytes::Bytes::from_static(b"same-producer-new-owner"))
        .await
        .unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), viewer.recv_frame())
            .await
            .unwrap()
            .unwrap()
            .data
            .as_ref(),
        b"same-producer-new-owner"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn frames_splice_end_to_end_bidirectionally() {
    let (base, _shutdown, _m) = start_relay(|_| {}).await;

    // Producer (agent) registers.
    let mut producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .expect("producer register");
    // Viewer connects (epoch 0).
    let (mut viewer, ack) = Viewer::connect(&base, PTY_PORT, 0, 0)
        .await
        .expect("viewer connect");
    assert!(ack.accepted, "viewer open must be accepted");

    // Producer → viewer.
    producer
        .send_frame(prost::bytes::Bytes::from_static(b"hello-tty"))
        .await
        .expect("producer send");
    let got = tokio::time::timeout(Duration::from_secs(5), viewer.recv_frame())
        .await
        .expect("viewer recv timed out")
        .expect("viewer frame");
    assert_eq!(&got.data[..], b"hello-tty");

    // Viewer → producer (input).
    viewer.send_frame(0, b"keystroke").await;
    let inbound = tokio::time::timeout(Duration::from_secs(5), producer.recv())
        .await
        .expect("producer recv timed out")
        .expect("producer recv ok");
    match inbound {
        Some(RelayMessage::Frame(f)) => assert_eq!(&f.data[..], b"keystroke"),
        other => panic!("expected an input frame, got {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stale_epoch_viewer_is_rejected() {
    let (base, _shutdown, metrics) = start_relay(|_| {}).await;

    let _producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .expect("producer register");

    // A viewer at epoch 5 advances the floor.
    let (_v5, ack5) = Viewer::connect(&base, PTY_PORT, 5, 0)
        .await
        .expect("epoch5");
    assert!(ack5.accepted);

    // A viewer at epoch 4 (a swapped-away generation) is REJECTED.
    let (_stale, stale_ack) = Viewer::connect(&base, PTY_PORT, 4, 0)
        .await
        .expect("connect (the dial succeeds; the ACK rejects)");
    assert!(!stale_ack.accepted, "a stale-epoch viewer must be rejected");
    assert!(metrics.opens_rejected() >= 1);
}

/// A viewer token bound to one machine's exact stream (the claims a Connected
/// Machine mint carries; its workspace is where the machine is enrolled).
fn bound_viewer_token(port: u32, agent: &str, channel: &str) -> String {
    mint(
        "ogs_",
        &format!(
            r#"{{"workspaceId":"{WORKSPACE}","sessionId":"22222222-2222-4222-8222-222222222222","viewerId":"33333333-3333-4333-8333-333333333333","leaseEpoch":0,"mode":"view","port":{port},"exp":4102444800,"agentId":"{agent}","channelId":"{channel}"}}"#
        ),
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_viewer_token_bound_to_a_stream_opens_only_that_stream() {
    let (base, _shutdown, _m) = start_relay(|_| {}).await;
    let _producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .expect("producer register");
    let channel = format!("ch-{PTY_PORT}");

    let (_viewer, ack) = Viewer::connect_with_token(
        &base,
        PTY_PORT,
        bound_viewer_token(PTY_PORT, AGENT, &channel),
        0,
        None,
    )
    .await
    .expect("bound viewer");
    assert!(ack.accepted, "a token bound to this exact stream opens it");

    let other_machine = "55555555-5555-4555-8555-555555555555";
    let (_v, ack) = Viewer::connect_with_token(
        &base,
        PTY_PORT,
        bound_viewer_token(PTY_PORT, other_machine, &channel),
        0,
        None,
    )
    .await
    .expect("dial");
    assert!(!ack.accepted, "a token for another machine is rejected");

    let (_v, ack) = Viewer::connect_with_token(
        &base,
        PTY_PORT,
        bound_viewer_token(PTY_PORT, AGENT, "ch-another-stream"),
        0,
        None,
    )
    .await
    .expect("dial");
    assert!(
        !ack.accepted,
        "a token for another stream of the same machine is rejected"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cross_channel_isolation() {
    let (base, _shutdown, _m) = start_relay(|_| {}).await;

    // Channel A (port 7681) + channel B (port 6080), each its own producer + viewer.
    let mut prod_a = RelayChannel::register(producer_config(&base, 7681))
        .await
        .unwrap();
    let _prod_b = RelayChannel::register(producer_config(&base, 6080))
        .await
        .unwrap();
    let (mut viewer_a, _) = Viewer::connect(&base, 7681, 0, 0).await.unwrap();
    let (mut viewer_b, _) = Viewer::connect(&base, 6080, 0, 0).await.unwrap();

    // A frame on channel A reaches A's viewer.
    prod_a
        .send_frame(prost::bytes::Bytes::from_static(b"secretA"))
        .await
        .unwrap();
    let got_a = tokio::time::timeout(Duration::from_secs(5), viewer_a.recv_frame())
        .await
        .expect("A timed out")
        .unwrap();
    assert_eq!(&got_a.data[..], b"secretA");

    // B's viewer sees NOTHING from A (within a short window).
    let leak = tokio::time::timeout(Duration::from_millis(400), viewer_b.recv_frame()).await;
    assert!(
        leak.is_err(),
        "channel B's viewer must not receive channel A's frames"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn viewer_reconnect_replays_the_buffered_tail() {
    let (base, _shutdown, _m) = start_relay(|_| {}).await;

    let mut producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .unwrap();
    let (mut viewer, _) = Viewer::connect(&base, PTY_PORT, 0, 0).await.unwrap();

    // Producer ships 3 frames; the viewer consumes the first.
    for s in 0..3u64 {
        producer
            .send_frame(prost::bytes::Bytes::from(format!("f{s}")))
            .await
            .unwrap();
    }
    let first = tokio::time::timeout(Duration::from_secs(5), viewer.recv_frame())
        .await
        .expect("first")
        .unwrap();
    assert_eq!(first.seq, 0);

    // The viewer drops + reconnects resuming from seq 1 → the relay replays f1, f2
    // from the ring (a relay/viewer blip is invisible).
    drop(viewer);
    tokio::time::sleep(Duration::from_millis(100)).await;
    let (mut viewer2, ack) = Viewer::connect(&base, PTY_PORT, 0, 1).await.unwrap();
    assert!(ack.accepted);
    let replay1 = tokio::time::timeout(Duration::from_secs(5), viewer2.recv_frame())
        .await
        .expect("replay1")
        .unwrap();
    let replay2 = tokio::time::timeout(Duration::from_secs(5), viewer2.recv_frame())
        .await
        .expect("replay2")
        .unwrap();
    let mut seqs = [replay1.seq, replay2.seq];
    seqs.sort_unstable();
    assert_eq!(
        seqs,
        [1, 2],
        "reconnect replays the buffered tail from resume_from_seq"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn replay_keeps_the_newest_frames_within_the_byte_bound() {
    let (base, _shutdown, metrics) = start_relay(|c| c.ring_bytes = 2_500).await;
    let mut producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .unwrap();
    let (mut watcher, _) = Viewer::connect(&base, PTY_PORT, 0, 0).await.unwrap();
    for byte in 0..6u8 {
        producer
            .send_frame(prost::bytes::Bytes::from(vec![byte; 1_000]))
            .await
            .unwrap();
        // Seen by the live viewer, so it is in the replay buffer.
        let frame = tokio::time::timeout(Duration::from_secs(5), watcher.recv_frame())
            .await
            .expect("live frame")
            .unwrap();
        assert_eq!(frame.seq, u64::from(byte));
    }
    drop(watcher);

    // A viewer resuming from the start gets the newest two frames, in order.
    let (mut viewer, _) = Viewer::connect(&base, PTY_PORT, 0, 0).await.unwrap();
    for expected in [4, 5] {
        let frame = tokio::time::timeout(Duration::from_secs(5), viewer.recv_frame())
            .await
            .expect("replayed frame")
            .unwrap();
        assert_eq!(frame.seq, expected);
    }
    assert!(metrics
        .render_prometheus()
        .contains("opengeni_relay_buffer_high_water_bytes 2000"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_producer_registers_only_with_a_token_signed_as_a_producer_token() {
    let (base, _shutdown, _m) = start_relay(|_| {}).await;
    let register = |token: String| {
        let mut config = producer_config(&base, PTY_PORT);
        config.credential = opengeni_agent_stream::RelayCredential::fixed(base.clone(), token);
        RelayChannel::register(config)
    };
    let claims = format!(r#""workspaceId":"{WORKSPACE}","agentId":"{AGENT}","exp":4102444800"#);
    register(mint(
        "ogr_",
        &format!(r#"{{{claims},"kind":"relay-producer"}}"#),
    ))
    .await
    .expect("a labelled producer token");
    register(agent_token())
        .await
        .expect("a producer token signed before kinds were added");
    let viewer = viewer_token(0, PTY_PORT);
    let error = register(viewer.replacen("ogs_", "ogr_", 1))
        .await
        .expect_err("a viewer token does not register a producer");
    assert!(error.to_string().contains("another kind"), "{error}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rate_limit_sheds_oversized_pictures_and_is_observable() {
    // A tiny per-token byte budget so a couple of frames exhaust it.
    let (base, _shutdown, metrics) = start_relay(|c| {
        c.rate_burst_bytes = 8; // 8 bytes burst
        c.rate_bytes_per_sec = 0; // no refill within the test
    })
    .await;

    let mut producer = RelayChannel::register(producer_config(&base, DESKTOP_PORT))
        .await
        .unwrap();
    let (mut viewer, _) = Viewer::connect(&base, DESKTOP_PORT, 0, 0).await.unwrap();

    // First small frame (4 bytes) fits the 8-byte burst.
    producer
        .send_frame(prost::bytes::Bytes::from_static(b"abcd"))
        .await
        .unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(5), viewer.recv_frame()).await;

    // Now blast several frames that exceed the remaining budget → shed + counted.
    for _ in 0..5 {
        producer
            .send_frame(prost::bytes::Bytes::from_static(b"too-much-traffic"))
            .await
            .unwrap();
    }
    // Give the relay a moment to process the inbound frames.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        metrics.rate_limit_drops() >= 1,
        "the per-token rate limit must shed traffic over budget (drops={})",
        metrics.rate_limit_drops()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn terminal_output_over_the_byte_rate_waits_and_arrives_complete() {
    let (base, _shutdown, metrics) = start_relay(|c| {
        c.rate_burst_bytes = 1_000;
        c.rate_bytes_per_sec = 20_000;
    })
    .await;
    let mut producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .unwrap();
    let (mut viewer, _) = Viewer::connect(&base, PTY_PORT, 0, 0).await.unwrap();
    for _ in 0..10 {
        producer.send_frame(vec![b'x'; 900].into()).await.unwrap();
    }
    for expected in 0..10 {
        let frame = tokio::time::timeout(Duration::from_secs(10), viewer.recv_frame())
            .await
            .expect("every frame arrives")
            .unwrap();
        assert_eq!(frame.seq, expected);
    }
    assert_eq!(metrics.rate_limit_drops(), 0);
}

/// Room for tests that move more than the sockets themselves can hold.
fn unmetered(config: &mut RelayConfig) {
    config.rate_burst_bytes = 1 << 30;
    config.splice_buffer_bytes = 256 * 1024;
}

const BULK_FRAMES: u64 = 4_000;

/// Produce 32 MB of terminal output as fast as the relay takes it.
fn produce_bulk(producer: RelayChannel) -> tokio::task::JoinHandle<RelayChannel> {
    produce_frames(producer, BULK_FRAMES)
}

fn produce_frames(
    mut producer: RelayChannel,
    frames: u64,
) -> tokio::task::JoinHandle<RelayChannel> {
    tokio::spawn(async move {
        for _ in 0..frames {
            producer.send_frame(vec![b'x'; 8_192].into()).await.unwrap();
        }
        producer
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_slow_terminal_viewer_receives_every_byte() {
    let (base, _shutdown, _m) = start_relay(|c| {
        unmetered(c);
        c.stall_timeout_secs = 60;
    })
    .await;
    let producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .unwrap();
    let (mut viewer, _) = Viewer::connect(&base, PTY_PORT, 0, 0).await.unwrap();
    let mut bulk = produce_bulk(producer);
    assert!(
        tokio::time::timeout(Duration::from_millis(1_500), &mut bulk)
            .await
            .is_err(),
        "the producer waits for the viewer"
    );
    // Typing still reaches the producer's side while its output waits.
    viewer.send_frame(0, b"q").await;
    for expected in 0..BULK_FRAMES {
        let frame = tokio::time::timeout(Duration::from_secs(20), viewer.recv_frame())
            .await
            .expect("every frame arrives")
            .unwrap();
        assert_eq!(frame.seq, expected);
    }
    let mut producer = bulk.await.unwrap();
    assert!(matches!(
        producer_next(&mut producer, Duration::from_secs(5)).await,
        Some(RelayMessage::Frame(_))
    ));
}

/// An agent whose viewer is slow is not read, so its own pings go unanswered. It
/// must still hear from the relay, or it takes the relay for dead and redials.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_held_back_by_a_slow_viewer_still_hears_from_the_relay() {
    let (base, _shutdown, _m) = start_relay(|c| {
        unmetered(c);
        c.stall_timeout_secs = 120;
    })
    .await;
    let config = producer_config(&base, PTY_PORT);
    let channel_id = config.channel.channel_id.clone();
    let url = format!("{base}?ws={WORKSPACE}&agent={AGENT}&port={PTY_PORT}&channel={channel_id}");
    let (mut agent, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    let open = RelayMessage::Open(v1::StreamOpen {
        channel: Some(config.channel),
        role: v1::StreamRole::Agent as i32,
        token: agent_token(),
        resume_from_seq: 0,
    });
    agent.send(WsMessage::Binary(open.encode())).await.unwrap();
    assert!(matches!(agent.next().await, Some(Ok(WsMessage::Binary(_)))));
    let (_viewer, _) = Viewer::connect(&base, PTY_PORT, 0, 0).await.unwrap();

    let (mut tx, mut rx) = agent.split();
    let burst = async move {
        for seq in 0..BULK_FRAMES {
            let frame = RelayMessage::Frame(v1::StreamFrame {
                channel_id: channel_id.clone(),
                seq,
                data: vec![b'x'; 8_192].into(),
                produced_at_ms: 0,
            });
            tx.send(WsMessage::Binary(frame.encode())).await.unwrap();
        }
    };
    let heard = async {
        for _ in 0..2 {
            let heard = tokio::time::timeout(Duration::from_secs(25), rx.next())
                .await
                .expect("the relay pings");
            assert!(matches!(heard, Some(Ok(WsMessage::Ping(_)))));
        }
    };
    tokio::select! {
        () = burst => panic!("the relay must hold the agent back"),
        () = heard => {}
    }
}

/// At this pace the relay takes nothing from the producer for over a minute at a
/// time, longer than the producer waits for a relay that is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_very_slow_terminal_viewer_does_not_cost_the_producer_its_connection() {
    let (base, _shutdown, _m) = start_relay(|c| {
        unmetered(c);
        c.stall_timeout_secs = 120;
    })
    .await;
    let producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .unwrap();
    let (mut viewer, _) = Viewer::connect(&base, PTY_PORT, 0, 0).await.unwrap();
    let bulk = produce_bulk(producer);
    let started = tokio::time::Instant::now();
    let mut next = 0;
    while started.elapsed() < Duration::from_secs(80) {
        assert_eq!(viewer.recv_frame().await.unwrap().seq, next);
        next += 1;
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(!bulk.is_finished(), "the producer waits for the viewer");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_terminal_viewer_that_stopped_reading_does_not_hold_the_producer() {
    let (base, _shutdown, metrics) = start_relay(|c| {
        unmetered(c);
        c.ring_frames = 8_000;
        c.ring_bytes = 64 * 1024 * 1024;
    })
    .await;
    let producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .unwrap();
    let (mut viewer, _) = Viewer::connect(&base, PTY_PORT, 0, 0).await.unwrap();
    let _producer = tokio::time::timeout(Duration::from_secs(60), produce_bulk(producer))
        .await
        .expect("the producer continues")
        .unwrap();
    assert!(metrics
        .render_prometheus()
        .contains("opengeni_relay_stalled_disconnects_total 1"));

    // The viewer reads what was already on its way, then resumes where that ended.
    let mut next = 0;
    while let Some(frame) = viewer.recv_frame().await {
        assert_eq!(frame.seq, next);
        next += 1;
    }
    assert!(next < BULK_FRAMES);
    let (mut viewer, _) = Viewer::connect(&base, PTY_PORT, 0, next).await.unwrap();
    for expected in next..BULK_FRAMES {
        let frame = tokio::time::timeout(Duration::from_secs(20), viewer.recv_frame())
            .await
            .expect("replayed frame")
            .unwrap();
        assert_eq!(frame.seq, expected);
    }
}

/// The relay closes the socket itself: the viewer reads nothing here, and only a closed
/// socket makes its own messages fail.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_relay_closes_the_socket_of_a_viewer_that_stopped_reading() {
    let (base, _shutdown, metrics) = start_relay(unmetered).await;
    let producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .unwrap();
    let (mut viewer, _) = Viewer::connect(&base, PTY_PORT, 0, 0).await.unwrap();
    let _producer = tokio::time::timeout(Duration::from_secs(60), produce_bulk(producer))
        .await
        .expect("the producer continues")
        .unwrap();
    assert!(metrics
        .render_prometheus()
        .contains("opengeni_relay_stalled_disconnects_total 1"));
    let closed = async {
        while viewer
            .socket
            .send(WsMessage::Ping(Vec::new()))
            .await
            .is_ok()
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), closed)
        .await
        .expect("the relay closed the socket");
}

/// A plain TCP hop in front of `base`, as a proxy is. Its buffers hold megabytes that
/// the relay cannot see.
async fn hop(base: &str) -> String {
    let target = base
        .trim_start_matches("ws://")
        .trim_end_matches("/stream")
        .to_string();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("ws://{}/stream", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let (mut near, _) = listener.accept().await.unwrap();
        let mut far = tokio::net::TcpStream::connect(target).await.unwrap();
        let _ = tokio::io::copy_bidirectional(&mut near, &mut far).await;
    });
    base
}

/// With the default queue and stall limits: read the first `fast` frames at full
/// speed, then 30 KB/s for 45 seconds, far longer than the stall timeout.
async fn read_30_kb_per_second(other_replica: bool, through_hop: bool, fast: u64) {
    let defaults = |c: &mut RelayConfig| {
        c.advertise_ip = Some("127.0.0.1".parse().unwrap());
        c.rate_burst_bytes = 1 << 30;
        c.ring_frames = 1_024;
        c.ring_bytes = 16 * 1024 * 1024;
        c.splice_buffer = 256;
        c.splice_buffer_bytes = 4 * 1024 * 1024;
        c.stall_timeout_secs = 10;
    };
    let (base, _shutdown, metrics) = start_relay(defaults).await;
    let (edge, _edge_shutdown, _) = start_relay(defaults).await;
    let producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .unwrap();
    let route = producer.channel().relay_route.clone();
    let mut viewer_base = if other_replica { edge } else { base };
    if through_hop {
        viewer_base = hop(&viewer_base).await;
    }
    let (mut viewer, ack) = Viewer::connect_routed(&viewer_base, PTY_PORT, 0, 0, route.as_deref())
        .await
        .unwrap();
    assert!(ack.accepted);
    // 128 MB: far more than every socket buffer on the way can hold, so output
    // still waits at the end on any machine.
    let bulk = produce_frames(producer, 16_000);
    for seq in 0..fast {
        assert_eq!(viewer.recv_frame().await.unwrap().seq, seq);
    }
    let started = tokio::time::Instant::now();
    let mut pace = tokio::time::interval(Duration::from_micros(8_192 * 1_000_000 / 30_000));
    let mut next = fast;
    while started.elapsed() < Duration::from_secs(45) {
        pace.tick().await;
        let frame = viewer.recv_frame().await.expect("still connected");
        assert_eq!(frame.seq, next);
        next += 1;
    }
    assert!(!bulk.is_finished(), "the producer waits for the viewer");
    assert!(metrics
        .render_prometheus()
        .contains("opengeni_relay_stalled_disconnects_total 0"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_slowly_reading_terminal_viewer_stays_connected() {
    tokio::join!(
        read_30_kb_per_second(false, false, 0),
        read_30_kb_per_second(false, false, 1_000),
        read_30_kb_per_second(false, true, 0),
        read_30_kb_per_second(false, true, 1_000),
        read_30_kb_per_second(true, false, 0),
        read_30_kb_per_second(true, true, 0),
        read_30_kb_per_second(true, true, 1_000),
    );
}

/// A viewer that returned to 8 MB of replayed output, while the producer has more and
/// waits for it. The relay ends a connection without progress after three seconds.
async fn viewer_with_a_full_replay() -> (
    Viewer,
    tokio::task::JoinHandle<RelayChannel>,
    (tokio::sync::oneshot::Sender<()>, RelayMetrics),
) {
    let (base, shutdown, metrics) = start_relay(|c| {
        c.rate_burst_bytes = 1 << 30;
        c.ring_frames = 1_024;
        c.ring_bytes = 16 * 1024 * 1024;
        c.stall_timeout_secs = 3;
    })
    .await;
    let producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .unwrap();
    let producer = produce_frames(producer, 1_024).await.unwrap();
    // The relay has read all of it once a viewer gets the last frame.
    let (mut first, _) = Viewer::connect(&base, PTY_PORT, 0, 0).await.unwrap();
    while first.recv_frame().await.unwrap().seq < 1_023 {}
    drop(first);
    let (viewer, ack) = Viewer::connect(&base, PTY_PORT, 0, 0).await.unwrap();
    assert!(ack.accepted);
    let bulk = produce_frames(producer, 16_000);
    (viewer, bulk, (shutdown, metrics))
}

fn assert_no_stall(bulk: &tokio::task::JoinHandle<RelayChannel>, metrics: &RelayMetrics) {
    assert!(!bulk.is_finished(), "the producer waits for the viewer");
    assert!(metrics
        .render_prometheus()
        .contains("opengeni_relay_stalled_disconnects_total 0"));
}

/// Its answers to the pings between the replayed frames show that it is reading: the
/// socket buffers take no more for longer than the stall timeout.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_viewer_reading_its_replay_slowly_stays_connected() {
    let (mut viewer, bulk, (_shutdown, metrics)) = viewer_with_a_full_replay().await;
    let started = tokio::time::Instant::now();
    let mut pace = tokio::time::interval(Duration::from_millis(80));
    let mut next = 0;
    while started.elapsed() < Duration::from_secs(20) {
        pace.tick().await;
        let frame = viewer.recv_frame().await.expect("still connected");
        assert_eq!(frame.seq, next);
        next += 1;
    }
    assert!(next < 1_024, "still in the replay");
    assert_no_stall(&bulk, &metrics);
}

/// Replayed output that is written counts as progress by itself, without an answer to
/// a ping.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_viewer_taking_its_replay_without_answering_pings_stays_connected() {
    use tokio::io::AsyncReadExt as _;
    let (mut viewer, bulk, (_shutdown, metrics)) = viewer_with_a_full_replay().await;
    // Read past the WebSocket client, which would answer the pings: 1 MB per second.
    let stream = viewer.socket.get_mut();
    let mut pace = tokio::time::interval(Duration::from_millis(50));
    let mut chunk = vec![0; 50_000];
    for _ in 0..140 {
        pace.tick().await;
        stream
            .read_exact(&mut chunk)
            .await
            .expect("still connected");
    }
    assert_no_stall(&bulk, &metrics);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_message_over_the_size_limit_ends_the_connection() {
    use tokio_tungstenite::tungstenite::protocol::frame::{
        coding::{Data, OpCode},
        Frame,
    };
    let (base, _shutdown, _m) = start_relay(unmetered).await;
    let (mut viewer, _) = Viewer::connect(&base, PTY_PORT, 0, 0).await.unwrap();
    // One message in two fragments, each within the limit, together above it.
    for (data, last) in [(Data::Binary, false), (Data::Continue, true)] {
        let part = Frame::message(vec![0; 10 * 1024 * 1024], OpCode::Data(data), last);
        let _ = viewer.socket.send(WsMessage::Frame(part)).await;
    }
    let ended = tokio::time::timeout(Duration::from_secs(20), viewer.recv_frame())
        .await
        .expect("the relay ends the connection");
    assert!(ended.is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_slow_desktop_viewer_skips_to_the_newest_picture() {
    let (base, _shutdown, metrics) = start_relay(|c| {
        unmetered(c);
        c.splice_buffer_bytes = 2_500_000;
    })
    .await;
    let mut producer = RelayChannel::register(producer_config(&base, DESKTOP_PORT))
        .await
        .unwrap();
    let (mut viewer, _) = Viewer::connect(&base, DESKTOP_PORT, 0, 0).await.unwrap();
    // The producer never waits for the viewer, which reads nothing yet.
    for _ in 0..40 {
        producer
            .send_frame(vec![7; 1_000_000].into())
            .await
            .unwrap();
    }
    let mut last = None;
    while last != Some(39) {
        let frame = tokio::time::timeout(Duration::from_secs(20), viewer.recv_frame())
            .await
            .expect("the newest picture arrives")
            .unwrap();
        assert!(last < Some(frame.seq), "pictures stay in order");
        last = Some(frame.seq);
    }
    assert!(!metrics
        .render_prometheus()
        .contains("opengeni_relay_buffer_drops_total 0"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn producer_reconnect_resumes_from_its_cursor() {
    let (base, _shutdown, _m) = start_relay(|_| {}).await;

    let mut producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .unwrap();
    let (mut viewer, _) = Viewer::connect(&base, PTY_PORT, 0, 0).await.unwrap();
    producer
        .send_frame(prost::bytes::Bytes::from_static(b"a"))
        .await
        .unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(5), viewer.recv_frame()).await;

    // The producer reconnects (a relay blip) presenting its send cursor; the relay
    // re-accepts the open and the stream continues — the agent's RelayChannel models
    // exactly this in `reconnect`. Here we drive it directly to prove the relay
    // accepts a resume open on a known key.
    producer
        .reconnect(Duration::from_millis(0))
        .await
        .expect("producer reconnect resumes");
    // After reconnect the producer keeps shipping; the (still-connected) viewer
    // receives the next frame.
    producer
        .send_frame(prost::bytes::Bytes::from_static(b"b"))
        .await
        .unwrap();
    let got = tokio::time::timeout(Duration::from_secs(5), viewer.recv_frame())
        .await
        .expect("post-reconnect frame")
        .unwrap();
    assert_eq!(&got.data[..], b"b");
}

/// The next message the producer receives, or `None` when nothing arrives within
/// a short window (the relay dropped the viewer's message).
async fn producer_next(producer: &mut RelayChannel, wait: Duration) -> Option<RelayMessage> {
    match tokio::time::timeout(wait, producer.recv()).await {
        Ok(Ok(message)) => message,
        Ok(Err(e)) => panic!("producer recv failed: {e}"),
        Err(_) => None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_viewer_token_without_a_stream_binding_is_rejected() {
    let (base, _shutdown, metrics) = start_relay(|_| {}).await;
    let _producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .expect("producer register");
    // No binding at all, only the agent, or only the channel: each is rejected.
    let partial_bindings = [
        ("unbound", String::new()),
        ("agent-only", format!(r#","agentId":"{AGENT}""#)),
        ("channel-only", format!(r#","channelId":"ch-{PTY_PORT}""#)),
    ];
    for (case, binding) in partial_bindings {
        let before = metrics.opens_rejected();
        let token = mint(
            "ogs_",
            &format!(
                r#"{{"workspaceId":"{WORKSPACE}","sessionId":"22222222-2222-4222-8222-222222222222","viewerId":"33333333-3333-4333-8333-333333333333","leaseEpoch":0,"mode":"control","port":{PTY_PORT},"exp":4102444800{binding}}}"#
            ),
        );
        let (_v, ack) = Viewer::connect_with_token(&base, PTY_PORT, token, 0, None)
            .await
            .expect("dial");
        assert!(
            !ack.accepted,
            "a {case} viewer token cannot open a relay stream"
        );
        assert!(
            metrics.opens_rejected() > before,
            "{case} counted as rejected"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_view_token_watches_a_terminal_but_cannot_type_into_or_close_it() {
    let (base, _shutdown, metrics) = start_relay(|_| {}).await;
    let mut producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .expect("producer register");
    let (mut viewer, ack) = Viewer::connect_with_token(
        &base,
        PTY_PORT,
        viewer_token_with_mode(0, PTY_PORT, "view"),
        0,
        None,
    )
    .await
    .expect("view viewer");
    assert!(ack.accepted, "a view token may watch the terminal");

    producer
        .send_frame(prost::bytes::Bytes::from_static(b"prompt$ "))
        .await
        .unwrap();
    let got = tokio::time::timeout(Duration::from_secs(5), viewer.recv_frame())
        .await
        .expect("view viewer recv timed out")
        .expect("view viewer frame");
    assert_eq!(&got.data[..], b"prompt$ ");

    // Keystrokes and a Close from the view token never reach the shell.
    viewer.send_frame(0, b"rm -rf ~\n").await;
    let close = RelayMessage::Close(v1::StreamClose {
        channel_id: format!("ch-{PTY_PORT}"),
        reason: v1::StreamCloseReason::Normal as i32,
        message: "viewer close".to_string(),
    });
    viewer.send(&close).await;
    assert!(
        producer_next(&mut producer, Duration::from_millis(500))
            .await
            .is_none(),
        "view-mode keystrokes and Close must be dropped"
    );
    // Both drops become visible to operators (polled: a loaded runner may still
    // be processing the second message).
    tokio::time::timeout(Duration::from_secs(10), async {
        while metrics.unauthorized_drops() < 2 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("both dropped messages are counted");
    assert_eq!(metrics.unauthorized_drops(), 2);

    // The channel is still alive: output keeps flowing to the viewer.
    producer
        .send_frame(prost::bytes::Bytes::from_static(b"still-here"))
        .await
        .unwrap();
    let got = tokio::time::timeout(Duration::from_secs(5), viewer.recv_frame())
        .await
        .expect("channel survived")
        .expect("frame");
    assert_eq!(&got.data[..], b"still-here");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn desktop_input_needs_a_control_token_and_the_established_channel() {
    let (base, _shutdown, _m) = start_relay(|_| {}).await;
    let mut producer = RelayChannel::register(producer_config(&base, DESKTOP_PORT))
        .await
        .expect("producer register");
    let input = |channel: &str| {
        RelayMessage::DesktopInput(v1::DesktopInput {
            channel_id: channel.to_string(),
            ..Default::default()
        })
    };
    let channel = format!("ch-{DESKTOP_PORT}");

    // A view-only desktop viewer cannot inject input.
    let (mut watcher, ack) = Viewer::connect_with_token(
        &base,
        DESKTOP_PORT,
        viewer_token_with_mode(0, DESKTOP_PORT, "view"),
        0,
        None,
    )
    .await
    .expect("view viewer");
    assert!(ack.accepted);
    watcher.send(&input(&channel)).await;
    assert!(
        producer_next(&mut producer, Duration::from_millis(500))
            .await
            .is_none(),
        "view-mode desktop input must be dropped"
    );
    // A desktop Frame (opaque bytes) is not input either.
    watcher.send_frame(0, b"not-input").await;
    assert!(producer_next(&mut producer, Duration::from_millis(300))
        .await
        .is_none());

    // A control viewer's input reaches the producer only on its own channel.
    let (mut controller, ack) = Viewer::connect(&base, DESKTOP_PORT, 0, 0)
        .await
        .expect("control viewer");
    assert!(ack.accepted);
    controller.send(&input("ch-someone-else")).await;
    assert!(
        producer_next(&mut producer, Duration::from_millis(500))
            .await
            .is_none(),
        "input naming another channel must be dropped"
    );
    controller.send(&input(&channel)).await;
    match producer_next(&mut producer, Duration::from_secs(5)).await {
        Some(RelayMessage::DesktopInput(got)) => assert_eq!(got.channel_id, channel),
        other => panic!("expected the controller's desktop input, got {other:?}"),
    }
}

/// Regression guard for a reconnect: a replaced viewer socket must not reach the
/// producer. This also holds on the pre-fence relay (the old socket's splice ends
/// once its sink is replaced); the generation fence itself is proven at the
/// registry level by
/// `registry::tests::a_replaced_connection_cannot_forward_or_close_on_its_successor`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reconnect_leaves_only_the_live_viewer_driving_the_terminal() {
    let (base, _shutdown, _m) = start_relay(|_| {}).await;
    let mut producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .expect("producer register");
    let (mut old, _) = Viewer::connect(&base, PTY_PORT, 0, 0).await.expect("old");
    // A reconnect on the same channel replaces the old connection.
    let (mut new, ack) = Viewer::connect(&base, PTY_PORT, 0, 0).await.expect("new");
    assert!(ack.accepted);

    old.send_frame(0, b"stale-keystroke").await;
    old.send(&RelayMessage::Close(v1::StreamClose {
        channel_id: format!("ch-{PTY_PORT}"),
        reason: v1::StreamCloseReason::Normal as i32,
        message: "stale close".to_string(),
    }))
    .await;
    assert!(
        producer_next(&mut producer, Duration::from_millis(500))
            .await
            .is_none(),
        "a replaced socket's input and Close must be dropped"
    );

    new.send_frame(0, b"live-keystroke").await;
    match producer_next(&mut producer, Duration::from_secs(5)).await {
        Some(RelayMessage::Frame(f)) => assert_eq!(&f.data[..], b"live-keystroke"),
        other => panic!("expected the live viewer's keystroke, got {other:?}"),
    }
}

// ===========================================================================
// Browser live views through the agent's relay hub, against a browserd
// frame-source double: a page busy when its view opens sends its first frame
// only once it answers, and a stream that never becomes ready leaves nothing
// behind.

/// What browserd sends on a frame socket once it has opened the subscription
/// (the wire value both ends agree on).
const FRAMES_SUBSCRIBED_PING: &[u8] = b"opengeni.frames.subscribed";

/// A browserd frame source double. Every subscription optionally gets the
/// subscribed ping at once and one frame after `first_frame_after`; `open`
/// counts the frame sockets still connected.
struct BrowserdFrames {
    port: u16,
    open: std::sync::Arc<std::sync::atomic::AtomicUsize>,
}

#[allow(clippy::result_large_err)] // tungstenite's handshake callback owns this type.
async fn browserd_frames(
    subscribed_ping: bool,
    first_frame_after: Option<Duration>,
) -> BrowserdFrames {
    use std::sync::atomic::Ordering;
    use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
    use tokio_tungstenite::tungstenite::http::{header::SEC_WEBSOCKET_PROTOCOL, HeaderValue};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let open = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = open.clone();
    tokio::spawn(async move {
        while let Ok((tcp, _)) = listener.accept().await {
            let open = counter.clone();
            tokio::spawn(async move {
                let Ok(mut socket) = tokio_tungstenite::accept_hdr_async(
                    tcp,
                    |_: &Request, mut response: Response| {
                        response.headers_mut().insert(
                            SEC_WEBSOCKET_PROTOCOL,
                            HeaderValue::from_static("opengeni.browser.v1"),
                        );
                        Ok(response)
                    },
                )
                .await
                else {
                    return;
                };
                open.fetch_add(1, Ordering::SeqCst);
                if subscribed_ping {
                    let _ = socket
                        .send(WsMessage::Ping(FRAMES_SUBSCRIBED_PING.to_vec()))
                        .await;
                }
                let frame_due = tokio::time::sleep(first_frame_after.unwrap_or(Duration::MAX / 4));
                tokio::pin!(frame_due);
                let mut frame_sent = first_frame_after.is_none();
                loop {
                    tokio::select! {
                        message = socket.next() => match message {
                            None | Some(Err(_) | Ok(WsMessage::Close(_))) => break,
                            Some(Ok(_)) => {}
                        },
                        () = &mut frame_due, if !frame_sent => {
                            frame_sent = true;
                            if socket.send(WsMessage::Binary(b"first-frame".to_vec())).await.is_err() {
                                break;
                            }
                        }
                    }
                }
                open.fetch_sub(1, Ordering::SeqCst);
            });
        }
    });
    BrowserdFrames { port, open }
}

impl BrowserdFrames {
    fn open(&self) -> usize {
        self.open.load(std::sync::atomic::Ordering::SeqCst)
    }
}

fn browser_frames_request() -> v1::BrowserFramesOpenRequest {
    v1::BrowserFramesOpenRequest {
        browser_session_id: "session".to_string(),
        controller_generation: "controller".to_string(),
        target_id: "target".to_string(),
        view_token: "v".repeat(32),
        // A view grant is at most minutes long.
        expires_at_ms: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_millis()
            .saturating_add(60_000)
            .try_into()
            .expect("expiry"),
        format: "jpeg".to_string(),
        quality: 70,
        max_width: 1_440,
        max_height: 900,
        every_nth_frame: 1,
        ..Default::default()
    }
}

fn relay_hub(base: &str) -> opengeni_agent_stream::RelayHub {
    opengeni_agent_stream::RelayHub::new(opengeni_agent_stream::RelayHubConfig {
        workspace_id: WORKSPACE.to_string(),
        agent_id: AGENT.to_string(),
        credential: opengeni_agent_stream::RelayCredential::fixed(base, agent_token()),
        allow_screen_control: false,
    })
}

/// A view viewer on the exact channel the hub registered.
async fn view_channel(base: &str, channel: &v1::StreamChannel) -> Viewer {
    let url = format!(
        "{base}?ws={WORKSPACE}&agent={AGENT}&port={}&channel={}",
        channel.port, channel.channel_id
    );
    let (mut socket, _resp) = tokio_tungstenite::connect_async(&url).await.expect("dial");
    let open = RelayMessage::Open(v1::StreamOpen {
        channel: Some(channel.clone()),
        token: bound_viewer_token(channel.port, AGENT, &channel.channel_id),
        role: v1::StreamRole::Client as i32,
        resume_from_seq: 0,
    });
    socket
        .send(WsMessage::Binary(open.encode()))
        .await
        .expect("send open");
    match next_msg(&mut socket).await {
        Some(RelayMessage::OpenAck(ack)) => assert!(ack.accepted, "the viewer pairs"),
        other => panic!("expected OpenAck, got {other:?}"),
    }
    Viewer {
        socket,
        channel_id: channel.channel_id.clone(),
    }
}

/// Waits up to `within` for `done`.
async fn eventually(within: Duration, done: impl Fn() -> bool) -> bool {
    let deadline = tokio::time::Instant::now() + within;
    while tokio::time::Instant::now() < deadline {
        if done() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    done()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_browser_view_opened_on_a_busy_page_pairs_at_once_and_gets_its_first_frame_later() {
    use opengeni_agent_platform::StreamRegistry as _;
    let (base, _shutdown, _metrics) = start_relay(|_| {}).await;
    // The page answers 6 s after the view opens, past the hub's 5 s ready wait.
    let browserd = browserd_frames(true, Some(Duration::from_secs(6))).await;
    let hub = relay_hub(&base);

    let opened = std::time::Instant::now();
    let channel = hub
        .register_browser_frames(browserd.port, &browser_frames_request())
        .await
        .expect("the view opens while its page is busy");
    assert!(
        opened.elapsed() < Duration::from_secs(2),
        "{:?}",
        opened.elapsed()
    );

    let mut viewer = view_channel(&base, &channel).await;
    let frame = tokio::time::timeout(Duration::from_secs(10), viewer.recv_frame())
        .await
        .expect("the first frame arrives once the page answers")
        .expect("a frame");
    assert_eq!(&frame.data[..], b"first-frame");
    assert!(
        opened.elapsed() >= Duration::from_secs(5),
        "{:?}",
        opened.elapsed()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_browser_view_that_never_becomes_ready_leaves_no_pump_behind() {
    use opengeni_agent_platform::StreamRegistry as _;
    let (base, _shutdown, metrics) = start_relay(|_| {}).await;
    // A browserd that never confirms the subscription (an old one, on a page
    // that never answers): every try gives up, and none stays behind.
    let browserd = browserd_frames(false, None).await;
    let hub = relay_hub(&base);
    for attempt in 0..3 {
        let error = hub
            .register_browser_frames(browserd.port, &browser_frames_request())
            .await
            .expect_err("a stream that never becomes ready fails to open");
        assert_eq!(
            error.code(),
            v1::ErrorCode::Timeout,
            "attempt {attempt}: {error:?}"
        );
        assert!(
            eventually(Duration::from_secs(1), || browserd.open() == 0).await,
            "attempt {attempt}: the browserd subscription stays open ({} open)",
            browserd.open()
        );
        assert!(
            eventually(Duration::from_secs(1), || metrics.live_channels() == 0).await,
            "attempt {attempt}: the relay channel stays open ({} live)",
            metrics.live_channels()
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn closing_a_view_whose_page_never_answers_ends_its_browserd_stream() {
    use opengeni_agent_platform::StreamRegistry as _;
    let (base, _shutdown, metrics) = start_relay(|_| {}).await;
    let browserd = browserd_frames(true, None).await;
    let hub = relay_hub(&base);
    for attempt in 0..3 {
        let channel = hub
            .register_browser_frames(browserd.port, &browser_frames_request())
            .await
            .expect("the view opens");
        let mut viewer = view_channel(&base, &channel).await;
        assert_eq!(browserd.open(), 1, "attempt {attempt}");
        viewer
            .send(&RelayMessage::Close(v1::StreamClose {
                channel_id: channel.channel_id.clone(),
                reason: v1::StreamCloseReason::Normal as i32,
                message: "view closed".to_string(),
            }))
            .await;
        assert!(
            eventually(Duration::from_secs(2), || browserd.open() == 0).await,
            "attempt {attempt}: the browserd subscription stays open"
        );
        assert!(
            eventually(Duration::from_secs(2), || metrics.live_channels() == 0).await,
            "attempt {attempt}: the relay channel stays open ({} live)",
            metrics.live_channels()
        );
    }
}

// === Connection lifetime ====================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_machine_connection_ends_with_its_token_and_resumes_with_the_next() {
    let (base, _shutdown, metrics) = start_relay(|_| {}).await;
    let mut config = producer_config(&base, PTY_PORT);
    let credential = opengeni_agent_stream::RelayCredential::fixed(
        base.clone(),
        agent_token_until(in_seconds(2)),
    );
    config.credential = credential.clone();
    let mut producer = RelayChannel::register(config).await.unwrap();
    let (mut viewer, _) = Viewer::connect(&base, PTY_PORT, 0, 0).await.unwrap();

    assert!(
        tokio::time::timeout(Duration::from_millis(900), producer.recv())
            .await
            .is_err(),
        "the connection stays while its token is valid"
    );
    let ended = tokio::time::timeout(Duration::from_secs(5), producer.recv())
        .await
        .expect("the relay ends the connection");
    assert!(
        ended.is_err_and(|error| error.retryable()),
        "ended so that the machine connects again, not as a closed stream"
    );
    assert!(metrics
        .render_prometheus()
        .contains("opengeni_relay_expired_disconnects_total 1"));

    // The viewer stayed; the machine carries on with its next token.
    viewer.send_frame(0, b"typed meanwhile").await;
    credential.set(opengeni_agent_stream::RelayEndpoint {
        url: base.clone(),
        token: agent_token(),
        expires_at_ms: None,
    });
    producer.reconnect(Duration::ZERO).await.unwrap();
    assert!(matches!(
        producer_next(&mut producer, Duration::from_secs(5)).await,
        Some(RelayMessage::Frame(frame)) if frame.data.as_ref() == b"typed meanwhile"
    ));
    producer
        .send_frame(prost::bytes::Bytes::from_static(b"after"))
        .await
        .unwrap();
    let frame = tokio::time::timeout(Duration::from_secs(5), viewer.recv_frame())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(frame.data.as_ref(), b"after");
}

/// Output and typing run for several token lifetimes while both sides renew every
/// second, each time with a token that lasts four seconds.
async fn assert_renewals_are_invisible(
    viewer_base: &str,
    producer_base: &str,
    metrics: &RelayMetrics,
    routed: bool,
) {
    const TOKEN_SECONDS: u64 = 4;
    const RENEWALS: u64 = 8;
    const PER_RENEWAL: u64 = 20;
    let mut config = producer_config(producer_base, PTY_PORT);
    let credential = opengeni_agent_stream::RelayCredential::fixed(
        producer_base,
        agent_token_until(in_seconds(TOKEN_SECONDS)),
    );
    config.credential = credential.clone();
    let mut producer = RelayChannel::register(config).await.unwrap();
    let route = producer.channel().relay_route.clone();
    assert_eq!(route.is_some(), routed);
    let (mut viewer, ack) = Viewer::connect_with_token(
        viewer_base,
        PTY_PORT,
        renewing_token(in_seconds(TOKEN_SECONDS), 0, "control"),
        0,
        route.as_deref(),
    )
    .await
    .unwrap();
    assert!(ack.accepted);

    let renewing = credential.clone();
    let url = producer_base.to_string();
    let machine = tokio::spawn(async move {
        let mut typed = Vec::new();
        for _ in 0..RENEWALS {
            renewing.set(opengeni_agent_stream::RelayEndpoint {
                url: url.clone(),
                token: agent_token_until(in_seconds(TOKEN_SECONDS)),
                expires_at_ms: None,
            });
            for _ in 0..PER_RENEWAL {
                producer
                    .send_frame(prost::bytes::Bytes::from_static(b"out"))
                    .await
                    .expect("the machine connection stays open");
                if let Ok(message) =
                    tokio::time::timeout(Duration::from_millis(50), producer.recv()).await
                {
                    match message.expect("the machine connection stays open") {
                        Some(RelayMessage::Frame(frame)) => typed.push(frame.seq),
                        other => panic!("unexpected {other:?}"),
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            }
        }
        while typed.len() < usize::try_from(RENEWALS * PER_RENEWAL).unwrap() {
            match producer
                .recv()
                .await
                .expect("the machine connection stays open")
            {
                Some(RelayMessage::Frame(frame)) => typed.push(frame.seq),
                other => panic!("unexpected {other:?}"),
            }
        }
        typed
    });
    for expected in 0..RENEWALS * PER_RENEWAL {
        if expected % PER_RENEWAL == 0 {
            viewer
                .renew(renewing_token(in_seconds(TOKEN_SECONDS), 0, "control"))
                .await;
        }
        let frame = tokio::time::timeout(Duration::from_secs(5), viewer.recv_frame())
            .await
            .expect("output keeps coming")
            .expect("the viewer connection stays open");
        assert_eq!(frame.seq, expected);
        viewer.send_frame(expected, b"k").await;
    }
    let typed = tokio::time::timeout(Duration::from_secs(10), machine)
        .await
        .expect("every keystroke arrives")
        .unwrap();
    assert_eq!(typed, (0..RENEWALS * PER_RENEWAL).collect::<Vec<_>>());
    let rendered = metrics.render_prometheus();
    assert!(rendered.contains("opengeni_relay_reconnects_total 0"));
    assert!(rendered.contains("opengeni_relay_expired_disconnects_total 0"));
    assert!(rendered.contains("opengeni_relay_opens_accepted_total 2"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn renewed_connections_go_on_without_a_missed_frame_or_keystroke() {
    let (base, _shutdown, metrics) = start_relay(|_| {}).await;
    assert_renewals_are_invisible(&base, &base, &metrics, false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn renewals_reach_the_owning_replica() {
    let advertise = |c: &mut RelayConfig| c.advertise_ip = Some("127.0.0.1".parse().unwrap());
    let (owner, _owner_shutdown, metrics) = start_relay(advertise).await;
    let (edge, _edge_shutdown, _) = start_relay(advertise).await;
    assert_renewals_are_invisible(&edge, &owner, &metrics, true).await;
}

fn expired_disconnects(metrics: &RelayMetrics, count: u64) -> bool {
    metrics.render_prometheus().contains(&format!(
        "opengeni_relay_expired_disconnects_total {count}\n"
    ))
}

/// A machine whose token ends in two seconds, and the credential that replaces it.
async fn producer_until_soon(base: &str) -> (RelayChannel, opengeni_agent_stream::RelayCredential) {
    let mut config = producer_config(base, PTY_PORT);
    let credential = opengeni_agent_stream::RelayCredential::fixed(
        base.to_string(),
        agent_token_until(in_seconds(2)),
    );
    config.credential = credential.clone();
    (RelayChannel::register(config).await.unwrap(), credential)
}

/// The machine's next token is there in time, but its output is held up by a viewer
/// that reads nothing until the first token has expired.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_renewal_waiting_behind_output_keeps_the_machine_connected() {
    let (base, _shutdown, metrics) = start_relay(|c| {
        unmetered(c);
        c.stall_timeout_secs = 60;
    })
    .await;
    let (producer, credential) = producer_until_soon(&base).await;
    let (mut viewer, _) = Viewer::connect(&base, PTY_PORT, 0, 0).await.unwrap();
    // Quiet for a while first: the relay must notice that there is output again.
    tokio::time::sleep(Duration::from_millis(1_300)).await;
    let mut bulk = produce_bulk(producer);
    // The next token arrives once the sockets are full.
    tokio::time::sleep(Duration::from_millis(300)).await;
    credential.set(opengeni_agent_stream::RelayEndpoint {
        url: base.clone(),
        token: agent_token(),
        expires_at_ms: None,
    });
    assert!(
        tokio::time::timeout(Duration::from_secs(5), &mut bulk)
            .await
            .is_err(),
        "the producer waits for the viewer"
    );
    for expected in 0..BULK_FRAMES {
        let frame = tokio::time::timeout(Duration::from_secs(20), viewer.recv_frame())
            .await
            .expect("every frame arrives")
            .unwrap();
        assert_eq!(frame.seq, expected);
    }
    // Quiet again, it stays on the renewed token.
    let mut producer = bulk.await.unwrap();
    assert!(
        tokio::time::timeout(Duration::from_secs(3), producer.recv())
            .await
            .is_err()
    );
    assert!(expired_disconnects(&metrics, 0));
}

/// Without a renewal the connection ends once the earlier output has been read, also
/// when the viewer has stopped reading for good.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_expired_machine_ends_after_its_backlog_when_the_viewer_stopped_reading() {
    let (base, _shutdown, metrics) = start_relay(|c| {
        unmetered(c);
        c.stall_timeout_secs = 4;
    })
    .await;
    let (producer, _credential) = producer_until_soon(&base).await;
    let (_viewer, _) = Viewer::connect(&base, PTY_PORT, 0, 0).await.unwrap();
    let mut bulk = produce_bulk(producer);
    assert!(
        tokio::time::timeout(Duration::from_millis(3_500), &mut bulk)
            .await
            .is_err(),
        "the producer waits for the viewer"
    );
    assert!(expired_disconnects(&metrics, 0), "output is still unread");
    let _producer = tokio::time::timeout(Duration::from_secs(60), bulk)
        .await
        .expect("the relay read the rest")
        .unwrap();
    assert!(eventually(Duration::from_secs(10), || expired_disconnects(&metrics, 1)).await);
}

/// A machine that never stops sending does not outlive its token beyond the limit,
/// whether its viewer reads or not.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_expired_machine_that_keeps_sending_ends_at_the_limit() {
    for viewer_reads in [true, false] {
        let (base, _shutdown, metrics) = start_relay(|c| {
            unmetered(c);
            c.expired_backlog_limit = Duration::from_secs(3);
        })
        .await;
        let (mut producer, _credential) = producer_until_soon(&base).await;
        let (mut viewer, _) = Viewer::connect(&base, PTY_PORT, 0, 0).await.unwrap();
        let reading = tokio::spawn(async move {
            while viewer_reads && viewer.recv_frame().await.is_some() {}
            std::future::pending::<()>().await;
            drop(viewer);
        });
        let sending = tokio::spawn(async move {
            let chunk = vec![b'x'; if viewer_reads { 64 } else { 8_192 }];
            while producer.send_frame(chunk.clone().into()).await.is_ok() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        });
        tokio::time::sleep(Duration::from_millis(3_500)).await;
        assert!(expired_disconnects(&metrics, 0), "still sending");
        assert!(
            eventually(Duration::from_secs(10), || expired_disconnects(&metrics, 1)).await,
            "ended at the limit (viewer reads: {viewer_reads})"
        );
        tokio::time::timeout(Duration::from_secs(10), sending)
            .await
            .expect("the machine sees its connection end")
            .unwrap();
        reading.abort();
    }
}

/// Whether the relay has ended the viewer's connection before `by` (unix seconds).
async fn ended_before(viewer: &mut Viewer, by: u64) -> bool {
    ended_before_time(viewer, Duration::from_secs(by)).await
}

/// Whether the connection is still open halfway through the second `exp` names. The
/// relay ends it when that second is over: a token is valid through all of it. Half a
/// second is left for hold-ups on either side.
async fn open_through(viewer: &mut Viewer, exp: u64) -> bool {
    let halfway = Duration::from_secs(exp) + Duration::from_millis(500);
    !ended_before_time(viewer, halfway).await
}

async fn ended_before_time(viewer: &mut Viewer, by: Duration) -> bool {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap();
    let left = by.saturating_sub(now);
    tokio::time::timeout(left, viewer.recv_frame()).await == Ok(None)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_viewer_connection_ends_with_its_token_only_when_its_client_renews() {
    let (base, _shutdown, _m) = start_relay(|_| {}).await;
    let mut producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .unwrap();
    let exp = in_seconds(2);
    let connect = |token| Viewer::connect_with_token(&base, PTY_PORT, token, 0, None);
    let (mut renewing, _) = connect(renewing_token(exp, 0, "view")).await.unwrap();
    assert!(open_through(&mut renewing, exp).await, "valid until then");
    assert!(ended_before(&mut renewing, exp + 4).await);

    // A client that only presents a token when it connects keeps its stream.
    let exp = in_seconds(1);
    let (mut other, _) = connect(viewer_token_until(exp, 0, "view", ""))
        .await
        .unwrap();
    assert!(!ended_before(&mut other, exp + 4).await);
    producer
        .send_frame(prost::bytes::Bytes::from_static(b"still here"))
        .await
        .unwrap();
    assert!(other.recv_frame().await.is_some());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refused_renewal_leaves_the_connection_to_its_current_token() {
    let (base, _shutdown, _m) = start_relay(|_| {}).await;
    let _producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .unwrap();
    let later = in_seconds(600);
    let other_channel = renewing_token(later, 5, "view").replace("ogs_", "ogs_x");
    let refused = [
        ("an earlier epoch", renewing_token(later, 4, "view")),
        (
            "an expired token",
            renewing_token(in_seconds(0) - 5, 5, "view"),
        ),
        ("an altered token", other_channel),
        ("another kind of token", agent_token()),
    ];
    for (case, token) in refused {
        let exp = in_seconds(2);
        let (mut viewer, ack) =
            Viewer::connect_with_token(&base, PTY_PORT, renewing_token(exp, 5, "view"), 0, None)
                .await
                .unwrap();
        assert!(ack.accepted, "{case}");
        viewer.renew(token).await;
        assert!(open_through(&mut viewer, exp).await, "{case}");
        assert!(ended_before(&mut viewer, exp + 4).await, "{case}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_renewal_cannot_change_the_role_of_a_connection() {
    let (base, _shutdown, _m) = start_relay(|_| {}).await;
    let _producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .unwrap();
    let exp = in_seconds(2);
    let (mut viewer, _) =
        Viewer::connect_with_token(&base, PTY_PORT, renewing_token(exp, 0, "view"), 0, None)
            .await
            .unwrap();
    // A valid open for the same channel, as its producer.
    viewer.renew_as(v1::StreamRole::Agent, agent_token()).await;
    assert!(open_through(&mut viewer, exp).await);
    assert!(ended_before(&mut viewer, exp + 4).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_connection_that_ends_with_its_token_keeps_ending_with_the_next() {
    let (base, _shutdown, _m) = start_relay(|_| {}).await;
    let _producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .unwrap();
    let (mut viewer, _) = Viewer::connect_with_token(
        &base,
        PTY_PORT,
        renewing_token(in_seconds(2), 0, "view"),
        0,
        None,
    )
    .await
    .unwrap();
    // The next token does not say that its client renews.
    let exp = in_seconds(4);
    viewer.renew(viewer_token_until(exp, 0, "view", "")).await;
    assert!(open_through(&mut viewer, exp).await, "renewed until then");
    assert!(ended_before(&mut viewer, exp + 4).await);
}

/// A screen that counts how often it is captured.
#[derive(Default)]
struct CountedScreen(std::sync::atomic::AtomicU64);

impl CountedScreen {
    fn captures(&self) -> u64 {
        self.0.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Captures during the next `within`.
    async fn captures_in(&self, within: Duration) -> u64 {
        let before = self.captures();
        tokio::time::sleep(within).await;
        self.captures() - before
    }
}

#[async_trait::async_trait]
impl opengeni_agent_platform::DesktopBackend for CountedScreen {
    fn probe(&self) -> Option<v1::Display> {
        Some(v1::Display::default())
    }
    async fn capture(
        &self,
    ) -> opengeni_agent_platform::PlatformResult<opengeni_agent_platform::CapturedFrame> {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(opengeni_agent_platform::CapturedFrame {
            png: b"picture".to_vec(),
            width: 4,
            height: 4,
        })
    }
    async fn inject(&self, _: &v1::DesktopInput) -> opengeni_agent_platform::PlatformResult<()> {
        Ok(())
    }
}

/// The longest the relay takes to notice: its pair timeout here plus one check.
const UNWATCHED: Duration = Duration::from_secs(4 + 5);

async fn open_desktop(base: &str) -> (std::sync::Arc<CountedScreen>, v1::StreamChannel) {
    use opengeni_agent_platform::StreamRegistry as _;
    let screen = std::sync::Arc::new(CountedScreen::default());
    let channel = relay_hub(base)
        .register_desktop(
            screen.clone(),
            &v1::Display::default(),
            &v1::DesktopEnsureRequest::default(),
        )
        .await
        .expect("the desktop opens");
    (screen, channel)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_desktop_is_captured_only_while_someone_may_be_watching() {
    let (base, _shutdown, metrics) = start_relay(|c| c.pair_timeout_secs = 4).await;
    let (screen, channel) = open_desktop(&base).await;
    // A viewer that keeps losing its connection gets the same stream each time.
    let mut last = None;
    let watched = tokio::time::Instant::now();
    while watched.elapsed() < UNWATCHED + Duration::from_secs(3) {
        let mut viewer = view_channel(&base, &channel).await;
        let newest = async {
            // Replayed pictures come first; go on to a new one.
            loop {
                let seq = viewer.recv_frame().await.expect("the stream goes on").seq;
                if last.is_none_or(|last| seq > last) {
                    return seq;
                }
            }
        };
        last = Some(
            tokio::time::timeout(Duration::from_secs(5), newest)
                .await
                .expect("a new picture"),
        );
        drop(viewer);
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    assert!(screen.captures_in(Duration::from_secs(1)).await > 0);

    // Nobody returns.
    tokio::time::sleep(UNWATCHED).await;
    assert_eq!(screen.captures_in(Duration::from_secs(2)).await, 0);
    assert_eq!(metrics.live_channels(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_desktop_nobody_watches_ends_also_when_the_relay_was_away() {
    let port = free_port().await;
    let base = format!("ws://127.0.0.1:{port}/stream");
    let start = || relay_process_with(port, &["--pair-timeout-secs", "4"]);
    let relay = start().await;
    let (screen, _channel) = open_desktop(&base).await;
    drop(relay);
    tokio::time::sleep(Duration::from_secs(2)).await;
    let _relay = start().await;
    let away = screen.captures();
    assert!(
        eventually(Duration::from_secs(35), || screen.captures() > away).await,
        "the machine connects again, and a viewer could too"
    );
    tokio::time::sleep(UNWATCHED).await;
    assert_eq!(screen.captures_in(Duration::from_secs(2)).await, 0);
}

#[cfg(target_os = "linux")]
const WAITING_INPUTS: usize = 128;

/// The machine learns that its desktop was closed even when it was still sending: the
/// relay reads on until the machine hangs up, so the connection isn't reset.
// The input has to fit in the socket buffers without being read, and their size differs
// between platforms: where they are smaller, the relay ends the connection as stalled.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_machine_that_is_still_sending_receives_the_close() {
    let (base, _shutdown, metrics) = start_relay(|c| {
        unmetered(c);
        c.pair_timeout_secs = 1;
    })
    .await;
    let mut config = producer_config(&base, DESKTOP_PORT);
    config.channel.kind = v1::StreamKind::Desktop as i32;
    let mut producer = RelayChannel::register(config).await.unwrap();
    // More input than the machine's receive window holds, so the close has to wait
    // on the relay's side of the connection until the machine reads.
    let (mut viewer, _) = Viewer::connect(&base, DESKTOP_PORT, 0, 0).await.unwrap();
    for _ in 0..WAITING_INPUTS {
        viewer
            .send(&RelayMessage::DesktopInput(v1::DesktopInput {
                channel_id: format!("ch-{DESKTOP_PORT}"),
                event: Some(v1::desktop_input::Event::Key(v1::KeyEvent {
                    key: "x".repeat(8_192),
                    ..Default::default()
                })),
            }))
            .await;
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    drop(viewer);
    let mut closed_at = None;
    // Send for one more second after the relay closed the stream, without reading.
    while closed_at.is_none_or(|at: tokio::time::Instant| at.elapsed() < Duration::from_secs(1)) {
        let _ = producer.send_frame(vec![b'x'; 8_192].into()).await;
        tokio::time::sleep(Duration::from_millis(5)).await;
        if closed_at.is_none() && metrics.live_channels() == 0 {
            closed_at = Some(tokio::time::Instant::now());
        }
    }
    let mut inputs = 0;
    loop {
        match producer_next(&mut producer, Duration::from_secs(5)).await {
            Some(RelayMessage::DesktopInput(_)) => inputs += 1,
            Some(RelayMessage::Close(_)) => break,
            other => panic!("expected the close after {inputs} inputs, got {other:?}"),
        }
    }
    assert_eq!(inputs, WAITING_INPUTS);
}

// The command is a Unix shell script; the relay side is the same on every platform.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_terminal_nobody_watches_keeps_running() {
    use opengeni_agent_platform::StreamRegistry as _;
    let (base, _shutdown, _m) = start_relay(|c| c.pair_timeout_secs = 4).await;
    let hub = relay_hub(&base);
    let seconds = UNWATCHED.as_secs() + 3;
    let opened = hub
        .open_pty(
            &v1::PtyOpenRequest {
                command: vec![
                    "/bin/sh".to_string(),
                    "-c".to_string(),
                    format!(
                        "i=0; while [ $i -lt {seconds} ]; do echo tick; sleep 1; i=$((i+1)); done; echo finished; cat"
                    ),
                ],
                cols: 80,
                rows: 24,
                ..Default::default()
            },
            &[],
        )
        .await
        .expect("the terminal opens");
    tokio::time::sleep(UNWATCHED).await;
    let mut viewer = view_channel(&base, &opened.channel.expect("a channel")).await;
    let mut output = String::new();
    tokio::time::timeout(Duration::from_secs(15), async {
        while !output.contains("finished") {
            let frame = viewer.recv_frame().await.expect("the terminal is open");
            output.push_str(&String::from_utf8_lossy(&frame.data));
        }
    })
    .await
    .expect("the command finishes");
    assert_eq!(output.matches("tick").count() as u64, seconds, "{output}");
}

/// The shell waits at its prompt, so nothing would draw the screen again.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_idle_terminal_still_shows_its_screen_when_it_is_reopened() {
    use opengeni_agent_platform::StreamRegistry as _;
    let (base, _shutdown, metrics) = start_relay(|c| c.pair_timeout_secs = 4).await;
    let hub = relay_hub(&base);
    let opened = hub
        .open_pty(
            &v1::PtyOpenRequest {
                command: vec![
                    "/bin/sh".to_string(),
                    "-c".to_string(),
                    "echo prompt; exec cat".to_string(),
                ],
                cols: 80,
                rows: 24,
                ..Default::default()
            },
            &[],
        )
        .await
        .expect("the terminal opens");
    let channel = opened.channel.expect("a channel");
    for _ in 0..2 {
        let mut viewer = view_channel(&base, &channel).await;
        // The newline the machine types at the start may be echoed first.
        let shown = async {
            let mut screen = Vec::new();
            while !String::from_utf8_lossy(&screen).contains("prompt") {
                let frame = viewer.recv_frame().await.expect("the terminal is open");
                screen.extend_from_slice(&frame.data);
            }
        };
        tokio::time::timeout(Duration::from_secs(5), shown)
            .await
            .expect("the screen is replayed");
        drop(viewer);
        tokio::time::sleep(UNWATCHED).await;
    }
    assert_eq!(metrics.live_channels(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_renewal_carries_the_input_rights_of_the_new_token() {
    let (base, _shutdown, _m) = start_relay(|_| {}).await;
    let mut producer = RelayChannel::register(producer_config(&base, PTY_PORT))
        .await
        .unwrap();
    let later = in_seconds(600);
    let (mut viewer, _) = Viewer::connect_with_token(
        &base,
        PTY_PORT,
        renewing_token(later, 0, "control"),
        0,
        None,
    )
    .await
    .unwrap();
    viewer.send_frame(0, b"first").await;
    viewer.renew(renewing_token(later, 0, "view")).await;
    viewer.send_frame(1, b"second").await;
    viewer.renew(renewing_token(later, 0, "control")).await;
    viewer.send_frame(2, b"third").await;
    for expected in [&b"first"[..], b"third"] {
        assert!(matches!(
            producer_next(&mut producer, Duration::from_secs(5)).await,
            Some(RelayMessage::Frame(frame)) if frame.data.as_ref() == expected
        ));
    }
}
