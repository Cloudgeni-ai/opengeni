-- deployment-mode: rolling
-- online-safety-exception: explicit-lock: the column, the triggers and the RLS window take ACCESS EXCLUSIVE on all three tables anyway; locking them first, in the order writers take them (turn, attempt, request), makes a writer wait instead of deadlocking
-- online-safety-exception: unbatched-data: one update of the open requests (settled_at IS NULL, normally none) through the unsettled partial indexes, while the three tables are held for that statement only
-- A request a turn left open is orphaned once nothing can settle it any more.
--
-- An open sandbox request (an unsettled sandbox_workspace_mutation_admissions
-- row with no provider outcome) keeps its box from draining, checkpointing or
-- being contained until it settles. When its owner can no longer settle it,
-- the containment, capture and drain paths may work around it instead (they
-- capture a point-in-time image, terminate the exact box, then reject the
-- request). Until now that decision was a list of attempt outcomes in the
-- containment predicate, widened each time a new way of ending a turn was
-- found, and every outcome missing from it pinned a box until the provider
-- deadline: a stopped turn (cancelled), a steered one (superseded), and a
-- turn that ended after an earlier attempt paused or waited.
--
-- Now the database records it on the request, in orphaned_at, when the
-- transaction that makes it true commits:
-- * a turn reaching a final status (completed, failed, cancelled, superseded,
--   withdrawn_for_edit) marks every request of that turn still open, since a
--   finished turn has no attempt left that could settle it;
-- * an attempt closed lease_lost_recoverable (its worker is gone; the turn
--   continues on a new attempt that never adopts the old one's requests)
--   marks that attempt's open requests.
-- A deferred check refuses the invalid state at commit: an open, unmarked
-- turn request whose turn is finished.
--
-- Marking does not settle anything. The containment predicate still needs the
-- request's holder gone and no retained process; a late settlement by an
-- owner that was still draining stays fenced exactly as before.
--
-- The triggers run at commit as the writer that closes the turn, under its
-- own tenant scope and session-tenancy fence, which already cover the turn's
-- requests. Turn admission locks the exact turn row FOR UPDATE, so a request
-- admitted concurrently with the closing write either commits first (and the
-- marking statement sees it) or is fenced by the closed turn.
--
-- Rolling: a nullable column the previous release never reads (its predicate
-- still lists outcomes, and its writers fire the same triggers), and a check
-- that only refuses what neither release writes. Existing open requests of
-- finished turns and lost attempts are marked here, inside an owner window
-- (docs/force-rls-migration-backfills.md).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

LOCK TABLE session_turns, session_turn_attempts, sandbox_workspace_mutation_admissions
  IN ACCESS EXCLUSIVE MODE;

ALTER TABLE sandbox_workspace_mutation_admissions
  ADD COLUMN IF NOT EXISTS orphaned_at timestamp with time zone;
COMMENT ON COLUMN sandbox_workspace_mutation_admissions.orphaned_at IS
  'When nothing could settle this open turn request any more (its turn finished, or its attempt lost its worker); set by the database in that transaction. Containment, capture and drain may work around an orphaned request whose holder is gone.';

DO $migration$
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE FUNCTION orphan_requests_nothing_can_settle() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', {{schema}}, 'pg_temp'
    AS $body$
BEGIN
  IF TG_TABLE_NAME = 'session_turns' THEN
    UPDATE sandbox_workspace_mutation_admissions admission
    SET orphaned_at = now()
    WHERE admission.workspace_id = NEW.workspace_id
      AND admission.session_id = NEW.session_id
      AND admission.turn_id = NEW.id
      AND admission.actor_kind = 'turn'
      AND admission.settled_at IS NULL
      AND admission.provider_outcome IS NULL
      AND admission.orphaned_at IS NULL;
  ELSE
    UPDATE sandbox_workspace_mutation_admissions admission
    SET orphaned_at = now()
    WHERE admission.workspace_id = NEW.workspace_id
      AND admission.session_id = NEW.session_id
      AND admission.attempt_id = NEW.id
      AND admission.actor_kind = 'turn'
      AND admission.actor_id = NEW.id
      AND admission.execution_generation = NEW.execution_generation
      AND admission.settled_at IS NULL
      AND admission.provider_outcome IS NULL
      AND admission.orphaned_at IS NULL;
  END IF;
  RETURN NULL;
END
$body$;
$definition$, '{{schema}}', pg_catalog.quote_ident(current_schema()));

  EXECUTE pg_catalog.replace($definition$
CREATE FUNCTION refuse_unmarked_request_of_finished_turn() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', {{schema}}, 'pg_temp'
    AS $body$
DECLARE
  stranded_request uuid;
  finished_turn uuid;
BEGIN
  -- Deferred: read the rows as they are at commit, not as the trigger saw them.
  SELECT admission.id, turn.id INTO stranded_request, finished_turn
  FROM sandbox_workspace_mutation_admissions admission
  JOIN session_turns turn
    ON turn.workspace_id = admission.workspace_id AND turn.id = admission.turn_id
  WHERE admission.workspace_id = NEW.workspace_id
    AND CASE WHEN TG_TABLE_NAME = 'session_turns'
      THEN admission.session_id = NEW.session_id AND admission.turn_id = NEW.id
      ELSE admission.id = NEW.id END
    AND admission.actor_kind = 'turn'
    AND admission.settled_at IS NULL
    AND admission.provider_outcome IS NULL
    AND admission.orphaned_at IS NULL
    AND turn.status IN ('completed', 'failed', 'cancelled', 'superseded', 'withdrawn_for_edit')
  LIMIT 1;
  IF stranded_request IS NOT NULL THEN
    RAISE EXCEPTION 'open request % of finished turn % is not marked orphaned',
      stranded_request, finished_turn
      USING ERRCODE = '23514',
        HINT = 'A finished turn can settle none of its requests; set orphaned_at with the turn''s final status.';
  END IF;
  RETURN NULL;
END
$body$;
$definition$, '{{schema}}', pg_catalog.quote_ident(current_schema()));
END
$migration$;
REVOKE ALL ON FUNCTION orphan_requests_nothing_can_settle() FROM PUBLIC;
REVOKE ALL ON FUNCTION refuse_unmarked_request_of_finished_turn() FROM PUBLIC;

