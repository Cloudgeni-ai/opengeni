# `@opengeni/browserd`

Placement-resident browser controller. It launches and owns the managed
browser, target generations and operation receipts, and exposes only Opengeni
interaction contracts. CDP endpoints are not product APIs.

Observations and DOM reads leave out the values of fields that standard
markup marks private: password inputs, the `current-password`,
`new-password`, `one-time-code` and `cc-*` autocomplete tokens, hidden inputs
and explicit private markers (`data-private`, `data-sensitive`,
`data-opengeni-private`). The field stays present, labelled and fillable.
Nothing is guessed from names, ids, placeholders or labels, and nothing is
remembered: there is no memory of page-found or typed values. A read-only
renderer snapshot finds these fields in frames and author shadow roots,
including closed roots; a frame whose snapshot fails is read without it, so a
read is never withheld. Screenshots, live-view images, recordings and
clipboard copies are never refused. A fill accepts formatting-only digit
grouping (a card widget inserting spaces) in any field.

Attached Chrome extensions still advertise the DOMSnapshot privacy
capability, but the agent no longer requires it: with an older extension the
snapshot fails and the read continues.

Browserd starts Chrome or Chromium itself with a private profile and a
loopback-only DevTools port, and is the browser's only CDP client. It connects
without an Origin header, attaches each
page target independently, and owns semantic observation, action dispatch,
screenshots, and live frames. Mutations serialize per target; different targets
remain concurrent. Live-frame subscribers share one target screencast, receive a
latest-frame-wins stream, and every upstream frame is acknowledged immediately.

Page-inspection and input CDP command deadlines report `tab_not_responding` with
close-and-reopen (or manual reload) guidance, not browser loss or a generic network failure. This is a
definite diagnosis that the tab did not answer in time; it does not prove why
(a hung renderer and an excessively slow page can both cause it). Reads and
pre-input failures are non-retryable until explicit recovery. Browserd does not
reload, close, replace the browser, or replay input automatically. Healthy peer
tabs remain available. If input was already sent, the receipt retains
`outcome_unknown` with the same `tab_not_responding` diagnosis and warns not to
repeat the action. Actual socket loss remains a separate transport failure.

A tab whose renderer has crashed (including a restored tab that crashed before
anything attached to it) reports `tab_crashed` with open-a-new-tab guidance as
soon as an operation touches it. It is definite and non-retryable; browserd
does not close or replace the tab.

Managed Chromium launches request a 64 MiB HTTP disk-cache budget instead of
Chromium's host-disk-derived default. This bounds disposable response caching,
not cookies, IndexedDB, service-worker storage, downloads, or total profile size.
Chromium manages eviction; this is not a hard filesystem quota and does not
retroactively clean running profiles. Attached human browsers are unchanged.

Launches also name the cache directory: `browser-cache` next to the profile,
inside the session directory. Without it, Chromium on Linux keeps the caches
of a profile under `~/.config` (where the native agent keeps browser state) at
the same path under `~/.cache`, which nothing removed when a session ended.
The caches follow the session's lifecycle, not a size limit: they go when the
session directory is removed, and when a browser stops while its session is
kept (an idle stop, or an end that keeps the profile) only the caches go. The
profile, journals and downloads that a resume, a saved identity or a working
copy needs stay. A checkpoint never carried the caches, and a working copy
leaves `browser-cache` out. At startup the controller drops the caches of
every session whose browser is not running, including those earlier launches
kept in the profile or under `~/.cache`, and removes the `~/.cache` folders of
sessions that already ended. A browser still running from before (handed off
across an agent update) keeps its caches until it stops.

Nothing browserd starts outlives every controller. A managed browser, an
isolated Linux desktop's helpers and a Lightpanda server each carry a lease
file that their controller renews every minute, and a small POSIX `sh` guard
started with them stops them once the lease has stayed expired for two
minutes of the guard's awake time. A browser started through its launch
wrapper (Linux, and headless or offscreen macOS) gets its guard inside its own
process group and systemd scope; a windowed macOS browser, the desktop helpers
and Lightpanda get a detached guard. A controller that hands a browser off at
shutdown writes the time
its successor would release it as idle, and a successor that adopts the
browser renews the lease; so a browser whose machine never runs browserd again
(an agent stopped or uninstalled, a controller killed) exits about when an idle
release would have stopped it. See
[`process-lease.ts`](src/process-lease.ts). On Windows nothing is handed off,
and Chrome stays in the job that ends it with its controller.

