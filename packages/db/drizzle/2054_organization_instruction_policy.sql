-- deployment-mode: rolling
-- Organization instructions (docs/workspace-instruction-policies.md): one
-- instruction text per organization that every agent in every workspace of
-- the organization follows. Only an organization owner or admin acting as
-- themselves (or an account:admin credential) saves or rolls it back; agents
-- never do. The API enforces that and these tables carry no other writer.
--
-- * organization_instruction_policy_revisions: immutable text history.
-- * organization_instruction_policy_heads: the active revision, one row per
--   organization, with a compare-and-set activation version.
-- * organization_instruction_policy_activation_events: append-only record of
--   every activation and rollback.
-- * organization_instruction_policy_snapshots: the revision one exact turn
--   attempt composes. Its BEFORE INSERT trigger is the only authority on the
--   row's content: it checks that the attempt is the turn's current active
--   attempt and fills in the revision, copying an earlier attempt's of the
--   same turn (one that did not stop to wait for capacity, as migration 1488
--   resolves the workspace snapshot) or else the organization's active
--   revision now. A change saved during a turn therefore reaches the next
--   turn, and recovery and replacement attempts compose the same text.
--
-- Rolling: new FORCE-RLS tables that only this release reads and writes. The
-- previous release never reads them and composes no organization layer. No
-- existing row is read or written.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE organization_instruction_policy_revisions (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES managed_accounts(id) ON DELETE CASCADE,
  revision bigint NOT NULL CHECK (revision > 0),
  -- Exactly empty (clears the instructions) or not only blanks; at most
  -- 32 KiB of UTF-8, a quarter of the composed governance budget.
  content text NOT NULL CHECK (
    (content = '' OR btrim(content, E' \t\r\n') <> '')
    AND octet_length(content) <= 32768
  ),
  content_hash text NOT NULL CHECK (
    content_hash ~ '^[0-9a-f]{64}$'
    AND content_hash = encode(sha256(convert_to(content, 'UTF8')), 'hex')
  ),
  created_by_subject_id text NOT NULL CHECK (length(created_by_subject_id) BETWEEN 1 AND 512),
  reason text CHECK (reason IS NULL OR char_length(reason) <= 1024),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT organization_instruction_policy_revisions_pkey PRIMARY KEY (id),
  CONSTRAINT organization_instruction_policy_revisions_number_uq UNIQUE (account_id, revision),
  CONSTRAINT organization_instruction_policy_revisions_account_id_uq UNIQUE (account_id, id),
  CONSTRAINT organization_instruction_policy_revisions_exact_uq
    UNIQUE (account_id, id, revision, content_hash)
);

CREATE TABLE organization_instruction_policy_heads (
  account_id uuid NOT NULL REFERENCES managed_accounts(id) ON DELETE CASCADE,
  revision_id uuid NOT NULL,
  revision bigint NOT NULL,
  content_hash text NOT NULL,
  activation_version bigint NOT NULL CHECK (activation_version > 0),
  activated_by_subject_id text NOT NULL CHECK (length(activated_by_subject_id) BETWEEN 1 AND 512),
  activated_at timestamptz NOT NULL,
  CONSTRAINT organization_instruction_policy_heads_pkey PRIMARY KEY (account_id),
  CONSTRAINT organization_instruction_policy_heads_revision_fk
    FOREIGN KEY (account_id, revision_id, revision, content_hash)
    REFERENCES organization_instruction_policy_revisions(account_id, id, revision, content_hash)
);

