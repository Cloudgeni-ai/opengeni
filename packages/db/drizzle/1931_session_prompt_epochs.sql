-- deployment-mode: rolling
-- Prompt epochs (docs/prompt-epochs.md). A session keeps the exact system
-- prompt and tool descriptions the first request of an epoch sent, until an
-- event that already loses the prompt cache starts the next epoch: the
-- session's creation, a compaction or context clear (a new live history,
-- `generation`: the lowest active history position), or a model switch
-- (`model_key`). Requests of the epoch send these bytes instead of a fresh
-- render, so a release or a state change never rewrites a prefix that an
-- earlier request already sent; changes reach the model as appended history
-- items instead.
--
-- Rolling: a new FORCE-RLS table with runtime DML that only this release
-- reads and writes. A previous binary ignores it and renders fresh, which is
-- what every session did before. No existing rows are read or written.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE session_prompt_epochs (
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  session_id uuid NOT NULL,
  -- The lowest active session_history_items.position when the epoch began
  -- (-1 without history). Compaction and clearing re-insert the live history
  -- above every earlier position, so a new live history has a new generation.
  generation numeric NOT NULL,
  -- JSON [provider, upstream model, wire API]: a model switch.
  model_key text NOT NULL,
  -- The exact system instructions the epoch sends; NULL: none.
  instructions text,
  -- JSON text (key order is part of the bytes, which jsonb would not keep):
  -- each function tool's type, name, description and parameters.
  -- It grows as requests send tools fresh (a tool added since, or one whose
  -- parameters changed shape), so later requests keep those bytes too.
  tools text NOT NULL,
  -- The session's own instructions the system prompt above carries, so
  -- later changes arrive as history items (docs/prompt-epochs.md).
  session_instructions text NOT NULL DEFAULT '',
  -- JSON object of Skill id to content version: the versions the live history
  -- last told the model about, so a later update of a Skill's files is
  -- announced once. Every epoch of a generation holds the same versions.
  -- Bookkeeping, not prompt bytes: it advances as updates are announced.
  skill_versions text NOT NULL DEFAULT '{}',
  history_projection_revision integer NOT NULL,
  created_turn_id uuid,
  created_attempt_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT session_prompt_epochs_pkey PRIMARY KEY (workspace_id, session_id, generation, model_key),
  CONSTRAINT session_prompt_epochs_session_fk FOREIGN KEY (workspace_id, session_id)
    REFERENCES sessions(workspace_id, id) ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT session_prompt_epochs_projection_revision_check CHECK (history_projection_revision >= 1)
);
COMMENT ON TABLE session_prompt_epochs IS 'The exact system prompt and tool descriptions each live history and model of a session sends (docs/prompt-epochs.md).';

ALTER TABLE session_prompt_epochs ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_prompt_epochs FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON session_prompt_epochs
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));

REVOKE ALL ON TABLE session_prompt_epochs FROM PUBLIC;
DO $$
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
    EXECUTE format('REVOKE ALL ON TABLE session_prompt_epochs FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE session_prompt_epochs TO %I', application_role);
  END LOOP;
END $$;
