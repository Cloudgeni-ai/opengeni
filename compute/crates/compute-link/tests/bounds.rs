//! What a guest can make the host keep is bounded, each subscription a
//! connection leaves has its whole grace period, and only requests wake,
//! never a no-wake one, and a gone agent keeps no session: the core driven
//! directly, one rule at a time.

use bytes::Bytes;
use compute_link::core::{CONNECTION_NAME, ConnId, Core, Effect, Input, LinkId, Settings};
use compute_link::nats::{ClientOp, Connect, Publish, ServerOp};
use compute_protocol::link::{
    ANSWER_IF_FULL_HEADER, AgentLink, Busy, GatewayFrame, HostFrame, NO_WAKE_HEADER, Relay,
    Running, UNANSWERED_HEADER,
};

const SANDBOX: &str = "sb";
const GATEWAY: &str = "wss://gateway.example/v1/agent-link";
const INSTANCE: &str = "i1";
const LINK: LinkId = 1;

fn scope() -> String {
    format!("agent.w.a.connection.{INSTANCE}")
}

/// A core with the sandbox attached and its gateway's link up.
fn core(settings: Settings) -> Core {
    let mut core = Core::new(settings);
    core.on(
        0,
        Input::Attach {
            sandbox: SANDBOX.into(),
            link: AgentLink {
                gateway: GATEWAY.into(),
                ticket: "ticket".into(),
            },
            saved: None,
        },
    );
    core.on(
        0,
        Input::LinkUp {
            gateway: GATEWAY.into(),
            link: LINK,
            max_payload: 1 << 20,
        },
    );
    core.take();
    core
}

fn guest(core: &mut Core, now: u64, conn: ConnId, op: ClientOp) {
    core.on(now, Input::Guest { conn, op });
}

/// Accepts `conn` and has it say `CONNECT`.
fn connect(core: &mut Core, now: u64, conn: ConnId) {
    connect_as(core, now, conn, INSTANCE);
}

/// Accepts `conn` and has it say `CONNECT` as agent process `instance`.
fn connect_as(core: &mut Core, now: u64, conn: ConnId, instance: &str) {
    core.on(
        now,
        Input::Accepted {
            conn,
            sandbox: SANDBOX.into(),
        },
    );
    guest(
        core,
        now,
        conn,
        ClientOp::Connect(Connect {
            name: Some(format!("{CONNECTION_NAME}{instance}")),
            ..Connect::default()
        }),
    );
}

/// Answers the session's `open` with `opened`.
fn open(core: &mut Core, now: u64) -> u32 {
    let s = opening(&core.take()).expect("the host opened a session");
    opened(core, now, s);
    s
}

/// The session the host opens among `effects`, if it opens one.
fn opening(effects: &[Effect]) -> Option<u32> {
    effects.iter().find_map(|effect| match effect {
        Effect::Frame {
            frame: HostFrame::Open { s, .. },
            ..
        } => Some(*s),
        _ => None,
    })
}

/// The gateway answers the host's `open` of session `s`.
fn opened(core: &mut Core, now: u64, s: u32) {
    core.on(
        now,
        Input::Gateway {
            link: LINK,
            frame: GatewayFrame::Opened {
                s,
                scope: scope(),
                relay: Relay {
                    url: "wss://relay.example/v1".into(),
                    token: "relay".into(),
                    expires_at_ms: u64::MAX,
                },
            },
            payload: Bytes::new(),
        },
    );
    core.take();
}

fn sub(core: &mut Core, now: u64, conn: ConnId, name: &str, sid: &str) {
    guest(
        core,
        now,
        conn,
        ClientOp::Sub {
            subject: format!("{}.{name}", scope()),
            queue: None,
            sid: sid.into(),
        },
    );
}

/// The gateway sends a request for the host's `sid`.
fn msg(core: &mut Core, now: u64, s: u32, sid: u32, payload: Bytes) {
    send(core, now, (s, sid), Some("_INBOX.r"), payload);
}

/// The gateway sends a message for the host's `sid` of session `s`: a
/// request to be answered on `reply`, or with none a message nobody waits
/// on.
fn send(core: &mut Core, now: u64, (s, sid): (u32, u32), reply: Option<&str>, payload: Bytes) {
    core.on(
        now,
        Input::Gateway {
            link: LINK,
            frame: GatewayFrame::Msg {
                s,
                sid,
                subject: format!("{}.rpc", scope()),
                reply: reply.map(Into::into),
                headers: None,
            },
            payload,
        },
    );
}

/// The agent answers on `reply`.
fn answer(core: &mut Core, now: u64, conn: ConnId, reply: &str) {
    guest(
        core,
        now,
        conn,
        ClientOp::Pub(Publish {
            subject: reply.into(),
            reply: None,
            headers: None,
            payload: Bytes::from_static(b"done"),
        }),
    );
}

/// The host says whether the sandbox runs.
fn told(core: &mut Core, now: u64, running: Running) {
    core.on(
        now,
        Input::Running {
            sandbox: SANDBOX.into(),
            running,
        },
    );
}

/// The payloads delivered to `to`, in order.
fn delivered(effects: &[Effect], to: ConnId) -> Vec<Bytes> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            Effect::ToGuest {
                conn,
                op: ServerOp::Msg(delivery),
            } if *conn == to => Some(delivery.payload.clone()),
            _ => None,
        })
        .collect()
}

/// A sandbox whose agent subscribed to `rpc` (the host's sid 1) and then
/// went, as one that sleeps; returns its session.
fn asleep(settings: Settings) -> (Core, u32) {
    let mut core = core(settings);
    connect(&mut core, 0, 1);
    let s = open(&mut core, 0);
    sub(&mut core, 0, 1, "rpc", "1");
    core.on(0, Input::GuestClosed { conn: 1 });
    core.take();
    (core, s)
}

#[test]
fn messages_waiting_for_an_agent_are_bounded_in_number_and_the_oldest_are_kept() {
    let (mut core, s) = asleep(Settings {
        max_waiting: 4,
        ..Settings::default()
    });
    // Tiny ones too: each one kept costs the host, whatever it carries.
    for n in 0..10_000u32 {
        msg(&mut core, 0, s, 1, Bytes::from(n.to_string()));
    }
    core.take();
    connect(&mut core, 1, 2);
    sub(&mut core, 1, 2, "rpc", "9");
    assert_eq!(delivered(&core.take(), 2), ["0", "1", "2", "3"]);
    // Delivered, they make room again.
    core.on(2, Input::GuestClosed { conn: 2 });
    for n in 0..6u32 {
        msg(&mut core, 2, s, 1, Bytes::from(format!("again {n}")));
    }
    connect(&mut core, 3, 3);
    sub(&mut core, 3, 3, "rpc", "9");
    assert_eq!(
        delivered(&core.take(), 3),
        ["again 0", "again 1", "again 2", "again 3"]
    );
}

