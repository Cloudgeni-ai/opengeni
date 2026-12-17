-- deployment-mode: rolling
-- Retirement of workspace archive tars nothing references any more
-- (docs/workspace-archive-storage.md, "Retiring unreferenced archives").
--
-- Portable workspace archives live in object storage under
-- sandbox-archives/v1/<account>/<workspace>/<group>/<revision>[.<upload>].tar.
-- A lease names at most two of them (CURRENT and PREVIOUS in
-- resume_state.sessionState), yet nothing ever deleted a published archive:
-- superseded revisions stayed, and every archive of a sandbox whose lease row
-- was deleted (forgotten sandboxes of archived chats, deleted chats) stayed,
-- CURRENT included. On a deployment we measured, most of the prefix was
-- unreferenced. Provider-native snapshots already have a ledger and a
-- collector (sandbox_checkpoint_artifacts); this is the same for tars.
--
-- The worker's sandbox reaper lists the prefix (mark) and the definers below
-- decide, per workspace, which listed keys are unreferenced. Those go into
-- opengeni_private.sandbox_archive_retirements, a quarantine ledger. Only a
-- key that stayed unreferenced for the whole quarantine (default a week) is
-- claimed for deletion (sweep), and the claim checks its references again
-- under the lease row locks publication takes. The capture and publication
-- path is unchanged.
--
-- A key is referenced when, in its own workspace (a locator only ever names
-- an object of its own account, workspace and group, see
-- validateWorkspaceArchiveObjectRef):
-- * any sandbox_leases row names it as CURRENT or PREVIOUS, or its
--   public_recovery names it;
-- * any sandbox_session_envelopes row names it anywhere: rematerialization
--   imports a session's envelope refs into a lease that has no archive truth,
--   which is how a sandbox whose lease row was deleted comes back;
-- * any sandbox.portable_copy.* audit record names it (an operator-selected
--   independent copy).
-- Every key of a busy group is skipped: a lease of the group holds an archive
-- capture claim (archive_capture_id or its concurrent capture), a tar reader,
-- a pending (accepted) public, automatic checkpoint or fresh workspace
-- recovery, a late capture receipt
-- (resume_state.opengeniRecovery.lateArchiveCapture), a historical or
-- portable recovery selection (resume_state.opengeniHistoricalArchiveRecoveryId)
-- or is warming. Every publication path needs a live capture claim or a late
-- capture receipt, so a candidate uploaded but not yet published always sits
-- in a busy group. Independently, objects younger than the minimum age (never
-- under six hours, at least twice the longest upload-to-publication window of
-- 125 minutes; see SANDBOX_ARCHIVE_UNPUBLISHED_CANDIDATE_MAX_AGE_MS) are never
-- considered.
--
-- A key whose account this database does not have is never quarantined or
-- claimed: it was written by another deployment using the same bucket and
-- prefix, and nothing here can show it is unreferenced. Accounts are not
-- deleted, so the archives of a deleted workspace of a known account still
-- retire.
--
-- The definers run in the workspace's RLS scope with no subject, which admits
-- the owner to every lease, envelope and audit record of the workspace. An
-- envelope's restrictive policy reads its session; site sessions are visible
-- to a maintenance claim, so the definers open one for their own operation,
-- sandbox_archive_retirement, which the registry (1800, 1849) grants session
-- visibility. Under an owner that bypasses row security nothing is written.
--
-- Expand step. Rolling: a new owner-only private table, a registry row, one
-- owner-only helper granted to no one, and six definers the previous release
-- never calls. As 0937, 0978 and 1060 explain, the previous release rejects a
-- runtime EXECUTE grant on a definer it doesn't know, so this migration grants
-- nothing; until a later release grants them, the sweep reports itself
-- unavailable. The feature is off by default
-- (OPENGENI_SANDBOX_ARCHIVE_RETIREMENT).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE opengeni_private.sandbox_archive_retirements (
  data_schema text NOT NULL,
  object_key text NOT NULL,
  -- Parsed from the key. No foreign keys: the ledger outlives the workspace,
  -- group and lease that named the object, as sandbox_checkpoint_artifacts.
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  sandbox_group_id uuid NOT NULL,
  bytes bigint NOT NULL CHECK (bytes >= 0),
  object_last_modified timestamptz NOT NULL,
  first_unreferenced_at timestamptz NOT NULL,
  last_seen_unreferenced_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'quarantined'
    CHECK (state IN ('quarantined', 'deleting', 'deleted', 'delete_failed')),
  delete_claim_id uuid,
  delete_claimed_at timestamptz,
  delete_after timestamptz,
  delete_attempts integer NOT NULL DEFAULT 0 CHECK (delete_attempts >= 0),
  last_delete_error text,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (data_schema, object_key),
  CONSTRAINT sandbox_archive_retirements_claim_check CHECK (
    (state = 'deleting') = (delete_claim_id IS NOT NULL AND delete_claimed_at IS NOT NULL)),
  CONSTRAINT sandbox_archive_retirements_deleted_check CHECK (
    (state = 'deleted') = (deleted_at IS NOT NULL))
);
CREATE INDEX sandbox_archive_retirements_due_idx
  ON opengeni_private.sandbox_archive_retirements (data_schema, state, first_unreferenced_at);
