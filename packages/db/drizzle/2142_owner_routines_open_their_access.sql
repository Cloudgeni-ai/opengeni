-- deployment-mode: rolling
-- Routines that refused or left something out when the database owner does not
-- bypass row security. Each reads or locks rows its caller's own scope does not
-- admit that owner to, and opened no access for them. Each now opens an access
-- that already exists, after its caller is authorized, and closes it before it
-- returns. An exception rolls the access back with the routine. An owner with
-- BYPASSRLS sees what it saw before, so nothing changes for it.
--
--   create_organization_shared_workspace       the new workspace's own scope
--   scheduled_scoped_rig_version_metadata      the scope of the Rig's workspace
--   fork_session_content (both)                        scoped compute, read
--   opengeni_private.configure_fork_session_runtime    none: asks list_scoped_rigs, which
--                                                      answers for the person forking
--   accept_turn_personal_resource_attachment           scoped compute, write
--   freeze_scheduled_task_personal_resources           scoped compute, write
--   admit_scheduled_agent_run_execution                scheduled resource, read;
--                                                      scoped compute, write
--   validate_scheduled_agent_run_live_authority        scoped compute, write
--   admit_session_attempt_personal_resources           scoped compute, write
--   prepare_scheduled_task_attempt_once_grants         locks the run, not its
--                                                      read-only receipts
--   validate_scheduled_task_attempt_personal_resources personal resource, resolve
--   scheduled_task_personal_resource_authority_subject scheduled resource, read
--   count_unbilled_model_allowance_debit               the usage allowance
--   provider_connection_home_workspace                 vault authority, read
--   opengeni_private.resolve_document_index_authority  document authority
--   resolve_document_original_file                     document authority, and
--                                                      the lock on its file
--   replay_applied_session_fork                        private chats
--   opengeni_private.pause_private_scheduled_task      private chats
--   capture_company_brain_turn_context_snapshot        private chats
--   preference_registry_get_or_create_snapshot         private chats
--   opengeni_private.session_archive_preference_snapshot_rows
--                                                      the session archive claim
--
-- With private chats visible to the owner, a claim no longer fails by accident in
-- a private chat of somebody suspended or offboarded. So the refusal is now a rule
-- in prepare_session_attempt_personal_document_reads, which every claim runs: their
-- own waiting message and a goal in their own private chat don't start. A result
-- that arrives late, such as a child chat's, still does. It opens no new access.
--
-- "write" is needed to lock: FOR SHARE also needs an UPDATE policy. None of
-- these routines writes a row under it that it did not write before.
--
-- Each replacement must match its routine exactly as often as stated, so a
-- routine another migration changed at the same place stops this one instead of
-- losing that change. Owner, grants and pinned search_path stay as they are.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- workspace_sessions lifts only the rule that hides private chats; the table's
-- tenant policy still limits the routine to the workspace in scope.
INSERT INTO opengeni_private.maintenance_claim_grants (operation, capability)
SELECT entry.operation,
  pg_catalog.format('%s:%I.%I', entry.command, current_schema(), entry.relation)
FROM (VALUES
  ('workspace_sessions', 'visibility', 'sessions'),
  ('document_original', 'update', 'files'),
  ('session_archive', 'select', 'preference_registry_snapshots')
) AS entry(operation, command, relation)
ON CONFLICT DO NOTHING;

DO $owner_routines$
DECLARE
  edit record;
  routine regprocedure;
  definition text;