#[test]
fn messages_waiting_for_an_agent_are_bounded_in_bytes_counting_what_each_holds() {
    let chunk = 64 << 10;
    let (mut core, s) = asleep(Settings {
        waiting_bytes: 1 << 20,
        ..Settings::default()
    });
    for n in 0..80u8 {
        msg(&mut core, 0, s, 1, Bytes::from(vec![n; chunk]));
    }
    core.take();
    connect(&mut core, 1, 2);
    sub(&mut core, 1, 2, "rpc", "9");
    let payloads = delivered(&core.take(), 2);
    // Sixteen chunks are a mebibyte of payload alone; with their subjects
    // and overhead only fifteen fit.
    assert_eq!(payloads.len(), 15);
    for (n, payload) in payloads.iter().enumerate() {
        assert_eq!(payload[0] as usize, n, "kept in order, oldest first");
    }
}

#[test]
fn messages_that_waited_too_long_go_and_make_room() {
    let hold = 120_000;
    let (mut core, s) = asleep(Settings {
        max_waiting: 2,
        hold_ms: hold,
        ..Settings::default()
    });
    msg(&mut core, 0, s, 1, Bytes::from_static(b"old"));
    msg(&mut core, 10, s, 1, Bytes::from_static(b"older"));
    msg(&mut core, 20, s, 1, Bytes::from_static(b"dropped"));
    // The host never said it runs: each request wakes it.
    assert_eq!(wakes(&core.take()), 3);
    assert_eq!(core.deadline(), Some(hold));
    core.on(hold, Input::Tick);
    msg(&mut core, hold, s, 1, Bytes::from_static(b"new"));
    connect(&mut core, hold + 1, 2);
    sub(&mut core, hold + 1, 2, "rpc", "9");
    assert_eq!(delivered(&core.take(), 2), ["older", "new"]);
    assert_eq!(core.deadline(), None);
}

fn wakes(effects: &[Effect]) -> usize {
    effects
        .iter()
        .filter(|effect| matches!(effect, Effect::Wake { .. }))
        .count()
}

#[test]
fn a_request_wakes_a_sleeping_sandbox_and_one_that_falls_asleep_before_it_answers() {
    // The agent is connected and holds its subscription, as in a VM that
    // was paused: the host delivers to it, and only a wake runs it.
    let every = 250;
    let mut core = core(Settings {
        wake_every_ms: every,
        ..Settings::default()
    });
    connect(&mut core, 0, 1);
    let s = open(&mut core, 0);
    sub(&mut core, 0, 1, "rpc", "1");
    told(&mut core, 0, Running::Awake);
    core.take();
    send(
        &mut core,
        0,
        (s, 1),
        Some("_INBOX.1"),
        Bytes::from_static(b"write"),
    );
    assert_eq!(wakes(&core.take()), 1);
    // Answered, then put to sleep at once: an explicit sleep right after a
    // request stays.
    answer(&mut core, 2, 1, "_INBOX.1");
    told(&mut core, 5, Running::Asleep);
    assert_eq!(wakes(&core.take()), 0);
    // A request for it asleep wakes it at once, however soon.
    send(
        &mut core,
        10,
        (s, 1),
        Some("_INBOX.2"),
        Bytes::from_static(b"exec"),
    );
    let effects = core.take();
    assert_eq!(wakes(&effects), 1);
    assert_eq!(delivered(&effects, 1), ["exec"]);
    // Running again, a request that soon after needs no wake of its own...
    told(&mut core, 12, Running::Awake);
    send(
        &mut core,
        20,
        (s, 1),
        Some("_INBOX.3"),
        Bytes::from_static(b"again"),
    );
    let effects = core.take();
    assert_eq!(wakes(&effects), 0);
    assert_eq!(delivered(&effects, 1), ["again"]);
    // ...until it falls asleep with both unanswered: it is woken for them.
    told(&mut core, 30, Running::Asleep);
    assert_eq!(wakes(&core.take()), 1, "woken once for both");
    told(&mut core, 31, Running::Awake);
    answer(&mut core, 32, 1, "_INBOX.2");
    told(&mut core, 33, Running::Asleep);
    assert_eq!(wakes(&core.take()), 1, "it still owes one");
    told(&mut core, 34, Running::Awake);
    answer(&mut core, 35, 1, "_INBOX.3");
    told(&mut core, 36, Running::Asleep);
    assert_eq!(wakes(&core.take()), 0, "it owes nothing");
    // Nothing of this needs a timer.
    assert_eq!(core.deadline(), None);
    // Awake, a request after a quiet interval wakes it at once.
    told(&mut core, 40, Running::Awake);
    send(
        &mut core,
        2 * every,
        (s, 1),
        Some("_INBOX.4"),
        Bytes::from_static(b"later"),
    );
    assert_eq!(wakes(&core.take()), 1);
    assert_eq!(core.deadline(), None);
}

#[test]
fn a_message_nobody_waits_on_reaches_a_sleeping_agent_without_waking_it() {
    let mut core = core(Settings::default());
    connect(&mut core, 0, 1);
    let s = open(&mut core, 0);
    sub(&mut core, 0, 1, "rpc", "1");
    told(&mut core, 0, Running::Asleep);
    core.take();
    // Acknowledgements of what the agent sent before it slept.
    for n in 0..10u8 {
        send(&mut core, u64::from(n), (s, 1), None, Bytes::from(vec![n]));
    }
    let effects = core.take();
    assert_eq!(wakes(&effects), 0);
    assert_eq!(
        delivered(&effects, 1).len(),
        10,
        "delivered for when it runs"
    );
    // Nor when it sleeps again.
    told(&mut core, 20, Running::Awake);
    told(&mut core, 21, Running::Asleep);
    assert_eq!(wakes(&core.take()), 0);
    assert_eq!(core.deadline(), None);
}

#[test]
fn a_link_that_drops_and_comes_back_never_wakes_a_sleeping_sandbox() {
    let (mut core, _) = asleep(Settings::default());
    told(&mut core, 0, Running::Asleep);
    assert_eq!(wakes(&core.take()), 0);
    // The gateway's link goes and comes back, again and again, and the
    // session is opened anew on it each time; time passes.
    let mut s = 0;
    for round in 1..=3_u64 {
        let now = round * 60_000;
        core.on(now, Input::LinkDown { link: LINK });
        assert_eq!(wakes(&core.take()), 0, "round {round}: link down");
        core.on(
            now + 1,
            Input::LinkUp {
                gateway: GATEWAY.into(),
                link: LINK,
                max_payload: 1 << 20,
            },
        );
        let effects = core.take();
        assert_eq!(wakes(&effects), 0, "round {round}: link up");
        s = opening(&effects).expect("the session is opened again");
        opened(&mut core, now + 2, s);
        core.on(now + 3, Input::Tick);
        assert_eq!(wakes(&core.take()), 0, "round {round}: link back");
    }
    // Nor does a message nobody waits on, such as one about another turn
    // of its session.
    send(
        &mut core,
        300_000,
        (s, 1),
        None,
        Bytes::from_static(b"note"),
    );
    assert_eq!(wakes(&core.take()), 0);
    // Only a request for it does.
    msg(&mut core, 300_001, s, 1, Bytes::from_static(b"exec"));
    assert_eq!(wakes(&core.take()), 1);
}

