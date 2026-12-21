-- deployment-mode: rolling
-- Preference registry snapshots store each descriptor list once per
-- initiating human (docs/session-storage-lifecycle.md, "Preference descriptor
-- sets").
--
-- Every attempt freezes the preference descriptors its initiating human saw
-- (preference_registry_snapshots.descriptors, up to 16 KB of jsonb). Nearly
-- every attempt of a person carries the same list, so the same value is
-- stored again for each attempt. A new table, preference_registry_descriptor_sets,
-- holds each list once per (account, workspace, initiating human, hash). The
-- hash is the existing descriptor_hash: the SHA-256 of the list's canonical
-- jsonb text, so one key names exactly one list, and the set's own check
-- proves it.
--
-- Migration 2083 adds preference_registry_snapshots_descriptor_set_idx
-- concurrently: the index behind preference_registry_snapshots_descriptor_set_fk
-- and behind the sets' read policy, which looks for a visible snapshot of the
-- same human with the same hash.
--
-- * Sets are immutable and visible exactly like the snapshots that name them:
--   the workspace, the initiating human as the current subject, and
--   (restrictive, for reads) at least one visible snapshot of that human with
--   the same hash, so a set is never readable without a chat the reader can
--   see. Writes happen only inside preference_registry_get_or_create_snapshot
--   (security definer); the runtime role can only read.
-- * snapshots.descriptors becomes nullable. A row without descriptors names
--   its set through a foreign key on (account_id, workspace_id,
--   initiating_human_subject_id, descriptor_hash). The key is NOT VALID: rows
--   written before this migration carry their descriptors and have no set,
--   and are neither checked nor rewritten. Every new row is checked.
-- * Every reader hydrates coalesce(snapshot.descriptors, set.descriptors):
--   the definer's return, the recovery of an earlier generation's snapshot,
--   the archive export (whose row JSON stays byte-identical) and the
--   runtime's two direct reads.
--
-- Rolling (expand): this release writes the set and still writes the row's
-- descriptors, so the previous release, which reads snapshots.descriptors
-- directly, keeps working. A later release stops writing the row's copy once
-- no binary reads it directly.
SET LOCAL lock_timeout = '5s';

CREATE TABLE preference_registry_descriptor_sets (
  account_id uuid NOT NULL REFERENCES managed_accounts(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  initiating_human_subject_id text NOT NULL,
  descriptor_hash text NOT NULL,
  descriptors jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT preference_registry_descriptor_sets_pkey
    PRIMARY KEY (account_id, workspace_id, initiating_human_subject_id, descriptor_hash),
  CONSTRAINT preference_registry_descriptor_sets_descriptors_chk CHECK (
    jsonb_typeof(descriptors) = 'array' AND jsonb_array_length(descriptors) <= 64
  ),
  CONSTRAINT preference_registry_descriptor_sets_bytes_chk CHECK (
    octet_length(convert_to(descriptors::text, 'UTF8')) <= 16384
  ),
  CONSTRAINT preference_registry_descriptor_sets_hash_chk CHECK (
    descriptor_hash ~ '^[0-9a-f]{64}$'
    AND descriptor_hash = encode(sha256(convert_to(descriptors::text, 'UTF8')), 'hex')
  ),
  CONSTRAINT preference_registry_descriptor_sets_human_chk CHECK (
    length(btrim(initiating_human_subject_id)) BETWEEN 1 AND 1024
  )
);
CREATE INDEX preference_registry_descriptor_sets_workspace_idx
  ON preference_registry_descriptor_sets (workspace_id);
COMMENT ON TABLE preference_registry_descriptor_sets IS
  'Each frozen preference descriptor list once per account, workspace, initiating human and SHA-256 of its canonical jsonb text; named by preference_registry_snapshots rows without descriptors.';

CREATE TRIGGER preference_registry_descriptor_sets_immutable
  BEFORE DELETE OR UPDATE ON preference_registry_descriptor_sets
  FOR EACH ROW EXECUTE FUNCTION opengeni_private.guard_workspace_owned_skill_history_delete();

ALTER TABLE preference_registry_descriptor_sets ENABLE ROW LEVEL SECURITY;
ALTER TABLE preference_registry_descriptor_sets FORCE ROW LEVEL SECURITY;
CREATE POLICY preference_registry_descriptor_set_isolation ON preference_registry_descriptor_sets
  USING (
    opengeni_private.workspace_rls_visible(account_id, workspace_id)
    AND initiating_human_subject_id = opengeni_private.current_subject_id()
  )
  WITH CHECK (
    opengeni_private.workspace_rls_visible(account_id, workspace_id)
    AND initiating_human_subject_id = opengeni_private.current_subject_id()
  );
-- Readable only with a snapshot the reader can see (that table's policies,
-- including its chat's visibility, apply inside this subquery).
CREATE POLICY session_visibility_isolation ON preference_registry_descriptor_sets
  AS RESTRICTIVE FOR SELECT
  USING (EXISTS (
    SELECT 1 FROM preference_registry_snapshots snapshot
    WHERE snapshot.account_id = preference_registry_descriptor_sets.account_id
      AND snapshot.workspace_id = preference_registry_descriptor_sets.workspace_id
      AND snapshot.initiating_human_subject_id = preference_registry_descriptor_sets.initiating_human_subject_id
      AND snapshot.descriptor_hash = preference_registry_descriptor_sets.descriptor_hash
    OFFSET 0
  ));

REVOKE ALL ON TABLE preference_registry_descriptor_sets FROM PUBLIC;
DO $preference_registry_descriptor_sets_grants$
DECLARE application_role text;
BEGIN
  FOR application_role IN
    SELECT r.rolname
    FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_roles r ON r.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE preference_registry_descriptor_sets FROM %I', application_role);
    EXECUTE format('GRANT SELECT ON TABLE preference_registry_descriptor_sets TO %I', application_role);
  END LOOP;
END
$preference_registry_descriptor_sets_grants$;

-- Catalog-only: dropping NOT NULL scans nothing, and a NOT VALID foreign key
-- checks only rows written from now on.
ALTER TABLE preference_registry_snapshots ALTER COLUMN descriptors DROP NOT NULL;
ALTER TABLE preference_registry_snapshots
  ADD CONSTRAINT preference_registry_snapshots_descriptor_set_fk
  FOREIGN KEY (account_id, workspace_id, initiating_human_subject_id, descriptor_hash)
  REFERENCES preference_registry_descriptor_sets (account_id, workspace_id, initiating_human_subject_id, descriptor_hash)
  DEFERRABLE NOT VALID;

DO $preference_descriptor_sets_get_or_create_snapshot$
DECLARE
  data_schema constant text := pg_catalog.quote_ident(current_schema());
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION preference_registry_get_or_create_snapshot(p_account_id uuid, p_workspace_id uuid, p_session_id uuid, p_turn_id uuid, p_attempt_id uuid, p_execution_generation integer)
 RETURNS SETOF preference_registry_snapshots
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO '{{schema}}', 'pg_catalog', 'pg_temp'
AS $$
    DECLARE
      context_account_id uuid;
      context_workspace_id uuid;
      authority_subject_id text;
      turn_accepted_at timestamptz;
      canonical_descriptors jsonb;
      canonical_truncated boolean;
      canonical_hash text;
      snapshot_time timestamptz := transaction_timestamp();
      winner_id uuid;
    BEGIN
      context_account_id := NULLIF(
        current_setting('opengeni.account_id', true), ''
      )::uuid;
      context_workspace_id := NULLIF(
        current_setting('opengeni.workspace_id', true), ''
      )::uuid;
      IF context_account_id IS DISTINCT FROM p_account_id
        OR context_workspace_id IS DISTINCT FROM p_workspace_id
        OR p_execution_generation < 1
      THEN
        RAISE EXCEPTION 'preference snapshot requires exact transaction-local tenant authority'
          USING ERRCODE = '42501';
      END IF;

      SELECT
        coalesce(
          turn.initiating_human_subject_id,
          CASE WHEN turn.initiator_kind = 'subject' THEN turn.initiator_subject_id END
        ),
        turn.created_at
        INTO authority_subject_id, turn_accepted_at
      FROM workspaces workspace
      JOIN sessions session
        ON session.account_id = workspace.account_id
        AND session.workspace_id = workspace.id
      JOIN session_turns turn
        ON turn.account_id = session.account_id
        AND turn.workspace_id = session.workspace_id
        AND turn.session_id = session.id
      JOIN session_turn_attempts attempt
        ON attempt.account_id = turn.account_id
        AND attempt.workspace_id = turn.workspace_id
        AND attempt.session_id = turn.session_id
        AND attempt.turn_id = turn.id
      WHERE workspace.id = p_workspace_id
        AND workspace.account_id = p_account_id
        AND session.id = p_session_id
        AND session.active_turn_id = p_turn_id
        AND turn.id = p_turn_id
        AND turn.active_attempt_id = p_attempt_id
        AND turn.execution_generation = p_execution_generation
        AND turn.status IN ('running', 'requires_action', 'recovering', 'waiting_capacity')
        AND attempt.id = p_attempt_id
        AND attempt.execution_generation = p_execution_generation
        AND attempt.state IN ('claimed', 'running')
        AND NOT EXISTS (
          SELECT 1
          FROM session_attempt_interruptions interruption
          WHERE interruption.workspace_id = attempt.workspace_id
            AND interruption.attempt_id = attempt.id
            AND interruption.state IN ('pending', 'delivered', 'acknowledged')
        )
      FOR KEY SHARE OF workspace
      FOR SHARE OF session, turn
      FOR UPDATE OF attempt;
      IF authority_subject_id IS NULL
        OR length(btrim(authority_subject_id)) NOT BETWEEN 1 AND 1024
      THEN
        RAISE EXCEPTION 'preference snapshot requires an immutable initiating human'
          USING ERRCODE = '42501';
      END IF;

      PERFORM set_config('opengeni.subject_id', authority_subject_id, true);
      IF NULLIF(current_setting('opengeni.subject_id', true), '')
        IS DISTINCT FROM authority_subject_id
      THEN
        RAISE EXCEPTION 'preference snapshot human authority was not applied'
          USING ERRCODE = '42501';
      END IF;

      SELECT snapshot.id INTO winner_id
      FROM preference_registry_snapshots snapshot
      WHERE snapshot.account_id = p_account_id
        AND snapshot.workspace_id = p_workspace_id
        AND snapshot.session_id = p_session_id
        AND snapshot.turn_id = p_turn_id
        AND snapshot.attempt_id = p_attempt_id
        AND snapshot.execution_generation = p_execution_generation
        AND snapshot.initiating_human_subject_id = authority_subject_id
      FOR SHARE;
      IF winner_id IS NOT NULL THEN
        IF NOT EXISTS (
          SELECT 1
          FROM preference_registry_snapshots snapshot
          LEFT JOIN preference_registry_descriptor_sets descriptor_set
            ON snapshot.descriptors IS NULL
            AND descriptor_set.account_id = snapshot.account_id
            AND descriptor_set.workspace_id = snapshot.workspace_id
            AND descriptor_set.initiating_human_subject_id = snapshot.initiating_human_subject_id
            AND descriptor_set.descriptor_hash = snapshot.descriptor_hash
          CROSS JOIN LATERAL (
            SELECT coalesce(snapshot.descriptors, descriptor_set.descriptors) AS descriptors
          ) hydrated
          WHERE snapshot.id = winner_id
            AND snapshot.created_at <= transaction_timestamp()
            AND jsonb_typeof(hydrated.descriptors) = 'array'
            AND jsonb_array_length(hydrated.descriptors) <= 64
            AND octet_length(convert_to(hydrated.descriptors::text, 'UTF8')) <= 16384
            AND snapshot.descriptor_hash = encode(
              sha256(convert_to(hydrated.descriptors::text, 'UTF8')),
              'hex'
            )
        ) THEN
          RAISE EXCEPTION 'existing preference snapshot failed canonical integrity checks'
            USING ERRCODE = '23514';
        END IF;
        RETURN QUERY
        SELECT
          snapshot.id,
          snapshot.account_id,
          snapshot.workspace_id,
          snapshot.session_id,
          snapshot.turn_id,
          snapshot.attempt_id,
          snapshot.execution_generation,
          snapshot.initiating_human_subject_id,
          coalesce(snapshot.descriptors, descriptor_set.descriptors),
          snapshot.descriptor_hash,
          snapshot.truncated,
          snapshot.created_at
        FROM preference_registry_snapshots snapshot
        LEFT JOIN preference_registry_descriptor_sets descriptor_set
            ON snapshot.descriptors IS NULL
            AND descriptor_set.account_id = snapshot.account_id
            AND descriptor_set.workspace_id = snapshot.workspace_id
            AND descriptor_set.initiating_human_subject_id = snapshot.initiating_human_subject_id
            AND descriptor_set.descriptor_hash = snapshot.descriptor_hash
        WHERE snapshot.id = winner_id;
        RETURN;
      END IF;

      SELECT result.canonical_descriptors, result.canonical_truncated
        INTO canonical_descriptors, canonical_truncated
      FROM preference_registry_accepted_snapshot_for_recovery(
        p_account_id,
        p_workspace_id,
        p_session_id,
        p_turn_id,
        p_execution_generation,
        authority_subject_id,
        turn_accepted_at
      ) result;
      canonical_hash := encode(
        sha256(convert_to(canonical_descriptors::text, 'UTF8')),
        'hex'
      );

      -- The descriptor set is stored once per account, workspace, initiating
      -- human and hash. The hash is the SHA-256 of the canonical jsonb text,
      -- so one key names exactly one descriptor list.
      -- The conflict clause names no target on purpose: with a named target,
      -- PostgreSQL checks the table's SELECT policy against the new row, and
      -- that policy only shows a set through a visible snapshot naming it,
      -- which does not exist yet on first use. The primary key is the table's
      -- only unique constraint, so DO NOTHING still skips exactly an existing
      -- set with the same key.
      INSERT INTO preference_registry_descriptor_sets (
        account_id,
        workspace_id,
        initiating_human_subject_id,
        descriptor_hash,
        descriptors,
        created_at
      ) VALUES (
        p_account_id,
        p_workspace_id,
        authority_subject_id,
        canonical_hash,
        canonical_descriptors,
        snapshot_time
      )
      ON CONFLICT DO NOTHING;

      -- Expand step: the row still carries its descriptors, so readers of the
      -- previous release keep working. A later release stores NULL here.
      INSERT INTO preference_registry_snapshots (
        account_id,
        workspace_id,
        session_id,
        turn_id,
        attempt_id,
        execution_generation,
        initiating_human_subject_id,
        descriptors,
        descriptor_hash,
        truncated,
        created_at
      ) VALUES (
        p_account_id,
        p_workspace_id,
        p_session_id,
        p_turn_id,
        p_attempt_id,
        p_execution_generation,
        authority_subject_id,
        canonical_descriptors,
        canonical_hash,
        canonical_truncated,
        snapshot_time
      )
      ON CONFLICT (account_id, workspace_id, attempt_id) DO NOTHING
      RETURNING id INTO winner_id;
      IF winner_id IS NULL THEN
        SELECT snapshot.id INTO winner_id
        FROM preference_registry_snapshots snapshot
        WHERE snapshot.account_id = p_account_id
          AND snapshot.workspace_id = p_workspace_id
          AND snapshot.session_id = p_session_id
          AND snapshot.turn_id = p_turn_id
          AND snapshot.attempt_id = p_attempt_id
          AND snapshot.execution_generation = p_execution_generation
          AND snapshot.initiating_human_subject_id = authority_subject_id
        FOR SHARE;
      END IF;
      IF winner_id IS NULL THEN
        RAISE EXCEPTION 'preference snapshot winner conflicts with exact attempt authority'
          USING ERRCODE = '40001';
      END IF;
      IF NOT EXISTS (
        SELECT 1
        FROM preference_registry_snapshots snapshot
        JOIN preference_registry_descriptor_sets stored_set
          ON stored_set.account_id = snapshot.account_id
          AND stored_set.workspace_id = snapshot.workspace_id
          AND stored_set.initiating_human_subject_id = snapshot.initiating_human_subject_id
          AND stored_set.descriptor_hash = snapshot.descriptor_hash
        WHERE snapshot.id = winner_id
          AND coalesce(snapshot.descriptors, stored_set.descriptors) = canonical_descriptors
          AND stored_set.descriptors = canonical_descriptors
          AND snapshot.descriptor_hash = canonical_hash
          AND snapshot.truncated = canonical_truncated
          AND snapshot.created_at = snapshot_time
      ) THEN
        RAISE EXCEPTION 'preference snapshot winner is not the canonical accepted-turn snapshot'
          USING ERRCODE = '40001';
      END IF;
      RETURN QUERY
      SELECT
        snapshot.id,
        snapshot.account_id,
        snapshot.workspace_id,
        snapshot.session_id,
        snapshot.turn_id,
        snapshot.attempt_id,
        snapshot.execution_generation,
        snapshot.initiating_human_subject_id,
        coalesce(snapshot.descriptors, descriptor_set.descriptors),
        snapshot.descriptor_hash,
        snapshot.truncated,
        snapshot.created_at
      FROM preference_registry_snapshots snapshot
      LEFT JOIN preference_registry_descriptor_sets descriptor_set
          ON snapshot.descriptors IS NULL
          AND descriptor_set.account_id = snapshot.account_id
          AND descriptor_set.workspace_id = snapshot.workspace_id
          AND descriptor_set.initiating_human_subject_id = snapshot.initiating_human_subject_id
          AND descriptor_set.descriptor_hash = snapshot.descriptor_hash
      WHERE snapshot.id = winner_id;
    END
    $$;
$definition$, '{{schema}}', data_schema);
END $preference_descriptor_sets_get_or_create_snapshot$;

DO $preference_descriptor_sets_validate_snapshot$
DECLARE
  data_schema constant text := pg_catalog.quote_ident(current_schema());
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION preference_registry_validate_snapshot()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $$
DECLARE
  authority_subject_id text;
  turn_accepted_at timestamptz;
  expected_descriptors jsonb;
  expected_truncated boolean;
BEGIN
  SELECT
    coalesce(
      turn.initiating_human_subject_id,
      CASE WHEN turn.initiator_kind = 'subject' THEN turn.initiator_subject_id END
    ),
    turn.created_at
    INTO authority_subject_id, turn_accepted_at
  FROM session_turn_attempts attempt
  JOIN session_turns turn
    ON turn.account_id = attempt.account_id
    AND turn.workspace_id = attempt.workspace_id
    AND turn.session_id = attempt.session_id
    AND turn.id = attempt.turn_id
  JOIN sessions session
    ON session.account_id = attempt.account_id
    AND session.workspace_id = attempt.workspace_id
    AND session.id = attempt.session_id
  WHERE attempt.id = NEW.attempt_id
    AND attempt.account_id = NEW.account_id
    AND attempt.workspace_id = NEW.workspace_id
    AND attempt.session_id = NEW.session_id
    AND attempt.turn_id = NEW.turn_id
    AND attempt.execution_generation = NEW.execution_generation
    AND turn.execution_generation = NEW.execution_generation
    AND attempt.state IN ('claimed', 'running')
    AND turn.active_attempt_id = attempt.id
    AND session.active_turn_id = turn.id
    AND turn.status IN ('running', 'requires_action', 'recovering', 'waiting_capacity')
    AND NOT EXISTS (
      SELECT 1
      FROM session_attempt_interruptions interruption
      WHERE interruption.workspace_id = NEW.workspace_id
        AND interruption.attempt_id = NEW.attempt_id
        AND interruption.state IN ('pending', 'delivered', 'acknowledged')
    );
  IF authority_subject_id IS NULL
    OR length(btrim(authority_subject_id)) NOT BETWEEN 1 AND 1024
    OR NEW.initiating_human_subject_id IS DISTINCT FROM authority_subject_id
  THEN
    RAISE EXCEPTION 'preference snapshot requires exact immutable initiating-human authority'
      USING ERRCODE = '23514';
  END IF;

  SELECT result.canonical_descriptors, result.canonical_truncated
    INTO expected_descriptors, expected_truncated
  FROM preference_registry_accepted_snapshot_for_recovery(
    NEW.account_id,
    NEW.workspace_id,
    NEW.session_id,
    NEW.turn_id,
    NEW.execution_generation,
    authority_subject_id,
    turn_accepted_at
  ) result;

  -- A row without descriptors names its set by (account, workspace, human,
  -- hash); the foreign key requires that set, whose own check proves the
  -- hash is the SHA-256 of its canonical text, so equal hashes mean equal
  -- descriptor lists.
  IF expected_descriptors IS NULL
    OR (NEW.descriptors IS NOT NULL AND NEW.descriptors IS DISTINCT FROM expected_descriptors)
    OR NEW.truncated IS DISTINCT FROM expected_truncated
    OR NEW.descriptor_hash IS DISTINCT FROM encode(
      sha256(convert_to(expected_descriptors::text, 'UTF8')),
      'hex'
    )
  THEN
    RAISE EXCEPTION 'preference snapshot is not the canonical accepted-turn descriptor set'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;
$definition$, '{{schema}}', data_schema);
END $preference_descriptor_sets_validate_snapshot$;

DO $preference_descriptor_sets_recovery$
DECLARE
  data_schema constant text := pg_catalog.quote_ident(current_schema());
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION preference_registry_accepted_snapshot_for_recovery(p_account_id uuid, p_workspace_id uuid, p_session_id uuid, p_turn_id uuid, p_execution_generation integer, p_initiating_human_subject_id text, p_accepted_at timestamp with time zone)
 RETURNS TABLE(canonical_descriptors jsonb, canonical_truncated boolean)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $$
DECLARE
  frozen preference_registry_snapshots%ROWTYPE;
BEGIN
  SELECT snapshot.* INTO frozen
  FROM session_turn_attempts accepted_attempt
  JOIN preference_registry_snapshots snapshot
    ON snapshot.account_id = accepted_attempt.account_id
    AND snapshot.workspace_id = accepted_attempt.workspace_id
    AND snapshot.session_id = accepted_attempt.session_id
    AND snapshot.turn_id = accepted_attempt.turn_id
    AND snapshot.attempt_id = accepted_attempt.id
    AND snapshot.execution_generation = accepted_attempt.execution_generation
  WHERE snapshot.account_id = p_account_id
    AND snapshot.workspace_id = p_workspace_id
    AND snapshot.session_id = p_session_id
    AND snapshot.turn_id = p_turn_id
    AND snapshot.execution_generation < p_execution_generation
    AND snapshot.initiating_human_subject_id = p_initiating_human_subject_id
  ORDER BY snapshot.execution_generation, snapshot.created_at, snapshot.id
  LIMIT 1;

  IF FOUND THEN
    IF frozen.descriptors IS NULL THEN
      SELECT descriptor_set.descriptors INTO frozen.descriptors
      FROM preference_registry_descriptor_sets descriptor_set
      WHERE descriptor_set.account_id = frozen.account_id
        AND descriptor_set.workspace_id = frozen.workspace_id
        AND descriptor_set.initiating_human_subject_id = frozen.initiating_human_subject_id
        AND descriptor_set.descriptor_hash = frozen.descriptor_hash;
    END IF;
    IF frozen.descriptors IS NULL
      OR frozen.created_at > transaction_timestamp()
      OR jsonb_typeof(frozen.descriptors) <> 'array'
      OR jsonb_array_length(frozen.descriptors) > 64
      OR octet_length(convert_to(frozen.descriptors::text, 'UTF8')) > 16384
      OR frozen.descriptor_hash IS DISTINCT FROM encode(
        sha256(convert_to(frozen.descriptors::text, 'UTF8')), 'hex'
      )
      OR (
        SELECT count(*) <> count(DISTINCT descriptor->>'id')
        FROM jsonb_array_elements(frozen.descriptors) descriptor
      )
    THEN
      RAISE EXCEPTION 'accepted preference snapshot failed canonical integrity checks'
        USING ERRCODE = '23514';
    END IF;
    canonical_descriptors := frozen.descriptors;
    canonical_truncated := frozen.truncated;
    RETURN NEXT;
    RETURN;
  END IF;

  RETURN QUERY SELECT result.canonical_descriptors, result.canonical_truncated
  FROM preference_registry_canonical_snapshot_at(
    p_account_id, p_workspace_id, p_initiating_human_subject_id, p_accepted_at
  ) result;
END;
$$;
$definition$, '{{schema}}', data_schema);
END $preference_descriptor_sets_recovery$;