BEGIN
  FOR edit IN
    SELECT * FROM (VALUES
      ('prepare_session_attempt_personal_document_reads(uuid,uuid,uuid,uuid)', 1, $old$        RAISE EXCEPTION 'personal document admission membership read was RLS-blinded'
          USING ERRCODE = '55000';
      END IF;
$old$, $new$        RAISE EXCEPTION 'personal document admission membership read was RLS-blinded'
          USING ERRCODE = '55000';
      END IF;
      -- 2142: suspending or offboarding a person stops their waiting messages and
      -- the goals in their own chats. One that was missed doesn't start either.
      -- Someone the organization has no record of (a host's signed token) may.
      IF NOT FOUND AND EXISTS (
        SELECT 1 FROM organization_memberships membership
        WHERE membership.account_id = p_account_id
          AND membership.subject_id = initiating_subject
          AND membership.status IN ('suspended', 'revoked')
          AND (
            turn_row.source IN ('user', 'api')
            OR (
              turn_row.source = 'goal'
              AND session_row.owner_organization_membership_id = membership.id
              AND (session_row.visibility = 'user_private'
                OR session_row.site_access_root_id IS NOT NULL)
            )
          )
      ) THEN
        RAISE EXCEPTION 'initiating human lacks target-workspace membership'
          USING ERRCODE = '42501';
      END IF;
$new$),
      ('create_organization_shared_workspace(uuid,text,text,text,text,uuid)', 1, $old$  workspace_row workspaces%ROWTYPE;
  result_value jsonb;
$old$, $new$  workspace_row workspaces%ROWTYPE;
  new_workspace_id uuid := pg_catalog.gen_random_uuid();
  previous_workspace text := pg_catalog.current_setting('opengeni.workspace_id', true);
  result_value jsonb;
$new$),
      ('create_organization_shared_workspace(uuid,text,text,text,text,uuid)', 1, $old$  INSERT INTO workspaces (
    account_id, name, slug, external_source, external_id, agent_instructions
  ) VALUES (
    p_account_id, requested_name, requested_slug,
$old$, $new$  -- 2142: the new workspace's rows are written in its own scope.
  PERFORM pg_catalog.set_config('opengeni.workspace_id', new_workspace_id::text, true);
  INSERT INTO workspaces (
    id, account_id, name, slug, external_source, external_id, agent_instructions
  ) VALUES (
    new_workspace_id, p_account_id, requested_name, requested_slug,
$new$),
      ('create_organization_shared_workspace(uuid,text,text,text,text,uuid)', 1, $old$  VALUES (workspace_row.id, p_account_id);
$old$, $new$  VALUES (workspace_row.id, p_account_id);
  PERFORM pg_catalog.set_config(
    'opengeni.workspace_id', coalesce(previous_workspace, ''), true
  );
$new$),
      ('scheduled_scoped_rig_version_metadata(uuid,uuid,text,uuid,uuid)', 1, $old$  IF accessible_rig IS NULL THEN RETURN NULL; END IF;
$old$, $new$  IF accessible_rig IS NULL THEN RETURN NULL; END IF;
  -- 2142: the caller may use this Rig; its rows are in its home workspace.
  PERFORM pg_catalog.set_config(
    'opengeni.workspace_id', accessible_rig ->> 'workspaceId', true
  );
$new$),
      ('scheduled_scoped_rig_version_metadata(uuid,uuid,text,uuid,uuid)', 1, $old$  RETURN result_value;
$old$, $new$  PERFORM pg_catalog.set_config('opengeni.workspace_id', p_workspace_id::text, true);
  RETURN result_value;
$new$),
      ('opengeni_private.configure_fork_session_runtime(uuid,uuid,uuid,uuid,text,jsonb,uuid,uuid,text)', 1, $old$        SELECT 1
        FROM rig_versions rig_version
        WHERE rig_version.account_id = p_account_id
          AND rig_version.rig_id = p_rig_id
          AND rig_version.id = p_rig_version_id
          AND rig_version.active
$old$, $new$        -- 2142: the Rigs this person may use here, wherever they are kept.
        SELECT 1
        FROM list_scoped_rigs(p_account_id, p_workspace_id, p_rig_id, NULL, NULL) usable(rig)
        WHERE usable.rig #>> '{activeVersion,id}' = p_rig_version_id::text
$new$),
      ('accept_turn_personal_resource_attachment(uuid,uuid,uuid,uuid,text,integer,boolean,integer)', 1, $old$  -- Freeze every row that can change the server-derived closure before
$old$, $new$  -- 2142: the person's environment and machine may be in another workspace.
  INSERT INTO opengeni_private.scoped_compute_capabilities (
    backend_pid, transaction_id, capability_kind
  ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'write')
  ON CONFLICT DO NOTHING;
  -- Freeze every row that can change the server-derived closure before
$new$),
      ('accept_turn_personal_resource_attachment(uuid,uuid,uuid,uuid,text,integer,boolean,integer)', 1, $old$  FROM grouped;
$old$, $new$  FROM grouped;
  DELETE FROM opengeni_private.scoped_compute_capabilities
  WHERE backend_pid = pg_catalog.pg_backend_pid()
    AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
    AND capability_kind = 'write';
$new$),
      ('freeze_scheduled_task_personal_resources(uuid,uuid,uuid,bigint)', 1, $old$  IF initiating_subject IS NULL THEN
    RAISE EXCEPTION 'scheduled personal resources require a causal human'
$old$, $new$  -- 2142: the routine's own access reads the authority but may not lock it.
  INSERT INTO opengeni_private.scoped_compute_capabilities (
    backend_pid, transaction_id, capability_kind
  ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'write')
  ON CONFLICT DO NOTHING;
  IF initiating_subject IS NULL THEN
    RAISE EXCEPTION 'scheduled personal resources require a causal human'
$new$),
      ('freeze_scheduled_task_personal_resources(uuid,uuid,uuid,bigint)', 1, $old$  END LOOP;

  DELETE FROM opengeni_private.scheduled_personal_resource_capabilities
$old$, $new$  END LOOP;

  DELETE FROM opengeni_private.scoped_compute_capabilities
  WHERE backend_pid = pg_catalog.pg_backend_pid()
    AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
    AND capability_kind = 'write';
  DELETE FROM opengeni_private.scheduled_personal_resource_capabilities
$new$),
      ('admit_session_attempt_personal_resources()', 1, $old$        RAISE EXCEPTION 'personal-resource admission requires an initiating human subject'
          USING ERRCODE = '42501';
      END IF;
$old$, $new$        RAISE EXCEPTION 'personal-resource admission requires an initiating human subject'
          USING ERRCODE = '42501';
      END IF;
      -- 2142: the routine's own access reads the environment and its authority
      -- but may not lock them.
      INSERT INTO opengeni_private.scoped_compute_capabilities (
        backend_pid, transaction_id, capability_kind
      ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'write')
      ON CONFLICT DO NOTHING;
$new$),
      ('admit_session_attempt_personal_resources()', 1, $old$        RAISE EXCEPTION 'personal-resource snapshot collection is not exact'
          USING ERRCODE = '23514';
      END IF;
$old$, $new$        RAISE EXCEPTION 'personal-resource snapshot collection is not exact'
          USING ERRCODE = '23514';
      END IF;
      DELETE FROM opengeni_private.scoped_compute_capabilities
      WHERE backend_pid = pg_catalog.pg_backend_pid()
        AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
        AND capability_kind = 'write';
$new$),
      ('scheduled_task_personal_resource_authority_subject(uuid,uuid,uuid,bigint)', 1, $old$  SELECT authority.initiating_human_subject_id INTO owner_subject
$old$, $new$  -- 2142: who a schedule's personal environment belongs to is readable only
  -- under this access; without it the caller's comparison was skipped.
  INSERT INTO opengeni_private.scheduled_personal_resource_capabilities (
    backend_pid, transaction_id, capability_kind
  ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'attempt_match')
  ON CONFLICT DO NOTHING;
  SELECT authority.initiating_human_subject_id INTO owner_subject
$new$),
      ('scheduled_task_personal_resource_authority_subject(uuid,uuid,uuid,bigint)', 1, $old$  RETURN owner_subject;
$old$, $new$  DELETE FROM opengeni_private.scheduled_personal_resource_capabilities
  WHERE backend_pid = pg_catalog.pg_backend_pid()
    AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
    AND capability_kind = 'attempt_match';
  RETURN owner_subject;
$new$),
      ('prepare_scheduled_task_attempt_once_grants()', 1, $old$  FOR receipt_row IN
    SELECT receipt.*
    FROM scheduled_task_run_personal_resource_once_receipts receipt
    WHERE receipt.run_id = scheduled_run_id
    ORDER BY receipt.grant_id
    FOR UPDATE
  LOOP
$old$, $new$  -- 2142: these receipts may be read but not locked, so two attempts of one run
  -- take turns on the run instead.
  PERFORM 1 FROM scheduled_task_runs run
  WHERE run.id = scheduled_run_id AND EXISTS (
    SELECT 1 FROM scheduled_task_run_personal_resource_once_receipts receipt
    WHERE receipt.run_id = run.id)
  FOR NO KEY UPDATE OF run;
  FOR receipt_row IN
    SELECT receipt.*
    FROM scheduled_task_run_personal_resource_once_receipts receipt
    WHERE receipt.run_id = scheduled_run_id
    ORDER BY receipt.grant_id
  LOOP
$new$),
      ('admit_scheduled_agent_run_execution()', 1, $old$      SELECT min(authority.initiating_human_subject_id),
$old$, $new$      -- 2142: whose personal environment the schedule uses, and whether its
      -- one-time grant is spent, are readable only under this access.
      INSERT INTO opengeni_private.scheduled_personal_resource_capabilities (
        backend_pid, transaction_id, capability_kind
      ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'attempt_match')
      ON CONFLICT DO NOTHING;
      SELECT min(authority.initiating_human_subject_id),
$new$),
      ('admit_scheduled_agent_run_execution()', 4, $old$coalesce(previous_membership_marker, ''), true); RETURN NEW;$old$, $new$coalesce(previous_membership_marker, ''), true);
      DELETE FROM opengeni_private.scheduled_personal_resource_capabilities
      WHERE backend_pid = pg_catalog.pg_backend_pid()
        AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
        AND capability_kind = 'attempt_match';
      RETURN NEW;$new$),
      ('admit_scheduled_agent_run_execution()', 1, $old$          SELECT rig_value.id, rig_value.status INTO generated_rig
$old$, $new$          -- 2142: the environment may be in another workspace.
          INSERT INTO opengeni_private.scoped_compute_capabilities (
            backend_pid, transaction_id, capability_kind
          ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'write')
          ON CONFLICT DO NOTHING;
          SELECT rig_value.id, rig_value.status INTO generated_rig
$new$),
      ('admit_scheduled_agent_run_execution()', 1, $old$            AND version_value.active
          FOR SHARE;
$old$, $new$            AND version_value.active
          FOR SHARE;
          DELETE FROM opengeni_private.scoped_compute_capabilities
          WHERE backend_pid = pg_catalog.pg_backend_pid()
            AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
            AND capability_kind = 'write';
$new$),
      ('validate_scheduled_agent_run_live_authority(uuid,uuid,uuid)', 1, $old$      PERFORM 1 FROM rigs rig
$old$, $new$      -- 2142: the environment may be in another workspace.
      INSERT INTO opengeni_private.scoped_compute_capabilities (
        backend_pid, transaction_id, capability_kind
      ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'write')
      ON CONFLICT DO NOTHING;
      PERFORM 1 FROM rigs rig
$new$),
      ('validate_scheduled_agent_run_live_authority(uuid,uuid,uuid)', 1, $old$      ORDER BY version_value.id
      FOR SHARE;
$old$, $new$      ORDER BY version_value.id
      FOR SHARE;
      DELETE FROM opengeni_private.scoped_compute_capabilities
      WHERE backend_pid = pg_catalog.pg_backend_pid()
        AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
        AND capability_kind = 'write';
$new$),
      ('validate_scheduled_agent_run_live_authority(uuid,uuid,uuid)', 1, $old$        IF accepted -> 'resolvedRig' <> 'null'::jsonb AND NOT EXISTS (
$old$, $new$        INSERT INTO opengeni_private.scoped_compute_capabilities (
          backend_pid, transaction_id, capability_kind
        ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'read')
        ON CONFLICT DO NOTHING;
        IF accepted -> 'resolvedRig' <> 'null'::jsonb AND NOT EXISTS (
$new$),
      ('validate_scheduled_agent_run_live_authority(uuid,uuid,uuid)', 1, $old$) THEN PERFORM set_config('opengeni.organization_tenancy_lifecycle', coalesce(sender_prior_lifecycle, ''), true); RETURN 'scheduled_rig_changed'; END IF;
$old$, $new$) THEN
          DELETE FROM opengeni_private.scoped_compute_capabilities
          WHERE backend_pid = pg_catalog.pg_backend_pid()
            AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
            AND capability_kind = 'read';
          PERFORM set_config('opengeni.organization_tenancy_lifecycle', coalesce(sender_prior_lifecycle, ''), true); RETURN 'scheduled_rig_changed';
        END IF;
        DELETE FROM opengeni_private.scoped_compute_capabilities
        WHERE backend_pid = pg_catalog.pg_backend_pid()
          AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND capability_kind = 'read';
$new$),
      ('fork_session_content(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer)', 1, $old$  -- Another person's personal Rig stays with them.
$old$, $new$  -- Another person's personal Rig stays with them.
  -- 2142: also when it is in another workspace.
  INSERT INTO opengeni_private.scoped_compute_capabilities (
    backend_pid, transaction_id, capability_kind
  ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'read')
  ON CONFLICT DO NOTHING;
$new$),
      ('fork_session_content(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer)', 1, $old$    destination_row.rig_id := NULL;
    destination_row.rig_version_id := NULL;
  END IF;
$old$, $new$    destination_row.rig_id := NULL;
    destination_row.rig_version_id := NULL;
  END IF;
  DELETE FROM opengeni_private.scoped_compute_capabilities
  WHERE backend_pid = pg_catalog.pg_backend_pid()
    AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
    AND capability_kind = 'read';
$new$),
      ('fork_session_content(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer,uuid)', 1, $old$  -- Another person's personal Rig stays with them.
$old$, $new$  -- Another person's personal Rig stays with them.
  -- 2142: also when it is in another workspace.
  INSERT INTO opengeni_private.scoped_compute_capabilities (
    backend_pid, transaction_id, capability_kind
  ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'read')
  ON CONFLICT DO NOTHING;
$new$),
      ('fork_session_content(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer,uuid)', 1, $old$    destination_row.rig_id := NULL;
    destination_row.rig_version_id := NULL;
  END IF;
$old$, $new$    destination_row.rig_id := NULL;
    destination_row.rig_version_id := NULL;
  END IF;
  DELETE FROM opengeni_private.scoped_compute_capabilities
  WHERE backend_pid = pg_catalog.pg_backend_pid()
    AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
    AND capability_kind = 'read';
$new$),
      ('count_unbilled_model_allowance_debit()', 1, $old$DECLARE human text; unbilled bigint;
$old$, $new$DECLARE human text; unbilled bigint; opened integer;
$new$),
      ('count_unbilled_model_allowance_debit()', 1, $old$  SELECT receipt.attribution->>'initiatingHumanSubjectId' INTO human
$old$, $new$  -- 2142: who the call was made for is readable only under this access; without
  -- it the call counted for the workspace but not for the person. It stays open
  -- through the count, which opens the same one.
  INSERT INTO opengeni_private.usage_allowance_capabilities VALUES
    (pg_backend_pid(),pg_current_xact_id(),TG_TABLE_SCHEMA,NEW.account_id,NEW.workspace_id)
    ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS opened=ROW_COUNT;
  SELECT receipt.attribution->>'initiatingHumanSubjectId' INTO human
$new$),
      ('count_unbilled_model_allowance_debit()', 1, $old$    NEW.estimated_provider_cost_micros,TG_TABLE_SCHEMA);
$old$, $new$    NEW.estimated_provider_cost_micros,TG_TABLE_SCHEMA);
  IF opened=1 THEN
    DELETE FROM opengeni_private.usage_allowance_capabilities
      WHERE backend_pid=pg_backend_pid() AND transaction_id=pg_current_xact_id_if_assigned()
        AND data_schema=TG_TABLE_SCHEMA AND workspace_id=NEW.workspace_id;
  END IF;
$new$),
      ('validate_scheduled_task_attempt_personal_resources()', 1, $old$  INSERT INTO opengeni_private.scheduled_personal_resource_capabilities (
    backend_pid, transaction_id, capability_kind
  ) VALUES (pg_backend_pid(), pg_current_xact_id(), 'attempt_match')
  ON CONFLICT DO NOTHING;
$old$, $new$  INSERT INTO opengeni_private.scheduled_personal_resource_capabilities (
    backend_pid, transaction_id, capability_kind
  ) VALUES (pg_backend_pid(), pg_current_xact_id(), 'attempt_match')
  ON CONFLICT DO NOTHING;
  -- 2142: what the attempt was admitted with is readable only under this access.
  INSERT INTO opengeni_private.personal_resource_delegation_capabilities (
    backend_pid, transaction_id, capability_kind
  ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'resolve')
  ON CONFLICT DO NOTHING;
$new$),
      ('validate_scheduled_task_attempt_personal_resources()', 1, $old$      RAISE EXCEPTION 'scheduled occurrence has no admitted personal-resource snapshot'
        USING ERRCODE = '42501';
    END IF;
$old$, $new$      RAISE EXCEPTION 'scheduled occurrence has no admitted personal-resource snapshot'
        USING ERRCODE = '42501';
    END IF;
    DELETE FROM opengeni_private.personal_resource_delegation_capabilities
    WHERE backend_pid = pg_catalog.pg_backend_pid()
      AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
      AND capability_kind = 'resolve';
$new$),
      ('validate_scheduled_task_attempt_personal_resources()', 1, $old$    RAISE EXCEPTION 'scheduled occurrence personal-resource snapshot widened or changed'
      USING ERRCODE = '42501';
  END IF;
$old$, $new$    RAISE EXCEPTION 'scheduled occurrence personal-resource snapshot widened or changed'
      USING ERRCODE = '42501';
  END IF;
  DELETE FROM opengeni_private.personal_resource_delegation_capabilities
  WHERE backend_pid = pg_catalog.pg_backend_pid()
    AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
    AND capability_kind = 'resolve';
$new$),
      ('resolve_document_original_file(uuid,uuid,text,uuid)', 7, $old$'resolve'$old$, $new$'write'$new$),
      ('resolve_document_original_file(uuid,uuid,text,uuid)', 1, $old$.organization_memberships%ROWTYPE;
$old$, $new$.organization_memberships%ROWTYPE;
      original_file_claim uuid;
$new$),
      ('resolve_document_original_file(uuid,uuid,text,uuid)', 1, $old$      RETURN QUERY
      SELECT file_value.*
$old$, $new$      -- 2142: the file may be in the workspace the document came from, where
      -- the document access reads it but may not lock it.
      original_file_claim := opengeni_private.maintenance_claim_open('document_original');
      RETURN QUERY
      SELECT file_value.*
$new$),
      ('resolve_document_original_file(uuid,uuid,text,uuid)', 1, $old$          p_account_id, p_request_workspace_id, p_actor_id, file_value.id
        )
      FOR SHARE;