#[test]
fn a_request_left_unanswered_is_woken_for_only_while_it_is_young() {
    let hold = 120_000;
    let mut core = core(Settings {
        hold_ms: hold,
        ..Settings::default()
    });
    connect(&mut core, 0, 1);
    let s = open(&mut core, 0);
    sub(&mut core, 0, 1, "rpc", "1");
    told(&mut core, 0, Running::Awake);
    core.take();
    send(
        &mut core,
        0,
        (s, 1),
        Some("_INBOX.1"),
        Bytes::from_static(b"never answered"),
    );
    core.take();
    told(&mut core, hold - 1, Running::Asleep);
    assert_eq!(wakes(&core.take()), 1);
    // Its sender gave up on it by now.
    told(&mut core, hold - 1, Running::Awake);
    told(&mut core, hold, Running::Asleep);
    assert_eq!(wakes(&core.take()), 0);
    // An answer to nothing it owes changes nothing.
    answer(&mut core, hold + 1, 1, "_INBOX.1");
    told(&mut core, hold + 2, Running::Awake);
    told(&mut core, hold + 3, Running::Asleep);
    assert_eq!(wakes(&core.take()), 0);
}

#[test]
fn the_requests_an_agent_owes_answers_to_are_bounded() {
    let hold = 120_000;
    let mut core = core(Settings {
        max_waiting: 2,
        hold_ms: hold,
        ..Settings::default()
    });
    connect(&mut core, 0, 1);
    let s = open(&mut core, 0);
    sub(&mut core, 0, 1, "rpc", "1");
    told(&mut core, 0, Running::Asleep);
    core.take();
    for n in 1..=3u8 {
        let reply = format!("_INBOX.{n}");
        send(&mut core, 1, (s, 1), Some(&reply), Bytes::from(vec![n]));
    }
    // One past the bound wakes it like the others...
    assert_eq!(wakes(&core.take()), 3);
    told(&mut core, 2, Running::Awake);
    answer(&mut core, 3, 1, "_INBOX.1");
    answer(&mut core, 3, 1, "_INBOX.2");
    // ...and, its answer not told apart, is owed one until it is old.
    told(&mut core, 4, Running::Asleep);
    assert_eq!(wakes(&core.take()), 1);
    answer(&mut core, 5, 1, "_INBOX.3");
    told(&mut core, hold, Running::Awake);
    told(&mut core, hold + 1, Running::Asleep);
    assert_eq!(wakes(&core.take()), 0);
}

/// Past the bound, a request soon after a wake has no wake of its own
/// either: it is owed an answer all the same, so a sandbox that goes to
/// sleep before it answers is woken for it.
#[test]
fn a_request_past_the_bound_soon_after_a_wake_is_woken_for_when_its_sandbox_sleeps() {
    let mut core = core(Settings {
        max_waiting: 1,
        wake_every_ms: 250,
        ..Settings::default()
    });
    connect(&mut core, 0, 1);
    let s = open(&mut core, 0);
    sub(&mut core, 0, 1, "rpc", "1");
    told(&mut core, 0, Running::Awake);
    core.take();
    send(
        &mut core,
        10,
        (s, 1),
        Some("_INBOX.A"),
        Bytes::from_static(b"a"),
    );
    assert_eq!(wakes(&core.take()), 1);
    send(
        &mut core,
        20,
        (s, 1),
        Some("_INBOX.B"),
        Bytes::from_static(b"b"),
    );
    let effects = core.take();
    assert_eq!(wakes(&effects), 0, "within the wake interval");
    assert_eq!(delivered(&effects, 1), ["b"]);
    answer(&mut core, 30, 1, "_INBOX.A");
    told(&mut core, 40, Running::Asleep);
    assert_eq!(wakes(&core.take()), 1, "it still owes B an answer");
}

/// A request dropped because as many wait as the host keeps never
/// reaches the agent, which owes it nothing: it wakes the sandbox once,
/// as any request does, and the sandbox may sleep again.
#[test]
fn a_request_dropped_unread_is_owed_nothing() {
    let (mut core, s) = asleep(Settings {
        max_waiting: 1,
        ..Settings::default()
    });
    told(&mut core, 0, Running::Asleep);
    core.take();
    // A receipt fills what may wait; the request after it is dropped.
    send(&mut core, 1, (s, 1), None, Bytes::from_static(b"receipt"));
    send(
        &mut core,
        2,
        (s, 1),
        Some("_INBOX.1"),
        Bytes::from_static(b"request"),
    );
    assert_eq!(wakes(&core.take()), 1);
    told(&mut core, 3, Running::Awake);
    told(&mut core, 4, Running::Asleep);
    assert_eq!(wakes(&core.take()), 0);
}

/// Requests that waited for a subscription its agent then gave up never
/// reach it, and are owed nothing.
#[test]
fn requests_dropped_with_their_subscription_are_owed_nothing() {
    let grace = 10_000;
    let (mut core, s) = asleep(Settings {
        grace_ms: grace,
        ..Settings::default()
    });
    told(&mut core, 0, Running::Asleep);
    send(
        &mut core,
        1,
        (s, 1),
        Some("_INBOX.1"),
        Bytes::from_static(b"request"),
    );
    // The agent comes back and does not take the subscription up again.
    connect(&mut core, 2, 2);
    core.on(2 + grace, Input::Tick);
    let effects = core.take();
    assert_eq!(unsubs(&effects), [1], "the subscription ended");
    assert_eq!(delivered(&effects, 2), Vec::<Bytes>::new());
    told(&mut core, 3 + grace, Running::Awake);
    told(&mut core, 4 + grace, Running::Asleep);
    assert_eq!(wakes(&core.take()), 0);
}

/// Another agent process holds the sandbox's session from scratch: what
/// the one before was asked, it will never answer.
#[test]
fn another_agent_process_owes_nothing_the_one_before_was_asked() {
    let mut core = core(Settings::default());
    connect(&mut core, 0, 1);
    let s = open(&mut core, 0);
    sub(&mut core, 0, 1, "rpc", "1");
    told(&mut core, 0, Running::Awake);
    send(
        &mut core,
        1,
        (s, 1),
        Some("_INBOX.1"),
        Bytes::from_static(b"request"),
    );
    core.on(2, Input::GuestClosed { conn: 1 });
    connect_as(&mut core, 3, 2, "i2");
    core.take();
    told(&mut core, 4, Running::Asleep);
    assert_eq!(wakes(&core.take()), 0);
}

/// A session ended for good drops what waits for its agent, which is owed
/// nothing; a request its agent already got it may still answer. That holds
/// as well when what its agent got fills every tracked answer, so the one
/// that waits is past the bound.
#[test]
fn a_session_ended_for_good_owes_only_what_its_agent_got() {
    for max_waiting in [Settings::default().max_waiting, 1] {
        a_session_ended_for_good_owes_only_what_its_agent_got_with(max_waiting);
    }
}

