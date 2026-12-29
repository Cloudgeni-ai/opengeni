# The agent link: how Opengeni reaches the agent in a sandbox

[ADR 21](adr/0021-opengeni-runs-natively-its-agent-behind-the-hosts-link.md)
decides the design; this is the contract between its three parts:

- the **guest**: `compute-guest` and `opengeni-agent` in compute mode;
- the **host**: `compute-host`, which speaks NATS to its guests and keeps
  one link to each Opengeni deployment its sandboxes belong to;
- the **gateway**: Opengeni's endpoint for those links, which bridges each
  sandbox's session to Opengeni's NATS as the agent itself would.

```text
 opengeni-agent ──NATS──▶ 127.0.0.1:3958 ─vsock 58─▶ compute-host ══ link (WSS) ══▶ gateway ──NATS──▶ worker, API
   (in the guest,           (compute-guest            one session per sandbox,        (Opengeni API)
    no credential)           forwards)                 one link per host
```

Version 1. Every part rejects what it does not understand rather than
guessing.

## 1. What a create carries

Opengeni creates a sandbox with the native API (`POST /v1/sandboxes`,
`X-API-Key`):

```json
{
  "request_id": "a caller-chosen id, 1 to 128 of [A-Za-z0-9._:-]",
  "image": "opengeni-sandbox", "vcpus": 2, "memory_mib": 4096,
  "sleep": null, "metadata": {"opengeni.lease": "..."},
  "init": {
    "env_vars": {"KEY": "value"},
    "default_user": "root", "default_workdir": "/workspace",
    "agent": {
      "workspace_id": "the enrollment's workspace",
      "agent_id": "the enrollment's agent id",
      "workspace_root": "/workspace",
      "desktop": false
    }
  }
}
```

- `request_id` makes the create idempotent for the team: the same id with
  the same body, `init` included, answers the same sandbox, woken if it
  sleeps, and gives its guest the init again; with any other body,
  `409 request_mismatch`; after that sandbox was deleted, `410 request_gone`.
  A `504` or a lost answer is retried with the same id. The service forgets
  a request id seven days after its sandbox is deleted.
- The answer, `201` for the first create and for each replay, is the
  sandbox's view once its guest has kept the init. A create without a
  `request_id` whose init fails removes its sandbox; with one, its sandbox
  stays for the retry, which gives the init again. The view names the agent
  as `"agent": {"workspace": "...", "agent": "..."}`; it never shows the
  ticket.
- `init.agent` holds no secret. The relay's address and token come from the
  gateway (section 4).
- A sandbox with an `agent` needs its team to have a gateway in the fleet's
  configuration (section 4); otherwise the create is `400 invalid`.
  `workspace_id` and `agent_id` are 1 to 64 of `[A-Za-z0-9_-]`.
- Errors are `{"code": "...", "message": "..."}`:

  | Status | `code` | What to do |
  |---|---|---|
  | 400 | `invalid` | Fix the request. |
  | 401, 403 | `unauthorized`, `forbidden` | Fix the API key. |
  | 404 | `not_found` | It does not exist (or is already gone, for a delete). |
  | 409 | `busy` | Another operation holds it; retry. |
  | 409 | `request_mismatch` | Use a new `request_id`. |
  | 410 | `request_gone` | Its sandbox was deleted; use a new `request_id`. |
  | 502 | `host`, `init_failed` | The host or the guest refused; retry with the same id, or delete. |
  | 503 | `no_capacity`, `unavailable` | Retry later with the same id. |
  | 504 | `unknown_outcome` | Retry with the same id. |
  | 500 | `internal` | Retry with the same id. |
- `POST /v1/sandboxes/{id}/wake` wakes and, for a sandbox with no owner,
  places and adopts it; it answers `{"waited_us", "generation", "host"}`
  once it runs. `DELETE /v1/sandboxes/{id}` ends it; `404` means it is
  already gone.
