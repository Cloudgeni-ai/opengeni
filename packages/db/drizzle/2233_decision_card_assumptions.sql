-- deployment-mode: rolling
-- online-safety-exception: constraint-validation: decision_cards holds a few rows per deployment, since decision cards are off by default, so the check scans next to nothing
-- online-safety-exception: nonconcurrent-index: the same few rows, and the partial index starts empty
-- A decision card may say what its agent goes on with if nobody answers
-- (docs/decision-cards.md), and from when. Then the card closes as `assumed`
-- and the agent is told; the person can still change it, and their answer
-- settles the card like any other.
--
-- 1. decision_cards: when the assumption comes into force, the turn that posted
--    the card (whose authority the agent wakes with), what it went with and
--    when, and the reason an agent gave for taking a card back.
-- 2. list_due_decision_cards_v1 lists the cards whose time has come, ids only,
--    through its own maintenance claim (1800), since a private chat's card
--    closes as well. An archived chat's cards wait until it is restored.
--
-- Rolling: the previous release's readiness refuses a runtime grant on a
-- definer it does not know, so EXECUTE stays withheld for one release
-- (DEFERRED_RUNTIME_PRIVATE_ROUTINES); until a later migration grants it, a
-- card closes this way only when its agent says so. The previous release can't
-- read a card in the new state; decision cards are off in every workspace until
-- they are turned on, which must wait until this release runs everywhere.
--
-- contract-step: the previous release is unaffected; the revoke below is on the function this file creates.

ALTER TABLE decision_cards
  ADD COLUMN assume_at timestamptz,
  ADD COLUMN posted_turn_id uuid,
  ADD COLUMN assumed jsonb,
  ADD COLUMN withdrawn_because text;
ALTER TABLE decision_cards DROP CONSTRAINT decision_cards_values_check;
ALTER TABLE decision_cards ADD CONSTRAINT decision_cards_values_check CHECK (
  kind IN ('decision', 'fyi')
  AND state IN ('waiting', 'answered', 'withdrawn', 'assumed')
  AND (state = 'waiting') = (settled_at IS NULL)
  AND (state = 'answered') = (answer_id IS NOT NULL)
  AND revision > 0
  AND char_length(card_key) BETWEEN 1 AND 120
  AND char_length(title) BETWEEN 1 AND 160
  AND jsonb_typeof(content) = 'object'
  AND pg_column_size(content) <= 65536
) NOT VALID;
ALTER TABLE decision_cards VALIDATE CONSTRAINT decision_cards_values_check;
-- An answer that corrects an assumption keeps what the agent had gone on with.
ALTER TABLE decision_cards ADD CONSTRAINT decision_cards_assumed_check CHECK (
  (assumed IS NULL OR jsonb_typeof(assumed) = 'object')
  AND (state <> 'assumed' OR assumed IS NOT NULL)
  AND (state <> 'waiting' OR assumed IS NULL)
  AND (withdrawn_because IS NULL
    OR (state = 'withdrawn' AND char_length(withdrawn_because) BETWEEN 1 AND 300))
) NOT VALID;
ALTER TABLE decision_cards VALIDATE CONSTRAINT decision_cards_assumed_check;
CREATE INDEX decision_cards_assume_idx ON decision_cards (assume_at)
  WHERE state = 'waiting' AND assume_at IS NOT NULL;

COMMENT ON COLUMN decision_cards.assume_at IS 'When its agent goes on with the card''s own assumption if nobody has answered; NULL when it names no time.';
COMMENT ON COLUMN decision_cards.posted_turn_id IS 'The turn that posted this revision.';
COMMENT ON COLUMN decision_cards.assumed IS '{ pick, choiceId, at, early }: what the agent went on with without an answer; kept when the person changes it.';
COMMENT ON COLUMN decision_cards.withdrawn_because IS 'Why the agent took the card back, for the person to read.';

DO $migration$
DECLARE
  data_schema constant text := current_schema();
  capability constant text := pg_catalog.format('select:%I.decision_cards', data_schema);
  owner_role name;
BEGIN
  SELECT pg_catalog.pg_get_userbyid(routine.proowner) INTO STRICT owner_role
  FROM pg_catalog.pg_proc routine
  WHERE routine.oid = 'opengeni_private.maintenance_claim_active(text,text)'::regprocedure;

  INSERT INTO opengeni_private.maintenance_claim_grants (operation, capability)
  SELECT 'decision_card_assumptions',
    pg_catalog.format('%s:%I.%I', grant_row.command, data_schema, grant_row.relation)
  FROM (VALUES
    ('select', 'decision_cards'),
    ('select', 'sessions'),
    ('visibility', 'sessions')
  ) AS grant_row(command, relation)
  ON CONFLICT DO NOTHING;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy existing
    WHERE existing.polrelid = 'decision_cards'::regclass
      AND existing.polname = 'zz_maintenance_claim_select'
  ) THEN
    EXECUTE pg_catalog.format(
      'CREATE POLICY zz_maintenance_claim_select ON decision_cards FOR SELECT TO %I '
      'USING ((SELECT opengeni_private.maintenance_claim_active((CURRENT_USER)::text, %L::text)))',
      owner_role, capability);
  END IF;

  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.list_due_decision_cards_v1(p_limit integer)
    RETURNS TABLE(account_id uuid, workspace_id uuid, session_id uuid, card_id uuid, revision integer)
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
    AS $body$
    #variable_conflict use_column
    DECLARE
      maintenance_claim uuid := opengeni_private.maintenance_claim_open('decision_card_assumptions');
    BEGIN
      RETURN QUERY
      SELECT D.account_id, D.workspace_id, D.session_id, D.id, D.revision
      FROM decision_cards D
      JOIN sessions S ON S.workspace_id = D.workspace_id AND S.id = D.session_id
      WHERE D.state = 'waiting' AND D.assume_at <= clock_timestamp()
        AND S.archived_at IS NULL AND S.content_archive_state IS NULL
      ORDER BY D.assume_at, D.id
      LIMIT least(greatest(p_limit, 0), 100);
      IF maintenance_claim IS NOT NULL THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim
        WHERE claim.id = maintenance_claim;
      END IF;
    END
    $body$
  $definition$, data_schema);
  REVOKE ALL ON FUNCTION opengeni_private.list_due_decision_cards_v1(integer) FROM PUBLIC;
END
$migration$;