fn a_session_ended_for_good_owes_only_what_its_agent_got_with(max_waiting: usize) {
    let hold = 120_000;
    let mut core = core(Settings {
        hold_ms: hold,
        max_waiting,
        ..Settings::default()
    });
    connect(&mut core, 0, 1);
    let s = open(&mut core, 0);
    sub(&mut core, 0, 1, "rpc", "1");
    sub(&mut core, 0, 1, "later", "2");
    told(&mut core, 0, Running::Awake);
    send(
        &mut core,
        1,
        (s, 1),
        Some("_INBOX.1"),
        Bytes::from_static(b"got"),
    );
    core.on(2, Input::GuestClosed { conn: 1 });
    send(
        &mut core,
        3,
        (s, 2),
        Some("_INBOX.2"),
        Bytes::from_static(b"waits"),
    );
    core.on(
        4,
        Input::Gateway {
            link: LINK,
            frame: GatewayFrame::Closed {
                s,
                code: compute_protocol::link::Ending::Superseded,
                message: String::new(),
            },
            payload: Bytes::new(),
        },
    );
    core.take();
    told(&mut core, 5, Running::Asleep);
    assert_eq!(
        wakes(&core.take()),
        1,
        "it still owes the one it got (max_waiting {max_waiting})"
    );
    // Once the one it got is old, the one dropped, younger, is owed
    // nothing either.
    told(&mut core, hold, Running::Awake);
    told(&mut core, hold + 1, Running::Asleep);
    assert_eq!(
        wakes(&core.take()),
        0,
        "and nothing for the one dropped (max_waiting {max_waiting})"
    );
}

fn errors(effects: &[Effect], to: ConnId) -> Vec<String> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            Effect::ToGuest {
                conn,
                op: ServerOp::Err(text),
            } if *conn == to => Some(text.clone()),
            _ => None,
        })
        .collect()
}

fn closed(effects: &[Effect], to: ConnId) -> bool {
    effects
        .iter()
        .any(|effect| matches!(effect, Effect::CloseGuest { conn } if *conn == to))
}

/// The host sids the gateway was told to stop, in order.
fn unsubs(effects: &[Effect]) -> Vec<u32> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            Effect::Frame {
                frame: HostFrame::Unsub { sid, .. },
                ..
            } => Some(*sid),
            _ => None,
        })
        .collect()
}

#[test]
fn empty_operations_held_before_the_session_opens_count_against_the_limit() {
    let mut core = core(Settings {
        pending_bytes: 64 << 10,
        ..Settings::default()
    });
    connect(&mut core, 0, 1);
    core.take();
    // The session is not open yet, so all this waits; none of it carries
    // a byte of payload.
    let mut ended_after = None;
    for n in 0..10_000 {
        guest(
            &mut core,
            0,
            1,
            ClientOp::Pub(Publish {
                subject: format!("{}.out", scope()),
                reply: None,
                headers: None,
                payload: Bytes::new(),
            }),
        );
        let effects = core.take();
        if closed(&effects, 1) {
            assert_eq!(errors(&effects, 1), ["Slow Consumer"]);
            ended_after = Some(n + 1);
            break;
        }
    }
    let ended_after = ended_after.expect("ten thousand empty publications were all kept");
    assert!(ended_after < 1_000, "kept {ended_after} empty publications");
}

#[test]
fn subscriptions_past_the_limit_are_refused_and_the_session_goes_on() {
    let mut core = core(Settings {
        max_subs: 3,
        ..Settings::default()
    });
    connect(&mut core, 0, 1);
    open(&mut core, 0);
    for n in 0..3 {
        sub(&mut core, 0, 1, &format!("s{n}"), &n.to_string());
    }
    let effects = core.take();
    assert_eq!(errors(&effects, 1), Vec::<String>::new());
    sub(&mut core, 0, 1, "s3", "3");
    let effects = core.take();
    assert_eq!(errors(&effects, 1), ["Maximum Subscriptions Exceeded"]);
    assert!(!closed(&effects, 1), "a refused subscription ends nothing");
    assert!(
        !effects.iter().any(|effect| matches!(
            effect,
            Effect::Frame {
                frame: HostFrame::Sub { .. },
                ..
            } | Effect::Save { .. }
        )),
        "a refused subscription reaches neither the gateway nor the disk: {effects:?}"
    );
    // Its relay subscriptions count too, per connection.
    guest(
        &mut core,
        0,
        1,
        ClientOp::Sub {
            subject: compute_protocol::link::RELAY_SUBJECT.into(),
            queue: None,
            sid: "relay".into(),
        },
    );
    assert_eq!(errors(&core.take(), 1), ["Maximum Subscriptions Exceeded"]);
    // One ends, and another takes its place.
    guest(
        &mut core,
        0,
        1,
        ClientOp::Unsub {
            sid: "0".into(),
            max: None,
        },
    );
    sub(&mut core, 0, 1, "s3", "3");
    let effects = core.take();
    assert_eq!(errors(&effects, 1), Vec::<String>::new(), "{effects:?}");
    assert!(effects.iter().any(|effect| matches!(
        effect,
        Effect::Frame {
            frame: HostFrame::Sub { .. },
            ..
        }
    )));
}

#[test]
fn connections_past_the_limit_are_refused() {
    let mut core = core(Settings {
        max_conns: 2,
        ..Settings::default()
    });
    connect(&mut core, 0, 1);
    connect(&mut core, 0, 2);
    let effects = core.take();
    assert!(!closed(&effects, 1) && !closed(&effects, 2));
    core.on(
        0,
        Input::Accepted {
            conn: 3,
            sandbox: SANDBOX.into(),
        },
    );
    let effects = core.take();
    assert_eq!(errors(&effects, 3), ["maximum connections exceeded"]);
    assert!(closed(&effects, 3));
    // One that ends makes room.
    core.on(0, Input::GuestClosed { conn: 2 });
    core.on(
        0,
        Input::Accepted {
            conn: 4,
            sandbox: SANDBOX.into(),
        },
    );
    assert!(!closed(&core.take(), 4));
}

#[test]
fn each_subscription_a_connection_leaves_has_its_whole_grace_period() {
    let grace = 10_000;
    let mut core = core(Settings {
        grace_ms: grace,
        ..Settings::default()
    });
    // Three connections of one agent, two with a subscription each.
    connect(&mut core, 0, 1);
    open(&mut core, 0);
    connect(&mut core, 0, 2);
    connect(&mut core, 0, 3);
    sub(&mut core, 0, 1, "first", "1");
    sub(&mut core, 0, 2, "second", "1");
    core.take();
    // The first leaves at 1 s and the second at 9 s, while the third
    // stays.
    core.on(1_000, Input::GuestClosed { conn: 1 });
    core.on(9_000, Input::GuestClosed { conn: 2 });
    core.take();
    assert_eq!(core.deadline(), Some(1_000 + grace));
    core.on(1_000 + grace, Input::Tick);
    assert_eq!(unsubs(&core.take()), [1], "only the first one's time is up");
    assert_eq!(core.deadline(), Some(9_000 + grace));
    core.on(9_000 + grace - 1, Input::Tick);
    assert_eq!(unsubs(&core.take()), Vec::<u32>::new());
    core.on(9_000 + grace, Input::Tick);
    assert_eq!(unsubs(&core.take()), [2]);
    assert_eq!(core.deadline(), None);
}

