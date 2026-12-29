-- deployment-mode: rolling
-- Tell the people who can add an account, once and while there is still time,
-- that a pool of subscription accounts is on course to use up its weekly
-- allowance before any of it returns.
--
-- The Models page has shown this forecast to whoever opened it. The control
-- worker now reads the same forecast for each pool in use and keeps one inbox
-- notice per person, pool and refill period, with one phone push.
--
-- * `opengeni_private.subscription_pool_notices`: what was last told about a
--   pool. A pool is a set of accounts, so workspaces that use the same
--   accounts are one pool (`pool_key` is a digest of the account ids). It
--   holds no usage history and no text.
-- * `opengeni_private.subscription_pool_notice_sweep`: one row that lets one
--   worker process at a time do the periodic check.
-- * `claim_subscription_pool_notice_sweep_v1(seconds)` returns NULL unless
--   that long has passed since the last check. Otherwise it lists every pool
--   some workspace used in the last day or that has an open notice, with a
--   few readings per account by primary key: the newest weekly one and the
--   ones 1, 2, 4 and 6 hours before. They are enough for the worker to leave
--   out the pools that cannot run out soon, so the two weeks of readings
--   behind the forecast are read only for the others.
-- * `sync_subscription_pool_notice_v1(...)` records what the worker found and
--   opens, updates or resolves the notices. It decides who is told the way
--   1503 does for an account that needs signing in: the people who connected
--   the accounts while they can still manage them, otherwise the
--   organization's owners and admins; for a person's own accounts, only them.
--   A changed time updates the notice in place, running out marks it unread
--   again, and only a notice's first opening sends a push.
--
-- Both routines read subscription_connections and organization_memberships
-- through their organization_membership_lifecycle policy arms and
-- subscription_connection_workspaces through its owner arm, opened for their
-- own reads and restored on every exit, with no locking clause.
--
-- The runtime role's EXECUTE is withheld for one release
-- (DEFERRED_RUNTIME_PRIVATE_ROUTINES), because the previous release refuses a
-- runtime grant on a definer it doesn't know. Until a later migration grants
-- it, the worker checks nothing and nobody is told, as before.
--
-- Rolling: new tables and routines the previous release never uses.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE opengeni_private.subscription_pool_notices (
  account_id uuid NOT NULL,
  provider text NOT NULL,
  pool_key text NOT NULL,
  workspace_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('running_out', 'dry', 'clear')),
  runs_out_at timestamptz NOT NULL,
  returns_at timestamptz,
  period_started_at timestamptz NOT NULL,
  period_ends_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, provider, pool_key)
);
CREATE TABLE opengeni_private.subscription_pool_notice_sweep (
  singleton boolean PRIMARY KEY CHECK (singleton),
  claimed_at timestamptz NOT NULL
);
INSERT INTO opengeni_private.subscription_pool_notice_sweep VALUES (true, '-infinity');
REVOKE ALL ON opengeni_private.subscription_pool_notices,
  opengeni_private.subscription_pool_notice_sweep FROM PUBLIC;

DO $subscription_pool_notices$
DECLARE
  data_schema text := current_schema();
