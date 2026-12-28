# Prompt epochs

Providers cache a request by its exact byte prefix: tools, then the system
prompt, then the conversation. A request reads the cache only as far as it
repeats the previous request of its session byte for byte. Text an earlier
request sent must therefore never change, and each item may depend only on
what came before it.

The system prompt and the tool list used to be rendered afresh for every
model request, from the session's current state and the running release.
Anything that changed between two requests (a release that rewords a prompt
sentence or a tool description, an edit of the session's instructions, a
change of a setting that a prompt clause follows) rewrote the start of the
prefix, and the session's whole conversation was written to the cache again.

A **prompt epoch** fixes the system prompt and the tool texts a session sends
for the life of one live history on one model. The first request of an epoch
stores what it rendered; every later request of the epoch sends those stored
bytes instead of a fresh render. Changes reach the model as appended history
items. Only events that already lose the cache start a new epoch:

- the session's first request;
- compaction or a context clear (a new live history);
- a model switch (a different provider, upstream model or wire protocol).

## Storage

`session_prompt_epochs` (migration 1938) holds one row per session, live
history generation and model:

| Column | Meaning |
| --- | --- |
| `generation` | The live history's lowest active position. Compaction and clearing move it above every earlier position. |
| `model_key` | `promptEpochModelKey`: provider, upstream model and wire API. |
| `instructions` | The exact system instructions the epoch sends (null: none). |
| `anthropic_system_split` | Claude Messages only: where the first instruction block ends, in UTF-16 code units of `instructions` (including any SDK preamble). Zero fixes one block. Null means the epoch predates this field or uses another wire. |
| `tools` | JSON of the epoch's tools: type and name, and for function tools the description, the parameters and the other fields a provider request carries (`settings`, such as `strict`; absent on epochs stored before they were recorded, and filled in by the next request that has the tool). It grows during the epoch: a request that sends a tool fresh (new since the epoch, or with parameters of a new shape) adds it (`extendSessionPromptEpochTools`), so later requests keep the bytes it sent. Text already in the list never changes otherwise, and a tool never leaves it. |
| `session_instructions` | The session's own instructions the epoch's system prompt carries. |
| `history_projection_revision` | How the epoch projects stored history (see below). |
| `skill_versions` | JSON of Skill id to the content version the live history last told the model about. The notices are history items every model of the live history reads, so all epochs of a generation hold the same versions, and a model switch's new epoch takes them over. The one column that advances during an epoch: bookkeeping, never prompt bytes. |

The worker settles the epoch on a run's first model request
(`settleSessionPromptEpoch`, fenced to the attempt that owns the turn): it
returns the stored epoch, or stores the request's fresh render as a new one
and removes the epochs of earlier generations, which no request can use
again. The epochs of other models in the same generation stay, so switching
back to a model resumes its prefix. A database failure never fails
inference: the request goes as rendered.

The epoch is applied in the runtime (`packages/runtime/src/prompt-epoch.ts`)
at the one place every request passes after its tools are filtered and
before it is remembered for compaction and sent, so the compaction checkpoint
extends exactly what ordinary requests sent:

- the epoch's system instructions replace the fresh ones, including their
  block boundary on Claude Messages. The first request locates its own
  agent's shared prefix in the final SDK instructions before freezing them.
  A later render, another session or a restart cannot move the boundary.
  Prepared checkpoints carry it along with the ordinary request. Context
  channels still follow as separate blocks, and cache settings control the
  markers, not a stored boundary;
- tools the epoch holds come first, in the epoch's order. A function tool
  whose parameters have the epoch's shape (equal without annotations:
  descriptions, titles, examples and comments, removed only where a schema
  sits, never inside literal values such as `const`, `enum` or `default`)
  keeps the epoch's description and parameters;
- so does a function tool whose parameters only widen the epoch's: the same
  schema without annotations, except that an `enum` lists more values or a
  length, count or numeric bound (`maxItems`, `minimum` and the like) is
  looser, or an object schema names more optional properties or requires fewer, at the top or
  inside a subschema where accepting more can only make the whole schema accept
  more. A new property counts only where the earlier schema gave that name no
  meaning: not when it is required, and not when unnamed properties were
  already ordinary values (a free-form object, a typed `additionalProperties`,
  `patternProperties`). Those positions are an allowlist:
  `properties`, `patternProperties`, `additionalProperties`,
  `dependentSchemas`, draft-7 `dependencies` that hold a schema, `items`,
  `prefixItems`, `additionalItems`, `unevaluatedItems`,
  `unevaluatedProperties`, `propertyNames`, `anyOf`, `allOf`, and `then` and
  `else` beside an equal `if`. Every other keyword must be exactly equal,
  including `not`, `oneOf`, `if`, `contains`, `$defs`, `definitions`, `$ref`
  and any keyword not listed, since a looser schema there can reject a call
  the earlier one accepted (a value added under `not`, a `oneOf` branch that
  now overlaps another, a looser `if` that sends values to a stricter
  `then`). With that rule, every call the epoch's parameters allow is one the
  current tool accepts, so the session keeps the bytes it sent, and the model
  learns the new values at its next epoch (`widenedPromptEpochSchema`). A
  release that adds a value to a tool's enum in one of those positions (as
  `browser_debug`'s `kinds` gained `request`) therefore never rewrites a live
  session's tool list;
