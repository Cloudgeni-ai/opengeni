//! A planned socket swap: every request the broker handed to the machine is
//! answered, on whichever side of the swap it landed, and none runs twice.

use super::*;
use opengeni_agent_platform::{CapturedFrame, DesktopBackend, PlatformResult};
use std::sync::atomic::AtomicUsize;
use std::sync::Mutex;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::sync::watch;

/// The credential lifetime the broker reports for the first pair of sockets.
/// The swap starts at three quarters of it, which leaves the old socket six
/// seconds to finish and two to spare. That outlasts the three seconds an agent
/// may wait before it reconnects or tries a replacement again.
const FIRST_LIFETIME: Duration = Duration::from_secs(32);

/// One proxied connection. While held, what the server sends stays in `held`.
#[derive(Default)]
struct Wire {
    hold: watch::Sender<bool>,
    /// Keeps what the agent sends from the server.
    hold_agent: watch::Sender<bool>,
    /// Breaks the connection.
    cut: watch::Sender<bool>,
    held: Mutex<Vec<u8>>,
    /// The agent subscribed to its request subject on this connection.
    subscribed: watch::Sender<bool>,
    closed: watch::Sender<bool>,
}

impl Wire {
    fn holds(&self, needle: &str) -> bool {
        contains(&self.held.lock().unwrap(), needle.as_bytes())
    }
}

fn contains(bytes: &[u8], needle: &[u8]) -> bool {
    bytes.windows(needle.len()).any(|part| part == needle)
}

/// A TCP proxy between the agent and a real broker that can delay what the
/// broker sends on one connection. The agent's first dials are sequential, so
/// connection 0 is its control socket and 1 its bulk socket; later ones are
/// the replacements. A replacement is held from its request subscription on.
struct SwapProxy {
    port: u16,
    wires: watch::Receiver<Vec<Arc<Wire>>>,
    task: tokio::task::JoinHandle<()>,
}

