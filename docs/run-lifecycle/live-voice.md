# Live voice

Realtime voice on a chat: providers, delegation, durable speech and captions. Part of the [run lifecycle](../run-lifecycle.md).

## How live voice runs

The same ordinary session can add and remove a realtime voice
conversational transport without creating a second session, queue, or workflow.
Starting voice freezes native MCP account bindings and personal delegations
from the authenticated request on `session_realtime_modes` (migration 0562).
Live delegation and end/expiry transcript-tail Steer copy that exact snapshot;
they never discover a later participant's accounts. Historical leases retain
their absent bindings and empty delegation receipts. Revocation and physical
provider authorization still run against current authority.
Only the authenticated browser owner/connection is exclusive. Human
composer/queue/Send/Steer, ordinary turns, recovery, compaction, goals, and
maintenance continue through their existing transactions and worker claims
while voice is active. Realtime and ordinary mutations still serialize on the
canonical PostgreSQL locks, but neither becomes an admission fence for the
other. Ending or expiring the owner commits `session.realtime.ended`; an expired
lease is also cleaned up lazily during a normal claim. The lifecycle is
canonical in
`packages/db/src/session-realtime.ts`, `packages/db/src/sessions/claim.ts` (its
steps are in `sessions/claim/`), and `apps/worker/src/workflows/session.ts`.

The ordinary web session composes this durable mode through one lifecycle
controller and a selected provider transport. Connected Codex keeps its native
WebRTC/V3 transport unchanged. AI Gateway models mint a single-use short-lived
browser token, connect through Gateway's normalized realtime WebSocket, and
translate only at the edge into the same pinned V3 bridge. Both therefore share
the same owner, connection epochs, ledger, context projection, delegation/Steer,
tail handoff, heartbeat, rotation, and recovery semantics. The already-mounted composer, Send/Steer,
model/reasoning/tool configuration, and queue mutations remain available while
voice is active. Its only persistent surface is a split voice action beside
Send: the primary click starts or ends the call, while the disclosure holds the
supported realtime-model choice, connection status, recovery actions, and dev
diagnostics. Realtime-model choice is intentionally independent from the
ordinary session model and remembers the user's last workspace choice. The
catalog groups Opengeni-managed Gateway, Connected Codex, and workspace-owned
Gateway models; unconfigured credentials remain visible but disabled.
The owner operation and browser proof are
scoped to session storage and never rendered or logged. Reload replays that
same operation and rotates only the dead browser connection. Without matching
proof, the surface truthfully remains lost-owner until an end/expiry event;
there is no status API or newly invented logical mode. Canonical:
`packages/sdk/src/codex-realtime-controller.ts`,
`packages/sdk/src/realtime-websocket-transport.ts`,
`packages/react/src/realtime/realtime-control.tsx`, and
`packages/react/src/app/routes/session.tsx`.

Codex Live and Azure live voice negotiate WebRTC. Every other voice model uses
one WebSocket path: `POST …/realtime/websocket` asks the provider registry in
`apps/api/src/realtime-websocket.ts` for the model's provider, which mints a
short-lived client secret and returns the socket URL, subprotocols, wire
dialect (`openai` or `ai-gateway`), and the complete session update the browser
sends unchanged. The browser transport only speaks the two wire dialects; it
holds no provider-specific configuration. A new OpenAI-compatible provider is
one registry entry. `/realtime/gateway` and `/realtime/supergrok` remain as
aliases of the same handler for older clients.

These providers delegate through one `delegate_to_session` function tool. The
browser answers that call at once with a fixed "running, answer not known yet"
output and later sends the agent's answer as its own `<execution_result>` user
item plus a response request; progress is held as `<execution_progress>`. A
delegation is never left as an open tool call while the agent works: Eleven
Realtime waits only about 20 seconds for a tool result before letting the model
continue without one (which then invented answers) and drops a later result
for that call. Canonical: `packages/sdk/src/realtime-websocket-transport.ts`.

