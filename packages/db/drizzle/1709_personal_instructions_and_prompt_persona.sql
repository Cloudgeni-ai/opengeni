-- deployment-mode: rolling
-- Personal instructions, and running chats keep their prompt
-- (docs/workspace-instruction-policies.md).
--
-- 1. Personal instructions: one person's own short standing instruction text
-- in one workspace (Knowledge > Instructions > Personal). Personal like
-- workspace_member_execution_defaults: only its own subject reads or writes a
-- row, so nobody else, admins included, can read it. Revisions are kept for
-- History and Undo; the head holds the current one and a compare-and-set
-- version.
--
-- 2. A chat keeps the workspace persona its system prompt was built with.
-- The workspace agent identity and the earlier-settings workspace
-- instructions were read again every turn, so editing either one on the
-- Instructions page rewrote the start of every running chat's prompt and
-- invalidated its whole prompt cache. The first turn after this release pins
-- what the chat's prompt holds; later edits reach the chat as a short note in
-- its workspace governance item instead.
--
-- Rolling: new FORCE-RLS tables and one nullable column the previous release
-- never reads.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS personal_instruction_revisions (
  id uuid NOT NULL,
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  subject_id text NOT NULL CHECK (length(subject_id) BETWEEN 1 AND 512),
  content text NOT NULL CHECK (char_length(content) <= 8000),
  source text NOT NULL CHECK (source IN ('human', 'agent', 'undo')),
  status text NOT NULL CHECK (status IN ('applied', 'pending', 'dismissed')),
  base_revision_id uuid,
  session_id uuid,
  operation_id uuid,
  reason text CHECK (reason IS NULL OR char_length(reason) <= 1024),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CONSTRAINT personal_instruction_revisions_pkey PRIMARY KEY (id),
  FOREIGN KEY (workspace_id, account_id) REFERENCES workspaces(id, account_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS personal_instruction_revisions_subject_idx
  ON personal_instruction_revisions (workspace_id, subject_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS personal_instruction_revisions_operation_idx
  ON personal_instruction_revisions (workspace_id, subject_id, operation_id)
  WHERE operation_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS personal_instruction_heads (
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  subject_id text NOT NULL CHECK (length(subject_id) BETWEEN 1 AND 512),
  revision_id uuid NOT NULL REFERENCES personal_instruction_revisions(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT personal_instruction_heads_pkey PRIMARY KEY (workspace_id, subject_id),
  FOREIGN KEY (workspace_id, account_id) REFERENCES workspaces(id, account_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS personal_instruction_heads_revision_idx
  ON personal_instruction_heads (revision_id);

ALTER TABLE personal_instruction_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE personal_instruction_revisions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS workspace_isolation ON personal_instruction_revisions;
CREATE POLICY workspace_isolation ON personal_instruction_revisions
  USING (
    opengeni_private.workspace_rls_visible(account_id, workspace_id)
    AND subject_id = opengeni_private.current_subject_id()
  )
  WITH CHECK (
    opengeni_private.workspace_rls_visible(account_id, workspace_id)
    AND subject_id = opengeni_private.current_subject_id()
  );
ALTER TABLE personal_instruction_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE personal_instruction_heads FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS workspace_isolation ON personal_instruction_heads;
CREATE POLICY workspace_isolation ON personal_instruction_heads
  USING (
    opengeni_private.workspace_rls_visible(account_id, workspace_id)
    AND subject_id = opengeni_private.current_subject_id()
  )
  WITH CHECK (
    opengeni_private.workspace_rls_visible(account_id, workspace_id)
    AND subject_id = opengeni_private.current_subject_id()
  );

REVOKE ALL ON TABLE personal_instruction_revisions FROM PUBLIC;
REVOKE ALL ON TABLE personal_instruction_heads FROM PUBLIC;
DO $opengeni_personal_instruction_grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app') THEN
    REVOKE ALL ON TABLE personal_instruction_revisions FROM opengeni_app;
    REVOKE ALL ON TABLE personal_instruction_heads FROM opengeni_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE personal_instruction_revisions TO opengeni_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE personal_instruction_heads TO opengeni_app;
  END IF;
END
$opengeni_personal_instruction_grants$;

-- One statement, so the busy sessions table is locked once.
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS prompt_workspace_persona jsonb,
  DROP CONSTRAINT IF EXISTS sessions_prompt_workspace_persona_chk,
  ADD CONSTRAINT sessions_prompt_workspace_persona_chk CHECK (
    prompt_workspace_persona IS NULL OR jsonb_typeof(prompt_workspace_persona) = 'object'
  ) NOT VALID;
