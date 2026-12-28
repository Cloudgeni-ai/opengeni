# 19. An E2B-compatible front door and our own guest init

Status: Accepted, 2026-10-17

## Context

Clients built for E2B, its SDKs and Opengeni's e2b backend among them,
expect two surfaces: a REST API for sandbox lifecycle, and envd, a daemon
in every sandbox that answers Connect RPC for processes and files and HTTP
for file transfer. Speaking both lets those clients use Opengeni compute
unchanged, and lets us compare it with E2B using the same client code. A
sandbox image should be any OCI image, from any registry, with or without
an init system of its own.

## Decision

- **`compute-control` serves the E2B API that clients use**: create from a
  template (environment, metadata, timeout and what happens at it, internet
  access, public traffic), get, list (by metadata and state), kill, pause,
  resume and connect, set timeout, and listing templates. API keys are sent
  as `X-API-Key`. A sandbox's id is our 32-hex-digit id. The baseline is
  pinned: the E2B JS SDK 2.56.0, which uses `/v2/sandboxes` and
  `/v2/sandboxes/{id}/connect`, sends `autoPause`, and reads `envdVersion`,
  `domain` and the access tokens from the answers, and envd from a pinned
  commit of E2B's runtime. A conformance suite runs that SDK unchanged:
  lifecycle, streaming commands, PTYs and signed file transfer. It also
  runs the E2B client Opengeni's e2b backend uses, built with that
  backend's options, and SPACE's E2B-style smoke scenarios, all through
  the front door.
- **What a create may not ask for is refused, not ignored**: MCP, IAM,
  volume mounts, `allow_internet_access: false`, egress rules or an egress
  proxy, `maskRequestHost`, and `autoPauseMemory: false`. A create asking
  for any of them gets a 400 naming them. `autoResume` needs `autoPause`.
- **E2B's lifecycle words map onto our sleep, with explicit states.** A
  sandbox E2B calls running that pauses at its timeout sleeps whenever
  idle like any other, and any request or port traffic wakes it; that is
  our own business and not visible through the API. One killed at its
  timeout runs until then and never sleeps, as on E2B: only a request or
  traffic from outside wakes a sleeping sandbox, never anything it does on
  its own (a timer, a connection it opened), so sleeping would stop work it
  drives itself, such as a CI runner's job, for good. Its timeout bounds
  what it costs. E2B's pause, and its timeout, are different:
  the service records them as lifecycle states (`pausing`, `paused`,
  `killing`), which traffic does not cancel. Pausing ends every command and
  PTY stream, saves to at least Saved, and is complete only when the host
  confirms the save; until then the sandbox is `pausing` and refuses new
  work. A paused sandbox wakes on resume or connect, and on traffic only
  if it was created with auto-resume; otherwise traffic gets E2B's answer
  for a paused sandbox. At its timeout a sandbox is killed, or with
  `onTimeout: pause` paused the same way. Only a sandbox that pauses at
  its timeout is checkpointed to object storage while it runs. One killed
  at its timeout is never resumed, so a checkpoint would only stop its
  programs for nothing; a host that loses it loses it, as on E2B.
- **The pause and the timeout are durable.** The service writes the
  lifecycle state first (`pausing`, `killing`), then acts, then writes the
  end state. A sweeper in every replica finishes a pause or kill that a
  crash cut short, and applies timeouts, so the state a client was given
  is the state it will find. Each transition the sweeper begins is
  conditional on the version of the record it read, so a timeout moved
  meanwhile wins. Each round reads every due record, a page at a time,
  so records it cannot finish yet never hold up later ones. Pausing asks
  the owner host to sleep the
  sandbox to Saved and waits for the host to report it there; an idle
  sleep, which the host may undo on any request, is something else and
  never shows through the API.
- **A resume carries the token the sandbox kept.** After a restore the
  guest gives envd its `/init` again with the access token recorded at
  create, so envd still refuses requests without it. A clone from a
  template gets its own token at create instead.
- **An open stream counts as someone connected.** The SDK and envd keep
  command and PTY streams alive with a heartbeat every 50 s, so a sandbox
  with such a stream open stays awake, as our sleep model already says of
  people or apps connected, until the stream ends or its E2B timeout
  passes. That is E2B's own behaviour too: its sandboxes run until their
  timeout. A command started in the background with no stream left open
  does not hold it awake. Tests check both. The front door holds the
  sandbox through a host hold with a 45 s time to live, renewed every
  15 s while any stream is open and released 2 s after the last one ends.
  Each replica keeps its own hold; a pause ends each replica's streams
  and its hold as that replica's sweeper sees it, and asks the host again
  until the save is done.
  Heartbeats move nothing: not the E2B timeout, which only connect and
  set-timeout move, and not the hold, which only open streams keep.
