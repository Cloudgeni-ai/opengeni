# Idle sandboxes and warm checkpoints

Boxes held by browsers, desktops and viewers, and saving a workspace while it is in use. Part of the [run lifecycle](../run-lifecycle.md).

## Boxes held by browsers, desktops and viewers

**Idle browsers and desktops.** A BrowserSession or ComputerSession holds its
box through a non-expiring interaction holder, so before migration 0705 an
open browser or desktop that nobody used kept its Modal box warm until the
provider deadline. They now follow the general idle grace
(`OPENGENI_SANDBOX_IDLE_GRACE_MS`, default one minute, never under one minute);
there is no separate window.

Activity is deliberate and durable: the newest of the interaction holder's
`last_heartbeat_at` and the resource's `last_used_at` and
`controller_heartbeat_at`. Every controller request moves all three: an agent
tool call, a person's input, and the live view's 2 s poll and 30 s heartbeat.
The live view polls and heartbeats only while its page is visible, so a hidden
tab or a closed view stops counting within seconds, and a view that stopped
heartbeating never keeps the box. An in-flight lifecycle operation (create,
suspend, resume, end) counts as use. A pending intervention waiting for a
person does not: a wait is not use, as for
[commands](sandbox-commands.md). Known limit: a
visible tab left open on an unattended screen keeps polling and keeps the box
warm, as a visible terminal tab does.

The reaper lists warm Modal leases held only by interaction and process
holders, with no requested rotation, capture, enrolled containment or reaper
hold, whose interaction resources and holder set have all been unused for the
grace (`list_idle_interaction_leases`, migration 0705). Exact release
(`releaseIdleInteractionHolders`) re-checks under the workspace control fence
and the lease -> holder -> operation -> resource row locks, which controller
requests also take before touching their resource, and applies the general
idle rule to the whole sandbox group (no open turn, attempt, quiescence or
recent turn finish; a wait is not use). It is all or nothing per box: one
browser or desktop in use keeps all of them.