- `POST /v1/sandboxes/{id}/sleep` with `{"level": "paused" | "compressed" |
  "saved" | "archived" | "remote"}` asks its host to put it at least that
  deep; the host answers at once and sleeps it in the background.
  `GET /v1/sandboxes/{id}/state` asks the host how it is now:
  `{"host", "level", "step", "generation"}`, where `step` names a step
  under way (`level` stays where it was until it finishes). A sandbox
  with no owner answers `{"host": null, "level": "remote"}`; one its host
  does not hold now, as during a move, answers `503 unavailable`.
  `generation` numbers the sandbox's execution on its owner: it rises at
  every boot there and stays through a pause, save and restore there. Each
  owner numbers afresh, so compare two only under the same `owner_epoch`
  (the sandbox's view, `GET /v1/sandboxes/{id}`): a new epoch is a new
  ownership period. A move keeps the programs; a recovery from the stored
  copy's files after a host loss ends them, and the adopting host raises
  the `programs_lost` alarm.
- `GET /v1/requests/{request_id}` answers the view of the sandbox that
  request made, `404 not_found` if no create named it, or `410 request_gone`
  once that sandbox was deleted, so a caller that crashed between a create
  and recording its answer can find the sandbox and delete it, without
  creating one.
- `GET /v1/sandboxes?key=value&...` lists the team's sandboxes whose
  `metadata` holds every pair given (all of them with none), each with its
  `created_ms`. A caller that tags its sandboxes, as Opengeni
  does with its gateway's address, finds every one it made, so it can
  delete those its own records no longer name.
- `POST /v1/sandboxes/{id}/grow-disk` with `{"disk_mib": n}` makes its
  disk at least `n` MiB long where it is, keeping its programs running,
  and answers its view (ADR 49). Asking for a length it has already is a
  no-op. `409 busy`, `503 no_capacity` and `503 unavailable` mean not
  now, with nothing moved: ask again later. Opengeni asks when its agent's
  heartbeat reports under 2 GiB free on the workspace file system.
- The API serves TLS when the control service is given a certificate
  (`--api-tls-cert`, `--api-tls-key`); a deployment that Opengeni reaches
  over a network it does not own must.

## 2. In the guest

- `compute-guest` keeps the init on the sandbox's disk before it answers,
  then, when it has an `agent` section and the image has
  `/usr/local/bin/opengeni-agent` (or the guest kept a copy of it before),
  writes `/run/compute/agent/link.json` (root only):

  ```json
  {"workspace_id": "...", "agent_id": "...", "workspace_root": "/workspace",
   "nats_url": "nats://127.0.0.1:3958"}
  ```

  and starts `opengeni-agent run --compute /run/compute/agent/link.json`
  (with `--virtual-desktop` when `desktop` is true). It restarts the agent
  after it exits, with back-off. The agent runs as root with the image's
  environment and then the sandbox's variables, plus
  `OPENGENI_CONFIG_DIR=/var/lib/opengeni/agent` unless those name another:
  the agent keeps its state on the sandbox's disk, outside the workspace
  that an image's `HOME` often is.
- A command in the sandbox runs as root and may move, remove or overwrite
  the agent's program or the device nodes in `/dev`, then end the agent.
  The guest copies the agent's program at boot to
  `/opengeni/kept/opengeni-agent` (a directory only root may enter). Once
  a minute it looks at the program the agent runs, and keeps it as the new
  copy once it has run a whole minute from the file still at the usual
  path, so a self-update the agent execs, and the program a reboot starts,
  is kept a minute or two later. Before each start it puts the copy back
  at the usual path when that holds no program, holds one that cannot be
  run (missing, not a program, not allowed, no interpreter; not for a lack
  of memory or processes), or holds one other than the copy that ended
  within ten seconds of starting three starts in a row (not counting ends
  by a signal, or the guest's own stop to restart the agent with new
  settings), and logs that it did. The copy is taken from the very file
  the agent ran (`/proc/<pid>/exe`). It
  recreates missing core nodes in `/dev` (`null`, `zero`, `full`,
  `random`, `urandom`, `tty`, the `ptmx`, `fd` and standard stream links,
  and the `pts` and `shm` mounts) before each start and every ten seconds,
  and it takes the link's random stream ids from `getrandom(2)`, which
  needs no device node.
- It listens on `127.0.0.1:3958` and forwards each connection to the host,
  vsock CID 2, port 58, as a resumable stream (section 3): Firecracker
  resets every vsock connection when it takes a snapshot, a checkpoint of
  a running VM included, and a restored VM has none, so the stream
  outlives the vsock connections under it and the agent's connection
  outlives sleep, wake and checkpoints on the same host. The port is not
  NATS's own 4222, so a NATS server the sandbox's user runs, as when
  developing Opengeni itself, keeps that port. It listens only once the
  sandbox runs an agent.
- An image without envd works too: the guest then answers notices and
  inits itself, and is ready at boot.
- The agent subscribes to `_compute.relay` and keeps the latest relay
  credential it receives there (section 3) in memory, for the streams it
  opens.
- When the host answers that it has no stream to go on with (the sandbox
  moved, was recovered on another host, or outlived its host agent), the
  guest sends the agent `SIGUSR1`, once for the connections it had, and
  then ends the agent's connection: the agent dials again at once rather
  than after its outage back-off. A restore alone sends nothing, since
  dropping a connection the host carries on would drop what was sent to
  it while the sandbox slept, the message that woke it among them.
- The agent registers activity as files `/run/compute/activity/<label>.<pid>`
  holding a decimal count; the guest adds the counts of files whose pid is
  alive to its answer to the host's `activity` question. The guest empties
  the directory when it boots. The agent's file, `agent.<pid>`, counts its
  running and waiting operations and its streams that carried traffic within
  the stream silence limit (600 s): anything a viewer sends, on any stream,
  and what the agent sends on terminal, browser and computer streams. Desktop
  frames do not count, since the agent captures them at a fixed rate whether
  or not anything changed; a browser controller that is merely running does
  not either, since each use of it is a message, which counts on the host.
- The agent registers the commands it runs the same way, as `agent.<pid>` in the
  `running` directory beside the activity directory (`/run/compute/running`): a
  decimal count of its running commands, quiet or not. The guest empties it
  when it boots and adds the live counts to its answer to the host's `running`
  question, `running <count>\n`. The host asks it only as it pauses the sandbox,
  to count sandboxes asleep with commands still running, whose processes end
  if the VM ends without its memory saved; it never keeps the sandbox awake.
  A guest of an earlier release, or one whose agent writes no such file (an
  agent of an earlier release), closes the connection without an answer, and
  the host then counts the sandbox's commands as unknown, holding nothing in
  its totals. The totals count only sandboxes whose VM would end without its
  memory saved: not one whose memory is saved, or whose rules or unwritten
  files keep it.
- The link file may also hold `activity_dir` and `stream_silence_secs`; the
  agent refuses any other field.

## 3. Host and guest

Each connection on a sandbox's vsock port 58 carries one stream of one of
the agent's connections (`compute-guest`'s `resume` module, the host's
`resume`):