Eleven Realtime (`workspace-elevenlabs/eleven_realtime_v1_max`, the default,
and `…_v1_mini`) is one such entry, billed to the workspace's own ElevenLabs
API-key connection (`api.elevenlabs.io`, credential role `elevenlabs`). The
mint is authoritative: ElevenLabs applies the minted instructions, delegation
tool and audio settings at `session.created`, so the entry returns no session
update. ElevenLabs accepts only `semantic_vad` turn detection (we use high
eagerness). Its conversation language (`audio.input.transcription.language`)
sets both what the model hears and the language it replies in; without one it
guesses, and for example hears Norwegian as Danish and answers in Danish. The
catalog therefore lists the 90 languages Eleven Realtime accepts as the
model's `languages`, and for such models the browser sends the person's
language with every connect request: their choice from the voice menu's
Language page, else the app locale, else the browser language. The broker maps
that BCP 47 tag to ElevenLabs' code (`nb-NO` and `nn` become `no`, `pt-BR`
becomes `pt-br`) and omits an unsupported one, since ElevenLabs refuses unknown
codes. Models that detect the spoken language are sent none. Its transcripts
carry expressive audio tags such as `[calm]`, so the answer sets
`transcriptAudioTags` and the browser strips them before ledger sync.

Voice settings are generic across WebSocket providers. Each registry entry
declares what it offers (`voiceOptions`): Eleven Realtime takes its built-in
voices (default `brian`) or the id of any voice in the ElevenLabs account's My
Voices (`customVoice`; a voice-library voice must be added there first, or
ElevenLabs rejects it and the connect fails with
`ELEVENLABS_REALTIME_VOICE_UNAVAILABLE`), a conversation language and turn
eagerness (`low`, `medium`, `high`; default `high`); AI Gateway models
take their upstream family's built-in voices (OpenAI or xAI); SuperGrok takes
the xAI voices (default `eve`). Speed is not offered: no provider accepts it on
this path. The realtime model catalog lists these as `voices`, `customVoice`,
`languages`, `turnEagerness` and `voiceDefaults`, plus the workspace's saved
values as `workspaceVoiceSettings`. Workspaces save settings per model in the
workspace setting `realtimeVoice` (merged per model id; `null` removes one),
from Settings > Models > Voice or `updateWorkspaceSettings`. A connect request
can carry its own `voiceSettings` (an embedding app's settings, with the
language the person picked in the voice menu on top). The broker resolves each
field from the request's `voiceSettings`, else the workspace's setting for the
model, else the provider default; the language falls back further to the
request's `language` (the person's app language). A value the provider does not
offer is dropped, never sent. The workspace read runs alongside the provider's
credential load, so it adds no time to connecting.

Voice startup overlaps its waits. Starting voice from the new-chat page calls
`prestartSessionRealtime` right after the session is created, so begin,
negotiation and the socket open while the session page loads; that page's
`useSessionRealtime` adopts the running controller (same workspace, session and
model) and consumes its `?realtime=` autostart instead of starting a second
call. The controller asks for the microphone alongside the begin request, and
the WebSocket transport prepares capture while the server mints the provider
session; audio is sent only once the socket is open and configured. Capture
uses an AudioWorklet that sends 20 ms frames (a 4096-sample ScriptProcessor is
the fallback where blob worklet modules are refused), so the provider hears the
end of speech without waiting for a large capture block. A delegated turn's
result is pulled as soon as the session reports the turn's outcome (agent
message completed or a terminal turn event); the one-second ledger sync remains
the fallback.

