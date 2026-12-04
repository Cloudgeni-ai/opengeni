-- deployment-mode: rolling
-- Two repairs to existing routines; signatures, owners and grants unchanged.
--
-- 1. subscription_core_acceptance_authority_v2: an Only me meeting summary's
--    first turn freezes its owner's personal authority. The meeting-summary
--    service starts that chat for the meeting's owner and its turn runs for
--    them, but acceptance granted personal authority only when the request
--    subject or the session creator was the owner, so the notes could use
--    only the workspace's shared accounts and waited forever when those were
--    used up. The new proof is narrow: a private chat created by the
--    `meeting-summary` service with the `meeting_summary` policy role, for
--    its own owner. Shared-meeting chats and every other service chat keep
--    the empty authority. The rest of the routine is 1167's, unchanged.
--
-- 2. list_quiescence_receipt_wake_repairs_v1: also finds turns whose worker
--    died. A worker-death closure (`lease_lost_recoverable`) leaves the turn
--    `recovering`; when its dead worker still held sandbox requests, the
--    first reconciliation (right after the heartbeat timeout) cannot settle
--    them yet, the workflow closes, and nothing woke the chat again, so it
--    stayed `recovering` forever, also after a Pause. The inventory now
--    includes those turns, with the same pause and blocker filters as a
--    quiesced turn; otherwise 1693's body. The scoped repair rechecks
--    everything and only registers an ordinary wake.
--
-- Rolling: CREATE OR REPLACE keeps owner, ACL and signature. The previous
-- release calls the same signatures. Its scoped wake repair rechecks the
-- older predicate, so it skips the new candidates; its acceptance callers
-- never pass an owner for a service-created chat, so they get the previous
-- result. Each attempt waits at most 300 ms for a lock and retries a busy
-- catalog after a short random pause.
DO $migration$
DECLARE
  data_schema constant text := current_schema();
  attempt integer;
