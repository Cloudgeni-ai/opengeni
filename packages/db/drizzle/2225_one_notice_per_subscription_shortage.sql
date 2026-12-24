-- deployment-mode: rolling
-- One notice per person and subscription shortage.
--
-- 2111 kept a notice per pool, and a pool is the exact set of accounts a
-- workspace may use. Where workspaces share most of their accounts but not all,
-- one shortage is several pools, so one person got a notice and a push for each.
--
-- The worker now puts a person's pools of one provider that share accounts and
-- run out at the same time into one notice. It names the workspaces and the
-- earliest time. A pool that joins later updates it without a push.
--
-- * `subscription_pool_notices` holds one row per person and shortage:
--   `workspace_id` is the person's Personal workspace, `pool_key` the
--   shortage's own key, and the new `pools` what was last told about each pool
--   (state, times, accounts, workspaces and which of them the person is in; no
--   text). `period_ends_at` is when the shortage is over: the latest refill
--   among the pools it opened with. It can come closer but never moves away, so
--   what is low after it is told anew. `emptied` is every workspace told as empty:
--   each brings the notice back as unread once, also after a dismissal. A
--   shortage that takes in others also takes over theirs.
-- * `claim_subscription_pool_notice_sweep_v1` also returns, for each pool, its
--   workspaces, who is told about it (the rule is 2111's) and which of the
--   workspaces that person is in, so that nobody reads the name of another one.
--   The shortages follow the pools, as entries without accounts. It takes up to
--   100 organizations per call and is asked until it returns null, so that no
--   number of organizations, and no single slow one, keeps the others from being
--   told. `subscription_pool_notice_sweep` remembers how far the round has come.
-- * `sync_subscription_pool_notice_v1` writes one person's notice. `p_facts` is
--   an object with the facts, the pools, the shortage's end, the workspace the
--   link opens and the shortages it takes in.
--
-- Rolling: the signatures, owners and grants stay, and no released runtime could
-- run either routine yet, so the table is empty. A worker of the previous
-- release that gets the grant finds no open notice in what the new claim
-- returns, and its writes pass an array of facts, which the sync ignores.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE opengeni_private.subscription_pool_notices
  ADD COLUMN pools jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN emptied uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE opengeni_private.subscription_pool_notice_sweep
  ADD COLUMN after_account_id uuid,
  ADD COLUMN batch_size integer NOT NULL DEFAULT 100;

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
      v_sweep record;
      v_account uuid;
      v_accounts uuid[];
      -- Before every organization.
      v_none constant uuid := '00000000-0000-0000-0000-000000000000';
      -- Which account is assigned to which workspace, pairwise.
      v_connections uuid[] := '{}';
      v_workspaces uuid[] := '{}';
      v_pools jsonb;
      v_previous_lifecycle text := current_setting('opengeni.organization_tenancy_lifecycle', true);
      v_previous_assign text := current_setting('opengeni.subscription_core_auto_assign', true);
    BEGIN
      -- A round takes some organizations per call, and the caller asks until there
      -- are none. Whoever asks next goes on where the last call stopped.
      SELECT sweep.after_account_id, sweep.batch_size INTO v_sweep
      FROM opengeni_private.subscription_pool_notice_sweep sweep
      WHERE sweep.singleton AND (sweep.after_account_id IS NOT NULL
        OR sweep.claimed_at <= now() - make_interval(secs => p_period_seconds))
      FOR UPDATE SKIP LOCKED;
      IF NOT FOUND THEN
        RETURN NULL;
      END IF;
      v_accounts := ARRAY(
        SELECT due.account_id FROM (
          SELECT scope.account_id FROM opengeni_private.activity_scopes scope
          UNION
          SELECT notice.account_id FROM opengeni_private.subscription_pool_notices notice
          WHERE notice.state <> 'clear'
        ) due
        WHERE v_sweep.after_account_id IS NULL OR due.account_id > v_sweep.after_account_id
        ORDER BY due.account_id LIMIT v_sweep.batch_size);
      UPDATE opengeni_private.subscription_pool_notice_sweep sweep
      SET claimed_at = CASE WHEN sweep.after_account_id IS NULL THEN now() ELSE sweep.claimed_at END,
        after_account_id = CASE WHEN cardinality(v_accounts) = v_sweep.batch_size
          THEN v_accounts[v_sweep.batch_size] END,
        batch_size = least(v_sweep.batch_size * 2, 100)
      WHERE sweep.singleton;
      IF cardinality(v_accounts) = 0 THEN
        RETURN NULL;
      END IF;
      -- A closed notice is only remembered to not tell the same period twice.
      DELETE FROM opengeni_private.subscription_pool_notices notice
      WHERE notice.state = 'clear' AND notice.period_ends_at < now() - interval '1 day';

      BEGIN
        PERFORM pg_catalog.set_config(
          'opengeni.organization_tenancy_lifecycle', 'organization_membership_lifecycle', true);
        FOREACH v_account IN ARRAY v_accounts
        LOOP
          -- Assignments may only be read for one organization at a time.
          PERFORM pg_catalog.set_config(
            'opengeni.subscription_core_auto_assign', v_account::text, true);
          SELECT v_connections || coalesce(array_agg(assignment.connection_id), '{}'),
            v_workspaces || coalesce(array_agg(assignment.workspace_id), '{}')
            INTO v_connections, v_workspaces
          FROM subscription_connection_workspaces assignment
          WHERE assignment.account_id = v_account;
        END LOOP;

        -- All organizations in one query: each query that meets these tables' row
        -- security sets up its many policies first, which costs more than the rows.
        WITH told AS (
          SELECT notice.* FROM opengeni_private.subscription_pool_notices notice
          WHERE notice.account_id = ANY (v_accounts) AND notice.state <> 'clear'
        ), uses AS (
          SELECT scope.account_id, scope.workspace_id, used.provider
          FROM opengeni_private.activity_scopes scope
          CROSS JOIN LATERAL (
            SELECT DISTINCT CASE
              WHEN hour.provider LIKE '%%claude-subscription' THEN 'claude'
              WHEN hour.provider LIKE '%%codex-subscription' THEN 'codex' END AS provider
            FROM opengeni_private.activity_model_hours hour
            WHERE hour.workspace_id = scope.workspace_id AND hour.account_id = scope.account_id
              AND NOT hour.daily AND hour.hour >= now() - interval '1 day'
          ) used
          WHERE scope.account_id = ANY (v_accounts) AND used.provider IS NOT NULL
          UNION
          SELECT told.account_id, stored.id::uuid, told.provider FROM told
          CROSS JOIN LATERAL jsonb_each(told.pools) pool(key, value)
          CROSS JOIN LATERAL jsonb_array_elements_text(pool.value -> 'workspaceIds') stored(id)
        ), people AS MATERIALIZED (
          SELECT membership.account_id, membership.subject_id, membership.role,
            membership.personal_workspace_id
          FROM organization_memberships membership
          WHERE membership.account_id = ANY (v_accounts)
            AND membership.status = 'active' AND membership.revoked_at IS NULL
        ), scoped AS (
          SELECT uses.account_id, uses.workspace_id, uses.provider, workspace.name,
            min(people.subject_id) AS subject_id
          FROM uses
          JOIN workspaces workspace
            ON workspace.id = uses.workspace_id AND workspace.account_id = uses.account_id
          LEFT JOIN people ON people.account_id = uses.account_id
            AND people.personal_workspace_id = uses.workspace_id
          GROUP BY uses.account_id, uses.workspace_id, uses.provider, workspace.name
        ), available AS MATERIALIZED (
          SELECT connection.*
          FROM subscription_connections connection
          WHERE connection.account_id = ANY (v_accounts)
            AND connection.provider IN ('claude', 'codex')
            AND connection.kind = opengeni_private.subscription_core_connection_kind(connection.provider)
            AND connection.disconnected_at IS NULL AND connection.allocator_enabled
        ), members AS (
          -- The accounts the workspace's Models page counts, whatever their
          -- health: signing one in again does not make it another pool.
          SELECT scoped.*, connection.id
          FROM scoped
          JOIN available connection
            ON connection.account_id = scoped.account_id
            AND connection.provider = scoped.provider
          LEFT JOIN unnest(v_connections, v_workspaces) assignment(connection_id, workspace_id)
            ON assignment.connection_id = connection.id
            AND assignment.workspace_id = scoped.workspace_id
          WHERE (connection.ownership = 'shared' AND (
              connection.scope_kind = 'organization'
              OR (connection.scope_kind = 'workspaces' AND (
                (connection.allow_personal_workspaces AND scoped.subject_id IS NOT NULL)
                OR assignment.connection_id IS NOT NULL))))
            OR (connection.ownership = 'personal'
              AND connection.owner_subject_id = scoped.subject_id)
        ), keyed AS (
          SELECT members.account_id, members.workspace_id, members.provider, members.subject_id,
            members.name, array_agg(members.id ORDER BY members.id) AS connection_ids,
            md5(string_agg(members.id::text, ',' ORDER BY members.id)) AS pool_key
          FROM members
          GROUP BY members.account_id, members.workspace_id, members.provider, members.subject_id,
            members.name
        ), pools AS (
          -- Read through one workspace, a shared one where there is one.
          SELECT keyed.account_id, keyed.provider, keyed.pool_key,
            min(keyed.connection_ids) AS connection_ids,
            array_agg(keyed.workspace_id ORDER BY keyed.workspace_id) AS workspace_ids,
            (array_agg(keyed.workspace_id
              ORDER BY keyed.subject_id IS NOT NULL, keyed.workspace_id))[1] AS workspace_id,
            (array_agg(keyed.subject_id
              ORDER BY keyed.subject_id IS NOT NULL, keyed.workspace_id))[1] AS subject_id,
            jsonb_agg(jsonb_build_object('id', keyed.workspace_id, 'name', keyed.name)
              ORDER BY keyed.name, keyed.workspace_id) AS workspaces
          FROM keyed
          GROUP BY keyed.account_id, keyed.provider, keyed.pool_key
        ), pooled AS (
          -- A pool's key names its accounts, so it also names their organization.
          SELECT pools.account_id, pools.pool_key, pools.workspace_ids, connection.id
          FROM pools CROSS JOIN LATERAL unnest(pools.connection_ids) connection(id)
        ), accounts AS MATERIALIZED (
          -- Each account is read once, however many pools it is in: whose it is, who
          -- connected it while they can still manage it, and its readings.
          SELECT connection.id,
            CASE WHEN connection.ownership = 'personal'
              THEN connection.owner_subject_id END AS owner,
            CASE WHEN connection.ownership = 'shared' AND (connector.role IN ('owner', 'admin')
                OR opengeni_private.workspace_membership_administers(
                  grant_row.role, grant_row.permissions))
              THEN connector.subject_id END AS connector,
            jsonb_build_object(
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
            ) AS entry
          FROM available connection
          LEFT JOIN people connector ON connector.account_id = connection.account_id
            AND connector.subject_id = connection.connected_by_subject_id
          LEFT JOIN workspace_memberships grant_row
            ON grant_row.account_id = connection.account_id
            AND grant_row.workspace_id = connection.managed_by_workspace_id
            AND grant_row.subject_id = connector.subject_id
          LEFT JOIN LATERAL (
            SELECT reading.window_id, reading.used_percent, reading.resets_at
            FROM opengeni_private.subscription_usage_readings reading
            WHERE reading.connection_id = connection.id
              AND reading.window_id = CASE connection.provider
                WHEN 'claude' THEN 'seven_day' ELSE 'secondary' END
            ORDER BY reading.observed_at DESC LIMIT 1
          ) latest ON true
          WHERE connection.id IN (SELECT pooled.id FROM pooled)
        ), filled AS (
          SELECT pooled.account_id, pooled.pool_key, pooled.workspace_ids,
            min(accounts.owner) AS owner,
            array_agg(DISTINCT accounts.connector)
              FILTER (WHERE accounts.connector IS NOT NULL) AS connectors,
            jsonb_agg(accounts.entry ORDER BY accounts.id) AS connections
          FROM pooled JOIN accounts ON accounts.id = pooled.id
          GROUP BY pooled.account_id, pooled.pool_key, pooled.workspace_ids
        ), audience AS (
          -- Who is told: a person's own accounts, only them; otherwise the people
          -- who connected the accounts while they can still manage them, and
          -- without any of those the owners and admins.
          SELECT filled.account_id, filled.pool_key, filled.workspace_ids, told.subject_id
          FROM filled CROSS JOIN LATERAL unnest(
            CASE WHEN filled.owner IS NOT NULL THEN ARRAY[filled.owner]
              ELSE filled.connectors END) told(subject_id)
          UNION ALL
          SELECT filled.account_id, filled.pool_key, filled.workspace_ids, people.subject_id
          FROM filled JOIN people ON people.account_id = filled.account_id
          WHERE filled.owner IS NULL AND filled.connectors IS NULL
            AND people.role IN ('owner', 'admin')
        ), recipients AS (
          -- With the workspaces of the pool that person is in.
          SELECT audience.pool_key, people.personal_workspace_id,
            coalesce(jsonb_agg(used.workspace_id ORDER BY used.workspace_id) FILTER (
              WHERE used.workspace_id = people.personal_workspace_id
                OR grant_row.workspace_id IS NOT NULL), '[]'::jsonb) AS sees
          FROM audience
          JOIN people ON people.account_id = audience.account_id
            AND people.subject_id = audience.subject_id
            AND people.personal_workspace_id IS NOT NULL
          CROSS JOIN LATERAL unnest(audience.workspace_ids) used(workspace_id)
          LEFT JOIN workspace_memberships grant_row
            ON grant_row.account_id = audience.account_id
            AND grant_row.workspace_id = used.workspace_id
            AND grant_row.subject_id = people.subject_id
          GROUP BY audience.pool_key, people.personal_workspace_id
        ), readers AS (
          SELECT recipients.pool_key,
            jsonb_agg(jsonb_build_object(
              'workspaceId', recipients.personal_workspace_id, 'sees', recipients.sees)
              ORDER BY recipients.personal_workspace_id) AS entries
          FROM recipients
          GROUP BY recipients.pool_key
        )
        -- Every key is in `pools`. A full join because these are guessed to be one
        -- row each, and the plan for that reads one list again for every pool.
        SELECT coalesce(jsonb_agg(jsonb_build_object(
            'accountId', pools.account_id,
            'provider', pools.provider,
            'poolKey', pools.pool_key,
            'workspaceId', pools.workspace_id,
            'subjectId', pools.subject_id,
            'open', NULL,
            'workspaces', pools.workspaces,
            'recipients', coalesce(readers.entries, '[]'::jsonb),
            'connections', filled.connections)
            ORDER BY pools.account_id, pools.provider, pools.pool_key), '[]'::jsonb)
          INTO v_pools
        FROM pools
        FULL JOIN filled ON filled.pool_key = pools.pool_key
        FULL JOIN readers ON readers.pool_key = pools.pool_key;

        SELECT v_pools || coalesce(jsonb_agg(jsonb_build_object(
            'accountId', notice.account_id,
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
              'pools', notice.pools))), '[]'::jsonb)
          INTO v_pools
        FROM opengeni_private.subscription_pool_notices notice
        WHERE notice.account_id = ANY (v_accounts)
          AND (notice.state <> 'clear' OR notice.period_ends_at > now());
      EXCEPTION WHEN query_canceled THEN
        -- Too slow for the caller's limit. Failing would undo the claim, and every
        -- check would stop here again. Try fewer of them; leave out one that is too
        -- slow alone until the next round, and say so.
        UPDATE opengeni_private.subscription_pool_notice_sweep sweep
        SET batch_size = greatest(cardinality(v_accounts) / 10, 1),
          after_account_id = CASE WHEN cardinality(v_accounts) = 1
            THEN v_accounts[1] ELSE coalesce(v_sweep.after_account_id, v_none) END
        WHERE sweep.singleton;
        v_pools := CASE WHEN cardinality(v_accounts) = 1
          THEN jsonb_build_array(jsonb_build_object('accountId', v_accounts[1], 'timedOut', true))
          ELSE '[]'::jsonb END;
      END;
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
      v_known uuid[];
      v_emptied uuid[];
      v_news boolean;
      v_news_seen boolean;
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

      -- Two checks that overlap must not open the same shortage twice, also when
      -- the accounts changed between them and the pools have other keys.
      IF v_told.state IS NULL OR v_told.state = 'clear' THEN
        PERFORM pg_advisory_xact_lock(hashtextextended(
          'subscription-pool-notice:' || p_workspace_id::text || ':' || p_provider, 0));
        IF EXISTS (SELECT 1 FROM opengeni_private.subscription_pool_notices notice
          WHERE notice.account_id = p_account_id AND notice.provider = p_provider
            AND notice.workspace_id = p_workspace_id AND notice.state <> 'clear'
            AND (notice.pools ?| ARRAY(SELECT jsonb_object_keys(p_facts -> 'pools'))
              OR EXISTS (SELECT 1 FROM jsonb_each(notice.pools) pool(key, value)
                WHERE pool.value -> 'connectionIds' ?| p_connection_ids::text[]))) THEN
          RETURN 0;
        END IF;
      END IF;
      -- Which workspaces have run out, and whether that is news: it is unless they
      -- were told as empty before, in this shortage or in one it takes in.
      SELECT coalesce(array_agg(DISTINCT workspace.id), '{}') INTO v_known
      FROM opengeni_private.subscription_pool_notices notice
      CROSS JOIN LATERAL unnest(notice.emptied) workspace(id)
      WHERE notice.account_id = p_account_id AND notice.provider = p_provider
        AND notice.workspace_id = p_workspace_id
        AND (notice.pool_key = p_pool_key OR p_facts -> 'absorbed' ? notice.pool_key);
      SELECT coalesce(array_agg(DISTINCT used.id), '{}'), coalesce(bool_or(used.news), false),
          coalesce(bool_or(used.news AND used.seen), false)
        INTO v_emptied, v_news, v_news_seen
      FROM (
        SELECT workspace.id::uuid AS id, pool.value -> 'sees' ? workspace.id AS seen,
          workspace.id::uuid <> ALL (v_known) AS news
        FROM jsonb_each(p_facts -> 'pools') pool(key, value)
        CROSS JOIN LATERAL jsonb_array_elements_text(pool.value -> 'workspaceIds') workspace(id)
        WHERE pool.value ->> 'state' = 'dry'
      ) used;
      INSERT INTO opengeni_private.subscription_pool_notices AS notice (
        account_id, provider, pool_key, workspace_id, state, runs_out_at, returns_at,
        period_started_at, period_ends_at, pools, emptied
      ) VALUES (
        p_account_id, p_provider, p_pool_key, p_workspace_id, p_state, p_runs_out_at,
        p_returns_at, now(), (p_facts ->> 'endsAt')::timestamptz, p_facts -> 'pools',
        v_known || v_emptied
      )
      ON CONFLICT (account_id, provider, pool_key) DO UPDATE
      SET state = excluded.state, runs_out_at = excluded.runs_out_at,
        returns_at = excluded.returns_at, pools = excluded.pools,
        period_ends_at = least(notice.period_ends_at, excluded.period_ends_at),
        emptied = ARRAY(SELECT unnest(notice.emptied) UNION SELECT unnest(excluded.emptied)),
        updated_at = now();

      -- The Models page that shows this forecast, where they can add an account.
      v_path := '/workspaces/' || p_workspace_id::text || '/organization?section=models'
        || coalesce('&workspace=' || (p_facts ->> 'workspaceId')::uuid::text, '');
      -- A workspace the reader is in brings the notice back, also after a dismissal;
      -- of the others only the first one makes it unread.
      v_unread := CASE WHEN v_news_seen OR (v_news AND v_told.state IS DISTINCT FROM 'dry')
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
        status = CASE WHEN item.status = 'resolved' OR v_news_seen THEN 'open' ELSE item.status END,
        resolved_at = CASE WHEN item.status = 'resolved' OR v_news_seen
          THEN NULL ELSE item.resolved_at END,
        snoozed_until = CASE WHEN v_news_seen THEN NULL ELSE item.snoozed_until END,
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