- The guest opens it with one line, `resume <id> <received> <sent>\n`: a
  random 128-bit stream id in hex, and how many positions of the stream
  it has received and sent. The host answers `ok <received>\n`, what it
  has received, or `gone\n`. A new stream starts at `0 0`.
- Then both send frames, big-endian: `D` with an offset (u64), a length
  (u32, 1 to 64 KiB) and the bytes; `A` acknowledging a count (u64) the
  receiver handed on; `E` ending a direction at an offset (u64), which
  takes one position, as TCP counts a FIN; and `X`, giving the whole
  stream up.
- Each side keeps what it sent until it is acknowledged, at most 1 MiB,
  and stops reading its own side past that. When the connection under a
  stream ends, the guest connects again with its counts and each side
  sends what the other lacks.
- The host answers `gone` to a stream it does not know, unless it is new,
  and to counts it cannot put together with its own: a guest restored
  from an older checkpoint, say. The guest then ends the agent's
  connection. A stream ends once both directions ended and were
  acknowledged, or when the guest gives up reconnecting (about 30 s of its
  own running time). The host ends a stream no connection carried again
  within 10 s after another stream of the sandbox was taken up, every
  stream when it boots the sandbox afresh (the new guest holds none of
  them, so no command is sent into one), and every stream when it stops
  listening for the sandbox; it holds at most 64.

Inside the stream, the host answers as a NATS server would, for the subset
the agent's client uses:

- It sends `INFO` first, with `headers: true`, `auth_required: false`,
  `proto: 1` and the gateway's `max_payload`.
- It reads `CONNECT`; `name` must be `opengeni-agent/connection/<instance>`.
  The instance is the agent process's connection instance id.
- An agent may hold several connections at once under its instance, each
  with subscriptions of its own, as a server allows: Opengeni's agent opens
  a control connection, which subscribes, and a bulk one, which only
  publishes. They share the sandbox's one session. A connection under
  another instance is another agent process: the host ends the old
  instance's session and all its connections.