BEGIN
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);

      EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.subscription_core_acceptance_authority_v2(p_provider text, p_account_id uuid, p_workspace_id uuid, p_session_id uuid, p_accepting_subject_id text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    AS $$
    DECLARE
      request_subject text := nullif(current_setting('opengeni.subject_id', true), '');
      owner_subject text;
      owner_membership uuid;
      creator_kind text;
      creator_subject text;
      private_session boolean;
      summary_role text;
      owners_meeting_summary boolean := false;
      shared_workspace boolean;
      explicit_personal boolean := false;
      membership_ok boolean := false;
      minted_lifecycle boolean := false;
      prior_lifecycle text := current_setting('opengeni.organization_tenancy_lifecycle', true);
      generations bigint[];
      restricted_entry jsonb;
      empty_v2 constant jsonb := '{"version":2,"personal":[]}'::jsonb;
    BEGIN
      IF p_account_id IS DISTINCT FROM nullif(current_setting('opengeni.account_id', true), '')::uuid
        OR p_workspace_id IS DISTINCT FROM nullif(current_setting('opengeni.workspace_id', true), '')::uuid
        OR p_session_id IS NULL
      THEN RETURN NULL; END IF;

      IF NOT coalesce(
        opengeni_private.subscription_provider_cutover_committed(p_provider), false
      ) THEN RETURN NULL; END IF;

      IF p_accepting_subject_id IS NULL OR length(btrim(p_accepting_subject_id)) = 0 THEN
        RETURN empty_v2;
      END IF;

      SELECT session.owner_subject_id, session.owner_organization_membership_id,
        session.created_by_kind, session.created_by_subject_id,
        session.visibility = 'user_private', session.policy_role
        INTO owner_subject, owner_membership, creator_kind, creator_subject, private_session,
          summary_role
      FROM sessions session
      WHERE session.account_id = p_account_id AND session.workspace_id = p_workspace_id
        AND session.id = p_session_id
        AND session_reference_visible(p_account_id, p_workspace_id, p_session_id);
      IF NOT FOUND OR owner_subject IS NULL OR owner_membership IS NULL
      THEN RETURN empty_v2; END IF;
      shared_workspace := get_workspace_kind(p_account_id, p_workspace_id) = 'shared';

      -- An Only me meeting summary: the meeting-summary service started this
      -- chat for its owner, whose meeting it is (proved when it was created),
      -- and its turn runs for them. Its acceptance for the owner is the
      -- owner's own, like their first message in the chat, including the
      -- account they turned on in a shared workspace.
      owners_meeting_summary := coalesce(private_session, false)
        AND owner_subject = p_accepting_subject_id
        AND creator_kind = 'service' AND creator_subject = 'meeting-summary'
        AND summary_role = 'meeting_summary'
        AND (request_subject IS NULL OR request_subject = 'meeting-summary');

      -- In a shared workspace, a signed-in person's own account is reachable
      -- only through a restricted entry for this session and one connection:
      -- their explicit choice in a shared chat, or else the account they
      -- turned on for their own turns in this workspace. In an Only me chat an
      -- explicit choice of one of their own accounts keeps the owner entry
      -- below, which already serves it.
      IF shared_workspace
        AND p_accepting_subject_id LIKE 'user:%%'
        AND (request_subject IS NOT DISTINCT FROM p_accepting_subject_id
          OR owners_meeting_summary)
        AND (private_session IS FALSE OR owner_subject = p_accepting_subject_id)
        AND coalesce((subscription_effective_settings(p_account_id, p_workspace_id)
          #>> '{values,personalConnectionsAllowed}')::boolean, false)
      THEN
        PERFORM pg_catalog.set_config('opengeni.organization_tenancy_lifecycle',
          'organization_membership_lifecycle', true);
        IF private_session IS FALSE THEN
          SELECT jsonb_build_object('provider', p_provider,
            'ownerMembershipId', membership.id::text,
            'authorityGeneration', connection.authority_generation,
            'sharedSessionChoice', jsonb_build_object('sessionId', p_session_id::text,
              'connectionId', connection.id::text)) INTO restricted_entry
          FROM subscription_session_bindings binding
          JOIN subscription_connections connection ON connection.account_id = binding.account_id
            AND connection.id = binding.connection_id AND connection.provider = binding.provider
          JOIN organization_memberships membership ON membership.account_id = connection.account_id
            AND membership.id = connection.owner_organization_membership_id
            AND membership.subject_id = p_accepting_subject_id
            AND membership.status = 'active' AND membership.revoked_at IS NULL
          JOIN organization_user_resource_authorities authority ON authority.id = connection.authority_id
            AND authority.account_id = connection.account_id AND authority.organization_membership_id = membership.id
            AND authority.resource_kind = 'subscription_connection' AND authority.resource_id = connection.id
            AND authority.generation = connection.authority_generation
            AND authority.status = 'active' AND authority.revoked_at IS NULL
          WHERE binding.account_id = p_account_id AND binding.workspace_id = p_workspace_id
            AND binding.session_id = p_session_id AND binding.provider = p_provider AND binding.choice = 'explicit'
            AND connection.ownership = 'personal' AND connection.owner_subject_id = p_accepting_subject_id
            AND connection.kind = opengeni_private.subscription_core_connection_kind(p_provider)
            AND connection.status IN ('active', 'error')
            AND EXISTS (SELECT 1 FROM workspace_memberships participant
              WHERE participant.account_id = p_account_id AND participant.workspace_id = p_workspace_id
                AND participant.subject_id = p_accepting_subject_id)
            AND EXISTS (SELECT 1 FROM organization_memberships session_owner
              WHERE session_owner.account_id = p_account_id AND session_owner.id = owner_membership
                AND session_owner.subject_id = owner_subject
                AND session_owner.status = 'active' AND session_owner.revoked_at IS NULL);
        ELSE
          SELECT EXISTS (
            SELECT 1 FROM subscription_session_bindings binding
            JOIN subscription_connections bound ON bound.account_id = binding.account_id
              AND bound.id = binding.connection_id AND bound.provider = binding.provider
            WHERE binding.account_id = p_account_id AND binding.workspace_id = p_workspace_id
              AND binding.session_id = p_session_id AND binding.provider = p_provider
              AND binding.choice = 'explicit' AND bound.ownership = 'personal'
          ) INTO explicit_personal;
        END IF;

        -- The account this person turned on for their own turns here. Only a
        -- runtime that sends the receipt below can read the entry, so an older
        -- runtime keeps its previous result instead of failing the turn.
        IF restricted_entry IS NULL AND NOT explicit_personal
          AND current_setting('opengeni.shared_personal_choice_v1', true) = '1'
        THEN
          SELECT jsonb_build_object('provider', p_provider,
            'ownerMembershipId', membership.id::text,
            'authorityGeneration', connection.authority_generation,
            'sharedSessionChoice', jsonb_build_object('sessionId', p_session_id::text,
              'connectionId', connection.id::text)) INTO restricted_entry
          FROM subscription_connections connection
          JOIN organization_memberships membership ON membership.account_id = connection.account_id
            AND membership.id = connection.owner_organization_membership_id
            AND membership.subject_id = p_accepting_subject_id
            AND membership.status = 'active' AND membership.revoked_at IS NULL
          JOIN organization_user_resource_authorities authority ON authority.id = connection.authority_id
            AND authority.account_id = connection.account_id AND authority.organization_membership_id = membership.id
            AND authority.resource_kind = 'subscription_connection' AND authority.resource_id = connection.id
            AND authority.generation = connection.authority_generation
            AND authority.status = 'active' AND authority.revoked_at IS NULL
          JOIN organization_user_resource_grants grant_value ON grant_value.account_id = connection.account_id
            AND grant_value.authority_id = authority.id
            AND grant_value.owner_organization_membership_id = membership.id
            AND grant_value.workspace_id = p_workspace_id
            AND grant_value.action = 'subscription_connection.use'
            AND grant_value.mode = 'always' AND grant_value.context = 'workspace_shared'
            AND grant_value.status = 'active' AND grant_value.revoked_at IS NULL
            AND (grant_value.expires_at IS NULL OR grant_value.expires_at > clock_timestamp())
          WHERE connection.account_id = p_account_id AND connection.provider = p_provider
            AND connection.ownership = 'personal' AND connection.owner_subject_id = p_accepting_subject_id
            AND connection.kind = opengeni_private.subscription_core_connection_kind(p_provider)
            AND connection.status IN ('active', 'error')
            AND EXISTS (SELECT 1 FROM workspace_memberships participant
              WHERE participant.account_id = p_account_id AND participant.workspace_id = p_workspace_id
                AND participant.subject_id = p_accepting_subject_id)
            AND EXISTS (SELECT 1 FROM organization_memberships session_owner
              WHERE session_owner.account_id = p_account_id AND session_owner.id = owner_membership
                AND session_owner.subject_id = owner_subject
                AND session_owner.status = 'active' AND session_owner.revoked_at IS NULL)
          ORDER BY (connection.status = 'active') DESC, grant_value.created_at, connection.id
          LIMIT 1;
        END IF;
        PERFORM pg_catalog.set_config('opengeni.organization_tenancy_lifecycle',
          coalesce(prior_lifecycle, ''), true);
      END IF;

      IF private_session IS FALSE AND shared_workspace THEN
        IF restricted_entry IS NULL THEN RETURN empty_v2; END IF;
        -- An old writer must not emit an authority its readers cannot parse.
        -- This is the transaction-local runtime protocol receipt, not a
        -- workspace feature switch or permission selected by the caller.
        IF current_setting('opengeni.shared_personal_choice_v1', true) IS DISTINCT FROM '1' THEN
          RAISE EXCEPTION 'shared personal choice requires an OpenGeni 0736-compatible runtime'
            USING ERRCODE = '55000';
        END IF;
        RETURN jsonb_build_object('version', 2, 'personal', jsonb_build_array(restricted_entry));
      END IF;
      IF restricted_entry IS NOT NULL THEN
        RETURN jsonb_build_object('version', 2, 'personal', jsonb_build_array(restricted_entry));
      END IF;

      IF owner_subject IS DISTINCT FROM p_accepting_subject_id THEN RETURN empty_v2; END IF;

      IF owners_meeting_summary THEN
        NULL;
      ELSIF request_subject IS NOT NULL THEN
        IF request_subject IS DISTINCT FROM p_accepting_subject_id THEN RETURN empty_v2; END IF;
      ELSIF creator_kind IS DISTINCT FROM 'subject' OR creator_subject IS DISTINCT FROM owner_subject THEN
        RETURN empty_v2;
      END IF;

      INSERT INTO opengeni_private.subscription_runtime_capabilities (
        backend_pid, transaction_id, capability_kind, account_id
      ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'lifecycle', p_account_id)
      ON CONFLICT (backend_pid, transaction_id, capability_kind, account_id, connection_id) DO NOTHING
      RETURNING true INTO minted_lifecycle;
      minted_lifecycle := coalesce(minted_lifecycle, false);

      SELECT EXISTS (
        SELECT 1 FROM organization_memberships membership
        WHERE membership.id = owner_membership AND membership.account_id = p_account_id
          AND membership.subject_id = owner_subject
          AND membership.status = 'active' AND membership.revoked_at IS NULL
          AND (private_session OR membership.personal_workspace_id = p_workspace_id)
      ) INTO membership_ok;

      IF membership_ok THEN
        PERFORM pg_catalog.set_config('opengeni.organization_tenancy_lifecycle',
          'organization_membership_lifecycle', true);
        SELECT coalesce(array_agg(DISTINCT authority.generation ORDER BY authority.generation), '{}')
          INTO generations
        FROM subscription_connections connection
        JOIN organization_user_resource_authorities authority
          ON authority.id = connection.authority_id
          AND authority.account_id = connection.account_id
          AND authority.resource_kind = 'subscription_connection'
          AND authority.resource_id = connection.id
        WHERE connection.account_id = p_account_id
          AND connection.provider = p_provider AND connection.kind = opengeni_private.subscription_core_connection_kind(p_provider)
          AND connection.ownership = 'personal'
          AND connection.owner_organization_membership_id = owner_membership
          AND connection.owner_subject_id = owner_subject
          AND connection.status IN ('active', 'error')
          AND connection.authority_generation = authority.generation
          AND authority.organization_membership_id = owner_membership
          AND authority.status = 'active' AND authority.revoked_at IS NULL;
        PERFORM pg_catalog.set_config('opengeni.organization_tenancy_lifecycle',
          coalesce(prior_lifecycle, ''), true);
      END IF;

      IF minted_lifecycle THEN
        DELETE FROM opengeni_private.subscription_runtime_capabilities capability
        WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
          AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND capability.capability_kind = 'lifecycle' AND capability.account_id = p_account_id;
      END IF;

      IF NOT membership_ok OR cardinality(generations) <> 1 THEN RETURN empty_v2; END IF;
      RETURN jsonb_build_object(
        'version', 2,
        'personal', jsonb_build_array(jsonb_build_object(
          'provider', p_provider,
          'ownerMembershipId', owner_membership::text,
          'authorityGeneration', generations[1]
        ))
      );
    END
    $$;
$create$, data_schema);

      EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.list_quiescence_receipt_wake_repairs_v1(p_limit integer, p_after_workspace_id uuid, p_after_session_id uuid) RETURNS TABLE(account_id uuid, workspace_id uuid, session_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    SET plan_cache_mode TO 'force_generic_plan'
    AS $body$
    #variable_conflict use_column
    DECLARE capability_id uuid := gen_random_uuid();
      claim_needed constant boolean :=
        row_security_active('%1$I.sessions'::regclass)
        OR row_security_active('%1$I.session_turns'::regclass)
        OR row_security_active('%1$I.session_turn_attempts'::regclass)
        OR row_security_active('%1$I.session_workflow_wake_outbox'::regclass)
        OR row_security_active('%1$I.session_attempt_interruptions'::regclass)
        OR row_security_active('%1$I.session_events'::regclass)
        OR row_security_active('%1$I.workspace_inference_controls'::regclass);
    BEGIN
      IF p_limit < 1 OR p_limit > 100 THEN RAISE EXCEPTION 'invalid quiescence repair batch'; END IF;
      IF (p_after_workspace_id IS NULL) <> (p_after_session_id IS NULL) THEN
        RAISE EXCEPTION 'incomplete quiescence repair cursor';
      END IF;
      IF claim_needed THEN
        INSERT INTO opengeni_private.maintenance_claim_capabilities VALUES
          (capability_id, pg_backend_pid(), pg_current_xact_id(), 'wakes');
      END IF;
      RETURN QUERY
        WITH candidate AS MATERIALIZED (
          SELECT session.account_id AS candidate_account_id,
            session.workspace_id AS candidate_workspace_id,
            session.id AS candidate_session_id,
            session.status = 'recovering' AS projection_recovering,
            session.admission_block IS NOT NULL AS admission_blocked,
            attempt.quiesced_at IS NOT NULL AS quiesced,
            attempt.outcome = 'lease_lost_recoverable' AS worker_death,
            (
              (turn.metadata -> 'sandboxSetupOutcomeUnknown') @> jsonb_build_object(
                'version', 1, 'reason', 'sandbox_command_start_outcome_unknown')
              AND jsonb_typeof(turn.metadata -> 'sandboxSetupOutcomeUnknown' -> 'turnId') = 'string'
              AND turn.metadata -> 'sandboxSetupOutcomeUnknown' ->> 'turnId' <> ''
              AND jsonb_typeof(turn.metadata -> 'sandboxSetupOutcomeUnknown' -> 'attemptId') = 'string'
              AND turn.metadata -> 'sandboxSetupOutcomeUnknown' ->> 'attemptId' <> ''
            ) IS TRUE OR (
              (turn.metadata -> 'sandboxSetupRecoveryExhausted') @> jsonb_build_object(
                'version', 1, 'reason', 'sandbox_command_start_recovery_exhausted',
                'setupOutcome', 'not_started', 'providerRecoveryCount', 5)
              AND jsonb_typeof(turn.metadata -> 'sandboxSetupRecoveryExhausted' -> 'turnId') = 'string'
              AND turn.metadata -> 'sandboxSetupRecoveryExhausted' ->> 'turnId' <> ''
              AND jsonb_typeof(turn.metadata -> 'sandboxSetupRecoveryExhausted' -> 'attemptId') = 'string'
              AND turn.metadata -> 'sandboxSetupRecoveryExhausted' ->> 'attemptId' <> ''
            ) IS TRUE AS setup_blocked
          FROM %1$I.sessions session
          JOIN %1$I.session_turns turn ON turn.workspace_id = session.workspace_id
            AND turn.session_id = session.id AND turn.id = session.active_turn_id
          JOIN LATERAL (
            SELECT latest.id, latest.state, latest.outcome, latest.quiesced_at,
              coalesce(latest.closed_at, latest.updated_at) AS closed_at
            FROM %1$I.session_turn_attempts latest
            WHERE latest.account_id = session.account_id AND latest.workspace_id = turn.workspace_id AND latest.session_id = turn.session_id
              AND latest.turn_id = turn.id
            ORDER BY latest.execution_generation DESC, latest.updated_at DESC, latest.id DESC LIMIT 1
          ) attempt ON true
          LEFT JOIN %1$I.session_workflow_wake_outbox wake ON wake.workspace_id = session.workspace_id AND wake.session_id = session.id
          WHERE turn.status = 'recovering' AND turn.active_attempt_id IS NULL
            AND attempt.state = 'closed' AND attempt.outcome IN ('interrupted_recoverable', 'lease_lost_recoverable')
            AND (attempt.quiesced_at IS NULL AND session.status = 'recovering'
              OR attempt.quiesced_at IS NOT NULL AND session.status NOT IN ('failed', 'cancelled'))
            AND attempt.closed_at < now() - interval '2 minutes'
            AND (EXISTS (
              SELECT 1 FROM %1$I.session_attempt_interruptions interruption
              WHERE interruption.workspace_id = session.workspace_id AND interruption.session_id = session.id
                AND interruption.attempt_id = attempt.id AND interruption.state IN ('settled', 'rejected_stale'))
              OR EXISTS (
                SELECT 1 FROM %1$I.session_events event WHERE event.workspace_id = session.workspace_id
                  AND event.session_id = session.id AND event.turn_id = turn.id
                  AND event.turn_attempt_id = attempt.id AND event.type = 'turn.recovery.requested'))
            AND (wake.session_id IS NULL OR (wake.wake_revision = wake.delivered_revision
              AND wake.updated_at < now() - interval '2 minutes'))
            AND (p_after_workspace_id IS NULL OR
              (session.workspace_id, session.id) > (p_after_workspace_id, p_after_session_id))
        )
        SELECT candidate.candidate_account_id, candidate.candidate_workspace_id,
          candidate.candidate_session_id
        FROM candidate
        CROSS JOIN LATERAL (
          -- Each quiesced candidate walks only its own ancestry through the
          -- primary key. The bound and cycle guard match the canonical
          -- effective-control algebra (packages/db/src/session-control.ts)
          -- and 0633's backlog.
          WITH RECURSIVE ancestry AS (
            SELECT path_row.workspace_id AS ancestry_workspace_id,
              path_row.parent_session_id AS ancestry_parent_id,
              path_row.direct_control_state AS ancestry_direct_state,
              path_row.direct_pause_revision AS ancestry_pause_revision,
              path_row.subtree_run_override_revision AS ancestry_override_revision,
              0::integer AS ancestry_depth,
              ARRAY[path_row.id]::uuid[] AS ancestry_path,
              false AS ancestry_cycle
            FROM %1$I.sessions path_row
            WHERE (candidate.quiesced OR candidate.worker_death)
              AND path_row.workspace_id = candidate.candidate_workspace_id
              AND path_row.id = candidate.candidate_session_id
            UNION ALL
            SELECT parent.workspace_id, parent.parent_session_id,
              parent.direct_control_state, parent.direct_pause_revision,
              parent.subtree_run_override_revision, child.ancestry_depth + 1,
              child.ancestry_path || parent.id, parent.id = ANY(child.ancestry_path)
            FROM ancestry child
            JOIN %1$I.sessions parent ON parent.workspace_id = child.ancestry_workspace_id
              AND parent.id = child.ancestry_parent_id
            WHERE child.ancestry_parent_id IS NOT NULL AND NOT child.ancestry_cycle
              AND child.ancestry_depth < 10000
          )
          SELECT (
            -- A session pause is defeated only by a strictly newer override
            -- on a strictly deeper (descendant-side) path row.
            EXISTS (
              SELECT 1 FROM ancestry pause
              WHERE NOT pause.ancestry_cycle
                AND pause.ancestry_direct_state = 'paused'
                AND pause.ancestry_pause_revision IS NOT NULL
                AND NOT EXISTS (
                  SELECT 1 FROM ancestry override_row
                  WHERE override_row.ancestry_depth < pause.ancestry_depth
                    AND override_row.ancestry_override_revision > pause.ancestry_pause_revision))
            -- A workspace pause is defeated by any newer override on the path.
            OR (candidate.quiesced OR candidate.worker_death) AND EXISTS (
              SELECT 1 FROM %1$I.workspace_inference_controls control_row
              WHERE control_row.workspace_id = candidate.candidate_workspace_id
                AND control_row.workspace_state = 'paused'
                AND NOT EXISTS (
                  SELECT 1 FROM ancestry override_row
                  WHERE control_row.workspace_pause_revision IS NOT NULL
                    AND override_row.ancestry_override_revision > control_row.workspace_pause_revision))
          ) AS effectively_paused
        ) control
        -- A worker death passes the same pause and blocker filters as a
        -- quiesced turn: its wake is useful only to park it under Pause or
        -- to admit it; a blocked one is woken by its blocker's clearing.
        WHERE (NOT candidate.quiesced AND NOT candidate.worker_death)
          OR (control.effectively_paused AND candidate.projection_recovering)
          OR (NOT control.effectively_paused AND NOT candidate.admission_blocked
            AND NOT candidate.setup_blocked)
        ORDER BY candidate.candidate_workspace_id, candidate.candidate_session_id LIMIT p_limit;
      IF claim_needed THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim WHERE claim.id = capability_id;
      END IF;
    END $body$;
      $create$, data_schema);
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END
$migration$;
