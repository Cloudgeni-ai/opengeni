# Session storage lifecycle

Session data is the dominant share of an Opengeni database. On a busy
deployment almost all of it is repetition rather than conversation: the same
tool catalog and the same model-request prefix are recorded on every attempt,
and streamed text is stored as one row per fragment next to the completed
message. This document owns how session data is stored compactly while a
session is live, and how idle sessions leave PostgreSQL.

## Session Skill sets

The Skill folders a session carries itself (every file's content, often
about a megabyte when a host attaches its own) are stored once per workspace
in `session_skill_sets` (migration 1860), keyed by the SHA-256 of the
folders' jsonb text. `sessions.skill_set_digest` names the set a session
carries; NULL means it carries none. Every session, child and repeated chat
with the same folders in the same order names one row, so a chat costs a
digest instead of a copy, and an archived or finished chat keeps only that
digest.

- The set holds exactly the jsonb the session would hold inline, and every
  reader returns it unchanged: the model sees the same folders, in the same
  order, byte for byte. PostgreSQL computes the digest, and a CHECK
  constraint proves it matches the folders on every insert.
- Sets are shared across the workspace, under the workspace's row-level
  security, and never across workspaces. A private chat's set holds nothing
  more than other chats in the workspace with the same folders already hold;
  readers reach a set only through a session they can read.
- A set leaves when the last session naming it does: deleting a chat (a
  tree, or an uninitialised shell) and replacing a session's folders collect
  the sets they stopped naming, in the same transaction, and deleting the
  workspace deletes its sets. Writers hold the set's advisory lock shared
  until the transaction that names it commits, and the collector deletes a
  set only when it gets that lock exclusively, so it never removes a set a
  writer is about to name. The foreign key from `sessions` is the backstop:
  deleting a set some session still names fails, and the set stays.

### Rolling out

Sets are introduced expand/contract, because binaries that predate migration
1860 read only the inline `sessions.skills`:

1. The release with 1860 writes every session's folders both to its set and
   inline, and reads the set first, falling back to the inline value for rows
   that have no set. A binary that predates 1860 (in the rolling window, or
   after a rollback) changes a session's folders by writing the inline value
   alone; a trigger then forgets the row's set, so readers return the new
   inline folders rather than the old set. Storage does not shrink yet.
2. Once that release is the previous production release, the next one
   (migrations 2041 to 2045) stops writing the inline copy and moves existing
   rows to sets with a batched backfill (2043, 200 sessions per transaction,
   resumable). A trigger clears the inline copy whenever a row names a set,
   so the previous release's dual writes during the rollout leave no copy
   behind, and the 1860 trigger that forgot a set on an inline-only write
   goes with the last binary that could make one. The scheduled-run identity
   fence compares the folders a chat carries (its set, or its inline value
   when it names none). Clearing an inline value logs the deletion of its
   TOAST chunks, not their content: about 15 KB of write-ahead log per
   session with a 0.5 MB stored value, spread over the backfill rather than
   in one transaction. Afterwards a write of a session's folders logs about
   2 KB instead of a compressed copy of the folders (about 700 KB for 1.5 MB
   of folders; see [the measurements](benchmarks/session-skill-sets.md)).
