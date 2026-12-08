-- deployment-mode: rolling
-- The workspace Usage page (Spend and Activity) answers in a fraction of the
-- time on a busy workspace (about 150k model calls a week, staging's
-- Cloudgeni workspace). Every amount, row and visibility rule is unchanged.
--
-- These readers run as the tables' owner (SECURITY DEFINER), so the tables'
-- forced row policies apply to them, and a predicate with a function that is
-- not leakproof (||, uuid::text, left(), a cast) runs only after the policies,
-- so no index can serve it. Three readers hit that:
--
-- * insights_scoped_calls_rows (Spend's recent calls). Each listed call's
--   charge was matched with c.source_id=f.turn_id::text||':'||f.source_key,
--   so every row on the page scanned the whole credit ledger. The key is now
--   computed in its own lateral step first, so the lookup is a plain text
--   equality on the partial (account_id, source_id) debit index. Its chat and
--   root chat are read per call through lateral subqueries, so the audience
--   view's id predicate reaches the sessions index instead of materializing
--   every session of the workspace for each call. The newest-first index
--   scan stops after the page.
-- * insights_usage_amount_inputs (Spend's totals, series and breakdown). Each
--   debit in the window was joined to its call with left(source_id,36)::uuid,
--   which hashed every model call the workspace ever made. Debits now find
--   their call through the unique (workspace_id, turn_id, source_key) index,
--   and come out summed per bucket and call identity (chat, provider, model,
--   schedule) instead of one row per debit. Callers already sum charge rows
--   per bucket of the same granularity (date_trunc in UTC, or 5-minute bins),
--   and every field they classify or show is one of those identity fields, so
--   totals, series, groups and facets are exactly as before.
-- * workspace_insights_amount_fact_rows (Activity). Its inventory asked the
--   SECURITY DEFINER session_private_actor_visible once per chat the
--   workspace ever had. It now compares each chat's owner key with
--   session_private_actor_visible_keys(), read once, as
--   insights_scoped_usage_rows already does. Both accept exactly an active
--   membership of the chat's owner, for the acting person or the person a
--   turn acts for, in this workspace; the function already requires the
--   context workspace to be the requested one.
--
-- The credit ledger's row policies are OR'd per row, and for an owner-run
-- reader (these readers, billing maintenance) two of them ran a SECURITY
-- DEFINER check for every ledger row before the tenant policy was reached:
--
-- * subscription_plan_maintenance_inventory_read reads no row column. It is
--   now a scalar subquery, evaluated once per statement with the same result.
-- * video_allowance_owner_read looked up the transaction's usage allowance
--   capability for every row, though the row was already visible through the
--   tenant policy (credit_ledger_account_workspace_isolation). It now first
--   asks that same tenant expression and looks the capability up only for a
--   row the tenant policy does not already show. The OR of the policies is
--   unchanged: a row the tenant policy shows stays visible, and any other row
--   is visible exactly when the capability check says so, as before.
--
-- Each reader is patched in place at exact anchors (as 1030 and 1564 do), so
-- its signature, owner, grants, SECURITY DEFINER and SET options are
-- unchanged. A definition or policy that no longer matches its anchor fails
-- the migration instead of being half-patched.
--
-- Rolling: results are identical, so the previous release reads them as
-- before; no table, index, routine or grant changes. ALTER POLICY briefly
-- takes the ledger's table lock, bounded by lock_timeout.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $ledger_policies$
DECLARE
  ledger constant regclass := 'credit_ledger_entries'::regclass;
  prior_path text := pg_catalog.current_setting('search_path');
  inventory_qual text;
  inventory_tree text;
  tenant_qual text;
  video_qual text;
  video_parts text[];
BEGIN
  -- Deparse with fully qualified names, so the rewritten policy resolves the
  -- same routine whatever the reader's search_path.
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog', true);
  SELECT pg_catalog.pg_get_expr(p.polqual, p.polrelid), p.polqual::text INTO inventory_qual, inventory_tree
  FROM pg_catalog.pg_policy p WHERE p.polrelid = ledger AND p.polname = 'subscription_plan_maintenance_inventory_read'
    AND p.polcmd = 'r' AND p.polpermissive AND p.polroles = '{0}' AND p.polwithcheck IS NULL;
  SELECT pg_catalog.pg_get_expr(p.polqual, p.polrelid) INTO tenant_qual
  FROM pg_catalog.pg_policy p WHERE p.polrelid = ledger AND p.polname = 'credit_ledger_account_workspace_isolation'
    AND p.polcmd = '*' AND p.polpermissive AND p.polroles = '{0}';
  SELECT pg_catalog.pg_get_expr(p.polqual, p.polrelid) INTO video_qual
  FROM pg_catalog.pg_policy p WHERE p.polrelid = ledger AND p.polname = 'video_allowance_owner_read'
    AND p.polcmd = 'r' AND p.polpermissive AND p.polroles = '{0}' AND p.polwithcheck IS NULL;
  PERFORM pg_catalog.set_config('search_path', prior_path, true);

  -- Row-independent: no column reference and no subquery of its own.
  IF inventory_qual IS NULL OR inventory_tree ~ '\{(VAR|SUBLINK) '
    OR inventory_qual !~ 'session_tenancy_fence_owner_policy_active\(' THEN
    RAISE EXCEPTION 'insights usage page speed: subscription_plan_maintenance_inventory_read changed: %', inventory_qual;
  END IF;
  EXECUTE pg_catalog.format('ALTER POLICY subscription_plan_maintenance_inventory_read ON %s USING ((SELECT %s))',
    ledger, inventory_qual);

  -- The guard is the tenant policy's own expression, so it can only skip the
  -- capability lookup for a row that policy already shows.
  video_parts := pg_catalog.regexp_match(video_qual,
    '^\(\((CURRENT_USER = ''[^'']+''::name)\) AND ((\S+\.)?usage_allowance_capability_active\(account_id, workspace_id\))\)$');
  IF tenant_qual IS NULL OR tenant_qual !~ '^(\S+\.)?optional_workspace_rls_visible\(account_id, workspace_id\)$'
    OR video_parts IS NULL THEN
    RAISE EXCEPTION 'insights usage page speed: ledger tenant or video allowance policy changed: % / %', tenant_qual, video_qual;
  END IF;
  EXECUTE pg_catalog.format('ALTER POLICY video_allowance_owner_read ON %s USING (%s AND (%s) IS NOT TRUE AND %s)',
    ledger, video_parts[1], tenant_qual, video_parts[2]);
END
$ledger_policies$;

DO $usage_page_speed$
DECLARE
  data_schema text := current_schema();
  calls regprocedure := 'opengeni_private.insights_scoped_calls_rows(uuid,uuid,timestamptz,timestamptz,jsonb,timestamptz,uuid,integer,uuid[],boolean)'::regprocedure;
  amounts regprocedure := 'opengeni_insights_internal.insights_usage_amount_inputs(uuid,uuid,timestamptz,timestamptz,text)'::regprocedure;
  activity regprocedure := 'opengeni_private.workspace_insights_amount_fact_rows(uuid,timestamptz,timestamptz,text,text,uuid,uuid)'::regprocedure;
  definition text;
  anchors text[];
  replacements text[];
  i int;
BEGIN
  -- Spend's recent calls.
  definition := pg_catalog.pg_get_functiondef(calls);
  anchors := ARRAY[
    pg_catalog.format($old$JOIN %1$I.insights_audience_sessions leaf ON leaf.id=f.session_id AND leaf.account_id=a AND leaf.workspace_id=w.id$old$, data_schema),
    pg_catalog.format($old$LEFT JOIN %1$I.insights_audience_sessions root ON root.id=leaf.root_session_id AND root.account_id=a AND root.workspace_id=w.id$old$, data_schema),
    $old$c.source_id=f.turn_id::text||':'||f.source_key$old$
  ];
  replacements := ARRAY[
    pg_catalog.format($new$CROSS JOIN LATERAL(SELECT s.id,s.title,s.root_session_id,s.visibility,s.account_id,s.workspace_id,
              s.owner_organization_membership_id,s.owner_subject_id FROM %1$I.insights_audience_sessions s
            WHERE s.id=f.session_id AND s.account_id=a AND s.workspace_id=w.id OFFSET 0) leaf$new$, data_schema),
    pg_catalog.format($new$LEFT JOIN LATERAL(SELECT r.id,r.channel_id,r.visibility,r.account_id,r.workspace_id,
              r.owner_organization_membership_id,r.owner_subject_id FROM %1$I.insights_audience_sessions r
            WHERE r.id=leaf.root_session_id AND r.account_id=a AND r.workspace_id=w.id OFFSET 0) root ON true
          CROSS JOIN LATERAL(SELECT f.turn_id::text||':'||f.source_key AS source_id OFFSET 0) charge$new$, data_schema),
    $new$c.source_id=charge.source_id$new$
  ];
  FOR i IN 1..pg_catalog.array_length(anchors, 1) LOOP
    IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchors[i], '')))
      <> pg_catalog.length(anchors[i]) THEN
      RAISE EXCEPTION 'insights usage page speed: % changed near: %', calls, anchors[i];
    END IF;
    definition := pg_catalog.replace(definition, anchors[i], replacements[i]);
  END LOOP;
  EXECUTE definition;

  -- Spend's charged amounts.
  definition := pg_catalog.pg_get_functiondef(amounts);
  anchors := ARRAY[pg_catalog.format($old$      RETURN QUERY SELECT coalesce(f.session_id,CASE WHEN c.metadata->>'sessionId'~
          '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN(c.metadata->>'sessionId')::uuid END),
        f.provider,f.model,'opengeni_credits',f.scheduled_task_id,c.occurred_at,null::timestamptz,
        jsonb_build_object('calls',0,'tokenKnownCalls',0,'cacheKnownCalls',0,'cacheWriteKnownCalls',0,'listClassKnownCalls',0,
          'uncachedInput',0,'cacheRead',0,'cacheWrite',0,'output',0,'reasoning',0,'chargedMicros',-c.amount_micros,
          'listMicros',0,'pricedCalls',0,'listApproxCalls',0,'listUncachedInput',0,'listCacheRead',0,'listCacheWrite',0,'listOutput',0),true
      FROM %1$I.credit_ledger_entries c LEFT JOIN %1$I.model_call_facts f ON f.account_id=c.account_id AND f.workspace_id=c.workspace_id
        AND f.turn_id=CASE WHEN c.source_id~'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}:.' THEN left(c.source_id,36)::uuid END
        AND f.source_key=substr(c.source_id,38)
      WHERE c.account_id=a AND c.workspace_id IS NOT DISTINCT FROM w AND c.type='model_usage_debit'
        AND c.source_type='model_response' AND c.amount_micros<0 AND c.occurred_at>=lo AND c.occurred_at<hi;$old$, data_schema)];
  replacements := ARRAY[pg_catalog.format($new$      -- One row per bucket and call identity, not one per debit; callers sum
      -- charge rows per bucket of this granularity. Each debit finds its call
      -- through the unique (workspace, turn, source key) index: the key is a
      -- column here, so the facts' row policy leaves that index usable.
      RETURN QUERY WITH debits AS MATERIALIZED(
        SELECT -c.amount_micros AS charged,
          CASE WHEN p_granularity='five_minutes'
            THEN date_bin('5 minutes'::interval,c.occurred_at,'2000-01-01 00:00:00+00'::timestamptz)
            ELSE date_trunc(p_granularity,c.occurred_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' END AS bucket,
          CASE WHEN c.source_id~'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}:.'
            THEN left(c.source_id,36)::uuid END AS turn_id,substr(c.source_id,38) AS source_key,
          CASE WHEN c.metadata->>'sessionId'~'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
            THEN(c.metadata->>'sessionId')::uuid END AS metadata_session_id
        FROM %1$I.credit_ledger_entries c
        WHERE c.account_id=a AND c.workspace_id IS NOT DISTINCT FROM w AND c.type='model_usage_debit'
          AND c.source_type='model_response' AND c.amount_micros<0 AND c.occurred_at>=lo AND c.occurred_at<hi
      ) SELECT coalesce(f.session_id,d.metadata_session_id),f.provider,f.model,'opengeni_credits'::text,f.scheduled_task_id,
        d.bucket,null::timestamptz,
        jsonb_build_object('calls',0,'tokenKnownCalls',0,'cacheKnownCalls',0,'cacheWriteKnownCalls',0,'listClassKnownCalls',0,
          'uncachedInput',0,'cacheRead',0,'cacheWrite',0,'output',0,'reasoning',0,'chargedMicros',sum(d.charged)::bigint,
          'listMicros',0,'pricedCalls',0,'listApproxCalls',0,'listUncachedInput',0,'listCacheRead',0,'listCacheWrite',0,'listOutput',0),true
      FROM debits d LEFT JOIN LATERAL(SELECT f.session_id,f.provider,f.model,f.scheduled_task_id FROM %1$I.model_call_facts f
        WHERE f.account_id=a AND f.workspace_id=w AND f.turn_id=d.turn_id AND f.source_key=d.source_key LIMIT 1) f ON true
      GROUP BY coalesce(f.session_id,d.metadata_session_id),f.provider,f.model,f.scheduled_task_id,d.bucket;$new$, data_schema)];
  IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchors[1], '')))
    <> pg_catalog.length(anchors[1]) THEN
    RAISE EXCEPTION 'insights usage page speed: % changed near: %', amounts, anchors[1];
  END IF;
  EXECUTE pg_catalog.replace(definition, anchors[1], replacements[1]);

  -- Activity.
  definition := pg_catalog.pg_get_functiondef(activity);
  anchors := ARRAY[pg_catalog.format($old$OR %1$I.session_private_actor_visible(session_row.account_id, session_row.workspace_id,
                  session_row.owner_organization_membership_id, session_row.owner_subject_id)) AS visible$old$, data_schema)];
  replacements := ARRAY[pg_catalog.format($new$OR coalesce((session_row.owner_organization_membership_id::text || ':' || session_row.owner_subject_id)
                  = ANY ((SELECT %1$I.session_private_actor_visible_keys())::text[]), false)) AS visible$new$, data_schema)];
  IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchors[1], '')))
    <> pg_catalog.length(anchors[1]) THEN
    RAISE EXCEPTION 'insights usage page speed: % changed near: %', activity, anchors[1];
  END IF;
  EXECUTE pg_catalog.replace(definition, anchors[1], replacements[1]);
END
$usage_page_speed$;
