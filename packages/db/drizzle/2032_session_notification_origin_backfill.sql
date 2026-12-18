-- deployment-mode: rolling
-- opengeni:batched-backfill batch-size=1000 lock-timeout=5s statement-timeout=120s
-- online-safety-exception: unbatched-data: each transaction fills at most 1000 notification events selected by LIMIT through 2031's partial index, committing before the next batch; it locks only those rows.
-- Records `origin` (2029) on the notification events stored before it
-- existed, 1000 per transaction, while writers continue. Candidates come
-- from 2031's partial index, which holds exactly the notification events
-- without an origin; the loop ends when none remain. Each candidate's payload
-- is rewritten unchanged, so 2029's trigger fills its origin exactly as it
-- does for a new event: a posted notice gets its key family's origin; a
-- withdrawal the origin of the chat's latest notice under its key before it
-- (that notice's own, when it already has one, else its key family's). Each
-- batch first takes the shared workspace tenancy fence of every workspace it
-- touches, in workspace order and before any row lock, as session writers
-- do. Only inserts send webhooks, inbox items and pushes; none is sent again.
--
-- session_events and sessions are FORCE RLS: migrate.ts runs this file with
-- opengeni.session_notification_origin_backfill = 1, the owner-only policies
-- 2029 and 2030 create, and lets the update keep each row's payload codec
-- version (the origin holds identifiers, or the recorded origin of a notice
-- with the same codec). The statement sets the same transaction-local value
-- again where the RLS backfill guard reads it.
WITH capability AS MATERIALIZED (
  SELECT pg_catalog.set_config('opengeni.session_notification_origin_backfill', '1', true) AS active
), target AS MATERIALIZED (
  SELECT event.id, event.workspace_id
  FROM capability, session_events event
  WHERE capability.active = '1'
    AND event.type IN ('session.notification.posted', 'session.notification.withdrawn')
    AND (event.payload -> 'origin') IS NULL
    AND jsonb_typeof(event.payload) = 'object'
  ORDER BY event.id
  LIMIT 1000
), fenced AS MATERIALIZED (
  SELECT count(pg_advisory_xact_lock_shared(
    hashtextextended('session-tenancy:' || fence.workspace_id::text, 0))) AS workspaces
  FROM (SELECT DISTINCT target.workspace_id FROM target ORDER BY target.workspace_id) fence
), filled AS (
  UPDATE session_events
  SET payload = session_events.payload
  FROM target, fenced
  WHERE fenced.workspaces >= 0
    AND session_events.workspace_id = target.workspace_id
    AND session_events.id = target.id
    AND (session_events.payload -> 'origin') IS NULL
  RETURNING session_events.id
)
SELECT id FROM filled
