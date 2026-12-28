-- deployment-mode: rolling
-- One refresh of a subscription connection's OAuth token at a time, without
-- holding a database connection while the provider answers.
--
-- A refresh held one transaction open through the provider call: the refresh
-- lock and the one-shot authorization to store the new token both lived in
-- it. The authorization can now outlive the transaction as a lease on the
-- connection's row. The begin_* definers check access exactly as before and
-- turn it into a lease; the caller commits, calls the provider, and in a new
-- transaction persist_subscription_core_refresh_with_plan or
-- fail_subscription_core_connection_refresh, called without a session, accept
-- the lease in place of the one-shot authorization (packages/db/src/subscription-core/refresh-lease.ts).
--
-- refresh_lease_owner, _generation, _expires_at: the current claim. The
--   generation only grows. Without an owner nobody is refreshing; an expiry
--   still in the future is then the pause after a failed attempt.
-- refresh_lease_failures: attempts that failed since the last stored
--   credential. The pause grows with it.
-- The refresh-generation trigger clears a lease whenever the credential
-- changes, whoever writes it, and when its holder ends the sign-in.
--
-- A caller opts in per transaction, so no signature changes:
--   opengeni.subscription_refresh_claim = '<owner>:<refresh generation it read>:<failures it saw or empty>'
--     begin_* claims. opengeni.subscription_refresh_claim_result says how it
--     went: 'claimed:<lease generation>', 'held:<failures>', 'paused',
--     'failed' (the attempt it waited for did) or 'changed'. A row is
--     returned only when claimed.
--   opengeni.subscription_refresh_settle = '<owner>:<lease generation>'
--     persist stores, fail ends the sign-in, and persist without a credential
--     gives the lease back after a failed attempt. With ':renew' appended,
--     persist without a credential extends the lease instead and returns
--     whether the row still carries it. A holder on the organization route has
--     no workspace and passes any one id as both setting and argument.
--
-- A lease lasts 60 seconds and its holder renews it until the provider
-- answers, so a process that died is replaced within 60 seconds.
--
-- Rolling: the previous release sets neither, so its refreshes run as before,
-- in one transaction under the refresh lock; a claim takes the same lock and
-- cannot start meanwhile. In the other direction begin_* waits for a live
-- lease, as it waited for the lock, and then reads the new credential. An
-- organization administrator's usage read is the one refresh that reads the
-- row directly: the restrictive policy refuses it with lock_not_available
-- while a lease is live. begin_* waits up to 65 seconds, longer than a dead
-- holder's lease. Outside a turn it waits before it takes the refresh lock, so
-- model requests on the connection go on meanwhile; a turn of the previous
-- release already holds the lock when it calls, so they wait with it. After a rollback, a lease nobody settled
-- ends within 60 seconds.
--
-- Nullable or constant-default columns: no rewrite and no backfill. ALTER
-- TABLE and CREATE POLICY hold ACCESS EXCLUSIVE for an instant; the runner
-- bounds and retries the wait.
ALTER TABLE subscription_connections
  ADD COLUMN IF NOT EXISTS refresh_lease_owner uuid,
  ADD COLUMN IF NOT EXISTS refresh_lease_generation bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS refresh_lease_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS refresh_lease_failures integer NOT NULL DEFAULT 0;

COMMENT ON COLUMN subscription_connections.refresh_lease_owner IS
  'The process call currently exchanging this connection''s refresh token (subscription-core/refresh-lease.ts); null when nobody is.';

DO $install$
DECLARE
  data_schema text := current_schema();
