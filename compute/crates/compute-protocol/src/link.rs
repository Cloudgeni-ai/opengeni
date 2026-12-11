//! The agent link: frames between a host and an Opengeni agent gateway
//! ([`docs/agent-link.md`](../../docs/agent-link.md),
//! [ADR 21](../../docs/adr/0021-opengeni-runs-natively-its-agent-behind-the-hosts-link.md)).
//!
//! One WebSocket binary message is one frame: a JSON header ([`HostFrame`]
//! or [`GatewayFrame`]), one `\n`, then the payload bytes. Only `pub` and
//! `msg` frames carry a payload; for every other frame it is empty.

use serde::{Deserialize, Serialize};

/// The vsock port a guest's agent reaches its host's NATS endpoint on.
pub const AGENT_LINK_PORT: u32 = 58;

/// The WebSocket subprotocol of this version.
pub const SUBPROTOCOL: &str = "opengeni.agent-link.v1";

/// The version a gateway's `hello` names.
pub const VERSION: u32 = 1;

/// The subject a guest's agent subscribes to for its relay credential. The
/// host answers it itself; it never reaches the gateway.
pub const RELAY_SUBJECT: &str = "_compute.relay";

/// A request header, with any value: the request never wakes its sandbox
/// and is not activity. The host delivers it only while it says the
/// sandbox runs and its agent holds the subscription. Otherwise, and when
/// the sandbox goes to sleep before its agent answers, the host answers it
/// itself with an empty reply marked [`UNANSWERED_HEADER`]. Meant for
/// housekeeping that a later exchange the agent starts does anyway.
pub const NO_WAKE_HEADER: &str = "Opengeni-No-Wake";

/// Marks the host's own empty reply to a [`NO_WAKE_HEADER`] request its
/// agent did not answer. The value says why: [`Unanswered::Asleep`] (the
/// sandbox does not run, or went to sleep first), [`Unanswered::Away`] (its
/// agent does not hold the subscription now) or [`Unanswered::Busy`] (it
/// already has as many unanswered as the host keeps). A request its agent
/// got may still take effect when it next runs. The host drops this header
/// from what an agent publishes, so only the host says it.
///
/// It also marks the host's answer to an [`ANSWER_IF_FULL_HEADER`] request
/// whose sandbox it had no room to wake: [`Unanswered::Full`]. That request
/// never reached the agent and never will.
pub const UNANSWERED_HEADER: &str = "Opengeni-Agent-Unanswered";

/// A request header, with any value: when the host has no room to wake the
/// request's sandbox, it answers the request itself, at once, with an empty
/// reply marked [`UNANSWERED_HEADER`] `full`, rather than holding it until
/// the sandbox runs. While the host does not say the sandbox runs, such a
/// request waits on the host and is not sent into the sleeping guest's
/// stream, so one answered `full` never reached the agent and never will:
/// its sender may send it again, as after "no responders". A sender that
/// sends it wakes the sandbox through the fleet, which places it on a host
/// with room when its own has none (ADR 38), and sends the request again.
/// A request without it is held as before, so older senders see no change.
pub const ANSWER_IF_FULL_HEADER: &str = "Opengeni-Answer-If-Full";

/// Why the host answered a request itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unanswered {
    Asleep,
    Away,
    Busy,
    /// The host had no room to wake the sandbox of an
    /// [`ANSWER_IF_FULL_HEADER`] request, which it never delivered.
    Full,
}

impl Unanswered {
    /// The [`UNANSWERED_HEADER`] value.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Asleep => "asleep",
            Self::Away => "away",
            Self::Busy => "busy",
            Self::Full => "full",
        }
    }
}

/// Whether `headers` carry `name`. Names are compared without case: NATS
/// itself keeps header names as sent, but the agent link's own headers are
/// matched however a client spells them, so none slips past the host.
#[must_use]
pub fn has_header(headers: Option<&Headers>, name: &str) -> bool {
    headers.is_some_and(|headers| {
        headers
            .iter()
            .any(|(header, _)| header.eq_ignore_ascii_case(name))
    })
}

