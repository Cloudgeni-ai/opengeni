//! The TLS-WebSocket relay transport (the concrete fallback).
//!
//! A machine that sleeps, changes network or loses a NAT mapping keeps a socket
//! that looks open, so an idle terminal would wait on it forever. The transport
//! therefore pings the relay and reports a lost connection once the relay has
//! stopped answering; the pump then reconnects and resumes.

use std::collections::VecDeque;
use std::future::poll_fn;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::task::{ready, Context, Poll};
use std::time::Duration;

use async_trait::async_trait;
use futures_util::{SinkExt as _, StreamExt as _};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::time::{interval_at, Instant, Interval, MissedTickBehavior};
use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;
use tokio_tungstenite::tungstenite::{Error as WsError, Message as WsMessage};
use tokio_tungstenite::{Connector, MaybeTlsStream, WebSocketStream};

use crate::codec::RelayMessage;
use crate::error::{StreamError, StreamResult};

use super::RelayTransport;

/// How often the transport looks at its connection. It counts these steps
/// rather than elapsed time, so a sleep, or a pump that was busy elsewhere,
/// counts as one.
const STEP: Duration = Duration::from_secs(5);
/// The most one plain write hands to the socket. Windows takes a write of any
/// size into its buffer, which would hide whether a large message is still
/// moving. TLS writes are vectored, and rustls already bounds what it holds.
const WRITE_BYTES: usize = 256 << 10;

/// Steps between pings.
const STEPS_BETWEEN_PINGS: u32 = 3;

/// Steps without a sign of life that mean the connection is lost.
const SILENT_STEPS: u32 = 12;

/// Writing this much in one step shows a slow connection still draining, with
/// the relay's answer queued behind it.
const DRAINING_BYTES: u64 = 64 * 1024;

/// How much a blocked send reads ahead for [`WssTransport::recv`]. Past this it
/// stops reading, no longer hears the relay, and gives the connection up unless
/// the send moves again, so this leaves room for a large paste.
const READ_AHEAD_BYTES: usize = 8 << 20;

/// A relay transport over a TLS WebSocket. Each [`RelayMessage`] is one binary
/// WebSocket frame.
#[allow(clippy::struct_excessive_bools)] // Independent facts about one connection.
pub struct WssTransport {
    socket: WebSocketStream<MaybeTlsStream<Counted>>,
    traffic: Arc<Traffic>,
    ticks: Interval,
    /// The traffic seen at the last step.
    seen: (u64, u64),
    steps: u32,
    silent: u32,
    /// A ping is queued but not fully written.
    flush_due: bool,
    /// Messages that arrived while a send was blocked.
    read_ahead: VecDeque<Vec<u8>>,
    /// The size of `read_ahead`.
    read_ahead_bytes: usize,
    /// The relay's close arrived while a send was blocked.
    ended: bool,
    /// The relay has answered a ping, so its silence means something. A proxy
    /// that drops pings must not cost a working connection.
    answers_pings: bool,
    /// The connection was given up. Its socket still accepts writes, so later
    /// sends must not reach it.
    lost: bool,
}

impl WssTransport {
    /// Dials `wss://…` and completes the WebSocket handshake.
    ///
    /// # Errors
    ///
    /// [`StreamError::Transport`] if the connection / handshake fails.
    pub async fn dial(url: &str) -> StreamResult<Self> {
        Self::dial_stepping(url, STEP).await
    }

    /// [`dial`](Self::dial), looking at the connection every `step`.
    async fn dial_stepping(url: &str, step: Duration) -> StreamResult<Self> {
        let traffic = Arc::new(Traffic::default());
        let socket = connect(url, Arc::clone(&traffic))
            .await
            .map_err(|e| StreamError::Transport(format!("wss connect {url}: {e}")))?;
        Ok(Self {
            socket,
            traffic,
            ticks: ticks(step),
            seen: (0, 0),
            steps: 0,
            silent: 0,
            flush_due: false,
            read_ahead: VecDeque::new(),
            read_ahead_bytes: 0,
            ended: false,
            answers_pings: false,
            lost: false,
        })
    }