Finite provider calls are hidden behind connection generations, not new
realtime modes. On Opengeni's configured conservative proactive-rotation interval, or after a dead or
disconnected peer, the controller reuses a healthy microphone stream and
negotiates one replacement beside the active connection. PostgreSQL permits
exactly one `active` connection and one `negotiating`/`ready` replacement for a
mode. The browser activates the replacement only after its data channel opens;
that transaction advances the connection epoch, retires the old row, and keeps
the same realtime id, owner, lifecycle, and durable V3 ledger. During rolling
deployment, clients that omit the new browser-activation marker retain the old
immediate-activation behavior; hardened clients always require the two-phase
proof. Startup replay and Opengeni client-delivery ACKs remain bound to the promoted connection,
and browser generation fences make late answers, duplicate callbacks, and old
peer events inert. Failed preparation leaves the old healthy peer active;
recovery uses bounded backoff and terminal conflicts permanently stop its retry
loop. Stop, reload without owner proof, and concurrent timer/network failure
all abort pending negotiation and release peers, timers, media, and playback.
A due proactive rotation waits for a quiet moment instead of cutting the voice
off: the voice is not speaking, no reply audio is playing (transport-buffered
playback, or received WebRTC audio energy), every update sent to the connection
is confirmed delivered, and neither side has said anything for three seconds. It rotates anyway five
minutes after it fell due (twenty minutes into the connection by default),
which stays well inside the shortest documented provider session lifetime
(Azure OpenAI Realtime's thirty minutes). Recovery from a dead or disconnected
peer is never deferred.
The same-browser owner record also carries a versioned, bounded delegation
replay journal. A delegation snapshot is written before it enters the bridge
queue; successful sync advances the journal from the exact pending entry to its
accepted item identity before in-memory acknowledgement. Reload recovery
requeues pending snapshots without rereading host context and suppresses
accepted provider duplicates. Malformed, normalization-changing, oversized,
over-count, or unwritable journal state fails closed and stops that connection
generation instead of mutating or dropping durable work; terminal mode
settlement removes the owner record and journal together.
The browser installs a raw listener synchronously when `oai-events` is created,
before any asynchronous negotiation. Its activation FIFO excludes audio deltas,
rejects malformed or over-1-MiB events, and is hard-bounded to 256 entries and
16 MiB; crossing either bound aborts that generation instead of dropping and
continuing. Negotiation plus channel-open has one abortable 20-second deadline
under the 30-second mode lease. Activation drains the early FIFO and swaps to
the direct bridge listener synchronously, with no await gap or duplicate.

Microphone and audible output are separate truthful states. Permission denial,
missing device, acquisition failure, and an ended track have deterministic
non-secret codes; a lost track is reacquired before recovery can claim input is
healthy. Remote playback never disables or serializes microphone input, so
native full-duplex GPT-Live barge-in remains provider-controlled. If browser
autoplay rejects `audio.play()`, the existing connection remains live but the UI
announces audible output as blocked and offers a user-gesture retry; retrying
playback neither begins another mode nor negotiates another provider call.
Diagnostics distinguish permission, device, autoplay, negotiation, rotation,
reconnect, lost-owner, and terminal-stop transitions without SDP, credentials,
audio, or transcript bodies.

Deployment-funded live voice (hosted Azure GPT Live and the Opengeni-managed
AI Gateway models) is credit-gated and time-metered; connected Codex, SuperGrok,
and a workspace's own Gateway key are paid by the workspace and are not.
`packages/core/src/domain/realtime-voice-billing.ts` owns it. While credit
billing is active (`OPENGENI_BILLING_MODE=stripe` or
`OPENGENI_USAGE_LIMITS_MODE=managed`) such a model is offered and startable only
when configured, priced (`OPENGENI_AZURE_LIVE_PRICING_JSON`,
`OPENGENI_AI_GATEWAY_REALTIME_PRICING_JSON`, `OPENGENI_OPENAI_LIVE_PRICING_JSON`),
and the account has spendable
credits. Begin and every provider connection mint run the same admission and
refusal codes as voice input (`insufficient_credits`, `allowance_exhausted`,
`monthly_model_cost_limit`); an unpriced or unconfigured model is
`realtime_voice_unavailable`. Metering uses only server-observed time: each
issued connection is billed per started minute from its claim until it closed,
bounded by the owner's last heartbeat (an expired lease is never billed past
it) or the owner-proven end. Each (connection, minute) is one idempotent
`model.cost` receipt plus one post-use debit, so Insights shows it. Settlement
runs at mint, every heartbeat, and end. When the balance is no longer positive
at a heartbeat, the server stops extending the lease and returns a `stop`
instruction; the browser drains final speech and ends the call, and an ignoring
client lapses within the remaining lease. A balance may end at most about one
minute negative. The server cannot cut the provider media itself: a client that
stops heartbeating keeps its provider connection open unbilled until the
provider's own session limit.