$old$, $new$          p_account_id, p_request_workspace_id, p_actor_id, file_value.id
        )
      FOR SHARE;
      DELETE FROM opengeni_private.maintenance_claim_capabilities claim
      WHERE claim.id = original_file_claim;
$new$),
      ('replay_applied_session_fork(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer)', 1, $old$  receipt_row session_command_receipts%ROWTYPE;
$old$, $new$  receipt_row session_command_receipts%ROWTYPE;
  every_session_claim uuid;
$new$),
      ('replay_applied_session_fork(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer)', 1, $old$  SELECT receipt.* INTO receipt_row FROM session_command_receipts receipt
$old$, $new$  -- 2142: the person's own receipt, also when the chat they forked has become
  -- private to somebody else since.
  every_session_claim := opengeni_private.maintenance_claim_open('workspace_sessions');
  SELECT receipt.* INTO receipt_row FROM session_command_receipts receipt
$new$),
      ('replay_applied_session_fork(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer)', 1, $old$  IF NOT FOUND OR receipt_row.result ->> 'status' <> 'applied' THEN RETURN; END IF;
$old$, $new$  DELETE FROM opengeni_private.maintenance_claim_capabilities claim
  WHERE claim.id = every_session_claim;
  IF receipt_row.id IS NULL OR receipt_row.result ->> 'status' <> 'applied' THEN RETURN; END IF;
$new$),
      ('opengeni_private.pause_private_scheduled_task(uuid,uuid,text,uuid)', 1, $old$      found_task boolean;
$old$, $new$      found_task boolean;
      every_session_claim uuid;
$new$),
      ('opengeni_private.pause_private_scheduled_task(uuid,uuid,text,uuid)', 1, $old$.acquire_session_tenancy_fence(w);
$old$, $new$.acquire_session_tenancy_fence(w);
      -- 2142: a schedule may post into a private chat, and its row can only be
      -- written while that chat is visible.
      every_session_claim := opengeni_private.maintenance_claim_open('workspace_sessions');
$new$),
      ('opengeni_private.pause_private_scheduled_task(uuid,uuid,text,uuid)', 1, $old$      RETURN found_task;
$old$, $new$      DELETE FROM opengeni_private.maintenance_claim_capabilities claim
      WHERE claim.id = every_session_claim;
      RETURN found_task;
$new$),
      ('capture_company_brain_turn_context_snapshot()', 1, $old$  calculated_hash text;
BEGIN
$old$, $new$  calculated_hash text;
  every_session_claim uuid;
BEGIN
  -- 2142: the root chat this snapshot names may be private to somebody else.
  every_session_claim := opengeni_private.maintenance_claim_open('workspace_sessions');
$new$),
      ('capture_company_brain_turn_context_snapshot()', 1, $old$    original_instruction_bytes, instructions_truncated, 'accepted_turn', calculated_hash
  );