On Linux, managed Chrome stderr drains through a FIFO and retains its final
65,536 diagnostic bytes. Browserd prefers `gnutail` on PATH when installed,
then uses `tail` on PATH or the existing `/usr/bin/tail` / `/bin/tail`
fallbacks. The selected implementation must correctly bound pipe/FIFO input:
uutils coreutils 0.8.0 can exceed that cap; hosts using it need a working GNU
`gnutail` on PATH (or a corrected `tail`). Browserd does not install tools or
probe their versions at launch.

One `BrowserSupervisor` hosts many independently fenced `BrowserSession`s on a
placement. Each session has its own browser/profile/socket directories, driver,
target queues, and SQLite WAL operation journal. A prepared receipt is durable
before dispatch; restart settles a prepared operation as failed and a dispatched
operation as `outcome_unknown`, without replaying either command. Session state is
retained for restore unless its lifecycle owner explicitly ends and removes it.
Recovery scans receipts with bounded keyset reads inside one atomic transaction,
avoiding simultaneous raw-row and duplicate observation collections. Corruption
in a later receipt rolls back earlier recovery changes.

An explicit recovery request can reuse an eligible managed Chromium working
directory after controller restart. Its internal launch journal binds the exact
session/controller, current tokens and placement, directory identity, launch
settings, and owned process birth/executable/CDP endpoint. Recovery attaches to a
proven live process, or launches only after complete proof that the old process
and other profile writers are absent. Unsettled launch receipts prevent another
launch. Attached browsers, ephemeral contexts, and unattested directories do not
enter this path. Accepted interaction commands remain replay-only receipts.
Graceful controller shutdown suspends an eligible runtime by detaching only its
own CDP transport: the browser keeps running with its tabs and unsaved page
state, and the next controller (a restart, or a later release of the agent)
adopts that same process. Live reattachment works for headed and headless
browsers. Besides the receipt's process proof, the profile lock must still
name the browser. If its launcher daemon is still running, it must be the
browser's direct parent and the only live record in the exact private socket
namespace; it is recorded by its own running executable, so a launcher from an
earlier release is adopted too. A launcher that was killed (for example with
the rest of a stopped service) leaves the proven browser adoptable on its own;
a stale record whose PID now names an unrelated process is refused. Initial
headless macOS attestation cross-checks the profile lock and CDP browser PID
with that lineage, process birth and executable. Retirement closes the proven
processes; uncertain predecessor cleanup retains the directory and holder for
retry, including after a proved browser stop.
Explicit close records retirement before process cleanup. If retirement
settlement fails, other stores close while the exact directory and cleanup
holder remain available for retry; removal requires completed retirement and
closed journals.

The API's existing missing-active-controller path sends this recovery intent for
managed Chromium private profiles after rechecking source access and exact
controller, token, placement, route, and holder authority. Refused or uncertain
recovery never falls back to a fresh create or saved-profile restore.

Each Browser/Computer journal authority retains at most 10,000 operations and
256 MiB of serialized receipts (64 MiB per receipt). Inserts and settlements
evict the oldest terminal receipts until both limits fit; in-flight records
are never evicted. If they prevent a write, the transaction fails without
partial eviction. These are receipt-retention limits, not changes to model
history. SQLite files may retain previously allocated free pages, so lowering
a limit does not immediately shrink an existing file. End/remove reclaims the
session directory. The SQLite receipt format remains compatible.

Settled interaction receipts use the same authority-scoped SQLite journal for
on-demand replay. Controllers retain a content digest rather than a second full
receipt in memory after successful terminal persistence. Replay validates the
full stored receipt; a missing/corrupt record cannot trigger repeated input.
Failed persistence preserves the existing controller-lifetime RAM fallback.

