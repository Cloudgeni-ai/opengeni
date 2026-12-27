-- deployment-mode: rolling
-- Tasks for agents (docs/design/agent-tasks.md): what is wanted, which chat
-- must finish it and which chat asked. Agents set three states; whether a task
-- stands still, and which chat must hear of it, is worked out from these rows
-- and the chats when it is read. Two counts of open tasks are kept, those a
-- task needs and those under it, so that this stays quick in a large graph.
--
-- Every write first locks the workspace's row in agent_task_counters, which also
-- gives the numbers, so writes in one workspace happen one after the other.
--
-- Rolling: new tables that nothing reads yet.
-- contract-step: the previous release is unaffected; every revoke below is on a table this file creates.

SET LOCAL lock_timeout = '5s';

CREATE TABLE agent_task_counters (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  last_number integer NOT NULL DEFAULT 0,
  CONSTRAINT agent_task_counters_pkey PRIMARY KEY (workspace_id),
  CONSTRAINT agent_task_counters_workspace_account_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE
);
COMMENT ON TABLE agent_task_counters IS 'The last task number of a workspace, and the lock its task writes take.';

-- The tasks one call created under one task. They have one asker.
CREATE TABLE agent_task_groups (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  -- NULL for tasks that are part of no other.
  under_task_id uuid,
  -- The chat that made the call, and the person its turn ran for.
  asked_by_session_id uuid,
  asked_by_subject_id text,
  -- Stays when that chat is deleted: tasks a person made without a chat are
  -- never dropped with one.
  asked_by_chat boolean NOT NULL,
  -- Who hears of the group now: the chat that owns the task it is under, or for
  -- a top group the chat that asked. NULL while nobody owns that task, and once
  -- the chat is deleted.
  asker_session_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_task_groups_pkey PRIMARY KEY (id),
  CONSTRAINT agent_task_groups_workspace_id_key UNIQUE (workspace_id, id),
  -- Workspaces before sessions, the usual lock order.
  CONSTRAINT agent_task_groups_workspace_account_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE,
  CONSTRAINT agent_task_groups_asked_by_fk FOREIGN KEY (workspace_id, asked_by_session_id)
    REFERENCES sessions(workspace_id, id) ON DELETE SET NULL (asked_by_session_id),
  CONSTRAINT agent_task_groups_asker_fk FOREIGN KEY (workspace_id, asker_session_id)
    REFERENCES sessions(workspace_id, id) ON DELETE SET NULL (asker_session_id)
);
COMMENT ON TABLE agent_task_groups IS 'Agent tasks created in one call under the same task; one chat hears of all of them.';

