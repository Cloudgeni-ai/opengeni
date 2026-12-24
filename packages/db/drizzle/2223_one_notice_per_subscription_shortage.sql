-- deployment-mode: rolling
-- One notice per person and subscription shortage.
--
-- 2111 kept a notice per pool, and a pool is the exact set of accounts a
-- workspace may use. Where workspaces share most of their accounts but not all,
-- one shortage is several pools, so one person got a notice and a push for each.
--
-- The worker now puts a person's pools of one provider that share accounts and
-- run out at the same time into one notice. It names the workspaces and the
-- earliest time. A pool that joins later updates it quietly.
--
-- * `subscription_pool_notices` holds one row per person and shortage:
--   `workspace_id` is the person's Personal workspace, `pool_key` the
--   shortage's own key, and the new `pools` what was last told about each pool
--   (state, times, accounts and workspaces; no text). `period_ends_at` is when
--   the shortage is over: the latest refill among the pools it opened with. It
--   can come closer but never moves away, so what is low after it is told anew.
-- * `claim_subscription_pool_notice_sweep_v1` also returns, for each pool, its
--   workspaces, who is told about it (the rule is 2111's) and which of the
--   workspaces that person is in, so that nobody reads the name of another one.
--   The shortages follow the pools, as entries without accounts.
-- * `sync_subscription_pool_notice_v1` writes one person's notice. `p_facts` is
--   an object with the facts, the pools, the shortage's end and the workspace
--   the link opens.
--
-- Rolling: the signatures, owners and grants stay, and no released runtime could
-- run either routine yet, so the table is empty. A worker of the previous
-- release that gets the grant finds no open notice in what the new claim
-- returns, and its writes pass an array of facts, which the sync ignores.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE opengeni_private.subscription_pool_notices
  ADD COLUMN pools jsonb NOT NULL DEFAULT '{}'::jsonb;

DO $subscription_shortage_notices$
DECLARE
  data_schema text := current_schema();
BEGIN
  EXECUTE pg_catalog.format($definition$
    CREATE OR REPLACE FUNCTION opengeni_private.claim_subscription_pool_notice_sweep_v1(p_period_seconds integer)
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
          SELECT stored.id::uuid, told.provider FROM told
          CROSS JOIN LATERAL jsonb_each(told.pools) pool(key, value)
          CROSS JOIN LATERAL jsonb_array_elements_text(pool.value -> 'workspaceIds') stored(id)
        ), scoped AS (
          SELECT uses.workspace_id, uses.provider, owner.subject_id, workspace.name
          FROM uses
          JOIN workspaces workspace
            ON workspace.id = uses.workspace_id AND workspace.account_id = v_account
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
          SELECT scoped.workspace_id, scoped.provider, scoped.subject_id, scoped.name,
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
          SELECT members.workspace_id, members.provider, members.subject_id, members.name,
            array_agg(members.id ORDER BY members.id) AS connection_ids,
            md5(string_agg(members.id::text, ',' ORDER BY members.id)) AS pool_key
          FROM members
          GROUP BY members.workspace_id, members.provider, members.subject_id, members.name
        ), pools AS (
          -- Read through one workspace, a shared one where there is one.
          SELECT DISTINCT ON (keyed.provider, keyed.pool_key) keyed.*
          FROM keyed
          ORDER BY keyed.provider, keyed.pool_key, keyed.subject_id IS NOT NULL, keyed.workspace_id
        )
        SELECT jsonb_agg(jsonb_build_object(
            'accountId', v_account,
            'provider', pools.provider,
            'poolKey', pools.pool_key,
            'workspaceId', pools.workspace_id,
            'subjectId', pools.subject_id,
            'open', NULL,
            'workspaces', (
              SELECT jsonb_agg(jsonb_build_object('id', keyed.workspace_id, 'name', keyed.name)
                ORDER BY keyed.name, keyed.workspace_id)
              FROM keyed
              WHERE keyed.provider = pools.provider AND keyed.pool_key = pools.pool_key),
            -- Who is told: a person's own accounts, only them; otherwise the
            -- people who connected the accounts while they can still manage
            -- them, and without any of those the owners and admins.
            'recipients', coalesce((
              SELECT jsonb_agg(jsonb_build_object(
                'workspaceId', membership.personal_workspace_id,
                'sees', coalesce((
                  SELECT jsonb_agg(keyed.workspace_id)
                  FROM keyed
                  WHERE keyed.provider = pools.provider AND keyed.pool_key = pools.pool_key
                    AND (keyed.workspace_id = membership.personal_workspace_id
                      OR EXISTS (SELECT 1 FROM workspace_memberships grant_row
                        WHERE grant_row.account_id = v_account
                          AND grant_row.workspace_id = keyed.workspace_id
                          AND grant_row.subject_id = membership.subject_id))), '[]'::jsonb)))
              FROM organization_memberships membership
              WHERE membership.account_id = v_account
                AND membership.status = 'active' AND membership.revoked_at IS NULL
                AND membership.personal_workspace_id IS NOT NULL
                AND CASE
                  WHEN audience.owner IS NOT NULL THEN membership.subject_id = audience.owner
                  WHEN audience.connectors IS NOT NULL
                    THEN membership.subject_id = ANY (audience.connectors)
                  ELSE membership.role IN ('owner', 'admin') END), '[]'::jsonb),
            'connections', coalesce((
              SELECT jsonb_agg(jsonb_build_object(
                'id', connection.id,
                'active', connection.status = 'active',
                'label', coalesce(connection.label, connection.account_email,
                  connection.provider_account_id, 'Account'),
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
        CROSS JOIN LATERAL (
          SELECT min(connection.owner_subject_id)
              FILTER (WHERE connection.ownership = 'personal') AS owner,
            array_agg(DISTINCT connection.connected_by_subject_id) FILTER (
              WHERE connection.ownership = 'shared' AND EXISTS (
                SELECT 1 FROM organization_memberships membership
                WHERE membership.account_id = v_account
                  AND membership.subject_id = connection.connected_by_subject_id
                  AND membership.status = 'active' AND membership.revoked_at IS NULL
                  AND (membership.role IN ('owner', 'admin')
                    OR EXISTS (
                      SELECT 1 FROM workspace_memberships grant_row
                      WHERE grant_row.account_id = v_account
                        AND grant_row.workspace_id = connection.managed_by_workspace_id
                        AND grant_row.subject_id = connection.connected_by_subject_id
                        AND opengeni_private.workspace_membership_administers(
                          grant_row.role, grant_row.permissions))))) AS connectors
          FROM subscription_connections connection
          WHERE connection.account_id = v_account
            AND connection.id = ANY (pools.connection_ids)
        ) audience;
        v_pools := v_pools || coalesce(v_found, '[]'::jsonb);
        SELECT jsonb_agg(jsonb_build_object(
            'accountId', v_account,
            'provider', notice.provider,
            'poolKey', notice.pool_key,
            'workspaceId', notice.workspace_id,
            'subjectId', NULL,
            'open', NULL,
            'connections', '[]'::jsonb,
            'shortage', jsonb_build_object(
              'open', notice.state <> 'clear',
              'startedAt', extract(epoch FROM notice.period_started_at) * 1000,
              'endsAt', extract(epoch FROM notice.period_ends_at) * 1000,
              'pools', notice.pools)))
          INTO v_found
        FROM opengeni_private.subscription_pool_notices notice
        WHERE notice.account_id = v_account
          AND (notice.state <> 'clear' OR notice.period_ends_at > now());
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
    CREATE OR REPLACE FUNCTION opengeni_private.sync_subscription_pool_notice_v1(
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
      v_subject text;
      v_key text := 'subscription-pool:' || p_provider || ':' || p_pool_key;
      v_path text;
      v_unread integer;
      v_inserted boolean;
      v_previous_lifecycle text := current_setting('opengeni.organization_tenancy_lifecycle', true);
    BEGIN
      IF jsonb_typeof(p_facts) IS DISTINCT FROM 'object' THEN
        RETURN 0;
      END IF;
      SELECT notice.state INTO v_told
      FROM opengeni_private.subscription_pool_notices notice
      WHERE notice.account_id = p_account_id AND notice.provider = p_provider
        AND notice.pool_key = p_pool_key AND notice.workspace_id = p_workspace_id
      FOR UPDATE;
      IF p_state = 'clear' THEN
        UPDATE opengeni_private.subscription_pool_notices notice
        SET state = 'clear', updated_at = now()
        WHERE notice.account_id = p_account_id AND notice.provider = p_provider
          AND notice.pool_key = p_pool_key AND notice.workspace_id = p_workspace_id;
        UPDATE opengeni_private.inbox_items item
        SET status = 'resolved', resolved_at = now(), updated_at = now()
        WHERE item.account_id = p_account_id AND item.workspace_id = p_workspace_id
          AND item.session_id IS NULL AND item.kind = 'notification'
          AND item.status = 'open' AND item.source_key = v_key;
        RETURN 0;
      END IF;

      -- Whose Personal workspace it is, if these accounts are theirs to fix. The
      -- connections' and memberships' owner read arm, for this read only.
      PERFORM pg_catalog.set_config(
        'opengeni.organization_tenancy_lifecycle', 'organization_membership_lifecycle', true);
      SELECT membership.subject_id INTO v_subject
      FROM organization_memberships membership
      WHERE membership.account_id = p_account_id
        AND membership.personal_workspace_id = p_workspace_id
        AND membership.status = 'active' AND membership.revoked_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM subscription_connections connection
          WHERE connection.account_id = p_account_id AND connection.id = ANY (p_connection_ids)
            AND connection.ownership = 'personal'
            AND connection.owner_subject_id IS DISTINCT FROM membership.subject_id)
        AND (membership.role IN ('owner', 'admin')
          OR EXISTS (SELECT 1 FROM subscription_connections connection
            WHERE connection.account_id = p_account_id AND connection.id = ANY (p_connection_ids)
              AND membership.subject_id IN (
                connection.owner_subject_id, connection.connected_by_subject_id)));
      PERFORM pg_catalog.set_config(
        'opengeni.organization_tenancy_lifecycle', coalesce(v_previous_lifecycle, ''), true);
      IF v_subject IS NULL THEN
        RETURN 0;
      END IF;

      -- Two checks that overlap must not open the same shortage twice.
      IF v_told.state IS NULL THEN
        PERFORM pg_advisory_xact_lock(hashtextextended(
          'subscription-pool-notice:' || p_workspace_id::text || ':' || p_provider, 0));
        IF EXISTS (SELECT 1 FROM opengeni_private.subscription_pool_notices notice
          WHERE notice.account_id = p_account_id AND notice.provider = p_provider
            AND notice.workspace_id = p_workspace_id AND notice.state <> 'clear'
            AND notice.pools ?| ARRAY(SELECT jsonb_object_keys(p_facts -> 'pools'))) THEN
          RETURN 0;
        END IF;
      END IF;
      INSERT INTO opengeni_private.subscription_pool_notices AS notice (
        account_id, provider, pool_key, workspace_id, state, runs_out_at, returns_at,
        period_started_at, period_ends_at, pools
      ) VALUES (
        p_account_id, p_provider, p_pool_key, p_workspace_id, p_state, p_runs_out_at,
        p_returns_at, now(), (p_facts ->> 'endsAt')::timestamptz, p_facts -> 'pools'
      )
      ON CONFLICT (account_id, provider, pool_key) DO UPDATE
      SET state = excluded.state, runs_out_at = excluded.runs_out_at,
        returns_at = excluded.returns_at, pools = excluded.pools,
        period_ends_at = least(notice.period_ends_at, excluded.period_ends_at),
        updated_at = now();

      -- The Models page that shows this forecast, where they can add an account.
      v_path := '/workspaces/' || p_workspace_id::text || '/organization?section=models'
        || coalesce('&workspace=' || (p_facts ->> 'workspaceId')::uuid::text, '');
      v_unread := CASE WHEN p_state = 'dry' AND v_told.state IS DISTINCT FROM 'dry'
        THEN 1 ELSE 0 END;
      INSERT INTO opengeni_private.inbox_items AS item (
        account_id, workspace_id, session_id, recipient_subject_id, kind, source_key,
        title, subtitle, body, facts, link, urgency
      ) VALUES (
        p_account_id, p_workspace_id, NULL, v_subject, 'notification', v_key,
        left(p_title, 200), left(p_subtitle, 120), left(p_body, 2000), p_facts -> 'facts',
        jsonb_build_object('url', v_path, 'label', 'Open Models'), 'normal'
      )
      ON CONFLICT (account_id, recipient_subject_id, kind, source_key)
        WHERE session_id IS NULL DO UPDATE
      SET title = excluded.title, subtitle = excluded.subtitle, body = excluded.body,
        facts = excluded.facts, link = excluded.link,
        status = CASE WHEN item.status = 'resolved' THEN 'open' ELSE item.status END,
        resolved_at = CASE WHEN item.status = 'resolved' THEN NULL ELSE item.resolved_at END,
        content_version = item.content_version + v_unread, updated_at = now()
      RETURNING item.xmax = 0 INTO v_inserted;
      IF NOT v_inserted THEN
        RETURN 0;
      END IF;
      INSERT INTO opengeni_private.native_push_deliveries (auth_session_id, dedupe_key, rule, payload)
      SELECT device.auth_session_id, v_key, 'needs_input',
        jsonb_strip_nulls(jsonb_build_object(
          'rule', 'needs_input',
          'eventType', 'subscription.pool.running_out',
          'workspaceId', p_workspace_id,
          'subjectId', device.subject_id,
          'title', left(p_title, 120),
          'subtitle', left(p_subtitle, 160),
          'body', left(p_body, 1000),
          'link', v_path))
      FROM opengeni_private.native_push_devices device
      JOIN auth_sessions auth ON auth.id = device.auth_session_id AND auth.expires_at > now()
      WHERE device.subject_id = v_subject AND 'needs_input' = ANY (device.rules)
      ON CONFLICT (auth_session_id, dedupe_key) DO NOTHING;
      RETURN 1;
    EXCEPTION WHEN OTHERS THEN
      PERFORM pg_catalog.set_config(
        'opengeni.organization_tenancy_lifecycle', coalesce(v_previous_lifecycle, ''), true);
      RAISE;
    END
    $body$
  $definition$, data_schema);
END
$subscription_shortage_notices$;
