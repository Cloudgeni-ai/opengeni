# Chat titles, Send and the composer

Chat titles, how the browser hands a message to the server, and which model it runs on. Part of the [run lifecycle](../run-lifecycle.md).

## Chat titles

Session display titles are durable session metadata, not a truncation of model
history. Creation and migration use `New conversation` only as the durable
marker that semantic naming is still pending. Human-facing clients render a
short, sensitive-safe opening-prompt preview while that marker (or a legacy null
title) remains. Unsafe leading lines are skipped, so a pasted URL followed by a
normal request still gets a useful immediate label; if no safe prompt line
exists, a short session reference keeps rows distinguishable without exposing
prompt bytes. The preview/reference is display-only, never persisted or searched
as title metadata, and the client naturally yields when `session.title_set`
arrives.

The first-party `session_create` tool is the bounded exception for an
agent-created child: the manager may provide a concise semantic title, and an
omission derives one from the delegated goal or initial message through the same
sensitive-safe automatic-title normalizer. The title row mutation and
`session.title_set` event commit in the child's atomic initial-state transaction,
before its first turn can wake. Public REST/SDK creation does not gain a title
field, and a human title still wins over every automatic write. If every child
candidate is rejected as sensitive or unsuitable, the ordinary pending marker
and first-turn self-heal path remain.

While a session still has the pending marker, and its exact selected first-party
tool and permission policy permits `set_session_title`, the production runtime
removes that operation from the model-visible catalog for the attempt and starts
one bounded, tool-less title request beside the ordinary response stream. The
sidecar uses the same resolved provider and credential authority, receives only
a bounded conversation opener, and is metered as its own model call. It requests
the model's lowest runnable reasoning effort with a 512-token output budget,
which leaves room for reasoning before the title. A response stopped by that
limit keeps only whole words; if reasoning still uses the whole budget, no title
is saved and a later eligible turn retries. Inline `<think>` reasoning before the
answer is dropped. Every provider route sends one direct request outside the
agent runner, as the compaction summarizer does. The main agent does not wait
for a title tool result or make a title follow-up model call. When the main
stream reaches normal settlement, the worker waits for the already-running
bounded sidecar and joins it without cancelling. Exceptional or
cancelled exits abort and join any still-pending sidecar, then persist any
already-completed candidate and checkpoint its separate Codex request custody
before failure settlement tests same-turn recovery. A discarded result can
checkpoint only an observed complete response; a still-pending or unknown
request retains its replay fence. A completed candidate
then uses the canonical title mutation, which updates the session row and
appends `session.title_set`. Generation or persistence failure leaves the safe
pending marker in place, and a human title remains protected from every later
automatic write. Historical fallback sessions therefore self-heal on their
next eligible model turn.

For non-null agent configurations, title generation is a runtime mechanic:
selection of `set_session_title` is not required. Session-control permissions and
the provider-route exception below still apply; null configurations retain the
exact selected-tool rule above.

The managed OpenRouter free route sends no title request at all. A turn whose
resolved provider is the deployment-funded OpenRouter provider serving an
upstream `:free` variant (`isManagedOpenRouterFreeRoute`) spends one deployment
key's OpenRouter per-minute and per-day request limits, which every user's
turns share, so the attempt starts no sidecar, promotes no title tool, and
keeps `set_session_title` out of its catalog while the pending marker remains.
Web, SDK, and Slack keep showing the safe prompt preview. The next eligible turn
on any other route, including a workspace or organization OpenRouter
connection, titles the session.

`OpenGeniRuntime.generateSessionTitle` is a rolling-compatible optional seam.
Older or custom runtimes that do not implement it retain the prior attempt-local
`set_session_title` tool plus a one-shot title request, so an embedding host
does not silently lose automatic naming during an upgrade. That request rides in
the turn's operational notice, a history item stored where it was sent, never in
the system prompt, which must stay identical across turns and requests. That compatibility
path remains serialized; the production runtime takes the parallel path. Neither
path runs on the managed OpenRouter free route.

## Send, the composer and the model label

Ordinary Send acknowledges locally before transport completion. The composer
freezes the exact text, annotations, resources, settings, and one
`clientEventId`, clears the visible draft immediately, and renders that snapshot
directly in chat when admitted toward execution, in the prompt queue when it
must wait behind work, or as `Not sent` after a definite rejection. Rapid
distinct sends keep distinct keys and preserve order: while the first admission
is unsettled, the next Send is provisionally placed in the queue and never
bounces between surfaces. An outcome-unknown retry first reconciles and reuses
the same key; a definite rejection retry receives a fresh key. Newer edits are
a separate draft shadow and survive the in-flight operation and remount. The
optimistic row disappears when the authoritative `user.message` arrives, so
HTTP-first, SSE-first, reconnect, and remount paths cannot create duplicate
visible messages.

