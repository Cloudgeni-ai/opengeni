-- deployment-mode: rolling
-- contract-step: nothing is withdrawn from the previous release. The only revokes are from PUBLIC on the three functions this file creates; "revoke scope mismatch" is an existing error message.
-- Turning your own Connected Machine off in a workspace now stops it in every
-- chat there (docs/design/ownership-and-reach.md, rules 5 and 8).
--
-- Before, "off" took back only the standing (`always`) permission. A chat that
-- also held a permission of its own (`session` or `once`), or a turn the owner
-- had moved onto the machine (session_turn_machine_consents), kept using it.
--
--   * revoke_self_user_resource_grant(account, workspace, grant): when the
--     last live standing permission for a machine in a workspace is taken
--     back, the permissions of single chats there are taken back with it, in
--     the same transaction. It holds the machine's authority row, which every
--     path that adds a permission also locks, so none slips in between.
--   * live_session_turn_machine_consent: an owner's move of a turn onto the
--     machine ends when the machine is turned off afterwards.
--
-- Nothing here gives a permission back when the machine is turned on again. A
-- permission given to one chat after "off" is a new one and works.
--
-- The refusals an agent or a person then meets say so: "no longer live" and
-- "requires explicit grant" carry DETAIL turned_off_in_workspace or
-- not_allowed. Messages and SQLSTATEs are unchanged because released workers
-- match them. A turn whose move consent ended that way is refused instead of
-- looking like a machine that is not there.
-- accept_turn_personal_resource_attachment leaves the machine out of a message
-- that only renews its chat's permission (transaction setting
-- opengeni.personal_resource_renewal) while the machine is off here and the
-- chat has no newer permission, decided under that same authority row. The
-- owner's own Rig stays attached; with nothing left it attaches nothing (no
-- row). The previous release never sets it.
--
-- A message already waiting then runs once its owner allows the chat or turns
-- the machine on: admit_session_attempt_personal_resources_v1 passes over a
-- machine approval that was taken back instead of refusing the message for
-- good, and carry_session_attempt_machine_authorization, which decides about
-- the machine next, accepts a live permission for exactly this chat, machine
-- and owner. A message sent for another machine still waits for that one.
-- get_session_machine_access adds turnedOffHere: off in this workspace, and
-- this chat has no live permission of its own. It calls a message approved
-- for another machine only when it was sent with one.
--
-- The new functions are plain (SECURITY INVOKER) helpers for those definers.
-- Called by anyone else they read no more than row security already lets that
-- caller see. Same signatures, so owners and grants are kept. The previous
-- release keeps working, and turning a machine off through it ends the chat
-- permissions too.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- Whether a personal machine is turned off in a workspace: its owner did it, or
-- lost access to the workspace. Callers hold
-- a scoped compute capability that lets them read grants.
CREATE FUNCTION opengeni_private.personal_machine_turned_off_v1(
  p_account_id uuid, p_enrollment_id uuid, p_workspace_id uuid
) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path FROM CURRENT
    AS $$
  SELECT NOT opengeni_private.personal_machine_on_in_workspace_v1(
      p_account_id, p_enrollment_id, p_workspace_id)
    AND EXISTS (
      SELECT 1 FROM enrollments enrollment
      JOIN organization_user_resource_grants revoked
        ON revoked.authority_id = enrollment.authority_id
        AND revoked.account_id = enrollment.account_id
      WHERE enrollment.id = p_enrollment_id AND enrollment.account_id = p_account_id
        AND enrollment.authority_scope = 'user'
        AND revoked.workspace_id = p_workspace_id
        AND revoked.action = 'connected_machine.use'
        AND revoked.mode = 'always' AND revoked.session_id IS NULL
        AND revoked.status = 'revoked')
$$;

-- The DETAIL of a personal-machine refusal: a fixed word, never null.
CREATE FUNCTION opengeni_private.personal_machine_refusal_detail_v1(
  p_account_id uuid, p_enrollment_id uuid, p_workspace_id uuid
) RETURNS text
    LANGUAGE sql STABLE
    SET search_path FROM CURRENT
    AS $$
  SELECT CASE WHEN opengeni_private.personal_machine_turned_off_v1(
      p_account_id, p_enrollment_id, p_workspace_id)
    THEN 'turned_off_in_workspace' ELSE 'not_allowed' END
$$;