Live video is the one client-reported input. On a model that takes video, the
heartbeat carries `videoActive`; the server stamps when it first heard video
on and off (`video_intervals` on the connection) and adds one idempotent video
uplift receipt (`voice.realtime_video:<connection>:<minute>`, the configured
`videoMicrosPerMinute` minus the voice price) for each started minute that
overlaps an interval. A client that hides its video avoids only the uplift,
never the voice minute. See `docs/design/realtime-model-capabilities.md`.

Codex persists provider `turn.done` events as complete role-bearing turns;
its live transcript deltas remain non-authoritative. Azure GPT Live instead
provides timed transcript fragments. Its adapter preserves their observed order
as `transcript.segment` entries tagged `provider_fragments` and
`application_segment`, without inventing finalized provider turns. The adapter
drains through `session.closed` (or transport close), then persists received
fragments before replacement startup history is read or the mode ends. A close
timeout stays uncertain and retryable. Old provider-session delegation IDs become
general context on the replacement; durable task identity remains unchanged. Each `delegation.created` carries the bounded finalized
dialogue since the previous delegation and records its transcript fence. When
voice ends, the browser first seals and durably drains every already-parsed V3
event. The same end transaction then selects only finalized transcript after the
latest delegation fence, excludes a late user `turn.done` already represented by
that delegation, renders a bounded Codex-style XML tail, and submits it through
the canonical ordinary `Steer` path. The associated
`session_realtime_context_projections` row is idempotency/audit provenance for
that durable tail turn; workers perform no hidden next-turn injection. An empty
tail, or one with no finalized user transcript (assistant-only voice chatter), creates no turn. The tail's instruction says its assistant lines are what the
voice already said aloud: the agent continues any work underway, handles only
what the voice left undone (a request it said it would pass on, a question it
left open) and never answers again what the voice answered. When nothing was
underway and nothing is left, the agent ends with `NO_REPLY`, so the chat shows
only the hand-off notice while the call stays in the agent's history. A later voice call receives both bounded durable session
history and bounded prior finalized voice turns as inert, role-labeled startup
context with an explicit silence instruction. Startup history is conversation
only: the user's own words and the assistant's replies from the live
(post-compaction) history. The compaction checkpoint summary and the agent's
developer context items (governance, Skill catalog, filesystem, instruction
diffs, final-reply nudges) never reach the voice, and the voice instructions say
any status, plan, result or approval in that history may be out of date and is
never the current state. That chat reaches the voice as one developer item, a
role-labeled transcript, never as user and assistant items: a voice provider
treats a user item as speech it may act on, and Codex Live relayed the chat's
newest typed request to the agent seconds into a call as if the person had
just said it. The newest messages that fit the startup budget win.

The bridge admits a delegation at once when the person was already heard on
that provider connection: a non-empty user or streaming input transcript, or
the provider's voice activity detection (`input_audio.speech_started`, which
the WebSocket adapter forwards; Codex Live sends none). A new connection
starts from earlier conversation only, so a delegation that arrives before
that is held. It is admitted only when a later transcript of the person's
words covers it: the same words ignoring case and punctuation, the request
within the person's words, or at least half of it already transcribed while
they speak. Voice activity after the delegation, or unrelated words such as
"hello?", never admit it, since they cannot have caused it. After three
seconds without a covering transcript, or when the connection is sealed, it
starts no turn: the snapshot counts it (`unheardDelegationRefusals`,
`lastIgnoredEventType` `delegation.created.unheard`), and the voice gets a
commentary note that nothing was handed over and to ask the person to say it
again if they did just ask for something. This is a guard, not a guarantee:
a held request the person really made and whose transcript never covers it is
refused, and the voice asks again. A rotation waits while a delegation is
held. Canonical:
`packages/sdk/src/codex-realtime-v3.ts`,
`packages/db/src/session-realtime-context.ts`, and
`apps/api/src/session-realtime-context.ts`.

