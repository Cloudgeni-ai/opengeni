# Knowledge and Agent learning

Knowledge is the durable retrieval system from maintenance migration **0461**.
It replaces agent Memory and the separate reviewed Knowledge authoring lane.
Conversation history and temporary task notes keep their existing jobs.

Knowledge is retrieval-only information, not the destination for persistent
behavior. Requests such as "keep replies concise in future sessions" belong in
workspace instructions or an applicable Skill, within the intended scope, rather
than a Knowledge fact about a preference. The always-present CORE teaches this
choice independently of existing governance. See
[durable context write routing](company-brain-write-routing.md#behavior-is-not-a-knowledge-fact)
for scope, mixed requests, and truthful save confirmations.

## Drafting Knowledge from selected sources

Open **Knowledge → ⋯ → Preview Knowledge curator** to inspect the ready-made
agent before adding it. Once a curator is available, **Open Knowledge curator**
in the same menu takes you to that agent. Connect missing sources in
**Capabilities → Connections**. In its chat, name the pages or files and the audience.
For example, ask it to draft onboarding notes for your team from two specific
Confluence pages. The template asks for a sourced draft and confirmation before
saving. It also offers an optional weekly report about possible duplicates and
outdated workspace entries. Adding the agent does not start a schedule.

These are editable agent instructions. The actual controls on reads and saves
are the source permissions, chat access and Agent learning policy. Use
**Review first** when proposed changes must remain inactive until reviewed.

## Sources, records and storage

Agents encounter information through chat attachments, user messages, connected
systems such as Slack or Drive, repository tools, and ordinary scheduled work.
They retain useful source content or findings through the same Knowledge service.
A finding need not duplicate an excerpt as a second source entry: it can cite an
already retained source revision and a page, passage, message, or code location.

- **Original files:** immutable bytes in object storage, with `files` metadata and
  explicit workspace or personal ownership in Postgres. Attaching a file in a
  normal chat uses the same retained original as other upload paths.
- **Retained sources and findings:** `knowledge_entries` and exact immutable
  `knowledge_entry_revisions` in Postgres. Kinds are source, fact, decision,
  requirement, incident, note and group. Source metadata identifies the original
  file, connector, conversation or repository location when available.
- **Evidence and organization:** revision-pinned evidence and typed relationships
  in `knowledge_entry_links`. Groups are ordinary Knowledge entries; one record
  may belong to several groups. A group or relationship never grants access.
- **Publication and review:** immutable decisions and operation receipts. The
  current published revision and newest pending revision may coexist.
  `knowledge_review_batches` identifies changes from the same turn or scheduled
  run; counts include only currently accessible, reviewable revisions.
- **Search:** keyword and embedding projections are rebuildable caches. They own
  neither content nor publication. Every chunk indexes its entry title; hybrid
  search includes graded lexical relevance before embeddings are available. Apply scope and evidence access checks before
  matching, ranking, counts, excerpts and pagination.

Uploading retains the original. Source preparation extracts searchable content;
it does not invent company facts. Ordinary chat attachments remain conversation resources; accepting a turn does
not parse or publish them into Knowledge. The agent first identifies useful
lasting information, then explicitly retains supporting evidence or a reusable
reference when warranted.
Off leaves the file available to the chat while refusing new agent Knowledge.
Document parsing and indexing are mechanical infrastructure.

Integrations give agents tools and access; they do not import provider content
into Knowledge. For recurring work, such as summarising a Drive folder or a Jira
project every morning, create an ordinary agent schedule that uses the
integration's tools; the agent saves lasting findings with `knowledge_save`
under the usual learning policy. No separate ingestion workflow or integration
scheduler decides what the company should remember.

Integration Knowledge sync (Google Drive, OneDrive, Jira/Confluence) was
removed. Migration 1275 deleted the leftover source sync tasks with their runs,
sync state and wakes, and the stored `knowledge_source` facets. Migrations 1419
to 1430 then detached and dropped the seven sync tables. Requests that
still carry `agentConfig.knowledgeSource`, or call the remaining source routes
of the public SDK, answer 410 with the message in
`packages/contracts/src/knowledge-source-sync-retirement.ts` until the next SDK
major. Imported Documents, Knowledge entries and source provenance remain
readable. See [Atlassian](atlassian.md) and
[Google Drive](google-drive.md) for their MCP connections.

A failed vector-index batch keeps its last completed projection and the durable
queue retries it with backoff. The stored job reason stays the SQL lifecycle's
fixed `embedding_unavailable` code; the worker warning carries only the
content-free cause: `knowledge_index_embedding_failed` with the provider HTTP
status, `knowledge_index_persistence_failed` with the SQLSTATE when a
PostgreSQL error caused it, `knowledge_index_usage_limit_reached`, or
`knowledge_index_failed` for any other worker-side failure.

The vector index is built by one deployment-wide pass at a time
(`apps/worker/src/activities/knowledge-indexing.ts`). A pass works in rounds.
Each round claims a few jobs and gives each one batch: one embedding request,
stored with its usage and any debit in one transaction, behind the same gates as
before (funding and credits, usage allowance, the monthly indexed-chunk limit,
EU residency, the publication guard). A job with more chunks goes back to the
queue due now, so the next round's claim decides again whose turn it is. The
pass keeps starting rounds until a claim finds nothing due or its time budget is
spent. Each embedding request waits until the configured chunk rate allows
that request's own chunks, so a one-chunk note is not held back for a full
round, and its chunks are taken from that allowance when the request is sent.
A job waits only after its gates have passed, so a job that will not be sent
(unfunded, in review, limited) never delays the jobs after it; the wait is
outside its transaction, which is rolled back first so nothing the gates wrote
(such as the generation's frozen billing mode) is kept, and every gate runs
again in the transaction that sends the request.
A chunk is an excerpt of up to 1,200 UTF-16 code units with the entry title
added (`OPENGENI_DOCUMENT_CHUNK_SIZE` does not change it); its token count
depends on the text. The allowance is counted from the wall
clock inside the pass's own lifetime, so the rate holds across passes and
control workers without stored state, as long as one pass runs at a time (the
exact bound is in [deployment](deployment.md#knowledge-indexing-throughput)).
An indexing request is sent once: the provider client does not retry it, the
job's backoff does. It ends early
when a round embedded nothing, when an embedding request failed, when the rate
allows no further full request within its budget, or when the worker shuts down; no
lease is held between rounds; a request's wait holds its round's leases but no
transaction. A pass ends itself inside its
activity's timeout: at a fixed hard stop, or as soon as the activity is
cancelled, it starts no further request, aborts the one in flight and releases
the jobs its round had not finished (due at once, no backoff, no failed
attempt), so it is over before the next pass can start.

The claim (`knowledge_index_claim`, migration 2049) is fair between
organizations. Its first place is always the job that has been due longest in
the whole deployment, which bounds every job's wait. The other places go to the
oldest unfinished job of each organization with due work, organizations taken in
identifier order from a random starting point, then to their second-oldest, and
any place still free is filled oldest-first. A job that another transaction
holds locked is skipped and costs no place, so an empty claim means no due job
could be locked. A large import therefore gets one
place plus an equal turn, and a note saved in another organization is indexed in
the next round or two instead of behind the whole import. Leases, generations,
attempts, backoff and the billing columns are unchanged. Batch shape and the
rate are deployment settings (`OPENGENI_KNOWLEDGE_INDEX_*`). The rate is a
long-run cap of 256 chunks a minute by default, not a promise of unchanged
embedding usage: a backlog of short notes is indexed much faster than under the
old fixed schedule. Size provider headroom from the burst bound (the cap plus
one round in any 60 seconds), leaving room for search; operators can raise the
cap up to their provider's embedding quota, and `0` means unlimited. See
[deployment](deployment.md#knowledge-indexing-throughput) for the settings and
the metrics.

Review-first source content and findings belong to the same run's review batch.
The source tool may read that run's pending content so the agent can finish its
work; ordinary retrieval still excludes pending revisions. Source-job settlement
updates its checkpoint and summary, while the ordinary agent lifecycle owns task
completion. Each provider request, including retries, rechecks the live attempt,
current source selection and connection version. A source schedule requires its
connection owner's accepted human revision authority.


## Selective retention and discovery

Learning is part of ordinary work under the accepted destination policy. A user
need not say "remember" or separately approve useful retention in Automatic mode,
including Slack tasks. Direct user corrections, accepted decisions, product
preferences, constraints and their reasoning can be learning signals; task-only
tweaks and unaccepted assistant proposals are not settled reusable decisions.
Explicit requests not to retain particular information remain authoritative.
Standing behavioral preferences still follow Instructions/Skills routing and their
own settings, tools and writable scope.

Retrieve relevant published Knowledge before work that relies on prior decisions
or requirements; unrelated turns do not require a search. Update one conclusion
entry per experiment rather than saving every round. For incidents retain settled
impact, cause, fix/workaround and outcome when known, rather than live status.

A saved entry should help answer a plausible future question. Routine approvals,
acknowledgments, temporary task instructions and status chatter stay in the
conversation. Agents inspect screenshots visually and retain a supported
observation, requirement or incident when useful; an upload or successful OCR
extraction alone is not a reason to create Knowledge.

Source metadata distinguishes `purpose: "evidence"` from `purpose: "reference"`.
Supporting evidence preserves original messages, files and exact revisions but
is omitted from ordinary published listing/search before ranking and pagination.
Findings and deliberately retained reference documents remain discoverable.
Exact get, evidence traversal, Files-related inspection, history and review keep
their existing authority checks. Explicit `includeEvidence: true` searches or
the browser's **Include supporting evidence** control expose supporting sources.
Collection membership does not change source purpose or access.

Entry listing and search accept optional `createdSince`, a timezone-qualified ISO
datetime (for example `2026-10-01T00:00:00Z`). It includes entries whose original
`createdAt` is at or after the cutoff; editing, revising or publishing an older
entry does not make it newly created. Rolling migration **0640** applies this
filter in the authorized database candidate set before keyword/vector ranking
and pagination, for every view and scope. It grants no access. Omission preserves
existing behavior, and changing the cutoff invalidates an existing search cursor.

Historical agent-prepared file sources and non-migrated conversation sources are
classified by typed preparation/provenance identity; migrated reference records
are preserved. No source body, original file, decision or evidence link is
rewritten or deleted. An explicit purpose on a new revision wins. Promoting an
existing source to a reference uses the ordinary versioned edit/review lifecycle;
retrying file preparation reuses the existing receipt and does not promote it.

`knowledge_retain_message` creates supporting evidence. `knowledge_retain_file`
defaults to supporting evidence and accepts `purpose: "reference"` for a
selected reusable source. Images retained as evidence preserve the original
without requiring OCR; their empty source text carries `retention: "reference"`.
Reference files still require nonempty extracted text. Opening a file source
shows its original preview first with extracted text collapsed below it.

An API without the document parser, as in the hosted images, has a worker read
PDF, Office and image files. Text files are read by the API itself. The request
(`POST /v1/workspaces/:workspaceId/knowledge/files/:fileId/prepare`, or the tool)
waits about 35 seconds and then saves the text with the caller's current access
and learning settings. If the read isn't finished, nothing is saved and the
answer says so: ask again in a moment, and that request saves it. Every request
checks access to the file first.

Answers that may pass later are HTTP 503 `upstream_unavailable` with
`retryable: true` and the reason in `details.code`; the tool returns the same
code as an error:

| Code | Meaning |
| --- | --- |
| `knowledge_file_reading` | The file is still being read. |
| `knowledge_file_busy` | Other files are being read first. |
| `knowledge_file_interrupted` | Reading stopped unexpectedly. |

The SDK reports these errors and does not repeat the request by itself. Trying
again means a new call: a script that reuses a Codemode call ID gets the answer
stored for that call. A file that can't be read, or wasn't read in the time
allowed (`knowledge_file_timeout`, under an hour), is refused with HTTP 422 and
the reason. A refusal is kept for a while so the same file isn't read over and
over; after `knowledge_file_timeout`, asking again starts a new read.

The worker keeps the text beside the original in the same object storage, under
the parser's version, until it is saved. It is never listed or downloadable, and
is deleted with the file or workspace, and in any case by a deletion scheduled
before the read starts. An API whose host offers no worker for this answers
`knowledge_file_not_read_here`.

### Preparing a save

`knowledge_prepare_save` and
`POST /v1/workspaces/:workspaceId/knowledge/entries/prepare-save` take a concise
`query` about the proposed information. The SDK exposes `prepareKnowledgeSave`
from `@opengeni/sdk/knowledge`. The operation requires a live agent with the selected tool, or a human Knowledge
reviewer, because it reads unapproved proposals. It writes nothing. It returns:

- a collection catalog with stable entry/revision IDs, current versions, scopes,
  names, descriptions, parent IDs and separate published/pending status;
- hybrid search matches across all authorized collections, separated into
  `published` and `needs_review`, with previews/excerpts and versioned IDs.

The normal catalog includes all authorized collections in one call, paging
internally rather than stopping at the first 20 results. Large catalogs explicitly
report `complete: false` and per-view continuation cursors; descriptions longer
than 2,000 characters report truncation and can be fetched through `knowledge_get`.
The bounded catalog is fetched when needed, never composed into every prompt.
Collection descriptions are reauthorized against their current published/pending
revision after listing. Every
continuation uses the existing context-bound database cursor.

The agent skips unchanged duplicates, reads and improves an existing entry when
appropriate, or creates a distinct useful entry and chooses existing collections.
Conflicting information stays qualified and evidence-linked; search similarity
alone is not permission to overwrite it. Pending matches are unapproved and
cannot become accepted answers. An unavailable prepare tool falls back to
ordinary search in both views and collection browsing, without widening the
task's selected tools or permissions.

A create omits `entryId` and passes `expectedVersion: 0`. Opengeni derives the
id from `operationId` (`knowledgeEntryIdForOperation` in
`packages/db/src/knowledge-entries.ts`), so an exact retry replays the same
receipt. A correction passes an existing `entryId` and its current version. The
all-zero UUID is rejected. A supplied id that already belongs to another entry
fails as `knowledge_entry_id_taken` (HTTP 409), even when row-level security hides
that entry, instead of reading as operation-ID reuse.

### Model-visible discovery results

`knowledge_search` (first-party and Docs MCP) and `knowledge_prepare_save`
return the complete contract to every caller: HTTP, the SDK, Codemode scripts
and other programmatic callers receive the exact bytes. Only a model tool call
receives a compact copy, projected in the worker at the per-caller seam
(`projectAttemptToolResultForCaller` with
`packages/runtime/src/knowledge-model-projection.ts`), never in the API tool.
Search returns discovery cards: entry `id`, title, kind, scope, revision outcome,
and a snippet of the best content excerpt (or the preview when there is no
excerpt). The excerpt is one whole index chunk (up to 1,200 characters). The
first cards of a response show it whole, up to 1,200 Unicode code points each,
until the response has spent 2,400 code points on such snippets; every later
card shows its first 200 code points. A shortened snippet ends at a word
boundary (text without a space within 40 code points of the limit is cut at the
limit) and the card says `truncated: true`; a card without it shows the whole
excerpt or preview the search returned, which is still only part of a longer
entry. A snippet is always the exact start of its excerpt, so its offset stays
true. Nondefault archive/change state is preserved. Search mode, fallback reason
and a non-null pagination cursor remain visible. Use `knowledge_get` to read
full text, revision IDs for citations, and the current version before updating.
Pending results remain explicitly `outcome: "pending"`.

The sizes come from `scripts/knowledge-retrieval-eval/card-budget.ts`, which
reprojects saved search responses under candidate budgets. On the 50-question
synthetic eval (deterministic embeddings, first five results), cards that show
at least half of the expected passage went from 27% to 92% of the questions
whose entry was returned in keyword mode, and from 35% to 68% in hybrid mode;
the median model copy grew from about 1,130 to 1,580 tokens (keyword) and from
540 to 930 (hybrid). Longer snippets past the first two results, or longer
`more` snippets, added no coverage there. This was not yet checked on the BEIR
datasets or with a real embedding model.

A card also says where in the entry its passage is. When the snippet comes from
a matching passage that does not start the entry, the card carries `at`, the
passage's character offset, which `knowledge_get` accepts as `offset`. Up to two
further matching passages follow in `more` as `{ at, snippet }` (at most 120
code points each, cut and marked `truncated` the same way); a passage that overlaps one already shown is left out,
because neighbouring index chunks share text. A snippet taken from the start of
the entry or from the preview has no `at`.

An offset is a position in one revision's text. A card that carries `at` or
`more` therefore also carries `revisionId`, the revision that was searched, and
the reader passes it to `knowledge_get` together with the offset (and
`view: "needs_review"` when the card's outcome is pending). An entry can be
republished between the search and the read; without the revision the same
offset would open other text in the newer one. A superseded revision that was
published stays readable by its ID, so the passage is still at the card's
offset. When that exact revision is no longer readable (the entry was archived,
or a pending proposal was replaced or decided), `knowledge_get` answers
`{ found: false, reason: "revision_not_readable" }` and never another
revision's text; the reader searches again instead of reusing the offset. A card
without an offset carries no `revisionId` and stays as small as before.

### Reading a long entry

One source entry holds the whole extracted text of a file, which can be hundreds
of pages. `knowledge_get` returns it in pages (`maxChars`, default 8,000 and at
most 16,000 UTF-16 code units) and reports `contentRange` with `nextOffset`, so a
reader never has to start at the beginning:

- `offset` opens the entry at a known place, such as a search card's `at`.
  Offsets belong to one revision: pass the card's `revisionId` with it, and
  keep the returned `revision.id` as `revisionId` when continuing with
  `nextOffset` or `find.more`, so a republish in between cannot shift the text
  under the reader.
- `find` (at most 200 characters) searches inside the entry and returns
  `find: { mode, matches: [{ at, snippet }], more }` with up to ten matches in
  reading order. `mode: "phrase"` means the text occurs as written, ignoring
  case and line breaks. `mode: "terms"` means it occurs nowhere in the entry, so
  the matches are the places where the most of its words occur close together
  (within 300 characters), and `terms: { matched, of }` says how many of the
  words each of them holds. Only those places are listed: a place with fewer of
  the words is not, and at least two words must occur together. A word here is
  a whole word of two or more characters, compared without case: `net` does not
  match `internet`. Text written without spaces between words is therefore
  found as a phrase only. `mode: "none"` means nothing matches at or after the
  offset.
- Without `offset` the page starts shortly before the first match: 200
  characters, or a quarter of `maxChars` when that is less, so the match always
  starts inside the page. On a miss the page is empty, so a miss does not cost a
  page of unrelated text. With `offset`, only matches at or after it are listed
  and the page starts there.
- `more` means further matches of the same kind follow the listed ones, and an
  `offset` just past the last listed `at` continues with them. Matches are
  fixed by the whole text, not by the offset, so reading on lists exactly what
  one long listing would have listed next: nothing is skipped, repeated or
  grouped differently. The whole text is read on every call and no occurrence
  limit applies, so a word that occurs thousands of times cannot hide a later
  match.

A page never starts or ends inside a character that takes two code units (an
emoji, a rare ideograph): an `offset` inside one opens at its start, and a page
that would end inside one ends before it, so `nextOffset` always continues on a
whole character.

`find` reads the stored text directly. It needs no index, so it works for an
entry whose vector index is still pending and in deployments where search has
fallen back to keywords. Both first-party servers (`opengeni` and `docs`) share
this read (`readKnowledgeContent` in
`packages/core/src/domain/knowledge-passages.ts`).

Both agent search tools ask the read for up to three matching passages per entry
(the `passages` option of `listKnowledgeEntries`, migration 2035). The read
chooses them in rank order and skips an index chunk that shares text with a
passage already chosen, so the neighbours of the best chunk do not use up the
places of a distinct passage elsewhere in the source. With several passages
asked for they are passages of the text; the title is returned only when no
passage of the text matches. HTTP and SDK lists, and `knowledge_prepare_save`,
keep one excerpt per entry, the best index chunk as before. The option changes
only each entry's `excerpts`: which entries match, their order, their score and
the cursor are the same.

Both MCP search tools default to five results; callers can request up to 50 or
paginate. This default also applies to Codemode's MCP calls, although their
result shape stays complete. HTTP/SDK list defaults remain 20. The MCP input
schema uses UUID/date format annotations without long regex patterns; server
validation remains the same. Advanced scope, group, date, kind and mode filters
remain available.

Save preparation retains its existing lossless projection:

- kept: entry and collection IDs, `version` (the `expectedVersion` for an
  update), `revision.id` (for evidence pins), scope, `revision.outcome` and
  collection `view`, titles, kinds, group and parent IDs, descriptions, excerpts
  with their offsets, index status, `complete`, and every pagination cursor;
- removed: timestamps, rank score, revision number and lineage, creating
  session and review batch, and a collection descriptor's `revisionId`;
- removed only when equal to the default or to another shown field:
  `archived: false`, `change: "upsert"`, `sourceKind: null`,
  `descriptionTruncated: false`, `revision.entryId` equal to `id`, and
  `publishedRevisionId`/`latestRevisionId` equal to `revision.id` (so a pending
  revision above the published one, or a missing published revision, stays
  visible);
- `revision.preview`, the first 512 characters of the content, is omitted only
  when it is empty or a content excerpt starting at offset 0 already begins with
  it. The title never counts, because a short content such as a decision's
  answer can appear inside its title and still be the only place it is stated.
  A preview with unique text, such as when the best excerpt is a later chunk or
  there is no excerpt, is kept in full. Every excerpt, including title
  excerpts, is kept. Nothing is truncated.

An error, structured content, or a result that does not strictly match the
contract passes through unchanged. The model call's history item and timeline
event record the compact copy the model received; past tool outputs are never
re-rendered. MCP transport bounds the exact result to 1 MiB before this
projection, so compaction only shrinks results that already fit; a result that
is still larger than the model's inline size is stored and shown as a view like any tool's. Tests in
`packages/runtime/test/knowledge-model-projection.test.ts` cover exact Codemode
results, non-mutating model projection, and the unchanged save-preparation shape.

### Search availability and existing sessions

New configured sessions with Knowledge enabled mark only `knowledge_search`
eager on their already-selected first-party server (or Docs server when that is
the available search). Creation saves the normal `ToolRef.eager` selection;
scheduled occurrences freeze it with their accepted execution. No server,
permission or disabled capability is added. Other Knowledge tools stay deferred.
This uses the existing first-request preparation barrier in native OpenAI,
native Codex and generic-dispatch transports, not a second discovery mechanism.

Existing sessions' selections and accepted scheduled executions are not updated.
They stay deferred unless already explicitly eager. The compact search schema is
an ordinary schema update: deferred sessions see it on their next disclosure;
sessions that already explicitly exposed search eagerly may incur a one-time
tool-prefix cache miss on their next prepared attempt. New result projections
apply only at execution; previously stored model inputs and tool outputs are
never rewritten. No adoption marker, catalog version or compaction rewrite is
introduced.

### Measuring search

Search and reads publish content-free metrics from the API process, through the
same Prometheus registry as every other API metric:

- `opengeni_knowledge_searches_total{surface, mode, fallback_reason, results}`
  counts each completed search. `surface` is `mcp` (the `knowledge_search` tool
  on the first-party or Docs server, including Codemode calls) or `http` (the
  REST routes and the SDK). `mode` is the mode actually used, in the contract's
  own names: `keyword`, `hybrid`, or `vector` (semantic search). A hybrid
  request that fell back counts as `keyword` with its `fallback_reason`
  (`awaiting_funding`, `credits_disabled`, `quota`, `provider_unavailable`,
  `query_limit`, `region_restricted`); otherwise the reason is `none`.
  `results` is the size of the returned page: `0`, `1-4`, or `5+`.
- `opengeni_knowledge_search_duration_seconds{surface, mode}` is the duration
  of those searches, including the query embedding.
- `opengeni_knowledge_search_failures_total{surface, reason}` counts searches
  that started and returned no page. `refused` is a search an admission rule
  declined: no spendable credits, credits turned off in the workspace, an
  exhausted workspace or member usage allowance, the paid query size or rate
  limit, paid pagination, or an EU-only workspace whose embedding route has no
  EU residency record. Hybrid search answers all of these except paid
  pagination with keyword results, counted as a completed search with a
  `fallback_reason`, so this series is mostly explicit vector searches.
  `invalid_request` is a cursor that is malformed or belongs to a different
  search. `error` is anything else, including a provider failure in explicit
  vector mode, which has no fallback.
  A request that never starts a search is not counted: input the HTTP parser or
  the tool's input schema rejects (a `limit` above 50, for example), or a search
  of an agent's Memory collection refused because that Memory is off.
- `opengeni_knowledge_reads_total{surface, outcome}` counts answered
  `knowledge_get` and REST entry reads, with `outcome` `found` (the entry was
  returned) or `not_found` (no such entry for this caller, or a named revision
  that is no longer readable, which `knowledge_get` answers with
  `reason: "revision_not_readable"`). A read refused because the agent's Memory
  is off returns no entry and is not counted.

A request without query text is a listing and is not counted as a search. The
searches `knowledge_prepare_save` runs internally are not counted either. Labels
are closed lists: they never carry an organization, workspace, entry or revision
id, a title, an excerpt or the query. The observer
(`apps/api/src/knowledge-observability.ts`) changes no result, contract or
stored data, and a metrics failure is counted in
`opengeni_observability_observer_errors_total{observer}` (`knowledge_search` or
`knowledge_read`) without affecting the request.

Useful ratios: the `results="0"` share by mode (searches that found nothing),
the `fallback_reason!="none"` share (hybrid searches that ran as keyword), and
reads per search (how often a discovery card led to a full read).

Two on-demand tools measure what the metrics cannot:

- [`scripts/knowledge-retrieval-eval/`](../scripts/knowledge-retrieval-eval/README.md)
  asks 50 questions over a fixed synthetic corpus with long documents and
  near-duplicates, against real PostgreSQL, and reports entry recall, whether
  the text the `knowledge_search` tool returns overlaps the passage that
  answers, and the same on the model-visible copy. With its default deterministic embeddings it measures the
  mechanics of search, not semantic quality.
- `scripts/operator/bench-knowledge-search-scale.ts` times keyword, hybrid and
  vector search through the real read path at chosen corpus sizes and records
  the query plan. Measured numbers are in
  [`benchmarks/knowledge-search-scale.md`](benchmarks/knowledge-search-scale.md).

Neither is a CI gate.

## Personal and shared Knowledge

Personal and workspace Knowledge use the same schema, tools, versioning and
review lifecycle. A verified initiating human owns a private chat's personal
Knowledge; a shared chat writes to its workspace. Personal retrieval can also
read authorized shared records. Shared agents do not ambient-load a person's
private Knowledge. Neither a subject label nor provenance metadata proves human
ownership. Tools use the exact live attempt; HTTP uses the full authenticated
access boundary. Legacy role, session and ephemeral selectors remain restrictive.

The original file, source entry, evidence and findings all retain their authority.
A shared finding cannot point at private evidence. The human UI offers **Share with workspace** as an explicit, editable new entry. That action does not copy the
private graph, grant access to its original files, or keep the two entries synced.
Personal originals and Knowledge do not disappear just because their original
shared workspace is removed: they stay in the owner's Personal workspace and the
other workspaces where the owner turned them on. Migration derives original-file ownership from typed
chat resources, document authority and generated-artifact session references.
If several private owners already used the same original, each keeps access;
unrelated workspace readers do not. An original already referenced by a shared
chat or document keeps its existing shared authority. Unbound historical files
retain their prior workspace ownership instead of guessing an owner.

### Where Knowledge works

Every entry has a home: the workspace it was added in. The home always has the
entry, so it can always be managed from there. Beyond the home, each scope
follows the organization-wide ownership and reach rules:

- **Workspace** Knowledge works only in its workspace.
- **Organization** Knowledge works in every shared workspace of the
  organization, or only in the listed ones, plus members' Personal workspaces
  when that switch is on. This is the same shape as organization Skills, model
  keys, connectors, vaults and machines. Existing entries keep working in every
  workspace, Personal ones included.
- **Personal** Knowledge works in its home, its owner's Personal workspace and
  the workspaces the owner turned it on in, as their Only me meetings and files
  do. New entries start with no other workspaces. Entries saved before this
  change keep working in every workspace, until their owner narrows them.

The reach is enforced by `knowledge_scope_visible`, the row policy every
Knowledge read and write already uses, so it applies the same way to people,
agent turns, search, citations and review. A workspace an entry no longer works
in stops finding it on its next read. An entry that cites evidence can also be
hidden in a workspace where that evidence is not available.

`GET` and `PUT /v1/workspaces/{workspaceId}/knowledge/entries/{entryId}/reach`
(`getKnowledgeEntryReach` and `updateKnowledgeEntryReach` in the SDK) read and
change where an entry works, from any workspace that has it. The body is
`{ allowedWorkspaceIds: string[] | null, allowPersonalWorkspaces: boolean }`;
`null` means every workspace, and the home is never stored. Whoever may write
the organization's Knowledge changes an organization entry, choosing from its
shared workspaces. Only the owner changes a personal entry, choosing from the
organization's workspaces they belong to, and its Personal switch stays on.
Agents cannot read or change reach. Workspace entries return 409, unknown
workspaces or a Personal switch turned off on a personal entry return 422, and
people without write access return 403. A reach change is not a revision of the
entry: it keeps its version and review state, and is recorded in the audit log
as `knowledge.reach.changed`.

## Browsing Knowledge

The **Knowledge** page (`/state`) has **Library**, **Instructions** and
**Review** tabs; Review shows only while proposals wait. Entries, collections,
the Agent learning settings and add/edit flows open as pages with a back link, each
addressed by URL. Files are a **Files** Type filter in the Library, and
**Add → Upload files** saves originals that become File entries. Opening a file
shows its preview, extracted text and a link to related Knowledge. Old
`view=files` links open the Library filtered to files, and `view=skills` links
open Capabilities → Skills. Old Memory and Documents links redirect to Knowledge;
a Documents `?authority=` link, and `?scope=` on `/state`, open the Library
filtered to that scope.

**Agent learning** (Settings → Workspace → Agent learning; Knowledge ⋯ → Agent
learning opens the same page) holds the workspace defaults
for shared chats and your private-chat defaults, each row Off / Review first /
Automatic. One chat's own
override lives in the session dock's **Agent** tab, next to its identity and
capabilities; the composer's **+ → Chat settings** opens it. A new chat still
sets its draft choice in **+ → Chat settings**, and a schedule on its form.

The workspace rail marks Knowledge with an indicator while accessible Knowledge
proposals await review. That link opens the Review tab directly.
The indicator refreshes after local decisions, on window focus, and every 30 seconds
while visible; a transient refresh failure preserves the last known pending state.

The Library's one **Entries | Collections** control switches between a flat list
of entries and a flat list of top-level collections (no visible parent in the
selected scope). Every list without search text shows the most recently updated
first. An entry's change time is the latest decision on the revision the list
shows (publication, proposal or rejection), so approving a proposal moves it
up while a pending or rejected proposal never moves the published Library.
Archiving keeps the published revision, so the Archived view orders by that
too. A collection's is the newest of its own and that of any non-archived entry or
sub-collection below it that the reader can see in the selected scope; the walk
descends through sub-collections by membership. Collection rows show that date.
Writes keep each collection's newest change, and the member it came through, up
to date (migration 1032), so a list follows that chain and checks it for the
reader instead of walking every member. The walk still answers any collection
whose chain passes a member the reader cannot see or the scope filter excludes,
the Review queue, and organizations not yet built by their first Knowledge write.
Search keeps relevance order, with each row's own change breaking ties; an
**Added** window orders by creation time, the date it filters on. Review groups
and the Review queue also list the newest proposal first. Collections hides the
Type filter, keeping its value for Entries; search and the other filters find
nested collections too. Uploads and old Files links open Entries filtered to
files.
Rows open the entry's or collection's
own page with its content and evidence. A collection page lists its
sub-collections as their own group before its entries, and every entry or
collection page shows the path of parent collections (first parent at each
level, for example "in Runbooks › Payments"), each part linking to that
collection. Collections can nest and an entry can appear in several collections
without copying it. Search and filters use flat results so matching entries
remain discoverable regardless of their parents. Only collections and files carry
an icon; other kinds are named in the row's meta line ("Decision · updated 3
days ago").

`knowledge_entry_read` orders a list by `order` (`updated` by default from the
API, `created` with `createdSince`) and pages with a keyset on score, that
order's timestamp and id; it returns the timestamp as `lastChangedAt`. Callers
that send no `order` keep the old score and id order, and a cursor without an
order key continues in that order. Like any recency sort, a row whose change
time moves between pages can appear twice; the web list skips repeats. The
Collections view uses
`kind: "group"` with `rootOnly` before server pagination; each collection pages
its direct sub-collections (`groupId` with `kind: "group"`) and its direct
members using `groupId`, both newest first. A parent outside the selected scope,
archived parent, or inaccessible parent does not hide an accessible child from
the root. Published and outstanding pending membership edges are checked for
cycles under the publication lock, including at approval and restoration.
Detailed entry types remain in the optional filter and entry details. Manual
authoring starts with title and text. The UI calls groups **collections** and the
general `note` kind **General knowledge**. Collections organize entries without
granting access or becoming a separate storage authority.

Agents choose the closest type based on content: fact for a specific claim,
decision for an adopted choice, requirement for a need, incident for a problem
and its known cause/fix/outcome, or note for other useful context. A fact label is
not proof of verification. Agents are instructed to find and reuse existing
collections and entries across sources without asking users to classify content.
All finding types share retrieval, review, permissions and revision history.

## Agent learning settings

**Settings → Agent learning** (`/settings?section=learning`) groups three
destinations together. Knowledge's ⋯ menu, an empty Review and the chat Settings tab
link to it, and old `/state?page=learning` links redirect there. The page also
links to Knowledge → Review, where Review first changes wait:

| Destination | New-workspace default | Storage authority |
| --- | --- | --- |
| Knowledge | Automatic | Knowledge entries and revisions |
| Workspace instructions | Automatic | Native instruction revisions and active heads |
| Skills | Automatic | Native Skill folders, revisions and lifecycle receipts |

These defaults apply when no saved workspace or personal policy exists. Saved
choices (including Review first and Off), context overrides, and accepted-turn
snapshots are unchanged; no existing policy is migrated.

Each destination supports **Automatic**, **Review first** and **Off**. These
control agent authoring and publication. Off does not remove existing Knowledge,
disable installed Skills, prevent a human edit, or forbid a human plugin install.
External
message sending, tool approvals, secrets and other action permissions remain
separate from learning policy.

Workspace or personal defaults can be overridden per chat or scheduled task.
Overrides are sparse: selecting Inherit removes that category's override.
Chat options and the Advanced section of a schedule's form set these
overrides. Existing schedule
overrides are drafts until Save; Cancel discards them. Schedule and learning
changes commit together and restore together if scheduler synchronization fails. New-chat choices are retained
in the composer draft and committed with the session before its first accepted
turn; a keyed creation retry cannot change the original choices or reset later
settings. A control must target the
same owner layer the task actually uses, otherwise the write is rejected.

`agent_learning_revisions` stores immutable policy history.
`agent_learning_snapshots` freezes the effective categories, owner and producer
context for an accepted logical turn.
The worker presents the effective modes and Knowledge destination to the agent
through the governance prompt. It renders stable mode/scope facts, without
attempt identifiers or personal identities; the database snapshot remains the
enforcement authority.
Scheduled work resolves against its accepted
run time. Child work and recovery preserve their accepted producer policy; changing
settings affects subsequent accepted work, not an already running turn.

Sharing a private chat preserves the accepted turn's Personal destination for
that same verified initiating human, including tool operations, provider failover
and human Retry. It does not promote Personal writes into the workspace or rewrite
the snapshot or earlier model context. Newly accepted turns use the shared chat's
current destination. A genuinely incompatible retained scope fails at startup
with an explanation to send a new message; Retry cannot reopen that same turn.

A Personal workspace learns exactly like a shared workspace. Nobody but its
owner can be in it, and organization admins, other members and other workspaces
cannot reach it, so its Workspace layer is as private as the owner's Personal
layer. An Only me chat, or a chat that chose user memory, learns for its
verified person; a workspace chat, and work with no person such as a published
Site's guest chat, learns to the Workspace layer under that workspace's modes.
As in a shared workspace, only work that learns for its person reads that
person's Personal Knowledge and Only me files: a workspace chat there reads
neither, and the files it makes are Workspace files. Migration 1095 copied each
owner's saved Personal defaults, and their chat and task overrides from that
workspace, to the Personal workspace's own layer when it had none, so its chats
keep the modes the owner chose. Existing personal entries, Skills, instructions
and Only me files made there are unchanged; the owner and their Only me chats
keep them. Workspace chats and schedules there, including ones from before 1095
that learned for the owner, no longer read that earlier personal Knowledge or
those Only me files. A schedule that uses an Only me file needs an Only me
target chat, or the file shared with the workspace, as in a shared workspace.

An agent saves to the destination it explicitly chooses, beyond its chat's
default. From a chat that learns for its person, saving a workspace instruction,
changing an existing workspace Skill or Knowledge entry by its id, or creating a
Skill or entry with scope `workspace` reaches the workspace. From a shared chat,
changing the initiating person's own personal Skill by its id, or creating a
Skill with scope `user`, reaches that person. Such a change is governed by the
stricter of the chat's own mode and the destination owner's mode (the workspace's
or the person's) for that category, as of acceptance: Off refuses it, and Review
first leaves a pending proposal in that owner's review. Work with no verified
initiating person cannot choose a personal destination, nobody else's personal
Skill is reachable, permanent Skill deletion stays within the chat's own scope,
and shared Knowledge still cannot point at private evidence. The one deletion
exception is work the verified owner started in their own Personal workspace
(their chats and scheduled tasks): that workspace has no other member, so it
may also permanently remove the workspace's Skills under its own Skills mode
(migration 1070).

Only-me chats in a shared workspace can be scheduled as existing-session targets.
A selected personal connector source creates an owner-only session for each run,
using its frozen owning-human revision authority and the existing private-create
capability. The normal organization setting for private chats still applies in
shared workspaces. The generated session is atomically bound to that exact run;
its audit creator remains the scheduler. Other private scheduled work uses the
existing private chat or a Personal workspace. Private file attachments require
verified owner access and a personal destination.

### When an agent's save is refused

Every SQLSTATE 42501 refusal a Knowledge, workspace instruction or Skill write
can raise is classified by its exact message in one registry,
`LEARNING_REFUSAL_MESSAGES` in `packages/db/src/learning-refusals.ts`:

- A correction is a fixable choice the agent made: evidence or a source file
  readers of the destination couldn't open (for example a private file cited as
  the source of a workspace entry), a reference that is unavailable, or a scope
  the change must keep. The agent's tool result says what to change; the person
  sees no notice.
- A fence is a stale, interrupted or re-scoped attempt or host context. The
  change was not judged and is retried under current authority; no one sees a
  notice.
- A refusal is a genuine decision: Agent learning Off, or not permitted. The
  agent is asked to tell the person, and the timeline shows "Not saved"
  through the content-free `_meta` fact the model never sees.

A message missing from the registry is shown as not permitted, so no refusal is
lost silently. `packages/db/test/learning-refusal-audit-postgres.test.ts` walks
every routine and trigger reachable from the write routines in the migrated
schema and fails on an unclassified 42501 message, so a new one is classified
in the same change that adds it.

## Review and corrections

Automatic publishes an authorized write immediately. Review first stores an
inactive revision and returns a receipt; the agent continues without a chat
approval interruption. Pending revisions never enter normal agent retrieval. Agents can explicitly use
`view: "needs_review"` on search, browse and get to inspect accessible proposals
as unapproved context. They should search both views before creating entries or
collections, reuse IDs for corrections, and never treat pending content as an
accepted answer or instruction. Exact live-attempt and evidence access checks
still apply.
A correction awaiting review leaves the previous published revision available.

The Knowledge browser groups pending changes by chat turn or scheduled run. A
human opens the first proposal directly in the page, with All reviews returning
to the queue. A compact pending-item list stays beside the selected proposal,
so reviewers can scan the batch and switch items without leaving the review.
Review and its supporting entries stay in the page rather than a
modal. The reviewer sees changed text against the exact
published version, and approves or rejects it to move to the next change. Pending
prerequisites are shown first, even outside the loaded page. Sources and
collection placement are separated under Details, collapsed until requested;
following an evidence link keeps a Back path to
the proposal. History expands separately alongside Details, above entry
actions. Details is omitted when there is no supporting metadata. New entries show their proposed text, with long text expandable.
Workspace instruction review loads the current active instruction beside the
complete proposed revision before enabling approval. If that comparison cannot
be loaded, approval remains disabled. The activation ledger independently
rejects legacy or explicit agent replacements that would discard the active
instruction; reject those proposals and recreate them as an append or localized
edit. Editing Knowledge before approval and optional bulk selection remain available. A
selection of up to 100 exact revisions can be reviewed atomically. A complete
loaded group of up to 100 entries has an Approve all action; larger groups use
selections. Approval orders pending evidence before dependent findings. Rejected
initial entries remain discoverable in the Rejected view and can be restored as a
new revision. The Personal review filter includes only personal
Skills; workspace instruction proposals remain in workspace review.
Stale versions conflict rather
than silently overwriting another correction. Undo creates a new revision and
keeps the original decision history. Exact save retries within the same logical
turn recover the original operation receipt after worker replacement; changed
input or another logical turn conflicts. Instructions and Skills use their native
publication lifecycles in the adjacent review UI.

## Cutover and historical compatibility

0461 requires a stopped old runtime. Its owner-run conversion preserves exact
legacy Memory content and IDs, restrictive scopes, source versions, provenance,
relationships and lifecycle evidence. Resolved legacy sources and claims become
canonical source/finding/group records. Unresolved authority does not become a
shared record. Old Memory authoring and competing retrieval endpoints are retired;
the old Memory tables remain immutable historical evidence. The tables of the
first Knowledge store (sources, claims, reviews and proposals) are gone since
migration 2153.

Legacy workspace learning mode maps to instruction/Skill defaults. Explicit
Memory opt-outs map to Knowledge Off. Historical per-record learning source
exceptions remain in the frozen old policy history: they are not new task/chat
policies. The old evidence-to-behavior proposal writers are retired. Configure any
future workflow exception on its chat or scheduled task in Agent learning.
The tool that finished the old confirmations (`remember_confirm`) is retired too:
a tool selection may still name it, and gets nothing for it.

Pending native instruction proposals remain attached to their original inactive
revisions. Old pending workspace preference proposals
become inactive Skill folder revisions linked to the unchanged original revision;
the converted folder needs normal Skill review, not the old text-only confirmation.

Workspace State and guidance OKF export use bounded canonical published metadata,
not old Memory counts. They are not full-content Knowledge exports. Original file
downloads and entry/history reads retain their ordinary permission checks.

### Documents imported by the old Google Drive source sync

Files that the removed source sync imported from Google Drive stayed unreadable,
and Knowledge entries made from them followed the source's access, because only
the sync knew who could open the originals. Migration 2152 removes that rule
together with the reads of the old tables. An installation that still has such
files or entries stops at 2152 with their number, and nothing changes.

To continue, decide who may read them. Archive the entries and delete the
documents that not everyone in their workspace may see. Then let the rest follow
the ordinary access rules, as the owner of the database's tables:

```sql
BEGIN;
ALTER TABLE knowledge_entries NO FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_document_versions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_document_versions
  DISABLE TRIGGER knowledge_document_versions_immutable;
UPDATE knowledge_entries SET legacy_document_version_id = NULL
WHERE legacy_document_version_id IS NOT NULL;
UPDATE knowledge_document_versions SET file_id = NULL WHERE file_id IS NOT NULL;
ALTER TABLE knowledge_document_versions
  ENABLE TRIGGER knowledge_document_versions_immutable;
ALTER TABLE knowledge_document_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_entries FORCE ROW LEVEL SECURITY;
COMMIT;
```

Run the migrations again afterwards.

### Claims that exist nowhere else

The first Knowledge store kept claims with their reviews. Approved claims became
Knowledge entries, Skills or instructions. Migration 2153 drops that store and
keeps the receipts. It stops with two numbers, and nothing changes, when a claim
would be lost: one that was applied to a Skill or an instruction that is gone
without a removal receipt, or one that was approved but neither applied nor moved
to an entry.

List them as the owner of the database's tables, with the text each one holds:

```sql
BEGIN;
ALTER TABLE knowledge_claims NO FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_claim_reviews NO FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_facts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_change_proposals NO FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_entries NO FORCE ROW LEVEL SECURITY;
ALTER TABLE governed_learning_activation_receipts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE preference_registry_revisions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE workspace_instruction_policy_revisions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE skill_write_receipts NO FORCE ROW LEVEL SECURITY;
SELECT claim.id, claim.scope_kind, claim.scope_workspace_id, applied.destination,
  fact.predicate_key, fact.object_value, proposal.content
FROM knowledge_claims claim
LEFT JOIN knowledge_facts fact ON fact.id = claim.fact_id
LEFT JOIN knowledge_change_proposals proposal ON proposal.claim_id = claim.id
LEFT JOIN governed_learning_activation_receipts applied ON applied.claim_id = claim.id
WHERE (
    SELECT review.state FROM knowledge_claim_reviews review
    WHERE review.claim_id = claim.id ORDER BY review.review_revision DESC LIMIT 1
  ) = 'approved'
  AND (applied.id IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM knowledge_entries WHERE legacy_claim_id = claim.id))
  AND NOT EXISTS (
    SELECT 1 FROM preference_registry_revisions WHERE id = applied.destination_revision_id)
  AND NOT EXISTS (
    SELECT 1 FROM workspace_instruction_policy_revisions
    WHERE id = applied.destination_revision_id)
  AND NOT EXISTS (
    SELECT 1 FROM skill_write_receipts removal
    WHERE removal.account_id = claim.account_id AND removal.receipt ->> 'removed' = 'true'
      AND removal.receipt ->> 'skillId' = applied.destination_proposal_id::text);
ROLLBACK;
```

Save what you want to keep as an ordinary Knowledge entry, Skill or instruction.
Then record for every listed claim that the old copy is no longer wanted, with
your own user in place of `user:you`:

```sql
BEGIN;
ALTER TABLE knowledge_claims NO FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_claim_reviews NO FORCE ROW LEVEL SECURITY;
INSERT INTO knowledge_claim_reviews (account_id, scope_kind, scope_workspace_id,
  scope_subject_id, scope_key, claim_id, state, reason, operation_id, input_hash,
  actor_kind, actor_subject_id, initiating_human_subject_id)
SELECT account_id, scope_kind, scope_workspace_id, scope_subject_id, scope_key, id,
  'revoked', 'Read before the first Knowledge store was dropped, and not kept.',
  'drop-first-knowledge-store:' || id, input_hash, 'human', 'user:you', 'user:you'
FROM knowledge_claims WHERE id IN ('00000000-0000-0000-0000-000000000000');
ALTER TABLE knowledge_claim_reviews FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_claims FORCE ROW LEVEL SECURITY;
COMMIT;
```

Run the migrations again afterwards.

## Code ownership

- Contracts: `packages/contracts/src/knowledge-entries.ts`, `agent-learning.ts`,
  `agent-instruction-changes.ts`.
- Persistence and lifecycle: `packages/db/src/knowledge-entries.ts`,
  `knowledge-document-preparation.ts`, `knowledge-indexing.ts`.
- Host authority, source preparation and search: `packages/core/src/domain/knowledge*.ts`
  and `file-owner.ts`.
- API: `apps/api/src/routes/knowledge.ts`; first-party Knowledge tools and document
  adapters share the same service, not another write path. Search and read
  metrics: `apps/api/src/knowledge-observability.ts`.
- UI: `apps/web/src/components/knowledge/`; agent receipts:
  `packages/react/src/timeline/knowledge-receipt.tsx`.

The ongoing implementation/acceptance checklist is in
[`design/unified-knowledge.md`](design/unified-knowledge.md).

Generated originals retain the same private/workspace scope as chat uploads.
Video operations and screenshot cleanup preserve the accepted file owner so
background settlement and cleanup remain possible after a source session is
removed. These internal receipts grant no user or agent additional file access;
private video status and original downloads still require the verified owner.

Hybrid search treats plain multiword queries as alternatives for lexical recall while embedding the original query. This keeps relevant records discoverable when embeddings or vector indexing are unavailable.

Keyword search (rolling migration **2079**) matches an entry that holds any meaningful word of the query, not every word. A keyword request with a query sends `"keywordRanking": 2` to ask for it; a request without the field (a binary from before 2079) keeps the earlier every-word matching and scores. The ranking is part of the cursor's query hash, so a cursor issued under the earlier ranking asks for a refresh instead of continuing at a score from another scale and skipping results. Entries holding more of the query's words, and rarer ones, rank first. At most 32 words locate and rank, the longest first (then in lexeme order): a long pasted query costs at most 32 index scans, and its cursor, which carries two values per word, stays well under the 2,048 characters a list request accepts. Scores fall in two bands that never overlap: an entry with a keyword row matching the query as written (every word, or a quoted phrase) scores in [0.5, 1), any other in [0, 0.5). Negations keep their meaning in their own place in the query: `-"staging environment"` excludes the phrase, not each of its words, and `release -release` finds nothing. Candidates come from the GIN index on `knowledge_entry_search`, and every access and view check runs on their entries before anything is counted. A word is common when at least 1,000 entries the reader may read hold it, counted after every access, review-view and evidence check: an entry the reader cannot read, another tenant's row, or table statistics such as `pg_stats` never change which words are common or which entries match. The count is bounded: a word held by fewer than 1,000 entries of any kind is not common, and for one held by more, the same candidate and access checks run on the first 1,000 entries holding it, then 4,000 and so on, stopping once 1,000 pass. Common words still rank, but they do not select candidates unless every word of the query is common, in which case an entry must hold all of them. Word weights use the same counts. The first page of a search fixes them: each row returns the counts and common words its score came from, the cursor carries them (`keywordFrozen`), and later pages score with those instead of counting again. So an entry nobody changed keeps its score on every page, and the cursor never repeats or skips it, however other entries are added, archived or hidden between pages; a cursor whose counts do not fit the query asks for a refresh. Passages are read only for the entries on the requested page, chosen with the page's own score, order key and id, and the best excerpt is the passage holding the most, and rarest, query words. The keyword index has no fast-update pending list (`fastupdate = off`): every index search would read that list in full, so writes go straight into the index instead. Measurements: [`benchmarks/knowledge-search-scale.md`](benchmarks/knowledge-search-scale.md#keyword-search-after-migration-2079). Agents should start with a concise entity name, search authorized scopes by default, and retry a key name or browse before claiming knowledge is absent.

### User confirmations as evidence

`knowledge_retain_message` retains the exact accepted user-message text from the calling conversation, using the same scope and frozen learning policy as other agent saves. Its source identity records the session and message event ID (`source.externalId`), plus the original timestamp. It defaults to the calling turn's user trigger; machine-triggered turns must select a real earlier user message. Foreign-session messages are refused. Repeated retention reuses the source without reviving rejected or archived content.

A finding cites that source's entry and revision in `evidence`, with the message ID in `location.messageIds`. Corrections preserve earlier evidence, including conflicting originals, so a user confirmation explains why a newer value wins. The retained source can be inspected from the finding, and links back to its conversation. Retention is evidence capture, not approval or a claim that every statement is true.
