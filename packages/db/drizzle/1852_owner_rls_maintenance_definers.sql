-- deployment-mode: rolling
-- These SECURITY DEFINER routines read (and the claimers update) every
-- tenant's rows but opened no capability, so under an owner without BYPASSRLS
-- (the posture docs/deployment.md describes) FORCE ROW LEVEL SECURITY hid
-- every row from their owner. Production's owner bypasses row security, so
-- only such installs were affected:
--   resolve_slack_installation        every Slack event was refused (403)
--   resolve_slack_interaction_tenancy a Slack thread of a chat was not found
--   inspect_slack_installation_binding
--                                     a Slack team bound or quarantined in
--                                     another workspace looked free to
--                                     install there
--   sync_slack_installation_binding   (the connections trigger) the same
--                                     team could be installed in a second
--                                     workspace
--   list_idle_interaction_leases      a browser an agent was still waiting
--                                     with was released as idle
--   list_agent_held_browser_sessions  a browser an agent was using lost its
--                                     hold
--   resolve_device_enrollment_request,
--   resolve_pending_device_enrollment_by_user_code
--                                     no machine could finish enrolling
--   session_archive_candidates, session_archive_unfinished
--                                     no chat was archived or restored
--   session_content_compaction_candidates,
--   session_content_garbage_candidates_v1
--                                     chat content was never compacted or
--                                     collected
--   cold_sandboxes_of_archived_chats_v1
--                                     sandboxes of archived chats were kept
--   list_meterable_warm_leases        warm sandboxes were not metered
--   claim_expired_file_upload_cleanup expired uploads were never cleaned up
--   claim_retained_screenshot_maintenance
--                                     screenshots were never expired
--   claim_video_generation_operations video generations were never
--                                     reconciled (it also named the public
--                                     schema, so it failed in any other one)
--   claim_session_title_workflows     stuck chat titles were never retried
--   count_queued_turns, summarize_session_recovery_backlog
--                                     queue metrics reported nothing
--   credit_balance_by_account         a balance not yet totalled read 0
--
-- Each now opens a maintenance claim for its own operation through
-- maintenance_claim_open (1800) and removes it before returning. The
-- registry (1800) lists what each operation may read or update, and the
-- owner-only zz_maintenance_claim_ policies (1801-1848) and the restrictive
-- visibility tests (1849, 1850) admit exactly that while the claim is open.
-- maintenance_claim_open writes the claim only when row security applies to
-- the owner on a table the operation is granted (row_security_active, a
-- catalog check). Under an owner that bypasses row security (production's) it
-- writes nothing and assigns no transaction id, so each call stays read-only
-- and its results are unchanged. When written, an error rolls the claim back
-- with the (sub)transaction that wrote it, so no exception block is needed;
-- resolve_slack_interaction_tenancy, which already had one, removes it there
-- too. The claim admits only the transaction that wrote it, and the runtime
-- role cannot write one.
--
-- The SQL routines become PL/pgSQL, and the STABLE ones VOLATILE, to write and
-- remove the claim around the same query. Each query is otherwise unchanged
-- (#variable_conflict use_column keeps a column named like an output column
-- meaning the column, as in SQL). Their callers select them once per pass or
-- request, never in a read-only transaction: there, under an owner without
-- BYPASSRLS, the claim write fails (25006). Under such an owner the restrictive
-- session visibility policies still apply on top of the claim to a caller that
-- sets opengeni.subject_id; the operations that read chats hold the
-- visibility capability, as production's owner sees every chat.
--
-- Rolling: the previous release calls the same signatures and gets the same
-- rows. CREATE OR REPLACE keeps each owner, ACL and signature, so runtime
-- EXECUTE is unchanged. Each routine's search_path now lists pg_temp last, so
-- a caller's temporary table or view can never stand in for a table it names;
-- a routine that had none (it used its caller's path) gets this schema, which
-- every caller's path already resolved to, and the recovery backlog summary
-- and its wrapper pin the path they were created with FROM CURRENT. The video
-- claimer's now names this schema rather than public. CREATE OR
-- REPLACE FUNCTION takes no table lock; each attempt still waits at most
-- 300 ms for any lock and a busy catalog is retried after a short random
-- pause.

DO $migration$
DECLARE
  data_schema constant text := pg_catalog.quote_ident(current_schema());
  attempt integer;
BEGIN
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.resolve_slack_installation(p_team_id text)
 RETURNS TABLE(account_id uuid, workspace_id uuid, connection_id uuid, bot_id text, bot_user_id text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $body$
#variable_conflict use_column
DECLARE maintenance_claim uuid := opengeni_private.maintenance_claim_open('slack_installation');
BEGIN
  RETURN QUERY
      SELECT B.account_id, B.workspace_id, B.connection_id, B.bot_id, B.bot_user_id
      FROM {{schema}}.slack_installation_bindings B
      JOIN {{schema}}.connections C ON C.id = B.connection_id
      WHERE B.slack_team_id = p_team_id
        AND B.state = 'active'
        AND C.account_id = B.account_id
        AND C.workspace_id = B.workspace_id
        AND C.status = 'active'
        AND C.subject_id IS NULL
        AND C.provider_domain = 'slack.com'
        AND C.kind = 'app_install'
        AND C.verified_install_at IS NOT NULL
        AND C.verified_install_version = C.version
        AND C.metadata->>'credentialRole' = 'opengeni_slack_bot'
        AND C.metadata->>'slackTeamId' = B.slack_team_id
        AND C.metadata->>'botId' = B.bot_id
        AND C.metadata->>'botUserId' = B.bot_user_id
      LIMIT 1;
  IF maintenance_claim IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = maintenance_claim;
  END IF;
END
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.resolve_slack_interaction_tenancy(p_connection_id uuid, p_route_key text)
 RETURNS TABLE(account_id uuid, workspace_id uuid, interaction_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO '{{schema}}', 'pg_catalog', 'pg_temp'
AS $body$
    DECLARE maintenance_claim uuid;
    BEGIN
      IF p_connection_id IS NULL OR p_route_key IS NULL THEN
        RETURN;
      END IF;
      INSERT INTO opengeni_private.slack_routing_runtime_capabilities (
        backend_pid, transaction_id, capability_kind
      ) VALUES (
        pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'interaction_tenancy'
      ) ON CONFLICT DO NOTHING;
      maintenance_claim := opengeni_private.maintenance_claim_open('slack_interaction_routing');
      BEGIN
        RETURN QUERY
          SELECT I.account_id, I.workspace_id, I.id
          FROM slack_interactions I
          WHERE I.connection_id = p_connection_id
            AND I.route_key = p_route_key
          LIMIT 1;
        IF maintenance_claim IS NOT NULL THEN
          DELETE FROM opengeni_private.maintenance_claim_capabilities claim
          WHERE claim.id = maintenance_claim;
        END IF;
        DELETE FROM opengeni_private.slack_routing_runtime_capabilities
        WHERE backend_pid = pg_catalog.pg_backend_pid()
          AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND capability_kind = 'interaction_tenancy';
        RETURN;
      EXCEPTION WHEN OTHERS THEN
        IF maintenance_claim IS NOT NULL THEN
          DELETE FROM opengeni_private.maintenance_claim_capabilities claim
          WHERE claim.id = maintenance_claim;
        END IF;
        DELETE FROM opengeni_private.slack_routing_runtime_capabilities
        WHERE backend_pid = pg_catalog.pg_backend_pid()
          AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND capability_kind = 'interaction_tenancy';
        RAISE;
      END;
    END;
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.resolve_slack_interaction_tenancy(p_account_id uuid, p_connection_id uuid, p_route_key text)
 RETURNS TABLE(account_id uuid, workspace_id uuid, interaction_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO '{{schema}}', 'pg_catalog', 'pg_temp'
AS $body$
    DECLARE maintenance_claim uuid;
    BEGIN
      IF p_account_id IS NULL OR p_connection_id IS NULL OR p_route_key IS NULL THEN
        RETURN;
      END IF;
      INSERT INTO opengeni_private.slack_routing_runtime_capabilities (
        backend_pid, transaction_id, capability_kind
      ) VALUES (
        pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'interaction_tenancy'
      ) ON CONFLICT DO NOTHING;
      maintenance_claim := opengeni_private.maintenance_claim_open('slack_interaction_routing');
      BEGIN
        RETURN QUERY
          SELECT I.account_id, I.workspace_id, I.id
          FROM slack_interactions I
          WHERE I.account_id = p_account_id
            AND I.connection_id = p_connection_id
            AND I.route_key = p_route_key
          LIMIT 1;
        IF maintenance_claim IS NOT NULL THEN
          DELETE FROM opengeni_private.maintenance_claim_capabilities claim
          WHERE claim.id = maintenance_claim;
        END IF;
        DELETE FROM opengeni_private.slack_routing_runtime_capabilities
        WHERE backend_pid = pg_catalog.pg_backend_pid()
          AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND capability_kind = 'interaction_tenancy';
        RETURN;
      EXCEPTION WHEN OTHERS THEN
        IF maintenance_claim IS NOT NULL THEN
          DELETE FROM opengeni_private.maintenance_claim_capabilities claim
          WHERE claim.id = maintenance_claim;
        END IF;
        DELETE FROM opengeni_private.slack_routing_runtime_capabilities
        WHERE backend_pid = pg_catalog.pg_backend_pid()
          AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND capability_kind = 'interaction_tenancy';
        RAISE;
      END;
    END;
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.sync_slack_installation_binding()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $body$
    DECLARE
      existing_binding record;
      team_bound boolean;
      maintenance_claim uuid;
      team_id text := NEW.metadata->>'slackTeamId';
      team_name text := NEW.metadata->>'slackTeamName';
      bot_id_value text := NEW.metadata->>'botId';
      bot_user_id_value text := NEW.metadata->>'botUserId';
      is_verified_bot boolean :=
        NEW.subject_id IS NULL
        AND NEW.provider_domain = 'slack.com'
        AND NEW.kind = 'app_install'
        AND NEW.verified_install_at IS NOT NULL
        AND NEW.verified_install_version = NEW.version
        AND NEW.metadata->>'credentialRole' = 'opengeni_slack_bot';
    BEGIN
      SELECT * INTO existing_binding
      FROM {{schema}}.slack_installation_bindings B
      WHERE B.connection_id = NEW.id;

      -- Composite `IS NOT NULL` is false when any nullable field is null. Use
      -- the SELECT result flag so active bindings with a null quarantine reason
      -- still take the existing-binding path on reinstall and safe updates.
      IF FOUND THEN
        IF team_id IS DISTINCT FROM existing_binding.slack_team_id
          OR bot_id_value IS DISTINCT FROM existing_binding.bot_id
          OR bot_user_id_value IS DISTINCT FROM existing_binding.bot_user_id
          OR NEW.account_id IS DISTINCT FROM existing_binding.account_id
          OR NEW.workspace_id IS DISTINCT FROM existing_binding.workspace_id
        THEN
          RAISE EXCEPTION USING
            ERRCODE = 'P0001',
            MESSAGE = 'OPENGENI_SLACK_BINDING_CONFLICT: bound Slack identity and tenant are immutable';
        END IF;
        IF is_verified_bot AND NEW.status = 'active' THEN
          UPDATE {{schema}}.slack_installation_bindings B
          SET slack_team_name = team_name,
              bot_display_name = NEW.metadata->>'botDisplayName',
              version = B.version + 1,
              updated_by_subject_id = NEW.updated_by_subject_id,
              updated_at = now()
          WHERE B.id = existing_binding.id;
        END IF;
        RETURN NEW;
      END IF;

      IF NOT is_verified_bot OR NEW.status <> 'active' THEN
        RETURN NEW;
      END IF;
      IF octet_length(team_id) NOT BETWEEN 1 AND 64
        OR octet_length(team_name) NOT BETWEEN 1 AND 256
        OR octet_length(bot_id_value) NOT BETWEEN 1 AND 64
        OR octet_length(bot_user_id_value) NOT BETWEEN 1 AND 64
        OR COALESCE(NEW.metadata->>'botDisplayName' NOT IN (
          'Opengeni', 'Opengeni Staging', 'OpenGeni', 'OpenGeni Staging'
        ), true)
      THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = 'OPENGENI_SLACK_BINDING_CONFLICT: invalid verified Slack identity';
      END IF;

      PERFORM pg_advisory_xact_lock(hashtextextended('opengeni:slack-install:' || team_id, 0));
      -- A binding of this team in any tenant refuses the install, so the
      -- check sees every tenant's bindings.
      maintenance_claim := opengeni_private.maintenance_claim_open('slack_installation');
      team_bound := EXISTS (
        SELECT 1 FROM {{schema}}.slack_installation_bindings B
        WHERE B.slack_team_id = team_id
      );
      IF maintenance_claim IS NOT NULL THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim
        WHERE claim.id = maintenance_claim;
      END IF;
      IF team_bound THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = 'OPENGENI_SLACK_BINDING_CONFLICT: Slack team already bound or quarantined';
      END IF;

      INSERT INTO {{schema}}.slack_installation_bindings (
        account_id, workspace_id, connection_id, slack_team_id, slack_team_name,
        bot_id, bot_user_id, bot_display_name, state,
        created_by_subject_id, updated_by_subject_id
      ) VALUES (
        NEW.account_id, NEW.workspace_id, NEW.id, team_id, team_name,
        bot_id_value, bot_user_id_value, NEW.metadata->>'botDisplayName', 'active',
        NEW.created_by_subject_id, NEW.updated_by_subject_id
      );
      RETURN NEW;
    END
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.list_idle_interaction_leases(p_limit integer, p_idle_ms bigint)
 RETURNS TABLE(account_id uuid, workspace_id uuid, sandbox_group_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $body$
    DECLARE inventory_id uuid; idle_before timestamptz; maintenance_claim uuid;
    BEGIN
      IF p_limit < 1 OR p_limit > 100 THEN RAISE EXCEPTION 'invalid idle interaction batch'; END IF;
      IF p_idle_ms IS NULL OR p_idle_ms < 60000 THEN RAISE EXCEPTION 'invalid idle window'; END IF;
      idle_before := now() - p_idle_ms * interval '1 millisecond';
      inventory_id := opengeni_private.open_session_tenancy_fence_inventory({{schema}}.session_tenancy_fence_target_schema());
      -- The fence admits the leases, holders and interactions; the claim
      -- admits the browser associations of waiting chats.
      maintenance_claim := opengeni_private.maintenance_claim_open('browser_holds');
      RETURN QUERY SELECT lease.account_id, lease.workspace_id, lease.sandbox_group_id
      FROM {{schema}}.sandbox_leases lease
      WHERE lease.backend = 'modal' AND lease.liveness = 'warm' AND lease.instance_id IS NOT NULL
        AND lease.rotation_requested_at IS NULL AND lease.archive_capture_id IS NULL
        AND lease.unobservable_command_drain_ids IS NULL
        AND (lease.reaper_hold_until IS NULL OR lease.reaper_hold_until <= now())
        AND lease.holders_changed_at < idle_before
        AND EXISTS (SELECT 1 FROM {{schema}}.sandbox_lease_holders holder
          WHERE holder.lease_id = lease.id AND holder.kind = 'interaction')
        AND NOT EXISTS (SELECT 1 FROM {{schema}}.sandbox_lease_holders holder
          WHERE holder.lease_id = lease.id AND holder.kind NOT IN ('interaction', 'process'))
        AND NOT EXISTS (
          SELECT 1 FROM {{schema}}.sandbox_lease_holders holder
          LEFT JOIN {{schema}}.browser_sessions browser
            ON holder.holder_id LIKE 'browser-session:%'
            AND browser.id = CASE WHEN holder.holder_id ~ '^browser-session:[0-9a-f-]{36}$'
              THEN substr(holder.holder_id, 17)::uuid END
            AND browser.account_id = holder.account_id AND browser.workspace_id = holder.workspace_id
          LEFT JOIN {{schema}}.computer_sessions computer
            ON holder.holder_id LIKE 'computer-session:%'
            AND computer.id = CASE WHEN holder.holder_id ~ '^computer-session:[0-9a-f-]{36}$'
              THEN substr(holder.holder_id, 18)::uuid END
            AND computer.account_id = holder.account_id AND computer.workspace_id = holder.workspace_id
          WHERE holder.lease_id = lease.id AND holder.kind = 'interaction'
            AND (greatest(holder.last_heartbeat_at, browser.last_used_at,
                browser.controller_heartbeat_at, computer.last_used_at,
                computer.controller_heartbeat_at) >= idle_before
              OR EXISTS (SELECT 1 FROM {{schema}}.interaction_operations operation
                WHERE operation.workspace_id = holder.workspace_id
                  AND operation.state IN ('prepared', 'dispatched')
                  AND ((operation.resource_kind = 'browser_session' AND operation.resource_id = browser.id)
                    OR (operation.resource_kind = 'computer_session'
                      AND operation.resource_id = computer.id)))
              -- A working or waiting agent session keeps its browser (60
              -- minutes is BROWSER_WAIT_HOLD_MAX_MS).
              OR EXISTS (SELECT 1 FROM {{schema}}.browser_session_associations association
                JOIN {{schema}}.sessions waiting ON waiting.id = association.session_id
                  AND waiting.workspace_id = association.workspace_id
                WHERE association.workspace_id = browser.workspace_id
                  AND association.browser_session_id = browser.id
                  AND association.relationship IN ('created', 'using')
                  AND (waiting.status IN ('queued', 'running', 'requires_action', 'recovering',
                      'waiting_capacity')
                    OR waiting.input_wait_until > now())
                  AND browser.last_used_at > now() - interval '60 minutes'))
        )
      ORDER BY lease.holders_changed_at, lease.id LIMIT p_limit;
      IF maintenance_claim IS NOT NULL THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim
        WHERE claim.id = maintenance_claim;
      END IF;
      PERFORM opengeni_private.close_session_tenancy_fence_inventory(inventory_id);
    EXCEPTION WHEN OTHERS THEN
      PERFORM opengeni_private.close_session_tenancy_fence_inventory(inventory_id);
      RAISE;
    END
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.inspect_slack_installation_binding(p_team_id text, p_bot_id text, p_bot_user_id text)
 RETURNS TABLE(outcome text, connection_id uuid, connection_version integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $body$
    DECLARE
      context_account_id uuid := NULLIF(current_setting('opengeni.account_id', true), '')::uuid;
      context_workspace_id uuid := NULLIF(current_setting('opengeni.workspace_id', true), '')::uuid;
      active_binding record;
      quarantined boolean;
      maintenance_claim uuid;
    BEGIN
      IF context_account_id IS NULL OR context_workspace_id IS NULL THEN
        RAISE EXCEPTION 'Slack installation binding inspection requires tenant context';
      END IF;
      IF octet_length(p_team_id) NOT BETWEEN 1 AND 64
        OR octet_length(p_bot_id) NOT BETWEEN 1 AND 64
        OR octet_length(p_bot_user_id) NOT BETWEEN 1 AND 64
      THEN
        RAISE EXCEPTION 'invalid Slack installation principal';
      END IF;

      PERFORM pg_advisory_xact_lock(hashtextextended('opengeni:slack-install:' || p_team_id, 0));

      -- Another tenant's binding decides the outcome, so both reads see
      -- every tenant's bindings.
      maintenance_claim := opengeni_private.maintenance_claim_open('slack_installation');
      quarantined := EXISTS (
        SELECT 1 FROM {{schema}}.slack_installation_bindings B
        WHERE B.slack_team_id = p_team_id AND B.state = 'quarantined'
      );

      SELECT B.*, C.version AS current_connection_version
      INTO active_binding
      FROM {{schema}}.slack_installation_bindings B
      JOIN {{schema}}.connections C ON C.id = B.connection_id
      WHERE B.slack_team_id = p_team_id AND B.state = 'active';
      IF maintenance_claim IS NOT NULL THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim
        WHERE claim.id = maintenance_claim;
      END IF;
      IF quarantined THEN
        RETURN QUERY SELECT 'legacy_quarantine'::text, NULL::uuid, NULL::integer;
        RETURN;
      END IF;

      IF active_binding IS NULL THEN
        RETURN QUERY SELECT 'available'::text, NULL::uuid, NULL::integer;
      ELSIF active_binding.account_id IS DISTINCT FROM context_account_id
        OR active_binding.workspace_id IS DISTINCT FROM context_workspace_id
      THEN
        RETURN QUERY SELECT 'conflicting_workspace'::text, NULL::uuid, NULL::integer;
      ELSIF active_binding.bot_id IS DISTINCT FROM p_bot_id
        OR active_binding.bot_user_id IS DISTINCT FROM p_bot_user_id
      THEN
        RETURN QUERY SELECT 'conflicting_principal'::text, NULL::uuid, NULL::integer;
      ELSE
        RETURN QUERY SELECT
          'same_binding'::text,
          active_binding.connection_id,
          active_binding.current_connection_version;
      END IF;
    END
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.resolve_device_enrollment_request(p_device_code text)
 RETURNS TABLE(account_id uuid, workspace_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $body$
#variable_conflict use_column
DECLARE maintenance_claim uuid := opengeni_private.maintenance_claim_open('device_enrollment');
BEGIN
  RETURN QUERY
  SELECT d.account_id, d.workspace_id
  FROM device_enrollment_requests d
  WHERE d.device_code = p_device_code
  LIMIT 1;
  IF maintenance_claim IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = maintenance_claim;
  END IF;
END
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.resolve_pending_device_enrollment_by_user_code(p_user_code text)
 RETURNS TABLE(account_id uuid, workspace_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $body$
#variable_conflict use_column
DECLARE maintenance_claim uuid := opengeni_private.maintenance_claim_open('device_enrollment');
BEGIN
  RETURN QUERY
  SELECT d.account_id, d.workspace_id
  FROM device_enrollment_requests d
  WHERE d.user_code = p_user_code
    AND d.status = 'pending'
  LIMIT 1;
  IF maintenance_claim IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = maintenance_claim;
  END IF;
END
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.session_archive_candidates(p_idle_seconds bigint, p_limit integer, p_session_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(account_id uuid, workspace_id uuid, session_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $body$
#variable_conflict use_column
DECLARE maintenance_claim uuid := opengeni_private.maintenance_claim_open('session_archive');
BEGIN
  RETURN QUERY
  WITH params AS (
    SELECT clock_timestamp() - make_interval(secs => greatest(p_idle_seconds, 3600)) AS cutoff,
      clock_timestamp() - interval '13 seconds' AS requested_before
  )
  SELECT S.account_id, S.workspace_id, S.id
  FROM sessions S, params P
  WHERE S.content_archive_state IS NULL
    AND (p_session_id IS NULL OR S.id = p_session_id)
    AND NOT S.keep_live
    AND S.imported_archive_import_id IS NULL
    AND (S.archived_at IS NOT NULL OR S.content_restore_requested_at IS NULL
      OR S.content_restore_requested_at < P.cutoff)
    AND (S.archived_at < P.requested_before OR S.created_at < P.cutoff)
    AND ((p_session_id IS NULL AND S.archived_at < P.requested_before) OR (
    S.status IN ('idle', 'failed', 'cancelled')
    AND S.active_turn_id IS NULL
    AND S.input_wait_until IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM session_turns T
      WHERE T.workspace_id = S.workspace_id AND T.session_id = S.id
        AND (T.status IN ('queued', 'running', 'requires_action', 'recovering', 'waiting_capacity')
          OR (S.archived_at IS NULL AND greatest(T.created_at, T.updated_at) >= P.cutoff)))
    AND NOT EXISTS (
      SELECT 1 FROM session_human_input_requests H
      WHERE H.workspace_id = S.workspace_id AND H.session_id = S.id AND H.status = 'pending')
    AND NOT EXISTS (
      SELECT 1 FROM session_goals G
      WHERE G.workspace_id = S.workspace_id AND G.session_id = S.id AND G.status = 'active')
    AND NOT EXISTS (
      SELECT 1 FROM session_system_updates U
      WHERE U.workspace_id = S.workspace_id AND U.session_id = S.id AND U.state = 'pending'
        AND (U.kind <> 'background_command_result' OR S.archived_at IS NOT NULL))
    AND NOT EXISTS (
      SELECT 1 FROM session_system_update_outbox O
      WHERE O.workspace_id = S.workspace_id AND O.target_session_id = S.id
        AND O.status = 'pending')
    AND NOT EXISTS (
      SELECT 1 FROM session_background_commands B
      WHERE B.workspace_id = S.workspace_id AND B.session_id = S.id
        AND B.state IN ('running', 'stopping'))
    AND NOT EXISTS (
      SELECT 1 FROM sessions C
      WHERE C.workspace_id = S.workspace_id AND C.parent_session_id = S.id
        AND C.content_archive_state IS NULL
        AND (C.status NOT IN ('idle', 'failed', 'cancelled')
          OR (S.archived_at IS NULL AND (
            C.created_at >= P.cutoff
            OR EXISTS (
              SELECT 1 FROM session_turns CT
              WHERE CT.workspace_id = C.workspace_id AND CT.session_id = C.id
                AND greatest(CT.created_at, CT.updated_at) >= P.cutoff)))))))
    AND NOT EXISTS (
      SELECT 1 FROM scheduled_tasks K
      WHERE K.workspace_id = S.workspace_id AND K.reusable_session_id = S.id
        AND K.deleted_at IS NULL)
    AND NOT EXISTS (
      SELECT 1 FROM site_auth_connections A
      WHERE A.workspace_id = S.workspace_id AND A.maintenance_session_id = S.id)
  ORDER BY S.archived_at IS NULL, S.archived_at, S.created_at, S.id
  LIMIT least(greatest(p_limit, 0), 100);
  IF maintenance_claim IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = maintenance_claim;
  END IF;
END
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.session_archive_unfinished(p_stale_seconds bigint, p_limit integer)
 RETURNS TABLE(account_id uuid, workspace_id uuid, session_id uuid, state text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $body$
#variable_conflict use_column
DECLARE maintenance_claim uuid := opengeni_private.maintenance_claim_open('session_archive');
BEGIN
  RETURN QUERY
  SELECT S.account_id, S.workspace_id, S.id,
    CASE WHEN S.content_archive_state = 'archived' AND S.content_restore_requested_at IS NOT NULL
      THEN 'restoring' ELSE S.content_archive_state END
  FROM sessions S
  WHERE (S.content_archive_state = 'archiving'
      AND S.content_archive_started_at
        < clock_timestamp() - make_interval(secs => greatest(p_stale_seconds, 300)))
    OR (S.content_archive_state = 'archived' AND S.content_restore_requested_at IS NULL
      AND S.content_archive_purged_at IS NULL)
    OR (S.content_archive_state = 'archived'
      AND S.content_restore_requested_at < clock_timestamp() - interval '5 minutes')
  ORDER BY S.content_archive_started_at, S.id
  LIMIT least(greatest(p_limit, 0), 100);
  IF maintenance_claim IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = maintenance_claim;
  END IF;
END
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.list_meterable_warm_leases()
 RETURNS TABLE(account_id uuid, workspace_id uuid, sandbox_group_id uuid, lease_epoch integer, backend text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $body$
#variable_conflict use_column
DECLARE maintenance_claim uuid := opengeni_private.maintenance_claim_open('warm_lease_metering');
BEGIN
  RETURN QUERY
  SELECT L.account_id, L.workspace_id, L.sandbox_group_id, L.lease_epoch, L.backend
  FROM sandbox_leases L
  WHERE L.liveness = 'warm' AND L.turn_holders = 0;
  IF maintenance_claim IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = maintenance_claim;
  END IF;
END
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.claim_expired_file_upload_cleanup(p_grace_ms bigint, p_claim_timeout_ms bigint, p_limit integer)
 RETURNS TABLE(upload_id uuid, account_id uuid, workspace_id uuid, file_id uuid, object_key text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $body$
#variable_conflict use_column
DECLARE maintenance_claim uuid := opengeni_private.maintenance_claim_open('file_upload_cleanup');
BEGIN
  RETURN QUERY
  WITH candidates AS (
    SELECT U.id
    FROM file_uploads U
    WHERE
      (
        U.status = 'pending'
        AND U.expires_at <= clock_timestamp() - (
          greatest(p_grace_ms, 0)::double precision * interval '1 millisecond'
        )
      )
      OR
      (
        U.status = 'cleanup_pending'
        AND U.updated_at <= clock_timestamp() - (
          greatest(p_claim_timeout_ms, 0)::double precision * interval '1 millisecond'
        )
      )
    ORDER BY U.expires_at, U.id
    -- Defense in depth: the worker asks for 100, but the privileged function
    -- itself stays bounded even if an application caller passes a huge limit.
    LIMIT least(greatest(p_limit, 0), 1000)
    FOR UPDATE SKIP LOCKED
  ), claimed AS (
    UPDATE file_uploads U
    SET status = 'cleanup_pending', updated_at = clock_timestamp()
    FROM candidates C
    WHERE U.id = C.id
    RETURNING U.id, U.account_id, U.workspace_id, U.file_id
  ), failed_files AS (
    UPDATE files F
    SET status = 'failed', updated_at = clock_timestamp()
    FROM claimed C
    WHERE F.id = C.file_id AND F.workspace_id = C.workspace_id
    RETURNING F.id, F.object_key
  )
  SELECT C.id, C.account_id, C.workspace_id, C.file_id, F.object_key
  FROM claimed C
  JOIN failed_files F ON F.id = C.file_id;
  IF maintenance_claim IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = maintenance_claim;
  END IF;
END
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.session_content_compaction_candidates(p_kind text, p_after_attempt_id uuid, p_limit integer)
 RETURNS TABLE(attempt_id uuid, account_id uuid, workspace_id uuid, session_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $body$
DECLARE maintenance_claim uuid := opengeni_private.maintenance_claim_open('session_content');
BEGIN
  IF p_kind = 'tool_catalog' THEN
    RETURN QUERY
      SELECT C.attempt_id, C.account_id, C.workspace_id, C.session_id
      FROM session_attempt_tool_catalogs C
      WHERE C.content_refs IS NULL
        AND (p_after_attempt_id IS NULL OR C.attempt_id > p_after_attempt_id)
      ORDER BY C.attempt_id
      LIMIT least(greatest(p_limit, 0), 1000);
  ELSIF p_kind = 'model_context_snapshot' THEN
    RETURN QUERY
      SELECT S.attempt_id, S.account_id, S.workspace_id, S.session_id
      FROM session_attempt_model_context_snapshots S
      WHERE S.content_refs IS NULL
        AND (p_after_attempt_id IS NULL OR S.attempt_id > p_after_attempt_id)
      ORDER BY S.attempt_id
      LIMIT least(greatest(p_limit, 0), 1000);
  ELSE
    RAISE EXCEPTION 'unknown session content kind' USING ERRCODE = '22023';
  END IF;
  IF maintenance_claim IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = maintenance_claim;
  END IF;
END;
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.session_content_garbage_candidates_v1(p_limit integer)
 RETURNS TABLE(account_id uuid, workspace_id uuid, session_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $body$
#variable_conflict use_column
DECLARE maintenance_claim uuid := opengeni_private.maintenance_claim_open('session_content');
BEGIN
  RETURN QUERY
      SELECT live.account_id, live.workspace_id, live.id
      FROM (
        SELECT snapshot_row.workspace_id, snapshot_row.session_id,
          max(snapshot_row.captured_at) AS last_capture
        FROM session_attempt_model_context_snapshots snapshot_row
        WHERE snapshot_row.content_refs IS NOT NULL
        GROUP BY snapshot_row.workspace_id, snapshot_row.session_id
      ) changed
      JOIN sessions live
        ON live.workspace_id = changed.workspace_id AND live.id = changed.session_id
        AND live.content_archive_state IS NULL
      LEFT JOIN opengeni_private.session_content_collections collection
        ON collection.data_schema = '{{schema}}' AND collection.session_id = changed.session_id
      -- A session is revisited at most every ten minutes, and only when a
      -- snapshot changed after the point it is collected to.
      WHERE collection.session_id IS NULL
        OR (changed.last_capture > collection.collected_before
          AND collection.collected_before < pg_catalog.now() - interval '20 minutes')
      ORDER BY collection.collected_before NULLS FIRST, changed.session_id
      LIMIT least(greatest(p_limit, 0), 1000);
  IF maintenance_claim IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = maintenance_claim;
  END IF;
END
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.claim_video_generation_operations(p_owner text, p_lease_seconds integer, p_limit integer)
 RETURNS TABLE(operation_id uuid, account_id uuid, workspace_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'opengeni_private', 'pg_temp'
AS $body$
DECLARE maintenance_claim uuid;
BEGIN
  IF p_owner IS NULL OR length(btrim(p_owner)) NOT BETWEEN 1 AND 256
    OR p_lease_seconds NOT BETWEEN 5 AND 600
    OR p_limit NOT BETWEEN 1 AND 100
  THEN
    RAISE EXCEPTION 'invalid video generation claim request';
  END IF;
  maintenance_claim := opengeni_private.maintenance_claim_open('video_generation');
  RETURN QUERY
  WITH candidates AS (
    SELECT operation.id
    FROM {{schema}}.video_generation_operations AS operation
    WHERE (
        (
          operation.status IN ('accepted','submission_uncertain','provider_started','retaining')
          AND coalesce(operation.next_reconcile_at, operation.updated_at) <= clock_timestamp()
        )
        OR (
          operation.status IN (
            'completed','provider_failed','cancelled_before_submit','outcome_unknown','retention_failed'
          )
          AND (
            operation.terminal_update_state IN ('pending','leased')
            OR EXISTS (
              SELECT 1
              FROM {{schema}}.video_generation_references AS reference
              WHERE reference.operation_id = operation.id
                AND reference.staging_object_key IS NOT NULL
                AND reference.cleaned_at IS NULL
                AND coalesce(reference.cleanup_after, operation.recovery_deadline_at)
                  <= clock_timestamp()
            )
          )
        )
      )
      AND (
        operation.reconcile_lease_expires_at IS NULL
        OR operation.reconcile_lease_expires_at <= clock_timestamp()
      )
    ORDER BY coalesce(operation.next_reconcile_at, operation.updated_at), operation.id
    FOR UPDATE SKIP LOCKED
    LIMIT p_limit
  ), claimed AS (
    UPDATE {{schema}}.video_generation_operations AS operation
    SET reconcile_lease_owner = p_owner,
        reconcile_lease_expires_at = clock_timestamp() + make_interval(secs => p_lease_seconds),
        reconcile_revision = operation.reconcile_revision + 1,
        updated_at = clock_timestamp()
    FROM candidates
    WHERE operation.id = candidates.id
    RETURNING operation.id, operation.account_id, operation.workspace_id
  )
  SELECT claimed.id, claimed.account_id, claimed.workspace_id FROM claimed;
  IF maintenance_claim IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = maintenance_claim;
  END IF;
END;
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.claim_session_title_workflows(p_limit integer)
 RETURNS TABLE(operation_id uuid, account_id uuid, workspace_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'opengeni_private', 'pg_temp'
AS $body$
    DECLARE maintenance_claim uuid;
    BEGIN
      IF p_limit NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'invalid title recovery batch'; END IF;
      maintenance_claim := opengeni_private.maintenance_claim_open('title_workflows');
      RETURN QUERY WITH candidates AS (
        SELECT title.id FROM session_title_operations title
        WHERE title.state IN ('pending', 'dispatching', 'responded')
          AND title.workflow_retry_at <= clock_timestamp()
        ORDER BY title.workflow_retry_at, title.id
        FOR UPDATE SKIP LOCKED LIMIT p_limit
      ), claimed AS (
        UPDATE session_title_operations title SET workflow_retry_at = clock_timestamp() + interval '2 minutes'
        FROM candidates WHERE title.id = candidates.id
        RETURNING title.id, title.account_id, title.workspace_id
      ) SELECT claimed.id, claimed.account_id, claimed.workspace_id FROM claimed;
      IF maintenance_claim IS NOT NULL THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim
        WHERE claim.id = maintenance_claim;
      END IF;
    END
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.count_queued_turns()
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $body$
#variable_conflict use_column
DECLARE maintenance_claim uuid := opengeni_private.maintenance_claim_open('queue_metrics');
  result bigint;
BEGIN
  result := (SELECT count(*)::bigint
  FROM session_turns
  WHERE status = 'queued');
  IF maintenance_claim IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = maintenance_claim;
  END IF;
  RETURN result;
END
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.summarize_session_recovery_backlog()
 RETURNS TABLE(state text, count bigint, scheduled bigint, oldest_overdue_seconds double precision)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'opengeni_private', 'pg_temp'
AS $body$
#variable_conflict use_column
DECLARE maintenance_claim uuid := opengeni_private.maintenance_claim_open('queue_metrics');
BEGIN
  RETURN QUERY
  WITH RECURSIVE recovery_states(state) AS (
    VALUES ('quiescence_missing'::text), ('projection_stale'::text)
  ), recovering AS (
    SELECT
      session.workspace_id,
      session.id AS session_id,
      attempt.quiesced_at,
      coalesce(attempt.closed_at, attempt.updated_at) AS closed_at,
      coalesce(recovery_delay.delay_ms, 0) AS delay_ms
    FROM sessions session
    JOIN session_turns turn
      ON turn.workspace_id = session.workspace_id
     AND turn.session_id = session.id
     AND turn.id = session.active_turn_id
    JOIN LATERAL (
      SELECT
        candidate.id,
        candidate.state,
        candidate.outcome,
        candidate.quiesced_at,
        candidate.closed_at,
        candidate.updated_at
      FROM session_turn_attempts candidate
      WHERE candidate.workspace_id = turn.workspace_id
        AND candidate.session_id = turn.session_id
        AND candidate.turn_id = turn.id
      ORDER BY candidate.execution_generation DESC, candidate.updated_at DESC, candidate.id DESC
      LIMIT 1
    ) attempt ON true
    LEFT JOIN LATERAL (
      -- Only the numeric pacing scalar is read. The nested CASE guarantees the
      -- cast sees a JSON number; the bound keeps a malformed value from
      -- overflowing the interval arithmetic below. A non-null result (even 0)
      -- also proves the recovery request exists.
      SELECT CASE
        WHEN jsonb_typeof(event.payload -> 'continueDelayMs') = 'number'
        THEN greatest(
          0::numeric,
          least((event.payload ->> 'continueDelayMs')::numeric, 1000000000000::numeric)
        )
        ELSE 0::numeric
      END AS delay_ms
      FROM session_events event
      WHERE event.workspace_id = session.workspace_id
        AND event.session_id = session.id
        AND event.turn_id = turn.id
        AND event.turn_attempt_id = attempt.id
        AND event.type = 'turn.recovery.requested'
      ORDER BY event.sequence DESC
      LIMIT 1
    ) recovery_delay ON true
    WHERE session.status = 'recovering'
      AND turn.status = 'recovering'
      AND turn.active_attempt_id IS NULL
      AND attempt.state = 'closed'
      AND attempt.outcome = 'interrupted_recoverable'
      AND (
        EXISTS (
          SELECT 1
          FROM session_attempt_interruptions interruption
          WHERE interruption.workspace_id = session.workspace_id
            AND interruption.session_id = session.id
            AND interruption.attempt_id = attempt.id
            AND interruption.state IN ('settled', 'rejected_stale')
        )
        OR recovery_delay.delay_ms IS NOT NULL
      )
  ), ancestry AS (
    -- Walk only projection candidates; the bound and cycle guard match the
    -- canonical effective-control algebra (packages/db/src/session-control.ts).
    SELECT
      candidate.session_id AS candidate_session_id,
      session_row.workspace_id,
      session_row.parent_session_id,
      session_row.direct_control_state,
      session_row.direct_pause_revision,
      session_row.subtree_run_override_revision,
      0::integer AS depth,
      ARRAY[session_row.id]::uuid[] AS path,
      false AS cycle
    FROM recovering candidate
    JOIN sessions session_row
      ON session_row.workspace_id = candidate.workspace_id
     AND session_row.id = candidate.session_id
    WHERE candidate.quiesced_at IS NOT NULL
    UNION ALL
    SELECT
      child.candidate_session_id,
      parent.workspace_id,
      parent.parent_session_id,
      parent.direct_control_state,
      parent.direct_pause_revision,
      parent.subtree_run_override_revision,
      child.depth + 1,
      child.path || parent.id,
      parent.id = ANY(child.path)
    FROM ancestry child
    JOIN sessions parent
      ON parent.workspace_id = child.workspace_id
     AND parent.id = child.parent_session_id
    WHERE child.parent_session_id IS NOT NULL
      AND NOT child.cycle
      AND child.depth < 10000
  ), effectively_paused AS (
    SELECT candidate.session_id
    FROM recovering candidate
    WHERE candidate.quiesced_at IS NOT NULL
      AND (
        -- A session pause is defeated only by a strictly newer override on a
        -- strictly deeper (descendant-side) path row.
        EXISTS (
          SELECT 1
          FROM ancestry pause
          WHERE pause.candidate_session_id = candidate.session_id
            AND NOT pause.cycle
            AND pause.direct_control_state = 'paused'
            AND pause.direct_pause_revision IS NOT NULL
            AND NOT EXISTS (
              SELECT 1
              FROM ancestry override_row
              WHERE override_row.candidate_session_id = candidate.session_id
                AND override_row.depth < pause.depth
                AND override_row.subtree_run_override_revision > pause.direct_pause_revision
            )
        )
        -- A workspace pause is defeated by any newer override on the path.
        OR EXISTS (
          SELECT 1
          FROM workspace_inference_controls control_row
          WHERE control_row.workspace_id = candidate.workspace_id
            AND control_row.workspace_state = 'paused'
            AND NOT EXISTS (
              SELECT 1
              FROM ancestry override_row
              WHERE override_row.candidate_session_id = candidate.session_id
                AND control_row.workspace_pause_revision IS NOT NULL
                AND override_row.subtree_run_override_revision
                  > control_row.workspace_pause_revision
            )
        )
      )
  ), candidates AS (
    SELECT
      due.state,
      due.due_at
    FROM recovering candidate
    CROSS JOIN LATERAL (
      SELECT
        CASE
          WHEN candidate.quiesced_at IS NULL THEN 'quiescence_missing'::text
          ELSE 'projection_stale'::text
        END AS state,
        CASE
          WHEN candidate.quiesced_at IS NULL THEN candidate.closed_at
          ELSE candidate.closed_at + candidate.delay_ms::double precision * interval '1 millisecond'
        END AS due_at
    ) due
    WHERE candidate.quiesced_at IS NULL
      OR NOT EXISTS (
        SELECT 1
        FROM effectively_paused paused
        WHERE paused.session_id = candidate.session_id
      )
  )
  SELECT
    recovery_states.state,
    count(candidates.state)::bigint,
    count(candidates.state) FILTER (WHERE candidates.due_at > now())::bigint,
    coalesce(
      max(extract(epoch FROM now() - candidates.due_at)) FILTER (WHERE candidates.due_at <= now()),
      0
    )::double precision
  FROM recovery_states
  LEFT JOIN candidates USING (state)
  GROUP BY recovery_states.state
  ORDER BY recovery_states.state;
  IF maintenance_claim IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = maintenance_claim;
  END IF;
END
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.claim_retained_screenshot_maintenance(p_pending_grace_ms bigint, p_claim_timeout_ms bigint, p_limit integer)
 RETURNS TABLE(action text, claim_id uuid, artifact_id uuid, account_id uuid, workspace_id uuid, session_id uuid, object_key text, media_type text, size_bytes bigint, sha256 text, width integer, height integer, retention_expires_at timestamp with time zone, cleanup_reason text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $body$
#variable_conflict use_column
DECLARE maintenance_claim uuid := opengeni_private.maintenance_claim_open('screenshot_maintenance');
BEGIN
  RETURN QUERY
      WITH candidates AS (
        SELECT
          A.artifact_id,
          gen_random_uuid() AS claim_id,
          CASE
            WHEN A.status IN ('pending', 'reconciling') THEN 'reconcile'
            ELSE 'delete'
          END AS action,
          CASE
            WHEN A.status = 'ready' THEN 'expired'
            WHEN A.status IN ('cleanup_queued', 'cleanup_pending')
              THEN coalesce(A.cleanup_reason, 'orphaned')
            ELSE NULL
          END AS cleanup_reason
        FROM {{schema}}.retained_screenshot_artifacts A
        WHERE
          (A.status = 'ready' AND A.retention_expires_at <= clock_timestamp())
          OR A.status = 'cleanup_queued'
          OR (
            A.status = 'pending'
            AND A.updated_at <= clock_timestamp() - (
              greatest(p_pending_grace_ms, 0)::double precision * interval '1 millisecond'
            )
          )
          OR (
            A.status IN ('reconciling', 'cleanup_pending')
            AND A.maintenance_claimed_at <= clock_timestamp() - (
              greatest(p_claim_timeout_ms, 0)::double precision * interval '1 millisecond'
            )
          )
        ORDER BY A.maintenance_claimed_at NULLS FIRST, A.retention_expires_at, A.artifact_id
        LIMIT least(greatest(p_limit, 0), 1000)
        FOR UPDATE SKIP LOCKED
      ), claimed AS (
        UPDATE {{schema}}.retained_screenshot_artifacts A
        SET
          status = CASE WHEN C.action = 'reconcile' THEN 'reconciling' ELSE 'cleanup_pending' END,
          cleanup_reason = C.cleanup_reason,
          maintenance_claim_id = C.claim_id,
          maintenance_claimed_at = clock_timestamp(),
          updated_at = clock_timestamp()
        FROM candidates C
        WHERE A.artifact_id = C.artifact_id
        RETURNING A.*, C.action, C.claim_id
      )
      SELECT C.action, C.claim_id, C.artifact_id, C.account_id, C.workspace_id, C.session_id,
        F.object_key, C.media_type, C.size_bytes, C.sha256, C.width, C.height,
        C.retention_expires_at, C.cleanup_reason
      FROM claimed C
      JOIN {{schema}}.files F
        ON F.workspace_id = C.workspace_id
       AND F.id = C.artifact_id;
  IF maintenance_claim IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = maintenance_claim;
  END IF;
END
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.credit_balance_by_account()
 RETURNS TABLE(account_id uuid, balance_micros bigint)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $body$
#variable_conflict use_column
DECLARE maintenance_claim uuid := opengeni_private.maintenance_claim_open('credit_balances');
BEGIN
  RETURN QUERY
      SELECT total.account_id,
        CASE WHEN total.ready THEN total.balance_micros
          ELSE (SELECT coalesce(sum(entry.amount_micros), 0) FROM {{schema}}.credit_ledger_entries entry
            WHERE entry.account_id = total.account_id) END::bigint AS balance_micros
      FROM {{schema}}.credit_ledger_account_totals total
      ORDER BY total.account_id;
  IF maintenance_claim IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = maintenance_claim;
  END IF;
END
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.cold_sandboxes_of_archived_chats_v1(p_kept_seconds integer, p_after_workspace_id uuid, p_after_sandbox_group_id uuid, p_limit integer)
 RETURNS TABLE(account_id uuid, workspace_id uuid, sandbox_group_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $body$
#variable_conflict use_column
DECLARE maintenance_claim uuid := opengeni_private.maintenance_claim_open('archived_chat_sandboxes');
BEGIN
  RETURN QUERY
      SELECT DISTINCT ON (lease.workspace_id, lease.sandbox_group_id)
        lease.account_id, lease.workspace_id, lease.sandbox_group_id
      FROM sandbox_leases lease
      WHERE lease.liveness = 'cold'
        AND lease.backend NOT IN ('compute', 'selfhosted')
        AND (p_after_workspace_id IS NULL
          OR (lease.workspace_id, lease.sandbox_group_id)
            > (p_after_workspace_id, coalesce(p_after_sandbox_group_id,
              '00000000-0000-0000-0000-000000000000'::uuid)))
        AND EXISTS (
          SELECT 1 FROM sessions chat
          WHERE chat.workspace_id = lease.workspace_id
            AND chat.sandbox_group_id = lease.sandbox_group_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM sessions chat
          LEFT JOIN sessions root
            ON root.workspace_id = chat.workspace_id AND root.id = chat.root_session_id
          WHERE chat.workspace_id = lease.workspace_id
            AND chat.sandbox_group_id = lease.sandbox_group_id
            AND (
              chat.status IN ('queued', 'running', 'requires_action', 'recovering',
                'waiting_capacity')
              OR NOT (
                ((chat.archived_at IS NOT NULL OR chat.content_archive_state IS NOT NULL)
                  AND (chat.archived_at IS NULL OR chat.archived_at
                    <= pg_catalog.now() - pg_catalog.make_interval(secs => p_kept_seconds)))
                OR (root.id IS NOT NULL
                  AND (root.archived_at IS NOT NULL OR root.content_archive_state IS NOT NULL)
                  AND (root.archived_at IS NULL OR root.archived_at
                    <= pg_catalog.now() - pg_catalog.make_interval(secs => p_kept_seconds)))
              )
            )
        )
      ORDER BY lease.workspace_id, lease.sandbox_group_id
      LIMIT least(greatest(p_limit, 0), 1000);
  IF maintenance_claim IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = maintenance_claim;
  END IF;
END
$body$;
$definition$, '{{schema}}', data_schema);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.list_agent_held_browser_sessions(p_limit integer, p_hold_max_ms bigint)
 RETURNS TABLE(account_id uuid, workspace_id uuid, browser_session_id uuid, route_subject_id text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $body$
    DECLARE inventory_id uuid; maintenance_claim uuid;
    BEGIN
      IF p_limit < 1 OR p_limit > 1000 THEN RAISE EXCEPTION 'invalid held browser batch'; END IF;
      IF p_hold_max_ms IS NULL OR p_hold_max_ms < 60000 THEN RAISE EXCEPTION 'invalid hold cap'; END IF;
      inventory_id := opengeni_private.open_session_tenancy_fence_inventory({{schema}}.session_tenancy_fence_target_schema());
      -- The fence admits the browsers, chats and turns; the claim admits
      -- the browser associations of working chats.
      maintenance_claim := opengeni_private.maintenance_claim_open('browser_holds');
      RETURN QUERY SELECT browser.account_id, browser.workspace_id, browser.id,
        (SELECT turn.initiating_human_subject_id
          FROM {{schema}}.browser_session_associations association
          JOIN {{schema}}.sessions holder ON holder.id = association.session_id
            AND holder.workspace_id = association.workspace_id
          JOIN {{schema}}.session_turns turn ON turn.workspace_id = holder.workspace_id
            AND turn.session_id = holder.id
          WHERE association.workspace_id = browser.workspace_id
            AND association.browser_session_id = browser.id
            AND association.relationship IN ('created', 'using')
            AND (holder.status IN ('queued', 'running', 'requires_action', 'recovering',
                'waiting_capacity')
              OR holder.input_wait_until > now())
            AND turn.initiating_human_subject_id IS NOT NULL
          ORDER BY turn.created_at DESC LIMIT 1)
      FROM {{schema}}.browser_sessions browser
      WHERE browser.lifecycle = 'active' AND browser.controller_generation IS NOT NULL
        AND browser.last_used_at > now() - p_hold_max_ms * interval '1 millisecond'
        AND EXISTS (SELECT 1 FROM {{schema}}.browser_session_associations association
          JOIN {{schema}}.sessions holder ON holder.id = association.session_id
            AND holder.workspace_id = association.workspace_id
          WHERE association.workspace_id = browser.workspace_id
            AND association.browser_session_id = browser.id
            AND association.relationship IN ('created', 'using')
            AND (holder.status IN ('queued', 'running', 'requires_action', 'recovering',
                'waiting_capacity')
              OR holder.input_wait_until > now()))
      ORDER BY browser.last_used_at DESC, browser.id LIMIT p_limit;
      IF maintenance_claim IS NOT NULL THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim
        WHERE claim.id = maintenance_claim;
      END IF;
      PERFORM opengeni_private.close_session_tenancy_fence_inventory(inventory_id);
    EXCEPTION WHEN OTHERS THEN
      PERFORM opengeni_private.close_session_tenancy_fence_inventory(inventory_id);
      RAISE;
    END
$body$;
$definition$, '{{schema}}', data_schema);

      -- The wrapper the queue metrics read now calls a routine that writes a
      -- claim (on an owner without BYPASSRLS), so it is VOLATILE too.
      EXECUTE pg_catalog.replace($definition$
ALTER FUNCTION opengeni_private.count_session_recovery_backlog() VOLATILE
  SET search_path TO 'pg_catalog', '{{schema}}', 'opengeni_private', 'pg_temp'
$definition$, '{{schema}}', data_schema);

      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END
$migration$;