A provider `delegation.created` uses the same execution path as a human change
of direction. After exact owner, active connection epoch, and provider-start
proof, one transaction ledgers the call and invokes canonical prompt `Steer` on
that same session with a service initiator and immutable realtime provenance.
Idle work queues normally; active work is superseded/interrupted; queued work is
reordered by the existing Steer semantics. The call row links one-to-one to the
turn for terminal result/error projection. Invalid calls receive a deterministic
outbound error; transient admission failure rolls call and Steer back together.
A delegation that repeats the conversation's latest delegation is not a new
request: when that delegation's turn is still working, the relayed
`inputTranscript` is byte-identical, the model context is the turn's own and no
user transcript arrived between them (one a delegation already covers does not
count), the call admits no Steer and creates no turn. The running turn's link
moves to this newest call, so its progress and result answer the latest
provider handoff, as a provider routes a handoff's output. Otherwise each
repeat would supersede the work it repeats before it could answer.
No separate realtime worker-claim exception or voice-only turn semantics exist.
Completion, failure, and cancellation atomically append one turn-linked
`delegation_result` or deterministic `error` while that exact realtime
delegation remains active. Steer is session continuation: realtime receives the
accepted direction and later agent stream through session context, with no
synthetic stopped/error message. Progress uses commentary
`delegation.context.append`; completion uses speakable
`delegation.context.append`. Work that predated voice, was sent by the
human composer, or belongs to a prior voice call instead follows the active
session-wide route: commentary progress and speakable terminal output use
`session.context.append`. A completed turn's answer is its `output`, else the
`reply` `turn.completed` recorded, else the verbatim `reply` of the
`wait_for_input` call that ended it. That last one reaches only the voice, so
a turn no person's message started (for example one that placed an agent call
and waited with its brief as the reply) is heard, while `turn.completed` still
records `reply` only for a turn that answers a person's message.
Pending `agent_message` and `child_terminal_result` updates, which wait for the
session agent while voice holds its turns, reach the voice without a channel in
a typed `<session_agent_inbox>` envelope: input for the agent, never the
voice's own status or result to say. Accepted human Send/Steer is mirrored once through
that same session-wide route without a channel, in a typed envelope saying it
was already accepted by execution; voice therefore understands the change but
does not delegate it again. The browser durably ACKs receipt of each row from
Opengeni.

Work that cannot run produces no progress or result, so each ledger sync also
compares the session's present wait (a capacity wait or an admission block) with
the last wait notice in the call's own ledger and appends a notice only when
they differ: waiting with its reason and any known reset, then running again,
replaced or ended. This covers a wait that began before the call, and every
voice provider. An unchanged wait is not repeated. A changed reset time is
restated once without a speakable channel, and so is the wait on a replacement
connection whose predecessor already took the notice. "Running again" waits
until the turn has run for a few seconds, so a release that falls straight back
says nothing. A turn that then waits for the person's answer or approval ends
the wait without a notice, because the voice hears that request itself. While
the chat, a parent chat or the workspace is paused, held work is told as paused,
without a reset time, and nothing is told as running. Waits for a personal machine's owner and transient provider
retries are not told. Canonical: `packages/db/src/session-realtime-work-wait.ts`.

A chat whose agent lacks the `privacyFacts` capability may not have its model
or provider named, so there the voice gets a neutral wording: the work waits,
any known reset, and whether it continues by itself or needs someone who
manages the app. Refusals and the error of a delegated turn that failed or was
cancelled follow the same rule, and causes that read the same
count as one wait. The choice and every text live in
`packages/db/src/session-realtime-work-wording.ts`. Notices have numbered
operation ids, so a sync finds the last one by index and never reads the ledger.

Pinned V3 exposes no provider receipt for either append event, so
the bridge records provider delivery (`providerAckedAt`) itself: a row fully
handed to an open event channel counts as delivered once that connection
stayed healthy (channel open, nothing buffered, transport reporting connected)
for five seconds after the send. The record rides the next ledger sync with the
receipt ACK, and a planned rotation flushes it before the replacement is
claimed. Connection claims and later syncs select only rows without that
record, so a replacement provider conversation is never sent what an earlier
connection of the mode delivered; its startup context (session history and the
recent voice transcript) already carries that. A row sent into a connection
that fails within the confirmation window, a partially sent row, or a delivery
the browser could not record before the connection ended stays unrecorded and
reaches the next connection once, so delivery remains at-least-once across
connection loss. A live bridge also suppresses repeat sends within its own
generation. Stale connection identities cannot advance either ACK. No child
session, fork, handoff framework,
or after-commit admission loop exists.