    /// One step of an otherwise idle wait: judges the relay's silence and pings
    /// it when due.
    async fn step(&mut self) -> StreamResult<()> {
        let now = self.traffic.totals();
        let (received, sent) = (now.0 - self.seen.0, now.1 - self.seen.1);
        self.seen = now;
        if received > 0 || sent >= DRAINING_BYTES {
            self.silent = 0;
        } else {
            self.silent += 1;
        }
        if self.answers_pings && self.silent >= SILENT_STEPS {
            return Err(self.give_up("the relay stopped answering"));
        }
        let due = self.steps % STEPS_BETWEEN_PINGS == 0;
        self.steps = self.steps.wrapping_add(1);
        if due && !self.flush_due {
            // One poll: a socket with no room skips this ping.
            let queued = poll_fn(|cx| {
                Poll::Ready(match self.socket.poll_ready_unpin(cx) {
                    Poll::Ready(Ok(())) => self
                        .socket
                        .start_send_unpin(WsMessage::Ping(Vec::new()))
                        .map(|()| true),
                    Poll::Ready(Err(e)) => Err(e),
                    Poll::Pending => Ok(false),
                })
            })
            .await;
            self.flush_due =
                queued.map_err(|e| StreamError::Transport(format!("wss ping: {e}")))?;
        }
        Ok(())
    }

    fn give_up(&mut self, why: &str) -> StreamError {
        self.lost = true;
        StreamError::Transport(why.to_string())
    }

    /// Drives a write, which fails only when the socket does or when nothing
    /// moves in either direction for [`SILENT_STEPS`]. A slow connection may take
    /// as long as it needs.
    ///
    /// The relay holds an agent back while its viewer is slow, and then takes
    /// nothing for minutes. Only its pings show that it is there, so a blocked
    /// write reads too.
    async fn write(&mut self, message: WsMessage) -> StreamResult<()> {
        if self.lost {
            return Err(StreamError::Transport("wss connection lost".to_string()));
        }
        let mut message = Some(message);
        let mut stalled = 0;
        let mut seen = self.traffic.totals();
        let mut ticks = ticks(self.ticks.period());
        poll_fn(|cx| {
            if let Poll::Ready(result) = self.poll_write(cx, &mut message) {
                return Poll::Ready(
                    result.map_err(|e| StreamError::Transport(format!("wss send: {e}"))),
                );
            }
            if let Err(e) = self.read_ahead(cx) {
                return Poll::Ready(Err(e));
            }
            while ticks.poll_tick(cx).is_ready() {
                let now = self.traffic.totals();
                stalled = if now == seen { stalled + 1 } else { 0 };
                seen = now;
                if stalled >= SILENT_STEPS {
                    return Poll::Ready(Err(self.give_up("the relay stopped accepting data")));
                }
            }
            Poll::Pending
        })
        .await
    }

    /// Queues `message` once there is room, then flushes it.
    fn poll_write(
        &mut self,
        cx: &mut Context<'_>,
        message: &mut Option<WsMessage>,
    ) -> Poll<Result<(), WsError>> {
        if message.is_some() {
            ready!(self.socket.poll_ready_unpin(cx))?;
            if let Some(message) = message.take() {
                self.socket.start_send_unpin(message)?;
            }
        }
        self.socket.poll_flush_unpin(cx)
    }

    /// Keeps what has arrived for the next `recv`, which also reports the end of
    /// the stream.
    fn read_ahead(&mut self, cx: &mut Context<'_>) -> StreamResult<()> {
        while !self.ended && self.read_ahead_bytes < READ_AHEAD_BYTES {
            match self.socket.poll_next_unpin(cx) {
                Poll::Ready(Some(Ok(WsMessage::Binary(bytes)))) => {
                    self.read_ahead_bytes += bytes.len();
                    self.read_ahead.push_back(bytes);
                }
                Poll::Ready(Some(Ok(WsMessage::Pong(_)))) => self.answers_pings = true,
                Poll::Ready(Some(Ok(WsMessage::Close(_))) | None) => self.ended = true,
                Poll::Pending => break,
                Poll::Ready(Some(Ok(_))) => {}
                Poll::Ready(Some(Err(e))) => return Err(self.give_up(&format!("wss recv: {e}"))),
            }
        }
        Ok(())
    }
}

#[async_trait]
impl RelayTransport for WssTransport {
    async fn send(&mut self, msg: &RelayMessage) -> StreamResult<()> {
        self.write(WsMessage::Binary(msg.encode())).await
    }