3. The freed space is reusable inside PostgreSQL at once. To return it to
   the operating system, rewrite `sessions` afterwards (see "Returning disk
   space" below).

## Content-addressed session content

`session_content_blobs` stores large JSON values once per session, keyed by
the SHA-256 of their canonical JSON (object keys sorted, array order kept).
Owning rows keep the non-repetitive fields inline plus digests in a nullable
`content_refs` column:

| Owning row | Externalized values | Stored inline |
| --- | --- | --- |
| `session_attempt_tool_catalogs` | every catalog entry | identity, generation, digest, `entries: []` |
| `session_attempt_model_context_snapshots` | `instructions`, `layers`, `tools`, `skills`, and `providerRequest.body` as content-defined chunks | `tokens`, `parts`, request metadata, emptied externalized fields |

The request body is a raw wire string that grows by a few items per attempt.
It is split with content-defined chunking (a gear rolling hash over UTF-16
code units, 2 Ki–64 Ki units per chunk, never splitting a surrogate pair), so
consecutive attempts share every chunk except the changed tail. Chunk
parameters affect only deduplication, never correctness: hydration
concatenates the chunks.

The conversation does not grow at the end of the body, though: `input` (or
`messages`) is followed by `tools` and the request settings, so new items land
in the middle. A plain rolling-hash pass would replace the chunk spanning that
point on every request, usually tens of kilobytes of unchanged text, and leave
the old chunk for the collector. So the chunker also cuts at the body's JSON
structure. The `]` closing an array that is a top-level member's value starts
a new chunk, so what follows the array is chunked the same however long the
array is. The array's open end (the text since the last hash boundary) is cut
at its item separators into pieces of at least the minimum length. Appending
an item then replaces at most one short piece, until the hash finds a
boundary in the new text and one chunk replaces the pieces it covers. The cuts
only steer boundaries: a body that is not a JSON object is chunked by the hash
alone, and stored snapshots chunked either way hydrate the same.

A native Anthropic Messages body already holds the instructions (its leading
`system` text blocks) and each tool's description and input schema. For those
the writer stores a small locator instead of a second copy:
`refs.bodyFields` names the fields whose blob says where the body holds them,
either text blocks to concatenate or a tool template whose description and
schema are spliced in from the body by position and name. The writer locates
a field only when resolving the locator reproduces the exact value (compared
as canonical JSON); anything else, such as instructions the body does not
hold verbatim or a renamed tool, keeps storing its value. Hydration returns
the same snapshot either way. Readers parse the whole body (`JSON.parse`), so
the writer locates fields only in a body that parses as a JSON object; a body
a scrub left with a bare marker, a truncated body or one with trailing bytes
stores its values as before. A run's content cache checks each body from the
previous one: when it keeps the previous body's start into a top-level array
(the history) and its end from that array's `]`, only the items in between are
parsed. It also reuses the previous request's locator while the field and its
body member's text repeat. Between requests the cache keeps lengths and digests
of the previous body's chunks, never its text, which is as large as the chat.

`packages/db/src/session-content-blobs.ts` is the only encoder and hydrator.
Every reader selects `content_refs` and hydrates; a NULL value is the legacy
inline form and is returned unchanged. Hydrated values are exactly the values
written, so the tool-catalog integrity digest still verifies. A missing blob is
an error (`SessionContentBlobMissingError`), never an empty value.

Blob rows belong to exactly one session, so tenancy, visibility and lifecycle
are the session's. The table is FORCE-RLS with the ordinary workspace policy
plus the restrictive session-visibility policy, the application role may only
`SELECT` and `INSERT`, and rows cascade with their session. A row's value may
instead be shared across the workspace (see below).

### Workspace content blobs

A tool catalog is recorded for every attempt, and its entries (each tool's
name, description and input schema, several kilobytes each) are nearly the
same in every session of a workspace. Stored once per session, every new
session wrote the whole catalog again, often over a thousand entries, and
archiving it deleted that copy: the largest source of row writes and
write-ahead log in the database.

Migration 1991 adds `workspace_content_blobs`, which holds a value once per
workspace under the same digest. A `session_content_blobs` row whose `value`
is NULL is a reference to it.

- Readers resolve both forms in the same statement (`readSessionContentBlobs`,
  the archive export, the secret scrub's blob scan), so hydrated values are
  exactly the values written. A reference whose shared value is missing is a
  `SessionContentBlobMissingError`, as a missing blob always was.
- A session archive carries resolved values, so a restored session holds its
  values itself again.
- Shared values are visible under the workspace's row security, never across
  workspaces, and are reached by digest through a session's own rows. A
  private chat's catalog entry holds nothing more than other chats in the
  workspace with the same tool already hold.
- The application role may only `SELECT` and `INSERT` shared values. They
  leave with their workspace, or through the workspace content collector:
  `opengeni_private.workspace_content_garbage_candidates_v1(limit)` lists
  workspaces holding shared values (each revisited at most hourly), and
  `opengeni_private.collect_workspace_content_garbage_v1(workspace, limit)`
  deletes values older than ten minutes that no `session_content_blobs` row of
  the workspace names. Both are SECURITY DEFINER, so references in private
  chats the caller cannot see still count. The candidate finder reads every
  workspace's values, so it opens a `workspace_content` maintenance claim,
  granted only that read; under an owner without `BYPASSRLS` it would
  otherwise find nothing. Writers hold the workspace's
  content advisory lock shared from finding or storing a value until the row
  naming it commits. As the session collector since 1988, the collector
  chooses its candidates without that lock, in one statement; only when there
  are some does it take the lock, exclusively and only if it is free, and
  delete the candidates that still have no reference (one index probe each,
  so writers wait at most for one batch's delete). A reference a writer
  commits between the two steps is seen, and its value stays. Migration 1992
  indexes references by `(workspace_id, digest)`. The session storage pass
  runs the collector after collecting session blobs.

Rolling out is expand/contract, because binaries that predate 1991 would read
a reference as a NULL value:

1. The release with 1991 reads both forms and writes only inline values. It
   creates the collector without runtime `EXECUTE` (the previous release
   rejects a grant on a definer it does not know), so the pass reports it
   unavailable; there is nothing to collect yet.
2. Once that release is the previous production release, the next one
   (migration 2064) grants the collector and stores new tool catalog entries
   as references: `persistAttemptToolCatalog` writes an entry the session
   does not hold yet once per workspace, inserting the value only when the
   workspace does not hold it either, and a reference row in the session.
   Existing inline rows stay valid and leave with their sessions' archives,
   so no backfill rewrites them. A new session's catalog then logs its
   reference rows instead of every entry again (see
   [the measurements](benchmarks/session-content-writes.md)).

### Legacy compaction

Rows written before migration 0648 are compacted in place by the control
worker's session storage maintenance Schedule (every five minutes, a bounded
number of rows per content kind per pass). The worker cannot enumerate FORCE-RLS
workspaces, so discovery is the SECURITY DEFINER
`opengeni_private.session_content_compaction_candidates`, which returns only
routing ids. For each row the worker encodes the value and writes its blobs
under the row's workspace scope, then calls
`opengeni_private.compact_session_content_row`. Under a row lock that routine
proves the referenced blobs rebuild exactly the stored inline value (each
externalized field compared as jsonb, the body compared as the concatenated
string) and only then replaces the row. Any mismatch leaves the row untouched.

Operators can drain the backlog faster with the same code path:

```sh
OPENGENI_DATABASE_URL=... bun run --cwd packages/db compact-session-content --batch-size=200
```

### Collecting unreferenced blobs

An attempt keeps one model-request snapshot, and every later request of the
attempt replaces it. Each request writes the body chunks the session does not
hold yet, so the chunks only a replaced snapshot named are left behind. In a
long attempt that is most of what `session_content_blobs` holds, and before
migration 1359 it stayed until the session was archived.

The same session storage maintenance pass now collects them after legacy
compaction, within the same deadline. Discovery is the SECURITY DEFINER
`opengeni_private.session_content_garbage_candidates_v1(limit)`, which returns
routing ids of live sessions whose snapshots changed since their last
collection (never-collected sessions first, each revisited at most every ten
minutes), and since migration 2117 once more a week after a complete pass that
a later snapshot followed. For each one the worker calls
`opengeni_private.collect_session_content_garbage_v1(workspace, session, limit)`
in the session's workspace scope. It deletes up to `limit` blobs of the live
session that no model-context snapshot (`instructions`, `layers`, `tools`,
`skills`, `body` chunks) or tool catalog entry of the session names and that
are older than ten minutes, and records how far the session is collected in
`opengeni_private.session_content_collections` once a call deletes fewer than
`limit` rows.

A session keeps one snapshot per attempt, and before migration 2146 those of
its earlier attempts stayed until it was archived. The one place that shows a
snapshot, `GET .../sessions/:sessionId/model-context`, chooses the latest from
the 16 most recently captured (`getLatestSessionModelContext`) and never reads
the others, yet each of them kept its body chunks. Now, once a session holds 32
snapshots, a call first deletes those captured before the 16th most recent one
(one captured at the same time as that stays), so what a reader chooses from is
unchanged. What they named can be older than any horizon described below, so the
session's collection record goes too: the pass judges every blob, and the
session stays due until a pass has finished. Waiting for 32 makes that one
trim in 16 attempts. Discovery lists every session that holds 32, also one that
has been quiet since it was collected or came back from an archive. Deleted
snapshots can't be brought back, and an archive made later holds only the ones
left.

Collection of blobs is lossless. Every blob writer and every snapshot reader holds the
session's content advisory lock shared for its whole transaction. The collector
chooses its candidates without that lock, so writers and readers never wait
while it reads the session's references: in one statement it lists the
unreferenced blobs older than the cutoff (up to the batch), the row each is
stored in, and the place and writing transaction of each of the session's
snapshot and catalog rows it read. Only when there are candidates does it take
the lock, exclusively and only if it is free (otherwise it returns 0 and tries
again on a later pass), and then it deletes the candidates that no other
snapshot or catalog row names (migration 2134). A writer that found a blob
present and referred to it after the candidates were chosen has committed a new
row version by the time the lock is free, so its references are read and those
blobs stay: even where it is stored in the place of a row the choice read,
another transaction wrote it. Each candidate is deleted only from the row it
was chosen from and only while that row still holds it. Under the lock the pass
checks the place and transaction of the session's snapshot and catalog rows,
reads what the ones written since the choice name, and then finds the
candidates' blobs by place or key. If the statistics show the session with next
to no blobs, or are missing, it can read all the session's blobs (or a table
small enough for that to look cheaper) instead, once, never once per candidate.
A transaction left open elsewhere adds no references to read. A session with
nothing to collect never takes the lock. A reader never sees a snapshot whose
blobs were deleted between two statements. Archived and archiving sessions are
skipped; their blobs leave with the archive purge.

A pass reads what was written since an earlier one, not the whole session
(migration 2117). Each recorded pass keeps the transaction horizon it ran at
in `session_content_collections.horizons`. A later pass picks one of them and
judges the blobs whose transaction id is at or past that horizon's `xmax`
against the snapshot and catalog rows at or past its `xmin`. No other row can
name such a blob: a row names only what its transaction wrote or saw
committed, and the blob was not committed at the horizon. So no clock decides
what is deleted. Timestamps only choose the horizon, the newest one before
both the last collected point and the start of every attempt whose row changed
since the last pass (only a changed row stops naming a blob). A session whose
record has no such horizon is judged completely, and so is each session once a
week, for the rare blob an older attempt dropped or a wrong clock left behind;
until then such a blob only takes space. Discovery lists a quiet session once
more for that pass. `written_by` names the transaction that wrote the record.
A restored dump writes it under another one, where the stored horizons mean
nothing, and the next pass is complete. `blobs_file` names the file of
`session_content_blobs`: a rewrite of the table (`pg_repack`, some `ALTER
TABLE` forms) gives every blob a new transaction id, and the next pass is
complete then too. An `UPDATE` of a blob, or inserting a missing one by hand,
does the same to one blob without changing the file, so delete the session's
row in `session_content_collections` afterwards.

A tool catalog names one blob per tool, hundreds per catalog, and nearly
every attempt of a session carries the same catalog. Since migration 2065
each catalog row has `entry_set_digest`, the SHA-256 of its entry list,
derived by a trigger on every insert and every update of `content_refs` (a
written value is derived again). Rows with the same key name the same
digests, so the collector expands one catalog per distinct key and every row
without one; a long session costs its distinct catalogs, not its attempts.
Rows stored before 2065 were filled by 2068 in batches (see
[the measurements](benchmarks/session-content-writes.md)).

Migration 1359 created both routines without runtime `EXECUTE`, because the
previous release rejected a grant on a definer it did not know; 1697 grants
them. On a database between the two, the maintenance pass reports the
collector unavailable and collects nothing. An operator can drain a backlog
faster, or collect before 1697, by running the same routines as the table
owner, one transaction per call, for example:

```sql
DO $$
DECLARE
  c record;
  n integer;
BEGIN
  FOR c IN SELECT * FROM opengeni_private.session_content_garbage_candidates_v1(200) LOOP
    LOOP
      PERFORM set_config('opengeni.account_id', c.account_id::text, true),
        set_config('opengeni.workspace_id', c.workspace_id::text, true);
      n := opengeni_private.collect_session_content_garbage_v1(c.workspace_id, c.session_id, 2000);
      COMMIT;
      EXIT WHEN n < 2000;
    END LOOP;
  END LOOP;
END
$$;
```

Run it outside an explicit transaction (it commits per call) with the
database's data schema first on `search_path`, and repeat until a run finds no
candidates. Deleted rows free space inside the table for later blob writes; see
below for returning it to the operating system.

### Returning disk space

Compaction, collection and shared values free space inside PostgreSQL; they do not shrink table files. Plain
`VACUUM` (autovacuum) makes the freed TOAST pages reusable for new writes. To
return the space to the operating system, rewrite the two tables after the
backlog is drained, for example with `pg_repack`, which rewrites online and
needs free disk roughly equal to the compacted table size. `VACUUM FULL` also
works but holds an exclusive lock for the duration.

## Model history stored once

`session_history_items.item_ordered` (json) holds each model history item as the
exact bytes the model is sent, keys in their original order. Drizzle's
`sessionHistoryItems.item` maps to it. Raw SQL that needs jsonb decodes
`item_ordered::jsonb` once per row in a `LATERAL (SELECT … OFFSET 0)`, or uses
json operators where they give the same as jsonb (top-level `->>`, including the
last of duplicate keys).

Until migration 2291 a column `item` held the same item again as jsonb, about
half of the table's row bytes. It went in three steps: every reader moved to
`item_ordered` (2207), nothing stored the copy any more (2290), and the column
was dropped (2291). A release from before 2207 can't run after 2290. The way back
to one is to add the column again, fill it from `item_ordered`, which holds
everything, and restore the triggers.

Dropping the column frees nothing by itself: rows written before 2290 keep the
old copy on disk until the table is rewritten (see "Returning disk space"
above).

## Idle-session archive

On by default. Turn it off per deployment to keep every session in PostgreSQL:

| Setting | Helm value | Default |
| --- | --- | --- |
| `OPENGENI_SESSION_ARCHIVE_ENABLED` | `sessionArchive.enabled` | `true` |
| `OPENGENI_SESSION_ARCHIVE_IDLE_DAYS` | `sessionArchive.idleDays` | `30` |
| `OPENGENI_SESSION_ARCHIVE_MAX_IDLE_DAYS` | `sessionArchive.maxIdleDays` | the idle days |

The archive requires the deployment's object storage; a deployment without it
never archives (the worker logs a warning each pass). The same maintenance
Schedule runs it after content compaction; each pass keeps archiving batches
of eligible sessions until its ten-minute budget ends or none remain, so a
backlog drains steadily after the archive is first enabled.

### A workspace's own idle time

The idle days are the deployment's standard. A workspace may choose its own in
Settings > General > Chats, or with `sessionArchiveIdleDays` in
`PATCH /v1/workspaces/:workspaceId/settings`, from 1 day to the deployment's
maximum; the API answers 422 above it. Null, or never set, follows the
standard, also when that changes. "Never" is not offered for a workspace.

The maximum bounds how much live content a deployment keeps. Unset, it is the
standard itself, so workspaces can only choose a shorter time until an operator
raises it. It is applied again whenever a chat is archived: lowering it takes
effect on the next pass, and stored choices stay as they are.

`opengeni_private.session_archive_candidates` (migration 2156) reads each
workspace's time once and compares every chat with its own workspace's cutoff,
both when the worker lists candidates and in the check under the session lock.
The worker passes its standard as the argument and its maximum in the
transaction setting `opengeni.session_archive_max_idle_seconds`. Workers from
before 2156 call the same function without a maximum, so during a rolling
update they follow longer workspace times too and never archive a chat early.
The partial index `sessions_archive_candidates_idx` (migration 2157) holds only
live content, so a listing does not read chats that are already stored.

`GET /v1/workspaces/:workspaceId/session-archive-preview?idleDays=N` counts the
top-level chats already idle that long (up to 1,000), so the settings page can
say what a shorter time archives before it is saved.

### Archiving a chat

The chat Archive action is the same archive, started at once instead of after
the idle period. `PUT /v1/workspaces/:workspaceId/sessions/:sessionId/archive`
with `{ "archived": true }` (session control; `updateSessionArchive` in the SDK)
sets `sessions.archived_at` and `archive_requested_by` on the root chat and its
sub-chats. In a shared workspace, session control is the only authority it needs: Archive is a
session-control action for the whole workspace, so a workspace or organization
API key with `sessions:control` archives and restores any chat there, as it can
message, pause or cancel it, without a workspace membership. `archive_requested_by`
records that key's subject, and the stop step after the Undo window cancels
work as it. A Personal workspace still takes its owner's verified proof, as every session
surface there does (403, `rejectionReason=personal_workspace_owner_required`).
Pins and read state stay personal and keep their membership check.
From then on the chat is listed as archived for everyone
(`archiveStatus=archived`), and new messages, steers and agent sends to it are
refused. `{ "archived": false }` within ten seconds (a few seconds' grace for
the request itself) undoes it exactly; after that it restores the chat (see
"Restoring an archived chat"). Archive answers 409 `session_archive_blocked`,
with `blockers` and a message saying what to change, while keep-live, a
repeating automation, or a site sign-in keeps the chat live. One-time
automations do not block: they are retired when the window ends. The older
`mode`, `confirmPause`, `expectedVersion` and `clientEventId` fields are
accepted and ignored.

Archive also refuses while a sub-chat is still in use, because archiving the
root stops every sub-chat with it. A sub-chat is in use when it is running
(an active turn, queued work or a running background command), waiting for
input or a person's answer (to a question or a decision card), working on an
active goal, or was messaged directly by a person in the last 14 days (a prompt
sent through the web app, Slack, the API and the like; an agent's message does
not count). Then the
409 `session_archive_blocked` lists one blocker per such sub-chat,
`{ "kind": "active_sub_chat", "sessionId", "title", "reason": "running" |
"waiting" | "goal" | "messaged" }`, and the message names them with how many.
Repeating the request with `confirmActiveSubChats` listing every one of those
ids archives them with the chat; a list that misses one is refused again with
all of them named. Finished sub-chats that only agents used never block.
Keeping a live sub-chat under an archived root is not offered: an archived
root hides its whole tree from the list, a sub-chat's results go to its
parent, and moving sub-chats to a new root would rewrite who they belong to.

When the Undo window ends, a delayed workflow stops the chat (one-time
automations retired, goals paused, running work cancelled) and stores it with
the steps below. An archived chat qualifies as soon as nothing runs in it: the
idle period, the age limit and recent activity no longer apply, and a sub-chat
blocks it only while it runs. The maintenance pass is the backstop: its listing
also returns archived chats that still have work running, and the worker stops
that work first, so a chat whose workflow was lost is stored on a later pass.

Cancelling the running work leaves the session status `cancelled`, recorded
with the reason `SESSION_ARCHIVE_STOP_REASON` (`@opengeni/contracts/session-history`).
That status is internal: clients present an archived chat (`archived`, or a
`retention.archive`) as Archived on every surface through `sessionDisplayStatus`,
and a timeline reads that status change as archived, never as cancelled.
Compact `session_get` reports the `archive` (state `archiving` until stored) as
soon as the chat is archived.

Migration 1213 replaced the earlier personal archive (a member hiding a chat
from their own list, with Restore). Chats people had hidden that way were
archived for real, unless keep-live, a scheduled task, or a site sign-in
keeps them live; those came back to the list.

### What qualifies

Each session is judged on its own, not by its tree. A session that was not
archived by a person qualifies when all of these hold for the idle period:

- it is older than the idle period, no turn was created or updated in it, and
  the session is `idle`, `failed` or `cancelled` with no active turn. Activity
  is measured by turns, because every message, steer, child result or
  scheduled wake creates or advances one. The session row's `updated_at` and
  bookkeeping events (visibility changes, machine link notices) are not
  activity: bulk maintenance and infrastructure appends touch them on idle
  sessions;
- it is not marked keep-live, is not an imported archive, and has no session
  wait;
- it has no pending human input request, waiting decision on a
  [card](decision-cards.md) (an FYI doesn't count, nor a card in a workspace
  that turned cards off), active goal, pending machine input
  that can start a turn, inbound outbox delivery, running background command,
  scheduled task that reuses it, or site-authentication maintenance binding.
  A finished background command's pending result does not block: without a
  session wait it can only ride along on another turn. The idle archiver
  stores the result unchanged, so it is still pending if the chat is restored;
- an active goal in a `failed` chat does not block: it cannot continue until a
  message revives the chat, and every read shows it as paused (see
  [goals](goals.md#pauses-and-failures)). The goal row is stored unchanged, so
  after a restore the next message continues it;
- a child's notice blocks only when it would wake the chat by itself: the
  chat is not `failed` and either has an active goal, or the notice is a
  child result or question and the chat has no goal, or it is a question and
  the chat's goal is completed. Any other notice (a late result after the
  chat's goal completed or was paused, a deferred progress or pause notice,
  anything a failed chat's children send) stays pending until new intent
  arrives and is stored like a passive command result (migration 1870,
  following `childNoticeMayWake` and
  [durable agent inputs](durable-agent-inputs.md));
- no direct child is still active or recently active.

A chat a person archived keeps the stricter rule: its stop step settles every
pending input first.

Pause is not idleness. A paused chat (or a chat under a paused ancestor or
workspace) keeps an interrupted turn parked `recovering` with the chat `idle`,
a capacity wait from before Pause released waits, an expired input wait, or
an agent's message, as obligations its Resume carries out; age alone is no
intent to cancel them (see [architecture](architecture.md)), so such a chat
stays live and keeps its parent live. Archiving it (the chat Archive action)
is that intent: the stop step cancels the parked work, and the chat is stored.
A repeating automation that reuses a chat keeps it live even while paused,
including one another member owns privately on a chat someone archived.

### What happens

1. Under the session's write lock the worker re-checks eligibility and sets
   `content_archive_state = 'archiving'`, recording the planned object keys.
   From that moment the database refuses new turns, attempts, history, goals,
   workflow wakes and machine inputs for the session (`SESSION_ARCHIVED_READ_ONLY`),
   the API refuses sends and steers with 409, and the agent tools
   `session_queue_message` and `session_steer` return a non-retryable
   `<tool>_session_read_only` error that says to start a new session. A
   message cannot race the archive.
   The session's workflow treats the session as closed: its work peek
   reports `read-only`, and a control write already in flight (for example
   a cancelled turn's late quiescence receipt, which the database now
   refuses) fails non-retryably once instead of retrying forever, so the
   workflow closes. A restored session's missing receipt is reconciled
   through Temporal like any other lost receipt.
2. The worker streams two zstd-compressed JSON-lines objects to a temporary
   file and uploads them through the bounded object-storage path, which reads
   every byte back before success. On object stores without read-after-write
   consistency a just-written object can briefly read as missing, so readback
   is retried with a short backoff (about 16 seconds in total) before the
   attempt fails; size or digest mismatches fail at once:
   - `bundle.jsonl.zst`: a header with the exact `sessions` row, then every row
     of the session's turns, attempts, goals, goal revisions, all events,
     history items, machine inputs, realtime entries, code-mode calls, tool
     catalogs, model-request snapshots, content blobs, pending tool calls and
     preference snapshots, each as `{"table": ..., "row": <exact row JSON>}`,
     then a footer with row counts. Full fidelity, for analysis and audit.
     Rows are read in pages of 200 under the workspace's row-level security,
     and each page is an indexed read, so a session with hundreds of thousands
     of rows exports in linear time. Under a policy PostgreSQL only uses
     leakproof comparisons as index conditions; numeric and row comparisons
     are not leakproof and become a filter after the policy, which re-reads
     every earlier row, and a multi-column cursor only bounds its first column.
     So tables ordered by several keys or by a numeric key (turns, attempts,
     model history, code-mode calls and the like) read their ordered row ids
     once and then fetch each page by primary key. Events, machine inputs and
     content blobs page by one integer or text key that leads a unique
     `(workspace_id, session_id, key)` index.
   - `transcript.jsonl.zst`: a header, then the readable timeline as public
     `SessionEvent` objects (`{"event": ...}`), then a footer. This is the
     stable, documented readable section and does not require Opengeni's
     internal tables to interpret. It is made from the event rows the bundle
     export reads, so kept events are not read a second time. Kept events
     added while the session archives, after the bundle read its events, are
     not in the bundle but still appear in the transcript.
3. The manifest (object keys, sizes, SHA-256 digests, row counts) is recorded
   and the state becomes `archived`.
4. Only then are the bulky tables purged in bounded batches: realtime entries,
   machine inputs, model history, code-mode calls, tool catalogs, model-request
   snapshots, content blobs, pending tool calls, and the event types only an
   executing session or a debugger needs (streamed fragments, model-request
   telemetry, update bookkeeping, startup phases, credential selection and
   late-rejected events).
   Each step resumes at the table the previous step left unfinished, and the
   purge is recorded complete only after one pass over every table finds
   nothing left.
   Every foreign key into these tables has an index led by its key columns,
   so the check each deleted row fires is an index seek rather than a scan of
   the referencing table across all workspaces (enforced by
   `packages/db/test/session-archive-postgres.test.ts`).

What stays in PostgreSQL: the session row, turns, attempts, goals and every
readable timeline event, so the web app, `session_events` and the SDK read an
archived session exactly as before, and every durable reference (task notes,
artifact versions, Knowledge lifecycle, usage, billing and audit facts) is
unchanged. Small per-turn audit snapshots also stay, as do a scheduled run's
delivered occurrence updates (immutable schedule evidence) and the history
items they delivered.

An archived session can be restored (below), or its work continued in a new
session. A late machine input for an archived session (a child result,
schedule or media completion) is settled like input to a cancelled session,
and is not replayed by a restore.

Purging leaves holes in an archived session's event sequence. Event streams
report them as covered: each SSE frame's `id` (its covered-through sequence)
extends to just before the next stored event, or to the session's last
sequence, so stream clients never try to backfill an intentional hole. Raw
event pages simply skip the missing sequences.

### Restoring an archived chat

`PUT /v1/workspaces/:workspaceId/sessions/:sessionId/archive` with
`{ "archived": false }` restores a root chat at any time (session control).
Within the Undo window it is the exact undo. After it, the chat and the
sub-chats this same Archive took (those whose `archived_at` equals the
root's) come back:

- a chat whose content was not stored yet is live again at once;
- a stored chat gets `content_restore_requested_at` and stays read-only, with
  `retention.archive.restoring: true`, while the
  `sessionArchiveRestoreWorkflow` puts its content back. For each chat the
  worker downloads the bundle, verifies its size and SHA-256 against the
  manifest, its header against the session and each table's rows against the
  footer counts, then, in one transaction, returns the session to live and
  re-inserts the purged rows exactly as they were. A bundle row whose primary
  key is still in the database (a scheduled run's occurrence update and the
  history it delivered, which the purge keeps) is kept as it is and never
  offered to the insert: BEFORE INSERT triggers run before `ON CONFLICT`, so
  re-offering it would run that table's acceptance fences on a row accepted
  long ago (an occurrence's run is no longer queued, so they refuse it).
  Purged rows are inserted as new and pass every fence. Only that
  transaction may leave the archived state: it marks itself
  with the transaction-local `opengeni.session_content_restore` setting, which
  the session guard checks. Either every row is back and the chat is live, or
  nothing changed and the workflow retries.

The restore transaction queues the old bundle and transcript for deletion
after 35 days (840 hours). An earlier [database backup](backups.md#archived-chats-need-object-storage)
can still name them. A later Archive uses new keys and does not reset the
earlier deadline. A restored chat counts as active for the idle period, so
the idle archiver does not take
it back on its next pass. If the workflow is lost, the maintenance pass
finishes any restore requested more than five minutes earlier.

A restored chat takes new messages again. Stopping an archived chat's work is
a Cancel with the reason `Archived`, which leaves the chat and its sub-chats
`cancelled` and paused. Once a chat is live again (at once, or when its
content is back), each chat that Cancel stopped (its last
`session.status.changed` is `cancelled` with reason `Archived`) records
`session.status.changed` `{ "status": "idle", "reason": "restored" }` and
becomes `idle`, and the topmost chat the Archive paused is resumed (a
`session.control.resumed` by the person who restored it, or by the
`service:session-archive-restore` service when the maintenance pass finishes
the restore), which lifts the pause on its sub-chats too. The turn the Archive
cut off stays cancelled and reads as interrupted. A chat that was cancelled
for another reason before the Archive stays cancelled. Repeating
`{ "archived": false }` on a live chat finishes this step if an earlier
attempt could not.

Restoring a sub-chat on its own answers 409 `session_archive_restore_root`
with the `rootSessionId` to restore instead; a chat that is being stored right
now, or whose stopped turn is still settling, answers 409
`session_archive_busy` (try again a moment later). A sub-chat that was stored
on its own before the root was archived stays stored.

What a restore does not bring back: purged event types (streamed text and
output fragments, model-request telemetry, update bookkeeping, startup
phases, credential selection and late-rejected events), which only a running
turn or a debugger reads; the turn and queued messages the stop step
cancelled; goals it paused (they stay paused, so the agent does not start
again on its own); and one-time automations it retired.

### Keep-live ("Never archive automatically")

`PUT /v1/workspaces/:workspaceId/sessions/:sessionId/retention` with
`{ "keepLive": true }`, `keepLive: true` on session create, or the SDK's
`updateSessionRetention`, exempts a session from the idle archive until it is
turned off. It is workspace-wide and cannot change once a session is archived.

It does not stop a person's own Archive. The API answers 409
`session_archive_blocked` with a `keep_live` blocker, so an agent or script does
not archive such a chat by accident; repeating the request with
`confirmKeepLive` listing the chats archives them. The app confirms the chat
itself at once and asks only about sub-chats that are kept. Archiving never
clears the mark: the archiver stores the chat, and after Undo or a later restore
it is kept from idle archiving again, until someone turns the mark off.

### In the web app

- Archive (in a chat's row, menu, header and the command menu) takes the chat
  out of the list at once and shows a notice with Undo for ten seconds, saying
  the chat moves to long-term storage and can be restored from Archived. When
  sub-chats are still in use or never archived automatically, nothing is
  archived: a notice says how many and names them, and "Archive all" ("Archive
  both" for one) archives them with the chat.
- An archived chat opens normally with a notice above its timeline that it is
  archived, a "Restore chat" button for a root chat the person can archive,
  and a "Continue in a new chat" button, which opens a new chat with a message
  pointing at it; the composer is not shown. While a restore runs, the notice
  says the content is coming back, and the chat opens for new messages once
  it is live.
- "Never archive automatically" (keep-live) is next to Archive in a chat's menu
  and right-click menu with a check mark when on, in the command menu, and as a
  switch under Storage in the chat's Settings tab. A chat that has it on shows a
  quiet icon beside its title. It is offered only when the deployment archives
  idle sessions (`ClientConfig.sessionArchive`, present when archiving is enabled
  and object storage is configured) to people with session control.
- The session list's view menu links to the Archived page
  (`/workspaces/:id/archived`; the old `read-only-chats` path redirects), which
  lists every archived root chat in the workspace with title search, a project
  filter and sorting. Command-menu search finds archived chats too.

### Recovery and deletion

An archive left in `archiving` by a crashed worker for more than two hours is
abandoned: the session returns to live, and its planned objects are queued for
deletion in the same transaction. An `archived` session whose purge did not
finish resumes purging on the next pass. Abandoned uploads have no recovery
window. Deleting a session immediately makes both its current archive and
any earlier restored copies eligible for maintenance, even if the session is
live. The worker claims only due objects; its retry timeout cannot shorten
the recovery window.

### Removing secrets from the archive

The secret history scrub (docs/secrets.md, "Removing secrets from stored
history") also covers sessions in long-term storage. The database copies that
stay (session row, turns, goals, readable events) are rewritten in place; the
archive's read-only guard lets the scrub's updates through (it marks its
transaction) for content columns only and still refuses every other write.
Then the bundle and transcript are downloaded and verified against the
manifest, rewritten line by line, and uploaded under a fresh archive id, so a
published key is never overwritten. Each bundle row is redacted column by
column, through the column's lossless codec where it has one, and its other
bytes (numbers included) stay exact. A model-request snapshot is hydrated
from the bundle's own blob rows, redacted whole and re-encoded; its new blob
rows are added in digest order, blob rows nothing refers to any more are
dropped, and the footer's and manifest's content-blob row count follow. A
matched blob row a tool catalog still refers to stays, and the run reports
it as `cell_not_rewritten`. The
session's manifest is swapped to the new keys, sizes and SHA-256 digests only
while it is still the manifest that was read; nothing else in it may change.
The replaced objects are queued for immediate cleanup in the same transaction.
An object with no match in the current archive is kept as it is. An applied
scrub also releases all prior recovery copies of the selected chat: they may
contain text no longer present in the current chat. A dry run only reads and
counts, as `archive_bundle` and `archive_transcript`.

Any error from the swap is treated as an unknown outcome (the connection may
have dropped while it could still commit, or after it did), and the uploaded
objects are kept, because deleting them could leave the manifest naming
objects that are gone. If the swap did not in fact commit, such an object is
already redacted, but nothing refers to it, so neither the deletion queue nor
deleting the session removes it; it stays in object storage until removed by
hand. The scrub deletes uploads directly only when the swap was never
attempted (an upload failed) or lost its compare-and-swap. Even a missing
manifest after an error can mean the swap committed and a restore has already
queued the new objects for recovery. If the manifest disappears between the
live and archive passes, the run reports `archive_manifest_changed`: retry
the scrub to include the newly restored rows and release the old copies.

## Answers of finished code calls

A call an agent makes from code (`session_attempt_codemode_calls`) keeps its
answer in `result`. The program reads it while the turn runs: the API answers
code-mode requests only for the running turn, attempt and generation. Once the
turn has ended, only the archive, the secret scrub and deletion touch it, so it
need not stay in PostgreSQL. It is off by default:

| Setting | Default | |
| --- | --- | --- |
| `OPENGENI_CODE_CALL_ANSWER_STORAGE` | `off` | `compare` writes and checks the copies; `move` then also empties the rows |
| `OPENGENI_CODE_CALL_ANSWER_AFTER_HOURS` | 24 | Hours since both the turn and the call ended |
| `OPENGENI_CODE_CALL_ANSWER_RETENTION_DAYS` | 60 | Days a copy is kept |

Only turns that have ended for good count: `completed`, `failed`, `cancelled`,
`superseded` and `withdrawn_for_edit`. One that waits for an approval, an answer
or capacity, or that is recovering, keeps its answers. Everything else in the row
(the call, its arguments, state and times) stays.

**How it is proved.** The storage maintenance run takes a chat's answers, oldest
first, up to about 4 MB as stored or 64 million characters at a time, and writes them
to one compressed file (`code-call-answers/<workspace>/<session>/<id>.jsonl.zst`),
each as the exact text PostgreSQL gives for it. Then it downloads the file and compares every answer with
its row, text and codec version. Only when all are equal do the rows get the
file's id (`result_file_id`) and the file `compared_at`. `compare` ends there, and
the rows still hold their answers. `move` downloads the file again and empties the
rows in a transaction that compares each of them once more. If one answer differs,
no row changes, the file is discarded and a later pass writes a new one. Each pass
logs its counts, `differentAnswers` among them. With storage missing or
unavailable, the answers stay in the database.

A chat that fails logs a warning with what kind of failure it was (`errorCode`,
`causeClass`, `sqlState`) and `sessionKey`, a hash of its id. The passes for the
other content below do the same. This finds the chat:

```sql
select id, workspace_id from sessions
where left(encode(sha256(id::text::bytea), 'hex'), 16) = '<sessionKey>';
```

**Turning it on.** Grant the runtime role
`opengeni_private.list_codemode_answer_work_v1(timestamptz, boolean, uuid[], integer)`,
which migration 2298 withholds; until then the pass does nothing. Run `compare`
until its passes find nothing more, check the counts, and only then use `move`.
Each step writes a new version of the row, so vacuum has work to do. Rewrite the
table afterwards (see "Returning disk space") to give the space back. After `move`
has run, don't roll back to a release without migrations 2297 and 2298: it would archive a
chat without its moved answers, and its scrub wouldn't reach them.

**How long copies are kept.** 60 days after a file was written it is deleted, and
its rows get `result_expired_at`. That also happens when the setting is `off`
again. An answer still in its row stays. A chat's archive holds everything by
itself: the bundle gets the moved answers back into their rows, the files are
queued for deletion when the purge ends (after the recovery window of a replaced
archive, but never later than their own time), and a restore puts the answers back
into the rows. If a file can't be read, the chat isn't archived.

**Deletion and secrets.** Deleting a file's row, also by deleting its chat or
workspace, queues the object for deletion in the same transaction. The secret
scrub rewrites a matching file under a new key and queues the old object; it
reports them as `code_call_answer_files`. A file that was never finished is
removed after two hours.

## Old technical events

Some events are read only while their turn runs: `agent.model.request`,
`turn.startup.phase.started`, `turn.startup.phase.completed`, and the
`agent.message.delta` pieces of a message whose `agent.message.completed` is
stored. An archived chat keeps them in its bundle alone. Live chats can lose them
from PostgreSQL too, once they are old. It is off by default:

| Setting | Default | |
| --- | --- | --- |
| `OPENGENI_TECHNICAL_EVENT_STORAGE` | `off` | `compare` writes and checks the copies; `move` then also deletes the rows |
| `OPENGENI_TECHNICAL_EVENT_AFTER_DAYS` | 14 | Age of an event before it may be written |

Event lists and streams then step over the missing sequence numbers, as they do
in an archived chat. In a compact conversation read, the event before such a gap
covers it with `coveredThrough`, so the web chat doesn't offer steps that are not
there. These stay in the database:

- `turn.event.rejected_late`, which counts towards credit totals
- `codex.credential.selected`, which usage facts are repaired from
- `system.update.*`, which later deliveries and duplicate checks read
- `agent.reasoning.delta`, the only copy of text that people see, and
  `sandbox.command.output.delta` (see "Old command output")
- a delta whose message was never completed
- `turn.startup.phase.failed`, every `agent.model.request` with the phase `failed` or
  `timed_out`, and all requests of a turn that the model never answered: the web chat
  shows why the turn has no answer

**How it is proved.** The storage maintenance run walks each chat's events in
order, 20,000 at a time. It stops before the first event that is too young, and
before a technical event whose turn has not ended for good. It writes the
technical events among them, up to about 4 MB as stored, to one compressed file
(`session-events/<workspace>/<session>/<id>.jsonl.zst`), each as its whole row.
Then it downloads the file and compares every row. Only when all are equal does
the file get `compared_at`, and the chat's `session_event_storage.stored_through`
moves on. `compare` ends there. `move` downloads the file again and deletes the
rows with a statement that compares each of them once more. If one differs, none
of the file's rows goes, and they are written again. Each pass logs its counts,
`differentEvents` among them. Fewer than 200 events at the end of a chat wait for
more; the chat is looked at again after a week.

**Turning it on.** Grant the runtime role
`opengeni_private.list_session_event_file_work_v1(timestamptz, boolean, uuid[], integer)`,
which migration 2302 withholds; until then the pass does nothing. Run `compare`
until its passes find nothing more, check the counts, and only then use `move`.
After `move` has run, don't roll back to a release without migration 2302: its
secret scrub wouldn't reach the files.

**Keeping, deletion and secrets.** The files belong to the chat and are kept as
long as it is. Archiving and restoring leave them alone, so the bundle of a chat
whose events had moved doesn't contain those. A file that was only compared is
deleted when the archive's purge ends: the bundle has its events, and a restore
doesn't put such rows back. Deleting a file's row, also by
deleting its chat or workspace, queues the object for deletion in the same
transaction. The secret scrub rewrites a matching file under a new key and queues
the old object; it reports them as `technical_event_files`.

**Putting rows back.** Nothing reads the files in normal use, so moved events come
back only by hand, one chat at a time:

```sh
bun run operator:restore-technical-events --session <id> [--file <id>] [--apply]
```

Without `--apply` it only downloads the files and reads them through. The API image
ships it: run it from `/app` with the deployment's object storage settings and
`OPENGENI_MIGRATIONS_DATABASE_URL` set to the database owner, which must be a
superuser. Each file is one transaction: it inserts the rows with every column they
had and compares each with its text in the file. If one differs, is there already, or
belongs to a turn that is gone, nothing of that file changes. No trigger sees the
rows, since an ordinary insert would give them new sequence numbers and export them
again. The chat must not be archived, and its row stays locked while a file is put
back, so a running turn may wait a few seconds. A file that fails is reported and the
rest go on; the command then exits with 1.

The file is then one that was only compared, so the next pass in `move` takes the rows
out again. Set `OPENGENI_TECHNICAL_EVENT_STORAGE` to `compare` or `off` first to keep
them. Don't restore a chat while a secret scrub is changing it, or scrub it once more
afterwards: the scrub may already have passed the rows.

## Old model history

A compaction or `/clear` replaces model history: the old items stay as rows with
`active = false` and are never sent to the model again. Large ones can leave
PostgreSQL once they are old. It is off by default:

| Setting | Default | |
| --- | --- | --- |
| `OPENGENI_MODEL_HISTORY_STORAGE` | `off` | `compare` writes and checks the copies; `move` then also takes the content out of the rows |
| `OPENGENI_MODEL_HISTORY_AFTER_DAYS` | 14 | Age of an item before it may be written |

An item moves when its row holds more than 2,000 bytes as stored. The row stays,
names the file in `item_file_id`, and keeps the item's type, role, name, status and
IDs in `item_ordered`. Tool call rows from before migration 1979 have an empty
`tool_call_id`; it is filled in then, with the ID that the whole item gives. A row whose
ID would change stays, and so does its file. These stay whole:

- every item from the first one that the model is still sent
- items of a turn that has not ended for good two weeks ago, and of a failed turn,
  which may be retried
- developer messages, which show what the chat was last told
- rows without a turn, which a fork copied
- everything in a chat with `codex_compaction_mode = 'remote_v2'`, or whose live
  history has a provider's own compaction: switching provider there rebuilds the
  history from the old items

So a running chat never waits for object storage, and a check constraint keeps a
moved item from becoming live again. The web chat shows events, not these rows.

**A fork needs the items back.** Copying a chat, or forking it at an old message,
copies old rows too. The database then refuses with the files it needs
(`OGF04`), the API puts those items back in the source chat and forks again. If
object storage is down, only that fork fails, with a 503. The files stay. After
another 14 days a pass compares them with the rows and moves the items out again.

**How it is proved, and turning it on.** The steps are those of
[old technical events](#old-technical-events), with files under
`session-history/<workspace>/<session>/` and progress in
`session_history_storage`. Grant the runtime role
`opengeni_private.list_session_history_file_work_v1(timestamptz, boolean, uuid[], integer)`,
which migration 2303 withholds. After `move` has run, don't roll back to a release
without migration 2303: its forks would copy what is left of the moved items.

**Keeping, deletion and secrets.** As for technical events. The bundle of an
archived chat holds what the row held, so moved items stay in their files. The secret
scrub reports the files as `model_history_files`. It cleans them both before and after
the rows, since a fork can put items back in rows in between. If a fork put items
back at any time during the scrub, it reports `stored_file_changed`: run it again.

## Old tool calls

The arguments and results of tool calls are most of what an old chat takes in
PostgreSQL, and hardly anyone reads them in full two weeks later. Large ones can
then leave it, in live and archived chats alike. It is off by default:

| Setting | Default | |
| --- | --- | --- |
| `OPENGENI_TOOL_CALL_STORAGE` | `off` | `compare` writes and checks the copies; `move` then also takes the content out of the rows |
| `OPENGENI_TOOL_CALL_AFTER_DAYS` | 14 | Age of a call before it may be written |

`agent.toolCall.created` and `agent.toolCall.output` events move when their row holds
more than 2,000 bytes as stored, their payload is over 4 KB, and what stays is at most half
of it. The event stays, with its ID, sequence and time:

- A result keeps exactly what the web chat's preview of it shows. A preview never cuts
  JSON text, since a row reads it to know how the call went. Here it stays JSON with every
  field, but with shorter strings and lists, so the row finds the same in it. When that is
  still too long, or the JSON names an image, the row is marked and a preview puts the
  content back first.
- A call keeps everything but `raw` and its arguments. Of those it keeps `id` and `name`,
  which readers of old rows look at.
- The payload names its file and full size in `opengeniStoredPayload`. No reader ever
  returns that key.
- The oldest rows have no `tool_name` and `tool_call_id`. They are filled in then, as the
  whole payload gives them. A row where either would change stays, and so does its file.

These stay whole: calls of a turn that has not ended for good, calls that the conversation
shows itself (images, published files, app actions), and results whose preview would lose
something beside the output or that hold an encoded string or a private key.

**A full read puts the content back.** A read that asks for the full content stops in the
database when it meets a shortened call (`StoredToolCallsNeededError`), so it can't
take the short version for the whole. `withStoredToolCalls` then has the files put back in
the rows, 1 MB of stored content at a time, and reads again. The reader found the calls
with its own rights before storage is asked. The payload is what it was, and
no event is sent. The copy stays in storage, and after another 14 days the pass
compares it with the rows and moves them out again.

| Puts it back | Doesn't |
| --- | --- |
| Event pages with `payloadMode=full`, except results asked for as previews. Of those, only JSON that could not stay readable is put back | `payloadMode=summary` and `none`: they give the full size and say that the payload is cut |
| The event stream, when a client resumes before the call | Lists of chats, search, counts, turn timings and maintenance |
| Agents' `session_events` with a call's arguments or output, or full payloads | `session_events` without them |
| The console's, the Teams bot's and an agent's test chat's transcripts | Forks: they copy no events |
| An annotation on a result | |

Opening an old chat asks for neither arguments nor results. Opening its steps asks for
results as previews, but for arguments in full, so large arguments come back then.
So do results that a row draws in full, such as pictures and lists of hits. If object storage is
down or the database can't be written, only the full read fails, with a 503.

**What it would bring back** is known before `move` is turned on. In `compare` and `move`,
`opengeni_stored_tool_calls_read_total` and `opengeni_stored_tool_call_chars_read_total`
count, by `reader` and `content`, the calls whose files a full read has put back, or would
have. Every reader names the calls it needs whole, also those it then has no room for.
`content` is what was asked for: `arguments`, `run_on`, `picture` or any other `result`. The
rest of the same files is `neighbour`. Each file counts once per 14 days, so a neighbour
that someone asks for later is still counted as one: keeping neighbours out would save at
most that much. In `compare` an opened row counts when its tool draws the whole result
(`RESULT_DRAWING_TOOLS`). That includes `run_on`, which only apps that aren't updated still
ask for. Compare the counts with the characters the pass says it stored.

**How it is proved, and turning it on.** The steps are those of
[old technical events](#old-technical-events), with files under
`session-tool-calls/<workspace>/<session>/` and progress in
`session_tool_call_storage`. Grant the runtime role
`opengeni_private.list_session_tool_call_file_work_v1(timestamptz, boolean, uuid[], integer)`,
which migration 2306 withholds. After `move` has run, don't roll back to a release
without migration 2306: it would show the shortened calls as whole.

**Keeping, deletion and secrets.** As for technical events. A chat archived after its
calls moved has them short in its bundle and its transcript, which says that they are cut
and how large they were. The files stay, and restoring the chat leaves the events as they are. The secret scrub reports the files as `tool_call_files`, and cleans them before and
after the rows, as for model history.

## Old command output

What a command prints is stored as `sandbox.command.output.delta` events, one row for
each piece. Two readers use them: `command_read` and `command_wait`, and the web app's
Terminal. In live chats the old ones can leave PostgreSQL. It is off by default:

| Setting | Default | |
| --- | --- | --- |
| `OPENGENI_COMMAND_OUTPUT_STORAGE` | `off` | `compare` writes and checks the copies; `move` then also deletes the rows |
| `OPENGENI_COMMAND_OUTPUT_AFTER_DAYS` | 14 | Age of a row before it may be written |

These stay in the database:

- each chat's newest 1,001 rows of it. The Terminal reads the newest 1,000 rows
  (`SANDBOX_TERMINAL_HISTORY_ROWS`, which the server uses too), of this and its own
  output together, and whether there are more. So it gets the same page as before. It never
  asks for an older one
- the output of a command that hasn't ended, and what the chat printed after it
- rows that no command read can find, such as those of a command run from the Terminal

**Reading.** `session_command_output_spans` says which commands a moved file holds, and
which rows of each. A command read takes the rows it needs from the database and from
those files in one snapshot, so it returns the same text and the same cursors as before.
It downloads a file only when it needs rows from it. If object storage can't give the
file, the read fails and says to try again; it never returns less output as if that was
all. A read of a command without moved output doesn't depend on storage. Event lists and
streams step over the missing sequence numbers, as for technical events.

**How it is proved.** As for technical events: one compressed file at a time
(`session-command-output/<workspace>/<session>/<id>.jsonl.zst`, up to about 1 MB as
stored), each row whole, read back and compared before it counts and once more by the
statement that deletes it. Progress is in `session_command_output_storage`. Grant the
runtime role
`opengeni_private.list_session_command_output_file_work_v1(timestamptz, boolean, uuid[], integer)`,
which migration 2319 withholds. After `move` has run, don't roll back to a release
without migration 2319: its command reads would leave out what has moved.

**Keeping, deletion and secrets.** As for technical events. An archived chat keeps the
rows that hadn't moved in its bundle alone, and a restore doesn't put them back, so a
command read in a restored chat finds only what had moved before. The secret scrub reports
the files as `command_output_files`.

**Putting rows back.** With the command for technical events and `--command-output`.

## Streamed text deltas

A model answer or reasoning stream arrives as many small provider fragments.
The turn writer flushes them at most one window apart (100 ms; the first
fragment of a turn, after a structural event such as a tool call or a
completed message, or after a silence of one window goes at once, so time to
first token is unchanged) and stores each flush's adjacent `agent.message.delta` or
`agent.reasoning.delta` fragments (one message and phase, plain
`text`/`messageId`/`phase` payloads, at most 48 KiB of text) as one row. Live
subscribers receive exactly the stored rows. The text and the order of every
other event are unchanged; only the provider's fragment boundaries are not
kept. Reasoning fragments are joined with the separator every reader uses
(`reasoningDeltaSeparator` in `@opengeni/events`: a part that opens bold right
after one that closed bold starts a new paragraph), so reasoning renders the
same from fragments, merged rows or the read-side coalescer. On staging
traffic this stores about a fifth of the fragments, with no
deletes afterwards and so no table or index churn.

### Rows folded by earlier versions

Before write-time merging, a maintenance pass folded each settled turn's runs
of fragment rows into the run's first row. Those rows keep their id, sequence
and timestamps, and a payload in the shape live streams deliver:

```json
{
  "text": "the whole run's text",
  "coalescedUntil": 1234,
  "messageId": "optional, as on the fragments",
  "phase": "optional, as on the fragments",
  "folded": {
    "v": 1,
    "parts": [[0, 0, 0, 17, 5, "id-of-fragment-1"], [1, 1520, 1610, 18, 3, "id-of-fragment-2"]]
  }
}
```

Each part is `[sequenceOffset, occurredOffsetMicroseconds,
createdOffsetMicroseconds, producerSeq, textLengthInUtf16Units, id]`, relative
to the folded row. Readers treat a delta with `coalescedUntil` as covering the
sequences up to it; event streams and compact pages report that coverage, and
raw pages skip the removed sequences. The pass no longer runs; its routines and
the `opengeni_private.session_turn_delta_folds` bookkeeping table remain until
a later contract migration removes them. Fragments of unfolded older sessions
leave PostgreSQL with the idle-session archive.