BEGIN
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.claim_subscription_pool_notice_sweep_v1(p_period_seconds integer)
    RETURNS jsonb
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    DECLARE
      v_account uuid;
      v_pools jsonb := '[]'::jsonb;
      v_found jsonb;
      v_previous_lifecycle text := current_setting('opengeni.organization_tenancy_lifecycle', true);
      v_previous_assign text := current_setting('opengeni.subscription_core_auto_assign', true);
    BEGIN
      PERFORM 1 FROM opengeni_private.subscription_pool_notice_sweep sweep
      WHERE sweep.singleton
        AND sweep.claimed_at <= now() - make_interval(secs => p_period_seconds)
      FOR UPDATE SKIP LOCKED;
      IF NOT FOUND THEN
        RETURN NULL;
      END IF;
      UPDATE opengeni_private.subscription_pool_notice_sweep SET claimed_at = now()
      WHERE singleton;
      -- A closed notice is only remembered to not tell the same period twice.
      DELETE FROM opengeni_private.subscription_pool_notices notice
      WHERE notice.state = 'clear' AND notice.period_ends_at < now() - interval '1 day';

      PERFORM pg_catalog.set_config(
        'opengeni.organization_tenancy_lifecycle', 'organization_membership_lifecycle', true);
      FOR v_account IN
        SELECT scope.account_id FROM opengeni_private.activity_scopes scope
        WHERE EXISTS (SELECT 1 FROM subscription_connections connection
          WHERE connection.account_id = scope.account_id
            AND connection.provider IN ('claude', 'codex')
            AND connection.disconnected_at IS NULL)
        UNION
        SELECT notice.account_id FROM opengeni_private.subscription_pool_notices notice
        WHERE notice.state <> 'clear'
      LOOP
        PERFORM pg_catalog.set_config(
          'opengeni.subscription_core_auto_assign', v_account::text, true);
        WITH told AS (
          SELECT notice.* FROM opengeni_private.subscription_pool_notices notice
          WHERE notice.account_id = v_account AND notice.state <> 'clear'
        ), uses AS (
          SELECT scope.workspace_id, used.provider
          FROM opengeni_private.activity_scopes scope
          CROSS JOIN LATERAL (
            SELECT DISTINCT CASE
              WHEN hour.provider LIKE '%%claude-subscription' THEN 'claude'
              WHEN hour.provider LIKE '%%codex-subscription' THEN 'codex' END AS provider
            FROM opengeni_private.activity_model_hours hour
            WHERE hour.workspace_id = scope.workspace_id AND hour.account_id = v_account
              AND NOT hour.daily AND hour.hour >= now() - interval '1 day'
          ) used
          WHERE scope.account_id = v_account AND used.provider IS NOT NULL
          UNION
          SELECT told.workspace_id, told.provider FROM told
        ), scoped AS (
          SELECT uses.workspace_id, uses.provider, owner.subject_id
          FROM uses
          LEFT JOIN LATERAL (
            SELECT membership.subject_id FROM organization_memberships membership
            WHERE membership.account_id = v_account
              AND membership.personal_workspace_id = uses.workspace_id
              AND membership.status = 'active' AND membership.revoked_at IS NULL
            LIMIT 1
          ) owner ON true
        ), members AS (
          -- The accounts the workspace's Models page counts, whatever their
          -- health: signing one in again does not make it another pool.
          SELECT scoped.workspace_id, scoped.provider, scoped.subject_id,
            connection.id, connection.ownership
          FROM scoped
          JOIN subscription_connections connection
            ON connection.account_id = v_account
            AND connection.provider = scoped.provider
            AND connection.kind = opengeni_private.subscription_core_connection_kind(scoped.provider)
            AND connection.disconnected_at IS NULL AND connection.allocator_enabled
            AND ((connection.ownership = 'shared' AND (
                connection.scope_kind = 'organization'
                OR (connection.scope_kind = 'workspaces' AND (
                  (connection.allow_personal_workspaces AND scoped.subject_id IS NOT NULL)
                  OR EXISTS (SELECT 1 FROM subscription_connection_workspaces assignment
                    WHERE assignment.account_id = v_account
                      AND assignment.connection_id = connection.id
                      AND assignment.workspace_id = scoped.workspace_id)))))
              OR (connection.ownership = 'personal'
                AND connection.owner_subject_id = scoped.subject_id))
        ), keyed AS (
          SELECT members.workspace_id, members.provider, members.subject_id,
            array_agg(members.id ORDER BY members.id) AS connection_ids,
            md5(string_agg(members.id::text, ',' ORDER BY members.id)) AS pool_key
          FROM members
          GROUP BY members.workspace_id, members.provider, members.subject_id
        ), pools AS (
          -- Read through one workspace, a shared one where there is one.
          SELECT DISTINCT ON (keyed.provider, keyed.pool_key) keyed.*
          FROM keyed
          ORDER BY keyed.provider, keyed.pool_key, keyed.subject_id IS NOT NULL, keyed.workspace_id
        )
        SELECT jsonb_agg(jsonb_build_object(
            'accountId', v_account,
            'provider', coalesce(pools.provider, told.provider),
            'poolKey', coalesce(pools.pool_key, told.pool_key),
            'workspaceId', coalesce(pools.workspace_id, told.workspace_id),
            'subjectId', pools.subject_id,
            'open', CASE WHEN told.state IS NULL THEN NULL ELSE jsonb_build_object(
              'state', told.state,
              'runsOutAt', extract(epoch FROM told.runs_out_at) * 1000,
              'returnsAt', extract(epoch FROM told.returns_at) * 1000) END,
            'connections', coalesce((
              SELECT jsonb_agg(jsonb_build_object(
                'id', connection.id,
                'active', connection.status = 'active',
                'plan', connection.plan_type,
                'usedPercent', latest.used_percent,
                'resetsAt', extract(epoch FROM latest.resets_at) * 1000,
                'recent', (
                  SELECT jsonb_agg(jsonb_build_object('hours', span.hours,
                    'points', greatest(0, latest.used_percent - coalesce(before.used_percent, 0))))
                  FROM unnest(ARRAY[1, 2, 4, 6]) span(hours)
                  LEFT JOIN LATERAL (
                    SELECT reading.used_percent, reading.resets_at
                    FROM opengeni_private.subscription_usage_readings reading
                    WHERE reading.connection_id = connection.id
                      AND reading.window_id = latest.window_id
                      AND reading.observed_at <= now() - make_interval(hours => span.hours)
                    ORDER BY reading.observed_at DESC LIMIT 1
                  ) before ON before.resets_at IS NOT DISTINCT FROM latest.resets_at)
              ) ORDER BY connection.id)
              FROM subscription_connections connection
              LEFT JOIN LATERAL (
                SELECT reading.window_id, reading.used_percent, reading.resets_at
                FROM opengeni_private.subscription_usage_readings reading
                WHERE reading.connection_id = connection.id
                  AND reading.window_id = CASE connection.provider
                    WHEN 'claude' THEN 'seven_day' ELSE 'secondary' END
                ORDER BY reading.observed_at DESC LIMIT 1
              ) latest ON true
              WHERE connection.account_id = v_account
                AND connection.id = ANY (pools.connection_ids)), '[]'::jsonb)))
          INTO v_found
        FROM pools
        FULL JOIN told ON told.provider = pools.provider AND told.pool_key = pools.pool_key;
        v_pools := v_pools || coalesce(v_found, '[]'::jsonb);
      END LOOP;
      PERFORM pg_catalog.set_config(
        'opengeni.organization_tenancy_lifecycle', coalesce(v_previous_lifecycle, ''), true);
      PERFORM pg_catalog.set_config(
        'opengeni.subscription_core_auto_assign', coalesce(v_previous_assign, ''), true);
      RETURN v_pools;
    EXCEPTION WHEN OTHERS THEN
      PERFORM pg_catalog.set_config(
        'opengeni.organization_tenancy_lifecycle', coalesce(v_previous_lifecycle, ''), true);
      PERFORM pg_catalog.set_config(
        'opengeni.subscription_core_auto_assign', coalesce(v_previous_assign, ''), true);
      RAISE;
    END
    $body$
  $definition$, data_schema);

  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.sync_subscription_pool_notice_v1(
      p_account_id uuid, p_provider text, p_pool_key text, p_workspace_id uuid,
      p_connection_ids uuid[], p_state text, p_runs_out_at timestamptz,
      p_returns_at timestamptz, p_title text, p_subtitle text, p_body text, p_facts jsonb)
    RETURNS integer
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    DECLARE
      v_told record;
      v_recipient record;
      v_owner text;
      v_connectors text[];
      v_period timestamptz;
      v_prefix text := 'subscription-pool:' || p_provider || ':' || p_pool_key || ':';
      v_key text;
      v_path text;
      v_unread integer;
      v_inserted boolean;
      v_opened integer := 0;
      v_previous_lifecycle text := current_setting('opengeni.organization_tenancy_lifecycle', true);
    BEGIN
      SELECT notice.state, notice.period_started_at, notice.period_ends_at INTO v_told
      FROM opengeni_private.subscription_pool_notices notice
      WHERE notice.account_id = p_account_id AND notice.provider = p_provider
        AND notice.pool_key = p_pool_key
      FOR UPDATE;
      IF p_state = 'clear' THEN
        UPDATE opengeni_private.subscription_pool_notices notice
        SET state = 'clear', updated_at = now()
        WHERE notice.account_id = p_account_id AND notice.provider = p_provider
          AND notice.pool_key = p_pool_key;
        UPDATE opengeni_private.inbox_items item
        SET status = 'resolved', resolved_at = now(), updated_at = now()
        WHERE item.account_id = p_account_id AND item.session_id IS NULL
          AND item.kind = 'notification' AND item.status = 'open'
          AND starts_with(item.source_key, v_prefix);
        RETURN 0;
      END IF;

      -- One notice per refill period. A pool that recovered and runs out again
      -- before the refill it was told about reopens the same notice.
      v_period := CASE WHEN v_told.period_started_at IS NULL
          OR (v_told.state = 'clear' AND v_told.period_ends_at <= now())
        THEN date_trunc('milliseconds', clock_timestamp()) ELSE v_told.period_started_at END;
      v_key := v_prefix || floor(extract(epoch FROM v_period) * 1000)::bigint::text;
      v_unread := CASE WHEN p_state = 'dry' AND v_told.state IS DISTINCT FROM 'dry'
        THEN 1 ELSE 0 END;
      INSERT INTO opengeni_private.subscription_pool_notices AS notice (
        account_id, provider, pool_key, workspace_id, state, runs_out_at, returns_at,
        period_started_at, period_ends_at
      ) VALUES (
        p_account_id, p_provider, p_pool_key, p_workspace_id, p_state, p_runs_out_at,
        p_returns_at, v_period, coalesce(p_returns_at, now() + interval '7 days')
      )
      ON CONFLICT (account_id, provider, pool_key) DO UPDATE
      SET workspace_id = excluded.workspace_id, state = excluded.state,
        runs_out_at = excluded.runs_out_at, returns_at = excluded.returns_at,
        period_started_at = excluded.period_started_at,
        period_ends_at = excluded.period_ends_at, updated_at = now();

      -- The connections' and memberships' owner read arm, for these reads only.
      PERFORM pg_catalog.set_config(
        'opengeni.organization_tenancy_lifecycle', 'organization_membership_lifecycle', true);
      SELECT connection.owner_subject_id INTO v_owner
      FROM subscription_connections connection
      WHERE connection.account_id = p_account_id AND connection.id = ANY (p_connection_ids)
        AND connection.ownership = 'personal'
      LIMIT 1;
      -- The people who connected the accounts, while they can still manage them.
      SELECT array_agg(DISTINCT connection.connected_by_subject_id) INTO v_connectors
      FROM subscription_connections connection
      JOIN organization_memberships membership
        ON membership.account_id = connection.account_id
        AND membership.subject_id = connection.connected_by_subject_id
        AND membership.status = 'active' AND membership.revoked_at IS NULL
      WHERE connection.account_id = p_account_id AND connection.id = ANY (p_connection_ids)
        AND connection.ownership = 'shared' AND connection.disconnected_at IS NULL
        AND (membership.role IN ('owner', 'admin')
          OR EXISTS (
            SELECT 1 FROM workspace_memberships grant_row
            WHERE grant_row.account_id = connection.account_id
              AND grant_row.workspace_id = connection.managed_by_workspace_id
              AND grant_row.subject_id = connection.connected_by_subject_id
              AND opengeni_private.workspace_membership_administers(
                grant_row.role, grant_row.permissions)));

      FOR v_recipient IN
        SELECT membership.subject_id, membership.personal_workspace_id
        FROM organization_memberships membership
        WHERE membership.account_id = p_account_id
          AND membership.status = 'active' AND membership.revoked_at IS NULL
          AND membership.personal_workspace_id IS NOT NULL
          AND CASE
            WHEN v_owner IS NOT NULL THEN membership.subject_id = v_owner
            WHEN v_connectors IS NOT NULL THEN membership.subject_id = ANY (v_connectors)
            ELSE membership.role IN ('owner', 'admin') END
        ORDER BY membership.subject_id
      LOOP
        -- The Models page that shows this forecast, where they can add an account.
        v_path := '/workspaces/' || v_recipient.personal_workspace_id::text
          || '/organization?section=models'
          || CASE WHEN p_workspace_id = v_recipient.personal_workspace_id OR EXISTS (
              SELECT 1 FROM workspace_memberships grant_row
              WHERE grant_row.account_id = p_account_id
                AND grant_row.workspace_id = p_workspace_id
                AND grant_row.subject_id = v_recipient.subject_id)
            THEN '&workspace=' || p_workspace_id::text ELSE '' END;
        INSERT INTO opengeni_private.inbox_items AS item (
          account_id, workspace_id, session_id, recipient_subject_id, kind, source_key,
          title, subtitle, body, facts, link, urgency
        ) VALUES (
          p_account_id, v_recipient.personal_workspace_id, NULL, v_recipient.subject_id,
          'notification', v_key, left(p_title, 200), left(p_subtitle, 120), left(p_body, 2000),
          p_facts, jsonb_build_object('url', v_path, 'label', 'Open Models'), 'normal'
        )
        ON CONFLICT (account_id, recipient_subject_id, kind, source_key)
          WHERE session_id IS NULL DO UPDATE
        SET title = excluded.title, subtitle = excluded.subtitle, body = excluded.body,
          facts = excluded.facts, link = excluded.link,
          status = CASE WHEN item.status = 'resolved' THEN 'open' ELSE item.status END,
          resolved_at = CASE WHEN item.status = 'resolved' THEN NULL ELSE item.resolved_at END,
          content_version = item.content_version + v_unread, updated_at = now()
        RETURNING item.xmax = 0 INTO v_inserted;
        CONTINUE WHEN NOT v_inserted;
        v_opened := v_opened + 1;
        INSERT INTO opengeni_private.native_push_deliveries (auth_session_id, dedupe_key, rule, payload)
        SELECT device.auth_session_id, v_key, 'needs_input',
          jsonb_strip_nulls(jsonb_build_object(
            'rule', 'needs_input',
            'eventType', 'subscription.pool.running_out',
            'workspaceId', v_recipient.personal_workspace_id,
            'subjectId', device.subject_id,
            'title', left(p_title, 120),
            'subtitle', left(p_subtitle, 160),
            'body', left(p_body, 1000),
            'link', v_path))
        FROM opengeni_private.native_push_devices device
        JOIN auth_sessions auth ON auth.id = device.auth_session_id AND auth.expires_at > now()
        WHERE device.subject_id = v_recipient.subject_id AND 'needs_input' = ANY (device.rules)
        ON CONFLICT (auth_session_id, dedupe_key) DO NOTHING;
      END LOOP;
      PERFORM pg_catalog.set_config(
        'opengeni.organization_tenancy_lifecycle', coalesce(v_previous_lifecycle, ''), true);
      RETURN v_opened;
    EXCEPTION WHEN OTHERS THEN
      PERFORM pg_catalog.set_config(
        'opengeni.organization_tenancy_lifecycle', coalesce(v_previous_lifecycle, ''), true);
      RAISE;
    END
    $body$
  $definition$, data_schema);
END
$subscription_pool_notices$;

REVOKE ALL ON FUNCTION
  opengeni_private.claim_subscription_pool_notice_sweep_v1(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.sync_subscription_pool_notice_v1(
  uuid, text, text, uuid, uuid[], text, timestamptz, timestamptz, text, text, text, jsonb) FROM PUBLIC;