-- Existing open requests of finished turns and of attempts that lost their
-- worker. The migration owner is NOSUPERUSER NOBYPASSRLS, so FORCE RLS is
-- lifted for the backfill and restored before commit; the locks above
-- exclude every other reader and writer of the three tables until commit.
ALTER TABLE session_turns NO FORCE ROW LEVEL SECURITY;
ALTER TABLE session_turn_attempts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE sandbox_workspace_mutation_admissions NO FORCE ROW LEVEL SECURITY;
-- A request write needs the session-tenancy fence of its workspace, which a
-- trigger checks. The table locks above already exclude every concurrent
-- writer, so the check is off for this one statement.
ALTER TABLE sandbox_workspace_mutation_admissions DISABLE TRIGGER session_tenancy_workspace_fence;
UPDATE sandbox_workspace_mutation_admissions admission
SET orphaned_at = now()
WHERE admission.actor_kind = 'turn'
  AND admission.settled_at IS NULL
  AND admission.provider_outcome IS NULL
  AND admission.orphaned_at IS NULL
  AND (
    EXISTS (
      SELECT 1 FROM session_turns turn
      WHERE turn.workspace_id = admission.workspace_id
        AND turn.id = admission.turn_id
        AND turn.status IN ('completed', 'failed', 'cancelled', 'superseded', 'withdrawn_for_edit')
    )
    OR EXISTS (
      SELECT 1 FROM session_turn_attempts attempt
      WHERE attempt.workspace_id = admission.workspace_id
        AND attempt.id = admission.attempt_id
        AND attempt.id = admission.actor_id
        AND attempt.execution_generation = admission.execution_generation
        AND attempt.state = 'closed'
        AND attempt.outcome = 'lease_lost_recoverable'
    )
  );
ALTER TABLE sandbox_workspace_mutation_admissions ENABLE TRIGGER session_tenancy_workspace_fence;
DO $verify$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM sandbox_workspace_mutation_admissions admission
    JOIN session_turns turn
      ON turn.workspace_id = admission.workspace_id AND turn.id = admission.turn_id
    WHERE admission.actor_kind = 'turn'
      AND admission.settled_at IS NULL
      AND admission.provider_outcome IS NULL
      AND admission.orphaned_at IS NULL
      AND turn.status IN ('completed', 'failed', 'cancelled', 'superseded', 'withdrawn_for_edit')
  ) THEN
    RAISE EXCEPTION 'an open request of a finished turn is still unmarked after the backfill';
  END IF;
END
$verify$;
ALTER TABLE sandbox_workspace_mutation_admissions FORCE ROW LEVEL SECURITY;
ALTER TABLE session_turn_attempts FORCE ROW LEVEL SECURITY;
ALTER TABLE session_turns FORCE ROW LEVEL SECURITY;

-- Marking and the check are deferred to commit, so they run after every
-- write of the transaction and as the same role. A turn closed inside an
-- owner routine (membership removal cancels turns) is then marked by the
-- writer's own role and tenant scope, exactly the scope the check reads with,
-- so the check can never see a request the marking could not. PostgreSQL
-- fires deferred triggers of one event in name order: each marking trigger
-- sorts before the check on the same table.
CREATE CONSTRAINT TRIGGER session_turns_orphan_unsettled_requests
  AFTER UPDATE OF status ON session_turns
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.status IN ('completed', 'failed', 'cancelled', 'superseded', 'withdrawn_for_edit')
    AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION orphan_requests_nothing_can_settle();
CREATE CONSTRAINT TRIGGER session_turns_refuse_unmarked_requests
  AFTER UPDATE OF status ON session_turns
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.status IN ('completed', 'failed', 'cancelled', 'superseded', 'withdrawn_for_edit'))
  EXECUTE FUNCTION refuse_unmarked_request_of_finished_turn();
CREATE CONSTRAINT TRIGGER session_turn_attempts_orphan_lost_worker_requests
  AFTER UPDATE OF state, outcome ON session_turn_attempts
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.state = 'closed' AND NEW.outcome = 'lease_lost_recoverable'
    AND (OLD.state, OLD.outcome) IS DISTINCT FROM (NEW.state, NEW.outcome))
  EXECUTE FUNCTION orphan_requests_nothing_can_settle();
CREATE CONSTRAINT TRIGGER sandbox_workspace_mutation_admissions_refuse_unmarked_requests
  AFTER INSERT OR UPDATE ON sandbox_workspace_mutation_admissions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.actor_kind = 'turn' AND NEW.settled_at IS NULL
    AND NEW.provider_outcome IS NULL AND NEW.orphaned_at IS NULL)
  EXECUTE FUNCTION refuse_unmarked_request_of_finished_turn();
