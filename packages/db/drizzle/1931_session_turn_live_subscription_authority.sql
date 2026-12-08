-- deployment-mode: rolling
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
--
-- Rolling:
--   * The previous release can still write NULL in two rare cases: a context
--     compaction after a turn accepted before v2 authority, and an edit of
--     such a turn. The fill trigger gives those writes the empty value before
--     the check runs, so no previous-release write is refused. The current
--     release never writes NULL, so the trigger does nothing for it and can be
--     dropped as a contract step once this release is the previous one.
--   * The check is added NOT VALID and validated in 1932, outside this file's
--     brief ACCESS EXCLUSIVE lock.
SET LOCAL lock_timeout = '5s';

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

ALTER TABLE session_turns
  ADD CONSTRAINT session_turns_live_subscription_authority_check CHECK (
    subscription_authority IS NOT NULL
    OR status IN ('completed', 'failed', 'cancelled', 'superseded', 'withdrawn_for_edit')
  ) NOT VALID;
