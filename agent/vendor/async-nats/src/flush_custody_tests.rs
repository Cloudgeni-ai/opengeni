use super::*;
use futures_util::task::AtomicWaker;
use futures_util::StreamExt;
use std::sync::atomic::AtomicBool;
use std::sync::Mutex;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

#[derive(Default)]
struct WriterState {
    writable: AtomicBool,
    budget: AtomicUsize,
    disconnected: AtomicBool,
    vectored: bool,
    attempted: AtomicUsize,
    bytes: Mutex<Vec<u8>>,
    waker: AtomicWaker,
}

struct PausedStream(Arc<WriterState>);

impl AsyncRead for PausedStream {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        _buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        self.0.waker.register(cx.waker());
        if self.0.disconnected.load(Ordering::SeqCst) {
            return Poll::Ready(Err(io::Error::new(
                io::ErrorKind::ConnectionReset,
                "synthetic disconnect",
            )));
        }
        Poll::Pending
    }
}

impl AsyncWrite for PausedStream {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.0.attempted.fetch_add(1, Ordering::SeqCst);
        self.0.waker.register(cx.waker());
        let count = if self.0.writable.load(Ordering::SeqCst) {
            bytes.len()
        } else {
            bytes.len().min(self.0.budget.load(Ordering::SeqCst))
        };
        if count == 0 {
            return Poll::Pending;
        }
        if !self.0.writable.load(Ordering::SeqCst) {
            self.0.budget.fetch_sub(count, Ordering::SeqCst);
        }
        self.0
            .bytes
            .lock()
            .unwrap()
            .extend_from_slice(&bytes[..count]);
        Poll::Ready(Ok(count))
    }

    fn is_write_vectored(&self) -> bool {
        self.0.vectored
    }

    fn poll_write_vectored(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buffers: &[std::io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        let bytes: Vec<u8> = buffers
            .iter()
            .flat_map(|buffer| buffer.iter().copied())
            .collect();
        self.poll_write(cx, &bytes)
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        // A TCP flush is a no-op even when the library's own write queue is full.
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

fn paused_handler() -> (
    Client,
    ConnectionHandler,
    mpsc::Receiver<Command>,
    Arc<WriterState>,
) {
    paused_handler_at("nats://127.0.0.1:1", false)
}

fn paused_handler_at(
    address: &str,
    vectored: bool,
) -> (
    Client,
    ConnectionHandler,
    mpsc::Receiver<Command>,
    Arc<WriterState>,
) {
    let options = ConnectOptions::new();
    let (events_tx, _events_rx) = mpsc::channel(8);
    let (state_tx, state_rx) = tokio::sync::watch::channel(State::Connected);
    let max_payload = Arc::new(AtomicUsize::new(1024));
    let statistics = Arc::new(Statistics::default());
    let connector = Connector::new(
        address,
        ConnectorOptions {
            tls_required: options.tls_required,
            certificates: options.certificates,
            client_key: options.client_key,
            client_cert: options.client_cert,
            tls_client_config: options.tls_client_config,
            tls_first: options.tls_first,
            auth: options.auth,
            no_echo: options.no_echo,
            connection_timeout: options.connection_timeout,
            name: options.name,
            ignore_discovered_servers: options.ignore_discovered_servers,
            retain_servers_order: options.retain_servers_order,
            read_buffer_capacity: options.read_buffer_capacity,
            reconnect_delay_callback: options.reconnect_delay_callback,
            auth_callback: options.auth_callback,
            max_reconnects: options.max_reconnects,
        },
        events_tx,
        state_tx,
        max_payload.clone(),
        statistics.clone(),
    )
    .unwrap();
    let writer = Arc::new(WriterState {
        vectored,
        ..Default::default()
    });
    let connection = Connection::new(
        Box::new(PausedStream(writer.clone())),
        0,
        statistics.clone(),
    );
    let (info_tx, info_rx) = tokio::sync::watch::channel(ServerInfo::default());
    let (sender, receiver) = mpsc::channel(8);
    let client = Client::new(
        info_rx,
        state_rx,
        sender,
        8,
        "_INBOX".into(),
        None,
        max_payload,
        statistics,
    );
    let handler = ConnectionHandler::new(connection, connector, info_tx, Duration::from_secs(60));
    (client, handler, receiver, writer)
}

async fn atomic_first_pending(vectored: bool) {
    let (client, mut handler, mut receiver, writer) =
        paused_handler_at("nats://127.0.0.1:1", vectored);
    let mut publication = Box::pin(client.publish_with_flush("fixture.reply", "synthetic".into()));
    assert!(futures_util::poll!(publication.as_mut()).is_pending());
    let mut process = Box::pin(handler.process(&mut receiver));
    assert!(futures_util::poll!(process.as_mut()).is_pending());
    assert!(writer.attempted.load(Ordering::SeqCst) > 0);
    assert!(writer.bytes.lock().unwrap().is_empty());
    assert!(futures_util::poll!(publication.as_mut()).is_pending());
    writer.writable.store(true, Ordering::SeqCst);
    writer.waker.wake();
    assert!(futures_util::poll!(process.as_mut()).is_pending());
    assert!(matches!(
        futures_util::poll!(publication.as_mut()),
        Poll::Ready(Ok(()))
    ));
    assert!(writer
        .bytes
        .lock()
        .unwrap()
        .windows(9)
        .any(|part| part == b"synthetic"));
    assert_eq!(client.statistics().out_messages.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn flush_custody_atomic_sequential_receipt_waits_for_the_actual_writer() {
    atomic_first_pending(false).await;
}

#[tokio::test]
async fn flush_custody_atomic_vectored_receipt_waits_for_the_actual_writer() {
    atomic_first_pending(true).await;
}

#[tokio::test]
async fn flush_custody_atomic_validation_does_not_enqueue_oversized_bytes() {
    let (client, mut handler, mut receiver, writer) = paused_handler();
    let error = client
        .publish_with_flush("fixture.reply", vec![0; 1025].into())
        .await
        .unwrap_err();
    assert_eq!(
        error.kind(),
        client::PublishFlushErrorKind::MaxPayloadExceeded
    );
    assert_eq!(client.statistics().out_messages.load(Ordering::SeqCst), 0);
    let mut process = Box::pin(handler.process(&mut receiver));
    assert!(futures_util::poll!(process.as_mut()).is_pending());
    assert!(writer.bytes.lock().unwrap().is_empty());
}

#[tokio::test]
async fn flush_custody_processor_cancellation_fails_an_attached_receipt() {
    let (client, mut handler, mut receiver, writer) = paused_handler();
    let mut publication = Box::pin(client.publish_with_flush("fixture.reply", "synthetic".into()));
    assert!(futures_util::poll!(publication.as_mut()).is_pending());
    let mut process = Box::pin(handler.process(&mut receiver));
    assert!(futures_util::poll!(process.as_mut()).is_pending());
    assert!(writer.attempted.load(Ordering::SeqCst) > 0);
    drop(process);
    let error = publication.await.unwrap_err();
    assert_eq!(error.kind(), client::PublishFlushErrorKind::Unsettled);
    assert!(writer.bytes.lock().unwrap().is_empty());
}

#[tokio::test]
async fn flush_custody_successful_reconnect_cannot_redeem_a_partial_old_publication() {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("nats://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let server_seen = seen.clone();
    let server = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let (read, mut write) = socket.into_split();
        let mut read = BufReader::new(read);
        write.write_all(b"INFO {\"server_id\":\"fixture.replacement\",\"version\":\"2.10.0\",\"proto\":1,\"max_payload\":1048576}\r\n").await.unwrap();
        loop {
            let mut line = String::new();
            if read.read_line(&mut line).await.unwrap() == 0 {
                break;
            }
            if line == "PING\r\n" {
                write.write_all(b"PONG\r\n").await.unwrap();
            } else if line.starts_with("PUB ") {
                let length: usize = line.split_whitespace().last().unwrap().parse().unwrap();
                assert!(length <= 1024);
                let mut body = vec![0; length + 2];
                read.read_exact(&mut body).await.unwrap();
                server_seen.lock().unwrap().push(body);
            }
        }
    });
    let (client, mut handler, mut receiver, writer) = paused_handler_at(&address, false);
    writer.budget.store(8, Ordering::SeqCst);
    let mut old_publication =
        Box::pin(client.publish_with_flush("fixture.old", "old synthetic".into()));
    assert!(futures_util::poll!(old_publication.as_mut()).is_pending());
    let mut process = Box::pin(handler.process(&mut receiver));
    assert!(futures_util::poll!(process.as_mut()).is_pending());
    assert_eq!(writer.bytes.lock().unwrap().len(), 8);
    assert!(futures_util::poll!(old_publication.as_mut()).is_pending());
    writer.disconnected.store(true, Ordering::SeqCst);
    writer.waker.wake();
    tokio::time::timeout(Duration::from_secs(2), async {
        tokio::select! {
            outcome = client.publish_with_flush("fixture.new", "new synthetic".into()) => outcome.unwrap(),
            _ = process.as_mut() => panic!("processor ended before its replacement settled"),
        }
    }).await.unwrap();
    assert_eq!(client.server_info().server_id, "fixture.replacement");
    let error = old_publication.await.unwrap_err();
    assert_eq!(error.kind(), client::PublishFlushErrorKind::Unsettled);
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if !seen.lock().unwrap().is_empty() {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(*seen.lock().unwrap(), vec![b"new synthetic\r\n".to_vec()]);
    drop(process);
    drop(client);
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn flush_custody_first_pending_write_keeps_the_receipt_pending() {
    let (client, mut handler, mut receiver, writer) = paused_handler();
    let mut publication = Box::pin(async {
        client
            .publish("fixture.reply", "synthetic".into())
            .await
            .unwrap();
        client.flush().await
    });
    assert!(futures_util::poll!(publication.as_mut()).is_pending());
    let mut process = Box::pin(handler.process(&mut receiver));
    assert!(futures_util::poll!(process.as_mut()).is_pending());
    assert!(writer.attempted.load(Ordering::SeqCst) > 0);
    assert!(writer.bytes.lock().unwrap().is_empty());
    assert!(
        futures_util::poll!(publication.as_mut()).is_pending(),
        "receipt completed while the actual handler writer was blocked"
    );
    writer.writable.store(true, Ordering::SeqCst);
    writer.waker.wake();
    assert!(futures_util::poll!(process.as_mut()).is_pending());
    assert!(matches!(
        futures_util::poll!(publication.as_mut()),
        Poll::Ready(Ok(()))
    ));
    assert!(writer
        .bytes
        .lock()
        .unwrap()
        .windows(9)
        .any(|part| part == b"synthetic"));
}

/// A server that answers the handshake PING at once and every later PING
/// only when released (`true`), or closes the socket instead (`false`). It
/// logs each PUB subject and each later PING in the order they arrive.
async fn gated_pong_server() -> (
    String,
    mpsc::UnboundedSender<bool>,
    Arc<Mutex<Vec<String>>>,
    tokio::task::JoinHandle<()>,
) {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("nats://{}", listener.local_addr().unwrap());
    let (release, mut released) = mpsc::unbounded_channel::<bool>();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let server = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let (read, mut write) = socket.into_split();
        let mut read = BufReader::new(read);
        write.write_all(b"INFO {\"server_id\":\"fixture.gated\",\"version\":\"2.10.0\",\"proto\":1,\"max_payload\":1048576}\r\n").await.unwrap();
        let mut handshake = true;
        loop {
            let mut line = String::new();
            if read.read_line(&mut line).await.unwrap_or(0) == 0 {
                break;
            }
            if line == "PING\r\n" {
                if std::mem::take(&mut handshake) {
                    write.write_all(b"PONG\r\n").await.unwrap();
                    continue;
                }
                log.lock().unwrap().push("PING".to_string());
                if released.recv().await != Some(true) {
                    break;
                }
                write.write_all(b"PONG\r\n").await.unwrap();
            } else if line.starts_with("PUB ") {
                let subject = line.split_whitespace().nth(1).unwrap().to_string();
                let length: usize = line.split_whitespace().last().unwrap().parse().unwrap();
                let mut body = vec![0; length + 2];
                read.read_exact(&mut body).await.unwrap();
                log.lock().unwrap().push(format!("PUB {subject}"));
            }
        }
    });
    (address, release, seen, server)
}

/// Waits, within two seconds, until the server has logged `count` entries.
async fn logged(seen: &Arc<Mutex<Vec<String>>>, count: usize) -> Vec<String> {
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let log = seen.lock().unwrap().clone();
            if log.len() >= count {
                break log;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn flush_custody_round_trip_settles_on_the_server_answer_after_earlier_publications() {
    let (address, release, seen, server) = gated_pong_server().await;
    let client = crate::connect(address).await.unwrap();
    client
        .publish("fixture.offline", "synthetic".into())
        .await
        .unwrap();
    let mut round_trip = Box::pin(client.round_trip());
    assert!(futures_util::poll!(round_trip.as_mut()).is_pending());
    // The server has the publication, then the PING, and has not answered.
    assert_eq!(logged(&seen, 2).await, ["PUB fixture.offline", "PING"]);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(
        futures_util::poll!(round_trip.as_mut()).is_pending(),
        "a round trip settled before the server answered"
    );
    release.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(2), round_trip)
        .await
        .expect("round trip settles once the server answers")
        .unwrap();
    drop(client);
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn flush_custody_round_trip_fails_when_its_connection_ends_first() {
    let (address, release, seen, server) = gated_pong_server().await;
    let client = crate::connect(address).await.unwrap();
    let mut round_trip = Box::pin(client.round_trip());
    assert!(futures_util::poll!(round_trip.as_mut()).is_pending());
    assert_eq!(logged(&seen, 1).await, ["PING"]);
    release.send(false).unwrap();
    let error = tokio::time::timeout(Duration::from_secs(5), round_trip)
        .await
        .expect("round trip ends with its connection")
        .unwrap_err();
    assert_eq!(error.kind(), client::FlushErrorKind::FlushError);
    drop(client);
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn flush_custody_publish_round_trip_fails_when_a_reconnect_loses_the_publication() {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("nats://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    // The first connection closes on reading the PUB, before its PING. The
    // replacement answers every PING and logs what it receives.
    let server = tokio::spawn(async move {
        for connection in 0..2 {
            let (socket, _) = listener.accept().await.unwrap();
            let (read, mut write) = socket.into_split();
            let mut read = BufReader::new(read);
            write.write_all(b"INFO {\"server_id\":\"fixture.lossy\",\"version\":\"2.10.0\",\"proto\":1,\"max_payload\":1048576}\r\n").await.unwrap();
            loop {
                let mut line = String::new();
                if read.read_line(&mut line).await.unwrap_or(0) == 0 {
                    break;
                }
                if line == "PING\r\n" {
                    write.write_all(b"PONG\r\n").await.unwrap();
                } else if line.starts_with("PUB ") {
                    if connection == 0 {
                        break;
                    }
                    let subject = line.split_whitespace().nth(1).unwrap().to_string();
                    let length: usize = line.split_whitespace().last().unwrap().parse().unwrap();
                    let mut body = vec![0; length + 2];
                    read.read_exact(&mut body).await.unwrap();
                    log.lock().unwrap().push(format!("PUB {subject}"));
                }
            }
        }
    });
    let client = crate::connect(address).await.unwrap();
    let error = tokio::time::timeout(
        Duration::from_secs(5),
        client.publish_round_trip("fixture.offline", "synthetic".into()),
    )
    .await
    .expect("the receipt ends with its connection")
    .unwrap_err();
    assert_eq!(error.kind(), client::PublishFlushErrorKind::Unsettled);
    // The replacement connection works and answers, but never saw the event.
    tokio::time::timeout(Duration::from_secs(5), client.round_trip())
        .await
        .expect("the replacement connection answers")
        .unwrap();
    assert!(seen.lock().unwrap().is_empty());
    drop(client);
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn flush_custody_publish_round_trip_settles_on_the_answer_behind_its_publication() {
    let (address, release, seen, server) = gated_pong_server().await;
    let client = crate::connect(address).await.unwrap();
    let mut announcement =
        Box::pin(client.publish_round_trip("fixture.offline", "synthetic".into()));
    assert!(futures_util::poll!(announcement.as_mut()).is_pending());
    assert_eq!(logged(&seen, 2).await, ["PUB fixture.offline", "PING"]);
    assert!(
        futures_util::poll!(announcement.as_mut()).is_pending(),
        "a publication round trip settled before the server answered"
    );
    release.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(2), announcement)
        .await
        .expect("the receipt settles once the server answers")
        .unwrap();
    drop(client);
    server.abort();
    let _ = server.await;
}

/// A server that answers PINGs at once until a subscription is drained. It then
/// sends one more message for it ahead of the answer when released (`true`), or
/// closes the socket instead (`false`). It logs each SUB, with the number of
/// its connection.
async fn draining_server() -> (
    String,
    mpsc::UnboundedSender<bool>,
    Arc<Mutex<Vec<String>>>,
    tokio::task::JoinHandle<()>,
) {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("nats://{}", listener.local_addr().unwrap());
    let (release, mut released) = mpsc::unbounded_channel::<bool>();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let server = tokio::spawn(async move {
        for connection in 0..2 {
            let (socket, _) = listener.accept().await.unwrap();
            let (read, mut write) = socket.into_split();
            let mut read = BufReader::new(read);
            write.write_all(b"INFO {\"server_id\":\"fixture.draining\",\"version\":\"2.10.0\",\"proto\":1,\"max_payload\":1048576}\r\n").await.unwrap();
            let mut drained = None;
            loop {
                let mut line = String::new();
                if read.read_line(&mut line).await.unwrap_or(0) == 0 {
                    break;
                }
                let words: Vec<_> = line.split_whitespace().collect();
                match words.as_slice() {
                    ["SUB", subject, ..] => {
                        log.lock().unwrap().push(format!("{connection} {subject}"));
                    }
                    ["UNSUB", sid, ..] => drained = Some((*sid).to_string()),
                    ["PING"] => {
                        if let Some(sid) = drained.take() {
                            if released.recv().await != Some(true) {
                                break;
                            }
                            let late = format!("MSG fixture.drained {sid} 4\r\nlate\r\n");
                            write.write_all(late.as_bytes()).await.unwrap();
                        }
                        write.write_all(b"PONG\r\n").await.unwrap();
                    }
                    _ => {}
                }
            }
        }
    });
    (address, release, seen, server)
}

#[tokio::test]
async fn flush_custody_drain_delivers_what_the_server_sent_before_its_answer() {
    let (address, release, _seen, server) = draining_server().await;
    let client = crate::connect(address).await.unwrap();
    let mut subscriber = client.subscribe("fixture.drained").await.unwrap();
    subscriber.drain().await.unwrap();
    // The connection keeps working for others meanwhile.
    for _ in 0..2 {
        client.publish("fixture.other", "x".into()).await.unwrap();
        client.flush().await.unwrap();
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(100), subscriber.next())
            .await
            .is_err(),
        "the drain ended before the server answered it"
    );
    release.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        let late = subscriber.next().await.expect("the late message");
        assert_eq!(late.payload.as_ref(), b"late");
        assert!(subscriber.next().await.is_none());
    })
    .await
    .expect("the drain ends once the server answers");
    drop(client);
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn flush_custody_drain_ends_with_its_connection_and_is_not_subscribed_again() {
    let (address, release, seen, server) = draining_server().await;
    let client = crate::connect(address).await.unwrap();
    let mut drained = client.subscribe("fixture.drained").await.unwrap();
    let _kept = client.subscribe("fixture.kept").await.unwrap();
    drained.drain().await.unwrap();
    release.send(false).unwrap();
    assert!(tokio::time::timeout(Duration::from_secs(5), drained.next())
        .await
        .expect("the drain ends with its connection")
        .is_none());
    assert_eq!(
        logged(&seen, 3).await,
        ["0 fixture.drained", "0 fixture.kept", "1 fixture.kept"]
    );
    client.round_trip().await.unwrap();
    assert_eq!(seen.lock().unwrap().len(), 3);
    drop(client);
    server.abort();
    let _ = server.await;
}

#[cfg(feature = "websockets")]
#[tokio::test]
async fn flush_custody_websocket_counts_bytes_as_they_leave() {
    use tokio::io::AsyncReadExt;
    let (near, mut far) = tokio::io::duplex(1024);
    let near = tokio_websockets::ClientBuilder::new().take_over(near);
    let statistics = Arc::new(Statistics::default());
    let adapter = crate::connection::WebSocketAdapter::new(near);
    let mut connection = Connection::new(Box::new(adapter), 0, statistics.clone());
    let payload: Vec<u8> = (0..1024 * 1024).map(|i| (i % 251) as u8).collect();
    connection.enqueue_write_op(&ClientOp::Publish {
        subject: "fixture.reply".into(),
        payload: payload.clone().into(),
        respond: None,
        headers: None,
    });

    // The peer reads nothing, so most of the reply has not left.
    let stalled = std::future::poll_fn(|cx| Poll::Ready(connection.poll_write(cx))).await;
    assert!(stalled.is_pending());
    let counted = statistics.out_bytes.load(Ordering::Relaxed);
    assert!(counted < 64 * 1024, "{counted} bytes counted as sent");

    let mut expected = format!("PUB fixture.reply {}\r\n", payload.len()).into_bytes();
    expected.extend_from_slice(&payload);
    expected.extend_from_slice(b"\r\n");
    let length = expected.len();
    let send = async {
        std::future::poll_fn(|cx| connection.poll_write(cx))
            .await
            .unwrap();
        std::future::poll_fn(|cx| connection.poll_flush(cx))
            .await
            .unwrap();
    };
    let receive = async {
        let mut received = Vec::new();
        while received.len() < length {
            // One masked binary message in one frame, as a client sends it.
            assert_eq!(far.read_u8().await.unwrap(), 0x82);
            let size = match far.read_u8().await.unwrap() & 0x7f {
                126 => far.read_u16().await.unwrap() as usize,
                127 => far.read_u64().await.unwrap() as usize,
                size => size as usize,
            };
            let mut mask = [0; 4];
            far.read_exact(&mut mask).await.unwrap();
            let mut message = vec![0; size];
            far.read_exact(&mut message).await.unwrap();
            received.extend(message.iter().zip(mask.iter().cycle()).map(|(b, m)| b ^ m));
        }
        received
    };
    let ((), received) = tokio::time::timeout(Duration::from_secs(10), async {
        tokio::join!(send, receive)
    })
    .await
    .expect("the reply arrives");
    assert!(received == expected, "the reply arrived changed");
}