$old$, $new$    original_instruction_bytes, instructions_truncated, 'accepted_turn', calculated_hash
  );
  DELETE FROM opengeni_private.maintenance_claim_capabilities claim
  WHERE claim.id = every_session_claim;
$new$),
      ('preference_registry_get_or_create_snapshot(uuid,uuid,uuid,uuid,uuid,integer)', 1, $old$      winner_id uuid;
$old$, $new$      winner_id uuid;
      every_session_claim uuid;
$new$),
      ('preference_registry_get_or_create_snapshot(uuid,uuid,uuid,uuid,uuid,integer)', 1, $old$      PERFORM set_config('opengeni.subject_id', authority_subject_id, true);
$old$, $new$      -- 2142: the chat may have become private to somebody else since this
      -- person's turn was accepted.
      every_session_claim := opengeni_private.maintenance_claim_open('workspace_sessions');
      PERFORM set_config('opengeni.subject_id', authority_subject_id, true);
$new$),
      ('preference_registry_get_or_create_snapshot(uuid,uuid,uuid,uuid,uuid,integer)', 1, $old$        WHERE snapshot.id = winner_id;
        RETURN;
$old$, $new$        WHERE snapshot.id = winner_id;
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim
        WHERE claim.id = every_session_claim;
        RETURN;
$new$),
      ('preference_registry_get_or_create_snapshot(uuid,uuid,uuid,uuid,uuid,integer)', 1, $old$      WHERE snapshot.id = winner_id;
    END
$old$, $new$      WHERE snapshot.id = winner_id;
      DELETE FROM opengeni_private.maintenance_claim_capabilities claim
      WHERE claim.id = every_session_claim;
    END
$new$)
    ) AS edits(signature, matches, old_text, new_text)
  LOOP
    -- Resolve in this deployment's own data schema: a dedicated-schema
    -- migration run also carries `public` on its search path.
    routine := pg_catalog.to_regprocedure(
      CASE WHEN edit.signature LIKE 'opengeni\_private.%' THEN edit.signature
        ELSE pg_catalog.quote_ident(pg_catalog.current_schema()) || '.' || edit.signature END
    );
    IF routine IS NULL THEN
      RAISE EXCEPTION '% is missing', edit.signature USING ERRCODE = '55000';
    END IF;
    definition := pg_catalog.pg_get_functiondef(routine);
    -- Already changed: running this file again changes nothing.
    CONTINUE WHEN pg_catalog.strpos(definition, edit.new_text) > 0;
    IF pg_catalog.length(definition)
      - pg_catalog.length(pg_catalog.replace(definition, edit.old_text, ''))
      <> pg_catalog.length(edit.old_text) * edit.matches
    THEN
      RAISE EXCEPTION '% is not the expected definition', edit.signature
        USING ERRCODE = '55000';
    END IF;
    EXECUTE pg_catalog.replace(definition, edit.old_text, edit.new_text);
  END LOOP;