#[test]
fn a_subscription_taken_up_in_time_stays_and_a_gone_agent_keeps_them_all() {
    let grace = 10_000;
    let mut core = core(Settings {
        grace_ms: grace,
        ..Settings::default()
    });
    connect(&mut core, 0, 1);
    open(&mut core, 0);
    connect(&mut core, 0, 2);
    sub(&mut core, 0, 1, "rpc", "1");
    core.on(1_000, Input::GuestClosed { conn: 1 });
    // Taken up again by the other connection, before its time is up.
    sub(&mut core, 5_000, 2, "rpc", "7");
    core.take();
    assert_eq!(core.deadline(), None);
    core.on(1_000 + grace, Input::Tick);
    assert_eq!(unsubs(&core.take()), Vec::<u32>::new());
    // The whole agent goes, as one that sleeps: its subscriptions wait for
    // it however long that takes.
    core.on(20_000, Input::GuestClosed { conn: 2 });
    core.take();
    assert_eq!(core.deadline(), None);
    // Back, it has the grace period from when it is connected again.
    connect(&mut core, 1_000_000, 3);
    core.take();
    assert_eq!(core.deadline(), Some(1_000_000 + grace));
}

#[test]
fn a_sandbox_that_falls_asleep_has_its_session_kept_again() {
    let mut core = core(Settings::default());
    connect(&mut core, 0, 1);
    open(&mut core, 0);
    sub(&mut core, 0, 1, "rpc", "1");
    core.take();
    core.on(
        0,
        Input::Running {
            sandbox: SANDBOX.into(),
            running: Running::Awake,
        },
    );
    assert!(
        !core
            .take()
            .iter()
            .any(|effect| matches!(effect, Effect::Save { .. }))
    );
    core.on(
        0,
        Input::Running {
            sandbox: SANDBOX.into(),
            running: Running::Asleep,
        },
    );
    let saved = core
        .take()
        .into_iter()
        .find_map(|effect| match effect {
            Effect::Save { saved, .. } => Some(saved),
            _ => None,
        })
        .expect("kept again as it fell asleep")
        .expect("with its session");
    assert_eq!(saved.instance, INSTANCE);
    assert_eq!(saved.subs.len(), 1);
}

/// The states a gateway is told, in order.
fn states(effects: &[Effect]) -> Vec<(Running, Option<Busy>)> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            Effect::Frame {
                frame: HostFrame::State { state, busy, .. },
                ..
            } => Some((*state, *busy)),
            _ => None,
        })
        .collect()
}

/// A host busy with a sandbox, as one handing it off, says so to its
/// gateway, beside whether it runs, and says so again once it no longer
/// is, so the gateway never takes a refused wake for its agent failing.
/// A session that opens meanwhile is told at once.
#[test]
fn a_gateway_is_told_while_the_host_is_busy_with_its_sandbox() {
    let mut core = core(Settings::default());
    connect(&mut core, 0, 1);
    open(&mut core, 0);
    core.take();
    let busy = |busy| Input::Busy {
        sandbox: SANDBOX.into(),
        busy,
    };
    // Whether it runs is not known yet: nothing to tell.
    core.on(0, busy(Some(Busy::HandingOff)));
    assert_eq!(states(&core.take()), []);
    core.on(
        0,
        Input::Running {
            sandbox: SANDBOX.into(),
            running: Running::Asleep,
        },
    );
    assert_eq!(
        states(&core.take()),
        [(Running::Asleep, Some(Busy::HandingOff))]
    );
    core.on(0, busy(Some(Busy::HandingOff)));
    assert_eq!(states(&core.take()), [], "nothing changed");
    core.on(0, busy(None));
    assert_eq!(states(&core.take()), [(Running::Asleep, None)]);
    core.on(0, busy(Some(Busy::HandingOff)));
    assert_eq!(
        states(&core.take()),
        [(Running::Asleep, Some(Busy::HandingOff))]
    );
}

/// The gateway sends a no-wake request ([`NO_WAKE_HEADER`]) for the host's
/// `sid` of session `s`, to be answered on `reply`.
fn send_quiet(core: &mut Core, now: u64, (s, sid): (u32, u32), reply: &str, payload: Bytes) {
    core.on(
        now,
        Input::Gateway {
            link: LINK,
            frame: GatewayFrame::Msg {
                s,
                sid,
                subject: format!("{}.rpc", scope()),
                reply: Some(reply.into()),
                // The agent link's headers match however they are spelled.
                headers: Some(vec![(NO_WAKE_HEADER.to_lowercase(), "1".into())]),
            },
            payload,
        },
    );
}

/// The replies the host sent itself, marked [`UNANSWERED_HEADER`]: each
/// reply subject, with why.
fn unanswered(effects: &[Effect]) -> Vec<(String, String)> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            Effect::Frame {
                frame:
                    HostFrame::Pub {
                        subject,
                        reply: None,
                        headers: Some(headers),
                        ..
                    },
                payload,
                ..
            } => headers
                .iter()
                .find(|(name, _)| name == UNANSWERED_HEADER)
                .map(|(_, why)| {
                    assert!(payload.is_empty(), "the host's own reply is empty");
                    (subject.clone(), why.clone())
                }),
            _ => None,
        })
        .collect()
}

fn pair(reply: &str, why: &str) -> (String, String) {
    (reply.to_owned(), why.to_owned())
}

/// A no-wake request never wakes its sandbox. While the sandbox sleeps
/// (or the host never said it runs) the host answers it at once and its
/// agent never gets it; while it runs, its agent gets it, and if the
/// sandbox goes to sleep before the agent answers, the host answers it
/// then instead of waking it.
#[test]
fn a_no_wake_request_never_wakes_its_sandbox_and_is_answered_by_the_host_while_it_sleeps() {
    let mut core = core(Settings::default());
    connect(&mut core, 0, 1);
    let s = open(&mut core, 0);
    sub(&mut core, 0, 1, "rpc", "1");
    core.take();
    // Never told it runs.
    send_quiet(&mut core, 1, (s, 1), "_INBOX.0", Bytes::from_static(b"q0"));
    let effects = core.take();
    assert_eq!(wakes(&effects), 0);
    assert_eq!(delivered(&effects, 1), Vec::<Bytes>::new());
    assert_eq!(unanswered(&effects), [pair("_INBOX.0", "asleep")]);
    told(&mut core, 2, Running::Asleep);
    core.take();
    send_quiet(&mut core, 3, (s, 1), "_INBOX.1", Bytes::from_static(b"q1"));
    let effects = core.take();
    assert_eq!(wakes(&effects), 0);
    assert_eq!(delivered(&effects, 1), Vec::<Bytes>::new());
    assert_eq!(unanswered(&effects), [pair("_INBOX.1", "asleep")]);
    // Running: delivered, and not counted as activity.
    told(&mut core, 10, Running::Awake);
    core.take();
    send_quiet(&mut core, 11, (s, 1), "_INBOX.2", Bytes::from_static(b"q2"));
    send_quiet(&mut core, 12, (s, 1), "_INBOX.3", Bytes::from_static(b"q3"));
    let effects = core.take();
    assert_eq!(wakes(&effects), 0);
    assert_eq!(delivered(&effects, 1), ["q2", "q3"]);
    assert_eq!(unanswered(&effects), Vec::<(String, String)>::new());
    // The agent answers one; the sandbox sleeps before it answers the
    // other, which the host answers instead of waking it.
    answer(&mut core, 13, 1, "_INBOX.2");
    told(&mut core, 14, Running::Asleep);
    let effects = core.take();
    assert_eq!(wakes(&effects), 0);
    assert_eq!(unanswered(&effects), [pair("_INBOX.3", "asleep")]);
    // Once only.
    told(&mut core, 15, Running::Awake);
    told(&mut core, 16, Running::Asleep);
    let effects = core.take();
    assert_eq!(wakes(&effects), 0);
    assert_eq!(unanswered(&effects), Vec::<(String, String)>::new());
    // An ordinary request still wakes it.
    send(
        &mut core,
        17,
        (s, 1),
        Some("_INBOX.4"),
        Bytes::from_static(b"r4"),
    );
    assert_eq!(wakes(&core.take()), 1);
    assert_eq!(core.deadline(), None);
}

