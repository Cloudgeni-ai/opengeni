# Session content blobs: write measurements

What changes in `session_content_blobs` writes, measured on PostgreSQL 17
with the default TOAST compression (pglz). Write-ahead log is the LSN
difference around the writes alone, with nothing else running on the
cluster; row counts are `pg_stat_user_tables` after a stats flush.

## Tool catalog entries

New sessions store tool catalog entries once per workspace, as references
(migration 2049, see
[workspace content blobs](../session-storage-lifecycle.md)).

One workspace, 20 sessions, each persisting the same 400-entry tool catalog
(entries of about 2 KB of JSON, comparable to MCP tool descriptions with
their schemas), each in its own transaction.

| | Write-ahead log | Session rows | Workspace values |
| --- | --- | --- | --- |
| Inline in every session (before) | 13.18 MB | 8,000 | 0 |
| Once per workspace, referenced (after) | 6.40 MB | 8,000 | 400 |

- Each session still writes one narrow reference row per entry; the entry's
  value is written once per workspace. The saving grows with entry size and
  with the number of sessions (sub-chats included) per workspace.
- Live storage follows the same split: values live once per workspace
  instead of once per session, and an archive deletes only the references.

## Model-context snapshots

A model request's SDK-prefix capture is recorded only when no wire-body
capture replaces it (see
[debug context capture](../run-lifecycle.md)).

One attempt making 60 model requests against a growing conversation (40 KB
instructions, 120 tools, 1.5 KB of new input per request), with a garbage
collection pass every 10 requests after the content passed the ten-minute
age.

| | Write-ahead log | Rows inserted | Rows deleted |
| --- | --- | --- | --- |
| SDK-prefix and wire captures (before) | 4.60 MB | 182 | 176 |
| Wire capture only (after) | 4.15 MB | 170 | 164 |

- Before, each collection pass deleted the SDK prefix's instructions and
  tools (no stored row named them once the wire capture replaced the
  snapshot) and the next request wrote them again, one large row each.
- The rest is the body's own churn: the attempt keeps only its latest
  request, so the content-defined chunks around the end of the conversation
  (about three per request here) are replaced by every request and later
  collected. This is the cost of keeping the latest request inspectable and
  is unchanged.

## Chunking at the body's structure

The same attempt shape, with prose text: 60 requests against a Responses
body (`instructions`, `input`, `include`, `tools`, settings) with 40 KB
instructions, 120 tools and 1.5 KB of new input per request, and a collection
pass every 10 requests. PostgreSQL 17, write-ahead log of the persists and
collection passes only.

| | Write-ahead log | Rows inserted | Rows deleted |
| --- | --- | --- | --- |
| Rolling hash only (before) | 3.44 MB | 123 | 116 |
| Also cut at the body's structure (after) | 0.59 MB | 97 | 58 |

- Before, the conversation grew just before `include` and `tools`, inside
  one hash chunk, so every request wrote that chunk again (tens of kilobytes)
  and the collector deleted the old one.
- After, the text after `input` keeps its chunks, and new items add chunks
  at item boundaries. The regression test in
  `packages/db/test/session-content-garbage-postgres.test.ts` measures 40
  requests with a collection after each: bytes written per request fell from
  18.5 to 2.1 times the new content, and bytes collected from 17.5 to 1.1
  times.

## Finding candidates once per catalog

The collector finds a session's unreferenced blobs by expanding every digest
its snapshots and tool catalogs name. A catalog's entry list (hundreds of
digests, tens of kilobytes) is stored out of line and was read and expanded
once per attempt on every pass, and every new request makes a long session a
candidate again. On one production database the tool catalogs held about
600 entries per row, and the collector was the slowest statement (up to 36 s
for one session).

Since migration 2050 the collector reads one catalog per distinct entry list.
The regression test in `packages/db/test/session-content-garbage-postgres.test.ts`
stores 41 catalogs of 300 tools (two distinct lists) in one session and
counts the catalog TOAST blocks one candidate search reads, with the same
candidates either way:

| | TOAST blocks read |
| --- | --- |
| Every catalog expanded (before) | 300 |
| One catalog per entry list (after) | 16 |

The cost before grows with the session's attempts; after, with its distinct
catalogs. A synthetic session of 2,000 attempts with three distinct lists of
600 entries took about 380 ms per search before and about 6 ms after.