BEGIN
  -- The helpers run inside the begin, persist and fail definers, as
  -- their owner. The runtime role cannot call them. Row access goes through
  -- the refresh_write capability, as the refresh writes themselves do.
  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_subscription_internal.set_subscription_refresh_row_access(p_provider text, p_account_id uuid, p_workspace_id uuid, p_connection_id uuid, p_open boolean) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    AS $body$
    BEGIN
      DELETE FROM opengeni_private.subscription_runtime_capabilities capability
      WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
        AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
        AND capability.capability_kind = 'refresh_write'
        AND capability.account_id = p_account_id
        AND capability.connection_id = p_connection_id;
      IF p_open THEN
        INSERT INTO opengeni_private.subscription_runtime_capabilities (
          backend_pid, transaction_id, capability_kind, account_id, workspace_id,
          connection_id, provider
        ) VALUES (
          pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'refresh_write',
          p_account_id, p_workspace_id, p_connection_id, p_provider
        );
      END IF;
    END
    $body$
  $create$, data_schema);

  -- A caller that knows no leases waits for a live one. Outside a turn,
  -- begin_* calls this before it takes the refresh lock, which model requests
  -- share, and every begin_* calls it under the lock, for a claim made in
  -- between. A turn's caller took the lock before begin_*.
  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_subscription_internal.await_subscription_refresh_lease(p_provider text, p_account_id uuid, p_workspace_id uuid, p_connection_id uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    AS $body$
    DECLARE
      wait_until timestamptz := pg_catalog.clock_timestamp() + interval '65 seconds';
      live boolean;
    BEGIN
      IF nullif(current_setting('opengeni.subscription_refresh_claim', true), '') IS NOT NULL
      THEN RETURN; END IF;
      PERFORM opengeni_subscription_internal.set_subscription_refresh_row_access(
        p_provider, p_account_id, p_workspace_id, p_connection_id, true);
      LOOP
        SELECT connection.refresh_lease_owner IS NOT NULL
            AND connection.refresh_lease_expires_at > pg_catalog.clock_timestamp()
          INTO live
        FROM subscription_connections connection
        WHERE connection.account_id = p_account_id AND connection.id = p_connection_id
          AND connection.provider = p_provider;
        EXIT WHEN live IS DISTINCT FROM true;
        IF pg_catalog.clock_timestamp() >= wait_until THEN
          RAISE EXCEPTION 'another process is refreshing this subscription connection'
            USING ERRCODE = 'lock_not_available';
        END IF;
        PERFORM pg_catalog.pg_sleep(0.1);
      END LOOP;
      PERFORM opengeni_subscription_internal.set_subscription_refresh_row_access(
        p_provider, p_account_id, p_workspace_id, p_connection_id, false);
    END
    $body$
  $create$, data_schema);

  -- After begin_* authorized the caller. True: go on (no claim asked for, or
  -- claimed). A claim consumes the one-shot authorization begin_* minted.
  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_subscription_internal.claim_subscription_refresh_lease(p_authorization text, p_provider text, p_account_id uuid, p_workspace_id uuid, p_connection_id uuid) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    AS $body$
    DECLARE
      claim text := nullif(current_setting('opengeni.subscription_refresh_claim', true), '');
      seen_failures integer;
      current_row record;
      result text;
    BEGIN
      IF claim IS NULL THEN RETURN true; END IF;
      seen_failures := nullif(pg_catalog.split_part(claim, ':', 3), '')::integer;
      DELETE FROM opengeni_private.subscription_runtime_capabilities capability
      WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
        AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
        AND capability.capability_kind = p_authorization
        AND capability.account_id = p_account_id
        AND capability.connection_id = p_connection_id;
      PERFORM opengeni_subscription_internal.set_subscription_refresh_row_access(
        p_provider, p_account_id, p_workspace_id, p_connection_id, true);
      SELECT connection.refresh_generation, connection.refresh_lease_owner,
          connection.refresh_lease_failures,
          coalesce(connection.refresh_lease_expires_at > pg_catalog.clock_timestamp(), false) AS live
        INTO current_row
      FROM subscription_connections connection
      WHERE connection.account_id = p_account_id AND connection.id = p_connection_id
        AND connection.provider = p_provider
      FOR NO KEY UPDATE;
      IF NOT FOUND
        OR current_row.refresh_generation <> pg_catalog.split_part(claim, ':', 2)::bigint
      THEN
        result := 'changed';
      ELSIF current_row.refresh_lease_failures > seen_failures THEN
        result := 'failed';
      ELSIF current_row.live THEN
        result := CASE WHEN current_row.refresh_lease_owner IS NULL THEN 'paused'
          ELSE 'held:' || current_row.refresh_lease_failures END;
      ELSE
        UPDATE subscription_connections connection
        SET refresh_lease_owner = pg_catalog.split_part(claim, ':', 1)::uuid,
            refresh_lease_generation = connection.refresh_lease_generation + 1,
            refresh_lease_expires_at = pg_catalog.clock_timestamp() + interval '60 seconds'
        WHERE connection.account_id = p_account_id AND connection.id = p_connection_id
          AND connection.provider = p_provider
        RETURNING 'claimed:' || connection.refresh_lease_generation INTO result;
      END IF;
      PERFORM opengeni_subscription_internal.set_subscription_refresh_row_access(
        p_provider, p_account_id, p_workspace_id, p_connection_id, false);
      PERFORM pg_catalog.set_config('opengeni.subscription_refresh_claim_result', result, true);
      RETURN result LIKE 'claimed:%%';
    END
    $body$
  $create$, data_schema);

  -- Mints the one-shot authorization to store the answer again, for the
  -- holder of the lease. The lease is the proof: access was checked when it
  -- was claimed, and a new token must not be lost because access ended while
  -- the provider answered. A late answer is still welcome while nobody else
  -- claimed since.
  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_subscription_internal.resume_subscription_refresh_lease(p_provider text, p_account_id uuid, p_workspace_id uuid, p_connection_id uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    AS $body$
    DECLARE
      lease text := nullif(current_setting('opengeni.subscription_refresh_settle', true), '');
      holds boolean;
    BEGIN
      IF lease IS NULL THEN RETURN; END IF;
      PERFORM opengeni_subscription_internal.set_subscription_refresh_row_access(
        p_provider, p_account_id, p_workspace_id, p_connection_id, true);
      SELECT true INTO holds
      FROM subscription_connections connection
      WHERE connection.account_id = p_account_id AND connection.id = p_connection_id
        AND connection.provider = p_provider
        AND connection.refresh_lease_owner = pg_catalog.split_part(lease, ':', 1)::uuid
        AND connection.refresh_lease_generation = pg_catalog.split_part(lease, ':', 2)::bigint
      FOR NO KEY UPDATE;
      PERFORM opengeni_subscription_internal.set_subscription_refresh_row_access(
        p_provider, p_account_id, p_workspace_id, p_connection_id, false);
      IF holds IS DISTINCT FROM true THEN RETURN; END IF;
      INSERT INTO opengeni_private.subscription_runtime_capabilities (
        backend_pid, transaction_id, capability_kind, account_id, workspace_id,
        connection_id, provider
      ) VALUES (
        pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(),
        'connection_refresh_authorized', p_account_id, p_workspace_id, p_connection_id, p_provider
      ) ON CONFLICT (backend_pid, transaction_id, capability_kind, account_id, connection_id)
        DO NOTHING;
    END
    $body$
  $create$, data_schema);

  -- After a failed attempt: nobody asks the provider again before a pause of
  -- 1, 2, 4 and then 8 seconds.
  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_subscription_internal.release_subscription_refresh_lease(p_provider text, p_account_id uuid, p_workspace_id uuid, p_connection_id uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    AS $body$
    DECLARE
      lease text := nullif(current_setting('opengeni.subscription_refresh_settle', true), '');
    BEGIN
      IF lease IS NULL THEN RETURN; END IF;
      PERFORM opengeni_subscription_internal.set_subscription_refresh_row_access(
        p_provider, p_account_id, p_workspace_id, p_connection_id, true);
      UPDATE subscription_connections connection
      SET refresh_lease_owner = NULL,
          refresh_lease_expires_at = pg_catalog.clock_timestamp()
            + pg_catalog.power(2, least(connection.refresh_lease_failures, 3)) * interval '1 second',
          refresh_lease_failures = connection.refresh_lease_failures + 1
      WHERE connection.account_id = p_account_id AND connection.id = p_connection_id
        AND connection.provider = p_provider
        AND connection.refresh_lease_owner = pg_catalog.split_part(lease, ':', 1)::uuid
        AND connection.refresh_lease_generation = pg_catalog.split_part(lease, ':', 2)::bigint;
      PERFORM opengeni_subscription_internal.set_subscription_refresh_row_access(
        p_provider, p_account_id, p_workspace_id, p_connection_id, false);
    END
    $body$
  $create$, data_schema);

  -- The holder is still at work. Takes the row alone, never the refresh lock:
  -- a previous release waiting for this lease holds that lock.
  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_subscription_internal.renew_subscription_refresh_lease(p_provider text, p_account_id uuid, p_workspace_id uuid, p_connection_id uuid) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    AS $body$
    DECLARE
      lease text := nullif(current_setting('opengeni.subscription_refresh_settle', true), '');
      renewed boolean;
    BEGIN
      IF lease IS NULL THEN RETURN false; END IF;
      PERFORM opengeni_subscription_internal.set_subscription_refresh_row_access(
        p_provider, p_account_id, p_workspace_id, p_connection_id, true);
      UPDATE subscription_connections connection
      SET refresh_lease_expires_at = pg_catalog.clock_timestamp() + interval '60 seconds'
      WHERE connection.account_id = p_account_id AND connection.id = p_connection_id
        AND connection.provider = p_provider
        AND connection.refresh_lease_owner = pg_catalog.split_part(lease, ':', 1)::uuid
        AND connection.refresh_lease_generation = pg_catalog.split_part(lease, ':', 2)::bigint;
      renewed := FOUND;
      PERFORM opengeni_subscription_internal.set_subscription_refresh_row_access(
        p_provider, p_account_id, p_workspace_id, p_connection_id, false);
      RETURN renewed;
    END
    $body$
  $create$, data_schema);

  -- The definers below are their current versions plus the lease calls.
  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.begin_subscription_core_refresh(p_provider text, p_account_id uuid, p_workspace_id uuid, p_session_id uuid, p_turn_id uuid, p_session_owner_subject_id text, p_turn_human_subject_id text, p_connection_id uuid, p_holder_id text, p_lease_generation bigint) RETURNS TABLE(refresh_generation bigint, credential_encrypted text, expires_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    AS $body$
    DECLARE
      session_owner text;
      turn_human text;
      capability_owner text;
      capability_human text;
      target subscription_connections%%ROWTYPE;
      authorized boolean := false;
      personal_authorized boolean := false;
      ownerless_session boolean := false;
      had_personal_access boolean := false;
      minted boolean := false;
      lease_current boolean := false;
    BEGIN
      IF p_account_id IS DISTINCT FROM nullif(current_setting('opengeni.account_id', true), '')::uuid
        OR p_workspace_id IS DISTINCT FROM nullif(current_setting('opengeni.workspace_id', true), '')::uuid
        OR p_connection_id IS NULL OR p_session_id IS NULL OR p_turn_id IS NULL
        OR p_lease_generation IS NULL OR p_lease_generation < 1
        OR p_holder_id IS NULL OR length(btrim(p_holder_id)) NOT BETWEEN 1 AND 256
        OR NOT EXISTS (SELECT 1 FROM opengeni_private.subscription_core_providers registry
          WHERE registry.provider = p_provider)
      THEN RETURN; END IF;

      PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('subscription-refresh:' || p_connection_id::text, 0)
      );
      PERFORM opengeni_subscription_internal.await_subscription_refresh_lease(
        p_provider, p_account_id, p_workspace_id, p_connection_id);

      SELECT session.owner_subject_id, turn.initiating_human_subject_id
        INTO session_owner, turn_human
      FROM sessions session
      JOIN session_turns turn ON turn.account_id = session.account_id
        AND turn.workspace_id = session.workspace_id AND turn.session_id = session.id
      WHERE session.account_id = p_account_id AND session.workspace_id = p_workspace_id
        AND session.id = p_session_id AND turn.id = p_turn_id;
      IF NOT FOUND OR session_owner IS DISTINCT FROM p_session_owner_subject_id
        OR turn_human IS DISTINCT FROM p_turn_human_subject_id
      THEN RETURN; END IF;
      ownerless_session := session_owner IS NULL;

      IF session_owner IS NULL THEN
        authorized := opengeni_private.authorize_subscription_ownerless_session_access(
            p_account_id, p_workspace_id, p_session_id, p_turn_id
          );
      ELSIF turn_human IS NULL THEN
        authorized := opengeni_private.authorize_subscription_service_session_access(
          p_account_id, p_workspace_id, p_session_id, p_turn_id, session_owner
        );
      ELSE
        authorized := opengeni_private.authorize_subscription_session_access(
          p_account_id, p_workspace_id, p_session_id, p_turn_id, session_owner, turn_human
        );
      END IF;
      IF NOT authorized THEN RETURN; END IF;
      IF ownerless_session THEN
        capability_owner := NULL;
        capability_human := NULL;
      ELSE
        capability_owner := session_owner;
        capability_human := coalesce(turn_human, session_owner);
      END IF;

      SELECT EXISTS (
        SELECT 1 FROM subscription_leases lease
        WHERE lease.account_id = p_account_id AND lease.workspace_id = p_workspace_id
          AND lease.session_id = p_session_id AND lease.turn_id = p_turn_id
          AND lease.provider = p_provider AND lease.connection_id = p_connection_id
          AND lease.holder_id = p_holder_id AND lease.generation = p_lease_generation
          AND lease.leased_until > pg_catalog.clock_timestamp()
      ) INTO lease_current;
      IF NOT lease_current THEN RETURN; END IF;

      IF NOT ownerless_session AND turn_human IS NOT NULL THEN
        SELECT EXISTS (
          SELECT 1 FROM opengeni_private.subscription_runtime_capabilities capability
          WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
            AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
            AND capability.capability_kind = 'personal_access'
            AND capability.account_id = p_account_id
            AND capability.connection_id = p_connection_id
        ) INTO had_personal_access;
        IF had_personal_access THEN
          SELECT EXISTS (
            SELECT 1 FROM opengeni_private.subscription_runtime_capabilities capability
            WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
              AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
              AND capability.capability_kind = 'personal_access'
              AND capability.account_id = p_account_id
              AND capability.connection_id = p_connection_id
              AND capability.workspace_id = p_workspace_id
              AND capability.session_id = p_session_id
              AND capability.turn_id = p_turn_id
              AND capability.provider = p_provider
              AND capability.session_owner_subject_id = session_owner
              AND capability.turn_human_subject_id = turn_human
          ) INTO personal_authorized;
        ELSE
          personal_authorized := opengeni_private.authorize_subscription_personal_access(
            p_account_id, p_workspace_id, p_session_id, p_turn_id, p_connection_id,
            p_provider, session_owner, turn_human
          );
        END IF;
      END IF;

      SELECT connection.* INTO target
      FROM subscription_connections connection
      WHERE connection.account_id = p_account_id AND connection.id = p_connection_id
        AND connection.provider = p_provider AND connection.kind = opengeni_private.subscription_core_connection_kind(p_provider)
        AND connection.status = 'active';
      authorized := FOUND
        AND NOT (ownerless_session AND (
          target.ownership IS DISTINCT FROM 'shared'
          OR (
            target.scope_kind IS DISTINCT FROM 'organization'
            AND target.scope_kind IS DISTINCT FROM 'workspaces'
          )
        ))
        AND NOT (target.ownership = 'personal' AND NOT personal_authorized)
        AND NOT (target.ownership = 'personal' AND NOT coalesce((subscription_effective_settings(
          p_account_id, p_workspace_id
        ) #>> '{values,personalConnectionsAllowed}')::boolean, false))
        AND opengeni_private.subscription_connection_visible(
          p_account_id, p_workspace_id, target.id, target.ownership, target.scope_kind,
          target.owner_organization_membership_id, target.owner_subject_id, target.provider
        );

      IF NOT had_personal_access THEN
        DELETE FROM opengeni_private.subscription_runtime_capabilities capability
        WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
          AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND capability.capability_kind = 'personal_access'
          AND capability.account_id = p_account_id
          AND capability.connection_id = p_connection_id;
      END IF;
      IF NOT coalesce(authorized, false) THEN RETURN; END IF;

      INSERT INTO opengeni_private.subscription_runtime_capabilities (
        backend_pid, transaction_id, capability_kind, account_id, workspace_id,
        session_id, turn_id, connection_id, provider,
        session_owner_subject_id, turn_human_subject_id
      ) VALUES (
        pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'refresh_authorized',
        p_account_id, p_workspace_id, p_session_id, p_turn_id, p_connection_id, p_provider,
        capability_owner, capability_human
      ) ON CONFLICT (backend_pid, transaction_id, capability_kind, account_id, connection_id)
        DO NOTHING
      RETURNING true INTO minted;
      IF minted IS DISTINCT FROM true THEN RETURN; END IF;

      IF NOT opengeni_subscription_internal.claim_subscription_refresh_lease(
        'refresh_authorized', p_provider, p_account_id, p_workspace_id, p_connection_id)
      THEN RETURN; END IF;
      refresh_generation := target.refresh_generation;
      credential_encrypted := target.credential_encrypted;
      expires_at := target.expires_at;
      RETURN NEXT;
    END
    $body$
  $create$, data_schema);

  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.begin_subscription_core_connection_refresh(p_provider text, p_account_id uuid, p_workspace_id uuid, p_connection_id uuid, p_operation_id uuid, p_attempt_id uuid, p_holder_id text, p_generation bigint) RETURNS TABLE(refresh_generation bigint, credential_encrypted text, expires_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    AS $body$
    DECLARE
      target subscription_connections%%ROWTYPE;
      minted boolean := false;
    BEGIN
      IF p_connection_id IS NULL
        OR p_account_id IS DISTINCT FROM nullif(current_setting('opengeni.account_id', true), '')::uuid
        OR p_workspace_id IS DISTINCT FROM nullif(current_setting('opengeni.workspace_id', true), '')::uuid
      THEN RETURN; END IF;
      PERFORM opengeni_subscription_internal.await_subscription_refresh_lease(
        p_provider, p_account_id, p_workspace_id, p_connection_id);
      PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('subscription-refresh:' || p_connection_id::text, 0)
      );
      PERFORM opengeni_subscription_internal.await_subscription_refresh_lease(
        p_provider, p_account_id, p_workspace_id, p_connection_id);
      SELECT * INTO target
      FROM opengeni_subscription_internal.subscription_core_connection_target(
        p_provider, p_account_id, p_workspace_id, p_connection_id,
        p_operation_id, p_attempt_id, p_holder_id, p_generation
      );
      IF NOT FOUND OR target.status IS DISTINCT FROM 'active' THEN RETURN; END IF;

      INSERT INTO opengeni_private.subscription_runtime_capabilities (
        backend_pid, transaction_id, capability_kind, account_id, workspace_id,
        connection_id, provider
      ) VALUES (
        pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(),
        'connection_refresh_authorized', p_account_id, p_workspace_id, p_connection_id, p_provider
      ) ON CONFLICT (backend_pid, transaction_id, capability_kind, account_id, connection_id)
        DO NOTHING
      RETURNING true INTO minted;
      IF minted IS DISTINCT FROM true THEN RETURN; END IF;

      IF NOT opengeni_subscription_internal.claim_subscription_refresh_lease(
        'connection_refresh_authorized', p_provider, p_account_id, p_workspace_id, p_connection_id)
      THEN RETURN; END IF;
      refresh_generation := target.refresh_generation;
      credential_encrypted := target.credential_encrypted;
      expires_at := target.expires_at;
      RETURN NEXT;
    END
    $body$
  $create$, data_schema);

  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.begin_subscription_core_owned_connection_refresh(p_provider text, p_account_id uuid, p_workspace_id uuid, p_subject_id text, p_connection_id uuid) RETURNS TABLE(refresh_generation bigint, credential_encrypted text, expires_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    AS $body$
    DECLARE
      target subscription_connections%%ROWTYPE;
      owned boolean := false;
      minted boolean := false;
    BEGIN
      
      IF p_workspace_id IS NULL OR p_connection_id IS NULL
        OR NOT opengeni_subscription_internal.subscription_core_writer_context(
          p_provider, p_account_id, p_workspace_id, p_subject_id)

      THEN RETURN; END IF;
      PERFORM opengeni_subscription_internal.await_subscription_refresh_lease(
        p_provider, p_account_id, p_workspace_id, p_connection_id);
      PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('subscription-refresh:' || p_connection_id::text, 0)
      );
      PERFORM opengeni_subscription_internal.await_subscription_refresh_lease(
        p_provider, p_account_id, p_workspace_id, p_connection_id);
      
      PERFORM opengeni_subscription_internal.grant_subscription_core_owner_capability(
        p_provider, 'connection_owner', p_account_id, p_workspace_id, p_subject_id,
        '00000000-0000-0000-0000-000000000000'::uuid);
      SELECT connection.* INTO target
      FROM subscription_connections connection
      JOIN organization_memberships membership
        ON membership.account_id = connection.account_id
       AND membership.id = connection.owner_organization_membership_id
      JOIN organization_user_resource_authorities authority
        ON authority.account_id = connection.account_id
       AND authority.id = connection.authority_id
       AND authority.resource_kind = 'subscription_connection'
       AND authority.resource_id = connection.id
       AND authority.organization_membership_id = membership.id
       AND authority.generation = connection.authority_generation
       AND authority.status = 'active' AND authority.revoked_at IS NULL
      WHERE connection.account_id = p_account_id AND connection.id = p_connection_id
        AND connection.provider = p_provider
        AND connection.kind = opengeni_private.subscription_core_connection_kind(p_provider)
        AND connection.ownership = 'personal' AND connection.disconnected_at IS NULL
        AND connection.owner_subject_id = p_subject_id
        AND membership.subject_id = p_subject_id
        AND membership.personal_workspace_id = p_workspace_id
        AND membership.status = 'active' AND membership.revoked_at IS NULL;
      -- The organization's effective personal-connections rule, exactly as
      -- the 0707 turn target, refresh begin and personal connect apply it
      -- (an override of a locked setting is already ignored there).
      owned := FOUND AND coalesce((subscription_effective_settings(p_account_id, p_workspace_id)
        #>> '{values,personalConnectionsAllowed}')::boolean, false);

      IF owned AND target.status = 'active' AND target.credential_encrypted IS NOT NULL THEN
        INSERT INTO opengeni_private.subscription_runtime_capabilities (
          backend_pid, transaction_id, capability_kind, account_id, workspace_id,
          connection_id, provider
        ) VALUES (
          pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(),
          'connection_refresh_authorized', p_account_id, p_workspace_id, target.id, p_provider
        ) ON CONFLICT (backend_pid, transaction_id, capability_kind, account_id, connection_id)
          DO NOTHING
        RETURNING true INTO minted;
      END IF;
      PERFORM opengeni_subscription_internal.drop_subscription_core_owner_capabilities(
        p_provider, p_account_id);
      IF minted IS DISTINCT FROM true THEN RETURN; END IF;
      IF NOT opengeni_subscription_internal.claim_subscription_refresh_lease(
        'connection_refresh_authorized', p_provider, p_account_id, p_workspace_id, p_connection_id)
      THEN RETURN; END IF;
      refresh_generation := target.refresh_generation;
      credential_encrypted := target.credential_encrypted;
      expires_at := target.expires_at;
      RETURN NEXT;
    END
    $body$
  $create$, data_schema);

  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.begin_subscription_codex_apps_refresh(p_account_id uuid, p_workspace_id uuid, p_connection_id uuid) RETURNS TABLE(refresh_generation bigint, credential_encrypted text, expires_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    AS $body$
    DECLARE
      target subscription_connections%%ROWTYPE;
      minted boolean := false;
    BEGIN
      IF p_connection_id IS NULL
        OR p_account_id IS DISTINCT FROM nullif(current_setting('opengeni.account_id', true), '')::uuid
        OR p_workspace_id IS DISTINCT FROM nullif(current_setting('opengeni.workspace_id', true), '')::uuid
      THEN RETURN; END IF;
      -- The same key as chat refresh: one provider refresh per connection.
      PERFORM opengeni_subscription_internal.await_subscription_refresh_lease(
        'codex', p_account_id, p_workspace_id, p_connection_id);
      PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('subscription-refresh:' || p_connection_id::text, 0)
      );
      PERFORM opengeni_subscription_internal.await_subscription_refresh_lease(
        'codex', p_account_id, p_workspace_id, p_connection_id);
      SELECT * INTO target
      FROM opengeni_private.subscription_codex_apps_designation_target(
        p_account_id, p_workspace_id
      );
      IF NOT FOUND OR target.id IS DISTINCT FROM p_connection_id
        OR target.status IS DISTINCT FROM 'active'
      THEN RETURN; END IF;

      INSERT INTO opengeni_private.subscription_runtime_capabilities (
        backend_pid, transaction_id, capability_kind, account_id, workspace_id,
        connection_id, provider
      ) VALUES (
        pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(),
        'codex_apps_refresh_authorized', p_account_id, p_workspace_id, p_connection_id, 'codex'
      ) ON CONFLICT (backend_pid, transaction_id, capability_kind, account_id, connection_id)
        DO NOTHING
      RETURNING true INTO minted;
      -- One refresh per connection per transaction.
      IF minted IS DISTINCT FROM true THEN RETURN; END IF;

      IF NOT opengeni_subscription_internal.claim_subscription_refresh_lease(
        'codex_apps_refresh_authorized', 'codex', p_account_id, p_workspace_id, p_connection_id)
      THEN RETURN; END IF;
      refresh_generation := target.refresh_generation;
      credential_encrypted := target.credential_encrypted;
      expires_at := target.expires_at;
      RETURN NEXT;
    END
    $body$
  $create$, data_schema);

  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.persist_subscription_core_refresh_with_plan(p_provider text, p_account_id uuid, p_workspace_id uuid, p_session_id uuid, p_turn_id uuid, p_connection_id uuid, p_expected_refresh_generation bigint, p_credential_encrypted text, p_expires_at timestamp with time zone, p_last_refresh_at timestamp with time zone, p_plan_type text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    SET lock_timeout TO '0'
    AS $body$
    DECLARE
      capability_owner text;
      capability_human text;
      write_minted boolean := false;
      refresh_persisted boolean := false;
      plan_value text := nullif(btrim(coalesce(p_plan_type, '')), '');
    BEGIN
      -- A lease holder without a credential to store renews the lease or
      -- gives it back.
      IF p_credential_encrypted IS NULL THEN
        IF pg_catalog.split_part(
          current_setting('opengeni.subscription_refresh_settle', true), ':', 3) = 'renew'
        THEN
          RETURN opengeni_subscription_internal.renew_subscription_refresh_lease(
            p_provider, p_account_id, p_workspace_id, p_connection_id);
        END IF;
        PERFORM opengeni_subscription_internal.release_subscription_refresh_lease(
          p_provider, p_account_id, p_workspace_id, p_connection_id);
        RETURN false;
      END IF;
      -- A chat turn's refresh names its session and turn; a refresh outside
      -- a turn names neither.
      IF p_account_id IS DISTINCT FROM nullif(current_setting('opengeni.account_id', true), '')::uuid
        OR p_workspace_id IS DISTINCT FROM nullif(current_setting('opengeni.workspace_id', true), '')::uuid
        OR p_connection_id IS NULL OR (p_session_id IS NULL) <> (p_turn_id IS NULL)
        OR p_expected_refresh_generation IS NULL OR p_expected_refresh_generation < 1
        OR p_credential_encrypted IS NULL
        OR p_credential_encrypted !~ '^v[12]:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$'
        OR p_last_refresh_at IS NULL
        OR (plan_value IS NOT NULL AND (length(plan_value) > 64 OR plan_value !~ '^[A-Za-z0-9_.-]+$'))
      THEN RETURN false; END IF;

      PERFORM opengeni_subscription_internal.resume_subscription_refresh_lease(
        p_provider, p_account_id, p_workspace_id, p_connection_id);
      IF p_session_id IS NOT NULL THEN
        DELETE FROM opengeni_private.subscription_runtime_capabilities capability
        WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
          AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND capability.capability_kind = 'refresh_authorized'
          AND capability.account_id = p_account_id
          AND capability.workspace_id = p_workspace_id
          AND capability.session_id = p_session_id
          AND capability.turn_id = p_turn_id
          AND capability.connection_id = p_connection_id
          AND capability.provider = p_provider
        RETURNING capability.session_owner_subject_id, capability.turn_human_subject_id
          INTO capability_owner, capability_human;
        IF NOT FOUND THEN RETURN false; END IF;
      ELSE
        -- An operation's or owner's refresh, or the Codex Apps refresh of
        -- the designated connection.
        DELETE FROM opengeni_private.subscription_runtime_capabilities capability
        WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
          AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND (capability.capability_kind = 'connection_refresh_authorized'
            OR (p_provider = 'codex' AND capability.capability_kind = 'codex_apps_refresh_authorized'))
          AND capability.account_id = p_account_id
          AND capability.workspace_id = p_workspace_id
          AND capability.connection_id = p_connection_id
          AND capability.provider = p_provider;
        IF NOT FOUND THEN RETURN false; END IF;
      END IF;

      INSERT INTO opengeni_private.subscription_runtime_capabilities (
        backend_pid, transaction_id, capability_kind, account_id, workspace_id,
        session_id, turn_id, connection_id, provider,
        session_owner_subject_id, turn_human_subject_id
      ) VALUES (
        pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'refresh_write',
        p_account_id, p_workspace_id, p_session_id, p_turn_id, p_connection_id, p_provider,
        capability_owner, capability_human
      ) ON CONFLICT (backend_pid, transaction_id, capability_kind, account_id, connection_id)
        DO NOTHING
      RETURNING true INTO write_minted;
      IF write_minted IS DISTINCT FROM true THEN RETURN false; END IF;

      refresh_persisted := opengeni_private.write_subscription_connection_refresh(
        p_provider, opengeni_private.subscription_core_connection_kind(p_provider),
        p_account_id, p_connection_id, p_expected_refresh_generation,
        p_credential_encrypted, p_expires_at, p_last_refresh_at, plan_value);

      DELETE FROM opengeni_private.subscription_runtime_capabilities capability
      WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
        AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
        AND capability.capability_kind = 'refresh_write'
        AND capability.account_id = p_account_id
        AND capability.connection_id = p_connection_id;
      RETURN refresh_persisted;
    END
    $body$
  $create$, data_schema);

  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.fail_subscription_core_connection_refresh(p_provider text, p_account_id uuid, p_workspace_id uuid, p_connection_id uuid, p_expected_refresh_generation bigint, p_last_error text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    AS $body$
    DECLARE
      write_minted boolean := false;
      marked boolean := false;
    BEGIN
      IF p_account_id IS DISTINCT FROM nullif(current_setting('opengeni.account_id', true), '')::uuid
        OR p_workspace_id IS DISTINCT FROM nullif(current_setting('opengeni.workspace_id', true), '')::uuid
        OR p_connection_id IS NULL
        OR p_expected_refresh_generation IS NULL OR p_expected_refresh_generation < 1
      THEN RETURN false; END IF;
      PERFORM opengeni_subscription_internal.resume_subscription_refresh_lease(
        p_provider, p_account_id, p_workspace_id, p_connection_id);
      DELETE FROM opengeni_private.subscription_runtime_capabilities capability
      WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
        AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
        AND capability.capability_kind = 'connection_refresh_authorized'
        AND capability.account_id = p_account_id
        AND capability.workspace_id = p_workspace_id
        AND capability.connection_id = p_connection_id
        AND capability.provider = p_provider;
      IF NOT FOUND THEN RETURN false; END IF;
      INSERT INTO opengeni_private.subscription_runtime_capabilities (
        backend_pid, transaction_id, capability_kind, account_id, workspace_id,
        connection_id, provider
      ) VALUES (
        pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'refresh_write',
        p_account_id, p_workspace_id, p_connection_id, p_provider
      ) ON CONFLICT (backend_pid, transaction_id, capability_kind, account_id, connection_id)
        DO NOTHING
      RETURNING true INTO write_minted;
      IF write_minted IS DISTINCT FROM true THEN RETURN false; END IF;

      UPDATE subscription_connections
      SET status = 'needs_relogin',
          last_error = left(coalesce(nullif(btrim(p_last_error), ''), 'Sign-in expired'), 512),
          version = version + 1,
          updated_at = pg_catalog.clock_timestamp()
      WHERE account_id = p_account_id AND id = p_connection_id
        AND provider = p_provider AND kind = opengeni_private.subscription_core_connection_kind(p_provider) AND status = 'active'
        AND subscription_connections.refresh_generation = p_expected_refresh_generation;
      marked := FOUND;

      DELETE FROM opengeni_private.subscription_runtime_capabilities capability
      WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
        AND capability.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
        AND capability.capability_kind = 'refresh_write'
        AND capability.account_id = p_account_id
        AND capability.connection_id = p_connection_id;
      RETURN marked;
    END
    $body$
  $create$, data_schema);

  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION %1$I.enforce_subscription_refresh_generation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $body$
    BEGIN
      IF NEW.refresh_generation < OLD.refresh_generation THEN
        RAISE EXCEPTION 'subscription connection refresh generation cannot move backwards'
          USING ERRCODE = '23514';
      END IF;
      -- One step per write at most, so the safe-integer ceiling is unreachable.
      IF NEW.refresh_generation > OLD.refresh_generation + 1 THEN
        RAISE EXCEPTION 'refresh generation advances by at most one per write'
          USING ERRCODE = '23514';
      END IF;
      IF (NEW.credential_encrypted IS DISTINCT FROM OLD.credential_encrypted
          OR NEW.credential_format IS DISTINCT FROM OLD.credential_format)
        AND NEW.refresh_generation = OLD.refresh_generation
      THEN
        NEW.refresh_generation := OLD.refresh_generation + 1;
      END IF;
      -- A new credential settles any refresh lease on the row, whoever writes
      -- it, and so does the lease holder ending the sign-in. Any other status
      -- change leaves the lease alone, so the holder can still store the new
      -- token it is about to receive.
      IF NEW.credential_encrypted IS DISTINCT FROM OLD.credential_encrypted
        OR (NEW.status IS DISTINCT FROM OLD.status
          AND nullif(current_setting('opengeni.subscription_refresh_settle', true), '') IS NOT NULL)
      THEN
        NEW.refresh_lease_owner := NULL;
        NEW.refresh_lease_expires_at := NULL;
        NEW.refresh_lease_failures := 0;
      END IF;
      RETURN NEW;
    END;
    $body$
  $create$, data_schema);