- **Traffic reaches the guest through the owner host's `connect`.** A
  request names its sandbox and port by host name (`<port>-<id>.<domain>`)
  or by the `E2b-Sandbox-Id` and `E2b-Sandbox-Port` headers. The front door
  routes each HTTP request, keeping a small pool of streams per sandbox and
  port. A kept stream is open on the host, so it holds the sandbox awake
  like any open stream; streams are kept only 2 s, then closed. envd's
  port takes the sandbox's access token, or a file URL signed with it; a
  sandbox created without public traffic needs its traffic token on user
  ports. The front door checks either before anything else, auto-resume
  included, and envd checks its own again. A health check and a browser's
  preflight need no token on envd's port: the front door answers them from
  the record, so they do not wake a sandbox. A pause or kill ends every
  stream through the front door. A connect to the guest, or a
  stream hold, may wake a sandbox that another replica paused meanwhile.
  So however it ends (opened, refused, failed, or abandoned), the front
  door reads the lifecycle again: a request is forwarded only if the
  sandbox still runs, and a sandbox paused meanwhile is recorded as
  pausing again, which any replica's sweeper then finishes. A pause
  records `Paused` only if the record is unchanged since the host reported
  the save, and pause work stops once the record no longer asks for it.
- **Paused sandboxes' hosts are checked regularly.** A call that may
  wake a sandbox (a connect, a hold, a resume's wake) starts only while
  the record says running, but nothing bounds when it reaches the host: a
  retry, a slow network or a host that was cut off for a while can deliver
  it after a pause completed, from a replica that has stopped since. So
  the record alone is not trusted. Every replica checks the paused
  sandboxes' hosts, apart from its sweeper so neither holds up the other.
  A check starts every minute, or as soon as the previous one ends if it
  took longer. It reads the paused records 256 at a time, reads each one's
  fleet row (16 at once), and asks each owner host once per page how deep
  its sandboxes sleep, all hosts at once, each with up to 3 s to connect
  and 10 s to answer. A sandbox found
  awake is recorded as pausing again, conditional on the record read
  before its host was asked, so a resume meanwhile wins; the sweeper then
  saves it like any other pause. So a paused sandbox woken this way is
  found within about a minute plus the length of a check, and runs until
  its save is done. Nothing is written while hosts and records agree. The
  read after each call above repairs the usual case at once.
- **TLS: either the front door or a terminator in front.** The SDK uses
  HTTPS for the API and for `<port>-<id>.<domain>`. With `--e2b-tls-cert`
  and `--e2b-tls-key` the front door serves HTTPS itself, with one
  certificate for the API's name and `*.<domain>`. Without them it speaks
  plain HTTP, for a load balancer that terminates TLS with that
  certificate. Clients that cannot use a wildcard name can send every
  request to one address with the `E2b-Sandbox-Id` and `E2b-Sandbox-Port`
  headers (the SDK's `E2B_SANDBOX_URL`).
- **Inside the guest, envd from E2B's runtime** (Apache-2.0, built from a
  pinned commit) answers on TCP port 49983, so the protocol is E2B's own,
  not our copy of it.
- **Our own init, `compute-guest`, is PID 1.** A static binary added to
  every image: it mounts the basics, sets up the network from the kernel
  command line, applies restore notices (time, random seed, identity),
  opens the readiness port templates wait for, starts envd, connects
  vsock streams to TCP ports in the guest (so `connect` reaches envd and
  any program listening, on localhost too), reaps orphans and shuts down
  cleanly. It calls envd's `/init` after a create (environment, access
  token, default user and directory) and after a restore, with the access
  token the sandbox keeps, which envd checks first. It sends no time:
  envd silently skips an `/init` whose time is not later than the last it
  applied, which after a clock step would drop a create's token, and the
  guest sets its own clock from the restore notice. A clone
  of a ready template is a create: it gets its own `/init`, with its own
  environment and token, before anyone can reach it. The sandbox is ready,
  and the service routes to it, only once `/init` succeeded.
- **Images from OCI.** The service builds an image from a reference in any
  OCI registry (Docker Hub, GHCR, Google and Azure registries; anonymous or
  with a token): it applies the layers, whiteouts included, into an ext4
  file, adds `compute-guest` and envd, keeps the image's user, directory,
  environment and command, and stores the file in object storage by
  digest. A sandbox's config names its image; a host fetches and caches
  images by digest and keeps templates per image and shape. An image a
  host kept across a restart is checked against its digest and used
  without asking the store. A create on a host that has not got its
  image yet waits for the fetch: the service waits up to nine minutes
  for the host's answer, inside the ten a create may take. A create
  waiting for its image's fetch keeps its first wake's memory and
  processor time booked, so nothing the host takes meanwhile gets its
  room. The fetch starts only if the create also fits beside the image,
  with its first files and its first wake at the image's real length, and
  all of that stays booked while the image comes. A create that does not
  fit is refused before anything is downloaded, so another host can take
  it at once. An E2B
  template id names one of these images.