The outside and inside composers are separate authorities. Before a session
exists, `new_session_drafts` owns the next session. Inside a session,
`composer_drafts` owns the next message for that actor/session; navigation and
workspace defaults do not copy policy between them. Send/Steer submits one exact
inside draft revision and the server rotates that row to a blank next revision
in the same transaction that freezes the queued turn. A human/operator composer
submission also saves its model, reasoning and latency as the chat's defaults,
with the existing `session.model_settings.updated` boundary. Autosaving alone
does not change those defaults; failed submissions and retries cannot reapply
an older choice. Web and native use this same admission path. Every queued turn therefore
retains its own text, resources, model, reasoning, and latency. Editing a queued
turn checks that exact snapshot back into the inside composer atomically, and a
nonempty composer is replaced only after explicit confirmation. An independent
session fork copies the source session's exact typed reasoning and latency; it
does not invent defaults or consult either composer.

Session detail/list and Insights model labels project the newest turn with a
durable `turn.started` event. Fresh actor drafts, omitted follow-up fields and
voice-end handoffs inherit that same model, reasoning and latency
policy through `packages/db/src/session-execution-policy.ts`, unless a newer
explicit settings/composer-submission boundary selects the stored defaults.
Turns accepted before that boundary cannot undo it by starting later.
Existing drafts and accepted queued turns
keep their explicit settings; a rejected admission never changes inheritance.
The stored session model settings change on an explicit settings command or
accepted composer submission, not merely when a turn starts. API admission freezes its
resolved policy so billing validation and the accepted turn cannot disagree if
another turn starts before the prompt transaction commits. A removed or blocked
inherited model requires a new selection, never a silent switch to the original.

Work that a voice call hands to the session uses the model, reasoning and
latency of the call owner's own composer. Every client with durable drafts
saves a pick there at once, so the server reads that draft for each delegation
and a change during the call applies to the next one. A draft without a pick
follows the chat's policy above. A typed message and a delegation are admitted
by the same function (usage limit, catalog, workspace model policy, spending
limit), and each accepted one counts as one run. A refusal starts no turn, and
the voice receives a `delegation_refused` error entry that says why. Using a
pick by voice does not make it the chat's saved setting. Connector accounts,
Your GitHub included, are those of the newest message the owner typed since the
call began, or else those the call began with. Canonical:
`packages/core/src/domain/prompt-model-admission.ts`,
`packages/core/src/domain/realtime-delegation-admission.ts` and, for accounts,
`packages/db/src/sessions/own-messages.ts`.

On the server, prompt acceptance remains one canonical Postgres transaction:
the user event, physically queued turn, immutable admission routing,
session/queue state, optional realtime mirror, audit receipt,
`agent_run.created` usage fact, and workflow-wake outbox revision commit
together. The response is built from those returned committed rows.
NATS and workspace-control fanout plus the immediate Temporal wake attempt are
scheduled only after commit and are not response-holding; durable event replay
and the wake outbox recover their failures.

One narrow Send exception prevents a conversational answer from getting stuck
behind a wait that has no live attempt. When the active, unpaused branch is in
`requires_action` or `waiting_capacity` (a turn parked on a used-up
subscription or an account to reconnect) and no admission block holds it, a
normal human or operator Send is promoted inside that same transaction to
Steer-equivalent replacement: pending human-input or approval state, or the
capacity waiter with its parked turn, is cancelled, the new prompt is inserted
at the head, and its routing is `accepted_for_steering`. This applies to any
caller holding `session.append`, so a follow-up sent during even a short
capacity wait replaces the parked turn instead of waiting behind it. Running
and recovering turns, and agent or machine input, retain ordinary Send queue
semantics. An explicitly paused branch also remains inert;
only Resume or an explicit Steer activates it. Resubmitting a checked-out queue
Edit also keeps ordinary queue placement: it is a revision of already accepted
work, not a new conversational answer to the active wait.

An owner-authored `personalResourceAttachment` is part of that same accepted
work transaction for create, Send, and Steer. The server derives the fixed
personal Variable Set/Sandbox Environment/selected Connected Machine closure from the locked session; callers never issue
a grant and then send work in a second operation. `once` is consumed against
the logical turn id, so every recovery attempt for that turn copies the same
immutable snapshot. It is never copied to a queue edit, goal continuation, or
machine-input successor; editing a queued once-bearing turn is rejected.
`session` and `always` remain live grant generations for later causal turns.
Revocation cannot erase bytes already injected into a running sandbox, but it
rejects every later resolution and recovery admission. Realtime session staging
does not accept this intent because it has no initial logical-turn boundary.