-- Whether a turn sent without a live approval for this machine may use it: the
-- owner has allowed exactly this chat, and the message was not sent for
-- another machine. The caller proves the person, the machine and the grant
-- again under its locks. Callers hold the scoped compute write capability.
CREATE FUNCTION opengeni_private.chat_allows_waiting_turn_v1(
  p_turn_id uuid, p_session_id uuid, p_enrollment_id uuid
) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    AS $$
DECLARE
  capability_added boolean;
  allowed boolean;
BEGIN
  INSERT INTO opengeni_private.personal_resource_delegation_capabilities(
    backend_pid, transaction_id, capability_kind)
  VALUES (pg_backend_pid(), pg_current_xact_id(), 'resolve') ON CONFLICT DO NOTHING;
  capability_added := FOUND;
  SELECT NOT EXISTS (
      SELECT 1 FROM turn_personal_resource_snapshots snapshot
      WHERE snapshot.turn_id = p_turn_id AND snapshot.resource_kind = 'connected_machine'
        AND snapshot.resource_id <> p_enrollment_id
    ) AND EXISTS (
      SELECT 1 FROM sessions chat
      JOIN enrollments enrollment ON enrollment.id = p_enrollment_id
        AND enrollment.account_id = chat.account_id
      JOIN organization_user_resource_grants chat_grant
        ON chat_grant.account_id = chat.account_id
        AND chat_grant.workspace_id = chat.workspace_id
        AND chat_grant.session_id = chat.id
        AND chat_grant.authority_id = enrollment.authority_id
        AND chat_grant.owner_organization_membership_id
          = enrollment.owner_organization_membership_id
      WHERE chat.id = p_session_id
        AND chat_grant.action = 'connected_machine.use'
        AND chat_grant.mode = 'session' AND chat_grant.status = 'active'
        AND (chat_grant.expires_at IS NULL OR chat_grant.expires_at > clock_timestamp())
        AND chat_grant.authority_epoch
          BETWEEN chat.execution_authority_epoch AND chat.authority_epoch)
    INTO allowed;
  IF capability_added THEN
    DELETE FROM opengeni_private.personal_resource_delegation_capabilities
    WHERE backend_pid = pg_backend_pid()
      AND transaction_id = pg_current_xact_id_if_assigned() AND capability_kind = 'resolve';
  END IF;
  RETURN allowed;
END
$$;