- `PING` gets `PONG`. `SUB`, `UNSUB`, `PUB` and `HPUB` map onto the
  sandbox's session (section 5); messages come back as `MSG` or `HMSG`. With
  `verbose`, each accepted operation gets `+OK`.
- A subject outside the session's permissions gets
  `-ERR 'Permissions Violation for Publish to "<subject>"'` (or `Subscription`),
  as from a real server, and the connection stays open.
- What a gateway would not take is refused the same way, for that one
  operation, with `-ERR 'Invalid Publish: <why>'` (or `Subscription`): a
  subject or reply over 1024 characters, a queue group over 256, more than
  64 headers, a header name that is empty, over 256 characters or holds
  whitespace or `:`, a value over 4096 characters or with `\r` or `\n`, or
  headers whose frame header would pass 64 KiB. A connection instance over
  128 characters is refused at `CONNECT`. Forwarded, any of these could
  make an older gateway end the whole link, and every sandbox's session on
  the host with it.
- `_compute.relay` is the host's own subject: a subscription to it never
  reaches the gateway. The host sends the session's relay credential on it,
  as a `MSG` whose payload is `{"url": "...", "token": "...", "expires_at_ms": ...}`,
  as soon as both the subscription and a credential exist, and again for
  each fresh credential. A fresh credential neither wakes a sleeping
  sandbox nor counts as activity: the host keeps it, and a sandbox that
  slept through it receives it once it runs again, on its existing
  subscription or when its agent subscribes again.

## 4. The link

- The host dials `GET <gateway>` as a WebSocket over TLS, with
  `Authorization: Bearer <host token>` and the subprotocol
  `opengeni.agent-link.v1`. A team's gateway URL is the control service's
  configuration (`--team-link <team>=wss://...`, with the signing key in
  `--link-key` and keys being retired in `--link-previous-key`), never part
  of a create.
- Each WebSocket binary message is one frame: a JSON header, one `\n`
  byte, then the payload bytes (empty unless the frame carries a message).
  Text messages are a protocol error.
- Either side pings every 20 seconds and closes a link silent for 60.
- The host dials again with full-jitter back-off from 100 ms to 10 s, and
  on each new link opens its sessions again.

### Tokens

Both are JWTs (`alg` `EdDSA`, `typ` `JWT`, `kid` naming the key) signed by
the control service. Opengeni reads the keys, and its own team, from
`GET /v1/link/keys` with its API key:
`{"team": "...", "keys": [{"kty": "OKP", "crv": "Ed25519", "kid": "...", "x": "<base64url>"}]}`,
cached five minutes and read again for an unknown `kid`.

- **Host token**, valid for an hour, which the host asks the fleet for over
  its mutual-TLS host API, `POST /v1/hosts/link-tokens` with
  `{"name": "<host name>", "gateways": ["wss://..."]}`, answering
  `{"tokens": [{"gateway", "token", "expires_at_ms"}]}` in the same order,
  and asks for again when a third of its life is left:
  `{"typ": "compute-host", "iss", "aud": "<gateway URL>", "sub": "<host name>", "iat", "exp"}`.
  The fleet signs only for the name in the host's client certificate and
  only for gateways its teams name; anything else is `403`.
- **Sandbox ticket**, given to the host with each create or adopt, valid
  for that owner epoch. It has no time in it, so the same placement always
  gives the same ticket and a retried create stays identical:
  `{"typ": "compute-sandbox", "iss", "aud", "sub": "<sandbox id>", "host": "<host name>",
  "epoch": 3, "team", "workspace": "<workspace id>", "agent": "<agent id>"}`.
  Each hand-off and each adopt raises the epoch, so a move from one host to
  another gives the new host a ticket two epochs on. Deleting the sandbox
  revokes its enrollment, which ends what the ticket allows.

The gateway accepts a link only for a valid host token whose `aud` is its
own URL, allowing 60 seconds of clock skew.

### Frames, host to gateway

| `t` | Fields | Meaning |
|---|---|---|
| `open` | `s`, `sandbox`, `ticket`, `connection` | Open session `s` (a number the host never reuses on this link) for a sandbox, with its ticket and the agent's connection instance. |
| `sub` | `s`, `sid`, `subject`, `queue`? | Subscribe; `sid` is the host's, stable for the session. |
| `unsub` | `s`, `sid` | Unsubscribe. |
| `pub` | `s`, `subject`, `reply`?, `headers`? | Publish the payload. `headers` is a list of `[name, value]`. |
| `state` | `s`, `state`, `busy`? | `awake` (its VM runs) or `asleep` (any sleep level). Sent when it changes, once per change however many levels a sleep passes through, and again when a session opens. For showing the sandbox's state and counting its awake time; it decides nothing about delivery. `busy` is `handing_off` while its host hands it off, which may refuse wakes for up to two minutes (ADR 33), and is omitted otherwise; a frame is sent when it changes too. A gateway reads a `busy` it does not know as none. |
| `close` | `s` | End the session: the sandbox left this host or its agent process changed. |

