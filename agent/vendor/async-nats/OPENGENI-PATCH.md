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

A separate local change in `tls.rs` reads the platform trust store on the
blocking pool and keeps its first successful result for the process, instead
of reading it on the async worker for every dial. On macOS that read can block
for many seconds and then fail transiently, which turned a scheduled credential
rotation into a reconnect outage of a minute or more. A failed read is not
kept, so the next dial reads again. A caller-provided `ClientConfig` no longer
triggers a platform read it then discards. Its tests are named
`platform_certs_tests`.

`tls.rs` also trusts the bundled Mozilla roots (`webpki-roots`) together with
the platform's when the caller names no roots. Upstream trusts the platform's
alone, and Windows adds many public roots to its store only when its own
verifier first meets them, so on a new installation a public server could be
refused with `UnknownIssuer` until something else fetched its root. A root that
is only in the platform's store, such as a company's, still counts. If the
store can't be read, the dial uses the bundled roots alone. When a dial is
refused with `UnknownIssuer`, or with a signature error because a root was
renewed under the same name, `connector.rs` has the store read again in the background,
one read at a time, so a root added since is used by a later dial without a
restart. Certificates are verified exactly as before.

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