CREATE INDEX sandbox_archive_retirements_workspace_idx
  ON opengeni_private.sandbox_archive_retirements (data_schema, workspace_id, state);
COMMENT ON TABLE opengeni_private.sandbox_archive_retirements IS
  'Quarantine ledger of workspace archive objects no lease, session envelope or portable copy selection names; enforce mode deletes them after the quarantine.';
REVOKE ALL ON TABLE opengeni_private.sandbox_archive_retirements FROM PUBLIC;

-- The retirement definers read envelopes, whose restrictive policy reads the
-- session; a claim of this operation sees site sessions too (1849).
INSERT INTO opengeni_private.maintenance_claim_grants (operation, capability)
VALUES (
  'sandbox_archive_retirement',
  pg_catalog.format('visibility:%I.%I', current_schema(), 'sessions'))
ON CONFLICT DO NOTHING;

DO $sandbox_archive_retirement$
DECLARE
  data_schema text := current_schema();
BEGIN
  -- Owner-only helper, granted to no one: for keys of one workspace, the ones
  -- referenced and the ones in a busy group. Its callers run in the
  -- workspace's RLS scope with no subject and an open maintenance claim.
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.sandbox_archive_retirement_blockers_v1(
      p_account_id uuid, p_workspace_id uuid, p_keys text[])
    RETURNS TABLE(object_key text, blocker text)
    LANGUAGE plpgsql
    STABLE
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    #variable_conflict use_column
    DECLARE
      -- Any canonical locator inside a JSON document.
      locator constant text :=
        'sandbox-archives/v1/[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}/'
        || 'wa1:[0-9]{13}:[0-9a-f]{64}(?:\.[0-9a-f-]{36})?\.tar';
      v_open text[];
      v_referenced text[];
      v_busy text[];
    BEGIN
      v_open := ARRAY(SELECT DISTINCT key FROM pg_catalog.unnest(p_keys) candidate(key)
        WHERE key IS NOT NULL);
      IF cardinality(v_open) = 0 THEN RETURN; END IF;

      -- An account this database never had: the keys belong to another
      -- deployment writing the same prefix, so none of them can be shown to
      -- be unreferenced.
      IF NOT EXISTS (
        SELECT 1 FROM managed_accounts managed WHERE managed.id = p_account_id) THEN
        RETURN QUERY
        SELECT key, 'foreign'::text FROM pg_catalog.unnest(v_open) candidate(key);
        RETURN;
      END IF;

      -- CURRENT and PREVIOUS of every lease of the workspace, and anything its
      -- public recovery names.
      v_referenced := ARRAY(
        SELECT ref.key
        FROM sandbox_leases lease
        CROSS JOIN LATERAL (VALUES
          (lease.resume_state #>> '{sessionState,workspaceArchiveRef,key}'),
          (lease.resume_state #>> '{sessionState,workspaceArchivePrevRef,key}')) ref(key)
        WHERE lease.account_id = p_account_id
          AND lease.workspace_id = p_workspace_id
          AND ref.key = ANY(v_open)
        UNION
        SELECT found.match[1]
        FROM sandbox_leases lease
        CROSS JOIN LATERAL pg_catalog.regexp_matches(lease.public_recovery::text, locator, 'gi')
          found(match)
        WHERE lease.account_id = p_account_id
          AND lease.workspace_id = p_workspace_id
          AND lease.public_recovery IS NOT NULL
          AND found.match[1] = ANY(v_open));
      v_open := ARRAY(SELECT key FROM pg_catalog.unnest(v_open) candidate(key)
        WHERE NOT (key = ANY(v_referenced)));

      -- Session envelopes: rematerialization imports these into a lease with
      -- no archive truth.
      IF cardinality(v_open) > 0 THEN
        v_referenced := v_referenced || ARRAY(
          SELECT DISTINCT found.match[1]
          FROM sandbox_session_envelopes envelope
          CROSS JOIN LATERAL pg_catalog.regexp_matches(envelope.envelope::text, locator, 'gi')
            found(match)
          WHERE envelope.account_id = p_account_id
            AND envelope.workspace_id = p_workspace_id
            AND pg_catalog.strpos(envelope.envelope::text, 'sandbox-archives/v1/') > 0
            AND found.match[1] = ANY(v_open));
        v_open := ARRAY(SELECT key FROM pg_catalog.unnest(v_open) candidate(key)
          WHERE NOT (key = ANY(v_referenced)));
      END IF;

      -- Operator-selected independent copies.
      IF cardinality(v_open) > 0 THEN
        v_referenced := v_referenced || ARRAY(
          SELECT DISTINCT found.match[1]
          FROM audit_events audit
          CROSS JOIN LATERAL pg_catalog.regexp_matches(audit.metadata::text, locator, 'gi')
            found(match)
          WHERE audit.account_id = p_account_id
            AND audit.workspace_id = p_workspace_id
            AND pg_catalog.starts_with(audit.action, 'sandbox.portable_copy.')
            AND found.match[1] = ANY(v_open));
        v_open := ARRAY(SELECT key FROM pg_catalog.unnest(v_open) candidate(key)
          WHERE NOT (key = ANY(v_referenced)));
      END IF;

      -- Groups that may still publish, restore or select an archive.
      IF cardinality(v_open) > 0 THEN
        v_busy := ARRAY(
          SELECT candidate.key
          FROM pg_catalog.unnest(v_open) candidate(key)
          WHERE EXISTS (
            SELECT 1 FROM sandbox_leases lease
            WHERE lease.account_id = p_account_id
              AND lease.workspace_id = p_workspace_id
              AND lease.sandbox_group_id::text = pg_catalog.lower(
                pg_catalog.split_part(candidate.key, '/', 5))
              AND (lease.archive_capture_id IS NOT NULL
                OR lease.archive_capture_concurrent_capture_id IS NOT NULL
                OR lease.archive_tar_reader_id IS NOT NULL
                OR lease.public_recovery ->> 'status' = 'accepted'
                OR lease.liveness = 'warming'
                OR lease.resume_state #> '{opengeniRecovery,lateArchiveCapture}' IS NOT NULL
                OR lease.resume_state #>> '{opengeniAutomaticCheckpointRecovery,status}'
                  = 'accepted'
                OR lease.resume_state #>> '{opengeniFreshWorkspaceRecovery,status}' = 'accepted'
                OR lease.resume_state ? 'opengeniHistoricalArchiveRecoveryId')));
      END IF;

      RETURN QUERY
      SELECT key, 'referenced'::text FROM pg_catalog.unnest(v_referenced) found(key)
      UNION ALL
      SELECT key, 'busy'::text FROM pg_catalog.unnest(coalesce(v_busy, '{}'::text[])) found(key);
    END
    $body$
  $definition$, data_schema);

  -- Record one listing page's archive objects of the caller's workspace:
  -- canonical keys of this workspace older than the minimum age that nothing
  -- references and whose group is not busy are quarantined (or their
  -- quarantine refreshed); quarantine rows of keys referenced again are
  -- released. Returns content-free counts.
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.observe_sandbox_archive_objects_v1(
      p_objects jsonb, p_min_age_ms bigint)
    RETURNS jsonb
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    #variable_conflict use_column
    DECLARE
      canonical constant text :=
        '^sandbox-archives/v1/[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}/wa1:[0-9]{13}:[0-9a-f]{64}'
        || '(\.[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})?\.tar$';
      uuid_text constant text :=
        '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
      v_account uuid := opengeni_private.current_account_id();
      v_workspace uuid := opengeni_private.current_workspace_id();
      v_now timestamptz := pg_catalog.now();
      -- Never below six hours, whatever the caller passes.
      v_cutoff timestamptz;
      v_claim uuid;
      v_listed integer := 0;
      v_valid integer := 0;
      v_too_young integer := 0;
      v_keys text[];
      v_bytes bigint[];
      v_modified timestamptz[];
      v_referenced text[];
      v_busy text[];
      v_foreign text[] := '{}'::text[];
      v_quarantined integer := 0;
      v_refreshed integer := 0;
      v_released integer := 0;
      v_while_deleting integer := 0;
    BEGIN
      IF v_account IS NULL OR v_workspace IS NULL
        OR pg_catalog.jsonb_typeof(p_objects) IS DISTINCT FROM 'array' THEN
        RETURN '{}'::jsonb;
      END IF;
      v_cutoff := v_now - pg_catalog.make_interval(
        secs => greatest(coalesce(p_min_age_ms, 0), 21600000) / 1000.0);

      v_listed := pg_catalog.jsonb_array_length(p_objects);
      -- Canonical keys of this workspace only (the key's own account and
      -- workspace must be the caller's scope), one entry per key.
      SELECT pg_catalog.count(*),
        coalesce(pg_catalog.array_agg(valid.key ORDER BY valid.key)
          FILTER (WHERE valid.last_modified <= v_cutoff), '{}'::text[]),
        coalesce(pg_catalog.array_agg(valid.bytes ORDER BY valid.key)
          FILTER (WHERE valid.last_modified <= v_cutoff), '{}'::bigint[]),
        coalesce(pg_catalog.array_agg(valid.last_modified ORDER BY valid.key)
          FILTER (WHERE valid.last_modified <= v_cutoff), '{}'::timestamptz[])
      INTO v_valid, v_keys, v_bytes, v_modified
      FROM (
        SELECT DISTINCT ON (listed.key) listed.key, listed.bytes, listed.last_modified
        FROM pg_catalog.jsonb_to_recordset(p_objects)
          AS listed(key text, bytes bigint, last_modified timestamptz)
        WHERE listed.key ~* canonical
          AND pg_catalog.split_part(listed.key, '/', 3) = v_account::text
          AND pg_catalog.split_part(listed.key, '/', 4) = v_workspace::text
          AND pg_catalog.split_part(listed.key, '/', 5) ~ uuid_text
          AND listed.bytes IS NOT NULL AND listed.bytes >= 0
          AND listed.last_modified IS NOT NULL
        ORDER BY listed.key, listed.last_modified DESC
      ) valid;
      v_too_young := v_valid - cardinality(v_keys);

      IF cardinality(v_keys) > 0 THEN
        v_claim := opengeni_private.maintenance_claim_open('sandbox_archive_retirement');
        SELECT
          coalesce(pg_catalog.array_agg(found.object_key)
            FILTER (WHERE found.blocker = 'referenced'), '{}'::text[]),
          coalesce(pg_catalog.array_agg(found.object_key)
            FILTER (WHERE found.blocker = 'busy'), '{}'::text[]),
          coalesce(pg_catalog.array_agg(found.object_key)
            FILTER (WHERE found.blocker = 'foreign'), '{}'::text[])
        INTO v_referenced, v_busy, v_foreign
        FROM opengeni_private.sandbox_archive_retirement_blockers_v1(
          v_account, v_workspace, v_keys) found;
        IF v_claim IS NOT NULL THEN
          DELETE FROM opengeni_private.maintenance_claim_capabilities claim
          WHERE claim.id = v_claim;
        END IF;

        -- A key referenced again: its quarantine ends (a safety signal; it
        -- should not happen). A row being deleted is only counted.
        SELECT pg_catalog.count(*) INTO v_while_deleting
        FROM opengeni_private.sandbox_archive_retirements retirement
        WHERE retirement.data_schema = %1$L
          AND retirement.object_key = ANY(v_referenced)
          AND retirement.state = 'deleting';
        DELETE FROM opengeni_private.sandbox_archive_retirements retirement
        WHERE retirement.data_schema = %1$L
          AND retirement.object_key = ANY(v_referenced)
          AND retirement.state <> 'deleting';
        GET DIAGNOSTICS v_released = ROW_COUNT;

        WITH upserted AS (
          INSERT INTO opengeni_private.sandbox_archive_retirements AS retirement (
            data_schema, object_key, account_id, workspace_id, sandbox_group_id, bytes,
            object_last_modified, first_unreferenced_at, last_seen_unreferenced_at, state)
          SELECT %1$L, observed.object_key, v_account, v_workspace,
            (pg_catalog.split_part(observed.object_key, '/', 5))::uuid, observed.bytes,
            observed.last_modified, v_now, v_now, 'quarantined'
          FROM unnest(v_keys, v_bytes, v_modified)
            AS observed(object_key, bytes, last_modified)
          WHERE NOT (observed.object_key = ANY(v_referenced))
            AND NOT (observed.object_key = ANY(v_busy))
            AND NOT (observed.object_key = ANY(v_foreign))
          ON CONFLICT (data_schema, object_key) DO UPDATE SET
            last_seen_unreferenced_at = EXCLUDED.last_seen_unreferenced_at,
            bytes = EXCLUDED.bytes,
            object_last_modified = EXCLUDED.object_last_modified,
            -- A listed object whose row says deleted, or one written again
            -- under the same key, starts a fresh quarantine.
            first_unreferenced_at = CASE
              WHEN retirement.state = 'deleted'
                OR (retirement.state <> 'deleting'
                  AND retirement.object_last_modified IS DISTINCT FROM EXCLUDED.object_last_modified)
              THEN EXCLUDED.first_unreferenced_at
              ELSE retirement.first_unreferenced_at END,
            state = CASE WHEN retirement.state = 'deleted' THEN 'quarantined'
              ELSE retirement.state END,
            deleted_at = CASE WHEN retirement.state = 'deleted' THEN NULL
              ELSE retirement.deleted_at END,
            updated_at = EXCLUDED.last_seen_unreferenced_at
          RETURNING (retirement.xmax = 0) AS inserted
        )
        SELECT pg_catalog.count(*) FILTER (WHERE inserted),
          pg_catalog.count(*) FILTER (WHERE NOT inserted)
        INTO v_quarantined, v_refreshed
        FROM upserted;
      END IF;

      RETURN pg_catalog.jsonb_build_object(
        'listed', v_listed,
        -- Non-canonical keys, keys of another scope and keys of an account
        -- this database does not have.
        'ignored', v_listed - v_valid + cardinality(v_foreign),
        'tooYoung', v_too_young,
        'referenced', coalesce(cardinality(v_referenced), 0),
        'busy', coalesce(cardinality(v_busy), 0),
        'quarantined', v_quarantined,
        'refreshed', v_refreshed,
        'released', v_released,
        'referencedWhileDeleting', v_while_deleting);
    END
    $body$
  $definition$, data_schema);

  -- The workspaces holding rows due for deletion (ledger only; routing ids).
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.sandbox_archive_retirement_due_v1(
      p_quarantine_ms bigint, p_claim_ttl_ms bigint, p_limit integer)
    RETURNS TABLE(account_id uuid, workspace_id uuid)
    LANGUAGE sql
    STABLE
    SECURITY DEFINER
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
      SELECT retirement.account_id, retirement.workspace_id
      FROM opengeni_private.sandbox_archive_retirements retirement
      WHERE retirement.data_schema = %1$L
        AND retirement.first_unreferenced_at <= pg_catalog.now() - pg_catalog.make_interval(
          secs => greatest(coalesce(p_quarantine_ms, 0), 86400000) / 1000.0)
        AND (retirement.state = 'quarantined'
          OR (retirement.state = 'delete_failed'
            AND coalesce(retirement.delete_after, '-infinity') <= pg_catalog.now())
          OR (retirement.state = 'deleting'
            AND retirement.delete_claimed_at <= pg_catalog.now() - pg_catalog.make_interval(
              secs => greatest(coalesce(p_claim_ttl_ms, 0), 60000) / 1000.0)))
      GROUP BY retirement.account_id, retirement.workspace_id
      ORDER BY pg_catalog.min(retirement.first_unreferenced_at), retirement.workspace_id
      LIMIT least(greatest(coalesce(p_limit, 1), 1), 1000)
    $body$
  $definition$, data_schema);

  -- Claim up to p_limit of the caller's workspace's rows that stayed
  -- unreferenced for the whole quarantine. Their references and their groups'
  -- busy state are checked again here, with every lease of those groups
  -- locked FOR SHARE: publication locks its lease FOR UPDATE, so every
  -- publication that committed is seen and none can commit before this
  -- transaction does. A row referenced again is released; a busy group's rows
  -- wait. Returns the exact keys to delete.
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.claim_sandbox_archive_retirements_v1(
      p_claim_id uuid, p_limit integer, p_quarantine_ms bigint, p_claim_ttl_ms bigint)
    RETURNS TABLE(object_key text, bytes bigint, delete_attempts integer)
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    #variable_conflict use_column
    DECLARE
      v_account uuid := opengeni_private.current_account_id();
      v_workspace uuid := opengeni_private.current_workspace_id();
      v_now timestamptz := pg_catalog.now();
      v_quarantine interval := pg_catalog.make_interval(
        secs => greatest(coalesce(p_quarantine_ms, 0), 86400000) / 1000.0);
      v_claim_ttl interval := pg_catalog.make_interval(
        secs => greatest(coalesce(p_claim_ttl_ms, 0), 60000) / 1000.0);
      v_keys text[];
      v_groups uuid[];
      v_blocked text[];
      v_referenced text[];
      v_maintenance uuid;
    BEGIN
      IF v_account IS NULL OR v_workspace IS NULL OR p_claim_id IS NULL THEN RETURN; END IF;
      v_keys := ARRAY(
        SELECT retirement.object_key
        FROM opengeni_private.sandbox_archive_retirements retirement
        WHERE retirement.data_schema = %1$L
          AND retirement.workspace_id = v_workspace
          AND retirement.account_id = v_account
          AND retirement.first_unreferenced_at <= v_now - v_quarantine
          AND (retirement.state = 'quarantined'
            OR (retirement.state = 'delete_failed'
              AND coalesce(retirement.delete_after, '-infinity') <= v_now)
            OR (retirement.state = 'deleting'
              AND retirement.delete_claimed_at <= v_now - v_claim_ttl))
        ORDER BY retirement.first_unreferenced_at, retirement.object_key
        LIMIT least(greatest(coalesce(p_limit, 1), 1), 500)
        FOR UPDATE SKIP LOCKED);
      IF cardinality(v_keys) = 0 THEN RETURN; END IF;

      v_groups := ARRAY(SELECT DISTINCT (pg_catalog.split_part(key, '/', 5))::uuid
        FROM pg_catalog.unnest(v_keys) claimed(key));
      BEGIN
        PERFORM 1 FROM sandbox_leases lease
        WHERE lease.account_id = v_account
          AND lease.workspace_id = v_workspace
          AND lease.sandbox_group_id = ANY(v_groups)
        ORDER BY lease.id
        FOR SHARE NOWAIT;
      EXCEPTION WHEN lock_not_available THEN
        -- A lease of these groups is changing; a later pass retries.
        RETURN;
      END;

      v_maintenance := opengeni_private.maintenance_claim_open('sandbox_archive_retirement');
      SELECT coalesce(pg_catalog.array_agg(found.object_key), '{}'::text[]),
        coalesce(pg_catalog.array_agg(found.object_key)
          FILTER (WHERE found.blocker = 'referenced'), '{}'::text[])
      INTO v_blocked, v_referenced
      FROM opengeni_private.sandbox_archive_retirement_blockers_v1(
        v_account, v_workspace, v_keys) found;
      IF v_maintenance IS NOT NULL THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim
        WHERE claim.id = v_maintenance;
      END IF;

      DELETE FROM opengeni_private.sandbox_archive_retirements retirement
      WHERE retirement.data_schema = %1$L
        AND retirement.object_key = ANY(v_referenced);

      RETURN QUERY
      UPDATE opengeni_private.sandbox_archive_retirements retirement
      SET state = 'deleting',
        delete_claim_id = p_claim_id,
        delete_claimed_at = v_now,
        updated_at = v_now
      WHERE retirement.data_schema = %1$L
        AND retirement.object_key = ANY(v_keys)
        AND NOT (retirement.object_key = ANY(v_blocked))
      RETURNING retirement.object_key, retirement.bytes, retirement.delete_attempts;
    END
    $body$
  $definition$, data_schema);

  -- Settle one claimed key: deleted, or failed with a retry time.
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.settle_sandbox_archive_retirement_v1(
      p_object_key text, p_claim_id uuid, p_deleted boolean, p_error text,
      p_retry_after_ms bigint)
    RETURNS boolean
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    DECLARE
      v_settled boolean;
    BEGIN
      UPDATE opengeni_private.sandbox_archive_retirements retirement
      SET state = CASE WHEN p_deleted THEN 'deleted' ELSE 'delete_failed' END,
        deleted_at = CASE WHEN p_deleted THEN pg_catalog.now() END,
        delete_claim_id = NULL,
        delete_claimed_at = NULL,
        delete_attempts = retirement.delete_attempts + 1,
        delete_after = CASE WHEN p_deleted THEN NULL
          ELSE pg_catalog.now() + pg_catalog.make_interval(
            secs => greatest(coalesce(p_retry_after_ms, 0), 1000) / 1000.0) END,
        last_delete_error = CASE WHEN p_deleted THEN NULL
          ELSE pg_catalog.left(coalesce(p_error, 'unknown error'), 2000) END,
        updated_at = pg_catalog.now()
      WHERE retirement.data_schema = %1$L
        AND retirement.object_key = p_object_key
        AND retirement.state = 'deleting'
        AND retirement.delete_claim_id = p_claim_id
      RETURNING true INTO v_settled;
      RETURN coalesce(v_settled, false);
    END
    $body$
  $definition$, data_schema);

  -- Drop tombstones of objects deleted more than p_retention_ms ago.
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.prune_sandbox_archive_retirements_v1(
      p_retention_ms bigint, p_limit integer)
    RETURNS integer
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    DECLARE
      v_pruned integer;
    BEGIN
      DELETE FROM opengeni_private.sandbox_archive_retirements retirement
      WHERE retirement.data_schema = %1$L
        AND retirement.object_key IN (
          SELECT stale.object_key
          FROM opengeni_private.sandbox_archive_retirements stale
          WHERE stale.data_schema = %1$L
            AND stale.state = 'deleted'
            AND stale.deleted_at < pg_catalog.now() - pg_catalog.make_interval(
              secs => greatest(coalesce(p_retention_ms, 0), 86400000) / 1000.0)
          ORDER BY stale.deleted_at
          LIMIT least(greatest(coalesce(p_limit, 1), 1), 10000));
      GET DIAGNOSTICS v_pruned = ROW_COUNT;
      RETURN v_pruned;
    END
    $body$
  $definition$, data_schema);

  -- What the ledger holds: totals by state, what enforce mode would delete
  -- now, unreferenced bytes by how long they have been unreferenced, and the
  -- groups holding the most unreferenced bytes.
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.sandbox_archive_retirement_summary_v1(
      p_quarantine_ms bigint, p_top integer)
    RETURNS jsonb
    LANGUAGE sql
    STABLE
    SECURITY DEFINER
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
      WITH ledger AS (
        SELECT retirement.*
        FROM opengeni_private.sandbox_archive_retirements retirement
        WHERE retirement.data_schema = %1$L
      ),
      pending AS (
        SELECT ledger.*,
          pg_catalog.now() - ledger.first_unreferenced_at AS unreferenced_for
        FROM ledger
        WHERE ledger.state <> 'deleted'
      )
      SELECT pg_catalog.jsonb_build_object(
        'states', (
          SELECT coalesce(pg_catalog.jsonb_object_agg(counted.state, pg_catalog.jsonb_build_object(
            'objects', counted.objects, 'bytes', counted.bytes)), '{}'::jsonb)
          FROM (
            SELECT ledger.state, pg_catalog.count(*) AS objects,
              coalesce(pg_catalog.sum(ledger.bytes), 0) AS bytes
            FROM ledger GROUP BY ledger.state
          ) counted),
        'deletableNow', (
          SELECT pg_catalog.jsonb_build_object(
            'objects', pg_catalog.count(*), 'bytes', coalesce(pg_catalog.sum(pending.bytes), 0))
          FROM pending
          WHERE pending.unreferenced_for >= pg_catalog.make_interval(
              secs => greatest(coalesce(p_quarantine_ms, 0), 86400000) / 1000.0)
            AND (pending.state = 'quarantined'
              OR (pending.state = 'delete_failed'
                AND coalesce(pending.delete_after, '-infinity') <= pg_catalog.now()))),
        'byAge', (
          SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'age', bucketed.age, 'objects', bucketed.objects, 'bytes', bucketed.bytes)
            ORDER BY bucketed.rank), '[]'::jsonb)
          FROM (
            SELECT bucket.age, bucket.rank, pg_catalog.count(*) AS objects,
              coalesce(pg_catalog.sum(pending.bytes), 0) AS bytes
            FROM pending
            CROSS JOIN LATERAL (SELECT CASE
              WHEN pending.unreferenced_for < interval '1 day' THEN 'under 1 day'
              WHEN pending.unreferenced_for < interval '7 days' THEN '1 to 7 days'
              WHEN pending.unreferenced_for < interval '30 days' THEN '7 to 30 days'
              ELSE '30 days or more' END AS age,
              CASE
              WHEN pending.unreferenced_for < interval '1 day' THEN 1
              WHEN pending.unreferenced_for < interval '7 days' THEN 2
              WHEN pending.unreferenced_for < interval '30 days' THEN 3
              ELSE 4 END AS rank) bucket
            GROUP BY bucket.age, bucket.rank
          ) bucketed),
        'topGroups', (
          SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'accountId', grouped.account_id, 'workspaceId', grouped.workspace_id,
            'sandboxGroupId', grouped.sandbox_group_id, 'objects', grouped.objects,
            'bytes', grouped.bytes) ORDER BY grouped.bytes DESC, grouped.sandbox_group_id),
            '[]'::jsonb)
          FROM (
            SELECT pending.account_id, pending.workspace_id, pending.sandbox_group_id,
              pg_catalog.count(*) AS objects, coalesce(pg_catalog.sum(pending.bytes), 0) AS bytes
            FROM pending
            GROUP BY pending.account_id, pending.workspace_id, pending.sandbox_group_id
            ORDER BY bytes DESC, pending.sandbox_group_id
            LIMIT least(greatest(coalesce(p_top, 0), 0), 1000)
          ) grouped))
    $body$
  $definition$, data_schema);
END
$sandbox_archive_retirement$;

REVOKE ALL ON FUNCTION opengeni_private.sandbox_archive_retirement_blockers_v1(uuid, uuid, text[])
  FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.observe_sandbox_archive_objects_v1(jsonb, bigint)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.sandbox_archive_retirement_due_v1(bigint, bigint, integer)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.claim_sandbox_archive_retirements_v1(
  uuid, integer, bigint, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.settle_sandbox_archive_retirement_v1(
  text, uuid, boolean, text, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.prune_sandbox_archive_retirements_v1(bigint, integer)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.sandbox_archive_retirement_summary_v1(bigint, integer)
  FROM PUBLIC;