    // Cancel-safe: every state change happens in the same poll as the event that
    // caused it.
    async fn recv(&mut self) -> StreamResult<Option<RelayMessage>> {
        if let Some(bytes) = self.read_ahead.pop_front() {
            self.read_ahead_bytes -= bytes.len();
            return RelayMessage::decode(&bytes).map(Some);
        }
        if self.ended {
            return Ok(None);
        }
        if self.lost {
            return Err(StreamError::Transport("wss connection lost".to_string()));
        }
        loop {
            let event = poll_fn(|cx| {
                if self.flush_due {
                    if let Poll::Ready(flushed) = self.socket.poll_flush_unpin(cx) {
                        self.flush_due = false;
                        if let Err(e) = flushed {
                            return Poll::Ready(Some(Some(Err(e))));
                        }
                    }
                }
                if let Poll::Ready(message) = self.socket.poll_next_unpin(cx) {
                    return Poll::Ready(Some(message));
                }
                self.ticks.poll_tick(cx).map(|_| None)
            })
            .await;
            let Some(message) = event else {
                self.step().await?;
                continue;
            };
            match message {
                Some(Ok(WsMessage::Binary(bytes))) => {
                    return RelayMessage::decode(&bytes).map(Some);
                }
                Some(Ok(WsMessage::Close(_))) | None => return Ok(None),
                Some(Ok(WsMessage::Pong(_))) => self.answers_pings = true,
                // Ignore other control/non-binary frames; tungstenite answers
                // pings itself, so we continue reading for the next binary.
                Some(Ok(WsMessage::Ping(_) | WsMessage::Text(_) | WsMessage::Frame(_))) => {}
                Some(Err(e)) => {
                    return Err(StreamError::Transport(format!("wss recv: {e}")));
                }
            }
        }
    }

    async fn close(&mut self) {
        let _ = self.write(WsMessage::Close(None)).await;
    }
}

fn ticks(step: Duration) -> Interval {
    let mut ticks = interval_at(Instant::now() + step, step);
    ticks.set_missed_tick_behavior(MissedTickBehavior::Delay);
    ticks
}

/// [`tokio_tungstenite::connect_async`] over a TCP connection whose traffic is
/// counted, trusting the agent's shared roots.
async fn connect(
    url: &str,
    traffic: Arc<Traffic>,
) -> Result<WebSocketStream<MaybeTlsStream<Counted>>, Box<WsError>> {
    opengeni_agent_tls::retry_untrusted(|| connect_once(url, Arc::clone(&traffic))).await
}

async fn connect_once(
    url: &str,
    traffic: Arc<Traffic>,
) -> Result<WebSocketStream<MaybeTlsStream<Counted>>, Box<WsError>> {
    let request = url.into_client_request()?;
    let uri = request.uri();
    let host = uri.host().unwrap_or_default();
    let host = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host);
    let port = uri.port_u16().unwrap_or(if uri.scheme_str() == Some("ws") {
        80
    } else {
        443
    });
    let tcp = TcpStream::connect((host, port))
        .await
        .map_err(WsError::from)?;
    // Boxed: a TLS handshake is a large future, and every pump that can
    // reconnect would carry it.
    let handshake = tokio_tungstenite::client_async_tls_with_config(
        request,
        Counted { tcp, traffic },
        None,
        Some(Connector::Rustls(Arc::new(
            opengeni_agent_tls::client_config(),
        ))),
    );
    let (socket, _response) = Box::pin(handshake).await?;
    Ok(socket)
}

/// Bytes a connection has received and sent.
#[derive(Default)]
struct Traffic {
    received: AtomicU64,
    sent: AtomicU64,
}

impl Traffic {
    fn totals(&self) -> (u64, u64) {
        (
            self.received.load(Ordering::Relaxed),
            self.sent.load(Ordering::Relaxed),
        )
    }
}

/// A TCP stream that counts its traffic. Messages alone cannot show that a large
/// one is still moving over a slow connection.
struct Counted {
    tcp: TcpStream,
    traffic: Arc<Traffic>,
}

impl Counted {
    fn count_sent(&self, written: Poll<std::io::Result<usize>>) -> Poll<std::io::Result<usize>> {
        if let Poll::Ready(Ok(bytes)) = &written {
            self.traffic
                .sent
                .fetch_add(*bytes as u64, Ordering::Relaxed);
        }
        written
    }
}

impl AsyncRead for Counted {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let read = Pin::new(&mut self.tcp).poll_read(cx, buf);
        let bytes = buf.filled().len() - before;
        self.traffic
            .received
            .fetch_add(bytes as u64, Ordering::Relaxed);
        read
    }
}

