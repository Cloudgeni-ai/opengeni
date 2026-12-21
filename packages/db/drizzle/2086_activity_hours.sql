-- deployment-mode: rolling
-- online-safety-exception: explicit-lock: take FK and trigger locks in deletion order in short attempts. No workspace scans under DDL locks.
-- Roll back to the reader release that knows these signatures but uses the
-- original sources. No billing data is changed. Leave invalidation installed
-- across rollback so resumed readers cannot trust stale summaries.
DO $lock$
BEGIN
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout','300ms',true);
      LOCK TABLE workspaces, model_call_facts, usage_events IN SHARE ROW EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt=30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random()*least(0.05*attempt,0.4));
    END;
  END LOOP;
END $lock$;
CREATE TABLE opengeni_private.activity_scopes (
  workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id uuid NOT NULL,
  through_hour timestamptz NOT NULL DEFAULT '-infinity',
  retry_after timestamptz
);
CREATE INDEX activity_scopes_through ON opengeni_private.activity_scopes(through_hour,workspace_id);
CREATE INDEX activity_retries ON opengeni_private.activity_scopes(retry_after) WHERE retry_after IS NOT NULL;
CREATE TABLE opengeni_private.activity_seed (singleton boolean PRIMARY KEY CHECK(singleton), last_id uuid);
REVOKE ALL ON opengeni_private.activity_seed FROM PUBLIC;
INSERT INTO opengeni_private.activity_seed VALUES(true,NULL);

-- Independent invalidations: no writer takes the maintenance lock or waits
-- for another writer's upsert of the same workspace/hour.
CREATE TABLE opengeni_private.activity_dirty_hours (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id uuid NOT NULL,
  hour timestamptz NOT NULL
);
CREATE INDEX activity_dirty_scope ON opengeni_private.activity_dirty_hours(workspace_id,account_id,hour);
CREATE INDEX activity_dirty_oldest ON opengeni_private.activity_dirty_hours(hour,workspace_id);

CREATE TABLE opengeni_private.activity_usage_hours (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id uuid NOT NULL,
  hour timestamptz NOT NULL,
  event_type text NOT NULL,
  session_id uuid,
  group_id text,
  quantity numeric NOT NULL,
  daily boolean NOT NULL
);
CREATE INDEX activity_usage_window ON opengeni_private.activity_usage_hours(workspace_id,account_id,daily,hour);

-- Neither a viewer nor a visibility decision is persisted. Keep the leaf
-- session for current audience, ownership, root and schedule masking.
CREATE TABLE opengeni_private.activity_model_hours (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id uuid NOT NULL,
  hour timestamptz NOT NULL,
  session_id uuid NOT NULL,
  provider text NOT NULL,
  model text NOT NULL,
  billing_path text NOT NULL,
  scheduled_task_id uuid,
  input_tokens numeric,
  output_tokens numeric,
  cached_tokens numeric,
  cache_input_tokens numeric,
  cache_write_tokens numeric,
  reasoning_tokens numeric,
  total_tokens numeric,
  token_known_calls bigint NOT NULL,
  cache_known_calls bigint NOT NULL,
  priced_cost_micros numeric NOT NULL,
  estimated_provider_cost_micros numeric,
  estimated_provider_cost_known_calls bigint NOT NULL,
  equivalent_credit_cost_micros numeric,
  equivalent_credit_cost_known_calls bigint NOT NULL,
  calls bigint NOT NULL,
  covered_calls bigint NOT NULL,
  recorded_at timestamptz NOT NULL,
  last_at timestamptz NOT NULL,
  last_id uuid NOT NULL,
  contributions jsonb,
  daily boolean NOT NULL
);
CREATE INDEX activity_model_window ON opengeni_private.activity_model_hours(workspace_id,account_id,daily,hour);
REVOKE ALL ON opengeni_private.activity_scopes, opengeni_private.activity_dirty_hours,
  opengeni_private.activity_usage_hours, opengeni_private.activity_model_hours FROM PUBLIC;