/// NATS message headers, in order, as `[name, value]` pairs.
pub type Headers = Vec<(String, String)>;

/// A frame a host sends.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case", deny_unknown_fields)]
pub enum HostFrame {
    /// Open session `s` for a sandbox. `s` is never reused on one link.
    Open {
        s: u32,
        sandbox: String,
        ticket: String,
        /// The agent's connection instance id.
        connection: String,
    },
    /// Subscribe; `sid` is the host's, stable for the session.
    Sub {
        s: u32,
        sid: u32,
        subject: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        queue: Option<String>,
    },
    /// End a subscription.
    Unsub { s: u32, sid: u32 },
    /// Publish the frame's payload.
    Pub {
        s: u32,
        subject: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reply: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        headers: Option<Headers>,
    },
    /// Whether the sandbox runs, for display only, and whether its host is
    /// busy with it in a way that keeps it from running for now.
    State {
        s: u32,
        state: Running,
        /// Set while its host is busy with it, as a hand-off: a wake is
        /// refused until that ends, which is not its agent failing.
        /// Omitted while it is not, as a gateway from before it reads.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        busy: Option<Busy>,
    },
    /// End the session.
    Close { s: u32 },
}

/// Whether a sandbox runs, as a `state` frame reports it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Running {
    Awake,
    Asleep,
}

/// What a host is busy with that keeps a sandbox from running for now, as
/// a `state` frame reports it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Busy {
    /// Handing it off to another host: storing its copy, which refuses
    /// wakes for a bounded time.
    HandingOff,
}

/// A frame a gateway sends.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case", deny_unknown_fields)]
pub enum GatewayFrame {
    /// The first frame on a link.
    Hello { version: u32, max_payload: u32 },
    /// The session is open.
    Opened {
        s: u32,
        /// `agent.<workspace>.<agent>.connection.<instance>`.
        scope: String,
        relay: Relay,
    },
    /// The session was not opened.
    Refused {
        s: u32,
        code: Refusal,
        message: String,
    },
    /// A message for a subscription, with the frame's payload.
    Msg {
        s: u32,
        sid: u32,
        subject: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reply: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        headers: Option<Headers>,
    },
    /// A fresh relay credential.
    Relay {
        s: u32,
        #[serde(flatten)]
        relay: Relay,
    },
    /// The gateway ended the session.
    Closed {
        s: u32,
        code: Ending,
        message: String,
    },
    /// An operation was refused; the session stays open.
    Error {
        s: u32,
        code: String,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sid: Option<u32>,
    },
}

/// Where and how an agent registers its streams with Opengeni's relay.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Relay {
    pub url: String,
    pub token: String,
    pub expires_at_ms: u64,
}

impl std::fmt::Debug for Relay {
    /// Never shows the token.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Relay")
            .field("url", &self.url)
            .field("expires_at_ms", &self.expires_at_ms)
            .finish_non_exhaustive()
    }
}

/// Why a gateway did not open a session.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Refusal {
    InvalidTicket,
    StaleEpoch,
    UnknownAgent,
    Revoked,
    /// Another live instance holds the agent.
    Duplicate,
    /// Try again later.
    Unavailable,
    /// A code this host does not know, taken as final.
    #[serde(other)]
    Other,
}

impl Refusal {
    /// Whether opening again later may succeed without anything else
    /// changing.
    #[must_use]
    pub fn transient(self) -> bool {
        matches!(self, Self::Unavailable | Self::Duplicate)
    }
}

/// Why a gateway ended a session.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Ending {
    Revoked,
    /// A later owner epoch opened a session for the sandbox.
    Superseded,
    /// The gateway's claim on the agent's connection lapsed.
    Lost,
    /// A code this host does not know.
    #[serde(other)]
    Other,
}