CREATE TABLE organization_instruction_policy_activation_events (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES managed_accounts(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN ('activate', 'rollback')),
  revision_id uuid NOT NULL,
  revision bigint NOT NULL,
  content_hash text NOT NULL,
  previous_revision_id uuid,
  activation_version bigint NOT NULL CHECK (activation_version > 0),
  actor_subject_id text NOT NULL CHECK (length(actor_subject_id) BETWEEN 1 AND 512),
  reason text CHECK (reason IS NULL OR char_length(reason) <= 1024),
  -- The clock after the writer holds the organization's lock, so activation
  -- order and time order agree.
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT organization_instruction_policy_activation_events_pkey PRIMARY KEY (id),
  CONSTRAINT organization_instruction_policy_activation_events_version_uq
    UNIQUE (account_id, activation_version),
  CONSTRAINT organization_instruction_policy_activation_events_revision_fk
    FOREIGN KEY (account_id, revision_id, revision, content_hash)
    REFERENCES organization_instruction_policy_revisions(account_id, id, revision, content_hash),
  CONSTRAINT organization_instruction_policy_activation_events_previous_fk
    FOREIGN KEY (account_id, previous_revision_id)
    REFERENCES organization_instruction_policy_revisions(account_id, id)
);
CREATE INDEX organization_instruction_policy_heads_revision_idx
  ON organization_instruction_policy_heads (account_id, revision_id, revision, content_hash);
CREATE INDEX organization_instruction_policy_activation_events_revision_idx
  ON organization_instruction_policy_activation_events (account_id, revision_id, revision, content_hash);
CREATE INDEX organization_instruction_policy_activation_events_previous_idx
  ON organization_instruction_policy_activation_events (account_id, previous_revision_id)
  WHERE previous_revision_id IS NOT NULL;