DO $preference_descriptor_sets_archive_rows$
DECLARE
  data_schema constant text := pg_catalog.quote_ident(current_schema());
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.session_archive_preference_snapshot_rows(p_workspace_id uuid, p_session_id uuid, p_after_id uuid, p_limit integer)
 RETURNS TABLE(id uuid, row_json text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $$
  SELECT P.id, row_to_json(R)::text
  FROM preference_registry_snapshots P
  LEFT JOIN preference_registry_descriptor_sets D
    ON P.descriptors IS NULL
    AND D.account_id = P.account_id
    AND D.workspace_id = P.workspace_id
    AND D.initiating_human_subject_id = P.initiating_human_subject_id
    AND D.descriptor_hash = P.descriptor_hash
  CROSS JOIN LATERAL (
    SELECT P.id, P.account_id, P.workspace_id, P.session_id, P.turn_id, P.attempt_id,
      P.execution_generation, P.initiating_human_subject_id,
      coalesce(P.descriptors, D.descriptors) AS descriptors,
      P.descriptor_hash, P.truncated, P.created_at
  ) R
  WHERE P.workspace_id = p_workspace_id
    AND P.session_id = p_session_id
    AND (p_after_id IS NULL OR P.id > p_after_id)
    AND EXISTS (
      SELECT 1 FROM sessions S
      WHERE S.workspace_id = p_workspace_id AND S.id = p_session_id
        AND S.content_archive_state = 'archiving')
  ORDER BY P.id
  LIMIT least(greatest(p_limit, 0), 1000);
$$;
$definition$, '{{schema}}', data_schema);
END $preference_descriptor_sets_archive_rows$;