impl SwapProxy {
    async fn start(upstream: u16, rpc_subject: &str) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (publish, wires) = watch::channel(Vec::<Arc<Wire>>::new());
        let subscribe = format!("SUB {rpc_subject} ");
        let task = tokio::spawn(async move {
            while let Ok((agent, _)) = listener.accept().await {
                let server = tokio::net::TcpStream::connect(("127.0.0.1", upstream))
                    .await
                    .unwrap();
                let wire = Arc::new(Wire::default());
                let replacement = publish.borrow().len() >= 2;
                publish.send_modify(|wires| wires.push(wire.clone()));
                let (from_agent, to_agent) = agent.into_split();
                let (from_server, to_server) = server.into_split();
                tokio::spawn(Self::up(
                    from_agent,
                    to_server,
                    wire.clone(),
                    subscribe.clone(),
                    replacement,
                ));
                tokio::spawn(Self::down(from_server, to_agent, wire));
            }
        });
        Self { port, wires, task }
    }

    async fn up(
        mut agent: tokio::net::tcp::OwnedReadHalf,
        mut server: tokio::net::tcp::OwnedWriteHalf,
        wire: Arc<Wire>,
        subscribe: String,
        replacement: bool,
    ) {
        let mut seen = Vec::new();
        let mut chunk = vec![0; 16 * 1024];
        let (mut hold, mut cut) = (wire.hold_agent.subscribe(), wire.cut.subscribe());
        loop {
            let read = tokio::select! {
                read = agent.read(&mut chunk) => match read {
                    Ok(read @ 1..) => read,
                    _ => break,
                },
                _ = cut.wait_for(|cut| *cut) => break,
            };
            if !*wire.subscribed.borrow() {
                seen.extend_from_slice(&chunk[..read]);
                if contains(&seen, subscribe.as_bytes()) {
                    if replacement {
                        wire.hold.send_replace(true);
                    }
                    wire.subscribed.send_replace(true);
                }
            }
            let _ = hold.wait_for(|hold| !hold).await;
            if server.write_all(&chunk[..read]).await.is_err() {
                break;
            }
        }
        wire.closed.send_replace(true);
    }

    async fn down(
        mut server: tokio::net::tcp::OwnedReadHalf,
        mut agent: tokio::net::tcp::OwnedWriteHalf,
        wire: Arc<Wire>,
    ) {
        let (mut hold, mut cut) = (wire.hold.subscribe(), wire.cut.subscribe());
        let mut chunk = vec![0; 16 * 1024];
        loop {
            tokio::select! {
                read = server.read(&mut chunk) => match read {
                    Ok(read @ 1..) => wire.held.lock().unwrap().extend_from_slice(&chunk[..read]),
                    _ => break,
                },
                Ok(()) = hold.changed() => {}
                _ = cut.wait_for(|cut| *cut) => break,
            }
            if !*hold.borrow_and_update() {
                let ready = std::mem::take(&mut *wire.held.lock().unwrap());
                if agent.write_all(&ready).await.is_err() {
                    break;
                }
            }
        }
    }

    fn wire(&self, number: usize) -> Arc<Wire> {
        self.wires.borrow()[number].clone()
    }

    /// The first connection from number `from` on whose request subscription
    /// the broker has processed. Everything the broker sends it is held back.
    async fn replacement(&self, from: usize) -> Arc<Wire> {
        let wire = tokio::time::timeout(Duration::from_secs(40), async {
            loop {
                let ready = self.wires.borrow().iter().skip(from).find_map(|wire| {
                    (*wire.subscribed.borrow() && !wire.held.lock().unwrap().is_empty())
                        .then(|| wire.clone())
                });
                if let Some(wire) = ready {
                    return wire;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("a replacement socket subscribed");
        // Whatever answered may have been queued before the subscription.
        tokio::time::sleep(Duration::from_millis(100)).await;
        wire
    }
}

impl Drop for SwapProxy {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Counts what it is asked to do and finishes once released.
struct CountedInput {
    executions: AtomicUsize,
    release: watch::Sender<bool>,
}

#[async_trait::async_trait]
impl DesktopBackend for CountedInput {
    fn probe(&self) -> Option<v1::Display> {
        None
    }
    async fn capture(&self) -> PlatformResult<CapturedFrame> {
        unreachable!("synthetic input only")
    }
    async fn inject(&self, _: &v1::DesktopInput) -> PlatformResult<()> {
        self.executions.fetch_add(1, Ordering::SeqCst);
        let mut release = self.release.subscribe();
        release.wait_for(|released| *released).await.unwrap();
        Ok(())
    }
}

/// A connected agent whose sockets the broker expires after set lifetimes.
struct Swap {
    _server: it::NatsServerGuard,
    _directory: tempfile::TempDir,
    _user_info: tokio::task::JoinHandle<()>,
    proxy: SwapProxy,
    client: async_nats::Client,
    links: watch::Sender<Vec<SupervisorLink<NativePlatform>>>,
    input: Arc<CountedInput>,
    rpc_subject: String,
    hellos: async_nats::Subscriber,
    replies: async_nats::Subscriber,
    shutdown: ShutdownSignal,
    run: tokio::task::JoinHandle<Result<(), SupervisorError>>,
}

impl Swap {
    /// The first pair of sockets has [`FIRST_LIFETIME`]. `later` are the
    /// lifetimes of the following pairs, then an hour each. The
    /// broker cannot tell for a zero one, which fails that replacement.
    async fn start(name: &str, later: &[Duration]) -> Option<Self> {
        let Some(bin) = it::find_nats_server() else {
            eprintln!("SKIP {name}: no nats-server");
            return None;
        };
        let directory = tempfile::tempdir().unwrap();
        let (server, port) =
            it::NatsServerGuard::spawn_answering_user_info(&bin, directory.path()).await;
        let client =
            it::connect_with_retry(&format!("nats://127.0.0.1:{port}"), Duration::from_secs(5))
                .await;
        let mut asked = client
            .subscribe(super::super::connection::NATS_USER_INFO)
            .await
            .unwrap();
        let broker = client.clone();
        // Both sockets of a pair ask.
        let mut lifetimes = std::iter::once(FIRST_LIFETIME)
            .chain(later.to_vec())
            .chain(std::iter::repeat(Duration::from_secs(3600)))
            .flat_map(|lifetime| [lifetime, lifetime]);
        let user_info = tokio::spawn(async move {
            while let Some(message) = asked.next().await {
                let lifetime = lifetimes.next().unwrap();
                let body = format!("{{\"data\":{{\"expires\":{}}}}}", lifetime.as_nanos());
                broker
                    .publish(message.reply.unwrap(), body.into())
                    .await
                    .unwrap();
            }
        });

        let input = Arc::new(CountedInput {
            executions: AtomicUsize::new(0),
            release: watch::Sender::new(false),
        });
        let platform =
            Arc::new(NativePlatform::with_root(directory.path()).with_desktop(input.clone()));
        let define = |url: &str| {
            let mut credentials = it::test_credentials(url);
            credentials.consented_screen_control = true;
            SupervisorLink::new(name, platform.clone(), credentials)
                .with_connection_instance_id(TEST_CONNECTION_INSTANCE_ID)
        };
        let link = WorkspaceLink::from_definition(define("nats://127.0.0.1:1"));
        let rpc_subject = link.rpc_subject();
        let proxy = SwapProxy::start(port, &rpc_subject).await;
        let mut hellos = client.subscribe(link.hello_subject()).await.unwrap();
        let replies = client.subscribe("answers.*").await.unwrap();
        it::subscriptions_applied(&client).await;

        let definition = define(&format!("nats://127.0.0.1:{}", proxy.port));
        let supervisor = Supervisor::new_links(std::slice::from_ref(&definition), "test-0.0.0");
        let shutdown = supervisor.shutdown_handle();
        let (links, updates) = watch::channel(vec![definition]);
        let run = tokio::spawn(async move { supervisor.run_with_updates(updates).await });
        it::next_hello(&mut hellos).await;
        Some(Self {
            _server: server,
            _directory: directory,
            _user_info: user_info,
            proxy,
            client,
            links,
            input,
            rpc_subject,
            hellos,
            replies,
            shutdown,
            run,
        })
    }

    /// Sends plain input requests, without replay, and returns once the broker
    /// has handed each to one of the machine's sockets.
    async fn send_inputs(&self, count: usize) {
        for number in 0..count {
            let request = ControlRequest {
                request_id: format!("input-{number}"),
                op: Some(v1::control_request::Op::DesktopInput(
                    v1::DesktopInputRequest {
                        event: Some(v1::desktop_input_request::Event::Pointer(
                            v1::PointerEvent::default(),
                        )),
                    },
                )),
                ..Default::default()
            };
            self.client
                .publish_with_reply(
                    self.rpc_subject.clone(),
                    format!("answers.{number}"),
                    request.encode_to_vec().into(),
                )
                .await
                .unwrap();
        }
        it::subscriptions_applied(&self.client).await;
    }

    /// The ids answered successfully before `count` arrived or time ran out.
    async fn answered(&mut self, count: usize) -> Vec<String> {
        let mut answered = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while answered.len() < count {
            let Ok(Some(message)) = tokio::time::timeout_at(deadline, self.replies.next()).await
            else {
                break;
            };
            let response = ControlResponse::decode(message.payload.as_ref()).unwrap();
            assert!(response.error.is_none(), "{response:?}");
            answered.push(response.request_id);
        }
        answered.sort();
        answered
    }

    /// Lets the next replacement, dialed from connection `from` on, take over.
    async fn take_over(&mut self, from: usize) -> Arc<Wire> {
        let replacement = self.proxy.replacement(from).await;
        replacement.hold.send_replace(false);
        it::next_hello(&mut self.hellos).await;
        replacement
    }

    fn executions(&self) -> usize {
        self.input.executions.load(Ordering::SeqCst)
    }

    async fn stop(self) {
        self.shutdown.request();
        tokio::time::timeout(Duration::from_secs(10), self.run)
            .await
            .expect("the agent stops")
            .unwrap()
            .unwrap();
    }
}

fn inputs(count: usize) -> Vec<String> {
    let mut ids: Vec<_> = (0..count).map(|number| format!("input-{number}")).collect();
    ids.sort();
    ids
}

async fn closes_within(wire: &Wire, time: Duration) -> bool {
    let mut closed = wire.closed.subscribe();
    let closed = tokio::time::timeout(time, closed.wait_for(|closed| *closed)).await;
    closed.is_ok()
}

/// While both subscriptions are active the broker gives each request to either
/// socket. The ones it gave the old socket were dropped when the agent moved on.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_request_on_its_way_to_the_old_socket_is_answered_after_the_swap() {
    let Some(mut swap) = Swap::start("swap-overlap", &[]).await else {
        return;
    };
    swap.input.release.send_replace(true);
    let replacement = swap.proxy.replacement(2).await;
    let old = swap.proxy.wire(0);
    old.hold.send_replace(true);
    swap.send_inputs(20).await;
    // Give the proxy time to read what the broker wrote.
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(old.holds("answers."), "the old socket was given requests");
    assert!(replacement.holds("answers."), "so was the new one");

    replacement.hold.send_replace(false);
    it::next_hello(&mut swap.hellos).await;
    old.hold.send_replace(false);

    assert_eq!(swap.answered(20).await, inputs(20));
    assert_eq!(swap.executions(), 20);
    assert!(closes_within(&old, Duration::from_secs(1)).await);
    swap.stop().await;
}

/// Work accepted before the swap keeps running; its reply was sent to a
/// socket that had already been closed. A second swap must not cut it short.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_request_still_running_across_two_swaps_is_answered() {
    let Some(mut swap) = Swap::start("swap-running", &[Duration::from_secs(2)]).await else {
        return;
    };
    swap.send_inputs(1).await;
    swap.take_over(2).await;
    swap.take_over(4).await;
    assert_eq!(swap.executions(), 1);
    swap.input.release.send_replace(true);

    assert_eq!(swap.answered(1).await, inputs(1));
    assert_eq!(swap.executions(), 1);
    swap.stop().await;
}

/// A request that never finishes cannot keep the old socket until the broker
/// expires its credential, and the new one serves meanwhile.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stuck_request_does_not_hold_the_old_socket_until_it_expires() {
    let Some(mut swap) = Swap::start("swap-stuck", &[]).await else {
        return;
    };
    let old = swap.proxy.wire(0);
    swap.send_inputs(1).await;
    swap.take_over(2).await;
    let swapped = tokio::time::Instant::now();
    assert!(!closes_within(&old, Duration::from_secs(1)).await);
    // A quarter of the lifetime was left when the swap began.
    assert!(closes_within(&old, (FIRST_LIFETIME / 4).saturating_sub(swapped.elapsed())).await);

    swap.input.release.send_replace(true);
    swap.send_inputs(1).await;
    assert_eq!(swap.answered(1).await, inputs(1));
    assert_eq!(swap.executions(), 2);
    swap.stop().await;
}

/// Ends a swap whose old socket still waits for a request, which must close
/// that socket at once.
async fn ends_an_unfinished_swap(name: &str, end: impl FnOnce(&Swap)) {
    let Some(mut swap) = Swap::start(name, &[]).await else {
        return;
    };
    let old = swap.proxy.wire(0);
    swap.send_inputs(1).await;
    swap.take_over(2).await;
    assert!(!closes_within(&old, Duration::from_millis(100)).await);
    end(&swap);
    assert!(closes_within(&old, Duration::from_secs(1)).await);
    swap.stop().await;
}

/// This is also how a revocation reaches the machine.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn removing_the_connection_ends_an_unfinished_swap() {
    ends_an_unfinished_swap("swap-removed", |swap| {
        swap.links.send_replace(Vec::new());
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stopping_the_agent_ends_an_unfinished_swap() {
    ends_an_unfinished_swap("swap-stopped", |swap| swap.shutdown.request()).await;
}

/// Losing the old socket while it finishes concerns only what it still owed.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn losing_the_old_socket_does_not_disturb_the_new_one() {
    let Some(mut swap) = Swap::start("swap-old-lost", &[]).await else {
        return;
    };
    swap.send_inputs(1).await;
    swap.take_over(2).await;
    swap.proxy.wire(0).cut.send_replace(true);
    it::assert_no_hello(
        &mut swap.hellos,
        Duration::from_secs(1),
        "the old socket was lost",
    )
    .await;
    for number in 2..4 {
        let closed = *swap.proxy.wire(number).closed.borrow();
        assert!(!closed, "the new sockets stay");
    }
    for wire in swap.proxy.wires.borrow().iter().skip(4) {
        assert!(*wire.closed.borrow(), "the lost socket was given up");
    }

    swap.input.release.send_replace(true);
    swap.send_inputs(1).await;
    assert_eq!(swap.answered(1).await, inputs(1));
    swap.stop().await;
}

/// A lost connection is replaced under a new queue group. If the broker has not
/// yet unsubscribed the old socket, it gives a request to both.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_request_given_to_both_sockets_runs_once() {
    let Some(mut swap) = Swap::start("swap-new-lost", &[]).await else {
        return;
    };
    swap.input.release.send_replace(true);
    let replacement = swap.proxy.replacement(2).await;
    let old = swap.proxy.wire(0);
    old.hold_agent.send_replace(true);
    replacement.hold.send_replace(false);
    it::next_hello(&mut swap.hellos).await;
    replacement.cut.send_replace(true);
    swap.take_over(4).await;
    old.hold.send_replace(true);
    swap.send_inputs(5).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(old.holds("answers."), "the old socket was given them too");
    old.hold_agent.send_replace(false);
    let open = !closes_within(&old, Duration::from_millis(100)).await;
    assert!(open, "the old socket still waits for its last requests");
    old.hold.send_replace(false);

    assert_eq!(swap.answered(5).await, inputs(5));
    assert!(closes_within(&old, Duration::from_secs(1)).await);
    assert_eq!(swap.executions(), 5);
    swap.stop().await;
}

/// A replacement that cannot be confirmed is dropped, so it must not have been
/// given requests by then.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_replacement_that_is_given_up_never_took_requests() {
    let Some(mut swap) = Swap::start("swap-given-up", &[Duration::ZERO]).await else {
        return;
    };
    swap.take_over(4).await;
    for number in 2..4 {
        assert!(!*swap.proxy.wire(number).subscribed.borrow());
    }
    swap.input.release.send_replace(true);
    swap.send_inputs(1).await;
    assert_eq!(swap.answered(1).await, inputs(1));
    swap.stop().await;
}
