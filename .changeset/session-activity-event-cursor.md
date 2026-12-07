---
"@opengeni/db": patch
---

A session's activity time now lives on its compact event cursor row as well as on the wide sessions row. Migration 1878 adds `activity_at` and `activity_xid` to `session_event_cursors`, stamps them in the same statement that advances the cursor for an appended event, mirrors every other activity change of a session onto its cursor with a sessions trigger, and backfills existing rows. 1879 and 1880 build the list indexes concurrently. Chat lists, chat details, the updated-since and updated-before filters, discovery, Insights, the console and organization agent lists now read and order activity from the cursor. Nothing reads the per-event activity columns on sessions any more, so a later release can stop writing the sessions row on every event append.
