-- deployment-mode: rolling
-- The workspace Usage page (Spend and Activity) answers in a fraction of the
-- time on a busy workspace (about 150k model calls a week, staging's
-- Cloudgeni workspace). Every amount, row and visibility rule is unchanged.
--
-- Three readers did work in proportion to the workspace's whole history, or
-- ran a per-row check, where the page or window needed far less. Where the
-- tables' owner does not bypass row security (docs/deployment.md's posture),
-- a join key built with a function that is not leakproof (||, a cast,
-- left()) also runs only after the forced row policies, so no index can
-- serve it; production's owner bypasses them, and the reads below were still
-- slow there:
--
-- * insights_scoped_calls_rows (Spend's recent calls). Each listed call's
--   charge was matched with c.source_id=f.turn_id::text||':'||f.source_key,
--   which without row security bypass scanned the whole credit ledger for
--   every row on the page. The key is now computed in its own lateral step
--   first, so the lookup is a plain text equality on the partial
--   (account_id, source_id) debit index. Its chat and root chat are read per
--   call through lateral subqueries, so the audience view's id predicate
--   reaches the sessions index instead of materializing every session of the
--   workspace for each call. Private chat visibility compares the owner key
--   with session_private_actor_visible_keys(), read once, instead of calling
--   session_private_actor_visible three times per call, which made a
--   filtered page that scans many calls time out. The newest-first index scan
--   stops after the page.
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
-- Each reader is patched in place at exact anchors (as 1030 and 1564 do), so
-- its signature, owner, grants, SECURITY DEFINER and SET options are
-- unchanged. A definition that no longer matches its anchor fails the
-- migration instead of being half-patched.
--
-- Rolling: only these three routine bodies change, and their results are
-- identical, so the previous release reads them as before. No table, index,
-- policy or grant changes, and no table lock is taken.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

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
    $old$c.source_id=f.turn_id::text||':'||f.source_key$old$,
    pg_catalog.format($old$%1$I.session_private_actor_visible(root.account_id,root.workspace_id,root.owner_organization_membership_id,root.owner_subject_id) THEN root.id END$old$, data_schema),
    pg_catalog.format($old$%1$I.session_private_actor_visible(
              root.account_id,root.workspace_id,root.owner_organization_membership_id,root.owner_subject_id) THEN project.id END$old$, data_schema),
    pg_catalog.format($old$%1$I.session_private_actor_visible(
              leaf.account_id,leaf.workspace_id,leaf.owner_organization_membership_id,leaf.owner_subject_id))$old$, data_schema)
  ];
  replacements := ARRAY[
    pg_catalog.format($new$CROSS JOIN LATERAL(SELECT s.id,s.title,s.root_session_id,s.visibility,s.account_id,s.workspace_id,
              s.owner_organization_membership_id,s.owner_subject_id FROM %1$I.insights_audience_sessions s
            WHERE s.id=f.session_id AND s.account_id=a AND s.workspace_id=w.id OFFSET 0) leaf$new$, data_schema),
    pg_catalog.format($new$LEFT JOIN LATERAL(SELECT r.id,r.channel_id,r.visibility,r.account_id,r.workspace_id,
              r.owner_organization_membership_id,r.owner_subject_id FROM %1$I.insights_audience_sessions r
            WHERE r.id=leaf.root_session_id AND r.account_id=a AND r.workspace_id=w.id OFFSET 0) root ON true
          CROSS JOIN LATERAL(SELECT f.turn_id::text||':'||f.source_key AS source_id OFFSET 0) charge$new$, data_schema),
    $new$c.source_id=charge.source_id$new$,
    pg_catalog.format($new$coalesce((root.owner_organization_membership_id::text||':'||root.owner_subject_id)
              =ANY((SELECT %1$I.session_private_actor_visible_keys())::text[]),false) THEN root.id END$new$, data_schema),
    pg_catalog.format($new$coalesce((root.owner_organization_membership_id::text||':'||root.owner_subject_id)
              =ANY((SELECT %1$I.session_private_actor_visible_keys())::text[]),false) THEN project.id END$new$, data_schema),
    pg_catalog.format($new$coalesce((leaf.owner_organization_membership_id::text||':'||leaf.owner_subject_id)
              =ANY((SELECT %1$I.session_private_actor_visible_keys())::text[]),false))$new$, data_schema)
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
      -- through the unique (workspace, turn, source key) index. A debit's own
      -- sessionId is parsed only when no call is recorded for it, and the
      -- workspace test is an index condition in either scope.
      RETURN QUERY WITH debits AS MATERIALIZED(
        SELECT -c.amount_micros AS charged,
          CASE WHEN p_granularity='five_minutes'
            THEN date_bin('5 minutes'::interval,c.occurred_at,'2000-01-01 00:00:00+00'::timestamptz)
            ELSE date_trunc(p_granularity,c.occurred_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' END AS bucket,
          CASE WHEN c.source_id~'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}:.'
            THEN left(c.source_id,36)::uuid END AS turn_id,substr(c.source_id,38) AS source_key,
          c.metadata->>'sessionId' AS metadata_session
        FROM %1$I.credit_ledger_entries c
        WHERE c.account_id=a AND(c.workspace_id=w OR(w IS NULL AND c.workspace_id IS NULL)) AND c.type='model_usage_debit'
          AND c.source_type='model_response' AND c.amount_micros<0 AND c.occurred_at>=lo AND c.occurred_at<hi
      ), matched AS(
        SELECT d.charged,d.bucket,f.provider,f.model,f.scheduled_task_id,
          coalesce(f.session_id,CASE WHEN d.metadata_session~
            '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN d.metadata_session::uuid END) AS session_id
        FROM debits d LEFT JOIN LATERAL(SELECT f.session_id,f.provider,f.model,f.scheduled_task_id FROM %1$I.model_call_facts f
          WHERE f.account_id=a AND f.workspace_id=w AND f.turn_id=d.turn_id AND f.source_key=d.source_key LIMIT 1) f ON true
      ) SELECT m.session_id,m.provider,m.model,'opengeni_credits'::text,m.scheduled_task_id,
        m.bucket,null::timestamptz,
        jsonb_build_object('calls',0,'tokenKnownCalls',0,'cacheKnownCalls',0,'cacheWriteKnownCalls',0,'listClassKnownCalls',0,
          'uncachedInput',0,'cacheRead',0,'cacheWrite',0,'output',0,'reasoning',0,'chargedMicros',sum(m.charged)::bigint,
          'listMicros',0,'pricedCalls',0,'listApproxCalls',0,'listUncachedInput',0,'listCacheRead',0,'listCacheWrite',0,'listOutput',0),true
      FROM matched m GROUP BY m.session_id,m.provider,m.model,m.scheduled_task_id,m.bucket;$new$, data_schema)];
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