-- Unchanged from the baseline except that taking back a machine's last
-- standing permission here also takes back its permissions for single chats.
CREATE OR REPLACE FUNCTION revoke_self_user_resource_grant(p_account_id uuid, p_workspace_id uuid, p_grant_id uuid) RETURNS TABLE(grant_id uuid, grant_generation bigint, grant_status text, revoked_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
#variable_conflict use_column
DECLARE
  caller_subject text := nullif(current_setting('opengeni.subject_id', true), '');
  owner_membership_id uuid;
  machine_authority_id uuid;
BEGIN
  PERFORM set_config(
    'opengeni.organization_tenancy_lifecycle', 'personal_resource_grant_management', true
  );
  IF p_account_id IS DISTINCT FROM nullif(current_setting('opengeni.account_id', true), '')::uuid
    OR p_workspace_id IS DISTINCT FROM nullif(
      current_setting('opengeni.workspace_id', true), ''
    )::uuid
    OR caller_subject IS NULL
  THEN
    RAISE EXCEPTION 'user-resource revoke scope mismatch' USING ERRCODE = '42501';
  END IF;
  -- 0611: every organization is session-tenancy activated.
  SELECT membership.id INTO owner_membership_id
  FROM organization_memberships membership
  WHERE membership.account_id = p_account_id
    AND membership.subject_id = caller_subject
    AND membership.status = 'active'
    AND membership.revoked_at IS NULL
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'owner membership not found or access denied' USING ERRCODE = '42501';
  END IF;

  -- Turning a machine off waits for, and holds off, anyone adding a permission
  -- for it: they lock this row too, before they write a grant.
  SELECT authority.id INTO machine_authority_id
  FROM organization_user_resource_authorities authority
  JOIN organization_user_resource_grants standing
    ON standing.authority_id = authority.id AND standing.account_id = authority.account_id
  WHERE standing.id = p_grant_id
    AND standing.account_id = p_account_id
    AND standing.workspace_id = p_workspace_id
    AND standing.owner_organization_membership_id = owner_membership_id
    AND standing.action = 'connected_machine.use'
    AND standing.mode = 'always' AND standing.session_id IS NULL
    AND standing.status <> 'revoked'
    AND authority.organization_membership_id = owner_membership_id
    AND authority.resource_kind = 'connected_machine'
  FOR UPDATE OF authority;

  UPDATE organization_user_resource_grants grant_value
  SET status = 'revoked', revoked_at = clock_timestamp(),
      generation = grant_value.generation + 1, updated_at = clock_timestamp()
  FROM organization_user_resource_authorities authority
  WHERE grant_value.id = p_grant_id
    AND grant_value.account_id = p_account_id
    AND grant_value.workspace_id = p_workspace_id
    AND authority.id = grant_value.authority_id
    AND authority.account_id = grant_value.account_id
    AND authority.organization_membership_id = owner_membership_id
    AND grant_value.owner_organization_membership_id = owner_membership_id
    AND grant_value.status <> 'revoked'
  RETURNING grant_value.id, grant_value.generation, grant_value.status, grant_value.revoked_at
  INTO grant_id, grant_generation, grant_status, revoked_at;
  IF FOUND THEN
    -- Standing permission for the other kind of chat keeps the machine on.
    IF machine_authority_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM organization_user_resource_grants standing
      WHERE standing.account_id = p_account_id
        AND standing.authority_id = machine_authority_id
        AND standing.owner_organization_membership_id = owner_membership_id
        AND standing.workspace_id = p_workspace_id
        AND standing.action = 'connected_machine.use'
        AND standing.mode = 'always' AND standing.session_id IS NULL
        AND standing.status = 'active'
        AND (standing.expires_at IS NULL OR standing.expires_at > clock_timestamp())
    ) THEN
      -- A used "Allow once" covers its running turn until it is taken back.
      UPDATE organization_user_resource_grants chat_grant
      SET status = 'revoked', revoked_at = clock_timestamp(),
          generation = chat_grant.generation + 1, updated_at = clock_timestamp()
      WHERE chat_grant.account_id = p_account_id
        AND chat_grant.authority_id = machine_authority_id
        AND chat_grant.owner_organization_membership_id = owner_membership_id
        AND chat_grant.workspace_id = p_workspace_id
        AND chat_grant.action = 'connected_machine.use'
        AND chat_grant.mode IN ('once', 'session')
        AND chat_grant.status IN ('active', 'consumed');
    END IF;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT grant_value.id, grant_value.generation, grant_value.status, grant_value.revoked_at
    INTO grant_id, grant_generation, grant_status, revoked_at
  FROM organization_user_resource_grants grant_value
  JOIN organization_user_resource_authorities authority
    ON authority.id = grant_value.authority_id AND authority.account_id = grant_value.account_id
  WHERE grant_value.id = p_grant_id
    AND grant_value.account_id = p_account_id
    AND grant_value.workspace_id = p_workspace_id
    AND authority.organization_membership_id = owner_membership_id
    AND grant_value.owner_organization_membership_id = owner_membership_id
    AND grant_value.status = 'revoked';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'self-owned user-resource grant not found' USING ERRCODE = '42501';
  END IF;
  RETURN NEXT;
END
$$;

-- The same pinned search paths as before.
DO $search_paths$
BEGIN
  EXECUTE format('ALTER FUNCTION opengeni_private.personal_machine_turned_off_v1(uuid, uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION opengeni_private.personal_machine_refusal_detail_v1(uuid, uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION opengeni_private.chat_allows_waiting_turn_v1(uuid, uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION revoke_self_user_resource_grant(uuid, uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', current_schema());
