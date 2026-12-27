# Retained publication receipts

This is the published `async-nats` 0.46.0 crate, from upstream revision
`49d9e80bd8bc14aa4505599fd6e7e8f6b493ee53` (`async-nats` directory).
The original crate archive SHA256 is
`df5af9ebfb0a14481d3eaf6101e6391261e4f30d25b26a7635ade8a39482ded0`.
Its source copyright headers remain intact. `LICENSE` contains the Apache 2.0
license from that exact upstream revision. The declared Rust 1.79 requirement
remains compatible with the agent workspace's Rust 1.82 minimum.

The upstream generated `cargotree` and `lcov.info` diagnostics are omitted.
Neither is a source or test input. Random digest fixtures remain byte-identical
so their upstream object-store integrity expectations are preserved.

The local changes are confined to four source files and synthetic tests:

- `connection.rs` treats every nonempty internal write buffer as pending work,
  including a first write that returns `Pending` before any bytes are accepted.
- `client.rs` adds `publish_with_flush`, preserving ordinary subject and payload
  validation. Its command carries the publication and settlement receipt together.
- `lib.rs` attaches the receipt when that command enters its actual connection.
  Success requires empty internal buffers and a successful flush on that stream.
  Leaving the connection processor fails attached receipts before reconnecting,
  including cancellation, panic and closure. A replacement socket cannot redeem
  an old receipt. Commands not yet handled have not been dispatched and retain
  the client's ordinary queue behavior.
- `connection.rs` also splits what it writes to a websocket into messages of at
  most 16 KiB. The websocket stream accepts a message whole, so `out_bytes`
  counted a large reply as sent long before it left, and a slow link looked
  idle. NATS reads the messages as one byte stream, so where they split has no
  meaning.
- `connector.rs` makes a `ws://` or `wss://` attempt dial the resolved socket
  address the connector is trying. The websocket client otherwise resolves the
  host again and always dials its first answer, so an unreachable first address
  failed every attempt and later addresses were never tried. TLS and the HTTP
  upgrade still use the host name. Its test dials a host that cannot resolve.
  When every address fails, it also reports a refused certificate rather than
  what a later address failed on. Upstream reports the last error, so a name
  with a second address where nothing listens hid the certificate error.
- `flush_custody_tests.rs` exercises the actual handler and client with paused
  sequential and vectored streams, cancellation, validation, and a real TCP
  replacement connection after a partial write.

This confirms transport settlement, not server processing or consumer storage.
Receipt failure remains an unknown publication outcome; it does not authorize
replaying the publication. Ordinary queued publication stays unchanged.

`client.rs` and `lib.rs` also add `Client::round_trip`, a PING that settles on
the server's PONG. The server answers PINGs in order, after handling what the
connection sent before each one, so this confirms the server processed what
that connection carried, which `flush` does not. It confirms subscriptions,
which a reconnect replays, but earlier publications only when no reconnect
came in between: a publication lost with the old connection is not replayed,
and the new connection still answers. `Client::publish_round_trip` covers a
publication: its PUB and PING enter the connection in one command, so a
reconnect fails the receipt instead. The handler queues one
entry per PING in flight (keepalive, drain and round trip) and settles the
front one on each PONG. Round-trip PINGs don't count toward the keepalive's
missed-PONG limit. Like publication receipts, a waiting round trip fails when
its connection ends; a replacement connection cannot answer it. Its tests in
`flush_custody_tests.rs` use real TCP fixtures that hold back the PONG or
drop the connection that carried the PUB.

`lib.rs` also changes `Subscriber::drain` to end the subscription on the
server's PONG behind its UNSUB. Upstream removes it as soon as the UNSUB is
written, so a message the server had already sent was discarded on arrival, and
a planned socket swap lost that request. When the connection ends during a
drain the subscription ends too, rather than being subscribed again on the
replacement. Draining the whole client is unchanged. Its tests in
`flush_custody_tests.rs` hold back the PONG and close the socket.

A separate local change in `tls.rs` returns a caller-provided `ClientConfig`
before anything else. Upstream reads the platform's trust store first and then
discards what it read. On macOS that read can block the async worker for many
seconds and then fail transiently, which turned a scheduled credential rotation
into a reconnect outage of a minute or more. The agent always provides a
configuration: `opengeni-agent-tls` holds the roots all its connections trust
and when they are read.

`Cargo.toml` (and `Cargo.toml.orig`) require `rustls-webpki` 0.103.13 instead
of 0.102, as upstream did in 0.47.0 (nats-io/nats.rs#1550), so no build carries
the unmaintained 0.102 line and its open advisories. The crate uses it only to
parse trust anchors; the feature that selects aws-lc-rs is named `aws-lc-rs` in
0.103. Because 0.103 no longer re-exports `types`, `tls.rs` and `connector.rs`
take `CertificateDer`, `PrivateKeyDer` and `ServerName` from
`crate::rustls::pki_types`, exactly as upstream 0.47.0 does. They are the same
`rustls-pki-types` types, so behavior is unchanged.

The package is excluded from the workspace's member set. Native CI runs its
focused library tests explicitly; unrelated upstream server integration tests
are not part of the agent suite. Remove this vendored copy when an upstream
release compatible with the supported Rust minimum provides these guarantees.

`scripts/check-public-repo-hygiene.ts` pins the exact size and hash of
`lib.rs`. Renew that pin with every change to the file, including an upgrade.