- A checkpoint-capable browser (private checkpoint) is saved through the
  system browser checkpoint that the provider deadline uses, with an `idle`
  reason: the release prepares its `suspend` operation (actor
  `system:sandbox-idle`, operation id derived from `browser-idle.v1`, lease
  epoch, instance and controller generation), and the browser checkpoint sweep
  captures the encrypted profile, commits the suspension, removes the local
  profile and releases the holder in one transaction. The orphan sweep keeps
  the holder of that exact saved generation until cleanup; if the box goes
  away first, the reaper clears only the stale controller binding
  (`list_orphaned_idle_browser_checkpoints`) so the saved profile resumes. Only
  a tenant-scoped caller may prepare an idle save. A save that fails
  returns the browser to `active`; the next idle decision releases it without
  a second attempt. When the controller answers that it no longer has the
  browser (404 `resource_not_found`, "browser session not found" or "browser
  session is not active"), an idle or provider-deadline save ends it as `lost`
  with failure code `controller_resource_missing`, as a person's suspend does,
  and the orphan sweep releases its holder on its next pass. Back to `active`,
  its holder would keep the box until the provider deadline and block the
  mandatory deadline save.
- Desktops, ephemeral browsers, browsers that cannot be saved, and every
  browser when the worker cannot save profiles (no object storage, delegation
  secret or environments key) become `lost` with failure code `idle_released`
  and their holders are deleted. The UI says the browser or desktop stopped
  after it went unused.

When the last holder leaves, the lease drains immediately (the grace already
elapsed): the ordinary drain saves `/workspace` and stops the box, and the next
turn or viewer restores it (about 5 s at p50 on staging). A box left with only
legacy retained commands goes to idle command containment. A saved browser
resumes on demand, from the person or the agent; when the desktop it was shown
in has stopped, resume clears the link (`linked_computer_session_id`) and
restores it as an ordinary browser. `opengeni_sandbox_idle_interaction_release_total{outcome}`
counts inspections (`checkpointing` when browser saves were prepared,
`released` when holders were released without a save, `not_eligible`,
`inspection_failed`). A person returning exactly as the box is being released
may see the browser `suspending`, then resume it.

**Boxes held only by viewers.** A viewer holder (an open session page using
the desktop, terminal or files plane) keeps its box warm for as long as its
heartbeats arrive. Admission already refuses a viewer that would warm one more
viewer-only box beyond `OPENGENI_SANDBOX_MAX_VIEWER_ONLY_BOXES_PER_WORKSPACE`
or the plan tier's limits ([deployment](../deployment.md)), but a box a turn,
process or readiness hold kept warm becomes viewer-only when that holder
leaves, and nothing ended a viewer-only hold. The sandbox reaper therefore
applies two bounds after admission. Both apply only to warm boxes whose every
holder is a viewer, with no turn holder and no session of the sandbox group
with open work (`queued`, `running`, `requires_action`, `recovering`,
`waiting_capacity`). A box with a turn, process, Browser/ComputerSession or
direct operation is never counted or drained by them. Compute and selfhosted
boxes are exempt, and so is every box of an organization in the `embedded`
(host-provisioned) or `enterprise` plan tier ([deployment](../deployment.md)),
whose host may hold viewers without reporting interaction.

- Idle drain (`OPENGENI_SANDBOX_VIEWER_IDLE_DRAIN_MS`, default 30 minutes, `0`
  disables). The server bounds the hold by what it observes: the viewers'
  attach times and turns created or finished in the box's sessions. The web
  client may extend it by reporting, on every attach and heartbeat, how long
  ago the person last used the page (`lastInteractionAgeMs`: pointer,
  keyboard, wheel, touch, window focus or the page becoming visible); the API
  keeps the newest as the holder's `last_interaction_at`. Only a person's own
  signed-in session can report it: the API ignores the field from an API key
  (workspace, organization or personal), a delegated or service caller, so
  such a viewer is bounded by what the server observes. A viewer's activity
  is its last reported interaction, otherwise its attach time; a box's
  activity is the newest of its viewers' activity and its sessions' turns.
  When nothing happened for the window, the reaper deletes the viewer
  holders, records the release (`sandbox_leases.viewer_idle_drained_at`) and
  moves the lease to draining with the ordinary idle grace, so the workspace
  is saved and the box stops as when the last tab closes. The page's next
  heartbeat answers `alive: false`. For one more idle window after the
  release, a person-facing viewer attach to that box that reports no
  interaction after the release, while the session had no turn or open work
  since, is refused with 429 (`details.viewerRefusal: "viewer_idle"`), so an
  unattended page or an old client re-attaching on its own cannot reset the
  idle clock at once. After that window any attach is admitted, so a person
  returning on an older client, or someone else, can warm the box. A page
  that knows the window (`viewerIdleDrainMs` on the attach response) waits for
  the person's next interaction and then re-attaches, which is admitted and
  resumes the box; the record is cleared.
- Over-limit drain. The reaper counts the boxes still warm per workspace
  (`OPENGENI_SANDBOX_MAX_VIEWER_ONLY_BOXES_PER_WORKSPACE`) and per
  organization across its workspaces (the plan tier's
  `viewerOnlyBoxesPerOrganization`, or `pro`'s for a Free or plan-less
  organization that has paid) and, over either limit, drains the least
  recently active boxes, but only boxes nobody has used for at least five
  minutes; a box in active use is never evicted, and admission keeps new
  boxes within the limits.

Sessions with open work are an intentional exception: while a session is
`queued`, `requires_action`, `waiting_capacity` or otherwise open, a person or
the agent may still act, so its viewer-held box is neither drained nor counted.

Every decision is rechecked under the lease lock on the database clock, so a
viewer that reported interaction, an attach or a turn after the reaper's read
keeps the box. Idle drains run before the limits are applied to the boxes
still warm. Drains log `sandbox reaper: drained viewer-only box` with the
reason, inactivity and whether the client reported interaction, and count
`opengeni_sandbox_viewer_only_drains_total{reason}` (`viewer_idle`,
`viewer_workspace_limit`, `viewer_organization_limit`).

**Browsers and desktops on a retired instance.** A browser or desktop
controller runs inside one exact provider instance (`placement_instance_id`),
and nothing rebinds it to a successor. When its lease no longer runs that
instance (the provider reported it missing, a drain or rotation retired it, or
a replacement box was created) the controller is gone: it can no longer
heartbeat, act or end there. Before migration 0883 such a resource stayed
`active` and its interaction holder kept every later box of the sandbox warm,
on every provider. The interaction reaper (`reap_stale_interaction_transitions`)
now closes a live browser or desktop bound to an instance its lease no longer
runs: prepared operations fail, dispatched ones settle `outcome_unknown`, the
resource becomes `lost` with failure code `placement_instance_lost`, and its
controller binding is cleared. The orphan sweep in the same transaction
deletes its holder, so the lease drains by the ordinary idle rule. A resource
on the lease's current instance, or not yet bound to one, is untouched; age is
never the criterion.

**Full browser controllers.** One browser controller runs per workspace and
placement (a Connected Machine or a box). Its browser limit defaults to half
of the machine's memory (or the tightest memory limit on the controller's own
cgroup or any of its ancestors, cgroup v1 or v2, when lower; each hierarchy is
found through `/proc/self/mountinfo`, so a mount of a non-root cgroup or at
another mount point is read correctly) at
300 MiB per browser, about the p90 resident size of live agent browsers, and
never under 8: 27 browsers on 16 GiB, 81 on 48 GiB, 147 on 86 GiB.
`OPENGENI_BROWSERD_MAX_SESSIONS` overrides it. When a create reaches a full
controller, the API saves the least recently used checkpoint-capable browser
on that same controller instance that has been unused for at least five
minutes and has no lifecycle operation in flight, through the same private
checkpoint as an explicit suspend (actor `system:browser-capacity`), then
retries the create once under its own operation. The candidate is claimed
under its row lock: the save is prepared only while the browser is still
active on the same controller instance and generation, still unused since the
cutoff, and free of other lifecycle operations; a browser that was used, saved
or changed meanwhile is skipped, and a browser some other request already
saved never counts as capacity this create freed. Signing the state upload and
provisioning the controller happen before the save is dispatched, so a failure
there returns the candidate to active instead of stranding it in
`suspending`. Up to three candidates are tried; when none can be saved, the
create fails with the controller's `capacity_exhausted` error as before.
Nothing happens below the limit. The saved browser resumes from its working
copy on its next open; a resume that reaches a full controller makes room the
same way, once, without saving the browser being resumed.