When an ephemeral Chromium pool terminates, its lost sessions settle pending
receipts and retire their runtime and journal handles. New admission joins that
cleanup before checking capacity. Healthy peers remain active. Retired sessions
are no longer queryable as active resources; their receipt files and issued
generation markers remain on disk, and the same session identity cannot silently
launch a replacement browser. Failed cleanup remains visible and must succeed
before its capacity is reclaimed.

During profile restoration, saved `blob:` previews and `chrome-error:` documents
become inert explanatory tabs: their old process-local contents cannot be reopened.
They retain separate tabs and selection instead of failing the entire restore.
Ordinary URLs and durable profile data restore normally; the immutable source
checkpoint is unchanged. This does not turn other navigation failures into success.

Profile capture closes Chromium to archive its on-disk state, then restarts it
when requested. It preserves durable site data, not the live page's DOM or
JavaScript heap. Unsubmitted form values may be lost during both save-and-restart
and suspend/resume. The viewer explains this beside profile Save. Automatic
idle cleanup must not treat a successful profile capture as proof that unfinished
page work is recoverable. `test/state-restore.e2e.test.ts` exercises this boundary
with real browser input as well as cookies, local storage and IndexedDB.
On macOS, capture omits the root `RunningChromeVersion` symlink generated for
Chrome app shims. It never follows that link; same-named nested files remain
profile data, and other symlinks still fail capture.

A batch is not a transaction. If an action completes and a later action has a
definite failure, its receipt remains `outcome_unknown` and reports the completed
action count and later error code; this is not evidence of controller loss.
Re-observe the target before continuing, and do not replay the batch. A definite
failure on the first action still returns `failed` with its original error code.

Chromium `upload` accepts either a file input or the visible control that opens
its native file picker. Files remain workspace-staged and selection uses the
browser's native input/change events. Picker interception lasts only for that
serialized action, stays within the control's frame, and refuses selection if
that document changes. A single-file input rejects multiple files; directory
pickers are unsupported. If a click produces no picker or opens a JavaScript
dialog, its receipt reports `outcome_unknown`, not controller loss: inspect the
page and do not replay the click. Lightpanda retains direct file-input uploads;
attached-browser upload availability still follows the placement capability.

For custom listboxes, `press` with a locator explicitly focuses that element
before sending the key. After opening a menu, omit the locator to navigate its
existing focus within the same fenced target, inspect the intended focused
option, then confirm. Re-targeting the trigger can reset focus or fail when the
open menu hides that trigger from the accessibility tree. The `select` action
requires a native HTML select; an ARIA combobox role alone is not sufficient.

The optional Lightpanda 0.3.5 engine supports `fill` and `type` only in editable
text inputs and textareas. Browserd rejects typing into rich-text editors,
read-only fields and other unsupported focused targets before sending text:
Lightpanda otherwise acknowledges `Input.insertText` without editing them.
Choose Chromium for contenteditable workflows; browserd never replaces page
text or synthesizes an input event to disguise unsupported native editing.
Back/Forward history is also refused for Lightpanda: its pinned implementation
mixes iframe URLs into main-page history. Navigate to an explicit URL or use
Chromium for history-dependent workflows. Refusal leaves the current page intact.

Live-view grants advertise `focusedInputObservations` only when the driver
supports the optional `observationMode: "input"`. A left pointer click then uses
a bounded isolated-world focus probe: ordinary clicks return no observation,
while a native select or child-frame focus hint requests the existing redacted
semantic snapshot. Only a snapshot identifying a focused native select is
returned. Optional metadata failure never changes a completed click into a
failed mutation; clients retain explicit observation as a fallback. Agent
actions keep the default full observation behavior.

The compiled `opengeni-browserd` placement service exposes the supervisor through
one versioned HTTP/WebSocket protocol on port 7682. An owner-only file supplies
the placement admin credential; each session receives independently rotatable
control and view credentials. View authority can list/observe/debug targets,
fetch bounded screenshots, and consume a latest-frame-wins binary stream. Control
authority additionally opens/selects/closes targets and submits the same fenced
`BrowserActionCommand` used in-process. Admin authority alone creates, rotates,
lists, and ends sessions. Browser origins are deny-by-default and explicitly
allowlisted; non-browser placement clients omit `Origin`.