/// A frame as one WebSocket message: the header, `\n`, the payload.
///
/// # Errors
///
/// When the header cannot be encoded, which a well-formed frame never
/// causes.
pub fn encode<F: Serialize>(frame: &F, payload: &[u8]) -> serde_json::Result<Vec<u8>> {
    let mut message = serde_json::to_vec(frame)?;
    message.reserve(1 + payload.len());
    message.push(b'\n');
    message.extend_from_slice(payload);
    Ok(message)
}

/// What is wrong with a received message.
#[derive(Debug, thiserror::Error)]
pub enum FrameError {
    #[error("a frame has no header end")]
    NoHeaderEnd,
    #[error("a frame's header is not valid: {0}")]
    Header(#[from] serde_json::Error),
    #[error("a `{0}` frame carries a payload")]
    UnexpectedPayload(&'static str),
}

/// Splits one WebSocket message into its header and payload.
///
/// # Errors
///
/// When the message has no `\n`, its header is not a frame `F`, or a frame
/// that carries none has a payload.
pub fn decode<'a, F: Deserialize<'a> + Carries>(
    message: &'a [u8],
) -> Result<(F, &'a [u8]), FrameError> {
    let end = message
        .iter()
        .position(|byte| *byte == b'\n')
        .ok_or(FrameError::NoHeaderEnd)?;
    let frame: F = serde_json::from_slice(&message[..end])?;
    let payload = &message[end + 1..];
    if !payload.is_empty() && !frame.carries_payload() {
        return Err(FrameError::UnexpectedPayload(frame.name()));
    }
    Ok((frame, payload))
}

/// Which frames carry a payload.
pub trait Carries {
    /// Whether this frame carries a payload.
    fn carries_payload(&self) -> bool;
    /// Its `t`.
    fn name(&self) -> &'static str;
}

impl Carries for HostFrame {
    fn carries_payload(&self) -> bool {
        matches!(self, Self::Pub { .. })
    }

    fn name(&self) -> &'static str {
        match self {
            Self::Open { .. } => "open",
            Self::Sub { .. } => "sub",
            Self::Unsub { .. } => "unsub",
            Self::Pub { .. } => "pub",
            Self::State { .. } => "state",
            Self::Close { .. } => "close",
        }
    }
}

impl Carries for GatewayFrame {
    fn carries_payload(&self) -> bool {
        matches!(self, Self::Msg { .. })
    }

    fn name(&self) -> &'static str {
        match self {
            Self::Hello { .. } => "hello",
            Self::Opened { .. } => "opened",
            Self::Refused { .. } => "refused",
            Self::Msg { .. } => "msg",
            Self::Relay { .. } => "relay",
            Self::Closed { .. } => "closed",
            Self::Error { .. } => "error",
        }
    }
}

/// How the host reaches a sandbox's agent: the gateway of the sandbox's
/// team and the fleet's ticket for this host and owner epoch.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentLink {
    /// The gateway's `wss://` (or, in tests, `ws://`) URL.
    pub gateway: String,
    /// The fleet's signed ticket.
    pub ticket: String,
}

impl std::fmt::Debug for AgentLink {
    /// Never shows the ticket.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AgentLink")
            .field("gateway", &self.gateway)
            .finish_non_exhaustive()
    }
}

/// The subject permissions of a session whose scope is `scope`, as the
/// NATS callout grants an agent: subscribe within `<scope>.>`, publish
/// within it or to a reply inbox (the gateway admits only the reply subject
/// of a request still waiting for this session's answer).
#[must_use]
pub fn may_subscribe(scope: &str, subject: &str) -> bool {
    within(scope, subject)
}

/// See [`may_subscribe`].
#[must_use]
pub fn may_publish(scope: &str, subject: &str) -> bool {
    within(scope, subject) || within("_INBOX", subject)
}

