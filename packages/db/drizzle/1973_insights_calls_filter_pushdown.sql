-- deployment-mode: rolling
-- Spend's recent calls with a provider, model, payer, schedule or root chat
-- filter scan only the calls that can match.
--
-- insights_scoped_calls_rows walked the window's calls newest first and
-- applied the filter after building each call's chat, root chat, project,
-- schedule and payer. A filter that matched few or no calls therefore read
-- every call of the window: a month of a busy workspace filtered to a model
-- it never used took 3.4 to 4.7 s and longer windows reached the timeout.
--
-- The filter values now also become conditions on the call row itself, which
-- the (workspace_id, provider, model, occurred_at), (workspace_id,
-- scheduled_task_id, occurred_at) and (workspace_id, session_id, occurred_at)
-- indexes serve:
-- * provider: the call's provider is one of the values.
-- * model (provider/model): the call's provider and model are among the
--   parts of a value split at any '/'.
-- * payer: the call's payer, computed as the filter does.
-- * scheduleId: the call's schedule is one of the values that are canonical
--   uuids (the filter compares the schedule id's canonical text).
-- * rootSessionId: the call's chat is one of the workspace's chats whose root
--   is one of the canonical uuid values, read once per workspace.
-- Each condition only drops calls the filter rejects, and the filter still
-- decides every row, so the rows and their order are unchanged. A filter
-- value that is not an array keeps the old path, which fails as before.
-- projectId and person depend on the joined rows and stay in the filter.
--
-- Patched in place at exact anchors (as 1906 does), so the signature, owner,
-- grants, SECURITY DEFINER and SET options are unchanged; a definition that
-- no longer matches fails the migration. Rolling: one routine body, same
-- results, no table lock.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $calls_filter_pushdown$
DECLARE
  data_schema text := current_schema();
  calls regprocedure := 'opengeni_private.insights_scoped_calls_rows(uuid,uuid,timestamptz,timestamptz,jsonb,timestamptz,uuid,integer,uuid[],boolean)'::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(calls);
  canonical_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  anchors text[];
  replacements text[];
  i int;
BEGIN
  anchors := ARRAY[
    $old$shared_ids uuid[]:='{}';personal_ids uuid[]:='{}';personal_owners text[]:='{}';owner_index int;w record;$old$,
    pg_catalog.format($old$      BEGIN
        FOR w IN SELECT id FROM %1$I.workspaces WHERE account_id=a AND(p_workspace IS NULL OR id=p_workspace)$old$, data_schema),
    $old$          VALUES(pg_backend_pid(),pg_current_xact_id(),'model_call_facts',a,w.id,subject_value,human_value);$old$,
    $old$          WHERE f.account_id=a AND f.workspace_id=w.id AND f.occurred_at>=p_since AND f.occurred_at<p_until$old$
  ];
  replacements := ARRAY[
    $new$shared_ids uuid[]:='{}';personal_ids uuid[]:='{}';personal_owners text[]:='{}';owner_index int;w record;
      pushed_providers text[];pushed_model_providers text[];pushed_models text[];pushed_payers text[];
      pushed_billing text[];pushed_schedules uuid[];pushed_roots uuid[];pushed_chats uuid[];$new$,
    pg_catalog.format($new$      -- Filter values the call row can be tested with narrow the scan; the
      -- filter below still decides each row. Not-array values keep the old path.
      IF NOT EXISTS(SELECT 1 FROM jsonb_each(p_query) q WHERE q.key IN('provider','model','payer','scheduleId','rootSessionId')
          AND jsonb_typeof(q.value)<>'array') THEN
        IF p_query?'provider' THEN pushed_providers:=ARRAY(SELECT jsonb_array_elements_text(p_query->'provider'));END IF;
        IF p_query?'model' THEN
          SELECT coalesce(array_agg(DISTINCT left(v,pos-1)),'{}'),coalesce(array_agg(DISTINCT substr(v,pos+1)),'{}')
            INTO pushed_model_providers,pushed_models
          FROM jsonb_array_elements_text(p_query->'model') v CROSS JOIN LATERAL generate_series(1,length(v)) pos
          WHERE substr(v,pos,1)='/';
        END IF;
        IF p_query?'payer' THEN
          pushed_payers:=ARRAY(SELECT jsonb_array_elements_text(p_query->'payer'));
          -- insights_usage_payer is opengeni_credits exactly for that billing
          -- path, and a subscription or own key needs the only other one
          -- (model_call_facts_billing_path_check), so the billing path index
          -- can narrow a payer the calls rarely have.
          pushed_billing:=ARRAY(SELECT DISTINCT CASE WHEN p='opengeni_credits' THEN 'opengeni_credits' ELSE 'external' END
            FROM unnest(pushed_payers) p);
        END IF;
        IF p_query?'scheduleId' THEN pushed_schedules:=ARRAY(SELECT v::uuid FROM jsonb_array_elements_text(p_query->'scheduleId') v
          WHERE v~'%2$s');END IF;
        IF p_query?'rootSessionId' THEN pushed_roots:=ARRAY(SELECT v::uuid FROM jsonb_array_elements_text(p_query->'rootSessionId') v
          WHERE v~'%2$s');END IF;
      END IF;
      BEGIN
        FOR w IN SELECT id FROM %1$I.workspaces WHERE account_id=a AND(p_workspace IS NULL OR id=p_workspace)$new$, data_schema, canonical_uuid),
    pg_catalog.format($new$          VALUES(pg_backend_pid(),pg_current_xact_id(),'model_call_facts',a,w.id,subject_value,human_value);
          IF pushed_roots IS NOT NULL THEN
            pushed_chats:=ARRAY(SELECT s.id FROM %1$I.insights_audience_sessions s
              WHERE s.account_id=a AND s.workspace_id=w.id AND s.root_session_id=ANY(pushed_roots));
          END IF;$new$, data_schema),
    $new$          WHERE f.account_id=a AND f.workspace_id=w.id AND f.occurred_at>=p_since AND f.occurred_at<p_until
            -- One value is a plain equality once the plan folds the values, so
            -- its index reads the calls newest first and stops at the page.
            AND(pushed_providers IS NULL OR CASE WHEN cardinality(pushed_providers)=1
              THEN f.provider=pushed_providers[1] ELSE f.provider=ANY(pushed_providers) END)
            AND(pushed_models IS NULL OR(CASE WHEN cardinality(pushed_model_providers)=1
              THEN f.provider=pushed_model_providers[1] ELSE f.provider=ANY(pushed_model_providers) END
              AND CASE WHEN cardinality(pushed_models)=1 THEN f.model=pushed_models[1] ELSE f.model=ANY(pushed_models) END))
            AND(pushed_payers IS NULL OR(CASE WHEN cardinality(pushed_billing)=1
              THEN f.billing_path=pushed_billing[1] ELSE f.billing_path=ANY(pushed_billing) END
              AND opengeni_private.insights_usage_payer(f.provider,f.billing_path)=ANY(pushed_payers)))
            AND(pushed_schedules IS NULL OR CASE WHEN cardinality(pushed_schedules)=1
              THEN f.scheduled_task_id=pushed_schedules[1] ELSE f.scheduled_task_id=ANY(pushed_schedules) END)
            AND(pushed_chats IS NULL OR CASE WHEN cardinality(pushed_chats)=1
              THEN f.session_id=pushed_chats[1] ELSE f.session_id=ANY(pushed_chats) END)$new$
  ];
  FOR i IN 1..pg_catalog.array_length(anchors, 1) LOOP
    IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchors[i], '')))
      <> pg_catalog.length(anchors[i]) THEN
      RAISE EXCEPTION 'insights calls filter pushdown: % changed near: %', calls, anchors[i];
    END IF;
    definition := pg_catalog.replace(definition, anchors[i], replacements[i]);
  END LOOP;
  EXECUTE definition;
END
$calls_filter_pushdown$;