/// A sandbox that goes to sleep owing an ordinary request is woken for it
/// as before; a no-wake request delivered beside it is answered by the
/// host all the same.
#[test]
fn a_no_wake_request_beside_an_owed_one_is_answered_and_the_owed_one_still_wakes() {
    let mut core = core(Settings::default());
    connect(&mut core, 0, 1);
    let s = open(&mut core, 0);
    sub(&mut core, 0, 1, "rpc", "1");
    told(&mut core, 0, Running::Awake);
    core.take();
    send(
        &mut core,
        1,
        (s, 1),
        Some("_INBOX.r"),
        Bytes::from_static(b"r"),
    );
    send_quiet(&mut core, 2, (s, 1), "_INBOX.q", Bytes::from_static(b"q"));
    core.take();
    told(&mut core, 3, Running::Asleep);
    let effects = core.take();
    assert_eq!(wakes(&effects), 1, "woken for the ordinary request");
    assert_eq!(unanswered(&effects), [pair("_INBOX.q", "asleep")]);
}

/// A no-wake request never waits: one whose agent does not hold the
/// subscription now is answered at once, and never reaches the agent once
/// it takes the subscription up again.
#[test]
fn a_no_wake_request_never_waits_for_its_agent() {
    let (mut core, s) = asleep(Settings::default());
    told(&mut core, 0, Running::Awake);
    core.take();
    send_quiet(&mut core, 1, (s, 1), "_INBOX.1", Bytes::from_static(b"q"));
    let effects = core.take();
    assert_eq!(wakes(&effects), 0);
    assert_eq!(unanswered(&effects), [pair("_INBOX.1", "away")]);
    assert_eq!(core.deadline(), None, "nothing waits");
    connect(&mut core, 2, 2);
    sub(&mut core, 2, 2, "rpc", "1");
    let effects = core.take();
    assert_eq!(delivered(&effects, 2), Vec::<Bytes>::new());
    told(&mut core, 3, Running::Asleep);
    assert_eq!(unanswered(&core.take()), Vec::<(String, String)>::new());
}

/// The no-wake requests an agent has not answered are bounded: one past
/// the bound is answered at once, until the oldest is old.
#[test]
fn the_no_wake_requests_an_agent_leaves_unanswered_are_bounded() {
    let hold = 120_000;
    let mut core = core(Settings {
        max_waiting: 2,
        hold_ms: hold,
        ..Settings::default()
    });
    connect(&mut core, 0, 1);
    let s = open(&mut core, 0);
    sub(&mut core, 0, 1, "rpc", "1");
    told(&mut core, 0, Running::Awake);
    core.take();
    for n in 1..=3u8 {
        let reply = format!("_INBOX.{n}");
        send_quiet(&mut core, 1, (s, 1), &reply, Bytes::from(vec![n]));
    }
    let effects = core.take();
    assert_eq!(delivered(&effects, 1).len(), 2);
    assert_eq!(unanswered(&effects), [pair("_INBOX.3", "busy")]);
    send_quiet(
        &mut core,
        hold + 1,
        (s, 1),
        "_INBOX.4",
        Bytes::from_static(b"4"),
    );
    let effects = core.take();
    assert_eq!(delivered(&effects, 1), ["4"]);
    // Those its requesters gave up on long ago are not answered.
    told(&mut core, hold + 2, Running::Asleep);
    assert_eq!(unanswered(&core.take()), [pair("_INBOX.4", "asleep")]);
}

/// Only the host says a request went unanswered: the marker is dropped
/// from what an agent publishes, whatever its case, and other headers stay.
#[test]
fn an_agent_cannot_mark_its_own_reply_unanswered() {
    let mut core = core(Settings::default());
    connect(&mut core, 0, 1);
    open(&mut core, 0);
    core.take();
    let publish = |headers: Vec<(&str, &str)>| {
        ClientOp::Pub(Publish {
            subject: "_INBOX.x".into(),
            reply: None,
            headers: Some(
                headers
                    .into_iter()
                    .map(|(name, value)| (name.to_owned(), value.to_owned()))
                    .collect(),
            ),
            payload: Bytes::from_static(b"answer"),
        })
    };
    let published = |core: &mut Core| {
        core.take()
            .into_iter()
            .find_map(|effect| match effect {
                Effect::Frame {
                    frame: HostFrame::Pub { headers, .. },
                    ..
                } => Some(headers),
                _ => None,
            })
            .expect("published")
    };
    guest(
        &mut core,
        1,
        1,
        publish(vec![("opengeni-agent-unanswered", "asleep")]),
    );
    assert_eq!(published(&mut core), None);
    guest(
        &mut core,
        2,
        1,
        publish(vec![("Status", "ok"), (UNANSWERED_HEADER, "away")]),
    );
    assert_eq!(
        published(&mut core),
        Some(vec![("Status".to_owned(), "ok".to_owned())])
    );
}