CREATE TABLE agent_tasks (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  number integer NOT NULL,
  group_id uuid NOT NULL,
  -- The asking chat's own name for the task: the same key from it is the same
  -- task. Once that chat is deleted, the key names nothing.
  key text,
  key_session_id uuid,
  title text NOT NULL,
  body text NOT NULL,
  -- Rises when what is wanted changes. A result for an earlier text is refused.
  text_revision integer NOT NULL DEFAULT 1,
  state text NOT NULL DEFAULT 'open',
  -- Rises each time the task is settled or opened again.
  settled_revision integer NOT NULL DEFAULT 0,
  owner_session_id uuid,
  -- Rises with every change of owner, so a late answer from an earlier one is
  -- refused.
  owner_epoch integer NOT NULL DEFAULT 1,
  -- Open tasks it needs, and open tasks under it.
  open_needs integer NOT NULL DEFAULT 0,
  open_under integer NOT NULL DEFAULT 0,
  -- Rises each time the last task it needs is settled: the owner has to hear.
  needs_revision integer NOT NULL DEFAULT 0,
  -- Rises each time the last task it waits for is settled, needed or under it:
  -- a standstill after that is a new one.
  ready_revision integer NOT NULL DEFAULT 0,
  -- session_create started its owner with it, so the owner's final answer
  -- settles it.
  settled_by_answer boolean NOT NULL DEFAULT false,
  owner_wrote_at timestamptz,
  settled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_tasks_pkey PRIMARY KEY (id),
  CONSTRAINT agent_tasks_workspace_id_key UNIQUE (workspace_id, id),
  CONSTRAINT agent_tasks_number_key UNIQUE (workspace_id, number),
  CONSTRAINT agent_tasks_values_check CHECK (
    number > 0 AND state IN ('open', 'done', 'dropped')
    AND char_length(title) BETWEEN 1 AND 200 AND char_length(body) <= 16000
    AND (key IS NULL OR char_length(key) BETWEEN 1 AND 200)
    AND text_revision > 0 AND settled_revision >= 0 AND owner_epoch >= 0
    AND open_needs >= 0 AND open_under >= 0 AND needs_revision >= 0 AND ready_revision >= 0
    AND (key_session_id IS NULL OR key IS NOT NULL)
    AND (state = 'open') = (settled_at IS NULL)
  ),
  CONSTRAINT agent_tasks_workspace_account_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE,
  CONSTRAINT agent_tasks_owner_fk FOREIGN KEY (workspace_id, owner_session_id)
    REFERENCES sessions(workspace_id, id) ON DELETE SET NULL (owner_session_id),
  CONSTRAINT agent_tasks_key_fk FOREIGN KEY (workspace_id, key_session_id)
    REFERENCES sessions(workspace_id, id) ON DELETE SET NULL (key_session_id),
  CONSTRAINT agent_tasks_group_fk FOREIGN KEY (workspace_id, group_id)
    REFERENCES agent_task_groups(workspace_id, id) ON DELETE CASCADE
);
COMMENT ON TABLE agent_tasks IS 'Work one chat asks for and one chat must finish.';

ALTER TABLE agent_task_groups ADD CONSTRAINT agent_task_groups_under_fk
  FOREIGN KEY (workspace_id, under_task_id) REFERENCES agent_tasks(workspace_id, id)
  ON DELETE CASCADE;