- a tool whose parameters changed shape is sent as rendered, because its
  calls must match the tool that runs them. Tools new since the epoch follow
  in rendered order;
- a function tool of the epoch that the request no longer has is still sent,
  byte for byte and in its place (see below).

A request that sends a tool fresh (new, or reshaped) then adds it to the
stored epoch: a new tool after the epoch's tools in the order it was sent, a
reshaped tool in place. The grown list sends that request exactly as before;
it only keeps a later release from rewording, or a later addition from
reordering, what that request sent.

### Tools the chat no longer has

A tool can leave in the middle of a chat: its server stops answering or no
longer lists it, a connector is disconnected, a machine is detached, a setting
is turned off. Taking it out of the request would rewrite the start of the
prefix and send the whole conversation to the cache again, once when it leaves
and once when it returns. The request therefore keeps sending it until the next
epoch, and so do a retry, a restart and a switch back to the same model.

A kept tool is text only. The run binds tools from the current turn's
authorized catalog alone, so nothing stands behind the kept name: a call to it
reaches no server and no earlier connection, also when access was removed, and
returns "`<tool>` is not available in this chat right now, so nothing was run.
Continue without it or use another tool." (`unavailableToolResult`). It counts
as a failed call for the failure guard. When the tool returns, the same bytes
simply have a tool behind them again. If it returns reworded, the epoch's text
stays; only a tool that returns with parameters of another shape is sent as
rendered, in its place, because its calls must match it.

Not kept: hosted tools, which the provider itself would run; a tool whose name
a current tool has; a tool of an epoch that never recorded its settings; and
any of them when the request would pass 128 tools
(`PROMPT_EPOCH_MAX_TOOLS_WITH_KEPT`), the most OpenAI accepts. Kept tools never
add text the epoch has not sent before.

Only text and order come from the epoch, and parameters the current ones
only widen. Which tools can run and what they accept is always the current
turn's.

## Every input of the system prompt and tool list

| Input | Treatment |
| --- | --- |
| Identity, base behaviour, runtime mechanics and every module text, including a release that rewords them | Frozen in the epoch. A release reaches a session at its next epoch. |
| Conditional modules and tool-availability clauses (compute, Connected Machine, learning modes, agent questions, media, goals, subagents and similar) | Frozen in the epoch. The tools themselves still follow the turn. |
| Codemode, code-search and Git-binding directives; legacy governance and memory blocks in the prompt | Frozen in the epoch. |
| Agent instructions (`sessions.agent_prompt_revision`) | Frozen in the epoch, as before. Edits arrive as `<opengeni_agent_instructions>` items, and compaction folds them into the revision. |
| The session's own instructions (`sessions.instructions`, for example `updateSessionAgent`) | Frozen in the epoch. A change appends one `<opengeni_session_instructions>` developer item before the first turn that sees it. Each item is cumulative against the epoch's instructions, so the newest replaces older ones: a line diff with one line of context (more where needed so every hunk's lines occur once in the epoch's instructions, or the full text when no context up to 13 lines does), or the full text when that is not larger, or a short "removed" or "again exactly the system prompt's" notice. Compaction drops the items, and the next epoch's system prompt carries the current text. |
| Skill index | Appended item, as before. A full `<opengeni_skill_catalog>` starts a history; a Skill save now appends an `<opengeni_skill_catalog_update>` with only the entries added, changed or removed. A changed header or notice, or an update that would not be smaller, appends a full index. Compaction re-adds one full index with the updates folded in. |
| Skill content (files of a Skill whose name and description stay the same) | Appended item. Each index entry carries a content version (a workspace Skill's revision, or a digest of a session or bundled Skill's files), not rendered in the index. The epochs of the live history record the versions it told the model about (shared across models, so a model switch neither misses nor repeats a notice); before the first turn that sees a newer version of a known Skill, one `<opengeni_skill_updates>` developer item names the updated Skills and asks the model to read them again with `skill_read`. Each item names only what is new since the previous one. A turn decided before its live history had an epoch is frozen without a notice, so a retry never inserts one before input an earlier request sent. Added and removed Skills are already in the index update. Compaction drops the items, and the next epoch starts from the current versions. |
| Repository Skill index, workspace governance (including learning settings), personal instructions, filesystem layout | Appended items, unchanged. |
| Goals, time, attachments, turn notices | Turn input and update items, never in the system prompt. Unchanged. |
| Permission mode of app actions (approvals, full access) | One line in the turn's operational notice when the live history has none or the mode changed. |
| Tool descriptions and parameter annotations | Frozen in the epoch while the tool keeps its parameter shape or only widens it, including tools added during the epoch, from the first request that sent them. |
| Tool set and parameter shapes | New tools and new shapes are sent as the turn has them: the one remaining change inside an epoch. A function tool the turn no longer has stays in the list and its calls are refused. Earlier tools keep their bytes and positions, new tools follow them in the order first sent, and a reshaped tool keeps its place with its new text frozen from then on. A tool whose parameters only widen (an added optional argument or enum value, a looser bound) is not reshaped: it keeps the epoch's text and parameters until the next epoch. |
| History projection | The epoch records its revision; see below. |