/// What a gateway would not take never reaches the link, where an older
/// gateway ends the whole link for it: the guest's operation is refused,
/// its connection stays, and what it sends next goes through.
#[test]
#[expect(clippy::too_many_lines, reason = "one rule, case by case")]
fn what_the_gateway_would_not_take_is_refused_for_that_connection_alone() {
    let mut core = core(Settings::default());
    connect(&mut core, 0, 1);
    open(&mut core, 0);
    core.take();
    let publish = |subject: String, reply: Option<String>, headers: Vec<(String, String)>| {
        ClientOp::Pub(Publish {
            subject,
            reply,
            headers: Some(headers),
            payload: Bytes::from_static(b"x"),
        })
    };
    let header = |name: &str, value: &str| vec![(name.to_owned(), value.to_owned())];
    let long = |n: usize| "a".repeat(n);
    let refused = [
        publish("_INBOX.x".into(), None, header("Name", "one\ntwo")),
        publish("_INBOX.x".into(), None, header("Name", "one\rtwo")),
        publish("_INBOX.x".into(), None, header("Na\u{b}me", "v")),
        publish("_INBOX.x".into(), None, header("Na\u{a0}me", "v")),
        publish("_INBOX.x".into(), None, header("Na\u{feff}me", "v")),
        publish("_INBOX.x".into(), None, header(&long(257), "v")),
        publish("_INBOX.x".into(), None, header("Name", &long(4097))),
        publish(
            "_INBOX.x".into(),
            None,
            (0..65).map(|i| (format!("N{i}"), "v".to_owned())).collect(),
        ),
        // Each header within bounds, all of them past the frame's.
        publish(
            "_INBOX.x".into(),
            None,
            (0..20).map(|i| (format!("N{i}"), long(4096))).collect(),
        ),
        publish(format!("_INBOX.{}", long(1024)), None, Vec::new()),
        publish(
            "_INBOX.x".into(),
            Some(format!("_INBOX.{}", long(1024))),
            Vec::new(),
        ),
    ];
    for (at, op) in (1..).zip(refused) {
        guest(&mut core, at, 1, op.clone());
        let effects = core.take();
        assert!(
            !effects
                .iter()
                .any(|effect| matches!(effect, Effect::Frame { .. })),
            "forwarded {op:?}"
        );
        assert!(!closed(&effects, 1), "closed for {op:?}");
        assert_eq!(errors(&effects, 1).len(), 1, "{op:?}");
        assert!(errors(&effects, 1)[0].starts_with("Invalid Publish"));
    }
    guest(
        &mut core,
        100,
        1,
        ClientOp::Sub {
            subject: format!("{}.{}", scope(), long(1024)),
            queue: None,
            sid: "1".into(),
        },
    );
    guest(
        &mut core,
        100,
        1,
        ClientOp::Sub {
            subject: format!("{}.rpc", scope()),
            queue: Some(long(257)),
            sid: "2".into(),
        },
    );
    let effects = core.take();
    assert!(
        !effects
            .iter()
            .any(|effect| matches!(effect, Effect::Frame { .. }))
    );
    assert!(!closed(&effects, 1));
    assert_eq!(errors(&effects, 1).len(), 2);

    // At the bounds, and with them the connection, all goes through.
    guest(
        &mut core,
        101,
        1,
        publish(
            "_INBOX.x".into(),
            Some("_INBOX.y".into()),
            vec![(long(256), long(4096)), ("Name".into(), "a\u{b}b".into())],
        ),
    );
    sub(&mut core, 101, 1, "rpc", "3");
    let effects = core.take();
    assert_eq!(errors(&effects, 1), Vec::<String>::new());
    assert!(effects.iter().any(|effect| matches!(
        effect,
        Effect::Frame {
            frame: HostFrame::Pub { .. },
            ..
        }
    )));
    assert!(effects.iter().any(|effect| matches!(
        effect,
        Effect::Frame {
            frame: HostFrame::Sub { .. },
            ..
        }
    )));
}

/// A connection instance longer than a gateway takes is refused at
/// `CONNECT`, as one that is not a token is, and no session is opened.
#[test]
fn an_instance_a_gateway_would_not_take_never_opens_a_session() {
    let mut core = core(Settings::default());
    connect_as(&mut core, 0, 1, &"i".repeat(129));
    let effects = core.take();
    assert!(opening(&effects).is_none());
    assert!(closed(&effects, 1));
    connect_as(&mut core, 1, 2, &"i".repeat(128));
    assert!(opening(&core.take()).is_some());
}

/// The host answers only on a reply subject its agent could publish on
/// itself, and only on an open session.
#[test]
fn the_host_answers_only_where_its_agent_could() {
    let mut core = core(Settings::default());
    connect(&mut core, 0, 1);
    let s = open(&mut core, 0);
    sub(&mut core, 0, 1, "rpc", "1");
    told(&mut core, 0, Running::Asleep);
    core.take();
    send_quiet(
        &mut core,
        1,
        (s, 1),
        "elsewhere.reply",
        Bytes::from_static(b"q"),
    );
    let effects = core.take();
    assert_eq!(unanswered(&effects), Vec::<(String, String)>::new());
    assert_eq!(wakes(&effects), 0);
    assert_eq!(delivered(&effects, 1), Vec::<Bytes>::new());
}

/// A sandbox whose agent process is gone for good (its VM ended with no
/// memory kept) loses its session at once: the gateway is told, the kept
/// copy goes, what waited for that agent is never handed to the next one,
/// and the next agent's connection opens a session of its own.
#[test]
fn a_gone_agent_ends_its_session_and_the_next_agent_opens_another() {
    let (mut core, s) = asleep(Settings::default());
    told(&mut core, 0, Running::Asleep);
    msg(&mut core, 0, s, 1, Bytes::from_static(b"for the old agent"));
    core.take();
    core.on(
        1,
        Input::Gone {
            sandbox: SANDBOX.into(),
        },
    );
    let effects = core.take();
    assert!(
        effects.iter().any(|effect| matches!(
            effect,
            Effect::Frame { frame: HostFrame::Close { s: closed }, .. } if *closed == s
        )),
        "the gateway hears the session ended: {effects:?}"
    );
    assert!(
        effects
            .iter()
            .any(|effect| matches!(effect, Effect::Save { saved: None, .. })),
        "the kept copy goes, so a restarted host does not open it again: {effects:?}"
    );
    // Told again, as each change of the sandbox tells it: nothing more.
    core.on(
        2,
        Input::Gone {
            sandbox: SANDBOX.into(),
        },
    );
    assert_eq!(core.take(), Vec::<Effect>::new());
    // The next agent boots and connects as another process.
    connect_as(&mut core, 3, 2, "i2");
    let effects = core.take();
    let new = effects
        .iter()
        .find_map(|effect| match effect {
            Effect::Frame {
                frame: HostFrame::Open { s, connection, .. },
                ..
            } if connection == "i2" => Some(*s),
            _ => None,
        })
        .expect("the new agent opens its own session");
    assert_ne!(new, s);
    core.on(
        3,
        Input::Gateway {
            link: LINK,
            frame: GatewayFrame::Opened {
                s: new,
                scope: "agent.w.a.connection.i2".into(),
                relay: Relay {
                    url: "wss://relay.example/v1".into(),
                    token: "relay".into(),
                    expires_at_ms: u64::MAX,
                },
            },
            payload: Bytes::new(),
        },
    );
    guest(
        &mut core,
        3,
        2,
        ClientOp::Sub {
            subject: "agent.w.a.connection.i2.rpc".into(),
            queue: None,
            sid: "1".into(),
        },
    );
    assert_eq!(
        delivered(&core.take(), 2),
        Vec::<Bytes>::new(),
        "what waited for the old agent never reaches the new one"
    );
}

/// Sends a request for the host's `sid` of session `s` that asks to be told
/// when its sandbox cannot be woken, alone or as a no-wake request too.
fn send_told(core: &mut Core, now: u64, (s, sid): (u32, u32), reply: &str, payload: Bytes) {
    send_headed(core, now, (s, sid), reply, false, payload);
}

fn send_headed(
    core: &mut Core,
    now: u64,
    (s, sid): (u32, u32),
    reply: &str,
    quiet: bool,
    payload: Bytes,
) {
    // The agent link's headers match however they are spelled.
    let mut headers = vec![(ANSWER_IF_FULL_HEADER.to_lowercase(), "1".to_owned())];
    if quiet {
        headers.push((NO_WAKE_HEADER.into(), "1".into()));
    }
    core.on(
        now,
        Input::Gateway {
            link: LINK,
            frame: GatewayFrame::Msg {
                s,
                sid,
                subject: format!("{}.rpc", scope()),
                reply: Some(reply.into()),
                headers: Some(headers),
            },
            payload,
        },
    );
}