### Frames, gateway to host

| `t` | Fields | Meaning |
|---|---|---|
| `hello` | `version`, `max_payload` | First frame on a link. |
| `opened` | `s`, `scope`, `relay` | The session is open; `scope` is `agent.<workspace>.<agent>.connection.<instance>`; `relay` is `{url, token, expires_at_ms}`. |
| `refused` | `s`, `code`, `message` | Not opened: `invalid_ticket`, `stale_epoch`, `unknown_agent`, `revoked`, `duplicate` (another live instance holds the agent) or `unavailable` (try again later). |
| `msg` | `s`, `sid`, `subject`, `reply`?, `headers`? | A message for a subscription, with the payload. |
| `relay` | `s`, `url`, `token`, `expires_at_ms` | A fresh relay credential, sent before the last one expires. |
| `closed` | `s`, `code`, `message` | The gateway ended the session: `revoked`, `superseded` (a later epoch opened) or `lost` (its claim lapsed). |
| `error` | `s`, `code`, `message`, `sid`? | An operation was refused (`permission`, `too_large`, or `invalid`: its fields are out of bounds); the session stays open. |

Until `opened`, the host keeps what the guest sends for the session.

A frame the gateway cannot read ends the link. An `open`, `sub`, `unsub` or
`pub` with a valid `s` but another field out of bounds, or a header over
64 KiB, is refused for that session alone instead: `refused` with
`invalid_ticket` for an `open`, `error` with `invalid` for the rest. Its
guest's agent reaches those fields, and the link carries every sandbox's
session on the host. A host refuses such operations before they reach the
link (section 3), so this matters for older hosts.

## 5. Sessions

- **Permissions.** As the NATS callout grants an agent: subscribe within
  `<scope>.>`; publish within `<scope>.>`, or to the reply subject of a
  request delivered to it, once. The gateway enforces them (it tracks the
  unanswered requests); the host checks their shape too, to answer the
  guest at once.
- **Opening.** The gateway checks the ticket (signature, `typ`, `aud`,
  `host` equal to the link's host, `team` equal to Opengeni's), finds the
  active enrollment of kind `sandbox` for `workspace` and `agent`, checks the
  epoch against the highest it recorded for that agent (lower: `stale_epoch`;
  higher: record it and end any other session for the agent), and claims the
  connection instance as the callout does. It then subscribes for the
  session through its own NATS connection.
- **Liveness.** While a session is open the gateway renews the claim's
  lease, every five seconds, whether or not the sandbox runs; a renewal that
  finds a later epoch or another instance ends the session with `closed`.
- **Sleep.** The host keeps a session open while its sandbox sleeps, as
  long as its agent process can come back: its VM is paused, or a copy of
  its memory is kept to resume it. A request, a `msg` with a `reply`, for
  a sandbox that is not running wakes
  it; any other `msg` (an acknowledgement, a receipt) reaches the agent
  whenever it next runs and never wakes it. The agent's connection
  outlives sleep (section 3), so a message for a subscription it holds is
  sent on it at once and reaches the agent when the woken guest takes its
  stream up again. A message for a subscription no connection holds waits,
  in order, until the agent has subscribed again to the subject, for up to
  120 s; if the sandbox does not come back by then they are dropped, and
  Opengeni's request times out. A guest that reconnects with the same
  instance takes up the same session and subscriptions; with another
  instance, the host closes the old session and opens a new one. When one
  of an agent's connections ends while others stay, its subscriptions wait
  the same grace period for a connection to take them up, then end.
- **Records.** The host keeps each sandbox's instance and subscriptions in
  its record, and opens those sessions again when it starts or its link comes
  back, before any guest runs. It writes the record after each change and
  again when the sandbox falls asleep, synced to disk and replaced at once,
  and tries a failed write again until it succeeds. A host that stops
  between a change and its write loses only that change: a running agent
  subscribes again as it reconnects, and for a sleeping one a request on
  the lost subscription gets "no responders" (section 6), whose sender
  wakes it through the fleet.