impl AsyncWrite for Counted {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        let buf = &buf[..buf.len().min(WRITE_BYTES)];
        let written = Pin::new(&mut self.tcp).poll_write(cx, buf);
        self.count_sent(written)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[std::io::IoSlice<'_>],
    ) -> Poll<std::io::Result<usize>> {
        let written = Pin::new(&mut self.tcp).poll_write_vectored(cx, bufs);
        self.count_sent(written)
    }

    fn is_write_vectored(&self) -> bool {
        self.tcp.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.tcp).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.tcp).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use opengeni_agent_proto::v1;
    use tokio::net::TcpListener;

    const FAST: Duration = Duration::from_millis(20);
    /// Comfortably past the point where a silent relay is given up.
    const LONG: Duration = Duration::from_millis(20 * 12 * 5);

    fn frame(bytes: usize) -> RelayMessage {
        RelayMessage::Frame(v1::StreamFrame {
            channel_id: "c".to_string(),
            data: vec![7; bytes].into(),
            ..Default::default()
        })
    }

    /// A connected transport and the relay's end of its WebSocket.
    async fn pair() -> (WssTransport, WebSocketStream<TcpStream>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/stream", listener.local_addr().unwrap());
        let accept = async {
            let (tcp, _) = listener.accept().await.unwrap();
            tokio_tungstenite::accept_async(tcp).await.unwrap()
        };
        let (dialed, relay) = tokio::join!(WssTransport::dial_stepping(&url, FAST), accept);
        (dialed.unwrap(), relay)
    }

    #[tokio::test]
    async fn a_stream_connects_to_a_relay_whose_root_only_the_system_trusts() {
        use opengeni_agent_tls::testing;

        let Some(trusted) = testing::in_processes_with_and_without_the_root(
            "transport::wss::tests::a_stream_connects_to_a_relay_whose_root_only_the_system_trusts",
        ) else {
            return;
        };
        let relay = testing::serve_tls(|stream| {
            let mut socket = tokio_tungstenite::tungstenite::accept(stream).unwrap();
            while let Ok(message) = socket.read() {
                if message.is_binary() {
                    socket.send(message).unwrap();
                }
            }
        });
        let dialed = WssTransport::dial(&format!("wss://{relay}/stream")).await;
        if !trusted {
            let error = dialed.err().expect("nobody trusts this root").to_string();
            assert!(error.contains("UnknownIssuer"), "{error}");
            return;
        }
        let mut transport = dialed.expect("the system trusts this root");
        transport.send(&frame(10)).await.unwrap();
        assert!(transport.recv().await.unwrap().is_some());
        transport.close().await;
    }

    #[tokio::test]
    async fn a_relay_that_stops_answering_is_a_lost_connection() {
        let (mut transport, mut relay) = pair().await;
        // The relay answers for a while, then goes quiet with its socket open.
        let answering = tokio::time::timeout(LONG, async {
            tokio::select! {
                got = transport.recv() => panic!("an answering relay was given up: {got:?}"),
                () = async { while relay.next().await.is_some() {} } => {}
            }
        });
        assert!(answering.await.is_err());

        let lost = tokio::time::timeout(LONG * 4, transport.recv())
            .await
            .expect("a quiet relay is noticed");
        assert!(lost.is_err_and(|e| e.retryable()));
        // The socket would still take these bytes, and nobody would read them.
        assert!(transport.send(&frame(1)).await.is_err());
        transport.close().await;
    }

    #[tokio::test]
    async fn an_idle_wait_that_is_restarted_still_notices_a_lost_connection() {
        let (mut transport, mut relay) = pair().await;
        let _ = tokio::time::timeout(LONG, async {
            tokio::join!(transport.recv(), async {
                while relay.next().await.is_some() {}
            })
        })
        .await;
        // A pump drops and restarts the wait whenever another event arrives.
        let noticed = tokio::time::timeout(LONG * 4, async {
            loop {
                if let Ok(result) =
                    tokio::time::timeout(Duration::from_millis(7), transport.recv()).await
                {
                    break result;
                }
            }
        });
        assert!(noticed.await.expect("noticed").is_err());
    }

    #[tokio::test]
    async fn a_relay_that_never_answers_pings_keeps_its_connection() {
        let (mut transport, _relay) = pair().await;
        assert!(tokio::time::timeout(LONG, transport.recv()).await.is_err());
        assert!(transport.send(&frame(1)).await.is_ok());
    }

    #[tokio::test]
    async fn a_send_the_relay_never_takes_is_a_lost_connection() {
        let (mut transport, _relay) = pair().await;
        let sent = tokio::time::timeout(LONG * 4, transport.send(&frame(64 << 20))).await;
        assert!(sent.expect("the send gives up").is_err());
    }

    #[tokio::test]
    async fn a_slow_send_is_not_a_lost_connection() {
        use tokio::io::AsyncReadExt as _;
        let (mut transport, mut relay) = pair().await;
        let started = std::time::Instant::now();
        let large = frame(32 << 20);
        let drain = async {
            let mut buf = vec![0; 256 << 10];
            loop {
                tokio::time::sleep(FAST).await;
                if relay.get_mut().read(&mut buf).await.unwrap() == 0 {
                    break;
                }
            }
        };
        tokio::select! {
            sent = transport.send(&large) => sent.unwrap(),
            () = drain => unreachable!("the socket stays open"),
        }
        assert!(
            started.elapsed() > FAST * SILENT_STEPS,
            "the send outlasted the silence limit"
        );
    }

    /// A relay whose viewer is slow takes nothing for minutes, but still pings.
    #[tokio::test]
    async fn a_blocked_send_hears_the_relay_and_keeps_what_it_said() {
        use tokio::io::AsyncReadExt as _;
        let (mut transport, mut relay) = pair().await;
        let large = frame(64 << 20);
        let mut sending = transport.send(&large);
        let held_back = async {
            for _ in 0..2 {
                let typed = WsMessage::Binary(frame(1).encode());
                relay.send(typed).await.unwrap();
            }
            let started = std::time::Instant::now();
            while started.elapsed() < LONG {
                relay.send(WsMessage::Ping(Vec::new())).await.unwrap();
                tokio::time::sleep(FAST).await;
            }
        };
        tokio::select! {
            sent = &mut sending => panic!("the relay takes nothing: {sent:?}"),
            () = held_back => {}
        }

        let drain = async {
            let mut buf = vec![0; 1 << 20];
            loop {
                if relay.get_mut().read(&mut buf).await.unwrap() == 0 {
                    break;
                }
            }
        };
        tokio::select! {
            sent = sending => sent.unwrap(),
            () = drain => unreachable!("the socket stays open"),
        }
        for _ in 0..2 {
            let kept = tokio::time::timeout(LONG, transport.recv()).await.unwrap();
            assert!(matches!(kept, Ok(Some(RelayMessage::Frame(_)))));
        }
    }

    /// A few megabytes pasted into a terminal whose viewer reads slowly.
    #[tokio::test]
    async fn a_blocked_send_outlasts_a_large_paste() {
        const PASTED: usize = 96;
        let (mut transport, mut relay) = pair().await;
        let large = frame(64 << 20);
        let sending = transport.send(&large);
        let held_back = async {
            for _ in 0..PASTED {
                let pasted = WsMessage::Binary(frame(32 << 10).encode());
                relay.send(pasted).await.unwrap();
            }
            let started = std::time::Instant::now();
            while started.elapsed() < LONG {
                relay.send(WsMessage::Ping(Vec::new())).await.unwrap();
                tokio::time::sleep(FAST).await;
            }
        };
        tokio::select! {
            sent = sending => panic!("the relay is still there: {sent:?}"),
            () = held_back => {}
        }
        for _ in 0..PASTED {
            let kept = tokio::time::timeout(LONG, transport.recv()).await.unwrap();
            assert!(matches!(kept, Ok(Some(RelayMessage::Frame(_)))));
        }
    }

    #[tokio::test]
    async fn a_close_that_arrives_during_a_blocked_send_ends_the_stream() {
        let (mut transport, mut relay) = pair().await;
        let large = frame(64 << 20);
        let sending = transport.send(&large);
        let closing = async {
            let typed = WsMessage::Binary(frame(1).encode());
            relay.send(typed).await.unwrap();
            relay.send(WsMessage::Close(None)).await.unwrap();
            tokio::time::sleep(FAST * 3).await;
        };
        tokio::select! {
            sent = sending => panic!("the relay takes nothing: {sent:?}"),
            () = closing => {}
        }
        let kept = tokio::time::timeout(LONG, transport.recv()).await.unwrap();
        assert!(matches!(kept, Ok(Some(RelayMessage::Frame(_)))));
        let ended = tokio::time::timeout(LONG, transport.recv()).await.unwrap();
        assert!(matches!(ended, Ok(None)), "{ended:?}");
    }
}
