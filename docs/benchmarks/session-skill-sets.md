# Session Skill sets: storage measurements

What sharing Skill folders per workspace (migration 1860, see
[session Skill sets](../session-storage-lifecycle.md#session-skill-sets))
changes on disk, measured on PostgreSQL 17 with the default TOAST
compression (pglz).

## Setup

One workspace, 100 root chats with two sub-chats each (300 sessions), every
session given the same 18 Skill folders: the curated Skill library plus
folders of this repository's Markdown documentation, 1.08 MB of JSON
(0.5 MB stored per copy after compression). Sessions were created through
`createSession` with the release that writes both the set and the inline
copy. Then each session's inline copy was cleared in its own transaction, as
the follow-up backfill does, and `sessions` was rewritten (`VACUUM FULL`)
to return the freed space.

## Results

| | `sessions` (with TOAST) | `session_skill_sets` |
| --- | --- | --- |
| Empty | 0.2 MB | 0 |
| 300 sessions, inline copies and the set | 155.1 MB | 0.6 MB (one row) |
| After clearing inline copies, before the rewrite | 155.1 MB (reusable) | 0.6 MB |
| After the rewrite | 1.4 MB | 0.6 MB |

- Each inline copy cost about 0.52 MB; with sets a session costs its
  64-character digest, and the workspace one 0.6 MB row per distinct set.
- Creating the 300 sessions with inline copies wrote 160.9 MB of
  write-ahead log, almost all of it the copies.
- Clearing the 300 inline copies, one session per transaction, wrote 4.5 MB
  of write-ahead log (about 15 KB per session): PostgreSQL logs the deleted
  TOAST chunks, not their content.
- The folders every reader returned were identical, byte for byte, before
  and after the move.

A deployment whose `sessions` table holds N GB of inline Skill copies gets
those N GB back, less one stored copy per distinct set per workspace, once
the backfill finishes and the table is rewritten.