DO $install$
DECLARE data_schema text := current_schema();
BEGIN
  -- The covered interval is half-open. Subtracting the clean part leaves
  -- disjoint ranges for the raw reader, including both fractional endpoints,
  -- even when the prior period begins in the middle of an hour. No scope
  -- (including before activation) means no coverage. A dirty marker and the
  -- change it describes are committed together, as are replacement rows and
  -- removal of the markers. Read all three in the same statement snapshot.
  EXECUTE $ddl$
    CREATE FUNCTION opengeni_insights_internal.activity_clean_hours(
      a uuid, w uuid, lo timestamptz, hi timestamptz
    ) RETURNS tstzmultirange LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
      WITH bounds AS (
        SELECT CASE WHEN date_trunc('hour',lo,'UTC')=lo THEN lo
                    ELSE date_trunc('hour',lo,'UTC')+interval '1 hour' END AS l,
               least(date_trunc('hour',hi,'UTC'),s.through_hour) AS h
        FROM opengeni_private.activity_scopes s WHERE s.account_id=a AND s.workspace_id=w
      )
      SELECT coalesce((SELECT tstzmultirange(tstzrange(l,h,'[)')) - coalesce((
        SELECT range_agg(tstzrange(d.hour,d.hour+interval '1 hour','[)'))
        FROM (SELECT DISTINCT hour FROM opengeni_private.activity_dirty_hours
              WHERE account_id=a AND workspace_id=w AND hour>=l AND hour<h) d
      ),'{}'::tstzmultirange) FROM bounds WHERE l<h),'{}'::tstzmultirange)
    $$
  $ddl$;

  -- A day is eligible only when every hour is covered and clean. Read the
  -- clean remainder hourly and go to the sources for everything else.
  EXECUTE $ddl$
    CREATE FUNCTION opengeni_insights_internal.activity_spans(clean tstzmultirange)
    RETURNS TABLE(span tstzrange,daily boolean) LANGUAGE sql IMMUTABLE
    SET search_path TO pg_catalog,pg_temp AS $$
      WITH bounds AS (
        SELECT CASE WHEN lower(r)=date_trunc('day',lower(r),'UTC') THEN lower(r)
          ELSE date_trunc('day',lower(r),'UTC')+interval '24 hours' END AS l,
          date_trunc('day',upper(r),'UTC') AS h FROM unnest(clean) r
      ), days AS (
        SELECT coalesce(range_agg(tstzrange(l,h,'[)')),'{}'::tstzmultirange) AS spans FROM bounds WHERE l<h
      ) SELECT unnest(spans),true FROM days UNION ALL SELECT unnest(clean-spans),false FROM days
    $$
  $ddl$;

  EXECUTE format($ddl$
    CREATE FUNCTION opengeni_insights_internal.activity_usage_raw(
      a uuid, w uuid, lo timestamptz, hi timestamptz, kinds text[]
    ) RETURNS SETOF opengeni_private.activity_usage_hours
    LANGUAGE sql STABLE AS $$
      SELECT e.workspace_id,e.account_id,date_trunc('hour',e.occurred_at,'UTC'),e.event_type,
        CASE WHEN e.event_type='sandbox.warm_seconds' THEN e.session_id END,
        CASE WHEN e.event_type='sandbox.warm_seconds' THEN split_part(e.source_resource_id,':',1) END,
        sum(e.quantity),false
      FROM %1$I.usage_events e
      WHERE e.workspace_id=w AND e.account_id=a AND e.event_type=ANY(kinds)
        AND e.occurred_at>=lo AND e.occurred_at<hi
      GROUP BY 1,2,3,4,5,6
    $$
  $ddl$,data_schema);

  -- No raw resource identifiers: Activity only needs the warm group's id.
  -- Retain the old separate checks on the session AND its sandbox group.
  EXECUTE format($ddl$
    CREATE FUNCTION opengeni_private.activity_usage_hours_v1(
      w uuid, lo timestamptz, hi timestamptz, kinds text[]
    ) RETURNS TABLE(event_type text,quantity numeric,occurred_at timestamptz,source_resource_id text)
    LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog,%1$I,pg_temp
    SET plan_cache_mode TO force_custom_plan SET jit TO off AS $$
    DECLARE
      a uuid := nullif(current_setting('opengeni.account_id',true),'')::uuid;
      actor text := nullif(current_setting('opengeni.subject_id',true),'');
      human text := nullif(current_setting('opengeni.initiating_human_subject_id',true),'');
    BEGIN
      PERFORM opengeni_private.session_variable_set_attachments_protocol_v1_active();
      IF a IS NULL OR w IS NULL OR w IS DISTINCT FROM nullif(current_setting('opengeni.workspace_id',true),'')::uuid THEN
        RAISE EXCEPTION 'Activity usage scope mismatch' USING ERRCODE='42501';
      END IF;
      IF lo IS NULL OR hi IS NULL OR NOT isfinite(lo) OR hi<lo
        OR (isfinite(hi) AND hi-lo>interval '370 days') OR (NOT isfinite(hi) AND lo<current_timestamp-interval '370 days')
        OR kinds IS NULL OR cardinality(kinds) NOT BETWEEN 1 AND 4
        OR NOT kinds <@ ARRAY['model.cost','sandbox.warm_seconds','model.tokens','agent_run.created']::text[] THEN
        RAISE EXCEPTION 'Invalid Activity usage window or metrics' USING ERRCODE='22023';
      END IF;
      IF hi=lo THEN RETURN; END IF;
      INSERT INTO opengeni_private.insights_fact_read_runtime_capabilities
        (backend_pid,transaction_id,capability_kind,account_id,workspace_id,subject_id,initiating_human_subject_id)
      VALUES(pg_backend_pid(),pg_current_xact_id(),'usage_events',a,w,actor,human);
      RETURN QUERY
        WITH coverage AS MATERIALIZED (
          SELECT opengeni_insights_internal.activity_clean_hours(a,w,lo,hi) AS clean
        ), amounts AS (
          SELECT h.* FROM coverage c CROSS JOIN LATERAL opengeni_insights_internal.activity_spans(c.clean) r
          JOIN opengeni_private.activity_usage_hours h ON h.workspace_id=w AND h.account_id=a
            AND h.daily=r.daily AND h.hour>=lower(r.span) AND h.hour<upper(r.span) AND h.event_type=ANY(kinds)
          UNION ALL
          SELECT h.* FROM coverage c CROSS JOIN LATERAL unnest(tstzmultirange(tstzrange(lo,hi,'[)'))-c.clean) r(span)
          CROSS JOIN LATERAL opengeni_insights_internal.activity_usage_raw(a,w,lower(r.span),upper(r.span),kinds) h
        ), visible AS MATERIALIZED (
          SELECT s.id,s.sandbox_group_id FROM %1$I.insights_audience_sessions s
          WHERE 'sandbox.warm_seconds'=ANY(kinds) AND s.account_id=a AND s.workspace_id=w
            AND (actor IS NULL OR s.visibility='workspace_shared' OR %1$I.session_private_actor_visible(
              s.account_id,s.workspace_id,s.owner_organization_membership_id,s.owner_subject_id))
        ), groups AS (
          SELECT v.id::text AS gid FROM visible v WHERE v.sandbox_group_id IS NULL OR v.sandbox_group_id=v.id
        )
        SELECT h.event_type,h.quantity,h.hour,
          CASE WHEN h.session_id IS NULL OR leaf.id IS NOT NULL THEN g.gid END
        FROM amounts h LEFT JOIN visible leaf ON leaf.id=h.session_id
        LEFT JOIN groups g ON g.gid=h.group_id;
      DELETE FROM opengeni_private.insights_fact_read_runtime_capabilities
        WHERE backend_pid=pg_backend_pid() AND transaction_id=pg_current_xact_id_if_assigned() AND capability_kind='usage_events';
    END $$
  $ddl$,data_schema);