/// The host had no room to wake the sandbox.
fn full(core: &mut Core, now: u64) {
    core.on(
        now,
        Input::Full {
            sandbox: SANDBOX.into(),
        },
    );
}

/// A sandbox whose agent holds `rpc` (the host's sid 1) on connection 1
/// while the host says it sleeps, as a paused VM's agent does: what is
/// sent to it goes into its stream and reaches it once it runs.
fn sleeping_with_agent() -> (Core, u32) {
    let mut core = core(Settings::default());
    connect(&mut core, 0, 1);
    let s = open(&mut core, 0);
    sub(&mut core, 0, 1, "rpc", "1");
    told(&mut core, 0, Running::Asleep);
    core.take();
    (core, s)
}

/// A request that asks to be told waits on the host while its sandbox
/// sleeps, instead of going into the sleeping guest's stream, and wakes it.
/// When the host has no room to wake it, the host answers it `full` at
/// once and drops it: the agent never gets it, even once the sandbox runs.
/// What waited behind it goes on to the agent as before.
#[test]
fn a_request_that_asks_is_told_at_once_when_its_sandbox_has_no_room_to_wake() {
    let (mut core, s) = sleeping_with_agent();
    send_told(&mut core, 1, (s, 1), "_INBOX.1", Bytes::from_static(b"r1"));
    let effects = core.take();
    assert_eq!(wakes(&effects), 1, "it still wakes its sandbox");
    assert_eq!(delivered(&effects, 1), Vec::<Bytes>::new(), "it waits");
    // A message for the same subscription waits behind it.
    send(&mut core, 2, (s, 1), None, Bytes::from_static(b"m2"));
    assert_eq!(delivered(&core.take(), 1), Vec::<Bytes>::new());
    full(&mut core, 3);
    let effects = core.take();
    assert_eq!(unanswered(&effects), [pair("_INBOX.1", "full")]);
    assert_eq!(delivered(&effects, 1), ["m2"], "what waited behind goes on");
    assert_eq!(wakes(&effects), 0);
    // Never delivered later, and told once only.
    told(&mut core, 4, Running::Awake);
    full(&mut core, 5);
    let effects = core.take();
    assert_eq!(delivered(&effects, 1), Vec::<Bytes>::new());
    assert_eq!(unanswered(&effects), Vec::<(String, String)>::new());
    assert_eq!(core.deadline(), None, "nothing waits");
}

/// A request that asks to be told reaches its agent once the host says its
/// sandbox runs, in order with what was sent after it, and is then owed an
/// answer like any request: a refusal after that does not answer it.
#[test]
fn a_request_that_asks_reaches_its_agent_in_order_once_its_sandbox_runs() {
    let (mut core, s) = sleeping_with_agent();
    send_told(&mut core, 1, (s, 1), "_INBOX.1", Bytes::from_static(b"r1"));
    send(
        &mut core,
        2,
        (s, 1),
        Some("_INBOX.2"),
        Bytes::from_static(b"r2"),
    );
    assert_eq!(delivered(&core.take(), 1), Vec::<Bytes>::new());
    told(&mut core, 3, Running::Awake);
    assert_eq!(delivered(&core.take(), 1), ["r1", "r2"]);
    // Delivered while it runs, at once.
    send_told(&mut core, 4, (s, 1), "_INBOX.3", Bytes::from_static(b"r3"));
    assert_eq!(delivered(&core.take(), 1), ["r3"]);
    // The sandbox sleeps owing answers and cannot wake: the host woke it
    // for them, but they reached the agent, so it does not answer them.
    told(&mut core, 5, Running::Asleep);
    assert_eq!(wakes(&core.take()), 1);
    full(&mut core, 6);
    assert_eq!(unanswered(&core.take()), Vec::<(String, String)>::new());
}

/// A request that asks and whose sandbox does not run in time, with no
/// refusal (a slow restore, a hand-off), is told so once it has waited its
/// limit, as on a refusal, and what waited behind it goes on to the agent.
#[test]
fn a_request_that_asks_and_outwaits_its_limit_is_told_and_what_follows_goes_on() {
    let (mut core, s) = sleeping_with_agent();
    let hold = Settings::default().hold_ms;
    send_told(&mut core, 1, (s, 1), "_INBOX.1", Bytes::from_static(b"r1"));
    send(&mut core, 5, (s, 1), None, Bytes::from_static(b"m2"));
    assert_eq!(delivered(&core.take(), 1), Vec::<Bytes>::new());
    core.on(1 + hold, Input::Tick);
    let effects = core.take();
    assert_eq!(unanswered(&effects), [pair("_INBOX.1", "full")]);
    assert_eq!(delivered(&effects, 1), ["m2"]);
}

/// A request that does not ask is held as before: it goes into the
/// sleeping guest's stream at once, and a refusal never answers it.
#[test]
fn a_request_that_does_not_ask_is_held_as_before() {
    let (mut core, s) = sleeping_with_agent();
    send(
        &mut core,
        1,
        (s, 1),
        Some("_INBOX.1"),
        Bytes::from_static(b"r1"),
    );
    let effects = core.take();
    assert_eq!(wakes(&effects), 1);
    assert_eq!(delivered(&effects, 1), ["r1"]);
    full(&mut core, 2);
    let effects = core.take();
    assert_eq!(unanswered(&effects), Vec::<(String, String)>::new());
    assert_eq!(delivered(&effects, 1), Vec::<Bytes>::new());
}

/// A request that asks, waiting for an agent that does not hold its
/// subscription now (its VM is booting, say), is told too when the host has
/// no room to wake the sandbox, and never reaches the agent that subscribes
/// later.
#[test]
fn a_request_that_asks_and_waits_for_its_agent_is_told_too() {
    let (mut core, s) = asleep(Settings::default());
    told(&mut core, 0, Running::Asleep);
    core.take();
    send_told(&mut core, 1, (s, 1), "_INBOX.1", Bytes::from_static(b"r1"));
    assert_eq!(wakes(&core.take()), 1);
    full(&mut core, 2);
    assert_eq!(unanswered(&core.take()), [pair("_INBOX.1", "full")]);
    told(&mut core, 3, Running::Awake);
    connect(&mut core, 3, 2);
    sub(&mut core, 3, 2, "rpc", "1");
    assert_eq!(delivered(&core.take(), 2), Vec::<Bytes>::new());
}

/// A no-wake request that also asks is a no-wake request: it never wakes
/// its sandbox and is answered `asleep` while it sleeps.
#[test]
fn a_no_wake_request_that_asks_is_still_a_no_wake_request() {
    let (mut core, s) = sleeping_with_agent();
    send_headed(
        &mut core,
        1,
        (s, 1),
        "_INBOX.1",
        true,
        Bytes::from_static(b"q"),
    );
    let effects = core.take();
    assert_eq!(wakes(&effects), 0);
    assert_eq!(unanswered(&effects), [pair("_INBOX.1", "asleep")]);
    full(&mut core, 2);
    assert_eq!(unanswered(&core.take()), Vec::<(String, String)>::new());
}