END
$owner_routines$;

DO $replaced_routines$
BEGIN
  -- The connection a connected vault is linked through, and the vault, are read
  -- wherever they are kept. Whose they are is still decided by the conditions
  -- below: the caller's own connection, or an organization vault's.
  EXECUTE pg_catalog.format($definition$
CREATE OR REPLACE FUNCTION %1$I.provider_connection_home_workspace(p_connection uuid)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, %1$I, opengeni_private, pg_temp
AS $function$
DECLARE
  home_workspace uuid;
BEGIN
  INSERT INTO opengeni_private.vault_authority_capabilities (
    backend_pid, transaction_id, capability_kind
  ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'read')
  ON CONFLICT DO NOTHING;
  SELECT connection.workspace_id INTO home_workspace
  FROM %1$I.connections connection
  WHERE connection.id = p_connection
    AND connection.account_id = nullif(pg_catalog.current_setting('opengeni.account_id', true), '')::uuid
    AND connection.status <> 'revoked'
    AND (
      (connection.subject_id IS NOT NULL
        AND connection.subject_id = nullif(pg_catalog.current_setting('opengeni.subject_id', true), '')
        AND %1$I.vault_actor_membership(connection.account_id, connection.subject_id) IS NOT NULL)
      OR (connection.subject_id IS NULL AND EXISTS (
        SELECT 1 FROM %1$I.vaults vault
        WHERE vault.account_id = connection.account_id
          AND vault.owner_kind = 'organization'
          AND vault.provider_connection_id = connection.id))
    );
  DELETE FROM opengeni_private.vault_authority_capabilities
  WHERE backend_pid = pg_catalog.pg_backend_pid()
    AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
    AND capability_kind = 'read';
  RETURN home_workspace;
END
$function$;
$definition$, pg_catalog.current_schema());

  -- Who a document being indexed belongs to. A personal document is hidden from
  -- a worker that runs for no person, so its owner was never found.
  EXECUTE pg_catalog.format($definition$
CREATE OR REPLACE FUNCTION opengeni_private.resolve_document_index_authority(
  p_account_id uuid, p_workspace_id uuid, p_document_id uuid
) RETURNS TABLE(authority_kind text, authority_workspace_id uuid, authority_subject_id text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  IF p_account_id IS DISTINCT FROM opengeni_private.current_account_id()
    OR p_workspace_id IS DISTINCT FROM opengeni_private.current_workspace_id()
  THEN
    RAISE EXCEPTION 'document index authority lookup requires exact account/workspace RLS context'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO opengeni_private.personal_document_authority_capabilities (
    backend_pid, transaction_id, capability_kind
  ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'resolve')
  ON CONFLICT DO NOTHING;
  RETURN QUERY
  SELECT
    document.authority_kind,
    document.authority_workspace_id,
    document.authority_subject_id
  FROM %1$I.documents document
  WHERE document.account_id = p_account_id
    AND document.workspace_id = p_workspace_id
    AND document.id = p_document_id
  LIMIT 1;
  DELETE FROM opengeni_private.personal_document_authority_capabilities
  WHERE backend_pid = pg_catalog.pg_backend_pid()
    AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
    AND capability_kind = 'resolve';
END
$function$;
$definition$, pg_catalog.current_schema());

  -- The archive of a chat holds every person's snapshots, and is written
  -- without a tenant scope: the owner saw none of them and left them out.
  EXECUTE pg_catalog.format($definition$
CREATE OR REPLACE FUNCTION opengeni_private.session_archive_preference_snapshot_rows(
  p_workspace_id uuid, p_session_id uuid, p_after_id uuid, p_limit integer
) RETURNS TABLE(id uuid, row_json text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, %1$I, pg_temp
AS $function$
#variable_conflict use_column
DECLARE
  archive_claim uuid;
BEGIN
  archive_claim := opengeni_private.maintenance_claim_open('session_archive');
  RETURN QUERY
  SELECT P.id, pg_catalog.row_to_json(P)::text
  FROM %1$I.preference_registry_snapshots P
  WHERE P.workspace_id = p_workspace_id
    AND P.session_id = p_session_id
    AND (p_after_id IS NULL OR P.id > p_after_id)
    AND EXISTS (
      SELECT 1 FROM %1$I.sessions S
      WHERE S.workspace_id = p_workspace_id AND S.id = p_session_id
        AND S.content_archive_state = 'archiving')
  ORDER BY P.id
  LIMIT least(greatest(p_limit, 0), 1000);
  DELETE FROM opengeni_private.maintenance_claim_capabilities claim
  WHERE claim.id = archive_claim;
END
$function$;
$definition$, pg_catalog.current_schema());
END
$replaced_routines$;

-- The claim policy for the archive's read, last: CREATE POLICY holds ACCESS
-- EXCLUSIVE on this one table until the migration commits. Like the other claim
-- policies (1801 to 1844) it is for the owner alone, and only while its routine
-- holds the claim.
DO $archive_policy$
DECLARE
  target constant regclass := 'preference_registry_snapshots'::regclass;
  owner_role name;
  attempt integer;
BEGIN
  SELECT pg_catalog.pg_get_userbyid(routine.proowner) INTO STRICT owner_role
  FROM pg_catalog.pg_proc routine
  WHERE routine.oid = 'opengeni_private.maintenance_claim_active(text,text)'::regprocedure;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy existing
    WHERE existing.polrelid = target AND existing.polname = 'zz_maintenance_claim_select'
  ) THEN
    RETURN;
  END IF;
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
      EXECUTE pg_catalog.format(
        'CREATE POLICY zz_maintenance_claim_select ON %s FOR SELECT TO %I USING ((SELECT '
        'opengeni_private.maintenance_claim_active((CURRENT_USER)::text, %L::text)))',
        target, owner_role, pg_catalog.format(
          'select:%I.%I', pg_catalog.current_schema(), 'preference_registry_snapshots'));
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END
$archive_policy$;