When a chat's first repository arrives mid-chat, `repository_skill_read` is
not added to an epoch that began without it
(`apps/worker/src/activities/agent-turn/repository-skill-reader.ts`): it stays
behind the turn's tool search, or, with no search that turn, is left out and
the repository Skill index says to read SKILL.md with file tools. The worker
decides from the chat's newest epoch on the model
(`readLatestSessionPromptEpoch`): after a compaction, the previous history's
epoch until the new history's first request settles, so the tool list stays
byte-identical across a compaction, inside a turn or in a separate compaction
turn. Only a chat with no epoch on the model (a new chat or a model switch)
lists it. In a configured agent's chat with nothing deferred, the GitHub API
tools that come with the repository still change the tool list once.

`task_set` and `task_read` (`docs/design/agent-tasks.md`) are in the first
request of a chat whose workspace has tasks on. A live history whose epoch began
without them keeps them behind tool search
(`apps/worker/src/activities/agent-turn/agent-task-tools.ts`). Here the worker
looks at the epoch of the live history only, so they join the first request of the
next history that a turn starts with.

`request_human_input` has a `priority` and one more paragraph where the agent
also has `decision_card`. Its fields are all required on the wire, so that would
reshape it: a chat whose epoch began without them keeps the tool as it was when
its workspace turns decision cards on, and the other way round, until its next
epoch (`apps/worker/src/activities/agent-turn/question-tool-cards.ts`).

## History projection

How stored history becomes model input is also part of the prefix.
`CURRENT_HISTORY_PROJECTION_REVISION` (now 2) names the current projection.
Revision 1 is the one every session used when epochs were introduced: it cut a
replayed tool output again at the default limit, also for a model with a larger
one. Revision 2 replays it at the model's own limit
(`replayedToolOutputTruncationTokens`). Each epoch records the revision
its first request used. A later change to how an already-sent item is
projected must add a revision and apply only to epochs on that revision or
later (`historyProjectionRevisionAtLeast`), so sessions keep the projection
they started their epoch with until their next compaction or model switch.
`apps/worker/test/history-projection-revision.test.ts` pins revision 1 for
every wire and fails on any unrevisioned change.

## Existing sessions

The first request of an existing session under this code stores its current
render as the epoch. This change does not alter a rendered byte, so that
render is what the session's previous request sent: an existing session sees
no extra cache miss and is protected from the next release on. It moves to
freshly rendered text at its next compaction or model switch.

Waiting for each session's next compaction before storing an epoch would
have left every long-running session exposed to the very rewrites this fixes
until it compacts.

During a rolling deploy, a worker without this code renders afresh and
appends full Skill indexes, as before. A session that moves between old and
new workers may miss the cache once, as any release does today.

### Upgrading Claude Messages epochs

Older workers recorded only the joined text. The original split cannot be
deduced from that text: identical instructions could be sent in one or two
blocks. The rolling migration adds a nullable column without backfilling it.
The first upgraded request with a live attempt fence pins the layout it
will send: it uses its own current shared block only if the frozen text
starts with that exact block and has a nonblank remainder. Otherwise it
pins one block. It never changes the stored text, tools or generation.
This transition can miss the cache if the previous worker chose differently.
Old workers ignore the new column and can still change the layout during a
mixed-version rollout. Once all workers use the stored choice, a restart or
release alone no longer causes that miss.

## Tests

- `apps/worker/test/prompt-epoch-sequence.test.ts` runs one session through
  many turns with releases, Skill saves (including a change of a Skill's files
  only), instruction edits (including a line diff of long instructions), goal
  changes, tool additions, compaction and model switches, and checks that
  every request extends the previous one. The same chat without epochs is
  shown to break at each of those changes.
- `apps/worker/test/prompt-prefix-invariant.test.ts` runs every provider wire
  through the production worker phases with epochs, including edits and
  removal of the session's instructions, and a release that adds an enum
  value or an optional argument to a tool a live chat lists or loaded earlier.
- `packages/db/test/session-prompt-epochs.test.ts` covers storage, fencing,
  generations, model keys and the context channels against Postgres.
- `packages/runtime/test/prompt-epoch.test.ts` and
  `packages/contracts/test/prompt-epoch-context.test.ts` cover the merge and
  the item formats.
