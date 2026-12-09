-- deployment-mode: rolling
-- online-safety-exception: unbatched-data: two updates of live turns that still have no subscription authority (none in production; at most an old stuck turn on a self-hosted install), each through its status partial index, while session_turns is held for the constraint change anyway
-- A turn that can still run always carries its accepted v2 subscription
-- authority. Every turn is now created by one function
-- (`insertSessionTurn`, packages/db/src/session-turn-creation.ts) whose
-- authority input requires the value; a turn that froze no personal authority
-- carries the empty value, which grants exactly what NULL granted (shared
-- capacity only: every reader looks for a personal entry, and the
-- compatibility copy is derived from the turn's sources, not this column).
--
-- The check exempts settled turns: turns accepted before v2 authority existed
-- (before the cutover) keep their historical NULL, and a settled turn never
-- runs again. Production was checked read-only before this migration: no
-- queued, running, recovering, waiting or requires-action turn has NULL.
-- Another install can still hold one (a turn accepted before the cutover that
-- never settled), so live NULLs get the empty value here, before the check
-- exists: a NOT VALID check still refuses any later update of such a row,
-- and 1942's validation would refuse the row itself.
--
-- Rolling:
--   * The previous release can still write NULL in two rare cases: a context
--     compaction after a turn accepted before v2 authority, and an edit of
--     such a turn. The fill trigger gives those writes the empty value before
--     the check runs, so no previous-release write is refused. The current
--     release never writes NULL, so the trigger does nothing for it and can be
--     dropped as a contract step once this release is the previous one.
--   * The check is added NOT VALID and validated in 1942, outside this file's
--     brief ACCESS EXCLUSIVE lock.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE OR REPLACE FUNCTION opengeni_private.fill_session_turn_subscription_authority()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $body$
BEGIN
  NEW.subscription_authority := '{"version":2,"personal":[]}'::jsonb;
  RETURN NEW;
END $body$;
REVOKE ALL ON FUNCTION opengeni_private.fill_session_turn_subscription_authority() FROM PUBLIC;

DROP TRIGGER IF EXISTS session_turns_subscription_authority_fill ON session_turns;
CREATE TRIGGER session_turns_subscription_authority_fill
  BEFORE INSERT ON session_turns
  FOR EACH ROW WHEN (NEW.subscription_authority IS NULL)
  EXECUTE FUNCTION opengeni_private.fill_session_turn_subscription_authority();

-- The backfill runs in an owner window (docs/force-rls-migration-backfills.md):
-- the migration owner is NOSUPERUSER NOBYPASSRLS, so FORCE RLS is lifted for
-- it and restored before commit. The ACCESS EXCLUSIVE lock the window takes
-- excludes every other reader and writer until commit, so the tenancy fence
-- check is off for these two statements, and so is the scheduled-turn
-- immutability fence, which has no owner exemption (it would refuse a live
-- scheduled turn's NULL authority getting its value). The generic
-- immutability trigger lets the table owner give a NULL authority its value.
ALTER TABLE session_turns NO FORCE ROW LEVEL SECURITY;
ALTER TABLE session_turns DISABLE TRIGGER session_tenancy_workspace_fence;
ALTER TABLE session_turns DISABLE TRIGGER scheduled_turn_execution_immutable;
UPDATE session_turns
SET subscription_authority = '{"version":2,"personal":[]}'::jsonb
WHERE status = 'queued' AND subscription_authority IS NULL;
UPDATE session_turns
SET subscription_authority = '{"version":2,"personal":[]}'::jsonb
WHERE status IN ('running', 'requires_action', 'recovering', 'waiting_capacity')
  AND subscription_authority IS NULL;
ALTER TABLE session_turns ENABLE TRIGGER scheduled_turn_execution_immutable;
ALTER TABLE session_turns ENABLE TRIGGER session_tenancy_workspace_fence;
ALTER TABLE session_turns FORCE ROW LEVEL SECURITY;

ALTER TABLE session_turns
  ADD CONSTRAINT session_turns_live_subscription_authority_check CHECK (
    subscription_authority IS NOT NULL
    OR status IN ('completed', 'failed', 'cancelled', 'superseded', 'withdrawn_for_edit')
  ) NOT VALID;

-- The origin and initiator the creation function requires are checked too: a
-- known source, a known initiator kind, a non-blank initiator and an object
-- context. The columns are already NOT NULL with defaults; this refuses
-- values no creation path writes. Production (read-only, 9 Dec 2026 about
-- 06:00 UTC): none of 111,429 turns is outside it, and the 22,584 that
-- truthfully carry the historical 'unattributed-legacy' initiator satisfy it
-- unchanged. Nothing is derived or rewritten for them. Added NOT VALID, so no
-- turn is scanned under this file's lock; 1942 validates it.
ALTER TABLE session_turns
  ADD CONSTRAINT session_turns_creation_attribution_check CHECK (
    source IN ('user', 'scheduled_task', 'api', 'goal', 'system', 'compaction')
    AND initiator_kind IN ('subject', 'service')
    AND btrim(initiator_subject_id) <> ''
    AND jsonb_typeof(initiator_context) = 'object'
  ) NOT VALID;