Control clients can explicitly open a tab through
`POST /v1/browser-sessions/:id/targets/open-with-inventory`. It returns the owned
tab inventory with session/controller and target/document generations after
navigation, without collecting an accessibility tree. The ordinary tab-open
route still returns its page observation. An unsupported controller refuses the
inventory route; a failed or uncertain open is never replayed on another route.

Both canonical sandbox images compile the service from this package and install
an exact Chromium/Chrome package version.
The runtime starts the service idempotently under a placement lock, authenticates
readiness using the file-only admin credential, refuses a foreign listener, and
stops only the exact recorded executable/PID.

Sandbox startup places the service below `opengeni-command-supervisor service`.
Provider exec processes may bypass the image's entrypoint init; the local
subreaper collects detached browser descendants after crashes and normal close.
When browserd exits, including SIGKILL, it terminates and reaps remaining
descendants before exiting itself. Killing the supervisor itself is outside
this guarantee and requires sandbox teardown.
The PID file continues to identify browserd itself, preserving authenticated
readiness and exact-process shutdown checks.

`bun run --cwd packages/browserd test:e2e` includes the opt-in context pool's
real Chromium acceptance tests. They fill all six slots, verify same-origin
cookie/localStorage/IndexedDB and target isolation, reject a seventh context
without evicting peers, and keep rendering after one actor ends. The supervisor
test closes one shared browser, checks that its actors become terminal without
restoration, and verifies that another authority partition remains usable. Set
`OPENGENI_BROWSER_EXECUTABLE` to the test Chromium executable, as in CI. Pooling
still requires explicit opt-in; its contexts share a crash boundary and cannot
replace durable profiles or an OS security boundary.

Chromium main-frame reference actions revalidate the exact observed node through
a single-node accessibility read before input, retaining document/ref checks
and native hit testing. Other frames, semantic locators and engines still use
full-tree resolution. Full post-action observations are unchanged; this removes
redundant page-wide reads without acting on cached node state.

## Source layout

Four large classes are built from layers. Each layer is a class in its own
module that extends the layer before it and adds one responsibility, so a
method sits in the module named after what it does, and may use only its own
layer and the ones before it.

| Entry | Layers, first to last |
|---|---|
| `src/cdp-driver.ts`, `AgentBrowserDriver` | `cdp-driver/`: `state`, `page-diagnostics`, `connection`, `page-commands`, `frames`, `viewport`, `frame-stream`, `attachments`, `accessibility-reader`, `page-reader`, `navigation`, `element-resolver`, `action-points`, `pointer`, `forms`, `transfers`, `actions` |
| `src/supervisor.ts`, `BrowserSupervisor` | `supervisor/`: `state`, `runtimes`, `idle-release`, `tab-operations`, `working-copies` |
| `src/server.ts`, `BrowserControlServer` | `server/`: `state`, `sockets`, `sessions` |
| `src/cua/backend.ts`, `CuaComputerBackend` | `cua/backend/`: `native-session`, `windows`, `observation`, `operations` |

The other modules in those folders are functions, types and limits without
driver state.

## Journal recovery memory benchmark

Browser/Computer controllers consume the recovered records synchronously inside
that transaction, retaining replay descriptors one at a time. Restart no longer
materializes all retained observation graphs into an intermediate array. Failed
controller initialization rolls back recovery and closes the scoped iterator.

For an opt-in synthetic restart-memory comparison, run each mode in a fresh Bun
process against the same fixture. This seeds 1,800 receipts with 1,000 semantic
nodes each (roughly 223 MiB on disk); the baseline can consume several GiB of RAM.
It never launches a browser or uses real session data. Both modes verify every
replayed receipt against the restored digest. Compare Linux `maxRSSKiB` on the
same host; this measures journal/controller recovery, not browser capacity.

```sh
bun packages/browserd/test/journal-recovery.bench.ts seed /tmp/browser-recovery-bench.sqlite
bun packages/browserd/test/journal-recovery.bench.ts baseline /tmp/browser-recovery-bench.sqlite
bun packages/browserd/test/journal-recovery.bench.ts candidate /tmp/browser-recovery-bench.sqlite
```