/// The longest subject or reply subject a gateway takes, in UTF-16 units
/// as it counts.
pub const MAX_SUBJECT: usize = 1024;
/// The longest queue group a gateway takes.
pub const MAX_QUEUE: usize = 256;
/// The most headers one message may carry through a gateway.
pub const MAX_HEADERS: usize = 64;
/// The longest header name a gateway takes.
pub const MAX_HEADER_NAME: usize = 256;
/// The longest header value a gateway takes.
pub const MAX_HEADER_VALUE: usize = 4096;
/// The longest JSON header of a frame a gateway takes, in bytes.
pub const MAX_FRAME_HEADER: usize = 64 * 1024;
/// The longest connection instance a gateway takes.
pub const MAX_CONNECTION: usize = 128;

/// Whether a gateway takes a subscription to `subject` in `queue`. A host
/// refuses one it would not, as a gateway that refuses a frame may end the
/// whole link (an older one does), and with it every sandbox's session.
///
/// # Errors
///
/// Why it would not.
pub fn subscription_fits(subject: &str, queue: Option<&str>) -> Result<(), &'static str> {
    if utf16_len(subject) > MAX_SUBJECT {
        return Err("the subject is too long");
    }
    if queue.is_some_and(|queue| utf16_len(queue) > MAX_QUEUE) {
        return Err("the queue group is too long");
    }
    Ok(())
}

/// Whether a gateway takes a publication's subject, reply and headers; see
/// [`subscription_fits`]. Its frame's JSON header is bounded as well.
///
/// # Errors
///
/// Why it would not.
pub fn publish_fits(
    subject: &str,
    reply: Option<&str>,
    headers: Option<&Headers>,
) -> Result<(), &'static str> {
    if utf16_len(subject) > MAX_SUBJECT {
        return Err("the subject is too long");
    }
    if reply.is_some_and(|reply| utf16_len(reply) > MAX_SUBJECT) {
        return Err("the reply subject is too long");
    }
    let headers = headers.map_or(&[][..], Vec::as_slice);
    if headers.len() > MAX_HEADERS {
        return Err("too many headers");
    }
    for (name, value) in headers {
        // The gateway refuses a name with any whitespace its pattern knows
        // (`\s`), which is Unicode's and U+FEFF.
        if name.is_empty()
            || utf16_len(name) > MAX_HEADER_NAME
            || name
                .chars()
                .any(|c| c == ':' || c == '\u{feff}' || c.is_whitespace())
        {
            return Err("a header name is not valid");
        }
        if utf16_len(value) > MAX_HEADER_VALUE || value.contains(['\r', '\n']) {
            return Err("a header value is not valid");
        }
    }
    // The fields that vary, as JSON, and room to spare for the rest.
    let header = 128
        + json_len(subject)
        + reply.map_or(0, json_len)
        + headers
            .iter()
            .map(|(name, value)| 4 + json_len(name) + json_len(value))
            .sum::<usize>();
    if header > MAX_FRAME_HEADER {
        return Err("the headers are too large");
    }
    Ok(())
}

/// Whether a gateway takes `instance` as a connection instance.
#[must_use]
pub fn connection_fits(instance: &str) -> bool {
    utf16_len(instance) <= MAX_CONNECTION
}

fn utf16_len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// The length of `text` as a JSON string, quotes included.
fn json_len(text: &str) -> usize {
    2 + text
        .bytes()
        .map(|byte| match byte {
            b'"' | b'\\' | b'\n' | b'\r' | b'\t' | 0x08 | 0x0c => 2,
            0..0x20 => 6,
            _ => 1,
        })
        .sum::<usize>()
}