Downloads kept when a browser is saved (by capacity, an explicit suspend or a
deadline checkpoint) follow the browser's chat, whoever's request stops it:
a private chat's downloads become files private to that chat's owner, and a
shared chat's become workspace files. The owner is read with system authority
from the chat that created the browser, since a capacity save may come from a
person who cannot see that private chat; the read only decides file
ownership. Keeping downloads runs inside the save's heartbeat, so slow exports
never let the transition expire before capture. Listing and saving kept
downloads read them as the chat's owner only after the request is authorized
for that chat, and nobody is charged for the capacity save's kept downloads.

## Deletion, capture and warm checkpoints

Teardown preserves that authority. Session-tree deletion locks and refuses any
`running` or `stopping` command before cascading session-owned rows. Workspace
deletion takes a separate transaction-scoped background-command advisory prefix
before parent rows; adoption takes the matching shared prefix for both the
owning workspace and a distinct physical control workspace. Active target or
origin references return a typed blocker. Settled cross-workspace origin history
is pruned only at the final successful source-workspace deletion boundary, in
the same transaction as the cascade; a deletion attempt blocked later by leases
or other durable owners leaves that history intact.

Capture preflight and archive fold block on every unsettled admission and live
direct/process holder in the closed write set. Publication is complete only when
that set is proven closed and `archive_generation === workspace_generation`.

**Warm checkpoints run around background commands.** A retained
background command keeps its process holder and parent admission until exit or
loss proof, which for a server or a long benchmark can be the box's whole
provider lifetime. Treating those as in-flight writers can prevent warm
checkpoints for that entire interval, leaving later changes without a recovery
point if the provider instance is lost.
When the provider capture is a point-in-time image of a paused box (Modal native
filesystem or directory snapshots), a warm (turn heartbeat or turn-end) capture
therefore excludes exactly the process holders and parent admissions of active
retained processes, supervised or not, on the same lease epoch and provider
instance.
Modal pauses the whole box while it snapshots, so such a command is frozen during
the read, but a file it was in the middle of writing can be saved half-written;
that trade-off is deliberate, because a possibly torn file beats losing everything
since the last capture. Tar-style captures read files one by one from a running
box and keep every command as a blocker. The same warm point-in-time capture
also runs around viewer and interaction holders (a desktop or terminal tab, a
browser or computer controller): their tunnels can write `/workspace` without a
generation admission and they never release on the capture's schedule, so
waiting for them starved every checkpoint for as long as a tab stayed open.
Warm Modal tar checkpoints also run around browser and computer interactions,
but **not** around viewers or commands. Both the live session and locked lease
must specify tar. A controller can stay open for the entire life of a box.
The ordinary fingerprint checks reject detected changes during the read, but
a stable partial download can still be saved. This is a recovery point only:
publish one generation behind, keep the untracked writer stamp and retry at
the normal interval. Never use this exception to drain or terminate a box.