- **Images that follow releases.** The service can be told the OCI image,
  pinned by digest, that a release's sandboxes of an image name start
  from (`--image-source name=<ref@sha256:…>`). When no stored image was
  recorded as built from it with the fleet's guest programs, a replica
  asks a live host with those programs to build one
  (`prepare`): the host answers at once, builds in the background, one
  image at a time, and answers the image's id to every later ask, so no
  call stays open through a build of minutes. The replica records it,
  keyed by the OCI image and the digest of the guest programs it was
  built with (`<ref> guest-sha256:<hex>`, as a host's base image is
  named); builds differ byte for byte, so the first recorded is the one
  every replica, and every later rollout of the same release, uses. New
  creates of the name then start from it. Until then they start from the
  first image built from the OCI image with any programs (a rollback's),
  or else the image recorded under the name last (the release before's),
  or the one `--stored-image` names. Each name that uses a source is
  recorded with it, also when two names share one, so each keeps its own
  image to start from while its next is built. A rollback finds its
  release's image recorded already. Existing sandboxes keep the image
  they were created from; their agent follows agent releases on its own
  (ADR 21).
- **Images follow the hosts' guest programs too.** `compute-guest`, envd
  and bash come from the host bundle that builds the image, so a bundle
  with other guest programs would otherwise reach new sandboxes only once
  an app release changed its OCI image. Each host tells, with what it can
  take on on every renewal (an agent upgraded in place keeps its
  registration), the SHA-256 of its bundle's guest files, and each build
  is answered with the digest it was built with. A replica keeps
  following for as long as it runs: the programs most live hosts say
  (the lowest digest for a tie) are the fleet's, and once they change it
  has the release's images built again with them, on a host that has
  them. Only such an upgrade rebuilds: bundles with the same guest
  programs share their images. Asks for different OCI images start at
  different hosts (by a hash of the reference), so a release's images,
  or all of them again after an upgrade, build on several hosts at once.
  A host of an earlier release tells no digest; with no live host that
  tells one, images are recorded and looked up by the OCI image alone,
  as before. The first build of an OCI image is also recorded under the
  OCI image alone, which replicas of earlier releases read, so the
  service rolls forward and back across this without a schema change.
- **What every image gets, for the SDK to work.** The SDK runs commands
  as `/bin/bash -l -c` and starts PTYs with bash, and envd looks users up
  in the image's account files. So the build adds a static bash at
  `/bin/bash` when the image has none, and a `user` account (E2B's default
  user, uid 1000, home `/home/user`) when there is none. The image's own
  `ENTRYPOINT` and `CMD` run as one supervised process, as `docker run`
  would, under the image's `USER`, named or numeric (a number with no
  account entry runs as that number), with the image's environment and
  then the sandbox's. Commands from the SDK run as the user it names,
  `user` by default.
- **When the image's command runs.** Never in a template: whatever it
  made would be copied into every clone. It starts once a sandbox has its
  own identity and has taken its create's init, so it sees its own
  machine id, environment and random numbers. A restore from memory finds
  it running; a boot from the sandbox's own disk starts it again, as a
  container restart would. A sandbox that never gets an init (the native
  API gives none) does not run it. Children start with no signal blocked,
  so the command can handle the `SIGTERM` a shutdown sends; five seconds
  later the rest are killed.
- **The guest keeps the init for good before it answers.** It writes the
  init to the sandbox's disk (a new file, readable only by root, synced,
  renamed, directory synced), then
  gives it to envd, then answers `ok`. If envd fails, the kept init
  stands and goes to envd with the retry or the next restore, so disk,
  guest and envd never disagree for long. An init file that is there but
  cannot be read holds envd back, rather than run it without the
  sandbox's access token, until a new init replaces it.

## Consequences

- Unchanged E2B clients work, and wake transparently: a sandbox that is
  asleep answers its first request after the wake.
- E2B features left out for now: its template build steps, volumes, MCP,
  IAM, egress rules, sandboxes without internet access, secrets, teams,
  metrics and logs endpoints, snapshots by id and forks. Opengeni's e2b
  backend does not need them, except its optional native snapshot
  persistence; with the tar persistence it uses by default it works
  unchanged.
- envd is Go and costs a few MiB per guest. Replacing it later with our own
  would change nothing outside the guest.
- A guest's own init system, if it has one, does not run; the image's
  command is started by `compute-guest` instead.
- A sandbox with an open terminal does not sleep. That costs memory, as on
  E2B, but never hides a running program behind a sleep.