/// Whether `subject` is a valid subject strictly below `prefix`, with no
/// wildcards in `prefix`'s part.
fn within(prefix: &str, subject: &str) -> bool {
    subject
        .strip_prefix(prefix)
        .and_then(|rest| rest.strip_prefix('.'))
        .is_some_and(|rest| {
            !rest.is_empty()
                && rest
                    .split('.')
                    .all(|token| !token.is_empty() && !token.contains([' ', '\t', '\r', '\n']))
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The bound on a `pub` frame's JSON header counts each field as the
    /// encoder writes it, so a frame the host lets through fits a gateway.
    #[test]
    fn a_publication_that_fits_has_a_frame_header_a_gateway_takes() {
        for text in [
            "",
            "plain",
            "q\"b\\s",
            "\u{1}\u{1f}\t\n\r\u{8}\u{c}",
            "ø€😀\u{7f}",
        ] {
            assert_eq!(json_len(text), serde_json::to_string(text).unwrap().len());
        }
        // The largest headers that fit, each escaped six times over.
        let value = "\u{1}".repeat(MAX_HEADER_VALUE);
        let mut headers: Headers = Vec::new();
        while publish_fits("_INBOX.x", None, Some(&headers)).is_ok() {
            headers.push((format!("N{}", headers.len()), value.clone()));
        }
        headers.pop();
        let frame = HostFrame::Pub {
            s: u32::MAX,
            subject: "_INBOX.x".into(),
            reply: None,
            headers: Some(headers),
        };
        let encoded = encode(&frame, b"payload").unwrap();
        let end = encoded.iter().position(|byte| *byte == b'\n').unwrap();
        assert!(end <= MAX_FRAME_HEADER, "{end}");
        assert!(end > MAX_FRAME_HEADER - MAX_HEADER_VALUE * 6, "{end}");
    }

    #[test]
    fn names_values_and_subjects_are_bounded_as_a_gateway_bounds_them() {
        let one = |name: &str, value: &str| vec![(name.to_owned(), value.to_owned())];
        assert!(publish_fits("a", Some("b"), Some(&one("Name", "a\u{b}b"))).is_ok());
        for name in [
            "",
            "a b",
            "a\tb",
            "a\u{b}b",
            "a\u{85}b",
            "a\u{a0}b",
            "a\u{feff}b",
            "a:b",
        ] {
            assert!(
                publish_fits("a", None, Some(&one(name, "v"))).is_err(),
                "{name:?}"
            );
        }
        for value in ["a\nb", "a\rb"] {
            assert!(
                publish_fits("a", None, Some(&one("N", value))).is_err(),
                "{value:?}"
            );
        }
        // Counted in UTF-16 units, as a gateway counts.
        assert!(publish_fits("a", None, Some(&one(&"😀".repeat(128), "v"))).is_ok());
        assert!(publish_fits("a", None, Some(&one(&"😀".repeat(129), "v"))).is_err());
        assert!(publish_fits(&"a".repeat(MAX_SUBJECT), None, None).is_ok());
        assert!(publish_fits(&"a".repeat(MAX_SUBJECT + 1), None, None).is_err());
        assert!(subscription_fits("a", Some(&"q".repeat(MAX_QUEUE))).is_ok());
        assert!(subscription_fits("a", Some(&"q".repeat(MAX_QUEUE + 1))).is_err());
        assert!(connection_fits(&"i".repeat(MAX_CONNECTION)));
        assert!(!connection_fits(&"i".repeat(MAX_CONNECTION + 1)));
    }

    #[test]
    fn a_state_frame_names_busy_only_while_the_host_is() {
        let frame = HostFrame::State {
            s: 1,
            state: Running::Asleep,
            busy: None,
        };
        let encoded = encode(&frame, &[]).unwrap();
        let text = String::from_utf8(encoded).unwrap();
        assert!(!text.contains("busy"), "{text}");
        let frame = HostFrame::State {
            s: 1,
            state: Running::Asleep,
            busy: Some(Busy::HandingOff),
        };
        let encoded = encode(&frame, &[]).unwrap();
        let text = String::from_utf8(encoded.clone()).unwrap();
        assert!(text.contains(r#""busy":"handing_off""#), "{text}");
        let (decoded, _): (HostFrame, _) = decode(&encoded).unwrap();
        assert_eq!(decoded, frame);
    }

    #[test]
    fn frames_round_trip_with_their_payload() {
        let frame = HostFrame::Pub {
            s: 3,
            subject: "agent.w.a.connection.c.events".into(),
            reply: None,
            headers: Some(vec![("Nats-Msg-Id".into(), "1".into())]),
        };
        let message = encode(&frame, b"\x00binary\n").unwrap();
        let (back, payload): (HostFrame, _) = decode(&message).unwrap();
        assert_eq!(back, frame);
        assert_eq!(payload, b"\x00binary\n");
        let header =
            std::str::from_utf8(&message[..message.iter().position(|b| *b == b'\n').unwrap()])
                .unwrap();
        assert_eq!(
            header,
            r#"{"t":"pub","s":3,"subject":"agent.w.a.connection.c.events","headers":[["Nats-Msg-Id","1"]]}"#
        );
    }

    #[test]
    fn gateway_frames_parse_as_the_protocol_writes_them() {
        let (frame, payload): (GatewayFrame, _) = decode(
            br#"{"t":"relay","s":1,"url":"wss://relay","token":"ogr_x","expires_at_ms":5}
"#,
        )
        .unwrap();
        assert_eq!(payload, b"");
        assert_eq!(
            frame,
            GatewayFrame::Relay {
                s: 1,
                relay: Relay {
                    url: "wss://relay".into(),
                    token: "ogr_x".into(),
                    expires_at_ms: 5
                }
            }
        );
        let (frame, _): (GatewayFrame, _) =
            decode(b"{\"t\":\"refused\",\"s\":2,\"code\":\"something_new\",\"message\":\"m\"}\n")
                .unwrap();
        assert!(matches!(
            frame,
            GatewayFrame::Refused {
                code: Refusal::Other,
                ..
            }
        ));
        assert!(!Refusal::Other.transient());
        assert!(Refusal::Unavailable.transient());
    }

    #[test]
    fn malformed_messages_are_refused() {
        assert!(matches!(
            decode::<HostFrame>(b"{\"t\":\"close\",\"s\":1}"),
            Err(FrameError::NoHeaderEnd)
        ));
        assert!(matches!(
            decode::<HostFrame>(b"{\"t\":\"close\",\"s\":1}\nx"),
            Err(FrameError::UnexpectedPayload("close"))
        ));
        assert!(matches!(
            decode::<HostFrame>(b"{\"t\":\"close\",\"s\":1,\"extra\":2}\n"),
            Err(FrameError::Header(_))
        ));
        assert!(matches!(
            decode::<GatewayFrame>(b"{\"t\":\"nope\"}\n"),
            Err(FrameError::Header(_))
        ));
    }

    #[test]
    fn permissions_match_the_callout() {
        let scope = "agent.w.a.connection.c";
        assert!(may_subscribe(scope, "agent.w.a.connection.c.rpc"));
        assert!(may_subscribe(scope, "agent.w.a.connection.c.replay.>"));
        assert!(!may_subscribe(scope, "agent.w.a.connection.c"));
        assert!(!may_subscribe(scope, "agent.w.a.connection.cx.rpc"));
        assert!(!may_subscribe(scope, "agent.w.a.connection.d.rpc"));
        assert!(!may_subscribe(scope, "_INBOX.abc"));
        assert!(!may_subscribe(scope, "agent.w.a.connection.c..rpc"));
        assert!(may_publish(scope, "_INBOX.abc.def"));
        assert!(may_publish(scope, "agent.w.a.connection.c.events"));
        assert!(!may_publish(scope, "agent.w.b.connection.c.events"));
        assert!(!may_publish(scope, "_INBOX"));
        assert!(!may_publish(scope, "agent.w.a.connection.c.a b"));
    }
}