CREATE TABLE organization_instruction_policy_snapshots (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES managed_accounts(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  session_id uuid NOT NULL,
  turn_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  execution_generation integer NOT NULL CHECK (execution_generation > 0),
  -- All four null: the organization had no instructions for this turn.
  revision_id uuid,
  revision bigint,
  content_hash text,
  activation_version bigint,
  activated_at timestamptz,
  -- When the revision was resolved; an attempt that reuses an earlier
  -- attempt's revision keeps that attempt's time.
  resolved_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  CONSTRAINT organization_instruction_policy_snapshots_pkey PRIMARY KEY (id),
  CONSTRAINT organization_instruction_policy_snapshots_attempt_uq UNIQUE (attempt_id),
  CONSTRAINT organization_instruction_policy_snapshots_entry_chk CHECK (
    (revision_id IS NULL AND revision IS NULL AND content_hash IS NULL
      AND activation_version IS NULL AND activated_at IS NULL)
    OR (revision_id IS NOT NULL AND revision > 0 AND content_hash ~ '^[0-9a-f]{64}$'
      AND activation_version > 0 AND activated_at IS NOT NULL)
  ),
  CONSTRAINT organization_instruction_policy_snapshots_revision_fk
    FOREIGN KEY (account_id, revision_id, revision, content_hash)
    REFERENCES organization_instruction_policy_revisions(account_id, id, revision, content_hash),
  -- Deleted with its chat (and so with its workspace and organization).
  CONSTRAINT organization_instruction_policy_snapshots_session_fk
    FOREIGN KEY (workspace_id, session_id) REFERENCES sessions(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX organization_instruction_policy_snapshots_session_idx
  ON organization_instruction_policy_snapshots (workspace_id, session_id);
CREATE INDEX organization_instruction_policy_snapshots_turn_idx
  ON organization_instruction_policy_snapshots (turn_id);
CREATE INDEX organization_instruction_policy_snapshots_revision_idx
  ON organization_instruction_policy_snapshots (account_id, revision_id, revision, content_hash)
  WHERE revision_id IS NOT NULL;

-- History stays as written. A delete is allowed only as the cascade of a
-- deleted organization (or, for a snapshot, a deleted chat).
CREATE FUNCTION opengeni_private.organization_instruction_policy_reject_history_mutation_v1()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT
AS $reject$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
    IF NOT EXISTS (SELECT 1 FROM managed_accounts account WHERE account.id = OLD.account_id) THEN
      RETURN OLD;
    END IF;
    IF TG_TABLE_NAME = 'organization_instruction_policy_snapshots'
      AND NOT EXISTS (
        SELECT 1 FROM sessions session
        WHERE session.workspace_id = OLD.workspace_id AND session.id = OLD.session_id
      )
    THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'organization instruction history is immutable'
    USING ERRCODE = '55000';
END
$reject$;
REVOKE ALL ON FUNCTION opengeni_private.organization_instruction_policy_reject_history_mutation_v1() FROM PUBLIC;

-- Fills a new snapshot from the organization's instructions for this exact
-- attempt; any content the writer supplied is replaced.
CREATE FUNCTION opengeni_private.organization_instruction_policy_fill_snapshot_v1()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT
AS $fill$
DECLARE
  earlier organization_instruction_policy_snapshots%ROWTYPE;
  active organization_instruction_policy_activation_events%ROWTYPE;
BEGIN
  PERFORM 1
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
      SELECT 1 FROM session_attempt_interruptions interruption
      WHERE interruption.workspace_id = NEW.workspace_id
        AND interruption.attempt_id = NEW.attempt_id
        AND interruption.state IN ('pending', 'delivered', 'acknowledged')
    );
  IF NOT FOUND THEN
    RAISE EXCEPTION 'organization instruction snapshot requires an exact active attempt'
      USING ERRCODE = '42501';
  END IF;
  NEW.created_at := transaction_timestamp();

  SELECT snapshot.* INTO earlier
  FROM organization_instruction_policy_snapshots snapshot
  JOIN session_turn_attempts earlier_attempt
    ON earlier_attempt.id = snapshot.attempt_id
    AND earlier_attempt.account_id = snapshot.account_id
    AND earlier_attempt.workspace_id = snapshot.workspace_id
  WHERE snapshot.account_id = NEW.account_id
    AND snapshot.workspace_id = NEW.workspace_id
    AND snapshot.session_id = NEW.session_id
    AND snapshot.turn_id = NEW.turn_id
    AND snapshot.attempt_id <> NEW.attempt_id
    AND earlier_attempt.outcome IS DISTINCT FROM 'waiting_capacity'
  ORDER BY snapshot.resolved_at, snapshot.created_at, snapshot.id
  LIMIT 1;
  IF FOUND THEN
    NEW.revision_id := earlier.revision_id;
    NEW.revision := earlier.revision;
    NEW.content_hash := earlier.content_hash;
    NEW.activation_version := earlier.activation_version;
    NEW.activated_at := earlier.activated_at;
    NEW.resolved_at := earlier.resolved_at;
    RETURN NEW;
  END IF;

  SELECT event.* INTO active
  FROM organization_instruction_policy_activation_events event
  WHERE event.account_id = NEW.account_id
  ORDER BY event.activation_version DESC
  LIMIT 1;
  NEW.resolved_at := NEW.created_at;
  IF FOUND THEN
    NEW.revision_id := active.revision_id;
    NEW.revision := active.revision;
    NEW.content_hash := active.content_hash;
    NEW.activation_version := active.activation_version;
    NEW.activated_at := active.created_at;
  ELSE
    NEW.revision_id := NULL;
    NEW.revision := NULL;
    NEW.content_hash := NULL;
    NEW.activation_version := NULL;
    NEW.activated_at := NULL;
  END IF;
  RETURN NEW;
END
$fill$;
REVOKE ALL ON FUNCTION opengeni_private.organization_instruction_policy_fill_snapshot_v1() FROM PUBLIC;

DO $organization_instruction_policy_paths$
BEGIN
  EXECUTE format('ALTER FUNCTION opengeni_private.organization_instruction_policy_reject_history_mutation_v1()
    SET search_path = pg_catalog, %I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION opengeni_private.organization_instruction_policy_fill_snapshot_v1()
    SET search_path = pg_catalog, %I, pg_temp', current_schema());
END
$organization_instruction_policy_paths$;

CREATE TRIGGER organization_instruction_policy_revisions_immutable
  BEFORE UPDATE OR DELETE ON organization_instruction_policy_revisions
  FOR EACH ROW EXECUTE FUNCTION opengeni_private.organization_instruction_policy_reject_history_mutation_v1();
CREATE TRIGGER organization_instruction_policy_activation_events_immutable
  BEFORE UPDATE OR DELETE ON organization_instruction_policy_activation_events
  FOR EACH ROW EXECUTE FUNCTION opengeni_private.organization_instruction_policy_reject_history_mutation_v1();
CREATE TRIGGER organization_instruction_policy_snapshots_immutable
  BEFORE UPDATE OR DELETE ON organization_instruction_policy_snapshots
  FOR EACH ROW EXECUTE FUNCTION opengeni_private.organization_instruction_policy_reject_history_mutation_v1();
CREATE TRIGGER organization_instruction_policy_snapshots_fill
  BEFORE INSERT ON organization_instruction_policy_snapshots
  FOR EACH ROW EXECUTE FUNCTION opengeni_private.organization_instruction_policy_fill_snapshot_v1();

ALTER TABLE organization_instruction_policy_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_instruction_policy_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY account_isolation ON organization_instruction_policy_revisions
  USING (opengeni_private.account_rls_visible(account_id))
  WITH CHECK (opengeni_private.account_rls_visible(account_id));
ALTER TABLE organization_instruction_policy_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_instruction_policy_heads FORCE ROW LEVEL SECURITY;
CREATE POLICY account_isolation ON organization_instruction_policy_heads
  USING (opengeni_private.account_rls_visible(account_id))
  WITH CHECK (opengeni_private.account_rls_visible(account_id));
ALTER TABLE organization_instruction_policy_activation_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_instruction_policy_activation_events FORCE ROW LEVEL SECURITY;
CREATE POLICY account_isolation ON organization_instruction_policy_activation_events
  USING (opengeni_private.account_rls_visible(account_id))
  WITH CHECK (opengeni_private.account_rls_visible(account_id));
ALTER TABLE organization_instruction_policy_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_instruction_policy_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON organization_instruction_policy_snapshots
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
-- Like every per-turn snapshot: visible only with its chat.
CREATE POLICY session_visibility_isolation ON organization_instruction_policy_snapshots
  AS RESTRICTIVE FOR ALL
  USING (EXISTS (
    SELECT 1 FROM sessions session_row
    WHERE session_row.account_id = organization_instruction_policy_snapshots.account_id
      AND session_row.workspace_id = organization_instruction_policy_snapshots.workspace_id
      AND session_row.id = organization_instruction_policy_snapshots.session_id
    OFFSET 0
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM sessions session_row
    WHERE session_row.account_id = organization_instruction_policy_snapshots.account_id
      AND session_row.workspace_id = organization_instruction_policy_snapshots.workspace_id
      AND session_row.id = organization_instruction_policy_snapshots.session_id
    OFFSET 0
  ));

REVOKE ALL ON TABLE organization_instruction_policy_revisions FROM PUBLIC;
REVOKE ALL ON TABLE organization_instruction_policy_heads FROM PUBLIC;
REVOKE ALL ON TABLE organization_instruction_policy_activation_events FROM PUBLIC;
REVOKE ALL ON TABLE organization_instruction_policy_snapshots FROM PUBLIC;
DO $organization_instruction_policy_grants$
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
    -- Older databases can still have default grants for newly created tables.
    EXECUTE format('REVOKE ALL ON TABLE organization_instruction_policy_revisions FROM %I', application_role);
    EXECUTE format('REVOKE ALL ON TABLE organization_instruction_policy_heads FROM %I', application_role);
    EXECUTE format('REVOKE ALL ON TABLE organization_instruction_policy_activation_events FROM %I', application_role);
    EXECUTE format('REVOKE ALL ON TABLE organization_instruction_policy_snapshots FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE organization_instruction_policy_revisions TO %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE organization_instruction_policy_heads TO %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE organization_instruction_policy_activation_events TO %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE organization_instruction_policy_snapshots TO %I', application_role);
  END LOOP;
END
$organization_instruction_policy_grants$;
