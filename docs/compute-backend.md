# Opengeni compute (`compute` sandbox backend)

`compute` runs managed sandboxes as Firecracker microVMs on Opengeni compute
(`compute/`). It is opt-in: `OPENGENI_SANDBOX_BACKEND` keeps its default, and a
session uses compute only when compute is selected for it.

A compute sandbox is a **managed sandbox whose provider session is the machine
agent**. Opengeni treats it like Modal for leases, groups, workspace setup,
repositories, Git credentials, secrets and usage, and talks to it exactly like
a Connected Machine: op-stream exec, files and Git over NATS, PTY and desktop
frames over the relay. Transport points key on `usesAgentTransport`
(`selfhosted` or `compute`); lease and provisioning points treat compute as
managed.

## How the agent is reached

The agent inside the sandbox holds no credential and never dials Opengeni. It
talks to its host over vsock; the compute host keeps one WebSocket link to the
**agent gateway** in the API (`OPENGENI_COMPUTE_LINK_URL`, subprotocol
`opengeni.agent-link.v1`) carrying one session per sandbox. The wire contract
is `compute/docs/agent-link.md`; the design is ADR 21 in `compute/docs/adr/`.

The gateway (`apps/api/src/sandbox/compute-gateway.ts`) verifies the host token
and each sandbox ticket (EdDSA, keys from the control service's `/v1/link/keys`),
fences sessions by the control service's owner epoch, claims the agent's connection
instance as the NATS auth callout does, bridges `sub`/`pub`/`msg` with exactly
the agent's NATS permissions, mints relay producer tokens, and renews the claim
every 5 s while the session is open, asleep or not. A sleeping sandbox stays
reachable: a request (a message with a reply subject) makes the host wake it,
and any other message (acks, receipts) waits on the host until the agent next
runs.
A session acts only within its last confirmed lease: when renewals keep
failing past it, the gateway ends the session as `lost` (the host opens it
again) and forwards nothing and mints no relay credential for it meanwhile.
An open that a later epoch overtook while it was in flight is refused as
`stale_epoch` and never evicts the newer session.

Nothing in Opengeni may send a compute agent requests on a timer: every
request wakes the sandbox. Liveness comes from the gateway's session and claim. A
background command on a compute sandbox settles from the agent's pushed
completion; the reconciler claims it only after that push or once it is
retired (connection replaced, enrollment revoked), never to poll it (0860).
A stopping command (Stop, Pause or Cancel) is still claimed, because that
claim delivers the cancellation to the agent. A Stop of one command also
sends the cancellation from the API at once, so the process ends without
waiting for the next maintenance pass; the claim delivers it when that
attempt fails. The claim may wake the sandbox for it during the first 15
minutes after the stop was requested (`CONNECTED_COMMAND_STOP_WAKE_WINDOW_MS`),
aged by the database's clock, and never after that, even while the sandbox
has a holder: a held sandbox may still nap. A working agent answers the first waking
delivery, and a few retries cover a wake refused while its host is full or the
sandbox moves. Otherwise the claim sends the cancellation without waking
(`Opengeni-No-Wake`), with its usual back-off: a running sandbox's agent
receives it, and the host answers it unanswered at once for a sleeping one,
without queueing it. When the host reports the sandbox awake again, for any
reason, `recordComputeSandboxPower` makes the stops pending on its agent
connection due at once, so the next pass (within the reaper period) delivers
them while it runs; the back-off retry is only a safety net. So a stop whose
agent is gone or hung (one killed and never started again, say, which the
host's session outlives while the sandbox sleeps) leaves the sandbox asleep
instead of waking it every few minutes for good. The command stays stopping
meanwhile; it does not run while its sandbox sleeps.

On compute, the turn removes a background command's Azure and GCP identity
files when it ends. The command keeps running, but it can no longer use those
files to refresh its cloud access. Eligible managed sandboxes can renew the
files after the turn ([credentials](credentials.md)); that renewal writes to
the box on a timer, so compute does not run it. AWS keys already in a running
process are not renewed, but remain usable until they expire.

A finished command's output, foreground or background, is released where it
is stored, while the agent is live from the command: one `OpRelease` for the
stored exit frame, which the agent answers once it has dropped the command
(LOST, reason RELEASED), so the release is settled from that answer. Nothing
about a released command is left for a later pass.

The agent recovers what the storing process could not finish. When that
process dies before it releases an output, or before it stores it, the agent
still holds the completed operation, and while it does it reports its operation
inventory again (about a minute after completion, then backing off). The API
answers in that same exchange: it ends what Opengeni stored and collects what
it did not, which releases it too (see
[connected-machines.md](connected-machines.md)). The agent starts that
exchange, so a sleeping sandbox neither sends nor receives anything for it.
Housekeeping never sends a compute agent anything to release output: the
reaper only rechecks the obligation in the database, and settles it there once
the sandbox's enrollment is revoked or another agent process holds its
connection, because that agent retains nothing.

Every request Opengeni sends on its own behalf (the release itself, the
collection of output an inventory answer kept, the reconciler's recovery
query, and its delivery of a stop past the wake window above) is a no-wake
request (`Opengeni-No-Wake: 1`). The host
delivers it only
while the sandbox runs and its agent holds the link, and otherwise answers
`Opengeni-Agent-Unanswered` itself, so housekeeping never wakes a sandbox. An
unanswered release or collection records nothing and is left to the agent's
next inventory; an unanswered recovery query defers its command
(`provider_unanswered`) until the agent reports again, so nothing contacts the
sandbox or its host again on a timer. Only a stop the agent has not answered is
retried on its back-off (at most every five minutes), as a no-wake request the
host answers at once while the sandbox sleeps. The transport never depends on what the
database says about the runner, so a failed read cannot turn a recovery query
into a waking one. The gateway logs such a request to a
sandbox it last saw asleep at debug, never as a wake.
A Connected Machine's next inventory report makes such commands due again, so
one whose start never reached the agent settles lost; a compute agent's report
does not, and its running commands stay unpolled (see
[Connected Machines](connected-machines.md)).

Every compute agent serves `OpRelease` and reports its operation inventory
(`capabilities.op_release`). A compute
sandbox runs the agent from its image and never updates it in place, and
compute images are built with an agent from this release or later, so compute
has no attach-and-final-ACK release path. A compute agent whose Hello lacks the
capability comes from an image built with the wrong agent: the API logs it as a
version error and the sandbox's operations are refused until the image is
rebuilt; nothing falls back to polling. That older path remains only for
Connected Machines with older agents, which never sleep, so their attach and
final ACK are answered on the first pass.

A released command never runs again. No start for an operation reaches an
agent later than 15 minutes after its first start attempt
(`OP_START_RESEND_HORIZON_MS`), and the agent keeps the id of every operation
that is gone (released, final-acknowledged, evicted or lost to a restart) for
twice that, by time and never by count, and carries those ids across an
in-place update. A late or duplicate start of a released operation is answered
as released.

The API renews a working or waiting session's browser hold through the same
no-wake transport. A warm lease can belong to a sleeping sandbox. The hold
uses the current agent connection only; if the agent or controller is absent,
asleep or lacks native browser HTTP, the hold lapses normally. It never starts
a controller or falls back to a command. An actual browser action can still
wake the sandbox.

The op stream's credit acks and silence probes run only while a call is
attached to a running command; they stop when the call returns or yields. Screen-control renewal
needs `credential_renew` (false for compute agents), the automatic updater
skips sandbox enrollments, and machine routes list machines only.

## Lifecycle

- **Create** (`ComputeSandboxClient.create`): Opengeni creates the sandbox's
  enrollment itself (kind `sandbox`, keyless, bound to the sandbox group), then
  calls `POST /v1/sandboxes` with that enrollment's id as the request id
  (retried with the same id and body) and
  `init.agent = {workspace_id, agent_id, workspace_root, desktop}`, then waits
  for the agent to answer through its session.
- **Unfinished creates and orphans**: the enrollment is written before the
  create is sent, and every sandbox carries its deployment's gateway URL, its
  workspace, sandbox group and enrollment in its metadata. A failed create
  cleans up at once when it can: `GET /v1/requests/{id}` finds the sandbox its
  request made, which is deleted before the enrollment is revoked (a request
  the control service has never seen counts as proof of no sandbox only once the
  enrollment is ten minutes old). Whatever is left (a lost answer, a failed
  delete, a worker that crashed between create and commit, a workspace deleted
  with everything in it) is the orphan sweep's: every five minutes the worker's
  reaper maintenance lists this deployment's sandboxes on the control service
  (`sweepComputeOrphans`, filtered by its gateway URL) and, for each one
  older than ten minutes that Opengeni's records no longer name, revokes its
  enrollment and then deletes it. A sandbox is named while its enrollment is
  active and its group's lease holds it (its instance id, or the sandbox or
  enrollment id in the lease envelope's `sessionState.providerState`, where
  the worker writes the provider state) or is warming, since a creator may be
  about to commit it (`computeSandboxNamed`).
  Most sandboxes are in use, so for a workspace with several the sweep first
  reads up to 200 of them together (`computeSandboxesInUse`) and passes over
  those the records name and a chat still uses. That read is never evidence of
  an orphan: every other sandbox, and every one of a batch whose read failed,
  gets the exact checks just before anything is done to it.
  The control service's own inventory is the record, so nothing is lost when Opengeni's
  rows go: a failed revoke deletes nothing, and a failed delete leaves a listed
  sandbox for the next pass. The sweep handles eight orphans at a time and
  ends within one minute or when the activity is cancelled. That budget
  starts before the stale-enrollment reconcile below and covers everything:
  each control service request until its body is read, and each database check and
  revoke. PostgreSQL itself enforces the database deadline: the work sets
  the statement timeout to the time left before the workspace lock wait and
  again before its main statement, so a lock wait or slow statement ends on
  the server by the deadline, whatever the connection pool's state, and no
  other connection's work is ever touched. PostgreSQL never times out
  COMMIT, so the work runs its deferred commit-time work (constraint
  triggers) itself under the same limit just before committing. Work that
  finishes after the deadline, or after the activity is stopped, rolls back
  instead of committing late. The call itself returns by its deadline even
  when an answer or COMMIT is held up on the way. A deadline, a stop or a
  lost connection while COMMIT is in flight is reported as an unknown outcome
  rather than a rollback; every
  sweep step is idempotent and re-checked, so the next pass settles it either
  way. Each sandbox's database work gets at
  most five seconds of the pass. One stalled delete or lock
  therefore never holds up the others or the rest of maintenance. Each pass
  resumes after the last sandbox the previous one reached, and a sandbox whose
  cleanup failed sits out ten minutes, doubling up to an hour, so failures at
  the front of the list never starve the sandboxes behind them. This progress
  lives in the worker's memory; a restarted worker starts again at the oldest
  sandbox. It never
  messages an agent, so it wakes nothing. One control service team serves one Opengeni
  deployment's gateway; the gateway tag keeps a misconfigured second
  deployment's sandboxes out of the sweep.
- **Archived chats**: a sandbox is kept for the chats that work in it. In the
  same pass the sweep asks, for every sandbox the records still name, whether
  every chat of its sandbox group is archived (`endComputeGroupOfArchivedChats`:
  archived by the Archive action or stored by the idle archiver, a sub-chat
  with its root; a chat with work under way counts as in use). If so it ends
  the group exactly as deleting those chats does: the idle lease drains now and
  the reaper deletes the sandbox without a capture and revokes its enrollment.
  A chat archived by the Archive action counts as live for a day
  (`ARCHIVED_CHAT_SANDBOX_KEPT_SECONDS`), so one restored within a day, by Undo
  or later, returns with the sandbox it had; one stored by the idle archiver
  was unused for weeks and waits no longer. A sandbox shared by several chats
  stays while any of them is live. A lease that is held (a turn, a viewer, a running
  command) is left alone, and a turn that arrives before the reaper claims the
  sandbox keeps it. A chat restored later starts on a new sandbox: the old
  one's files are gone, the chat's timeline says so, and the model is told on
  its next turn (`sandbox.box.terminated` with `drainReason: "group_end"`).
  A group no chat names is never ended this way.
  The same rule covers the other managed backends. Their idle sandbox stops
  and is kept as a cold lease with its saved workspace (a tar archive, or a
  Modal snapshot the checkpoint ledger keeps with no expiry). The reaper lists
  such cold leases whose chats are all archived
  (`opengeni_private.cold_sandboxes_of_archived_chats_v1`, migrations 1404 and
  1502) and
  forgets each one as deleting its chats does
  (`forgetColdSandboxOfArchivedChats`: only when every lease of the group is
  cold and unheld). The checkpoint GC that runs next in the same pass deletes
  the provider snapshots nothing names any more, and the chats are told as
  above. 1404 withheld the inventory from the runtime for one release, as new
  definers are, and 1502 grants it.
  The workspace tar archives of a forgotten sandbox stay in object storage;
  with `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT=enforce` the archive retirement
  sweep, which runs after the checkpoint GC in the same pass, deletes them
  once nothing has named them for the quarantine
  ([workspace archive storage](workspace-archive-storage.md#retiring-unreferenced-archives)).
- **Checkpoints this deployment cannot delete**: the checkpoint GC deletes a
  Modal snapshot only through a credential whose workspace and environment
  match the binding the checkpoint was made under; otherwise it refuses
  (`ModalCheckpointBindingFencedError`), because another deployment's
  credential may own the object. On the fifth such refusal in a row (any
  other failure resets the count, `delete_fence_refusals`), the checkpoint
  becomes `delete_fenced` (migration 1934): GC stops claiming
  it, the refusal stays in `last_delete_error`, and the
  `OpenGeniSandboxCheckpointDeletionFailed` alert, which watches
  `delete_failed`, resolves; the info-level
  `OpenGeniSandboxCheckpointDeletionFenced` shows for an hour after the
  first ones appear or more become fenced. This happens after a credential
  or environment move, such as staging's move off the shared Modal
  environment `main`. Only the owner's routines move a fenced checkpoint;
  re-registering its provider object is refused until then. The migration
  owner lists them, with their binding key, object and workspace, through
  `opengeni_private.list_fenced_sandbox_checkpoint_artifacts_v1(after_id,
  limit)` (paged by id; call it from a read-write session, since it opens a
  maintenance claim), and resolves them with
  `opengeni_private.resolve_fenced_sandbox_checkpoint_artifacts_v1(binding_key,
  resolution, note, artifact_ids, reservation)`; only the owner can run either:
  `'requeue'` hands them back to GC once this deployment's credential owns
  the binding again. To delete the objects instead, with the credential that
  owns them: `'reserve'` the named checkpoints first (state
  `delete_reserved`, which nothing else moves and nothing hands back, so none
  can become live again), delete the objects, then record `'deleted'` for
  those ids so the ledger prunes them like other deleted checkpoints. Reserve
  only what the job deletes; deleting an object that is already gone
  succeeds, so a job that failed part way is finished by running its delete
  again. Reserve and deleted require the ids and a reservation id the job
  picks (a fresh uuid); deleted records only checkpoints reserved under it,
  and repeating a call, even while the first still runs, succeeds without
  changing anything again. Never delete them with another credential.
- **Stale enrollments**: an enrollment whose sandbox is already gone (a delete
  whose revoke failed, a create that never made a sandbox) is in no listing from the control service
  listing, so the same maintenance also revokes, from Opengeni's own records,
  every active sandbox enrollment older than ten minutes whose group's lease
  neither names it (`sessionState.providerState.enrollmentId`) nor is warming
  nor holds a live compute sandbox whose envelope does not say which
  enrollment it runs, so a live sandbox is never revoked whatever a capture
  left in its envelope (migration 0862: a cross-workspace inventory
  of ids under the owner-only read capability, then one revoke per enrollment
  under its workspace's RLS that re-checks the condition). An enrollment
  therefore never stays active for a sandbox that is gone. This reconcile
  gets its own fifteen seconds of the pass, so the listing sweep always keeps
  the rest; it revokes eight enrollments at a time, each within five
  seconds, and sets a failed one aside like a failed sandbox. It reads the
  inventory a page of 100 at a time in enrollment-id order, each pass after
  the last enrollment the previous one reached and from the start again
  after the last page, so enrollments that keep failing never hide the ones
  behind them. One enrollment stuck behind a
  workspace lock therefore delays neither the others nor the sweep.
- **Resume**: re-address the same sandbox by id; no wake is needed. If a request
  finds no responder (no host serves the sandbox, for example mid-move),
  `ComputeWakingControlRpc` asks the control service to wake it and resends under the
  same request id until the agent answers. Every operation re-resolves the
  agent's connection instance. A request bound to a connection instance
  that is no longer the enrollment's live one never wakes the sandbox,
  whether it comes from a turn, a direct request, the API's Stop or the
  reconciler: each transport checks the live instance before it wakes, and
  stops instead. The check reads the enrollment from the database every time
  (nothing is cached in the process), so a new connection recorded by the
  gateway on any API pod ends the old request on every other one. A stop for
  a command bound to a replaced instance never reaches the transport: the
  reconciler's claim settles it by runner retirement.
- **Restart**: when a sandbox's VM dies, the host boots it fresh on its disk
  (programs lost, files kept), and its agent comes back on a new connection
  instance. A restart the server asks for because the agent stopped
  answering is the same: the host ends the VM where it is, forgets any saved
  memory image and boots it fresh on its disk, with no archive first (ADR
  33). While a host hands a sandbox off it tells the gateway so over the
  agent link (`busy: "handing_off"`); the server then reports the host as
  busy instead of restarting the agent, and a wake that comes after the
  hand-off has stored for two minutes cancels it, so the sandbox runs on from
  its local copy. A request still bound to the old instance ends as soon as the new
  one is live, as on a Connected Machine ("Control transport recovery" in
  `docs/connected-machines.md`): a command that started, or may have, is
  handed to the session's command ledger with a stop request and reported
  with an unknown outcome, a read is read again from the new agent, and the
  request is never moved to the new connection. The reconciler settles the
  handed-over command as lost once the enrollment shows the new connection
  instance; compute runs at most one VM per sandbox (ADR 18), so the old
  agent is gone. Abandoned work therefore neither keeps the lease warm nor
  holds up deleting the chat: a command already asked to stop on the chat's
  own sandbox does not hold the deletion, because ending the group deletes
  the sandbox and the deletion waits for that. A terminal exec whose own
  deadline passes meanwhile gives that same unknown outcome: it reports exit
  124 only when its deadline provably ended the command.
- **Host loss**: compute never brings an agent back rewound. A host that
  stops answering keeps its sandboxes: their wakes fail as unavailable,
  saying they wait for the host, until it comes back with them or is
  declared gone. After a host is declared gone the sandbox boots fresh on
  another host from its newest stored copy's
  files (programs end; the guest flushes its disk before each capture, so the
  files are as the guest last wrote them before that copy), and its agent is a
  new process on a new connection instance, exactly as after a VM crash (see
  Restart). A copy handed over by a move or a drain is current, so that
  sandbox keeps its memory and its agent keeps its connection. The agent's
  replay journal therefore makes a request run at most once per agent
  connection instance, and nothing in this backend assumes that an instance
  survives a host loss: a request that may have reached the lost agent ends
  with an unknown outcome once the new instance is live, and only one that
  provably reached no agent is sent to the new one.
- **Link loss**: a request forwarded into a session whose host link then ends
  is not left waiting. When any session ends (its link closed, its lease
  lost, superseded or revoked), the gateway that held it answers every
  request the agent had not yet answered with an empty reply carrying
  `Opengeni-Agent-Link-Lost: 1`, and so does a request it cannot forward
  because its session has ended or the forward fails. The requester takes
  that as a lost attempt, whichever API pod it runs on: a replayable request
  is delivered again under the same delivery identity, to the same connection
  instance (the instance is part of the subject), so it reaches that agent
  wherever its link returns, waking the sandbox if no host serves it yet, and
  it ends as an unknown outcome if that instance has been replaced; a one-shot
  request ends with an unknown outcome, never as unsent. Only a gateway sends
  the marker: it drops the header from anything an agent publishes, and a
  requester reads it only on the reply to its own request (a Connected
  Machine's agent that sent it would only end its own request early, which it
  can already do by not answering). Each session remembers at most 4,096
  unanswered requests; one past that is not forwarded and is told at once, so
  its requester delivers it again; an answer removes its request, and the set
  goes with the session. A stop that reaches the agent before the start it
  stops leaves a tombstone, and the command settles as cancelled with no
  output ("Control transport recovery" in `docs/connected-machines.md`). A
  gateway pod that dies outright sends no such reply; its requests end at
  their own timeout.
- **Request epoch**: compute requests are machine-addressed (epoch 0), like
  `run_on`. The agent in a sandbox has no session route epoch: nothing
  acknowledges its Hello with one, so it holds 0, and a nonzero epoch (the
  lease's or an invented one) would fence nothing there. Ownership is checked
  before each request is sent instead: every operation re-resolves the
  sandbox's active enrollment and live connection, deleting the sandbox
  revokes that enrollment (so a stale session reaches no agent), the gateway
  closes a revoked or superseded session, and the lease's epoch and capture
  fence decide which holder may use or end the box. On the agent, each
  transactional write stays pinned to its exact connection and epoch. Writes
  above 256 KiB need the agent's `transactional_fs_write_machine` capability.
- **Idle**: when the last holder releases a compute lease, nothing is
  captured or deleted. Compute sleeps the sandbox by its own rules and
  keeps memory and disk; Opengeni never drains a compute lease for being idle
  (migration 0859 and the drain points in `packages/db/src/sandbox/compute-groups.ts`). The
  next turn finds the same sandbox and its first request wakes it.
  Compute's own rules release the memory of a sleeping box: it stays paused
  in host RAM until the host needs that memory, or until three idle days
  pass (`evict_after_ms`); then its machine ends and only its files are
  kept, so the next request boots it from them. When the compute leader removes a spare
  host it first sleeps that host's idle sandboxes with their programs and
  moves them off (compute ADR 45); they wake on another host.
  Its lease stays warm while it sleeps, so every box count that bounds new
  boxes (the organization and person running-box limits, viewer-only limits,
  the unpaid fleet cap and fleet pressure) leaves out a compute lease with
  `compute_asleep_since` set that no turn holds (migration 1574); it counts
  again once the gateway records it awake. A box a turn holds always counts,
  napping or not. Waking a sleeping box no turn holds is admitted like
  starting a new box: while the organization is at its running-box limit, a
  turn that would wake it parks as `organization_sandbox_capacity` and a
  viewer or operation is refused.
- **Group end**: deleting the chat or workspace marks the lease
  (`group_end_requested_at`, migration 0861) and drains it at once. The reaper
  then deletes the sandbox through the control service without a tar capture and revokes its
  enrollment (after the delete, so a failure leaves it on record for
  the retry). Whether to delete without a capture is read from the lease the
  capture claim returns and checked again under the lease's row lock just
  before the delete (`persistDrainSnapshot` with `groupEndDiscard`): a
  rotation that committed after the reaper read the lease gets its capture,
  and an ineligible delete gives its claim back for the next sweep. The
  lease's capture fence still decides who may terminate the box, and a fence
  loss leaves it for its new owner. The marker is cleared when the lease
  re-arms or goes cold. A browser or desktop an agent left open on the
  sandbox does not keep the group: it stays open while the sandbox sleeps, so
  only the deletion can end it. When nothing else holds the lease and none of
  those resources is mid-operation or mid-transition, the deletion marks them
  lost (`sandbox_deleted`), releases their holders and ends the group in the
  same transaction; otherwise it refuses and the caller retries. It locks
  those browsers and desktops before it decides, so one that begins a
  suspend, resume or end while the deletion waits keeps the group.
- **Capture**: a portable tar only, to move a workspace to another backend
  (rotation and archive capture still drain with a capture). There are no
  warm checkpoints: compute persists the sandbox itself, so the turn-end
  and interval checkpoints other tar backends take are skipped
  (`warmCheckpoints: "forced_only"` in the capture policy; only a forced
  rotation checkpoint runs), and a turn neither reads the workspace nor keeps
  the sandbox awake to do so.
- **Metering**: warm seconds count only while the sandbox is awake. The
  gateway records each `state` change (`recordComputeSandboxPower`): asleep
  stamps `compute_asleep_since`, which caps accrual; awake moves the meter
  cursor past the time asleep. Only the agent's exact current claim reports:
  the enrollment must be active with the session's epoch, connection instance
  and a live claim lease, so a report delayed past a newer epoch's open, or
  one after a revocation, changes nothing. The gateway keeps the host's latest
  reported state apart from the last committed one and writes again on the
  next 5 s tick after a failure, without messaging the agent. A tick that
  accrued before the asleep frame arrived may bill at most one tick of sleep,
  and a write that waits on a failure bills (or skips) the time until it
  lands.

Request windows on compute are at least 130 s, because the host holds a
message up to 120 s while a sandbox wakes from disk.

When no agent is connected, operations share a wake before sending anything.
An agent cannot connect while the host is still fetching its disk. At the
agent readiness deadline, or if the wake returns `unavailable` first, the
runtime asks `GET /v1/sandboxes/{id}/state` once. Only `level: remote` with
`step: fetch` lets it keep waiting for the same wake. It checks again at each
readiness deadline, with no extension past nine minutes from the original
wake (the control service's disk fetch allowance for creates). Neither a
capacity wait nor a failed status read earns more time. A caller's own
deadline and cancellation still apply. This does not retry a command.

## Desktop and terminal

`init.agent.desktop` starts the agent with its own virtual desktop, so the
display exists from its first Hello; nothing runs `ensureDisplayStack` over
exec. The viewer mints relay PTY and relay desktop-frame cells against the
group box, fenced by the lease epoch (`apps/api/src/sandbox/viewer.ts`).
BrowserSessions and ComputerSessions on a compute home sandbox use the agent's
native controller, as on a Connected Machine; no controller URL is cached on
the lease (`controllerHasCacheableDataPlane`).

The durable PTY API (`POST .../terminal/pty`, a provider process retained
under the session-home lease) refuses compute sessions with a 409 before any
PTY is opened, as it does for Connected Machines: their terminals are the
viewer's relay PTY streams.

## Ports

Opengeni has no user-facing preview-port feature on any backend. On Modal,
Daytona and Blaxel, tunnels serve only Opengeni's own controller ports (the
browser controller and the desktop's noVNC on 6080; see
`apps/api/src/controller-data-plane.ts` and `viewer.ts`). On compute, the
terminal, desktop and in-sandbox browser reach the agent through relay
streams, so no sandbox port is exposed. Opening one wakes the sandbox, and
its traffic keeps it awake (the agent counts streams with recent traffic as
in use). A future preview-port feature would add a gateway route, not a
change to compute.

## Docker

Both sandbox images ship Docker Engine with Compose and Buildx: the headless
image (`docker/sandbox.Dockerfile`) and the desktop image
(`docker/desktop.Dockerfile`), which a deployment with the desktop on boots
for every compute chat. A sandbox has no service manager, and a daemon an agent
starts with `dockerd &` ends with that command, so `docker/opengeni-docker`
(installed as `/usr/local/bin/docker`, ahead of the CLI) starts the engine on
the first docker command that needs it, in a session of its own with a clean
environment, and later commands reuse it. `docker-compose` goes through the
same wrapper. Commands that need no engine (`docker version`, help) and
commands aimed at another engine (`DOCKER_HOST`, `-H`, `--context` or a
current context other than `default`) leave the local engine alone. Its log is
`/var/log/opengeni-dockerd.log`. Libraries that talk to the socket directly
(testcontainers, dockerode, the Python Docker SDK) do not start the engine;
run any docker command, such as `docker info`, first. Images and volumes live
on the sandbox's own disk (`OPENGENI_COMPUTE_DISK_MIB`). Nothing starts the
engine at boot. Where the desktop image runs outside compute, on Modal's
gVisor sandboxes, the engine cannot start (no overlay mounts, no iptables
NAT); a docker command that needs it fails within seconds with the engine's
own last log lines, and commands that need no engine still work.

x11vnc (5900) listens on loopback only. noVNC (6080) and ttyd (7681) listen
on every IPv4 interface for the provider tunnels that reach them, so before
the wrapper starts the engine it refuses connections from Docker's IPv4
bridges (`docker0`, `br-*`) to 5900, 6080 and 7681, plus any other valid
port the image's `OPENGENI_DESKTOP_STREAM_PORT` or
`OPENGENI_TERMINAL_STREAM_PORT` names. They are closed to IPv6 only because they listen
on IPv4 only; the wrapper's ip6tables rules do not apply on compute, whose
kernel has no IPv6 filter table. Not fenced: containers on the host's
network (`--network host`, Compose `network_mode: host`) and an engine
started without the wrapper (`dockerd &`). Every other port on the box stays
reachable from containers. Image pulls from Docker Hub are anonymous and
share the hosts' public addresses, so they can hit Docker Hub's pull rate
limits; `docker login` lifts that.

## Configuration

| Setting | Meaning |
| --- | --- |
| `OPENGENI_COMPUTE_API_URL`, `OPENGENI_COMPUTE_API_KEY` | Control service API (HTTPS outside local/test) and its key |
| `OPENGENI_COMPUTE_LINK_URL` | The gateway's public `wss://` URL, also the JWT audience |
| `OPENGENI_COMPUTE_IMAGE`, `OPENGENI_COMPUTE_DESKTOP_IMAGE` | Headless and desktop image refs (control service default when unset) |
| `OPENGENI_COMPUTE_VCPUS`, `OPENGENI_COMPUTE_MEMORY_MIB` | Shape; optional `..._MEMORY_REQUEST_MIB` (all of the memory when unset) and `..._CPU_REQUEST_MILLIS` (a tenth of each vCPU when unset), what each sandbox is guaranteed while awake |
| `OPENGENI_COMPUTE_DISK_MIB` | How long each new sandbox's disk is (its image's length when unset). Its host books the whole length while the sandbox runs; at rest the disk holds only what its files use. Sandboxes made before a change keep their length |
| `OPENGENI_COMPUTE_LARGE_MEMORY_MIB` | Offers the large size (below) with this much memory. Unset: no large size, and nothing else changes |
| `OPENGENI_COMPUTE_LARGE_VCPUS`, `..._LARGE_MEMORY_REQUEST_MIB`, `..._LARGE_CPU_REQUEST_MILLIS`, `..._LARGE_DISK_MIB` | The rest of the large shape: unset processors and disk keep their standard values, unset requests scale with the box |
| `OPENGENI_COMPUTE_LARGE_MAX_PER_ORGANIZATION` | How many new large boxes one organization can start while it runs that many (default 3; 0 for none). Wakes are not capped; the plan's running-box limit bounds them, where a large box counts as its factor (2 for twice the memory) |
| `OPENGENI_COMPUTE_DISK_GROWTH_MAX_MIB` | The longest a running sandbox's disk grows to on demand (default `32768`; `0` turns growth off). See "Disks grow on demand" below |
| `OPENGENI_COMPUTE_AGENT_READY_TIMEOUT_MS` | How long create and wake wait for the agent; only an active remote disk fetch can extend a wake as described above |

Defaults are unchanged. Boot fails with a list of the missing settings only
when compute is the deployment backend, and building a compute client fails
the same way when a session selects compute. When the API and link URLs are
set but something else is missing, the gateway logs
`compute_gateway_misconfigured` and stays off. Compute also needs the relay
and NATS like Connected Machines.

## Sandbox sizes

Every compute sandbox has the standard shape above unless its session asked
for the large one. A session asks with `sandboxSize: "large"` on create (the
REST API, the SDK and the `session_create` tool), for heavy work such as a
full typecheck of a large repository or database-backed test suites. The
standard shape stays the default for everyone; only sessions that ask get the
large one and pay for it.

- **Offered.** Only where `OPENGENI_COMPUTE_LARGE_MEMORY_MIB` is set, and only
  for compute. The `session_create` tool advertises `sandboxSize` only then.
  An invalid large size (not bigger than the standard one, or a request above
  its own ceiling) is not offered and is logged as a warning; the deployment
  and every standard box are unaffected. A Free
  or unpaid organization's sessions are created standard (its receipt says
  the plan is why), and its boxes are always standard.
- **Shape.** `OPENGENI_COMPUTE_LARGE_VCPUS` and `..._LARGE_DISK_MIB` unset keep
  the standard values. `..._LARGE_MEMORY_REQUEST_MIB` and
  `..._LARGE_CPU_REQUEST_MILLIS` unset scale the standard requests by the
  memory and processor ratios, so a large box books on its host what it uses
  (4 GiB of 8 standard becomes 8 GiB of 16 large).
- **Cap.** `OPENGENI_COMPUTE_LARGE_MAX_PER_ORGANIZATION` (default 3; 0 for
  none) bounds how many new large boxes one organization starts while it runs
  that many, so one organization cannot fill the fleet. A new box's admission
  counts the organization's running large boxes (starting, warm or draining;
  like the running-box limits, not a sleeping one no turn holds) under the
  same organization lock as the running-box limits, for turns and for opening
  a desktop, terminal or file editor alike. A box past the cap, or one whose
  count cannot be read, is made at the standard size. The cap limits new
  large boxes only. A sleeping large box holds no slot, and it wakes at its
  own size even when the organization is at the cap (resizing would end the
  programs it keeps in memory), so an organization can briefly run more large
  boxes than the cap until some sleep again. Wakes are bounded by the plan's
  running-box limit instead, where a large box counts as its factor (below).
  The count is one organization-wide read under the organization lock
  (migration 1982, granted by 1996). In the running-box limit each large box
  weighs the current large factor, not the one recorded on it, so after the
  large settings change, running boxes weigh the new factor; billing uses
  each box's recorded shape.
- **Never refused.** A session asking where the large size is not offered is
  created at the standard size; the `session_create` receipt says so. A large
  create the control service refuses (`invalid`) or cannot place
  (`no_capacity`, which the client asks once), or one past the cap, is made at the
  standard shape (keeping a longer large disk, so a workspace saved from a
  large box fits), and the chat is told once per sandbox that it has the
  standard size, never while it works on a Connected Machine. Because
  sandboxes are created lazily, a chat whose sandbox fell back during a turn
  is told on its next turn.
- **Starts cold.** A child that asks for the large size while its creator's
  sandbox is standard gets a box of its own: it does not share its creator's
  files, running programs or warm caches, and its first command waits for it
  to boot. A child of a large sandbox shares it as usual.
- **Shared sandboxes.** A size belongs to a sandbox for its whole life, and
  every session sharing one carries its size (`sessions.sandbox_size`, null for
  standard). A child that omits `sandbox` shares its creator's sandbox and its
  size, unless it asks for a size that sandbox does not have, which gives it
  its own sandbox. A child naming `sandbox` (`shared` or `{groupId}`) joins and
  keeps that sandbox's size. `sandbox: "new"` without a size is standard. A
  fork gets its own sandbox at the standard size.
- **Billing and limits.** A large box counts as the larger of its processor
  and memory ratios to the standard shape (16 GiB and 8 processors against
  8 GiB and 4 count as 2), taken from the shape it was created with, so it
  keeps its factor if the large settings change while it runs. Admission
  freezes the backend's standard warm rate as always; when the spawner
  publishes a large box warm it prices that snapshot at the rate times the
  factor, and the box's `sandbox.warm_seconds` are metered as that many
  standard-box seconds (`initiator_context` carries `sandboxSize`,
  `boxFactor` and the `wallSeconds` they were weighted from). Every limit and
  report that sums them (the daily box-time budgets, the card-trial budget,
  the workspace monthly warm cap and Insights warm time, captioned as
  standard-sandbox hours where the large size is offered) therefore weighs
  a large box by its factor. So does the organization's running-box limit
  (`runningBoxesPerOrganization`) where the large size is offered: a large
  box counts as its factor in standard boxes (2 for twice the memory), so
  waking sleeping large boxes cannot take an organization past its plan's
  limit. A wake that would pass it waits (a turn) or is refused (a viewer or
  other holder), as at that limit before, and a new large box that would pass
  it is made standard. A count that cannot be read counts each box once, as
  before. The per-person and young-organization limits still count boxes. A
  large request that fell back is metered and billed as standard. Nothing
  changes for sessions that do not ask.
- **Known limits.** A large box that slept and was evicted wakes at its own
  shape; when no host has room for it, the wake waits or fails like any wake
  at capacity, without falling back to standard.
- **Rollout.** The column is nullable and additive (migration 1952, which also
  lets agent-created children carry it). Every part tolerates the others
  being older: an older API stores no size, an older worker or API creates
  standard sandboxes and leaves the warm price as admitted, and the control
  service already accepts any shape within its limits. Set the large settings
  on the API and the workers together.

## Switching new chats between backends

A deployment can keep compute and another managed backend, such as Modal,
configured side by side and move new chats between them with one setting:

- `OPENGENI_SANDBOX_BACKEND` picks the backend of new chats that do not name
  one. Change it and roll the API and workers to switch; change it back the
  same way.
- Each chat stores the backend it was created on and keeps it. After a
  switch, existing chats keep working on theirs, and child sessions inherit
  their parent's. A schedule that starts a new chat on each run follows the
  setting as it is at that run, unless the schedule names a backend.
- An API client can still pick a backend for one chat with `sandboxBackend`
  on session create, when the deployment serves it: its default or a backend
  whose settings are configured. Any other value is refused with 422.

Keep both backends' settings in place for as long as chats on either exist:
removing compute's or Modal's settings stops those chats, not only new ones.

## Run as another user

The agent runs as root in the guest, so the descriptor sets `supportsRunAs`.
Each request still gates on the live agent's Hello `capabilities.run_as`,
decided on the exact connection the request is dispatched on. Unlike a
Connected Machine, where an older agent runs commands and reads as its own
account, a compute session refuses any request that names a user when that
connection's agent does not advertise run-as: acting as root instead would
elevate. A reconnect to such an agent between a capability check and the
dispatch therefore ends in a refusal, never a dropped user. This holds for
every request of a transactional upload too: each one, the begin included, is
checked against the admission it is sent with. See "Run as another
local user" in `docs/connected-machines.md`.

## Disks grow on demand

A new sandbox starts with the disk above. When its agent's heartbeat
reports less than 2 GiB free on the workspace file system, the API asks
compute for a disk 8 GiB longer than that file system
(`POST /v1/sandboxes/{id}/grow-disk`, compute ADR 49), up to
`OPENGENI_COMPUTE_DISK_GROWTH_MAX_MIB`. ext4 reports a few percent less
than its disk, so the first step adds a little under 8 GiB of disk; the
API remembers the length compute gave and adds 8 GiB to it after that.
The sandbox's host books and lengthens the disk where it runs and the
guest grows its file system live; nothing is moved or restarted. The ask
never delays heartbeat ingestion. Heartbeats are spread across API
replicas, and each replica keeps its own waits and remembered lengths
(asks are idempotent, so replicas asking alike only repeat each other): a
replica asks for a sandbox at most once at a time, then leaves it alone
for 1 minute after a growth, 15 seconds after `busy`, 5 minutes after
`no_capacity` or `unavailable`, 2 minutes while its file system has not
yet grown to the length compute gave it (`unchanged`), and 30 minutes at
the cap or for an unknown sandbox. Every outcome is logged and counted in
`opengeni_compute_disk_growth_total{outcome}`. A grown disk keeps its
length for the sandbox's life; the host books it while the sandbox is
awake and its archive holds only what was written.

Canonical code: `packages/runtime/src/sandbox/compute/`,
`packages/runtime/src/sandbox/providers/compute.ts`,
`packages/core/src/sandbox/compute-plane.ts`,
`apps/api/src/sandbox/compute-gateway*.ts`, migrations 0858 to 0863.