END
$search_paths$;
REVOKE ALL ON FUNCTION opengeni_private.personal_machine_turned_off_v1(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.personal_machine_refusal_detail_v1(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.chat_allows_waiting_turn_v1(uuid, uuid, uuid) FROM PUBLIC;

-- Small changes in seven long routines. Each text must be exactly what this
-- migration expects, exactly once; the rest of each routine stays as it is.
CREATE FUNCTION pg_temp.patch_machine_routine_2168(p_routine regprocedure, p_old text, p_new text)
RETURNS void LANGUAGE plpgsql AS $patch$
DECLARE
  definition text := pg_catalog.pg_get_functiondef(p_routine);
BEGIN
  IF pg_catalog.array_length(pg_catalog.string_to_array(definition, p_old), 1)
    IS DISTINCT FROM 2
  THEN
    RAISE EXCEPTION '% does not read as 2168 expects', p_routine;
  END IF;
  EXECUTE pg_catalog.replace(definition, p_old, p_new);
END
$patch$;

SELECT pg_temp.patch_machine_routine_2168(
  'live_session_turn_machine_consent(uuid)'::regprocedure,
  $old$      AND consent.session_authority_epoch BETWEEN session.execution_authority_epoch AND session.authority_epoch
$old$,
  $new$      AND consent.session_authority_epoch BETWEEN session.execution_authority_epoch AND session.authority_epoch
      -- Turning the machine off in this workspace ends the moves made before it.
      AND NOT EXISTS (
        SELECT 1 FROM organization_user_resource_grants revoked
        WHERE revoked.account_id = consent.account_id
          AND revoked.authority_id = consent.authority_id
          AND revoked.workspace_id = consent.workspace_id
          AND revoked.action = 'connected_machine.use'
          AND revoked.mode = 'always' AND revoked.session_id IS NULL
          AND revoked.status = 'revoked' AND revoked.revoked_at >= consent.created_at
      )
$new$
);

SELECT pg_temp.patch_machine_routine_2168(
  'authorize_session_attempt_personal_machine(uuid, uuid, uuid, uuid, uuid, integer, uuid)'::regprocedure,
  $old$    RAISE EXCEPTION 'personal machine use requires explicit grant'
      USING ERRCODE = '42501';
$old$,
  $new$    RAISE EXCEPTION 'personal machine use requires explicit grant'
      USING ERRCODE = '42501', DETAIL = opengeni_private.personal_machine_refusal_detail_v1(
        p_account_id, p_enrollment_id, p_workspace_id);
$new$
);

SELECT pg_temp.patch_machine_routine_2168(
  'assert_session_attempt_personal_machine(uuid, uuid, uuid, uuid, uuid, integer, uuid, boolean)'::regprocedure,
  $old$  THEN RAISE EXCEPTION 'personal machine authority is no longer live'
    USING ERRCODE = '42501'; END IF;
$old$,
  $new$  THEN RAISE EXCEPTION 'personal machine authority is no longer live'
    USING ERRCODE = '42501', DETAIL = opengeni_private.personal_machine_refusal_detail_v1(
      p_account_id, p_enrollment_id, p_workspace_id); END IF;
$new$
);

-- What the owner allowed a private chat also counts once they share it, as when
-- the turn is admitted. Making a shared chat private still ends it.
SELECT pg_temp.patch_machine_routine_2168(
  'assert_session_attempt_personal_machine(uuid, uuid, uuid, uuid, uuid, integer, uuid, boolean)'::regprocedure,
  $old$        AND grant_value.context = authorization_row.session_visibility
$old$,
  $new$        AND (grant_value.context = authorization_row.session_visibility OR (
          grant_value.context = 'user_private'
          AND authorization_row.session_visibility = 'workspace_shared'
          AND grant_value.mode = 'session' AND grant_value.session_id = p_session_id))
$new$
);

SELECT pg_temp.patch_machine_routine_2168(
  'assert_session_attempt_personal_machine(uuid, uuid, uuid, uuid, uuid, integer, uuid, boolean)'::regprocedure,
  $old$  IF authorization_row.attempt_id IS NULL THEN
$old$,
  $new$  IF authorization_row.attempt_id IS NULL THEN
    -- The owner moved this turn onto the machine, then turned it off here.
    IF EXISTS (
      SELECT 1 FROM session_attempt_machine_consents binding
      JOIN session_turn_machine_consents consent ON consent.id = binding.consent_id
      WHERE binding.attempt_id = p_attempt_id AND consent.account_id = p_account_id
        AND consent.workspace_id = p_workspace_id AND consent.enrollment_id = p_enrollment_id
    ) AND opengeni_private.personal_machine_turned_off_v1(
      p_account_id, p_enrollment_id, p_workspace_id)
    THEN RAISE EXCEPTION 'personal machine authority is no longer live'
      USING ERRCODE = '42501', DETAIL = 'turned_off_in_workspace'; END IF;
$new$
);

SELECT pg_temp.patch_machine_routine_2168(
  'get_session_machine_access(uuid, uuid, uuid)'::regprocedure,
  $old$      'queuedTurnNotApprovedHere', unapproved.id IS NOT NULL,
$old$,
  $new$      'queuedTurnNotApprovedHere', unapproved.id IS NOT NULL,
      -- Off in this workspace, and its owner has not allowed it for this chat
      -- since.
      'turnedOffHere', opengeni_private.personal_machine_turned_off_v1(
          p_account_id, enrollment.id, p_workspace_id)
        AND NOT EXISTS (
          SELECT 1 FROM organization_user_resource_grants chat_grant
          WHERE chat_grant.account_id = p_account_id
            AND chat_grant.authority_id = enrollment.authority_id
            AND chat_grant.owner_organization_membership_id = owner.id
            AND chat_grant.workspace_id = p_workspace_id
            AND chat_grant.session_id = p_session_id
            AND chat_grant.action = 'connected_machine.use'
            AND chat_grant.mode = 'session' AND chat_grant.status = 'active'
            AND (chat_grant.expires_at IS NULL OR chat_grant.expires_at > clock_timestamp())
            AND chat_grant.authority_epoch
              BETWEEN chat.execution_authority_epoch AND chat.authority_epoch
        ),
$new$
);

SELECT pg_temp.patch_machine_routine_2168(
  'accept_turn_personal_resource_attachment(uuid, uuid, uuid, uuid, text, integer, boolean, integer)'::regprocedure,
  $old$    RAISE EXCEPTION 'a nonowner cannot attach another user''s personal resource'
      USING ERRCODE = '42501';
  END IF;
$old$,
  $new$    RAISE EXCEPTION 'a nonowner cannot attach another user''s personal resource'
      USING ERRCODE = '42501';
  END IF;
  -- An ordinary message must not undo turning the machine off here. Turning it
  -- off holds this row too, so the message comes wholly before or after it.
  IF current_setting('opengeni.personal_resource_renewal', true) = 'true' THEN
    PERFORM authority.id
    FROM jsonb_to_recordset(selected_resources) AS selected(resource_kind text, authority_id uuid)
    JOIN organization_user_resource_authorities authority
      ON authority.id = selected.authority_id AND authority.account_id = p_account_id
    WHERE selected.resource_kind = 'connected_machine'
    FOR UPDATE OF authority;
    -- The rest, such as the owner's own Rig, stays attached.
    SELECT count(*)::integer, array_agg(DISTINCT kept.resource_kind ORDER BY kept.resource_kind),
      coalesce(jsonb_agg(kept.item ORDER BY kept.resource_kind, kept.resource_id), '[]'::jsonb)
      INTO selected_count, kinds, selected_resources
    FROM (
      SELECT item, item ->> 'resource_kind' AS resource_kind,
        (item ->> 'resource_id')::uuid AS resource_id,
        (item ->> 'authority_id')::uuid AS authority_id
      FROM jsonb_array_elements(selected_resources) AS selected(item)
    ) kept
    WHERE NOT (kept.resource_kind = 'connected_machine'
      AND opengeni_private.personal_machine_turned_off_v1(
        p_account_id, kept.resource_id, p_workspace_id)
      -- The owner has allowed this chat since: renewing that adds nothing new.
      AND NOT EXISTS (
        SELECT 1 FROM organization_user_resource_grants chat_grant
        WHERE chat_grant.account_id = p_account_id
          AND chat_grant.authority_id = kept.authority_id
          AND chat_grant.owner_organization_membership_id = member_row.id
          AND chat_grant.workspace_id = p_workspace_id
          AND chat_grant.session_id = p_session_id
          AND chat_grant.action = 'connected_machine.use'
          AND chat_grant.mode = 'session' AND chat_grant.status = 'active'
          AND chat_grant.context = session_row.visibility
          AND (chat_grant.expires_at IS NULL OR chat_grant.expires_at > clock_timestamp())
          AND chat_grant.authority_epoch = session_row.authority_epoch));
    IF selected_count = 0 THEN RETURN; END IF;
  END IF;
$new$
);

SELECT pg_temp.patch_machine_routine_2168(
  'get_session_machine_access(uuid, uuid, uuid)'::regprocedure,
  $old$        -- An agent's own move between the owner's machines during this turn
$old$,
  $new$        -- Sent with no machine attached, it is not for another one: allowing
        -- this chat is what it needs.
        AND EXISTS (
          SELECT 1 FROM turn_personal_resource_snapshots snapshot
          WHERE snapshot.turn_id = turn_value.id AND snapshot.account_id = p_account_id
            AND snapshot.resource_kind = 'connected_machine'
        )
        -- An agent's own move between the owner's machines during this turn
$new$
);

SELECT pg_temp.patch_machine_routine_2168(
  'carry_session_attempt_machine_authorization(uuid, uuid, uuid)'::regprocedure,
  $old$    IF prior_row.attempt_id IS NULL THEN
      RAISE EXCEPTION 'matching personal-resource grant required' USING ERRCODE = 'OG002';
    END IF;
$old$,
  $new$    IF prior_row.attempt_id IS NULL THEN
      IF NOT opengeni_private.chat_allows_waiting_turn_v1(
        attempt_row.turn_id, attempt_row.session_id, enrollment_row.id)
      THEN
        RAISE EXCEPTION 'matching personal-resource grant required' USING ERRCODE = 'OG002';
      END IF;
      -- The owner allowed this chat after the message was sent. The checks
      -- below then hold for the machine and owner as they are now.
      prior_row.initiating_human_subject_id := (
        SELECT owner.subject_id FROM organization_memberships owner
        WHERE owner.id = enrollment_row.owner_organization_membership_id
          AND owner.account_id = attempt_row.account_id);
      prior_row.owner_organization_membership_id := enrollment_row.owner_organization_membership_id;
      prior_row.enrollment_generation := enrollment_row.generation;
      prior_row.authority_id := enrollment_row.authority_id;
      prior_row.authority_generation := enrollment_row.generation;
    END IF;
$new$
);

SELECT pg_temp.patch_machine_routine_2168(
  'admit_session_attempt_personal_resources_v1()'::regprocedure,
  $old$  invalid_count integer;
BEGIN
$old$,
  $new$  invalid_count integer;
  ended_machines uuid[];
BEGIN
$new$
);

SELECT pg_temp.patch_machine_routine_2168(
  'admit_session_attempt_personal_resources_v1()'::regprocedure,
  $old$  SELECT count(*)::integer INTO invalid_count
  FROM turn_personal_resource_snapshots snapshot
  WHERE snapshot.turn_id = NEW.turn_id
$old$,
  $new$  -- A machine approval its owner took back is left out here; whether the turn
  -- may still use that machine is decided when the machine itself is admitted.
  SELECT coalesce(array_agg(snapshot.resource_id), '{}') INTO ended_machines
  FROM turn_personal_resource_snapshots snapshot
  JOIN organization_user_resource_grants ended
    ON ended.id = snapshot.grant_id AND ended.account_id = snapshot.account_id
  WHERE snapshot.turn_id = NEW.turn_id AND snapshot.resource_kind = 'connected_machine'
    AND ended.status = 'revoked';
  receipt_row.resource_count := receipt_row.resource_count - cardinality(ended_machines);

  SELECT count(*)::integer INTO invalid_count
  FROM turn_personal_resource_snapshots snapshot
  WHERE snapshot.turn_id = NEW.turn_id
    AND NOT (snapshot.resource_kind = 'connected_machine'
      AND snapshot.resource_id = ANY(ended_machines))
$new$
);

SELECT pg_temp.patch_machine_routine_2168(
  'admit_session_attempt_personal_resources_v1()'::regprocedure,
  $old$    RAISE EXCEPTION 'turn-bound personal-resource snapshot is no longer live'
      USING ERRCODE = '42501';
  END IF;
$old$,
  $new$    RAISE EXCEPTION 'turn-bound personal-resource snapshot is no longer live'
      USING ERRCODE = '42501';
  END IF;

  -- Nothing else was attached.
  IF receipt_row.resource_count = 0 THEN
    DELETE FROM opengeni_private.personal_resource_delegation_capabilities
    WHERE backend_pid = pg_backend_pid()
      AND transaction_id = pg_current_xact_id_if_assigned()
      AND capability_kind = 'admit';
    RETURN NEW;
  END IF;
$new$
);

SELECT pg_temp.patch_machine_routine_2168(
  'admit_session_attempt_personal_resources_v1()'::regprocedure,
  $old$  FROM turn_personal_resource_snapshots snapshot
  WHERE snapshot.turn_id = NEW.turn_id
  ORDER BY$old$,
  $new$  FROM turn_personal_resource_snapshots snapshot
  WHERE snapshot.turn_id = NEW.turn_id
    AND NOT (snapshot.resource_kind = 'connected_machine'
      AND snapshot.resource_id = ANY(ended_machines))
  ORDER BY$new$
);

DROP FUNCTION pg_temp.patch_machine_routine_2168(regprocedure, text, text);
