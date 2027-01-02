-- deployment-mode: rolling
-- A turn may use every account of a provider its person turned on for their own
-- turns in the workspace, not only the one turned on first.
--
-- Acceptance freezes at most one own account per provider into a turn
-- (`sharedSessionChoice`, migration 1167), and workers and messages between
-- agents copy it. A person with several accounts turned on therefore ran every
-- chat on the same one, and a turn waited when that one was used up while the
-- others were unused. The frozen entry stays as it is and still proves whose
-- turn it is; these four checks now also accept another account of the same
-- owner and provider while the owner's switch for this workspace
-- (`subscription_connection.use`, always, workspace_shared) is on. That also
-- covers turns accepted before this migration. An explicit choice for a chat
-- still uses only the chosen account: placement keeps it or waits for it.
--
-- Rolling: signatures, owners and grants are unchanged. The previous release
-- sees the extra accounts in its placement world but still selects only the one
-- the entry names.
DO $migration$
DECLARE
  data_schema constant text := current_schema();
  attempt integer;
BEGIN
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);

      EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.authorize_subscription_personal_access(p_account_id uuid, p_workspace_id uuid, p_session_id uuid, p_turn_id uuid, p_connection_id uuid, p_provider text, p_session_owner_subject_id text, p_turn_human_subject_id text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
AS $function$
    DECLARE
      v2_snapshot jsonb;
      owner_membership uuid;
      connection_generation bigint;
      provider_core boolean := false;
      record_entry jsonb;
      authorized boolean := false;
      turned_on_here boolean := false;
      prior_lifecycle text := current_setting('opengeni.organization_tenancy_lifecycle', true);
    BEGIN
      IF p_account_id IS DISTINCT FROM nullif(current_setting('opengeni.account_id', true), '')::uuid
        OR p_workspace_id IS DISTINCT FROM nullif(current_setting('opengeni.workspace_id', true), '')::uuid
        OR p_turn_human_subject_id IS DISTINCT FROM nullif(current_setting('opengeni.initiating_human_subject_id', true), '')
        OR p_session_owner_subject_id IS NULL OR p_turn_human_subject_id IS NULL
      THEN RETURN false; END IF;
      INSERT INTO opengeni_private.subscription_runtime_capabilities (
        backend_pid, transaction_id, capability_kind, account_id, workspace_id,
        session_id, turn_id, connection_id, provider,
        session_owner_subject_id, turn_human_subject_id
      ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'personal_access',
        p_account_id, p_workspace_id, p_session_id, p_turn_id, p_connection_id, p_provider,
        p_session_owner_subject_id, p_turn_human_subject_id)
      ON CONFLICT (backend_pid, transaction_id, capability_kind, account_id, connection_id)
      DO UPDATE SET workspace_id = EXCLUDED.workspace_id, session_id = EXCLUDED.session_id,
        turn_id = EXCLUDED.turn_id, provider = EXCLUDED.provider,
        session_owner_subject_id = EXCLUDED.session_owner_subject_id,
        turn_human_subject_id = EXCLUDED.turn_human_subject_id;

      -- Provider protocol commitment remains a prerequisite. The obsolete
      -- per-account cutover switch no longer selects a different runtime.
      provider_core := coalesce(
        opengeni_private.subscription_provider_cutover_committed(p_provider), false
      );

      -- Has the owner turned this account on for their own turns in this
      -- workspace right now (D-59)? Ownership is proved by the query below.
      PERFORM pg_catalog.set_config('opengeni.organization_tenancy_lifecycle',
        'organization_membership_lifecycle', true);
      SELECT EXISTS (SELECT 1 FROM organization_user_resource_grants turned_on
          WHERE turned_on.account_id = connection.account_id
            AND turned_on.authority_id = connection.authority_id
            AND turned_on.owner_organization_membership_id = connection.owner_organization_membership_id
            AND turned_on.workspace_id = p_workspace_id
            AND turned_on.action = 'subscription_connection.use'
            AND turned_on.mode = 'always' AND turned_on.context = 'workspace_shared'
            AND turned_on.status = 'active' AND turned_on.revoked_at IS NULL
            AND (turned_on.expires_at IS NULL OR turned_on.expires_at > pg_catalog.clock_timestamp()))
      INTO turned_on_here
      FROM subscription_connections connection
      WHERE connection.account_id = p_account_id AND connection.id = p_connection_id
        AND connection.provider = p_provider AND connection.ownership = 'personal'
        AND connection.owner_subject_id = p_turn_human_subject_id;
      turned_on_here := coalesce(turned_on_here, false);
      PERFORM pg_catalog.set_config('opengeni.organization_tenancy_lifecycle',
        coalesce(prior_lifecycle, ''), true);

      SELECT turn.subscription_authority, membership.id, connection.authority_generation
      INTO v2_snapshot, owner_membership, connection_generation
      FROM sessions session
      JOIN session_turns turn ON turn.account_id = session.account_id
        AND turn.workspace_id = session.workspace_id AND turn.session_id = session.id
      JOIN subscription_connections connection ON connection.account_id = session.account_id
        AND connection.id = p_connection_id AND connection.provider = p_provider
      JOIN organization_memberships membership ON membership.id = connection.owner_organization_membership_id
        AND membership.account_id = connection.account_id
      JOIN organization_user_resource_authorities authority ON authority.id = connection.authority_id
        AND authority.account_id = connection.account_id AND authority.organization_membership_id = membership.id
        AND authority.resource_kind = 'subscription_connection' AND authority.resource_id = connection.id
        AND authority.generation = connection.authority_generation AND authority.status = 'active'
        AND authority.revoked_at IS NULL
      WHERE session.account_id = p_account_id AND session.workspace_id = p_workspace_id
        AND session.id = p_session_id AND session.owner_subject_id = p_session_owner_subject_id
        AND turn.id = p_turn_id AND turn.initiating_human_subject_id = p_turn_human_subject_id
        AND membership.subject_id = p_turn_human_subject_id AND membership.status = 'active'
        AND membership.revoked_at IS NULL AND connection.ownership = 'personal'
        AND connection.owner_subject_id = p_turn_human_subject_id
        AND connection.status = 'active'
        AND (
          (p_turn_human_subject_id = p_session_owner_subject_id
            AND session.owner_organization_membership_id = connection.owner_organization_membership_id
            AND (session.visibility = 'user_private' OR membership.personal_workspace_id = p_workspace_id))
          OR (p_turn_human_subject_id LIKE 'user:%%'
            AND subscription_personal_authority_v2_valid(turn.subscription_authority)
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(turn.subscription_authority->'personal') entry
              WHERE entry->>'provider' = p_provider
                AND entry->>'ownerMembershipId' = membership.id::text
                AND entry->'sharedSessionChoice'->>'sessionId' = p_session_id::text
                AND CASE WHEN entry->'sharedSessionChoice'->>'connectionId' = p_connection_id::text
                  THEN entry->>'authorityGeneration' = connection.authority_generation::text
                  ELSE turned_on_here END)
            AND EXISTS (SELECT 1 FROM workspace_memberships participant
              WHERE participant.account_id = p_account_id AND participant.workspace_id = p_workspace_id
                AND participant.subject_id = p_turn_human_subject_id))
        );

      IF NOT provider_core THEN
        authorized := false;
      ELSIF NOT opengeni_subscription_internal.subscription_compat_v2_has_entry(
        v2_snapshot, p_provider)
      THEN
        -- No v2 entry for the provider: the turn's compatibility record, for
        -- the exact owner membership and current generation, and only for
        -- the exact connections it lists.
        SELECT record.personal->0 INTO record_entry
        FROM opengeni_private.subscription_authority_compat record
        WHERE record.account_id = p_account_id AND record.workspace_id = p_workspace_id
          AND record.turn_id = p_turn_id AND record.carrier_kind = 'session_turn'
          AND record.provider = p_provider
          AND record.owner_subject_id = p_session_owner_subject_id;
        authorized := coalesce(owner_membership IS NOT NULL
          AND record_entry IS NOT NULL
          AND record_entry->>'ownerMembershipId' = owner_membership::text
          AND record_entry->>'authorityGeneration' = connection_generation::text
          AND record_entry->'connectionIds' ? p_connection_id::text
          AND coalesce((subscription_effective_settings(p_account_id, p_workspace_id)
            #>> '{values,personalConnectionsAllowed}')::boolean, false), false);
      ELSE
        -- The exact frozen v2 entry: provider, canonical owner membership and
        -- the connection's current active authority generation.
        authorized := coalesce(owner_membership IS NOT NULL
          AND v2_snapshot IS NOT NULL
          AND subscription_personal_authority_v2_valid(v2_snapshot)
          AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(v2_snapshot->'personal') entry
            WHERE entry->>'provider' = p_provider
              AND (entry->>'ownerMembershipId')::uuid = owner_membership
              -- The account the entry names keeps its frozen generation; any
              -- other one needs the owner's live switch for this workspace.
              AND CASE WHEN coalesce(
                  entry->'sharedSessionChoice'->>'connectionId', p_connection_id::text
                ) = p_connection_id::text
                THEN entry->>'authorityGeneration' = connection_generation::text
                ELSE turned_on_here END
              AND (NOT entry ? 'sharedSessionChoice' OR (
                entry->'sharedSessionChoice'->>'sessionId' = p_session_id::text
                AND p_turn_human_subject_id LIKE 'user:%%'
                AND current_setting('opengeni.shared_personal_choice_v1', true) = '1'
                AND nullif(current_setting('opengeni.subject_id', true), '') IN (
                  p_turn_human_subject_id, 'service:subscription-core')
                AND EXISTS (SELECT 1 FROM workspace_memberships participant
                  WHERE participant.account_id = p_account_id AND participant.workspace_id = p_workspace_id
                    AND participant.subject_id = p_turn_human_subject_id)))
          )
          AND coalesce((subscription_effective_settings(p_account_id, p_workspace_id)
            #>> '{values,personalConnectionsAllowed}')::boolean, false), false);
      END IF;
      IF NOT authorized OR NOT session_reference_visible(p_account_id, p_workspace_id, p_session_id)
      THEN
        DELETE FROM opengeni_private.subscription_runtime_capabilities capability
        WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
          AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND capability.capability_kind = 'personal_access'
          AND capability.account_id = p_account_id AND capability.connection_id = p_connection_id;
        RETURN false;
      END IF;
      PERFORM pg_catalog.set_config('opengeni.session_owner_subject_id', p_session_owner_subject_id, true);
      PERFORM pg_catalog.set_config('opengeni.turn_human_subject_id', p_turn_human_subject_id, true);
      RETURN true;
    END
    $function$
$create$, data_schema);

      EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.authorize_subscription_personal_placement_access(p_account_id uuid, p_workspace_id uuid, p_session_id uuid, p_turn_id uuid, p_provider text, p_owner_membership_id uuid, p_authority_generation bigint, p_session_owner_subject_id text, p_turn_human_subject_id text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
AS $function$
    DECLARE
      authority_snapshot jsonb;
      allowed boolean := false;
      minted_lifecycle boolean := false;
      minted_connections uuid[] := '{}'::uuid[];
      record_connections uuid[];
      restricted_connection uuid;
      turned_on_connections uuid[] := '{}'::uuid[];
      prior_lifecycle text := current_setting('opengeni.organization_tenancy_lifecycle', true);
      selected_entry jsonb;
      turn_found boolean;
    BEGIN
      IF p_account_id IS DISTINCT FROM nullif(current_setting('opengeni.account_id', true), '')::uuid
        OR p_workspace_id IS DISTINCT FROM nullif(current_setting('opengeni.workspace_id', true), '')::uuid
        OR nullif(current_setting('opengeni.subject_id', true), '') IS DISTINCT FROM 'service:subscription-core'
        OR p_turn_human_subject_id IS NULL
        OR p_turn_human_subject_id IS DISTINCT FROM nullif(current_setting('opengeni.initiating_human_subject_id', true), '')
        OR p_session_owner_subject_id IS NULL
        OR p_session_owner_subject_id IS DISTINCT FROM nullif(current_setting('opengeni.session_owner_subject_id', true), '')
        OR p_owner_membership_id IS NULL OR p_authority_generation IS NULL OR p_authority_generation < 1
        OR NOT coalesce(opengeni_private.subscription_provider_cutover_committed(p_provider), false)
      THEN RETURN false; END IF;

      IF NOT EXISTS (
        SELECT 1 FROM opengeni_private.subscription_runtime_capabilities capability
        WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
          AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND capability.capability_kind = 'session_access'
          AND capability.account_id = p_account_id
          AND capability.workspace_id = p_workspace_id
          AND capability.session_id = p_session_id
          AND capability.turn_id = p_turn_id
          AND capability.session_owner_subject_id = p_session_owner_subject_id
          AND capability.turn_human_subject_id = p_turn_human_subject_id
      ) THEN RETURN false; END IF;

      INSERT INTO opengeni_private.subscription_runtime_capabilities (
        backend_pid, transaction_id, capability_kind, account_id
      ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'lifecycle', p_account_id)
      ON CONFLICT (backend_pid, transaction_id, capability_kind, account_id, connection_id) DO NOTHING
      RETURNING true INTO minted_lifecycle;
      minted_lifecycle := coalesce(minted_lifecycle, false);

      SELECT turn.subscription_authority, true INTO authority_snapshot, turn_found
      FROM sessions session
      JOIN session_turns turn ON turn.account_id = session.account_id
        AND turn.workspace_id = session.workspace_id AND turn.session_id = session.id
      JOIN organization_memberships membership ON membership.account_id = session.account_id
        AND membership.id = p_owner_membership_id
        AND membership.subject_id = p_turn_human_subject_id
      WHERE session.account_id = p_account_id AND session.workspace_id = p_workspace_id
        AND session.id = p_session_id AND session.owner_subject_id = p_session_owner_subject_id
        AND turn.id = p_turn_id AND turn.initiating_human_subject_id = p_turn_human_subject_id
        AND membership.status = 'active' AND membership.revoked_at IS NULL
        AND (
          (session.owner_subject_id = p_turn_human_subject_id
            AND session.owner_organization_membership_id = p_owner_membership_id
            AND (session.visibility = 'user_private' OR membership.personal_workspace_id = p_workspace_id))
          OR (p_turn_human_subject_id LIKE 'user:%%'
            AND subscription_personal_authority_v2_valid(turn.subscription_authority)
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(turn.subscription_authority->'personal') entry
              WHERE entry->>'provider' = p_provider
                AND entry->>'ownerMembershipId' = p_owner_membership_id::text
                AND entry->>'authorityGeneration' = p_authority_generation::text
                AND entry->'sharedSessionChoice'->>'sessionId' = p_session_id::text)
            AND EXISTS (SELECT 1 FROM workspace_memberships participant
              WHERE participant.account_id = p_account_id AND participant.workspace_id = p_workspace_id
                AND participant.subject_id = p_turn_human_subject_id))
        )
        AND session_reference_visible(p_account_id, p_workspace_id, p_session_id);

      IF turn_found IS TRUE
        AND NOT opengeni_subscription_internal.subscription_compat_v2_has_entry(
          authority_snapshot, p_provider)
      THEN
        -- No v2 entry for the provider: the turn's compatibility record. Its
        -- exact connections bound everything minted below; membership and
        -- generation alone never grant a record's personal access.
        SELECT coalesce(array_agg(connection_id.value::uuid), '{}'::uuid[])
        INTO record_connections
        FROM opengeni_private.subscription_authority_compat record
        CROSS JOIN LATERAL jsonb_array_elements_text(record.personal->0->'connectionIds')
          connection_id(value)
        WHERE record.account_id = p_account_id AND record.workspace_id = p_workspace_id
          AND record.turn_id = p_turn_id AND record.carrier_kind = 'session_turn'
          AND record.provider = p_provider
          AND record.owner_subject_id = p_session_owner_subject_id
          AND record.personal->0->>'ownerMembershipId' = p_owner_membership_id::text
          AND record.personal->0->>'authorityGeneration' = p_authority_generation::text;
        allowed := cardinality(record_connections) > 0;
      ELSIF authority_snapshot IS NOT NULL
        AND subscription_personal_authority_v2_valid(authority_snapshot)
        AND authority_snapshot->>'version' = '2'
        AND jsonb_typeof(authority_snapshot->'personal') = 'array'
      THEN
        SELECT EXISTS (
          SELECT 1 FROM jsonb_array_elements(authority_snapshot->'personal') entry
          WHERE entry->>'provider' = p_provider
            AND (entry->>'ownerMembershipId')::uuid = p_owner_membership_id
            AND entry->>'authorityGeneration' = p_authority_generation::text
        ) INTO allowed;
        SELECT entry INTO selected_entry FROM jsonb_array_elements(authority_snapshot->'personal') entry
        WHERE entry->>'provider' = p_provider;
        IF selected_entry ? 'sharedSessionChoice' THEN
          IF selected_entry->'sharedSessionChoice'->>'sessionId' IS DISTINCT FROM p_session_id::text
            OR current_setting('opengeni.shared_personal_choice_v1', true) IS DISTINCT FROM '1'
            OR p_turn_human_subject_id NOT LIKE 'user:%%'
            OR NOT EXISTS (SELECT 1 FROM workspace_memberships participant
              WHERE participant.account_id = p_account_id AND participant.workspace_id = p_workspace_id
                AND participant.subject_id = p_turn_human_subject_id)
          THEN
            allowed := false;
          END IF;
          restricted_connection := (selected_entry->'sharedSessionChoice'->>'connectionId')::uuid;
          -- The owner's other accounts of this provider that they turned on
          -- for their own turns in this workspace serve the turn too (D-59).
          PERFORM pg_catalog.set_config('opengeni.organization_tenancy_lifecycle',
            'organization_membership_lifecycle', true);
          SELECT coalesce(array_agg(connection.id), '{}'::uuid[]) INTO turned_on_connections
          FROM subscription_connections connection
          WHERE connection.account_id = p_account_id AND connection.provider = p_provider
            AND connection.ownership = 'personal' AND connection.status = 'active'
            AND connection.id IS DISTINCT FROM restricted_connection
            AND connection.owner_organization_membership_id = p_owner_membership_id
            AND connection.owner_subject_id = p_turn_human_subject_id
            AND EXISTS (SELECT 1 FROM organization_user_resource_grants turned_on
              WHERE turned_on.account_id = connection.account_id
                AND turned_on.authority_id = connection.authority_id
                AND turned_on.owner_organization_membership_id = connection.owner_organization_membership_id
                AND turned_on.workspace_id = p_workspace_id
                AND turned_on.action = 'subscription_connection.use'
                AND turned_on.mode = 'always' AND turned_on.context = 'workspace_shared'
                AND turned_on.status = 'active' AND turned_on.revoked_at IS NULL
                AND (turned_on.expires_at IS NULL OR turned_on.expires_at > pg_catalog.clock_timestamp()));
          PERFORM pg_catalog.set_config('opengeni.organization_tenancy_lifecycle',
            coalesce(prior_lifecycle, ''), true);
          record_connections := ARRAY[restricted_connection] || turned_on_connections;
        END IF;
      END IF;
      IF NOT allowed OR NOT coalesce((subscription_effective_settings(
        p_account_id, p_workspace_id
      ) #>> '{values,personalConnectionsAllowed}')::boolean, false) THEN
        IF minted_lifecycle THEN
          DELETE FROM opengeni_private.subscription_runtime_capabilities capability
          WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
            AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
            AND capability.capability_kind = 'lifecycle' AND capability.account_id = p_account_id;
        END IF;
        RETURN false;
      END IF;

      -- Authorities identify exact personal resource IDs. Mint temporary
      -- per-connection capabilities only for those whose current authority
      -- generation matches the frozen v2 generation, then remove any whose
      -- connection row does not prove the same owner/provider/generation.
      -- Never rewrite or remove a capability the caller already held for a
      -- connection (for example an earlier v1 Claude authorization in the
      -- same transaction): conflicts are left untouched, and every cleanup
      -- below is limited to the rows this call inserted.
      WITH inserted AS (
        INSERT INTO opengeni_private.subscription_runtime_capabilities (
          backend_pid, transaction_id, capability_kind, account_id, workspace_id,
          session_id, turn_id, connection_id, provider,
          session_owner_subject_id, turn_human_subject_id
        )
        SELECT pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'personal_access',
          p_account_id, p_workspace_id, p_session_id, p_turn_id, authority.resource_id,
          p_provider, p_session_owner_subject_id, p_turn_human_subject_id
        FROM organization_user_resource_authorities authority
        WHERE authority.account_id = p_account_id
          AND authority.organization_membership_id = p_owner_membership_id
          AND authority.resource_kind = 'subscription_connection'
          AND (authority.generation = p_authority_generation
            OR authority.resource_id = ANY (turned_on_connections))
          AND authority.status = 'active' AND authority.revoked_at IS NULL
          AND (record_connections IS NULL OR authority.resource_id = ANY (record_connections))
        ON CONFLICT (backend_pid, transaction_id, capability_kind, account_id, connection_id)
        DO NOTHING
        RETURNING connection_id
      )
      SELECT coalesce(array_agg(inserted.connection_id), '{}'::uuid[])
        INTO minted_connections FROM inserted;

      DELETE FROM opengeni_private.subscription_runtime_capabilities capability
      WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
        AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
        AND capability.capability_kind = 'personal_access'
        AND capability.account_id = p_account_id AND capability.workspace_id = p_workspace_id
        AND capability.connection_id = ANY (minted_connections)
        AND capability.session_id = p_session_id AND capability.turn_id = p_turn_id
        AND capability.provider = p_provider
        AND capability.session_owner_subject_id = p_session_owner_subject_id
        AND capability.turn_human_subject_id = p_turn_human_subject_id
        AND NOT EXISTS (
          SELECT 1 FROM subscription_connections connection
          JOIN organization_user_resource_authorities authority
            ON authority.id = connection.authority_id
            AND authority.account_id = connection.account_id
            AND authority.organization_membership_id = p_owner_membership_id
            AND authority.resource_kind = 'subscription_connection'
            AND authority.resource_id = connection.id
            AND authority.generation = connection.authority_generation
            AND authority.status = 'active' AND authority.revoked_at IS NULL
          WHERE connection.account_id = capability.account_id
            AND connection.id = capability.connection_id
            AND connection.provider = p_provider AND connection.ownership = 'personal'
            AND connection.owner_organization_membership_id = p_owner_membership_id
            AND connection.owner_subject_id = p_turn_human_subject_id
            AND (connection.authority_generation = p_authority_generation
              OR connection.id = ANY (turned_on_connections))
            AND connection.status = 'active'
        );

      SELECT EXISTS (
        SELECT 1 FROM opengeni_private.subscription_runtime_capabilities capability
        JOIN subscription_connections connection ON connection.account_id = capability.account_id
          AND connection.id = capability.connection_id AND connection.provider = capability.provider
        WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
          AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND capability.capability_kind = 'personal_access'
          AND capability.account_id = p_account_id AND capability.workspace_id = p_workspace_id
          AND capability.session_id = p_session_id AND capability.turn_id = p_turn_id
          AND capability.provider = p_provider
          AND capability.session_owner_subject_id = p_session_owner_subject_id
          AND capability.turn_human_subject_id = p_turn_human_subject_id
          AND connection.ownership = 'personal'
          AND connection.owner_organization_membership_id = p_owner_membership_id
          AND (connection.authority_generation = p_authority_generation
            OR connection.id = ANY (turned_on_connections))
          AND (record_connections IS NULL OR connection.id = ANY (record_connections))
          AND opengeni_private.subscription_personal_connection_visible(
            p_account_id, connection.id, p_owner_membership_id,
            p_session_owner_subject_id, p_turn_human_subject_id, p_provider
          )
      ) INTO allowed;

      IF minted_lifecycle THEN
        DELETE FROM opengeni_private.subscription_runtime_capabilities capability
        WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
          AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND capability.capability_kind = 'lifecycle' AND capability.account_id = p_account_id;
      END IF;
      IF NOT allowed THEN
        DELETE FROM opengeni_private.subscription_runtime_capabilities capability
        WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
          AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND capability.capability_kind = 'personal_access'
          AND capability.account_id = p_account_id AND capability.workspace_id = p_workspace_id
          AND capability.connection_id = ANY (minted_connections)
          AND capability.session_id = p_session_id AND capability.turn_id = p_turn_id
          AND capability.provider = p_provider
          AND capability.session_owner_subject_id = p_session_owner_subject_id
          AND capability.turn_human_subject_id = p_turn_human_subject_id;
        RETURN false;
      END IF;
      PERFORM pg_catalog.set_config('opengeni.session_owner_subject_id', p_session_owner_subject_id, true);
      PERFORM pg_catalog.set_config('opengeni.turn_human_subject_id', p_turn_human_subject_id, true);
      RETURN true;
    END
    $function$
$create$, data_schema);

      EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.guard_subscription_connection_reference()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
AS $function$BEGIN
  -- Opengeni: an owner trigger lends its owner's rights to no other table owner.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class relation
    WHERE relation.oid OPERATOR(pg_catalog.=) TG_RELID
      AND pg_catalog.pg_has_role(relation.relowner, CURRENT_USER, 'USAGE')
  ) THEN
    RAISE EXCEPTION 'trigger %% runs only on tables whose owner holds its function''s rights', TG_NAME
      USING ERRCODE = '42501';
  END IF;

DECLARE
  session_owner text;
  session_owner_membership uuid;
  turn_human text;
  target subscription_connections%%ROWTYPE;
  visible boolean;
  personal_authorized boolean := false;
  ownerless_session boolean := false;
  turned_on_here boolean := false;
  prior_lifecycle text := current_setting('opengeni.organization_tenancy_lifecycle', true);
BEGIN
  IF NEW.connection_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.account_id IS DISTINCT FROM nullif(current_setting('opengeni.account_id', true), '')::uuid
    OR NEW.workspace_id IS DISTINCT FROM nullif(current_setting('opengeni.workspace_id', true), '')::uuid
    OR NOT session_reference_visible(NEW.account_id, NEW.workspace_id, NEW.session_id)
  THEN
    RAISE EXCEPTION 'subscription connection target is outside the visible session'
      USING ERRCODE = '42501';
  END IF;
  SELECT session.owner_subject_id, session.owner_organization_membership_id
    INTO session_owner, session_owner_membership
  FROM sessions session
  WHERE session.account_id = NEW.account_id AND session.workspace_id = NEW.workspace_id
    AND session.id = NEW.session_id;
  IF NOT FOUND OR (session_owner IS NULL) <> (session_owner_membership IS NULL) THEN
    RAISE EXCEPTION 'subscription session owner authority is unavailable or malformed'
      USING ERRCODE = '42501';
  END IF;
  ownerless_session := session_owner IS NULL;

  IF TG_TABLE_NAME = 'subscription_leases' THEN
    SELECT turn.initiating_human_subject_id INTO turn_human
    FROM session_turns turn
    WHERE turn.account_id = NEW.account_id AND turn.workspace_id = NEW.workspace_id
      AND turn.session_id = NEW.session_id AND turn.id = NEW.turn_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'subscription lease turn is not in the referenced session'
        USING ERRCODE = '42501';
    END IF;
    IF ownerless_session THEN
      IF NOT opengeni_private.authorize_subscription_ownerless_session_access(
        NEW.account_id, NEW.workspace_id, NEW.session_id, NEW.turn_id
      ) THEN
        RAISE EXCEPTION 'ownerless subscription lease turn is not authorized for this session'
          USING ERRCODE = '42501';
      END IF;
    ELSIF turn_human IS NULL THEN
      IF NOT opengeni_private.authorize_subscription_service_session_access(
        NEW.account_id, NEW.workspace_id, NEW.session_id, NEW.turn_id, session_owner
      ) THEN
        RAISE EXCEPTION 'non-human subscription lease turn is not authorized for this session'
          USING ERRCODE = '42501';
      END IF;
      turn_human := session_owner;
    ELSIF NOT opengeni_private.authorize_subscription_session_access(
      NEW.account_id, NEW.workspace_id, NEW.session_id, NEW.turn_id, session_owner, turn_human
    ) THEN
      RAISE EXCEPTION 'subscription lease turn is not authorized for this session'
        USING ERRCODE = '42501';
    END IF;
    IF NOT ownerless_session THEN
      personal_authorized := opengeni_private.authorize_subscription_personal_access(
        NEW.account_id, NEW.workspace_id, NEW.session_id, NEW.turn_id, NEW.connection_id,
        NEW.provider, session_owner, turn_human
      );
    END IF;
  ELSE
    -- Bindings have no turn id, so there is no exact ownerless turn to verify.
    -- Keep ownerless binding writes fail-closed until that contract is explicit.
    IF ownerless_session THEN
      RAISE EXCEPTION 'ownerless subscription bindings require an exact accepted turn'
        USING ERRCODE = '42501';
    END IF;
    turn_human := nullif(current_setting('opengeni.initiating_human_subject_id', true), '');
    IF turn_human IS NULL THEN
      RAISE EXCEPTION 'subscription binding requires an initiating human'
        USING ERRCODE = '42501';
    END IF;
    INSERT INTO opengeni_private.subscription_runtime_capabilities (
      backend_pid, transaction_id, capability_kind, account_id, workspace_id,
      session_id, connection_id, provider, session_owner_subject_id, turn_human_subject_id
    ) VALUES (
      pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'binding_access',
      NEW.account_id, NEW.workspace_id, NEW.session_id, NEW.connection_id, NEW.provider,
      session_owner, turn_human
    )
    ON CONFLICT (backend_pid, transaction_id, capability_kind, account_id, connection_id)
    DO UPDATE SET workspace_id = EXCLUDED.workspace_id, session_id = EXCLUDED.session_id,
      provider = EXCLUDED.provider,
      session_owner_subject_id = EXCLUDED.session_owner_subject_id,
      turn_human_subject_id = EXCLUDED.turn_human_subject_id;
    PERFORM pg_catalog.set_config('opengeni.session_owner_subject_id', session_owner, true);
    PERFORM pg_catalog.set_config('opengeni.turn_human_subject_id', turn_human, true);
  END IF;

  SELECT connection.* INTO target
  FROM subscription_connections connection
  WHERE connection.account_id = NEW.account_id AND connection.id = NEW.connection_id
    AND connection.provider = NEW.provider AND connection.status = 'active';
  IF NOT FOUND OR NOT opengeni_private.subscription_connection_visible(
    NEW.account_id, NEW.workspace_id, target.id, target.ownership, target.scope_kind,
    target.owner_organization_membership_id, target.owner_subject_id, target.provider
  ) THEN
    RAISE EXCEPTION 'subscription connection is not in the session eligible pool'
      USING ERRCODE = '42501';
  END IF;
  IF ownerless_session AND (target.ownership <> 'shared'
    OR target.scope_kind NOT IN ('organization', 'workspaces')) THEN
    RAISE EXCEPTION 'ownerless subscription sessions require organization- or workspace-scoped shared connections'
      USING ERRCODE = '42501';
  END IF;
  IF target.ownership = 'personal' AND TG_TABLE_NAME = 'subscription_leases'
    AND (ownerless_session OR NOT personal_authorized OR NOT coalesce((subscription_effective_settings(
      NEW.account_id, NEW.workspace_id
    ) #>> '{values,personalConnectionsAllowed}')::boolean, false)) THEN
    RAISE EXCEPTION 'personal subscription lease lacks current settings or frozen user authority'
      USING ERRCODE = '42501';
  END IF;
  IF target.ownership = 'personal' AND TG_TABLE_NAME = 'subscription_session_bindings' THEN
    PERFORM pg_catalog.set_config('opengeni.organization_tenancy_lifecycle',
      'organization_membership_lifecycle', true);
    turned_on_here := EXISTS (SELECT 1 FROM organization_user_resource_grants turned_on
        WHERE turned_on.account_id = target.account_id
          AND turned_on.authority_id = target.authority_id
          AND turned_on.owner_organization_membership_id = target.owner_organization_membership_id
          AND turned_on.workspace_id = NEW.workspace_id
          AND turned_on.action = 'subscription_connection.use'
          AND turned_on.mode = 'always' AND turned_on.context = 'workspace_shared'
          AND turned_on.status = 'active' AND turned_on.revoked_at IS NULL
          AND (turned_on.expires_at IS NULL OR turned_on.expires_at > pg_catalog.clock_timestamp()));
    PERFORM pg_catalog.set_config('opengeni.organization_tenancy_lifecycle',
      coalesce(prior_lifecycle, ''), true);
    SELECT EXISTS (
      SELECT 1 FROM sessions session
      JOIN organization_memberships membership ON membership.account_id = session.account_id
        AND membership.id = target.owner_organization_membership_id
        AND membership.subject_id = turn_human
      JOIN organization_user_resource_authorities authority
        ON authority.id = target.authority_id AND authority.account_id = target.account_id
        AND authority.organization_membership_id = membership.id
        AND authority.resource_kind = target.authority_resource_kind
        AND authority.resource_id = target.id
        AND authority.generation = target.authority_generation
        AND authority.status = 'active' AND authority.revoked_at IS NULL
      WHERE session.account_id = NEW.account_id AND session.workspace_id = NEW.workspace_id
        AND session.id = NEW.session_id AND target.owner_subject_id = turn_human
        AND membership.status = 'active' AND membership.revoked_at IS NULL
        AND (
          (session.owner_subject_id = turn_human
            AND (session.visibility = 'user_private' OR membership.personal_workspace_id = NEW.workspace_id))
          OR (session.visibility = 'workspace_shared'
            AND turn_human LIKE 'user:%%'
            AND EXISTS (SELECT 1 FROM workspace_memberships participant
              WHERE participant.account_id = NEW.account_id AND participant.workspace_id = NEW.workspace_id
                AND participant.subject_id = turn_human)
            AND ((NEW.choice = 'explicit'
                AND nullif(current_setting('opengeni.subject_id', true), '') = turn_human)
              OR EXISTS (SELECT 1 FROM opengeni_private.subscription_runtime_capabilities accepted
                WHERE accepted.backend_pid = pg_catalog.pg_backend_pid()
                  AND accepted.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
                  AND accepted.capability_kind = 'personal_access'
                  AND accepted.account_id = NEW.account_id AND accepted.workspace_id = NEW.workspace_id
                  AND accepted.session_id = NEW.session_id AND accepted.turn_id IS NOT NULL
                  AND accepted.connection_id = target.id AND accepted.provider = target.provider
                  AND accepted.session_owner_subject_id = session_owner
                  AND accepted.turn_human_subject_id = turn_human
                  -- An automatic binding needs the placed turn to have frozen
                  -- an own account for this session (D-53): this exact one,
                  -- or another while this one is turned on here (D-59).
                  AND (NEW.choice = 'explicit' OR EXISTS (
                    SELECT 1 FROM session_turns turn,
                      jsonb_array_elements(CASE
                        WHEN jsonb_typeof(turn.subscription_authority->'personal') = 'array'
                        THEN turn.subscription_authority->'personal' ELSE '[]'::jsonb
                      END) entry
                    WHERE turn.account_id = accepted.account_id
                      AND turn.workspace_id = accepted.workspace_id
                      AND turn.session_id = accepted.session_id AND turn.id = accepted.turn_id
                      AND turn.initiating_human_subject_id = turn_human
                      AND entry->>'provider' = target.provider
                      AND entry->'sharedSessionChoice'->>'sessionId' = NEW.session_id::text
                      AND (turned_on_here
                        OR entry->'sharedSessionChoice'->>'connectionId' = target.id::text))))))
        )
    ) INTO visible;
    IF NOT visible OR NOT coalesce((subscription_effective_settings(
      NEW.account_id, NEW.workspace_id
    ) #>> '{values,personalConnectionsAllowed}')::boolean, false) THEN
      RAISE EXCEPTION 'personal subscription connection is not eligible for this session'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
END
$function$
$create$, data_schema);

      EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.recover_subscription_core_connection_health(p_provider text, p_account_id uuid, p_workspace_id uuid, p_session_id uuid, p_turn_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
AS $function$
    DECLARE
      capability_owner text;
      capability_human text;
      target uuid;
      recovered integer := 0;
      targets uuid[];
      prior_lifecycle text := current_setting('opengeni.organization_tenancy_lifecycle', true);
    BEGIN
      IF p_account_id IS DISTINCT FROM nullif(current_setting('opengeni.account_id', true), '')::uuid
        OR p_workspace_id IS DISTINCT FROM nullif(current_setting('opengeni.workspace_id', true), '')::uuid
        OR p_session_id IS NULL OR p_turn_id IS NULL
      THEN RETURN 0; END IF;
      IF NOT coalesce(
        opengeni_private.subscription_provider_cutover_committed(p_provider), false
      ) THEN RETURN 0; END IF;
      SELECT capability.session_owner_subject_id, capability.turn_human_subject_id
        INTO capability_owner, capability_human
      FROM opengeni_private.subscription_runtime_capabilities capability
      WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
        AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
        AND capability.capability_kind = 'session_access'
        AND capability.account_id = p_account_id
        AND capability.workspace_id = p_workspace_id
        AND capability.session_id = p_session_id
        AND capability.turn_id = p_turn_id;
      IF NOT FOUND THEN RETURN 0; END IF;

      PERFORM pg_catalog.set_config('opengeni.organization_tenancy_lifecycle',
        'organization_membership_lifecycle', true);
      SELECT coalesce(array_agg(connection.id ORDER BY connection.id), '{}')
        INTO targets
        FROM subscription_connections connection
        WHERE connection.account_id = p_account_id AND connection.provider = p_provider
          AND connection.kind = opengeni_private.subscription_core_connection_kind(p_provider) AND connection.status = 'error'
          AND connection.health_retry_at IS NOT NULL
          AND connection.health_retry_at <= pg_catalog.clock_timestamp()
          AND CASE
            WHEN connection.ownership = 'personal' THEN
              capability_owner IS NOT NULL
              AND connection.owner_subject_id = capability_human
              AND EXISTS (
                SELECT 1 FROM organization_memberships membership
                WHERE membership.id = connection.owner_organization_membership_id
                  AND membership.account_id = p_account_id
                  AND membership.subject_id = capability_human
                  AND membership.status = 'active' AND membership.revoked_at IS NULL
              )
              AND EXISTS (
                SELECT 1 FROM session_turns turn,
                  jsonb_array_elements(CASE
                    WHEN jsonb_typeof(turn.subscription_authority->'personal') = 'array'
                    THEN turn.subscription_authority->'personal' ELSE '[]'::jsonb
                  END) entry
                WHERE turn.account_id = p_account_id AND turn.workspace_id = p_workspace_id
                  AND turn.session_id = p_session_id AND turn.id = p_turn_id
                  AND turn.initiating_human_subject_id = capability_human
                  AND turn.subscription_authority->>'version' = '2'
                  AND entry->>'provider' = p_provider
                  AND entry->>'ownerMembershipId' = connection.owner_organization_membership_id::text
                  AND CASE WHEN coalesce(
                      entry->'sharedSessionChoice'->>'connectionId', connection.id::text
                    ) = connection.id::text
                    THEN entry->>'authorityGeneration' = connection.authority_generation::text
                    ELSE EXISTS (SELECT 1 FROM organization_user_resource_grants turned_on
                        WHERE turned_on.account_id = connection.account_id
                          AND turned_on.authority_id = connection.authority_id
                          AND turned_on.owner_organization_membership_id = connection.owner_organization_membership_id
                          AND turned_on.workspace_id = p_workspace_id
                          AND turned_on.action = 'subscription_connection.use'
                          AND turned_on.mode = 'always' AND turned_on.context = 'workspace_shared'
                          AND turned_on.status = 'active' AND turned_on.revoked_at IS NULL
                          AND (turned_on.expires_at IS NULL OR turned_on.expires_at > pg_catalog.clock_timestamp())) END
                  AND (CASE WHEN entry ? 'sharedSessionChoice' THEN
                    capability_human LIKE 'user:%%'
                    AND current_setting('opengeni.shared_personal_choice_v1', true) = '1'
                    AND subscription_personal_authority_v2_valid(turn.subscription_authority)
                    AND entry->'sharedSessionChoice'->>'sessionId' = p_session_id::text
                    AND coalesce((subscription_effective_settings(p_account_id, p_workspace_id)
                      #>> '{values,personalConnectionsAllowed}')::boolean, false)
                    AND EXISTS (SELECT 1 FROM workspace_memberships participant
                      WHERE participant.account_id = p_account_id AND participant.workspace_id = p_workspace_id
                        AND participant.subject_id = capability_human)
                    AND EXISTS (SELECT 1 FROM organization_user_resource_authorities authority
                      WHERE authority.id = connection.authority_id AND authority.account_id = p_account_id
                        AND authority.organization_membership_id = connection.owner_organization_membership_id
                        AND authority.resource_kind = 'subscription_connection' AND authority.resource_id = connection.id
                        AND authority.generation = connection.authority_generation
                        AND authority.status = 'active' AND authority.revoked_at IS NULL)
                    ELSE capability_human IS NOT DISTINCT FROM capability_owner END)
              )
            WHEN connection.ownership = 'shared' THEN
              opengeni_private.subscription_connection_visible(
                p_account_id, p_workspace_id, connection.id, connection.ownership,
                connection.scope_kind, connection.owner_organization_membership_id,
                connection.owner_subject_id, connection.provider
              )
            ELSE false
          END
        ;
      PERFORM pg_catalog.set_config('opengeni.organization_tenancy_lifecycle',
        coalesce(prior_lifecycle, ''), true);
      FOREACH target IN ARRAY targets LOOP
        INSERT INTO opengeni_private.subscription_runtime_capabilities (
          backend_pid, transaction_id, capability_kind, account_id, workspace_id,
          session_id, turn_id, connection_id, provider,
          session_owner_subject_id, turn_human_subject_id
        ) VALUES (
          pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'refresh_write',
          p_account_id, p_workspace_id, p_session_id, p_turn_id, target, p_provider,
          capability_owner, capability_human
        ) ON CONFLICT (backend_pid, transaction_id, capability_kind, account_id, connection_id)
          DO NOTHING;
        UPDATE subscription_connections
        SET status = 'active', last_error = NULL, health_retry_at = NULL,
            version = version + 1, updated_at = pg_catalog.clock_timestamp()
        WHERE account_id = p_account_id AND id = target AND provider = p_provider
          AND status = 'error' AND health_retry_at IS NOT NULL
          AND health_retry_at <= pg_catalog.clock_timestamp();
        IF FOUND THEN recovered := recovered + 1; END IF;
        DELETE FROM opengeni_private.subscription_runtime_capabilities capability
        WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
          AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND capability.capability_kind = 'refresh_write'
          AND capability.account_id = p_account_id
          AND capability.connection_id = target;
      END LOOP;
      RETURN recovered;
    END
    $function$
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