END
$install$;

-- Called by the policy, only for a row under a live lease and a caller that
-- declares no knowledge of leases. Such a caller that holds the refresh lock
-- exclusively is about to refresh or replace the credential.
CREATE OR REPLACE FUNCTION opengeni_private.subscription_refresh_lease_readable(p_connection_id uuid) RETURNS boolean
    LANGUAGE plpgsql VOLATILE SECURITY INVOKER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_locks held
        WHERE held.locktype = 'advisory'
          AND held.pid = pg_catalog.pg_backend_pid()
          AND held.mode = 'ExclusiveLock'
          AND held.objsubid = 1
          AND held.granted
          AND ((held.classid::bigint << 32) | held.objid::bigint)
            = pg_catalog.hashtextextended('subscription-refresh:' || p_connection_id::text, 0)
      ) THEN
        RAISE EXCEPTION 'another process is refreshing this subscription connection'
          USING ERRCODE = 'lock_not_available';
      END IF;
      RETURN true;
    END
    $$;

DO $policy$
DECLARE
  target constant regclass := 'subscription_connections'::regclass;
  relation_name text;
  owner_role name;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy existing
    WHERE existing.polrelid = target
      AND existing.polname = 'subscription_connections_refresh_lease'
  ) THEN
    RETURN;
  END IF;
  SELECT pg_catalog.format('%I.%I', namespace.nspname, relation.relname),
         pg_catalog.pg_get_userbyid(relation.relowner)
    INTO STRICT relation_name, owner_role
  FROM pg_catalog.pg_class relation
  JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
  WHERE relation.oid = target;
  EXECUTE pg_catalog.format($create$
    CREATE POLICY subscription_connections_refresh_lease ON %s AS RESTRICTIVE FOR SELECT USING (
      refresh_lease_owner IS NULL
      OR refresh_lease_expires_at <= pg_catalog.clock_timestamp()
      OR pg_catalog.current_setting('opengeni.subscription_refresh_lease_v1', true) = '1'
      OR CURRENT_USER = %L::name
      OR opengeni_private.subscription_refresh_lease_readable(id))
  $create$, relation_name, owner_role);
  EXECUTE pg_catalog.format(
    'COMMENT ON POLICY subscription_connections_refresh_lease ON %s IS %L', relation_name,
    'A connection whose token is being refreshed under a lease refuses a transaction that holds its refresh lock without setting opengeni.subscription_refresh_lease_v1, so a release that predates leases never sends the same refresh token.');
END
$policy$;

REVOKE ALL ON FUNCTION opengeni_subscription_internal.set_subscription_refresh_row_access(text, uuid, uuid, uuid, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_subscription_internal.await_subscription_refresh_lease(text, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_subscription_internal.claim_subscription_refresh_lease(text, text, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_subscription_internal.resume_subscription_refresh_lease(text, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_subscription_internal.release_subscription_refresh_lease(text, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_subscription_internal.renew_subscription_refresh_lease(text, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.subscription_refresh_lease_readable(uuid) FROM PUBLIC;

-- Every configured application role reads the table through the policy.
DO $refresh_lease_runtime_grant$
DECLARE
  application_role text;
BEGIN
  FOR application_role IN
    SELECT role_value.rolname
    FROM pg_catalog.jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_catalog.pg_roles role_value ON role_value.rolname = configured.value
    UNION SELECT 'opengeni_app'
      WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE pg_catalog.format(
      'GRANT EXECUTE ON FUNCTION opengeni_private.subscription_refresh_lease_readable(uuid) TO %I',
      application_role
    );
  END LOOP;
END $refresh_lease_runtime_grant$;
