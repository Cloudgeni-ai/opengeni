# Session content blobs: write measurements

What changes in `session_content_blobs` writes, measured on PostgreSQL 17
with the default TOAST compression (pglz). Write-ahead log is the LSN
difference around the writes alone, with nothing else running on the
cluster; row counts are `pg_stat_user_tables` after a stats flush.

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