- **Ending.** The host closes a session when it hands off or removes the
  sandbox, and when the sandbox's VM ends with no memory kept: that agent
  process is gone for good, and the next boot starts another, so nothing
  may wait for it or be sent to it meanwhile. The sandbox then has no
  session until its next agent connects (section 6 says how a sender
  reaches it). Revoking the enrollment, when the sandbox is deleted, makes
  the gateway end it with `revoked`.
- **One session cannot end its link.** The gateway answers each session
  apart from the others. A session's `sub`, `unsub` and `pub` are applied
  as they arrive; opens and closes take turns across sandboxes, one at a
  time per link, and at most 4 opens wait for each sandbox (one more is
  refused `unavailable`). What arrives for a session still opening waits
  for it, up to 1024 frames and 4 MiB (and 64 MiB and 4096 waiting opens
  for the link); past that the session is ended `lost` as soon as it opens
  (a `closed` may then come without its `opened`). When the host reads more slowly than the
  gateway sends, each session's messages and errors wait in its own queue
  and the queues take turns by bytes, each up to 16 MiB (or twice the
  largest frame, if more), 64 MiB for the link and 256 MiB for all of a
  gateway's links; a session past its share, or the one with the most
  queued when a link or the gateway is full, is ended `lost` and the link
  stays up. The host opens it again; a sandbox whose sessions keep
  exceeding their share (or more than half of it, when ended for a full
  link or gateway) is refused `unavailable` for longer each time (from 1 s,
  up to 30 s).
- **Fan-out is bounded.** A session's subscriptions to the same subject
  share one NATS subscription, which the gateway fans out to each, up to
  16 of them; a session holds at most 16 wildcard or queue-group
  subscriptions (a queue group's members keep one each, so a message still
  reaches one of them). One more is answered `error` `too_large`. So NATS
  sends the gateway at most 17 copies of any message for one session, and
  the gateway sends its host at most 32.

What the host does, exactly (`compute-link`, its `core` module):

- **Connected means reachable.** A guest connection gets `INFO` only once
  its gateway's link is up, and the `PONG` for the agent's first `PING`
  only once its session is open, so a client that counts itself connected
  is reachable end to end. What the agent sends before that waits, in
  order, up to 4 MiB, each operation counted as the bytes it holds plus 64;
  beyond it the connection ends with `Slow Consumer`.
- **What a guest can make the host keep is bounded,** as a NATS server
  bounds a client, so one sandbox cannot grow its host's memory:
  - at most 16 connections at once; one more gets
    `-ERR 'maximum connections exceeded'` and is closed;
  - at most 1024 subscriptions for the session and for each connection;
    one more gets `-ERR 'Maximum Subscriptions Exceeded'`, and the
    connection stays open;
  - a payload larger than `INFO`'s `max_payload` is refused before it is
    read;
  - at most 4 MiB of a connection's operations in flight to the gateway:
    past that the host stops reading the connection until the link has
    written them, so a guest that sends faster than its gateway takes is
    slowed by its own socket;
  - at most 64 MiB waiting to be written to a connection: a guest that does
    not read its socket ends as a slow consumer, as with a NATS server.
  - at most 1024 messages and 16 MiB waiting for a sandbox's agent to
    subscribe again, each counted as the bytes it holds plus 64: one more
    is dropped, as a NATS server drops a message for a slow consumer, and
    its sender's request times out.

  Opengeni's agent holds two connections and a handful of subscriptions.
  The host's own record of a session is written by one writer that keeps
  only the latest for each sandbox; a host agent that stops waits for it,
  so the next one reads the latest record and is never overwritten.
- **A link that goes ends its guests' connections,** as a NATS server that
  goes would, so each agent reconnects to a session that opens again on the
  next link. The host dials again with full-jitter back-off from 100 ms to
  10 s, back to the shortest after a link that stayed up 30 s.
- **A link's reads and writes do not wait for each other.** A write that
  takes longer than the link may be silent (60 s) ends the link, and so does
  a gateway silent that long, whatever is being written. What the gateway
  sends is read while up to 16 MiB of it waits for the host.
- **Messages wait for 120 s.** A message for a subscription no connection
  holds waits that long for the agent to subscribe again.