CREATE TABLE agent_task_needs (
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  task_id uuid NOT NULL,
  -- Settled, done or dropped, before `task_id` starts.
  needs_task_id uuid NOT NULL,
  CONSTRAINT agent_task_needs_pkey PRIMARY KEY (task_id, needs_task_id),
  CONSTRAINT agent_task_needs_other_check CHECK (task_id <> needs_task_id),
  CONSTRAINT agent_task_needs_workspace_account_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE,
  CONSTRAINT agent_task_needs_task_fk FOREIGN KEY (workspace_id, task_id)
    REFERENCES agent_tasks(workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT agent_task_needs_needed_fk FOREIGN KEY (workspace_id, needs_task_id)
    REFERENCES agent_tasks(workspace_id, id) ON DELETE CASCADE
);
COMMENT ON TABLE agent_task_needs IS 'Which agent tasks must be settled before another starts.';

-- What happened to a task. Only added to.
CREATE TABLE agent_task_log (
  id bigint GENERATED ALWAYS AS IDENTITY,
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  task_id uuid NOT NULL,
  kind text NOT NULL,
  -- The chat that did it, its turn and the person that turn ran for. No keys to
  -- them: the line stays when the chat is deleted.
  session_id uuid,
  turn_id uuid,
  subject_id text,
  -- For a text, an opening and a handover: everything a queued message freezes,
  -- so that the turn that delivers it runs with the writer's access and limits.
  authority jsonb,
  -- For given: the owner before and after.
  from_session_id uuid,
  to_session_id uuid,
  -- The result, reason or note.
  say text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_task_log_pkey PRIMARY KEY (id),
  CONSTRAINT agent_task_log_values_check CHECK (
    kind IN ('created', 'given', 'returned', 'changed', 'moved', 'note', 'done', 'dropped', 'reopened')
    AND (say IS NULL OR char_length(say) BETWEEN 1 AND 16000)
  ),
  CONSTRAINT agent_task_log_workspace_account_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE,
  CONSTRAINT agent_task_log_task_fk FOREIGN KEY (workspace_id, task_id)
    REFERENCES agent_tasks(workspace_id, id) ON DELETE CASCADE
);
COMMENT ON TABLE agent_task_log IS 'What happened to an agent task, with its notes and results.';

-- What chats were told, and which text and notes of a task they read. A row
-- counts only if its turn wasn't cut off, which session_turns says. No keys to
-- the chat and its turn: what a deleted chat had heard is not shown again. The
-- code that deletes a chat removes the rows of its turns that were cut off.
CREATE TABLE agent_task_told (
  id bigint GENERATED ALWAYS AS IDENTITY,
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  task_id uuid NOT NULL,
  session_id uuid NOT NULL,
  turn_id uuid NOT NULL,
  kind text NOT NULL,
  -- The assignment, result, standstill, or for read the text it read
  -- (agent-tasks/rules.ts). For note, the last line of the log it read.
  name text NOT NULL,
  -- For results and standstills: the task above whose owner was told, with its
  -- owner epoch then. NULL for the chat that asked for a top task.
  place_task_id uuid,
  place_epoch integer,
  -- The group it was told for. NULL for what a chat did itself.
  group_id uuid,
  problem boolean NOT NULL DEFAULT false,
  told_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_task_told_pkey PRIMARY KEY (id),
  CONSTRAINT agent_task_told_values_check CHECK (
    kind IN ('assignment', 'result', 'standstill', 'read', 'note')
    AND (place_task_id IS NULL) = (place_epoch IS NULL)
  ),
  CONSTRAINT agent_task_told_workspace_account_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE,
  CONSTRAINT agent_task_told_task_fk FOREIGN KEY (workspace_id, task_id)
    REFERENCES agent_tasks(workspace_id, id) ON DELETE CASCADE
);
COMMENT ON TABLE agent_task_told IS 'What a chat was told about an agent task, and in which turn.';

CREATE UNIQUE INDEX agent_tasks_key_idx
  ON agent_tasks (workspace_id, key_session_id, key) WHERE key_session_id IS NOT NULL;
CREATE INDEX agent_tasks_group_idx ON agent_tasks (workspace_id, group_id, number);
CREATE INDEX agent_tasks_owner_idx ON agent_tasks (workspace_id, owner_session_id, group_id);
-- The tasks that can be worked on, or stand still, by owner.
CREATE INDEX agent_tasks_ready_idx ON agent_tasks (workspace_id, owner_session_id, group_id)
  WHERE state = 'open' AND open_needs = 0 AND open_under = 0;
CREATE INDEX agent_task_groups_under_idx ON agent_task_groups (workspace_id, under_task_id);
CREATE INDEX agent_task_groups_asker_idx ON agent_task_groups (workspace_id, asker_session_id);
CREATE INDEX agent_task_needs_needed_idx ON agent_task_needs (workspace_id, needs_task_id, task_id);
CREATE INDEX agent_task_groups_asked_by_idx
  ON agent_task_groups (workspace_id, asked_by_session_id);
CREATE INDEX agent_task_told_task_idx ON agent_task_told (workspace_id, task_id, session_id);
CREATE INDEX agent_task_told_session_idx ON agent_task_told (workspace_id, session_id, group_id);
CREATE INDEX agent_task_log_task_idx ON agent_task_log (workspace_id, task_id, id);

-- Without a viewer, as the engine reads, every row of the workspace counts: a
-- hidden one would make a group look finished. A viewer sees a task where they
-- can see the chat that asked or the one that owns it, or asked for it themselves.
ALTER TABLE agent_task_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_task_counters FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON agent_task_counters
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));