END $install$;
REVOKE ALL ON FUNCTION opengeni_insights_internal.activity_clean_hours(uuid,uuid,timestamptz,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.activity_spans(tstzmultirange) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.activity_usage_raw(uuid,uuid,timestamptz,timestamptz,text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.activity_usage_hours_v1(uuid,timestamptz,timestamptz,text[]) FROM PUBLIC;

DO $install$
DECLARE data_schema text := current_schema();
BEGIN
  -- The same fold for online backfill and both partially covered edges.
  -- Group contributions separately so their cardinality never multiplies a
  -- call's amounts. A null source may occur more than once in one call.
  EXECUTE format($ddl$
    CREATE FUNCTION opengeni_insights_internal.activity_model_raw(
      a uuid, w uuid, lo timestamptz, hi timestamptz
    ) RETURNS SETOF opengeni_private.activity_model_hours LANGUAGE sql STABLE AS $$
      WITH source AS MATERIALIZED (
        SELECT date_trunc('hour',f.occurred_at,'UTC') AS hour,f.session_id,f.provider,f.model,
          f.billing_path,f.scheduled_task_id,f.input_tokens,f.output_tokens,f.cached_tokens,
          f.cache_write_tokens,f.reasoning_tokens,f.total_tokens,f.priced_cost_micros,
          f.estimated_provider_cost_micros,f.equivalent_credit_cost_micros,f.recorded_at,
          f.context_contributions,f.occurred_at,f.id
        FROM %1$I.model_call_facts f WHERE f.account_id=a AND f.workspace_id=w
          AND f.occurred_at>=lo AND f.occurred_at<hi
      ), amounts AS (
        SELECT hour,session_id,provider,model,billing_path,scheduled_task_id,
          sum(input_tokens) AS inputs,sum(output_tokens) AS outputs,sum(cached_tokens) AS cached,
          sum(input_tokens) FILTER(WHERE cached_tokens IS NOT NULL) AS cache_inputs,
          sum(cache_write_tokens) AS writes,sum(reasoning_tokens) AS reasoning,sum(total_tokens) AS tokens,
          count(total_tokens) AS known,count(input_tokens) FILTER(WHERE cached_tokens IS NOT NULL) AS cache_known,
          sum(priced_cost_micros) AS priced,sum(estimated_provider_cost_micros) AS estimated,
          count(estimated_provider_cost_micros) AS estimated_known,sum(equivalent_credit_cost_micros) AS equivalent,
          count(equivalent_credit_cost_micros) AS equivalent_known,count(*) AS calls,
          count(context_contributions) AS covered,max(recorded_at) AS recorded_at,
          max(occurred_at) AS last_at,(array_agg(id ORDER BY occurred_at DESC,id DESC))[1] AS last_id
        FROM source GROUP BY 1,2,3,4,5,6
      ), entries AS (
        SELECT hour,session_id,provider,model,billing_path,scheduled_task_id,entry->>'source' AS source_name,
          sum((entry->>'items')::bigint) AS items,sum((entry->>'estimatedTokens')::bigint) AS tokens,
          sum((entry->>'utf8Bytes')::bigint) AS bytes,
          count(*) FILTER(WHERE entry->>'source' IS NOT NULL OR NOT EXISTS (
            SELECT FROM jsonb_array_elements(context_contributions) WITH ORDINALITY prev(e,i)
            WHERE i<ordinal AND e->>'source' IS NULL)) AS calls
        FROM source CROSS JOIN LATERAL jsonb_array_elements(context_contributions) WITH ORDINALITY e(entry,ordinal)
        GROUP BY 1,2,3,4,5,6,7
      ), contributions AS (
        SELECT hour,session_id,provider,model,billing_path,scheduled_task_id,
          jsonb_agg(jsonb_build_object('source',source_name,'items',items,'estimatedTokens',tokens,
            'utf8Bytes',bytes,'calls',calls)) AS payload
        FROM entries GROUP BY 1,2,3,4,5,6
      )
      SELECT w,a,m.*,c.payload,false FROM amounts m LEFT JOIN contributions c ON c.hour=m.hour
        AND c.session_id=m.session_id AND c.provider=m.provider AND c.model=m.model
        AND c.billing_path=m.billing_path AND c.scheduled_task_id IS NOT DISTINCT FROM m.scheduled_task_id
    $$
  $ddl$,data_schema);

  -- Match workspace_insights_amount_fact_rows (1906) for the unfiltered
  -- workspace. The caller still uses the original projection for drilldowns.
  -- ids of private calls, including the last-id tie breaker, never leave this
  -- routine. Detail rows are disjoint from amounts (calls=0).
  EXECUTE format($ddl$
    CREATE FUNCTION opengeni_private.activity_model_hours_v1(
      w uuid, lo timestamptz, hi timestamptz, include_recent boolean
    ) RETURNS TABLE(
      id uuid,session_id uuid,root_session_id uuid,turn_id uuid,provider text,provider_api text,
      model text,billing_path text,scheduled_task_id uuid,input_tokens numeric,output_tokens numeric,
      cached_tokens numeric,cache_write_tokens numeric,reasoning_tokens numeric,total_tokens numeric,
      priced_cost_micros numeric,estimated_provider_cost_micros numeric,equivalent_credit_cost_micros numeric,
      pricing_source text,context_contributions jsonb,occurred_at timestamptz,recorded_at timestamptz,
      private_owner_key text,private_name text,cache_input_tokens numeric,token_known_calls bigint,
      cache_known_calls bigint,estimated_provider_cost_known_calls bigint,equivalent_credit_cost_known_calls bigint,
      calls bigint,covered_calls bigint
    ) LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog,%1$I,pg_temp
    SET plan_cache_mode TO force_custom_plan SET jit TO off AS $$
    DECLARE
      a uuid := nullif(current_setting('opengeni.account_id',true),'')::uuid;
      actor text := nullif(current_setting('opengeni.subject_id',true),'');
      human text := nullif(current_setting('opengeni.initiating_human_subject_id',true),'');
      previous_lifecycle text := current_setting('opengeni.organization_tenancy_lifecycle',true);
      inventory uuid;
    BEGIN
      PERFORM opengeni_private.session_variable_set_attachments_protocol_v1_active();
      IF a IS NULL OR w IS NULL OR w IS DISTINCT FROM nullif(current_setting('opengeni.workspace_id',true),'')::uuid THEN
        RAISE EXCEPTION 'Activity model scope mismatch' USING ERRCODE='42501';
      END IF;
      IF lo IS NULL OR hi IS NULL OR NOT isfinite(lo) OR NOT isfinite(hi) OR hi<lo OR hi-lo>interval '370 days' THEN
        RAISE EXCEPTION 'Invalid Activity model window' USING ERRCODE='22023';
      END IF;
      IF lo=hi THEN RETURN; END IF;
      inventory:=opengeni_private.open_session_tenancy_fence_inventory(%2$s::oid);
      PERFORM set_config('opengeni.organization_tenancy_lifecycle','organization_membership_lifecycle',true);
      INSERT INTO opengeni_private.insights_fact_read_runtime_capabilities
        (backend_pid,transaction_id,capability_kind,account_id,workspace_id,subject_id,initiating_human_subject_id)
      VALUES(pg_backend_pid(),pg_current_xact_id(),'model_call_facts',a,w,actor,human);
      RETURN QUERY
        WITH coverage AS MATERIALIZED (
          SELECT opengeni_insights_internal.activity_clean_hours(a,w,lo,hi) AS clean
        ), amounts AS MATERIALIZED (
          SELECT h.* FROM coverage c CROSS JOIN LATERAL opengeni_insights_internal.activity_spans(c.clean) r
          JOIN opengeni_private.activity_model_hours h ON h.workspace_id=w AND h.account_id=a
            AND h.daily=r.daily AND h.hour>=lower(r.span) AND h.hour<upper(r.span)
          UNION ALL
          SELECT h.* FROM coverage c CROSS JOIN LATERAL unnest(tstzmultirange(tstzrange(lo,hi,'[)'))-c.clean) r(span)
          CROSS JOIN LATERAL opengeni_insights_internal.activity_model_raw(a,w,lower(r.span),upper(r.span)) h
        ), audience AS MATERIALIZED (
          SELECT s.id,s.root_session_id,s.owner_subject_id,s.owner_organization_membership_id,
            (actor IS NULL OR s.visibility='workspace_shared' OR coalesce(
              (s.owner_organization_membership_id::text||':'||s.owner_subject_id)
                = ANY((SELECT %1$I.session_private_actor_visible_keys())::text[]),false)) AS visible
          FROM %1$I.insights_audience_sessions s WHERE s.account_id=a AND s.workspace_id=w
        ), candidates AS (
          -- Every omitted group has at least 51 newer visible calls. Fetch
          -- each selected chat-day once even when several models tied.
          SELECT DISTINCT ranked.session_id,date_trunc('day',ranked.hour,'UTC') AS day FROM (
            SELECT m.session_id,m.hour FROM amounts m JOIN audience leaf ON leaf.id=m.session_id
            WHERE include_recent AND leaf.visible ORDER BY m.last_at DESC,m.last_id DESC LIMIT 51
          ) ranked
        ), recent AS (
          SELECT f.* FROM candidates k CROSS JOIN LATERAL (
            SELECT x.id,x.session_id,x.turn_id,x.provider,x.provider_api,x.model,x.billing_path,
              x.input_tokens,x.output_tokens,x.cached_tokens,x.cache_write_tokens,x.reasoning_tokens,
              x.total_tokens,x.priced_cost_micros,x.estimated_provider_cost_micros,
              x.equivalent_credit_cost_micros,x.pricing_source,x.occurred_at,x.recorded_at
            FROM %1$I.model_call_facts x WHERE x.account_id=a AND x.workspace_id=w AND x.session_id=k.session_id
              AND x.occurred_at>=greatest(lo,k.day) AND x.occurred_at<least(hi,k.day+interval '24 hours')
            ORDER BY x.occurred_at DESC,x.id DESC LIMIT 51
          ) f ORDER BY f.occurred_at DESC,f.id DESC LIMIT 51
        )
        SELECT NULL::uuid,CASE WHEN leaf.visible THEN m.session_id END,
          CASE WHEN leaf.visible AND root.visible THEN root.id END,NULL::uuid,m.provider,NULL::text,m.model,m.billing_path,
          CASE WHEN leaf.visible THEN m.scheduled_task_id END,m.input_tokens,m.output_tokens,m.cached_tokens,
          m.cache_write_tokens,m.reasoning_tokens,m.total_tokens,m.priced_cost_micros,m.estimated_provider_cost_micros,
          m.equivalent_credit_cost_micros,NULL::text,CASE WHEN leaf.visible THEN m.contributions END,m.hour,m.recorded_at,
          CASE WHEN NOT leaf.visible AND coalesce(leaf.owner_subject_id,leaf.owner_organization_membership_id::text) IS NOT NULL
            THEN encode(sha256(convert_to(a::text||':'||coalesce(leaf.owner_subject_id,leaf.owner_organization_membership_id::text),'UTF8')),'hex') END,
          CASE WHEN NOT leaf.visible THEN coalesce(u.name,access.subject_label) END,
          m.cache_input_tokens,m.token_known_calls,m.cache_known_calls,m.estimated_provider_cost_known_calls,
          m.equivalent_credit_cost_known_calls,m.calls,CASE WHEN leaf.visible THEN m.covered_calls ELSE 0 END
        FROM amounts m LEFT JOIN audience leaf ON leaf.id=m.session_id LEFT JOIN audience root ON root.id=leaf.root_session_id
        LEFT JOIN %1$I.workspace_memberships access ON access.account_id=a AND access.workspace_id=w AND access.subject_id=leaf.owner_subject_id
        LEFT JOIN %1$I.auth_users u ON access.subject_id='user:'||u.id
        UNION ALL
        SELECT f.id,f.session_id,NULL::uuid,f.turn_id,f.provider,f.provider_api,f.model,f.billing_path,NULL::uuid,
          f.input_tokens,f.output_tokens,f.cached_tokens,f.cache_write_tokens,f.reasoning_tokens,f.total_tokens,
          f.priced_cost_micros,f.estimated_provider_cost_micros,f.equivalent_credit_cost_micros,f.pricing_source,
          NULL::jsonb,f.occurred_at,f.recorded_at,NULL::text,NULL::text,NULL::numeric,
          0::bigint,0::bigint,0::bigint,0::bigint,0::bigint,0::bigint FROM recent f;
      DELETE FROM opengeni_private.insights_fact_read_runtime_capabilities
        WHERE backend_pid=pg_backend_pid() AND transaction_id=pg_current_xact_id_if_assigned() AND capability_kind='model_call_facts';
      PERFORM opengeni_private.close_session_tenancy_fence_inventory(inventory);
      PERFORM set_config('opengeni.organization_tenancy_lifecycle',coalesce(previous_lifecycle,''),true);
    END $$
  $ddl$,data_schema,data_schema::regnamespace::oid);
END $install$;
REVOKE ALL ON FUNCTION opengeni_insights_internal.activity_model_raw(uuid,uuid,timestamptz,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.activity_model_hours_v1(uuid,timestamptz,timestamptz,boolean) FROM PUBLIC;

-- One short transaction per step. Only maintainers compete for a scope;
-- NO KEY UPDATE does not conflict with a writer's foreign-key check. Repair
-- old hours independently of forward progress. In particular never use a
-- sequence or a timestamp as evidence that all earlier writes committed.
DO $install$
DECLARE data_schema text := current_schema();
BEGIN
  EXECUTE format($ddl$
    CREATE FUNCTION opengeni_private.maintain_activity_hours_v1() RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog,%1$I,pg_temp
    SET plan_cache_mode TO force_custom_plan SET jit TO off AS $$
    DECLARE
      previous_account text := current_setting('opengeni.account_id',true);
      previous_workspace text := current_setting('opengeni.workspace_id',true);
      previous_subject text := current_setting('opengeni.subject_id',true);
      previous_human text := current_setting('opengeni.initiating_human_subject_id',true);
      a uuid; w uuid; lo timestamptz; hi timestamptz; cutoff timestamptz;
      day_lo timestamptz; day_hi timestamptz;
      closed timestamptz := date_trunc('hour',statement_timestamp(),'UTC');
      advance boolean := false;
      seed_after uuid; seeded uuid[];
    BEGIN
      PERFORM opengeni_private.session_variable_set_attachments_protocol_v1_active();
      -- No source DDL locks while visiting old workspaces. Inserts after
      -- activation have their own trigger, even behind this cursor. Never
      -- skip a deleting workspace: its deletion could still roll back.
      SELECT last_id INTO seed_after FROM opengeni_private.activity_seed FOR UPDATE SKIP LOCKED;
      IF FOUND THEN
        WITH page AS MATERIALIZED (
          SELECT id,account_id FROM %1$I.workspaces WHERE seed_after IS NULL OR id>seed_after
          ORDER BY id LIMIT 256 FOR KEY SHARE NOWAIT
        ), added AS (
          INSERT INTO opengeni_private.activity_scopes(workspace_id,account_id)
          SELECT id,account_id FROM page ON CONFLICT DO NOTHING
        ) SELECT array_agg(id ORDER BY id) INTO seeded FROM page;
        IF cardinality(seeded)=256 THEN
          UPDATE opengeni_private.activity_seed SET last_id=seeded[256];
          RETURN true;
        END IF;
        DELETE FROM opengeni_private.activity_seed;
      END IF;
      -- Take source locks before scope locks, including during TRUNCATE.
      LOCK TABLE %1$I.model_call_facts, %1$I.usage_events IN ACCESS SHARE MODE;
      -- Alternate the two queues under sustained corrections. A forward step
      -- also consumes any invalidations it passes during backfill.
      IF random()<0.5 THEN
        SELECT s.account_id,s.workspace_id,s.through_hour INTO a,w,lo
        FROM opengeni_private.activity_scopes s WHERE s.through_hour<'infinity'
          AND (s.retry_after IS NULL OR s.retry_after<=statement_timestamp())
        ORDER BY s.through_hour,s.workspace_id LIMIT 1 FOR NO KEY UPDATE SKIP LOCKED;
        advance:=FOUND;
      END IF;
      IF NOT advance THEN
        -- Seek past duplicates, not one row lock per marker. Only consider
        -- the first 32 distinct closed keys; a key beyond coverage is
        -- consumed by forward progress, not by a repair.
        WITH RECURSIVE keys AS (
          (SELECT d.hour,d.workspace_id,1 AS depth FROM opengeni_private.activity_dirty_hours d
           WHERE d.hour<closed ORDER BY d.hour,d.workspace_id LIMIT 1)
          UNION ALL
          SELECT next.*,k.depth+1 FROM keys k CROSS JOIN LATERAL (
            SELECT d.hour,d.workspace_id FROM opengeni_private.activity_dirty_hours d
            WHERE d.hour<closed AND (d.hour,d.workspace_id)>(k.hour,k.workspace_id)
            ORDER BY d.hour,d.workspace_id LIMIT 1
          ) next WHERE k.depth<32
        )
        SELECT s.account_id,s.workspace_id,k.hour INTO a,w,lo
        FROM keys k JOIN opengeni_private.activity_scopes s ON s.workspace_id=k.workspace_id
        WHERE k.hour<s.through_hour AND (s.retry_after IS NULL OR s.retry_after<=statement_timestamp())
        ORDER BY k.depth LIMIT 1 FOR NO KEY UPDATE OF s SKIP LOCKED;
        -- A single failed scope can occupy all 32 keys. During cooldown
        -- only, seek one dirty key per other workspace instead of scanning
        -- the failed workspace's backlog of duplicate markers.
        IF NOT FOUND AND EXISTS (SELECT FROM opengeni_private.activity_scopes WHERE retry_after>statement_timestamp()) THEN
          SELECT s.account_id,s.workspace_id,k.hour INTO a,w,lo
          FROM opengeni_private.activity_scopes s CROSS JOIN LATERAL (
            SELECT d.hour FROM opengeni_private.activity_dirty_hours d
            WHERE d.workspace_id=s.workspace_id AND d.account_id=s.account_id
              AND d.hour<least(closed,s.through_hour) ORDER BY d.hour LIMIT 1
          ) k WHERE s.retry_after IS NULL OR s.retry_after<=statement_timestamp()
          LIMIT 1 FOR NO KEY UPDATE OF s SKIP LOCKED;
        END IF;
        IF NOT FOUND THEN
          SELECT s.account_id,s.workspace_id,s.through_hour INTO a,w,lo
          FROM opengeni_private.activity_scopes s WHERE s.through_hour<'infinity'
            AND (s.retry_after IS NULL OR s.retry_after<=statement_timestamp())
          ORDER BY s.through_hour,s.workspace_id LIMIT 1 FOR NO KEY UPDATE SKIP LOCKED;
          IF NOT FOUND THEN RETURN false; END IF;
          advance:=true;
        END IF;
      END IF;
      BEGIN
      PERFORM set_config('opengeni.account_id',a::text,true),set_config('opengeni.workspace_id',w::text,true),
        set_config('opengeni.subject_id','',true),set_config('opengeni.initiating_human_subject_id','',true);
      INSERT INTO opengeni_private.insights_fact_read_runtime_capabilities
        (backend_pid,transaction_id,capability_kind,account_id,workspace_id,subject_id,initiating_human_subject_id)
      VALUES(pg_backend_pid(),pg_current_xact_id(),'model_call_facts',a,w,NULL,NULL),
            (pg_backend_pid(),pg_current_xact_id(),'usage_events',a,w,NULL,NULL);
      IF advance THEN
        -- Seek past empty history. Stop before the hour containing the
        -- 10,001st row of either stream, taking at least one complete hour.
        -- Include future-dated history too. Once complete, +infinity keeps
        -- idle scopes off the queue forever; new writes always invalidate.
        SELECT least(
          (SELECT f.occurred_at FROM %1$I.model_call_facts f WHERE f.account_id=a AND f.workspace_id=w
            AND f.occurred_at>=lo ORDER BY f.occurred_at OFFSET 10000 LIMIT 1),
          (SELECT u.occurred_at FROM %1$I.usage_events u WHERE u.account_id=a AND u.workspace_id=w
            AND u.occurred_at>=lo ORDER BY u.occurred_at OFFSET 10000 LIMIT 1),'infinity'::timestamptz)
        INTO cutoff;
        hi:=greatest(lo+interval '1 hour',date_trunc('hour',cutoff,'UTC'));
        IF hi='-infinity'::timestamptz THEN RAISE EXCEPTION 'Invalid Activity history'; END IF;
      ELSE
        hi:=lo+interval '1 hour';
      END IF;
      -- Delete markers BEFORE taking the source snapshots. A concurrent
      -- commit is either included or still marked dirty (possibly both).
      DELETE FROM opengeni_private.activity_dirty_hours d
        WHERE d.account_id=a AND d.workspace_id=w AND d.hour>=lo AND d.hour<hi;
      DELETE FROM opengeni_private.activity_model_hours m
        WHERE m.account_id=a AND m.workspace_id=w AND NOT m.daily AND m.hour>=lo AND m.hour<hi;
      DELETE FROM opengeni_private.activity_usage_hours u
        WHERE u.account_id=a AND u.workspace_id=w AND NOT u.daily AND u.hour>=lo AND u.hour<hi;
      INSERT INTO opengeni_private.activity_model_hours
        SELECT * FROM opengeni_insights_internal.activity_model_raw(a,w,lo,hi);
      INSERT INTO opengeni_private.activity_usage_hours
        SELECT * FROM opengeni_insights_internal.activity_usage_raw(a,w,lo,hi,
          ARRAY['model.cost','sandbox.warm_seconds','model.tokens','agent_run.created']);
      -- Only compact days completed by this step. Repairs replace the
      -- touched day in the same transaction. An incomplete day cannot be
      -- selected by activity_spans, even mid-backfill or after TRUNCATE.
      day_lo:=date_trunc('day',lo,'UTC');
      day_hi:=CASE WHEN advance THEN date_trunc('day',hi,'UTC') ELSE day_lo+interval '24 hours' END;
      IF day_lo<day_hi THEN
        DELETE FROM opengeni_private.activity_usage_hours u WHERE u.workspace_id=w AND u.account_id=a
          AND u.daily AND u.hour>=day_lo AND u.hour<day_hi;
        INSERT INTO opengeni_private.activity_usage_hours
          SELECT w,a,date_trunc('day',u.hour,'UTC'),u.event_type,u.session_id,u.group_id,sum(u.quantity),true
          FROM opengeni_private.activity_usage_hours u WHERE u.workspace_id=w AND u.account_id=a
            AND NOT u.daily AND u.hour>=day_lo AND u.hour<day_hi GROUP BY 3,4,5,6;
        DELETE FROM opengeni_private.activity_model_hours m WHERE m.workspace_id=w AND m.account_id=a
          AND m.daily AND m.hour>=day_lo AND m.hour<day_hi;
        INSERT INTO opengeni_private.activity_model_hours
        WITH hours AS MATERIALIZED (
          SELECT date_trunc('day',h.hour,'UTC') AS day,h.* FROM opengeni_private.activity_model_hours h
          WHERE h.workspace_id=w AND h.account_id=a AND NOT h.daily AND h.hour>=day_lo AND h.hour<day_hi
        ), amounts AS (
          SELECT day,session_id,provider,model,billing_path,scheduled_task_id,
            sum(input_tokens) AS inputs,sum(output_tokens) AS outputs,sum(cached_tokens) AS cached,
            sum(cache_input_tokens) AS cache_inputs,sum(cache_write_tokens) AS writes,
            sum(reasoning_tokens) AS reasoning,sum(total_tokens) AS tokens,
            sum(token_known_calls) AS known,sum(cache_known_calls) AS cache_known,
            sum(priced_cost_micros) AS priced,sum(estimated_provider_cost_micros) AS estimated,
            sum(estimated_provider_cost_known_calls) AS estimated_known,sum(equivalent_credit_cost_micros) AS equivalent,
            sum(equivalent_credit_cost_known_calls) AS equivalent_known,sum(calls) AS calls,sum(covered_calls) AS covered,
            max(recorded_at) AS recorded_at,max(last_at) AS last_at,
            (array_agg(last_id ORDER BY last_at DESC,last_id DESC))[1] AS last_id
          FROM hours GROUP BY 1,2,3,4,5,6
        ), entries AS (
          SELECT day,session_id,provider,model,billing_path,scheduled_task_id,entry->>'source' AS source_name,
            sum((entry->>'items')::numeric) AS items,sum((entry->>'estimatedTokens')::numeric) AS tokens,
            sum((entry->>'utf8Bytes')::numeric) AS bytes,sum((entry->>'calls')::numeric) AS calls
          FROM hours CROSS JOIN LATERAL jsonb_array_elements(contributions) e(entry) GROUP BY 1,2,3,4,5,6,7
        ), contributions AS (
          SELECT day,session_id,provider,model,billing_path,scheduled_task_id,
            jsonb_agg(jsonb_build_object('source',source_name,'items',items,'estimatedTokens',tokens,
              'utf8Bytes',bytes,'calls',calls)) AS payload FROM entries GROUP BY 1,2,3,4,5,6
        )
        SELECT w,a,m.*,c.payload,true FROM amounts m LEFT JOIN contributions c ON c.day=m.day
          AND c.session_id=m.session_id AND c.provider=m.provider AND c.model=m.model
          AND c.billing_path=m.billing_path AND c.scheduled_task_id IS NOT DISTINCT FROM m.scheduled_task_id;
      END IF;
      UPDATE opengeni_private.activity_scopes SET through_hour=CASE WHEN advance THEN hi ELSE through_hour END,
        retry_after=NULL WHERE workspace_id=w AND account_id=a AND (advance OR retry_after IS NOT NULL);
      DELETE FROM opengeni_private.insights_fact_read_runtime_capabilities
        WHERE backend_pid=pg_backend_pid() AND transaction_id=pg_current_xact_id_if_assigned()
          AND capability_kind IN ('model_call_facts','usage_events');
      PERFORM set_config('opengeni.account_id',coalesce(previous_account,''),true),
        set_config('opengeni.workspace_id',coalesce(previous_workspace,''),true),
        set_config('opengeni.subject_id',coalesce(previous_subject,''),true),
        set_config('opengeni.initiating_human_subject_id',coalesce(previous_human,''),true);
      EXCEPTION WHEN query_canceled OR data_exception OR integrity_constraint_violation OR lock_not_available THEN
        -- The inner subtransaction (including the capability and GUCs) has
        -- rolled back. Commit only the cooldown; NULL tells the caller to
        -- surface the failure *after* this transaction has committed.
        UPDATE opengeni_private.activity_scopes SET retry_after=clock_timestamp()+interval '5 minutes'
          WHERE workspace_id=w AND account_id=a;
        RAISE WARNING 'Activity replacement deferred (SQLSTATE %%)', SQLSTATE;
        RETURN NULL;
      END;
      RETURN true;
    END $$
  $ddl$,data_schema);
END $install$;
REVOKE ALL ON FUNCTION opengeni_private.maintain_activity_hours_v1() FROM PUBLIC;

-- One marker per touched workspace/hour per statement. Never consult a
-- coverage watermark in a writer: a concurrent backfill may advance it.
DO $triggers$
DECLARE
  relation text;
  change text;
  transition text;
  rows_sql text;
  -- Same mandatory owner check as 1968, before touching transition rows.
  guard constant text := $guard$BEGIN
  -- Opengeni: an owner trigger lends its owner's rights to no other table owner.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class relation
    WHERE relation.oid OPERATOR(pg_catalog.=) TG_RELID
      AND pg_catalog.pg_has_role(relation.relowner, CURRENT_USER, 'USAGE')
  ) THEN
    RAISE EXCEPTION 'trigger % runs only on tables whose owner holds its function''s rights', TG_NAME
      USING ERRCODE = '42501';
  END IF;
$guard$;
BEGIN
  FOREACH change IN ARRAY ARRAY['insert','delete','update'] LOOP
    transition:=CASE change WHEN 'insert' THEN 'NEW TABLE AS added' WHEN 'delete' THEN 'OLD TABLE AS removed'
      ELSE 'OLD TABLE AS removed NEW TABLE AS added' END;
    rows_sql:=CASE change WHEN 'insert' THEN 'SELECT workspace_id,account_id,occurred_at FROM added'
      WHEN 'delete' THEN 'SELECT workspace_id,account_id,occurred_at FROM removed'
      ELSE 'SELECT workspace_id,account_id,occurred_at FROM removed UNION ALL SELECT workspace_id,account_id,occurred_at FROM added' END;
    -- Both sources already enforce (workspace_id,account_id) on insert.
    -- Only old rows can belong to a workspace that is being deleted.
    EXECUTE format($ddl$
      CREATE FUNCTION opengeni_insights_internal.activity_changed_%1$s() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog,pg_temp AS $$%4$s
        INSERT INTO opengeni_private.activity_dirty_hours(workspace_id,account_id,hour)
        SELECT DISTINCT x.workspace_id,x.account_id,date_trunc('hour',x.occurred_at,'UTC')
        FROM (%2$s) x %3$s
        WHERE isfinite(x.occurred_at);
        RETURN NULL;
      END $$
    $ddl$,change,rows_sql,CASE WHEN change='insert' THEN '' ELSE
      format('JOIN %I.workspaces w ON w.id=x.workspace_id AND w.account_id=x.account_id',current_schema()) END,guard);
    EXECUTE format('REVOKE ALL ON FUNCTION opengeni_insights_internal.activity_changed_%s() FROM PUBLIC',change);
    FOREACH relation IN ARRAY ARRAY['model_call_facts','usage_events'] LOOP
      EXECUTE format('CREATE TRIGGER activity_%1$s AFTER %1$s ON %2$I REFERENCING %3$s
        FOR EACH STATEMENT EXECUTE FUNCTION opengeni_insights_internal.activity_changed_%1$s()',change,relation,transition);
    END LOOP;
  END LOOP;
  EXECUTE format($ddl$
    CREATE FUNCTION opengeni_insights_internal.activity_reset() RETURNS trigger LANGUAGE plpgsql
    SECURITY DEFINER SET search_path TO pg_catalog,pg_temp AS $$%s
      UPDATE opengeni_private.activity_scopes SET through_hour='-infinity';
      RETURN NULL;
    END $$
  $ddl$,guard);
  EXECUTE format($ddl$
    CREATE FUNCTION opengeni_insights_internal.activity_new_scope() RETURNS trigger LANGUAGE plpgsql
    SECURITY DEFINER SET search_path TO pg_catalog,pg_temp AS $$%s
      INSERT INTO opengeni_private.activity_scopes(workspace_id,account_id) VALUES(NEW.id,NEW.account_id);
      RETURN NULL;
    END $$
  $ddl$,guard);
END $triggers$;
REVOKE ALL ON FUNCTION opengeni_insights_internal.activity_reset() FROM PUBLIC;
CREATE TRIGGER activity_reset AFTER TRUNCATE ON usage_events
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_insights_internal.activity_reset();
CREATE TRIGGER activity_reset AFTER TRUNCATE ON model_call_facts
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_insights_internal.activity_reset();

REVOKE ALL ON FUNCTION opengeni_insights_internal.activity_new_scope() FROM PUBLIC;
CREATE TRIGGER activity_new_scope AFTER INSERT ON workspaces
  FOR EACH ROW EXECUTE FUNCTION opengeni_insights_internal.activity_new_scope();

DO $grant$
DECLARE application_role text;
BEGIN
  FOR application_role IN
    SELECT r.rolname FROM pg_catalog.jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles',true),''),'[]')::jsonb
    ) configured(value) JOIN pg_catalog.pg_roles r ON r.rolname=configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname='opengeni_app')
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION opengeni_private.maintain_activity_hours_v1(),
      opengeni_private.activity_model_hours_v1(uuid,timestamptz,timestamptz,boolean),
      opengeni_private.activity_usage_hours_v1(uuid,timestamptz,timestamptz,text[]) TO %I',application_role);
  END LOOP;
END $grant$;