- **Only requests wake.** A message with a reply subject wakes its
  sandbox: at once if the host last said it sleeps, and otherwise at most
  once every 250 ms. The agent owes it an answer until it publishes on
  that reply subject, or for 120 s, and a sandbox that falls asleep owing
  one is woken again at once (so a request sent on a connection whose VM
  was just paused or saved reaches the agent once that wake resumes it, on
  the same stream). A message with no reply subject, such as Opengeni's
  acknowledgement of a frame or an event the agent sent, never wakes a
  sandbox, so an explicit sleep lasts until someone asks the agent for
  something. Requests count as activity; other messages, and what the
  agent sends, do not. The host bounds the requests a sandbox may owe
  answers to at once (1024); one past that still wakes it, but is not
  woken for again.
- **A no-wake request never wakes.** A request with the `Opengeni-No-Wake`
  header (any value) is housekeeping that an exchange the agent starts
  later does anyway, such as Opengeni's release of a command's kept output.
  It never wakes its sandbox, does not count as activity, and never waits:
  the host delivers it only while it says the sandbox runs and the agent
  holds the subscription. Otherwise the host answers it itself at once,
  with an empty reply marked `Opengeni-Agent-Unanswered: asleep` (the
  sandbox does not run) or `away` (the agent does not hold the
  subscription), and the agent never gets it. When the sandbox goes to
  sleep before the agent answers one it got, the host answers it `asleep`
  then instead of waking the sandbox, and the agent may still act on it
  when it next runs. Past 1024 such requests unanswered at once, one more
  is answered `busy`. The host drops that header from what an agent
  publishes, so only the host says it.
- **A request may ask to be told when its host is full.** A request with
  the `Opengeni-Answer-If-Full` header (any value) wakes its sandbox like
  any other, but while the host does not say the sandbox runs, it waits on
  the host instead of in the sleeping guest's stream (later messages for
  the same subscription wait behind it, so their order holds). When the
  sandbox runs, they go on in order. When the host has no memory or disk
  to wake the sandbox, it answers each such request at once with an empty
  reply marked `Opengeni-Agent-Unanswered: full` and drops it, so the
  agent never gets it; what waited behind it goes on. A wake short only of
  processor time is held and goes through here once other sandboxes
  sleep, so its requests wait for it. One that waited its 120 s limit
  without the sandbox running is answered `full` too. A no-wake request
  that also has the header stays a no-wake request. A request without it
  is held as before, and an older host ignores it (ADR 46).
- **Subscriptions not taken up within 10 s end.** After the agent
  reconnects, the host unsubscribes those it did not subscribe to again;
  after one of its connections ends while others stay, those it held end
  10 s after it ended, each counted from its own connection's end.
- **Refusals.** `duplicate` and `unavailable` are retried with jittered
  back-off from 1 s doubling to 30 s; any other refusal, and `closed` with
  `revoked` or `superseded`, shuts the agent out until the fleet gives the
  sandbox a new ticket. `closed` with `lost` opens the session again.
- **The host token is checked when a link opens.** A token that expires
  later does not end the link; the host fetches a fresh one when less than
  a third of its life is left and presents it on its next dial.
- **A host that hangs up** sends every frame it queued before its `close`.

## 6. When no one answers

A message to an agent whose sandbox has no session (its host was lost, it
was handed off and not yet adopted, or its VM ended with no memory kept)
gets "no responders", and the agent's connection no longer resolves.
Opengeni's compute backend then calls `POST /v1/sandboxes/{id}/wake`,
and retries the request under its replay identity until the agent answers
or the request's deadline passes; an operation whose agent came back on
another connection is admitted again on that one.

A request answered `full` takes the same path: it never reached the agent,
so Opengeni calls wake, which moves the sandbox to a host with room
(ADR 38), and sends the same delivery again, waiting longer between
resends a host keeps answering `full` (up to 2 s). Opengeni asks for that
answer on every request it would wake and resend this way: a compute
sandbox's, and, where compute is configured, a Connected Machine's
command stop and query (no host answers those `full`). A `full` answer
to a delivery the transport had already sent once before (after a
reconnect) does not speak for that earlier copy, so its outcome stays
unknown.

A no-wake request is never retried that way. "No responders", the host's
`Opengeni-Agent-Unanswered` reply and a timeout all mean the same to its
sender: the agent has not answered, and the exchange the agent starts when
it next connects does the work. Its sender never calls wake for it.