ALTER TABLE agent_task_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_task_groups FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON agent_task_groups
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
CREATE POLICY session_visibility_isolation ON agent_task_groups AS RESTRICTIVE
  USING (
    (SELECT nullif(current_setting('opengeni.subject_id', true), '')) IS NULL
    OR asked_by_subject_id = (SELECT current_setting('opengeni.subject_id', true))
    OR EXISTS (SELECT 1 FROM sessions seen
      WHERE seen.workspace_id = (SELECT opengeni_private.current_workspace_id())
        AND seen.id = agent_task_groups.asker_session_id)
  );

ALTER TABLE agent_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON agent_tasks
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
CREATE POLICY session_visibility_isolation ON agent_tasks AS RESTRICTIVE
  USING (
    (SELECT nullif(current_setting('opengeni.subject_id', true), '')) IS NULL
    OR EXISTS (SELECT 1 FROM sessions seen
      WHERE seen.workspace_id = (SELECT opengeni_private.current_workspace_id())
        AND seen.id = agent_tasks.owner_session_id)
    OR EXISTS (SELECT 1 FROM agent_task_groups asked
      WHERE asked.workspace_id = (SELECT opengeni_private.current_workspace_id())
        AND asked.id = agent_tasks.group_id)
  );

ALTER TABLE agent_task_needs ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_task_needs FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON agent_task_needs
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
CREATE POLICY session_visibility_isolation ON agent_task_needs AS RESTRICTIVE
  USING (
    (SELECT nullif(current_setting('opengeni.subject_id', true), '')) IS NULL
    OR EXISTS (SELECT 1 FROM agent_tasks seen
      WHERE seen.workspace_id = (SELECT opengeni_private.current_workspace_id())
        AND seen.id = agent_task_needs.task_id)
  );

ALTER TABLE agent_task_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_task_log FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON agent_task_log
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
CREATE POLICY session_visibility_isolation ON agent_task_log AS RESTRICTIVE
  USING (
    (SELECT nullif(current_setting('opengeni.subject_id', true), '')) IS NULL
    OR EXISTS (SELECT 1 FROM agent_tasks seen
      WHERE seen.workspace_id = (SELECT opengeni_private.current_workspace_id())
        AND seen.id = agent_task_log.task_id)
  );

ALTER TABLE agent_task_told ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_task_told FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON agent_task_told
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
CREATE POLICY session_visibility_isolation ON agent_task_told AS RESTRICTIVE
  USING (
    (SELECT nullif(current_setting('opengeni.subject_id', true), '')) IS NULL
    OR EXISTS (SELECT 1 FROM agent_tasks seen
      WHERE seen.workspace_id = (SELECT opengeni_private.current_workspace_id())
        AND seen.id = agent_task_told.task_id)
  );

DO $grants$
DECLARE
  application_role text;
  granted record;
BEGIN
  FOR granted IN
    SELECT rights.tenant_table, rights.privileges FROM (VALUES
      ('agent_task_counters', 'SELECT, INSERT, UPDATE, DELETE'),
      ('agent_task_groups', 'SELECT, INSERT, UPDATE, DELETE'),
      ('agent_tasks', 'SELECT, INSERT, UPDATE, DELETE'),
      ('agent_task_needs', 'SELECT, INSERT, UPDATE, DELETE'),
      ('agent_task_told', 'SELECT, INSERT, UPDATE, DELETE'),
      ('agent_task_log', 'SELECT, INSERT')
    ) rights(tenant_table, privileges)
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE %I FROM PUBLIC', granted.tenant_table);
    FOR application_role IN
      SELECT r.rolname
      FROM jsonb_array_elements_text(
        coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
      ) configured(value)
      JOIN pg_roles r ON r.rolname = configured.value
      UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', granted.tenant_table, application_role);
      EXECUTE format('GRANT %s ON TABLE %I TO %I',
        granted.privileges, granted.tenant_table, application_role);
    END LOOP;
  END LOOP;
END
$grants$;