Object-backed Modal tar streams register a physical reader on the exact lease
epoch, separately from the claim that authorizes publication. The worker renews
it every 15 seconds through upload and publication. A timed-out wait is not a
dead reader: another worker must not start a duplicate transfer. If the worker
dies, the marker expires after 60 seconds without renewal and the existing
takeover checks apply. Renewals stop at the hard capture bound.

A request willing to wait can instead revoke an ordinary, unpublished read
under the admission lock. This also lets a resumable idle drain re-arm. The
old reader may finish, but cannot publish over that work or stop the box.
Probes, native snapshots, reduced saves, scheduled rotations, group teardown
and already published drains keep their existing fences.

Every other holder (direct request, sibling turn, any other process), every
in-flight request (including a command's own stdin write) still blocks. A
supervised command allows only this warm concurrent capture: migration 0685
narrows its lease guard to exactly the claim marked concurrent and the warm
fold one generation behind, so no drain, enrollment or termination can follow
without its receipt.

A claim taken while such a command, viewer or interaction was attached records
itself in `archive_capture_concurrent_capture_id` (migration 0659). No new process
or admission can appear while a claim is held, so this is exactly the condition
under which the snapshot may miss later writes. Because viewer writes do not move
the generation, a complete archive is not proof of a clean box while a viewer or
interaction is attached: the claim returns `clean` (no capture) only when the
archive is complete and no such writer is attached. Only the warm publication may publish
such a claim, and it records the archive one generation behind the workspace
(`archive_generation = workspace_generation - 1`): the checkpoint is a real
recovery point but never complete, so periodic captures continue at the
configured interval, and a restore after provider loss takes the ordinary
checkpoint-continuity lane with its discontinuity warning instead of claiming the
newest files. A draining publication refuses it (the claim is released and the
drain recaptures the now-quiet box), a drain takeover requests a fresh provider
snapshot instead of replaying it, and a provider loss never records it for late
adoption. Drain capture is otherwise unchanged: it captures the final state and
terminates the box, and only enrolled contained commands are excluded there.
**Boxes no turn holds are checkpointed too.** Turn heartbeat and turn-end
captures only run while a turn is open. Between turns a box stays warm for as
long as something else holds it: an open desktop or terminal viewer, a browser or
computer controller, or a running background command (a server, a build, or a
command the agent waits on with `wait_for_input`). Such a box is neither drainable
nor captured by a turn, so before this change it went uncaptured until the
provider deadline's mandatory save. The same reaper tick that starts the drain
inventory now also starts `sandboxIdleCheckpointSweepWorkflow` (fixed id
`opengeni-sandbox-idle-checkpoints-v1`) on the lifecycle queue. It is a separate
workflow type so the drain workflow's command history does not change across a
rolling deploy. Its DB-only inventory
(`opengeni_private.list_idle_checkpoint_candidates`, migrations 0680 and 1997)
lists warm Modal boxes where:

- at least one holder keeps the box warm (a zero-holder box belongs to its drain),
  no turn holds it, and for tar every holder is an interaction. For native
  snapshots every holder is a viewer, an interaction, or the
  process holder of an active retained process (supervised or not) on the exact lease
  epoch and instance (a direct request or any other process holder blocks);
- no rotation or operator hold is set and no unobservable command drain is open
  (an active supervised process no longer excludes the box, migration 0685);
- the workspace is dirty: `archive_generation` is null or behind
  `workspace_generation`, or `untracked_writer_since` is set;
- no capture and no idle checkpoint attempt (`idle_checkpoint_attempted_at`)
  happened within `sandboxSnapshotIntervalMs`, the same interval that paces turn
  heartbeats. The child stamps its attempt before it does anything else, so a
  box whose claim is refused (an open request, a fenced lease) waits one interval
  instead of being relisted on every tick; the least recently tried boxes are
  listed first.

`untracked_writer_since` records the first time a viewer or interaction holder
was attached since the last successful capture. Lease recompute sets it whenever
such a holder is present and keeps the oldest value; only a capture that did not
run around writers (or a new lease epoch) clears it. A tab opened and closed
between two captures therefore still marks the box dirty, where checking only the
currently attached holders missed it, and the warm-snapshot short circuit
(`leaseMayHaveUntrackedWriters`) honours the same stamp.

When a runnable successor can take the box, turn end defers the ordinary warm
checkpoint. If release exhausts its retries, the worker attempts that checkpoint
before propagating the release error. The same holder, epoch, interval and
writer checks apply. A release that committed despite a lost acknowledgement
does not authorize a new read by the former holder.

The snapshot interval sets the retry cadence, not a guarantee: a blocking
writer or a failed integrity check can delay a save. A turn owns it while it holds the box; the
idle sweep owns it otherwise; a zero-holder box is captured by its drain within
the idle grace. Each listed box gets one child per exact lease epoch
(`sandbox-idle-checkpoint:<workspace>:<group>:<epoch>`), so a sweep that finds
the previous child still running coalesces into it. The child resumes the exact
box by id, never restoring or replacing it, and runs the ordinary warm checkpoint
with an idle owner. In the embedded (single-process) worker the reaper starts
the same children in the background, keyed by the same id, so a slow capture
never blocks the reaper tick. `claimWorkspaceArchiveCapture` with
`idleCheckpoint: true` expects zero turn holders and at least one holder, runs around the same holders and parent admissions as
a warm turn capture, and refuses if any other holder or open request exists.
It also rechecks active operator holds and requested rotation under that same
lease row lock, so a preservation or rotation decision made after inventory
fences the idle child. A turn's mandatory rotation checkpoint remains allowed.
Publication lands one generation behind the workspace whenever a writer was
attached, as above. A clean box, a box no longer warm on that epoch and
instance, and any unsupported capture policy are skipped without a
snapshot. A warm claim whose owner died is left alone until its deadline, and is
then released only if it is unpublished, takeover-safe and no turn holds the
box, so the idle child can recapture it. While a writer stays attached the box
is recaptured once per interval even if nothing changed, because nothing records
whether a tunnel or command wrote.

A warm checkpoint attempt that cannot start increments
`opengeni_workspace_capture_skipped_total{backend,reason}` (once per blocked
attempt, which is every heartbeat while it stays blocked); an attempt that is not
due yet, or whose archive already covers the generation, is not counted.
Admission, ordinary settlement, and yielded-process promotion acquire the
canonical workspace/session/attempt-or-process prefix before the admission and
lease rows. A provider-terminal settlement retries only its idempotent database
transaction on PostgreSQL deadlock/serialization failure; it never reissues the
provider operation. This prevents one parallel completed command and one yielded
command from deadlocking, rolling back one settlement, and freezing checkpoint
capture behind an admission that is no longer physically running.
Late, concurrent, or replayed requests either remain blockers or are admitted
into a successor generation; no admitted operation is replayed after provider
rejection, provider loss, or a failed acceptance fence.

Terminal execution follows the same physical boundary. `terminalExec` does not
return a yielded process: success always carries a numeric `exitCode` and
`running: false`. Timeout or a non-timeout failure after yield first drains the
exact process group and settles retained authority; timeout cannot return while
the process or its durable admission remains live. PTY open returns only after
durable promotion and persistence of its exact process identity, and PTY close
leaves metadata open until exact exit/loss proof exists.

Migration `0117_sandbox_recovery_generations.sql` activates this protocol as a
one-way maintenance cutover. Stop all old API, control-worker, and turn-worker
writers first. A live `opengeni_app` session rejects activation with SQLSTATE
`55000` and the transaction rolls back cleanly. Application/image rollback to an
old writer is permitted only before activation; after activation no old writer
may restart, because there is no mixed-version or down-migration path.
