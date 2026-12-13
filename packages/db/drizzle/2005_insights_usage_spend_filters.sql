-- deployment-mode: rolling
-- online-safety-exception: unbatched-data: marks the levels of every scope that has them to be built again, on the scopes table, which holds one row per workspace (none with levels in production yet); the worker's batched backfill steps rebuild them online
-- Spend reads a busy year filtered by project, person, agent, schedule or
-- model in under a second, alone or with a grouping.
--
-- 2002's axis rollups sum a day (and a UTC month) per visibility class and
-- one grouping value, so Spend's single-pass reader serves an unfiltered
-- read from them. A filter (other than payer) still sent the read to the
-- day rollups, one row per day, attribute set, model, payer and schedule:
-- a year of a busy workspace timed out. This migration adds pair axes to
-- the same table: per day and class the sums per two grouping values, for
-- every pair of model (1), schedule (2), project (3), agent (4) and person
-- (5): axis 10*f+g for f<g (12, 13, 14, 15, 23, 24, 25, 34, 35, 45). The
-- model takes the provider and model columns, the lower of the other values
-- value_id and the higher value_text (a person's subject; a schedule,
-- project or agent id as text), except that a model's pair with a person
-- keeps the person as axis 5 does (membership and subject). Only rows a
-- viewer can see as items get pair rows (priced, with their chat and root
-- chat present): a filter keeps only items, so the other rows never serve
-- one. They are written with the other axes, by the same functions and from
-- the same deltas, and the backfill makes them whole the same way.
--
-- A filtered read (insights_usage_day_payloads_filtered) takes the level of
-- its axes: the filters' and the grouping's (provider and model are one
-- axis, payer is a column of every level). One axis is its axis rows, two
-- are their pair rows. It reads the level's day rows of the window and the
-- rows not folded yet (insights_usage_day_extra), keeps the filtered items
-- and returns, as the unfiltered reader does, one row per group for the
-- window and per day the six largest groups and the rest. "Data through"
-- and the filter lists stay unfiltered, from axis 0 and the axis rows, as
-- before.
--
-- By root chat, 2002 ranked a window's root chats from per-day ranks (a
-- year: every root's days) and sent a filtered read per chat. A new table,
-- insights_usage_root_spans, holds each root chat's all-time sums per
-- attribute set, and per model, with the first and last day they cover. A
-- window that holds all of a root's days (most of them, over a year) takes
-- its sums from there; a root reaching outside the window is summed per
-- day from its own rows, as before. One index-only pass over the rows that
-- end in the window counts and ranks the roots. A read by root chat
-- filtered by one model, projects, agents or people (two of those axes at
-- most) takes the spans of the model and of the attribute sets the filters
-- keep, and the rest of the root chats from the filters' level.
--
-- Still read from the day rollups: three or more axes; by root chat with a
-- provider, schedule, several models or a payer filter; a root chat filter
-- with a grouping (as 2002: per chat for small trees).
--
-- Rolling: Spend's reader takes the filtered path only when the caller
-- names its filters (opengeni.insights_usage_day_query's "filter", sent by
-- this release) and the scope's levels are whole, so the previous release
-- reads as before. Every scope with levels backfills them again (its
-- levels are not whole until then and Spend reads its day rollups
-- meanwhile); production has none (the worker cannot run the maintenance
-- definer yet).
SET LOCAL statement_timeout = '5min';

-- The pair axes, in the two functions that make axis rows from day rows (a
-- fold's deltas and a backfill step's target). Patched in place at exact
-- anchors (signature, owner, grants and settings kept); a definition that
-- no longer matches fails the migration.
DO $axes$
DECLARE
  routines constant regprocedure[] := ARRAY[
    'opengeni_insights_internal.insights_usage_day_apply_levels(uuid,uuid,opengeni_private.insights_usage_day_rollups[])'::regprocedure,
    'opengeni_insights_internal.insights_usage_day_backfill_step(uuid,uuid,integer)'::regprocedure];
  aliases constant text[] := ARRAY['g', 't'];
  anchors constant text[] := ARRAY[
    $old$CASE WHEN v.axis=1 THEN $P.provider END AS provider,CASE WHEN v.axis=1 THEN $P.model END AS model,$old$,
    $old$CASE v.axis WHEN 2 THEN $P.scheduled_task_id WHEN 3 THEN k.root_channel_id WHEN 4 THEN k.root_agent_id
          WHEN 5 THEN k.leaf_owner_membership END AS value_id,$old$,
    $old$CASE WHEN v.axis=5 THEN k.leaf_owner_subject END AS value_text,$old$,
    $old$CROSS JOIN (VALUES(0::smallint),(1::smallint),(2::smallint),(3::smallint),(4::smallint),(5::smallint)) v(axis)$old$];
  replacements constant text[] := ARRAY[
    $new$CASE WHEN v.axis IN(1,12,13,14,15) THEN $P.provider END AS provider,
        CASE WHEN v.axis IN(1,12,13,14,15) THEN $P.model END AS model,$new$,
    $new$CASE v.axis WHEN 2 THEN $P.scheduled_task_id WHEN 3 THEN k.root_channel_id WHEN 4 THEN k.root_agent_id
          WHEN 5 THEN k.leaf_owner_membership WHEN 12 THEN $P.scheduled_task_id WHEN 13 THEN k.root_channel_id
          WHEN 14 THEN k.root_agent_id WHEN 15 THEN k.leaf_owner_membership WHEN 23 THEN $P.scheduled_task_id
          WHEN 24 THEN $P.scheduled_task_id WHEN 25 THEN $P.scheduled_task_id WHEN 34 THEN k.root_channel_id
          WHEN 35 THEN k.root_channel_id WHEN 45 THEN k.root_agent_id END AS value_id,$new$,
    $new$CASE WHEN v.axis IN(5,15,25,35,45) THEN k.leaf_owner_subject WHEN v.axis=23 THEN k.root_channel_id::text
          WHEN v.axis IN(24,34) THEN k.root_agent_id::text END AS value_text,$new$,
    -- Pair rows only for rows a viewer can see as items.
    $new$JOIN (VALUES(0::smallint),(1::smallint),(2::smallint),(3::smallint),(4::smallint),(5::smallint),(12::smallint),
            (13::smallint),(14::smallint),(15::smallint),(23::smallint),(24::smallint),(25::smallint),(34::smallint),
            (35::smallint),(45::smallint)) v(axis)
            ON v.axis<10 OR($P.provider IS NOT NULL AND coalesce(k.leaf_present AND k.root_present,false))$new$];
  -- The backfill compares its target with every axis row of its days.
  backfill_anchor constant text := $old$r.axis IN(0,1,2,3,4,5) AND NOT r.monthly$old$;
  backfill_replacement constant text := $new$r.axis IN(0,1,2,3,4,5,12,13,14,15,23,24,25,34,35,45) AND NOT r.monthly$new$;
  definition text;
  anchor text;
  i integer;
  j integer;
BEGIN
  FOR i IN 1..cardinality(routines) LOOP
    definition := pg_catalog.pg_get_functiondef(routines[i]);
    FOR j IN 1..cardinality(anchors) LOOP
      anchor := pg_catalog.replace(anchors[j], '$P', aliases[i]);
      IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchor, '')))
        <> pg_catalog.length(anchor) THEN
        RAISE EXCEPTION 'insights spend filters: % changed near: %', routines[i], anchor;
      END IF;
      definition := pg_catalog.replace(definition, anchor, pg_catalog.replace(replacements[j], '$P', aliases[i]));
    END LOOP;
    IF i = 2 THEN
      IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, backfill_anchor, '')))
        <> pg_catalog.length(backfill_anchor) THEN
        RAISE EXCEPTION 'insights spend filters: % changed near: %', routines[i], backfill_anchor;
      END IF;
      definition := pg_catalog.replace(definition, backfill_anchor, backfill_replacement);
    END IF;
    EXECUTE definition;
  END LOOP;
END
$axes$;

-- Pair axes keep day rows only: a filtered read takes its window's days
-- (a month row of a pair would never be read), so axis_apply sums months,
-- and recomputes a month's recording time after a deleted day, for the
-- single axes alone.
DO $months$
DECLARE
  routine constant regprocedure :=
    'opengeni_insights_internal.insights_usage_axis_apply(uuid,uuid,opengeni_private.insights_usage_axis_rollups[])'::regprocedure;
  anchors constant text[] := ARRAY[
    $old$          FROM days d
          GROUP BY d.axis,$old$,
    $old$FROM deleted d WHERE NOT d.monthly AND d.recorded_at IS NOT NULL$old$];
  replacements constant text[] := ARRAY[
    $new$          FROM days d WHERE d.axis<10
          GROUP BY d.axis,$new$,
    $new$FROM deleted d WHERE NOT d.monthly AND d.axis<10 AND d.recorded_at IS NOT NULL$new$];
  definition text := pg_catalog.pg_get_functiondef(routine);
  j integer;
BEGIN
  FOR j IN 1..cardinality(anchors) LOOP
    IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchors[j], '')))
      <> pg_catalog.length(anchors[j]) THEN
      RAISE EXCEPTION 'insights spend filters: % changed near: %', routine, anchors[j];
    END IF;
    definition := pg_catalog.replace(definition, anchors[j], replacements[j]);
  END LOOP;
  EXECUTE definition;
END
$months$;

-- Every scope with levels backfills them again, pair rows included; Spend
-- reads its day rollups until they are whole.
UPDATE opengeni_private.insights_usage_day_rollup_scopes SET levels_ready=false, levels_from=NULL
  WHERE levels AND(levels_ready OR levels_from IS NOT NULL);

-- A root chat's sums over all its days, per attribute set (axis 0), and
-- per model of its priced calls (axis 1, model_key provider/model), with
-- the first and last day they have held rows (never narrowed: a row
-- emptied is deleted instead). amount is the ranking amount (charged plus
-- list micros). A window that holds every day of a root's rows takes its
-- sums from here; single marks the root's (or model's) only row. A tree's
-- chats usually share one attribute set, so a root usually has one row; a
-- filter by project, agent or person keeps the rows of its sets. Written
-- with the root ranks, from the same deltas: a fold's for the days its
-- scope's backfill has built, and a backfill step's target for its days
-- (its first step empties them).
CREATE TABLE opengeni_private.insights_usage_root_spans (
    account_id uuid NOT NULL,
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    root_session_id uuid NOT NULL,
    axis smallint NOT NULL,
    model_key text NOT NULL,
    dim_id bigint NOT NULL,
    class_id bigint NOT NULL,
    priced boolean NOT NULL,
    from_day timestamp with time zone NOT NULL,
    to_day timestamp with time zone NOT NULL,
    calls bigint NOT NULL,
    amount bigint NOT NULL,
    debits bigint NOT NULL,
    single boolean NOT NULL,
    CONSTRAINT insights_usage_root_spans_key PRIMARY KEY (workspace_id, account_id, root_session_id, axis, model_key, dim_id, priced)
);
-- Counting a window's root chats, finding those it does not hold whole,
-- and ranking those it does read the rows whose last day is in or after
-- the window, from the index alone. (No index in ranking order: a fold
-- changes every row's amount it touches, so one would cost every fold a
-- third more index writes, and a window's rows are few enough to rank.)
CREATE INDEX insights_usage_root_spans_window_idx
  ON opengeni_private.insights_usage_root_spans (workspace_id, account_id, axis, model_key, to_day)
  INCLUDE (from_day, root_session_id, class_id, priced, single, dim_id, amount, calls);
COMMENT ON TABLE opengeni_private.insights_usage_root_spans IS
  'All-time sums per root chat and attribute set, and per model, with their first and last day (2005). Read only for a ready scope.';
REVOKE ALL ON TABLE opengeni_private.insights_usage_root_spans FROM PUBLIC;

-- The routines, with 2002's fragments (@NAME(alias)@), expanded below.
DO $install$
DECLARE
  data_schema text := current_schema();
  measures constant text[] := ARRAY['calls','tokenKnownCalls','cacheKnownCalls','cacheWriteKnownCalls','listClassKnownCalls',
    'uncachedInput','cacheRead','cacheWrite','output','reasoning','listMicros','pricedCalls','listApproxCalls',
    'listUncachedInput','listCacheRead','listCacheWrite','listOutput'];
  attrs constant text[] := ARRAY['leaf_present','leaf_visibility','leaf_owner_membership','leaf_owner_subject','leaf_site_restricted',
    'leaf_site_owner','root_present','root_visibility','root_owner_membership','root_owner_subject','root_site_restricted',
    'root_site_owner','root_channel_id','root_agent_id','site_calls'];
  attr_types constant text := 'leaf_present boolean,leaf_visibility text,leaf_owner_membership uuid,leaf_owner_subject text,'
    'leaf_site_restricted boolean,leaf_site_owner text,root_present boolean,root_visibility text,root_owner_membership uuid,'
    'root_owner_subject text,root_site_restricted boolean,root_site_owner text,root_channel_id uuid,root_agent_id uuid,site_calls boolean';
  -- As 1977's: how a viewer sees a row or class ($P), and its kind.
  seen_tpl constant text := $sql$
            coalesce($P.leaf_present AND(NOT $P.leaf_site_restricted OR subject_value IS NULL OR $P.leaf_site_owner=subject_value
              OR $P.leaf_site_owner=human_value),false) AS leaf_seen,
            coalesce($P.root_present AND(NOT $P.root_site_restricted OR subject_value IS NULL OR $P.root_site_owner=subject_value
              OR $P.root_site_owner=human_value),false) AS root_seen,
            subject_value IS NULL OR $P.leaf_visibility='workspace_shared'
              OR coalesce(($P.leaf_owner_membership::text||':'||$P.leaf_owner_subject)=ANY(keys),false) AS leaf_actor,
            subject_value IS NULL OR $P.root_visibility='workspace_shared'
              OR coalesce(($P.root_owner_membership::text||':'||$P.root_owner_subject)=ANY(keys),false) AS root_actor$sql$;
  kind_tpl constant text := $sql$CASE WHEN org AND personal AND NOT detail_allowed THEN 'personal'
              WHEN $P.leaf_seen AND $P.leaf_visibility='user_private' AND(NOT $P.leaf_actor OR NOT detail_allowed) THEN 'private'
              WHEN $P.leaf_seen AND NOT detail_allowed THEN 'restricted'
              WHEN $U THEN 'restricted'
              WHEN(NOT $P.leaf_seen OR NOT $P.root_seen) AND $P.site_calls THEN 'restricted'
              WHEN NOT $P.leaf_seen OR NOT $P.root_seen THEN 'deleted'
              WHEN NOT $P.leaf_actor OR NOT $P.root_actor THEN 'restricted' ELSE 'item' END$sql$;
  tpl jsonb;
  bodies text[] := '{}';
  body text;
  tok record;
  owner_check text;
  i integer;
  depth integer;
BEGIN
  owner_check := pg_catalog.format($sql$IF current_user IS DISTINCT FROM pg_get_userbyid((SELECT relowner FROM pg_class
          WHERE oid='%1$s.credit_ledger_entries'::regclass)) THEN
        RAISE EXCEPTION 'Insights day rollups are owner-maintained only' USING ERRCODE='42501'; END IF;$sql$, data_schema);
  SELECT jsonb_build_object(
    'MCOLS', string_agg('$P.'||quote_ident(m), ',' ORDER BY o),
    'MNEG', string_agg('-$P.'||quote_ident(m), ',' ORDER BY o),
    'MSUM', string_agg('sum($P.'||quote_ident(m)||')::bigint', ',' ORDER BY o),
    'MSUMAS', string_agg('sum($P.'||quote_ident(m)||')::bigint AS '||quote_ident(m), ',' ORDER BY o),
    'MZERO', string_agg('0::bigint', ',' ORDER BY o),
    'MJSON', string_agg(quote_literal(m)||',$P.'||quote_ident(m), ',' ORDER BY o),
    'MJSONIN', string_agg('(($P->>'||quote_literal(m)||')::bigint)', ',' ORDER BY o),
    'MSET', string_agg(quote_ident(m)||'=$P.'||quote_ident(m)||'+excluded.'||quote_ident(m), ',' ORDER BY o),
    'MISZERO', string_agg('$P.'||quote_ident(m)||'=0', ' AND ' ORDER BY o),
    'MSUMZERO', string_agg('sum($P.'||quote_ident(m)||')=0', ' AND ' ORDER BY o),
    'MSIGN', string_agg('sum(v.sign*$P.'||quote_ident(m)||')::bigint', ',' ORDER BY o),
    'MSIGNROW', string_agg('v.sign*$P.'||quote_ident(m), ',' ORDER BY o),
    'MSIGNAS', string_agg('v.sign*$P.'||quote_ident(m)||' AS '||quote_ident(m), ',' ORDER BY o),
    'MTYPES', string_agg(quote_ident(m)||' bigint', ',' ORDER BY o))
  INTO tpl FROM unnest(measures) WITH ORDINALITY u(m, o);
  tpl := tpl || jsonb_build_object(
    'DAY', $sql$(date_trunc('day',$P AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')$sql$,
    'HOUR', $sql$(date_trunc('hour',$P AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')$sql$,
    'HOURUP', $sql$(CASE WHEN $P=@HOUR($P)@ THEN $P ELSE @HOUR($P)@+interval '1 hour' END)$sql$,
    'MONTH', $sql$(date_trunc('month',$P AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')$sql$,
    -- The next UTC month start after a UTC month start. Calendar intervals
    -- added to a timestamptz count in the session's TimeZone, so days are
    -- added as 24 hours and months through UTC wall time.
    'NEXTMONTH', $sql$((($P AT TIME ZONE 'UTC')+interval '1 month') AT TIME ZONE 'UTC')$sql$,
    'ATTRS', (SELECT string_agg('$P.'||c, ',' ORDER BY o) FROM unnest(attrs) WITH ORDINALITY u(c, o)),
    'ATTRNAMES', array_to_string(attrs, ','),
    'ATTRTYPES', attr_types,
    'SEEN', seen_tpl,
    'KIND', replace(kind_tpl, '$U', 'false'),
    'KINDU', replace(kind_tpl, '$U', 'true'),
    'KINDROW', replace(kind_tpl, '$U', '$P.provider IS NULL'),
    -- An attribute set's visibility class: only what decides how a viewer
    -- sees it (owners of shared chats, site owners of unrestricted ones,
    -- the project and the agent left out).
    'CLASS', $sql$ROW(NULL,NULL,$P.leaf_present,$P.leaf_visibility,
        CASE WHEN $P.leaf_visibility='workspace_shared' THEN NULL ELSE $P.leaf_owner_membership END,
        CASE WHEN $P.leaf_visibility='workspace_shared' THEN NULL ELSE $P.leaf_owner_subject END,
        $P.leaf_site_restricted,CASE WHEN $P.leaf_site_restricted THEN $P.leaf_site_owner END,
        $P.root_present,$P.root_visibility,
        CASE WHEN $P.root_visibility='workspace_shared' THEN NULL ELSE $P.root_owner_membership END,
        CASE WHEN $P.root_visibility='workspace_shared' THEN NULL ELSE $P.root_owner_subject END,
        $P.root_site_restricted,CASE WHEN $P.root_site_restricted THEN $P.root_site_owner END,
        NULL,NULL,$P.site_calls)::opengeni_private.insights_usage_chat_attrs$sql$,
    -- Whether a set may be hidden from a viewer (absent or site restricted):
    -- only then do its chats' site calls count.
    'HIDEABLE', $sql$coalesce(NOT $P.leaf_present OR NOT $P.root_present OR $P.leaf_site_restricted OR $P.root_site_restricted,true)$sql$,
    -- HIDEABLE of TAU($P): with the root parts p.
    'TAUHIDE', $sql$coalesce(NOT $P.leaf_present OR NOT p.root_present OR $P.leaf_site_restricted OR p.root_site_restricted,true)$sql$,
    -- The set of a chat recorded under set d (alias) whose root chat now has
    -- the root attributes p: d's own attributes and p's.
    'TAU', $sql$ROW(NULL,NULL,$P.leaf_present,$P.leaf_visibility,$P.leaf_owner_membership,$P.leaf_owner_subject,
        $P.leaf_site_restricted,$P.leaf_site_owner,p.root_present,p.root_visibility,p.root_owner_membership,p.root_owner_subject,
        p.root_site_restricted,p.root_site_owner,p.root_channel_id,p.root_agent_id,
        CASE WHEN coalesce(NOT $P.leaf_present OR NOT p.root_present OR $P.leaf_site_restricted OR p.root_site_restricted,true)
          THEN $P.site_calls ELSE false END)::opengeni_private.insights_usage_chat_attrs$sql$,
    'PERSON', $sql$encode(sha256(convert_to(a::text||':'||$P,'UTF8')),'hex')$sql$);
  -- A day row $P (with its set k) as an axis row of axis v.axis, and the
  -- axes v: none (0), provider and model (1), schedule (2), project (3),
  -- agent (4), person (5).
  tpl := tpl || jsonb_build_object(
    'AXES', $sql$v.axis,$P.day,k.class_id,$P.provider IS NOT NULL AS priced,$P.payer,
        CASE WHEN v.axis=1 THEN $P.provider END AS provider,CASE WHEN v.axis=1 THEN $P.model END AS model,
        CASE v.axis WHEN 2 THEN $P.scheduled_task_id WHEN 3 THEN k.root_channel_id WHEN 4 THEN k.root_agent_id
          WHEN 5 THEN k.leaf_owner_membership END AS value_id,
        CASE WHEN v.axis=5 THEN k.leaf_owner_subject END AS value_text,$P.recorded_at,@MCOLS($P)@,$P.charged_micros,$P.debits$sql$,
    'AXISN', $sql$(VALUES(0::smallint),(1::smallint),(2::smallint),(3::smallint),(4::smallint),(5::smallint)) v(axis)$sql$);
  -- The reader's shared parts (insights_usage_day_payloads_v2's variables).
  tpl := tpl || jsonb_build_object(
    -- The attribute sets matching $P, as a viewer sees them.
    'DIMS', $sql$SELECT k.*,@KIND(k)@ AS kind,@KINDU(k)@ AS kind_unpriced
          FROM(SELECT d.id,d.class_id,@ATTRS(d)@,@SEEN(d)@ FROM opengeni_private.insights_usage_dims d
            WHERE d.account_id=a AND d.workspace_id=w AND $P) k$sql$,
    -- What the rollups do not hold yet, as the viewer sees it.
    'EX', $sql$ex AS MATERIALIZED(SELECT e.*,@KINDROW(e)@ AS kind FROM(SELECT x.*,@SEEN(x)@
            FROM opengeni_insights_internal.insights_usage_day_extra(a,w,lo,hi,first_day,last_day) x) e)$sql$,
    -- The rows of axis axis_n for the window as a viewer sees them, with the
    -- extra rows: the month rows of months mx_lo to mx_hi and the day rows of
    -- the window's other days, less the day rows of those months outside the
    -- window (an organization reads per day).
    'AXSRC', $sql$SELECT x.day,x.kind,x.payer,
              CASE WHEN x.kind='item' AND axis_n=1 THEN x.provider END AS provider,
              CASE WHEN x.kind='item' AND axis_n=1 THEN x.model END AS model,
              CASE WHEN x.kind='item' AND axis_n>1 THEN x.value_id END AS value_id,
              CASE WHEN x.kind='item' AND axis_n=5 THEN x.value_text END AS value_text,
              CASE WHEN x.kind='private' THEN coalesce(x.owner_subject,x.owner_membership::text) END AS person_key,
              CASE WHEN x.kind='private' THEN x.owner_subject END AS name_subject,
              x.recorded_at,@MCOLS(x)@,x.charged_micros,x.debits,x.cut_at,x.edge_at
            FROM(SELECT r.start AS day,CASE WHEN r.priced THEN k.kind ELSE k.kind_unpriced END AS kind,r.payer,r.provider,r.model,
                r.value_id,r.value_text,k.leaf_owner_subject AS owner_subject,k.leaf_owner_membership AS owner_membership,
                CASE WHEN v.sign>0 THEN r.recorded_at END AS recorded_at,@MSIGNAS(r)@,v.sign*r.charged_micros AS charged_micros,
                v.sign*r.debits AS debits,CASE WHEN v.sign<0 THEN r.recorded_at END AS cut_at,
                CASE WHEN v.sign>0 AND @EDGEDAY(r.start)@ THEN r.recorded_at END AS edge_at
              FROM(SELECT r.* FROM opengeni_private.insights_usage_axis_rollups r
                WHERE r.account_id=a AND r.workspace_id=w AND r.axis=axis_n AND NOT r.monthly
                  AND r.start>=CASE WHEN org THEN first_day ELSE least(first_day,mx_lo) END
                  AND r.start<CASE WHEN org THEN last_day ELSE greatest(first_day,mx_lo) END
                UNION ALL SELECT r.* FROM opengeni_private.insights_usage_axis_rollups r
                WHERE NOT org AND r.account_id=a AND r.workspace_id=w AND r.axis=axis_n AND NOT r.monthly
                  AND r.start>=least(last_day,mx_hi) AND r.start<greatest(last_day,mx_hi)) r
              JOIN cls k ON k.id=r.class_id
              CROSS JOIN LATERAL(SELECT CASE WHEN r.start>=first_day AND r.start<last_day THEN 1 ELSE -1 END::bigint AS sign) v
              UNION ALL
              SELECT r.start,CASE WHEN r.priced THEN k.kind ELSE k.kind_unpriced END,r.payer,r.provider,r.model,
                r.value_id,r.value_text,k.leaf_owner_subject,k.leaf_owner_membership,r.recorded_at,@MCOLS(r)@,r.charged_micros,r.debits,
                NULL::timestamptz,CASE WHEN @EDGEMONTH(r.start)@ THEN r.recorded_at END
              FROM opengeni_private.insights_usage_axis_rollups r JOIN cls k ON k.id=r.class_id
              WHERE NOT org AND r.account_id=a AND r.workspace_id=w AND r.axis=axis_n AND r.monthly
                AND r.start>=mx_lo AND r.start<mx_hi
              UNION ALL
              SELECT e.day,e.kind,e.payer,e.provider,e.model,
                CASE axis_n WHEN 2 THEN e.scheduled_task_id WHEN 3 THEN e.root_channel_id WHEN 4 THEN e.root_agent_id
                  WHEN 5 THEN e.leaf_owner_membership END,
                e.leaf_owner_subject,e.leaf_owner_subject,e.leaf_owner_membership,e.recorded_at,@MCOLS(e)@,e.charged_micros,e.debits,
                e.cut_at,CASE WHEN @EDGEDAY(e.day)@ THEN e.recorded_at END
              FROM ex e) x$sql$,
    -- The window's sums per kind, payer and the value of axis axis_n (items)
    -- or the person (private chats); per day for an organization. edge_at:
    -- the latest recording of the rows read that hold an edge day read
    -- whole (THRU).
    'WCELLS', $sql$wcells AS MATERIALIZED(
          SELECT CASE WHEN org THEN y.day END AS day,y.kind,y.payer,y.provider,y.model,y.value_id,y.value_text,y.person_key,
            y.name_subject,ROW(y.kind,y.provider,y.model,y.value_id,y.value_text,y.person_key)::text AS vkey,
            max(y.recorded_at) AS recorded_at,@MSUMAS(y)@,sum(y.charged_micros)::bigint AS charged_micros,sum(y.debits)::bigint AS debits,
            max(y.cut_at) AS cut_at,max(y.edge_at) AS edge_at
          FROM(@AXSRC(window)@) y
          GROUP BY 1,y.kind,y.payer,y.provider,y.model,y.value_id,y.value_text,y.person_key,y.name_subject
          HAVING sum(y.calls)<>0 OR sum(y.debits)<>0)$sql$,
    -- Each cell value's fields, as the per-chat read names them.
    'NAMED', $sql$named AS MATERIALIZED(
          SELECT v.vkey,CASE WHEN v.kind='item' THEN jsonb_build_object('kind','item','workspaceId',w,'workspaceName',wname,
              'personal',personal,'provider',v.provider,'model',v.model,'rootSessionId',@NIL@,'rootTitle',NULL::text,
              'projectId',project.id,'projectName',project.name,'scheduleId',task.id,'scheduleName',task.name,
              'agentId',CASE WHEN axis_n=4 THEN v.value_id END,'agentName',CASE WHEN agent.visibility='workspace'
                OR agent.owner_subject_id=subject_value OR agent.owner_subject_id=human_value THEN agent.name END,
              'person',CASE WHEN v.person_item IS NOT NULL THEN @PERSON(v.person_item)@ END,
              'personName',coalesce(u.name,access.subject_label),'you',CASE WHEN axis_n=5 THEN v.value_text=subject_value END,
              'collapsed',true)
            ELSE jsonb_build_object('kind',v.kind,'person',CASE WHEN v.kind='personal' THEN owner_key
                WHEN v.person_key IS NOT NULL THEN @PERSON(v.person_key)@ END,
              'personName',CASE WHEN v.kind='private' THEN coalesce(u.name,access.subject_label) END,
              'you',CASE WHEN v.kind='personal' THEN coalesce(personal_owner=subject_value,false) ELSE false END,
              'workspaceId',CASE WHEN v.kind IN('restricted','service','deleted') AND shared THEN w END,
              'workspaceName',CASE WHEN v.kind IN('restricted','service','deleted') AND shared THEN wname END) END AS f
          FROM(SELECT DISTINCT c.vkey,c.kind,c.provider,c.model,c.value_id,c.value_text,c.person_key,c.name_subject,
              CASE WHEN c.kind='item' AND axis_n=5 THEN coalesce(c.value_text,c.value_id::text) END AS person_item FROM $P c) v
          LEFT JOIN @SCHEMA@.channels project ON axis_n=3 AND v.kind='item' AND project.id=v.value_id AND project.account_id=a
            AND project.workspace_id=w
          LEFT JOIN @SCHEMA@.scheduled_tasks task ON axis_n=2 AND v.kind='item' AND task.id=v.value_id AND task.account_id=a
            AND task.workspace_id=w
          LEFT JOIN @SCHEMA@.agents agent ON axis_n=4 AND v.kind='item' AND agent.id=v.value_id AND agent.account_id=a
          LEFT JOIN @SCHEMA@.workspace_memberships access ON access.account_id=a AND access.workspace_id=w
            AND access.subject_id=CASE WHEN v.kind='private' THEN v.name_subject WHEN v.kind='item' AND axis_n=5 THEN v.value_text END
          LEFT JOIN @SCHEMA@.auth_users u ON access.subject_id='user:'||u.id)$sql$,
    -- The window's sums per cell value and payer (per day for an
    -- organization), with Spend's group key and whether the payer filter
    -- keeps them.
    'KEYED', $sql$win AS MATERIALIZED(
          SELECT c.vkey,c.payer,CASE WHEN org THEN c.day END AS day,max(c.recorded_at) AS recorded_at,@MSUMAS(c)@,
            sum(c.charged_micros)::bigint AS charged_micros
          FROM $P c GROUP BY c.vkey,c.payer,CASE WHEN org THEN c.day END),
        keyed AS MATERIALIZED(
          SELECT x.*,opengeni_insights_internal.insights_usage_group_key(x.p,group_by) AS key,
            payers IS NULL OR(x.payer=ANY(payers) AND x.p->>'kind' NOT IN('private','personal')) AS passes
          FROM(SELECT v.*,n.f||jsonb_build_object('payer',v.payer) AS p FROM win v JOIN named n ON n.vkey=v.vkey) x)$sql$,
    -- The filter lists: each visible value with usage in the window, from
    -- the month rows (of the item classes) and day rows as in AXSRC and the
    -- extra rows (a cell never nets below zero).
    'FACETS', $sql$facet_src AS(
          SELECT r.axis,r.provider,r.model,r.payer,r.value_id,r.value_text,r.calls,r.debits
          FROM cls k CROSS JOIN LATERAL(SELECT r.* FROM opengeni_private.insights_usage_axis_rollups r
            WHERE r.account_id=a AND r.workspace_id=w AND r.axis IN(1,2,3,4,5) AND r.monthly AND r.class_id=k.id
              AND r.start>=mx_lo AND r.start<mx_hi AND r.priced OFFSET 0) r
          WHERE want_facets AND k.kind='item' AND k.class_id=k.id
          UNION ALL
          SELECT r.axis,r.provider,r.model,r.payer,r.value_id,r.value_text,v.sign*r.calls,v.sign*r.debits
          FROM cls k CROSS JOIN(VALUES(least(first_day,mx_lo),greatest(first_day,mx_lo)),
            (least(last_day,mx_hi),greatest(last_day,mx_hi))) g(f,t)
          CROSS JOIN LATERAL(SELECT r.* FROM opengeni_private.insights_usage_axis_rollups r
            WHERE r.account_id=a AND r.workspace_id=w AND r.axis IN(1,2,3,4,5) AND NOT r.monthly AND r.class_id=k.id AND r.priced
              AND r.start>=g.f AND r.start<g.t OFFSET 0) r
          CROSS JOIN LATERAL(SELECT CASE WHEN r.start>=first_day AND r.start<last_day THEN 1 ELSE -1 END::bigint AS sign) v
          WHERE want_facets AND k.kind='item' AND k.class_id=k.id AND g.f<g.t
          UNION ALL
          SELECT v.axis,e.provider,e.model,e.payer,
            CASE v.axis WHEN 2 THEN e.scheduled_task_id WHEN 3 THEN e.root_channel_id WHEN 4 THEN e.root_agent_id
              WHEN 5 THEN e.leaf_owner_membership END,e.leaf_owner_subject,e.calls,e.debits
          FROM ex e CROSS JOIN(VALUES(1::smallint),(2::smallint),(3::smallint),(4::smallint),(5::smallint)) v(axis)
          WHERE want_facets AND e.kind='item'),
        facet_values AS MATERIALIZED(
          SELECT f.axis,CASE WHEN f.axis=1 THEN f.provider END AS provider,CASE WHEN f.axis=1 THEN f.model END AS model,
            CASE WHEN f.axis=1 THEN f.payer END AS payer,CASE WHEN f.axis>1 THEN f.value_id END AS value_id,
            CASE WHEN f.axis=5 THEN f.value_text END AS value_text
          FROM facet_src f GROUP BY 1,2,3,4,5,6 HAVING sum(f.calls)<>0 OR sum(f.debits)<>0),
        facets AS(
          SELECT jsonb_build_object('kind','facet','workspaceId',w,'workspaceName',wname,'personal',personal,
              'provider',f.provider,'model',f.model,'payer',f.payer,'rootSessionId',@NIL@,'rootTitle',NULL::text,
              'projectId',project.id,'projectName',project.name,'scheduleId',task.id,'scheduleName',task.name,
              'agentId',CASE WHEN f.axis=4 THEN f.value_id END,'agentName',CASE WHEN agent.visibility='workspace'
                OR agent.owner_subject_id=subject_value OR agent.owner_subject_id=human_value THEN agent.name END,
              'person',CASE WHEN f.person_key IS NOT NULL THEN @PERSON(f.person_key)@ END,
              'personName',coalesce(u.name,access.subject_label),'you',CASE WHEN f.axis=5 THEN f.value_text=subject_value END)
            AS payload
          FROM(SELECT v.*,CASE WHEN v.axis=5 THEN coalesce(v.value_text,v.value_id::text) END AS person_key FROM facet_values v) f
          LEFT JOIN @SCHEMA@.channels project ON f.axis=3 AND project.id=f.value_id AND project.account_id=a AND project.workspace_id=w
          LEFT JOIN @SCHEMA@.scheduled_tasks task ON f.axis=2 AND task.id=f.value_id AND task.account_id=a AND task.workspace_id=w
          LEFT JOIN @SCHEMA@.agents agent ON f.axis=4 AND agent.id=f.value_id AND agent.account_id=a
          LEFT JOIN @SCHEMA@.workspace_memberships access ON f.axis=5 AND access.account_id=a AND access.workspace_id=w
            AND access.subject_id=f.value_text
          LEFT JOIN @SCHEMA@.auth_users u ON access.subject_id='user:'||u.id)$sql$,
    -- The folded rows of the root chats in relation $P (column root) per
    -- day and set: a large tree's from its root rollups, a small one's from
    -- its chats (found for all the small trees in one statement).
    'ROOTROWS', $sql$SELECT r.root_session_id AS root,r.day,r.dim_id,r.provider,r.model,r.payer,r.scheduled_task_id,r.recorded_at,
            @MCOLS(r)@,r.charged_micros,r.debits
          FROM $P p JOIN opengeni_private.insights_usage_root_trees b ON b.workspace_id=w AND b.account_id=a
            AND b.root_session_id=p.root AND b.built
          CROSS JOIN LATERAL(SELECT r.* FROM opengeni_private.insights_usage_root_rollups r WHERE r.workspace_id=w
            AND r.account_id=a AND r.root_session_id=p.root AND r.day>=first_day AND r.day<last_day OFFSET 0) r
          UNION ALL
          SELECT c.root_session_id,f.day,c.dim_id,f.provider,f.model,f.payer,f.scheduled_task_id,f.recorded_at,@MCOLS(f)@,
            f.charged_micros,f.debits
          FROM opengeni_insights_internal.insights_usage_chat_sets_under(a,w,ARRAY(SELECT p.root FROM $P p
            WHERE first_day<last_day AND NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_root_trees b
              WHERE b.workspace_id=w AND b.account_id=a AND b.root_session_id=p.root AND b.built))) c
          CROSS JOIN LATERAL opengeni_insights_internal.insights_usage_day_chat_folded(a,w,c.session_id,first_day,last_day) f$sql$,
    -- The folded rows of the window's chats of small trees per recorded root
    -- chat, day and set (hourly call rollups less their queued deltas, and
    -- charge rollups).
    'SMALLROWS', $sql$SELECT c.root_session_id AS root,u.day,c.dim_id,u.provider,u.model,u.payer,u.scheduled_task_id,
            max(u.recorded_at) AS recorded_at,@MSUMAS(u)@,sum(u.charged_micros)::bigint AS charged_micros,sum(u.debits)::bigint AS debits
          FROM(SELECT h.session_id,@DAY(h.hour)@ AS day,h.provider,h.model,h.payer,h.scheduled_task_id,h.recorded_at,@MCOLS(h)@,
              0::bigint AS charged_micros,0::bigint AS debits
            FROM opengeni_private.insights_usage_hourly_rollups h
            WHERE h.account_id=a AND h.workspace_id=w AND h.hour>=first_day AND h.hour<last_day
            UNION ALL SELECT q.session_id,@DAY(q.hour)@,q.provider,q.model,q.payer,q.scheduled_task_id,NULL,@MNEG(q)@,0,0
            FROM opengeni_private.insights_usage_call_deltas q
            WHERE q.account_id=a AND q.workspace_id=w AND(q.account_id,q.workspace_id,q.id)>=(a,w,0)
              AND(q.account_id,q.workspace_id,q.id)<=(a,w,@MAXID@) AND q.hour>=first_day AND q.hour<last_day
            UNION ALL SELECT d.session_id,@DAY(d.hour)@,d.provider,d.model,'opengeni_credits',d.scheduled_task_id,NULL,@MZERO()@,
              d.charged_micros,d.debits
            FROM opengeni_private.insights_usage_charge_rollups d
            WHERE d.account_id=a AND d.workspace_id=w AND d.hour>=first_day AND d.hour<last_day) u
          JOIN opengeni_private.insights_usage_chat_dims c ON c.account_id=a AND c.workspace_id=w AND c.session_id=u.session_id
          WHERE NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_root_trees b
            WHERE b.workspace_id=w AND b.account_id=a AND b.root_session_id=c.root_session_id AND b.built)
          GROUP BY c.root_session_id,u.day,c.dim_id,u.provider,u.model,u.payer,u.scheduled_task_id$sql$,
    -- The latest recording time of the window's visible items, from rows
    -- that may also hold the parts of its edge days read whole and
    -- subtracted (a scalar subquery).
    'THRUTOP', $sql$(SELECT max(x.recorded_at) FROM(
            SELECT r.recorded_at FROM opengeni_private.insights_usage_axis_rollups r JOIN cls k ON k.id=r.class_id
            WHERE r.account_id=a AND r.workspace_id=w AND r.axis=1 AND r.monthly AND r.start>=m_lo AND r.start<m_hi
              AND r.priced AND k.kind='item'
            UNION ALL SELECT r.recorded_at FROM(VALUES(first_day,m_lo),(m_hi,last_day)) g(f,t)
            CROSS JOIN LATERAL(SELECT r.* FROM opengeni_private.insights_usage_axis_rollups r
              WHERE r.account_id=a AND r.workspace_id=w AND r.axis=1 AND NOT r.monthly AND r.priced AND r.start>=g.f
                AND r.start<g.t OFFSET 0) r
            JOIN cls k ON k.id=r.class_id WHERE k.kind='item'
            UNION ALL SELECT e.recorded_at FROM ex e WHERE e.kind='item') x)$sql$,
    -- Whether day $P is an edge day read whole, and whether the month
    -- starting at $P holds one.
    'EDGEDAY', $sql$(first_day<in_lo AND $P>=first_day AND $P<in_lo OR in_hi<last_day AND $P>=in_hi AND $P<last_day)$sql$,
    'EDGEMONTH', $sql$(first_day<in_lo AND $P=@MONTH(first_day)@ OR in_hi<last_day AND $P=@MONTH(in_hi)@)$sql$,
    -- The latest recording time of the visible items in the window's parts
    -- of the edge days read whole, among the chats whose latest time there
    -- is at least $P (all when null): their whole hours from the hourly
    -- rollups (which hold every call, folded or not, and are recomputed
    -- from the calls when one is deleted), the rest from the calls. Those
    -- chats are classified by their attributes as the per-chat read does,
    -- in one lookup.
    'THRUIN', $sql$(WITH s AS MATERIALIZED(
            SELECT x.session_id,max(x.recorded_at) AS at FROM(
              SELECT r.session_id,r.recorded_at FROM opengeni_private.insights_usage_hourly_rollups r
              WHERE r.account_id=a AND r.workspace_id=w AND(first_day<in_lo AND r.hour>=@HOURUP(lo)@ AND r.hour<in_lo
                OR in_hi<last_day AND r.hour>=in_hi AND r.hour<@HOUR(hi)@)
              UNION ALL SELECT f.session_id,f.recorded_at FROM @SCHEMA@.model_call_facts f
              WHERE first_day<in_lo AND f.account_id=a AND f.workspace_id=w AND f.occurred_at>=lo AND f.occurred_at<@HOURUP(lo)@
              UNION ALL SELECT f.session_id,f.recorded_at FROM @SCHEMA@.model_call_facts f
              WHERE in_hi<last_day AND f.account_id=a AND f.workspace_id=w AND f.occurred_at>=greatest(@HOUR(hi)@,in_hi)
                AND f.occurred_at<hi) x
            GROUP BY x.session_id HAVING $P IS NULL OR max(x.recorded_at)>=$P)
          SELECT max(s.at) FROM s JOIN(SELECT t.*,@SEEN(t)@ FROM opengeni_insights_internal.insights_usage_chat_attrs_of(a,w,
              ARRAY(SELECT s.session_id FROM s WHERE s.session_id IS NOT NULL)) t) t ON t.session_id=s.session_id
          WHERE @KIND(t)@='item')$sql$,
    -- The same from the window's rows alone: the month rows of its whole
    -- months, the day rows of its other whole days, the extra rows of
    -- those days, and the window's parts of the edge days read whole.
    'THRUEXACT', $sql$(SELECT max(x.recorded_at) FROM(
            SELECT r.recorded_at FROM opengeni_private.insights_usage_axis_rollups r JOIN cls k ON k.id=r.class_id
            WHERE r.account_id=a AND r.workspace_id=w AND r.axis=1 AND r.monthly AND r.start>=in_mlo AND r.start<in_mhi
              AND r.priced AND k.kind='item'
            UNION ALL SELECT r.recorded_at FROM(VALUES(in_lo,in_mlo),(in_mhi,in_hi)) g(f,t)
            CROSS JOIN LATERAL(SELECT r.* FROM opengeni_private.insights_usage_axis_rollups r
              WHERE r.account_id=a AND r.workspace_id=w AND r.axis=1 AND NOT r.monthly AND r.priced AND r.start>=g.f
                AND r.start<g.t OFFSET 0) r
            JOIN cls k ON k.id=r.class_id WHERE k.kind='item'
            UNION ALL SELECT e.recorded_at FROM ex e WHERE e.kind='item' AND NOT(e.day>=first_day AND e.day<in_lo)
              AND NOT(e.day>=in_hi AND e.day<last_day)
            UNION ALL SELECT @THRUIN(NULL)@) x)$sql$,
    -- The window's latest recording time ($P: a row of top, edge and cut).
    -- The top of the rows read is never earlier than the window's. It is
    -- the window's when the rows subtracted (cut) hold an earlier time (a
    -- month row takes its remaining days' latest time when a day row goes)
    -- and the rows holding an edge day read whole (edge) do too: an edge
    -- day read whole can keep the recording time of a call deleted from
    -- its part outside the window, which then holds no row to cut with,
    -- but those rows' time is never earlier than the window's part of
    -- them. Otherwise the window's parts of the edge days (THRUIN) are the
    -- window's time when they reach the top (a window ending now,
    -- usually), and only otherwise is it read from the window's rows
    -- (THRUEXACT). Each subquery is evaluated only when the one before
    -- does not decide.
    'THRU', $sql$thru AS(SELECT CASE WHEN(first_day=in_lo AND last_day=in_hi OR o.edge IS NULL OR o.edge<o.top)
              AND(o.cut IS NULL OR o.cut<o.top) THEN o.top
            ELSE(SELECT CASE WHEN i.at>=o.top THEN i.at ELSE @THRUEXACT()@ END FROM(SELECT @THRUIN(o.top)@ AS at OFFSET 0) i) END
            AS recorded_at
          FROM $P o)$sql$);

  -- Adds root rollup deltas of one workspace to its root spans: the days
  -- from built_from on (a fold passes the first day its scope's backfill
  -- has built, a step its own days), rows left empty deleted, and the
  -- single marks of the roots (and models) they touch set again. Each
  -- root's rows are found by their key, whatever the statistics. Folds and
  -- steps only, under the scope's fold lock.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_span_apply(a uuid, w uuid,
    deltas opengeni_private.insights_usage_root_rollups[], built_from timestamp with time zone) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
    DECLARE emptied tid[];
    BEGIN
      @OWNER_CHECK@
      IF deltas IS NULL OR cardinality(deltas)=0 OR built_from IS NULL THEN RETURN; END IF;
      WITH delta AS(
          SELECT a AS account_id,w AS workspace_id,g.root_session_id,v.axis,
            CASE WHEN v.axis=1 THEN g.provider||'/'||g.model ELSE '' END AS model_key,g.dim_id,k.class_id,
            g.provider IS NOT NULL AS priced,min(g.day) AS from_day,max(g.day) AS to_day,sum(g.calls)::bigint AS calls,
            sum(g.charged_micros+g."listMicros")::bigint AS amount,sum(g.debits)::bigint AS debits,true AS single
          FROM unnest(deltas) g JOIN opengeni_private.insights_usage_dims k ON k.id=g.dim_id
          CROSS JOIN(VALUES(0::smallint),(1::smallint)) v(axis)
          WHERE g.root_session_id IS NOT NULL AND g.day>=built_from
            AND(v.axis=0 OR g.provider IS NOT NULL AND g.model IS NOT NULL)
          GROUP BY g.root_session_id,v.axis,CASE WHEN v.axis=1 THEN g.provider||'/'||g.model ELSE '' END,g.dim_id,k.class_id,
            g.provider IS NOT NULL
          HAVING sum(g.calls)<>0 OR sum(g.charged_micros+g."listMicros")<>0 OR sum(g.debits)<>0),
        applied AS(
          INSERT INTO opengeni_private.insights_usage_root_spans AS s
          SELECT * FROM delta ORDER BY root_session_id,axis,model_key,dim_id,priced
          ON CONFLICT(workspace_id,account_id,root_session_id,axis,model_key,dim_id,priced) DO UPDATE
            SET from_day=least(s.from_day,excluded.from_day),to_day=greatest(s.to_day,excluded.to_day),
              calls=s.calls+excluded.calls,amount=s.amount+excluded.amount,debits=s.debits+excluded.debits
          RETURNING s.ctid AS row_id,s.*)
      SELECT array_agg(e.row_id) INTO emptied FROM applied e WHERE e.calls=0 AND e.amount=0 AND e.debits=0;
      IF emptied IS NOT NULL THEN
        DELETE FROM opengeni_private.insights_usage_root_spans s
        WHERE s.ctid=ANY(emptied) AND s.calls=0 AND s.amount=0 AND s.debits=0;
      END IF;
      UPDATE opengeni_private.insights_usage_root_spans s SET single=c.one
      FROM(SELECT u.root_session_id,u.axis,u.model_key,count(x.*)=1 AS one
          FROM(SELECT DISTINCT g.root_session_id,v.axis,CASE WHEN v.axis=1 THEN g.provider||'/'||g.model ELSE '' END AS model_key
              FROM unnest(deltas) g CROSS JOIN(VALUES(0::smallint),(1::smallint)) v(axis)
              WHERE g.root_session_id IS NOT NULL AND g.day>=built_from
                AND(v.axis=0 OR g.provider IS NOT NULL AND g.model IS NOT NULL)) u
          CROSS JOIN LATERAL(SELECT 1 FROM opengeni_private.insights_usage_root_spans x
            WHERE x.workspace_id=w AND x.account_id=a AND x.root_session_id=u.root_session_id AND x.axis=u.axis
              AND x.model_key=u.model_key OFFSET 0) x
          GROUP BY 1,2,3) c
      WHERE s.workspace_id=w AND s.account_id=a AND s.root_session_id=c.root_session_id AND s.axis=c.axis
        AND s.model_key=c.model_key AND s.single<>c.one;
    END
    $fn$;
$create$::text);

  -- The largest root chats of a window (at most lim, by visible amount,
  -- then calls, then id, as Spend ranks them) and how many have visible
  -- calls or debits in it (n, on every row), for all calls (ax 0) or one
  -- model's (ax 1, mkey provider/model). A root whose visible rows all lie
  -- inside the window's days counts with its spans' sums. A root with a
  -- visible row reaching outside them is read per root (its root rollups
  -- or chats), as is one with rows not folded yet (ex_*: the window's
  -- extra rows per root, already filtered); one with several rows adds
  -- them up. Visible: the classes a viewer sees as items, priced and
  -- unpriced (items_*), and of those only the attribute sets in sets when
  -- not null (a filter by project, agent or person).
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_root_top(a uuid, w uuid, first_day timestamp with time zone,
    last_day timestamp with time zone, lim integer, ax smallint, mkey text, items_priced bigint[], items_unpriced bigint[],
    ex_root uuid[], ex_amount double precision[], ex_calls double precision[], ex_debits double precision[], sets bigint[])
    RETURNS TABLE(root uuid, amount double precision, calls double precision, n bigint)
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    SET work_mem TO '128MB'
    SET enable_mergejoin TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $fn$
    DECLARE whole bigint;ex_whole bigint;partial uuid[];several uuid[];ex_ids uuid[];
    BEGIN
      @OWNER_CHECK@
      -- The extras' root chats (one may be null: rows of no root chat).
      ex_ids:=array_remove(coalesce(ex_root,'{}'),NULL);
      -- One pass over the window index: the root chats the window holds
      -- whole in one row (counted), those with a row it does not hold whole
      -- (partial: summed per day), and those with several rows it holds
      -- whole (several: summed from their rows). A root can repeat in them.
      SELECT count(*) FILTER(WHERE x.single AND x.from_day>=first_day AND x.to_day<last_day),
          array_agg(x.root_session_id) FILTER(WHERE NOT(x.from_day>=first_day AND x.to_day<last_day)),
          array_agg(x.root_session_id) FILTER(WHERE NOT x.single AND x.from_day>=first_day AND x.to_day<last_day)
        INTO whole,partial,several
      FROM opengeni_private.insights_usage_root_spans x
      WHERE x.workspace_id=w AND x.account_id=a AND x.axis=ax AND x.model_key=mkey AND x.to_day>=first_day
        AND x.from_day<last_day AND(x.priced AND x.class_id=ANY(items_priced) OR NOT x.priced AND x.class_id=ANY(items_unpriced))
        AND(sets IS NULL OR x.dim_id=ANY(sets));
      partial:=coalesce(partial,'{}');several:=coalesce(several,'{}');
      -- The root chats with extras (calls not folded yet, edge days) are
      -- summed with them instead.
      SELECT count(*) INTO ex_whole FROM opengeni_private.insights_usage_root_spans x
      WHERE x.workspace_id=w AND x.account_id=a AND x.root_session_id=ANY(ex_ids) AND x.axis=ax AND x.model_key=mkey
        AND x.single AND x.from_day>=first_day AND x.to_day<last_day
        AND(x.priced AND x.class_id=ANY(items_priced) OR NOT x.priced AND x.class_id=ANY(items_unpriced))
        AND(sets IS NULL OR x.dim_id=ANY(sets));
      RETURN QUERY
      WITH items AS MATERIALIZED(
          SELECT u.id,true AS priced FROM unnest(items_priced) u(id) UNION ALL SELECT u.id,false FROM unnest(items_unpriced) u(id)),
        ex AS MATERIALIZED(
          SELECT e.root,e.amount,e.calls,e.debits FROM unnest(ex_root,ex_amount,ex_calls,ex_debits) e(root,amount,calls,debits)),
        strad AS MATERIALIZED(SELECT DISTINCT p.root FROM unnest(partial) p(root)),
        exact AS MATERIALIZED(
          SELECT y.root,sum(y.amount) AS amount,sum(y.calls) AS calls
          FROM(SELECT x.root_session_id AS root,x.amount::float8 AS amount,x.calls::float8 AS calls,x.debits::float8 AS debits
              FROM opengeni_private.insights_usage_root_spans x JOIN items i ON i.id=x.class_id AND i.priced=x.priced
              WHERE x.workspace_id=w AND x.account_id=a AND x.root_session_id=ANY(several||ex_ids) AND x.axis=ax
                AND x.model_key=mkey AND x.from_day>=first_day AND x.to_day<last_day AND x.root_session_id<>ALL(partial)
                AND(sets IS NULL OR x.dim_id=ANY(sets))
            UNION ALL
            SELECT r.root,(r.charged_micros+r."listMicros")::float8,r.calls::float8,r.debits::float8
            FROM(@ROOTROWS(strad)@) r
            JOIN opengeni_private.insights_usage_dims k ON k.id=r.dim_id
            JOIN items i ON i.id=k.class_id AND i.priced=(r.provider IS NOT NULL)
            WHERE(ax=0 OR r.provider||'/'||r.model=mkey) AND(sets IS NULL OR r.dim_id=ANY(sets))
            UNION ALL SELECT e.root,e.amount,e.calls,e.debits FROM ex e) y
          GROUP BY y.root HAVING sum(y.calls)<>0 OR sum(y.debits)<>0),
        -- The largest root chats the window holds whole in one row: the
        -- window index's range of rows ending in the window, ranked.
        top AS(
          SELECT c.root,c.amount,c.calls FROM(
              SELECT x.root_session_id AS root,x.amount::float8 AS amount,x.calls::float8 AS calls
              FROM opengeni_private.insights_usage_root_spans x JOIN items i ON i.id=x.class_id AND i.priced=x.priced
              WHERE x.workspace_id=w AND x.account_id=a AND x.axis=ax AND x.model_key=mkey AND x.to_day>=first_day
                AND x.to_day<last_day AND x.from_day>=first_day AND x.single
                AND x.root_session_id<>ALL(ex_ids) AND(sets IS NULL OR x.dim_id=ANY(sets))
              ORDER BY x.amount DESC,x.calls DESC,x.root_session_id LIMIT lim) c
          UNION ALL SELECT x.root,x.amount,x.calls FROM exact x)
      SELECT t.root,t.amount,t.calls,whole-ex_whole+(SELECT count(*) FROM exact) FROM top t
      ORDER BY t.amount DESC,t.calls DESC,'item:'||t.root::text LIMIT lim;
    END
    $fn$;
$create$::text);

  -- The level a filtered read takes (null: none, the read takes another
  -- path): the axis of its filters and grouping when they have one, their
  -- pair when two. Provider and model are one axis; payer is a column of
  -- every level; a filter on anything else, three or more axes, or a
  -- grouping by root chat, session, plan, source or workspace take none.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_filter_level(q jsonb) RETURNS smallint
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
    DECLARE f jsonb:=q->'filter';axes smallint[]:='{}';k text;g smallint;
    BEGIN
      IF f IS NULL OR jsonb_typeof(f)<>'object' OR f='{}'::jsonb THEN RETURN NULL; END IF;
      FOR k IN SELECT jsonb_object_keys(f) LOOP
        IF jsonb_typeof(f->k)<>'array' THEN RETURN NULL; END IF;
        g:=CASE k WHEN 'provider' THEN 1 WHEN 'model' THEN 1 WHEN 'scheduleId' THEN 2 WHEN 'projectId' THEN 3
          WHEN 'agentId' THEN 4 WHEN 'person' THEN 5 END;
        IF g IS NULL THEN RETURN NULL; END IF;
        axes:=axes||g;
      END LOOP;
      g:=CASE coalesce(q->>'groupBy','none') WHEN 'none' THEN 0 WHEN 'payer' THEN 0 WHEN 'model' THEN 1 WHEN 'provider' THEN 1
        WHEN 'schedule' THEN 2 WHEN 'project' THEN 3 WHEN 'agent' THEN 4 WHEN 'person' THEN 5 END;
      IF g IS NULL THEN RETURN NULL; END IF;
      IF g>0 THEN axes:=axes||g; END IF;
      axes:=ARRAY(SELECT DISTINCT x FROM unnest(axes) x ORDER BY x);
      RETURN CASE cardinality(axes) WHEN 1 THEN axes[1] WHEN 2 THEN 10*axes[1]+axes[2] END;
    END
    $fn$;
$create$::text);

  -- A filtered read of one workspace's whole levels (Spend's reader calls it
  -- with its window's days and months when insights_usage_filter_level names
  -- a level): its level's day rows of the window's days and the extra rows
  -- (insights_usage_day_extra: not folded yet, and the ragged edges), the
  -- items its filters keep, one row per group for the window, and per day
  -- the six largest groups and the rest (as one of the rest's items, so the
  -- caller's filter keeps it). The filters are matched as the caller's
  -- filter matches the rows' fields (insights_usage_filter and the agent
  -- filter), on the values the level holds: a project or schedule must
  -- still exist (an item of a deleted project is "unfiled"), a person is
  -- found by the hash of its subject among the window's people. "Data
  -- through" and the filter lists are unfiltered, as the unfiltered reader
  -- reads them (from axis 0 and the axis rows).
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_payloads_filtered(a uuid, w uuid, wname text,
    lo timestamp with time zone, hi timestamp with time zone, personal boolean, owner_key text, personal_owner text,
    detail_allowed boolean, shared boolean, first_day timestamp with time zone, last_day timestamp with time zone,
    m_lo timestamp with time zone, m_hi timestamp with time zone, mx_lo timestamp with time zone, mx_hi timestamp with time zone,
    in_lo timestamp with time zone, in_hi timestamp with time zone, in_mlo timestamp with time zone,
    in_mhi timestamp with time zone)
    RETURNS TABLE(payload jsonb)
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    SET work_mem TO '128MB'
    SET enable_mergejoin TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $fn$
    DECLARE
      org constant boolean:=false;
      subject_value text:=nullif(current_setting('opengeni.subject_id',true),'');
      human_value text:=nullif(current_setting('opengeni.initiating_human_subject_id',true),'');
      q jsonb:=coalesce(nullif(current_setting('opengeni.insights_usage_day_query',true),'')::jsonb,'{}'::jsonb);
      group_by text:=coalesce(q->>'groupBy','none');
      payers text[]:=CASE WHEN jsonb_typeof(q->'payers')='array' THEN ARRAY(SELECT x FROM jsonb_array_elements_text(q->'payers') x) END;
      qf jsonb:=q->'filter';
      want_series boolean:=coalesce((q->>'series')::boolean,false);
      want_facets boolean:=coalesce((q->>'facets')::boolean,false);
      lvl smallint:=opengeni_insights_internal.insights_usage_filter_level(q);
      -- The unfiltered rows read for "data through" (WCELLS) are axis 0's.
      axis_n smallint:=0;
      keys text[];
      span jsonb;
      has1 boolean;has2 boolean;has3 boolean;has4 boolean;has5 boolean;
      f_provider text[];f_model text[];f_agent text[];f_person text[];
      f_sched uuid[];f_chan uuid[];f_unfiled boolean:=false;f_chans uuid[]:='{}';
    BEGIN
      @OWNER_CHECK@
      IF lvl IS NULL THEN
        RAISE EXCEPTION 'Insights filtered usage needs a filter level' USING ERRCODE='22023'; END IF;
      keys:=coalesce((SELECT @SCHEMA@.session_private_actor_visible_keys())::text[],'{}');
      span:=CASE WHEN want_series THEN '{"span":"window"}'::jsonb ELSE '{}'::jsonb END;
      has1:=lvl=1 OR lvl/10=1;
      has2:=lvl=2 OR lvl/10=2 OR lvl%10=2 AND lvl>10;
      has3:=lvl=3 OR lvl/10=3 OR lvl%10=3 AND lvl>10;
      has4:=lvl=4 OR lvl/10=4 OR lvl%10=4 AND lvl>10;
      has5:=lvl=5 OR lvl%10=5 AND lvl>10;
      IF qf ? 'provider' THEN f_provider:=ARRAY(SELECT jsonb_array_elements_text(qf->'provider')); END IF;
      IF qf ? 'model' THEN f_model:=ARRAY(SELECT jsonb_array_elements_text(qf->'model')); END IF;
      IF qf ? 'agentId' THEN f_agent:=ARRAY(SELECT jsonb_array_elements_text(qf->'agentId')); END IF;
      IF qf ? 'person' THEN f_person:=ARRAY(SELECT jsonb_array_elements_text(qf->'person')); END IF;
      IF qf ? 'scheduleId' THEN
        f_sched:=ARRAY(SELECT t.id FROM @SCHEMA@.scheduled_tasks t WHERE t.account_id=a AND t.workspace_id=w
          AND t.id::text IN(SELECT jsonb_array_elements_text(qf->'scheduleId')));
      END IF;
      IF qf ? 'projectId' THEN
        f_chan:=ARRAY(SELECT c.id FROM @SCHEMA@.channels c WHERE c.account_id=a AND c.workspace_id=w
          AND c.id::text IN(SELECT jsonb_array_elements_text(qf->'projectId')));
        f_unfiled:='unfiled' IN(SELECT jsonb_array_elements_text(qf->'projectId'));
        IF f_unfiled THEN
          f_chans:=ARRAY(SELECT c.id FROM @SCHEMA@.channels c WHERE c.account_id=a AND c.workspace_id=w);
        END IF;
      END IF;
      RETURN QUERY WITH cls AS MATERIALIZED(@DIMS(d.class_id=d.id)@), @EX()@, @WCELLS()@, @FACETS()@,
        thru_in AS(SELECT(SELECT max(c.recorded_at) FROM wcells c WHERE c.kind='item') AS top,
          (SELECT max(c.edge_at) FROM wcells c WHERE c.kind='item') AS edge,
          greatest((SELECT max(c.cut_at) FROM wcells c),(SELECT max(e.cut_at) FROM ex e)) AS cut),
        @THRU(thru_in)@,
        -- The people of the window the person filter names (by the hash of
        -- their subject, as the caller's filter matches them).
        people AS MATERIALIZED(
          SELECT DISTINCT p.subject FROM(
            SELECT r.value_text AS subject FROM opengeni_private.insights_usage_axis_rollups r
            WHERE f_person IS NOT NULL AND r.account_id=a AND r.workspace_id=w AND r.axis=5 AND r.monthly
              AND r.start>=@MONTH(first_day)@ AND r.start<last_day
            UNION SELECT e.leaf_owner_subject FROM ex e WHERE f_person IS NOT NULL) p
          WHERE p.subject IS NOT NULL AND @PERSON(p.subject)@=ANY(f_person)),
        -- The level's visible items per day, cell value and payer, as the
        -- filters keep them: its day rows of the window's days and the extra
        -- rows.
        fday AS MATERIALIZED(
          SELECT y.day,y.payer,ROW(y.provider,y.model,y.sched,y.chan,y.agent,y.subject)::text AS vkey,
            y.provider,y.model,y.sched,y.chan,y.agent,y.subject,@MSUMAS(y)@,sum(y.charged_micros)::bigint AS charged_micros,
            sum(y.debits)::bigint AS debits
          FROM(SELECT r.start AS day,r.payer,CASE WHEN has1 THEN r.provider END AS provider,CASE WHEN has1 THEN r.model END AS model,
                CASE WHEN lvl IN(2,12,23,24,25) THEN r.value_id END AS sched,
                CASE WHEN lvl IN(3,13,34,35) THEN r.value_id WHEN lvl=23 THEN r.value_text::uuid END AS chan,
                CASE WHEN lvl IN(4,14,45) THEN r.value_id WHEN lvl IN(24,34) THEN r.value_text::uuid END AS agent,
                CASE WHEN lvl IN(5,15,25,35,45) THEN r.value_text END AS subject,@MCOLS(r)@,r.charged_micros,r.debits
              FROM opengeni_private.insights_usage_axis_rollups r JOIN cls k ON k.id=r.class_id
              WHERE r.account_id=a AND r.workspace_id=w AND r.axis=lvl AND NOT r.monthly AND r.start>=first_day
                AND r.start<last_day AND r.priced AND k.kind='item'
            UNION ALL
            SELECT e.day,e.payer,CASE WHEN has1 THEN e.provider END,CASE WHEN has1 THEN e.model END,
              CASE WHEN has2 THEN e.scheduled_task_id END,CASE WHEN has3 THEN e.root_channel_id END,
              CASE WHEN has4 THEN e.root_agent_id END,CASE WHEN has5 THEN e.leaf_owner_subject END,@MCOLS(e)@,
              e.charged_micros,e.debits
            FROM ex e WHERE e.kind='item') y
          WHERE(f_provider IS NULL OR y.provider=ANY(f_provider))
            AND(f_model IS NULL OR y.provider||'/'||y.model=ANY(f_model))
            AND(f_sched IS NULL OR y.sched=ANY(f_sched))
            AND(f_chan IS NULL OR y.chan=ANY(f_chan) OR f_unfiled AND(y.chan IS NULL OR NOT y.chan=ANY(f_chans)))
            AND(f_agent IS NULL OR y.agent::text=ANY(f_agent))
            AND(f_person IS NULL OR y.subject IN(SELECT p.subject FROM people p))
          GROUP BY y.day,y.payer,y.provider,y.model,y.sched,y.chan,y.agent,y.subject),
        fcells AS MATERIALIZED(
          SELECT d.vkey,d.payer,d.provider,d.model,d.sched,d.chan,d.agent,d.subject,@MSUMAS(d)@,
            sum(d.charged_micros)::bigint AS charged_micros
          FROM fday d GROUP BY d.vkey,d.payer,d.provider,d.model,d.sched,d.chan,d.agent,d.subject
          HAVING sum(d.calls)<>0 OR sum(d.debits)<>0),
        -- Each cell value's fields, as the per-chat read names them.
        fnamed AS MATERIALIZED(
          SELECT v.vkey,jsonb_build_object('kind','item','workspaceId',w,'workspaceName',wname,'personal',personal,
              'provider',v.provider,'model',v.model,'rootSessionId',@NIL@,'rootTitle',NULL::text,
              'projectId',project.id,'projectName',project.name,'scheduleId',task.id,'scheduleName',task.name,
              'agentId',v.agent,'agentName',CASE WHEN agent.visibility='workspace'
                OR agent.owner_subject_id=subject_value OR agent.owner_subject_id=human_value THEN agent.name END,
              'person',CASE WHEN v.subject IS NOT NULL THEN @PERSON(v.subject)@ END,
              'personName',coalesce(u.name,access.subject_label),'you',CASE WHEN has5 THEN v.subject=subject_value END,
              'collapsed',true) AS f
          FROM(SELECT DISTINCT c.vkey,c.provider,c.model,c.sched,c.chan,c.agent,c.subject FROM fcells c) v
          LEFT JOIN @SCHEMA@.channels project ON project.id=v.chan AND project.account_id=a AND project.workspace_id=w
          LEFT JOIN @SCHEMA@.scheduled_tasks task ON task.id=v.sched AND task.account_id=a AND task.workspace_id=w
          LEFT JOIN @SCHEMA@.agents agent ON agent.id=v.agent AND agent.account_id=a
          LEFT JOIN @SCHEMA@.workspace_memberships access ON access.account_id=a AND access.workspace_id=w
            AND access.subject_id=v.subject
          LEFT JOIN @SCHEMA@.auth_users u ON access.subject_id='user:'||u.id),
        -- Spend's group key, and whether the caller's filters keep the row.
        fkeyed AS MATERIALIZED(
          SELECT x.*,opengeni_insights_internal.insights_usage_group_key(x.p,group_by) AS key,
            (payers IS NULL OR x.payer=ANY(payers)) AND opengeni_private.insights_usage_filter(x.p,qf)
              AND(f_agent IS NULL OR x.p->>'agentId'=ANY(f_agent)) AS passes
          FROM(SELECT c.*,n.f||jsonb_build_object('payer',c.payer) AS p FROM fcells c JOIN fnamed n ON n.vkey=c.vkey) x),
        top AS MATERIALIZED(
          SELECT k.key FROM fkeyed k WHERE want_series AND k.passes GROUP BY k.key
          ORDER BY sum(k.charged_micros)+sum(k."listMicros") DESC,sum(k.calls) DESC,k.key LIMIT 6),
        -- The chart: per day the six largest groups and the rest, each named
        -- by one of its cell values.
        fser AS(
          SELECT d.day,min(k.vkey) AS vkey,d.payer,@MSUMAS(d)@,sum(d.charged_micros)::bigint AS charged_micros
          FROM fday d JOIN fkeyed k ON k.vkey=d.vkey AND k.payer=d.payer AND k.passes
          LEFT JOIN top t ON t.key=k.key
          WHERE want_series
          GROUP BY d.day,t.key,d.payer HAVING NOT(@MSUMZERO(d)@ AND sum(d.charged_micros)=0))
      SELECT x.p||jsonb_build_object('occurredAt',lo,'recordedAt',NULL::timestamptz,
          'm',jsonb_build_object(@MJSON(x)@,'chargedMicros',x.charged_micros))||span
      FROM fkeyed x WHERE x.passes
      UNION ALL
      SELECT n.f||jsonb_build_object('payer',s.payer,'occurredAt',s.day,'recordedAt',NULL::timestamptz,'span','series',
          'm',jsonb_build_object(@MJSON(s)@,'chargedMicros',s.charged_micros))
      FROM fser s JOIN fnamed n ON n.vkey=s.vkey
      UNION ALL SELECT jsonb_build_object('kind','through','recordedAt',t.recorded_at) FROM thru t WHERE want_series
      UNION ALL SELECT x.payload FROM facets x;
    END
    $fn$;
$create$::text);

  -- The level of a read by root chat that the root spans serve (null: none,
  -- the read takes another path): filtered by one model, projects, agents
  -- or people, with at most two of those axes (its filters' level, which
  -- sums its totals). A provider or schedule filter, several models or
  -- three or more axes take none.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_root_filter_level(q jsonb) RETURNS smallint
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
    DECLARE f jsonb:=q->'filter';k text;
    BEGIN
      IF coalesce(q->>'groupBy','none')<>'rootSession' OR f IS NULL OR jsonb_typeof(f)<>'object' OR f='{}'::jsonb THEN
        RETURN NULL; END IF;
      FOR k IN SELECT jsonb_object_keys(f) LOOP
        IF k NOT IN('model','projectId','agentId','person') THEN RETURN NULL; END IF;
      END LOOP;
      IF f ? 'model' AND(jsonb_typeof(f->'model')<>'array' OR jsonb_array_length(f->'model')<>1) THEN RETURN NULL; END IF;
      RETURN opengeni_insights_internal.insights_usage_filter_level(q-'groupBy');
    END
    $fn$;
$create$::text);

  -- A read by root chat with filters (insights_usage_root_filter_level): the
  -- largest root chats from their spans (insights_usage_root_top, the
  -- model's rows and the filtered attribute sets), their days from their
  -- root rollups or chats, and the window's and each day's sums from the
  -- filters' level as insights_usage_day_payloads_filtered reads them, so
  -- the rest of the root chats is that level less the largest ones. Every
  -- row is already filtered and says so (filtered), since the caller's
  -- filter keeps only rows naming what it filters by.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_payloads_rooted(a uuid, w uuid, wname text,
    lo timestamp with time zone, hi timestamp with time zone, personal boolean, owner_key text, personal_owner text,
    detail_allowed boolean, shared boolean, first_day timestamp with time zone, last_day timestamp with time zone,
    m_lo timestamp with time zone, m_hi timestamp with time zone, mx_lo timestamp with time zone, mx_hi timestamp with time zone,
    in_lo timestamp with time zone, in_hi timestamp with time zone, in_mlo timestamp with time zone,
    in_mhi timestamp with time zone)
    RETURNS TABLE(payload jsonb)
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    SET work_mem TO '128MB'
    SET enable_mergejoin TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $fn$
    DECLARE
      org constant boolean:=false;
      payers constant text[]:=NULL;
      subject_value text:=nullif(current_setting('opengeni.subject_id',true),'');
      human_value text:=nullif(current_setting('opengeni.initiating_human_subject_id',true),'');
      q jsonb:=coalesce(nullif(current_setting('opengeni.insights_usage_day_query',true),'')::jsonb,'{}'::jsonb);
      qf jsonb:=q->'filter';
      lim integer:=greatest(coalesce((q->>'limit')::integer,10),1);
      want_series boolean:=coalesce((q->>'series')::boolean,false);
      want_facets boolean:=coalesce((q->>'facets')::boolean,false);
      lvl smallint:=opengeni_insights_internal.insights_usage_root_filter_level(q);
      axis_n smallint:=0;
      keys text[];
      span jsonb;
      has1 boolean;has2 boolean;has3 boolean;has4 boolean;has5 boolean;
      f_provider constant text[]:=NULL;f_sched constant uuid[]:=NULL;
      f_model text[];f_agent text[];f_person text[];f_chan uuid[];f_unfiled boolean:=false;f_chans uuid[]:='{}';
      ax smallint:=0;mkey text:='';sets bigint[];
    BEGIN
      @OWNER_CHECK@
      IF lvl IS NULL THEN
        RAISE EXCEPTION 'Insights usage by root chat needs a filter the root spans serve' USING ERRCODE='22023'; END IF;
      keys:=coalesce((SELECT @SCHEMA@.session_private_actor_visible_keys())::text[],'{}');
      span:=CASE WHEN want_series THEN '{"span":"window"}'::jsonb ELSE '{}'::jsonb END;
      has1:=lvl=1 OR lvl/10=1;
      has2:=false;
      has3:=lvl=3 OR lvl/10=3 OR lvl%10=3 AND lvl>10;
      has4:=lvl=4 OR lvl/10=4 OR lvl%10=4 AND lvl>10;
      has5:=lvl=5 OR lvl%10=5 AND lvl>10;
      IF qf ? 'model' THEN f_model:=ARRAY(SELECT jsonb_array_elements_text(qf->'model'));ax:=1;mkey:=f_model[1]; END IF;
      IF qf ? 'agentId' THEN f_agent:=ARRAY(SELECT jsonb_array_elements_text(qf->'agentId')); END IF;
      IF qf ? 'person' THEN f_person:=ARRAY(SELECT jsonb_array_elements_text(qf->'person')); END IF;
      IF qf ? 'projectId' THEN
        f_chan:=ARRAY(SELECT c.id FROM @SCHEMA@.channels c WHERE c.account_id=a AND c.workspace_id=w
          AND c.id::text IN(SELECT jsonb_array_elements_text(qf->'projectId')));
        f_unfiled:='unfiled' IN(SELECT jsonb_array_elements_text(qf->'projectId'));
        IF f_unfiled THEN
          f_chans:=ARRAY(SELECT c.id FROM @SCHEMA@.channels c WHERE c.account_id=a AND c.workspace_id=w);
        END IF;
      END IF;
      -- The attribute sets the project, agent and person filters keep.
      IF f_chan IS NOT NULL OR f_agent IS NOT NULL OR f_person IS NOT NULL THEN
        sets:=ARRAY(SELECT d.id FROM opengeni_private.insights_usage_dims d WHERE d.account_id=a AND d.workspace_id=w
          AND(f_chan IS NULL OR d.root_channel_id=ANY(f_chan)
            OR f_unfiled AND(d.root_channel_id IS NULL OR NOT d.root_channel_id=ANY(f_chans)))
          AND(f_agent IS NULL OR d.root_agent_id::text=ANY(f_agent))
          AND(f_person IS NULL OR @PERSON(d.leaf_owner_subject)@=ANY(f_person)));
      END IF;
      RETURN QUERY WITH cls AS MATERIALIZED(@DIMS(true)@), @EX()@, @WCELLS()@, @FACETS()@,
        thru_in AS(SELECT(SELECT max(c.recorded_at) FROM wcells c WHERE c.kind='item') AS top,
          (SELECT max(c.edge_at) FROM wcells c WHERE c.kind='item') AS edge,
          greatest((SELECT max(c.cut_at) FROM wcells c),(SELECT max(e.cut_at) FROM ex e)) AS cut),
        @THRU(thru_in)@,
        people AS MATERIALIZED(
          SELECT DISTINCT p.subject FROM(
            SELECT r.value_text AS subject FROM opengeni_private.insights_usage_axis_rollups r
            WHERE f_person IS NOT NULL AND r.account_id=a AND r.workspace_id=w AND r.axis=5 AND r.monthly
              AND r.start>=@MONTH(first_day)@ AND r.start<last_day
            UNION SELECT e.leaf_owner_subject FROM ex e WHERE f_person IS NOT NULL) p
          WHERE p.subject IS NOT NULL AND @PERSON(p.subject)@=ANY(f_person)),
        -- The filters' level per day and payer: its visible items' day rows
        -- of the window's days and the extra rows the filters keep.
        fex AS MATERIALIZED(
          SELECT e.* FROM ex e WHERE e.kind='item'
            AND(f_model IS NULL OR e.provider||'/'||e.model=ANY(f_model))
            AND(f_chan IS NULL OR e.root_channel_id=ANY(f_chan)
              OR f_unfiled AND(e.root_channel_id IS NULL OR NOT e.root_channel_id=ANY(f_chans)))
            AND(f_agent IS NULL OR e.root_agent_id::text=ANY(f_agent))
            AND(f_person IS NULL OR e.leaf_owner_subject IN(SELECT p.subject FROM people p))),
        ftot AS MATERIALIZED(
          SELECT y.day,y.payer,@MSUMAS(y)@,sum(y.charged_micros)::bigint AS charged_micros
          FROM(SELECT r.start AS day,r.payer,@MCOLS(r)@,r.charged_micros,r.debits
              FROM opengeni_private.insights_usage_axis_rollups r JOIN cls k ON k.id=r.class_id
              WHERE r.account_id=a AND r.workspace_id=w AND r.axis=lvl AND NOT r.monthly AND r.start>=first_day
                AND r.start<last_day AND r.priced AND k.kind='item'
                AND(f_model IS NULL OR r.provider||'/'||r.model=ANY(f_model))
                AND CASE WHEN f_chan IS NULL THEN true
                  ELSE coalesce(CASE WHEN lvl IN(3,13,34,35) THEN r.value_id ELSE r.value_text::uuid END=ANY(f_chan),false)
                    OR f_unfiled AND coalesce(NOT CASE WHEN lvl IN(3,13,34,35) THEN r.value_id ELSE r.value_text::uuid END
                      =ANY(f_chans),true) END
                AND CASE WHEN f_agent IS NULL THEN true
                  ELSE coalesce(CASE WHEN lvl IN(4,14,45) THEN r.value_id ELSE r.value_text::uuid END::text=ANY(f_agent),false) END
                AND(NOT has5 OR f_person IS NULL OR r.value_text IN(SELECT p.subject FROM people p))
            UNION ALL SELECT e.day,e.payer,@MCOLS(e)@,e.charged_micros,e.debits FROM fex e) y
          GROUP BY y.day,y.payer),
        items AS MATERIALIZED(
          SELECT k.id,p.priced FROM cls k
          CROSS JOIN LATERAL(VALUES(true,k.kind),(false,k.kind_unpriced)) p(priced,kind) WHERE k.class_id=k.id AND p.kind='item'),
        topk AS MATERIALIZED(
          SELECT t.root,t.amount,t.calls,t.n
          FROM(SELECT array_agg(g.root ORDER BY g.root NULLS LAST) AS roots,array_agg(g.amount ORDER BY g.root NULLS LAST) AS amounts,
              array_agg(g.calls ORDER BY g.root NULLS LAST) AS calls,array_agg(g.debits ORDER BY g.root NULLS LAST) AS debits
            FROM(SELECT e.root_session_id AS root,sum((e.charged_micros+e."listMicros")::float8) AS amount,sum(e.calls::float8) AS calls,
                sum(e.debits::float8) AS debits
              FROM fex e GROUP BY e.root_session_id) g) e
          CROSS JOIN LATERAL opengeni_insights_internal.insights_usage_root_top(a,w,first_day,last_day,greatest(lim,6),ax,mkey,
            ARRAY(SELECT i.id FROM items i WHERE i.priced),ARRAY(SELECT i.id FROM items i WHERE NOT i.priced),
            coalesce(e.roots,'{}'),coalesce(e.amounts,'{}'),coalesce(e.calls,'{}'),coalesce(e.debits,'{}'),sets) t),
        -- The largest root chats' kept items per day.
        kd AS MATERIALIZED(
          SELECT x.root,x.day,x.payer,@MSUMAS(x)@,sum(x.charged_micros)::bigint AS charged_micros,sum(x.debits)::bigint AS debits
          FROM(SELECT r.root,r.day,r.payer,@MCOLS(r)@,r.charged_micros,r.debits
              FROM(@ROOTROWS(topk)@) r JOIN cls k ON k.id=r.dim_id
              WHERE CASE WHEN r.provider IS NULL THEN k.kind_unpriced ELSE k.kind END='item'
                AND(ax=0 OR r.provider||'/'||r.model=mkey) AND(sets IS NULL OR r.dim_id=ANY(sets))
            UNION ALL SELECT e.root_session_id,e.day,e.payer,@MCOLS(e)@,e.charged_micros,e.debits FROM fex e
              WHERE e.root_session_id IN(SELECT t.root FROM topk t)) x
          GROUP BY x.root,x.day,x.payer HAVING sum(x.calls)<>0 OR sum(x.debits)<>0),
        rwin AS MATERIALIZED(
          SELECT d.root,d.payer,@MSUMAS(d)@,sum(d.charged_micros)::bigint AS charged_micros
          FROM kd d GROUP BY d.root,d.payer HAVING sum(d.calls)<>0 OR sum(d.debits)<>0),
        rnamed AS MATERIALIZED(
          SELECT t.root,jsonb_build_object('kind','item','workspaceId',w,'workspaceName',wname,'personal',personal,
            'rootSessionId',t.root,'rootTitle',(SELECT s.title FROM @SCHEMA@.sessions s
              WHERE s.account_id=a AND s.workspace_id=w AND s.id=t.root),'collapsed',true,'filtered',true) AS f
          FROM topk t),
        top AS MATERIALIZED(
          SELECT t.root FROM topk t WHERE want_series ORDER BY t.amount DESC,t.calls DESC,'item:'||t.root::text LIMIT 6),
        series AS MATERIALIZED(
          SELECT d.day,d.root,d.payer,@MCOLS(d)@,d.charged_micros FROM kd d WHERE d.root IN(SELECT t.root FROM top t)),
        rest AS(
          SELECT x.day,x.payer,@MSUMAS(x)@,sum(x.charged_micros)::bigint AS charged_micros
          FROM(SELECT f.day,f.payer,@MCOLS(f)@,f.charged_micros FROM ftot f WHERE want_series
            UNION ALL SELECT s.day,s.payer,@MNEG(s)@,-s.charged_micros FROM series s) x
          GROUP BY x.day,x.payer HAVING NOT(@MSUMZERO(x)@ AND sum(x.charged_micros)=0)),
        tail AS(
          SELECT x.payer,@MSUMAS(x)@,sum(x.charged_micros)::bigint AS charged_micros
          FROM(SELECT f.payer,@MCOLS(f)@,f.charged_micros FROM ftot f
            UNION ALL SELECT r.payer,@MNEG(r)@,-r.charged_micros FROM rwin r) x
          GROUP BY x.payer),
        tail_n AS(SELECT coalesce((SELECT max(t.n) FROM topk t),0)-(SELECT count(*) FROM topk) AS n)
      SELECT n.f||jsonb_build_object('payer',r.payer,'occurredAt',lo,'recordedAt',NULL::timestamptz,
          'm',jsonb_build_object(@MJSON(r)@,'chargedMicros',r.charged_micros))||span
      FROM rwin r JOIN rnamed n ON n.root=r.root
      UNION ALL
      SELECT jsonb_build_object('kind','tail','payer',t.payer,'occurredAt',lo,'recordedAt',NULL::timestamptz,'filtered',true,
          'n',CASE WHEN t.payer=min(t.payer) OVER() THEN c.n ELSE 0 END,
          'm',jsonb_build_object(@MJSON(t)@,'chargedMicros',t.charged_micros))||span
      FROM tail t CROSS JOIN tail_n c WHERE c.n>0
      UNION ALL
      SELECT rn.f||jsonb_build_object('payer',s.payer,'occurredAt',s.day,'recordedAt',NULL::timestamptz,'span','series',
          'm',jsonb_build_object(@MJSON(s)@,'chargedMicros',s.charged_micros))
      FROM series s JOIN rnamed rn ON rn.root=s.root
      UNION ALL
      SELECT jsonb_build_object('kind','rest','payer',r.payer,'occurredAt',r.day,'recordedAt',NULL::timestamptz,'span','series',
          'filtered',true,'m',jsonb_build_object(@MJSON(r)@,'chargedMicros',r.charged_micros))
      FROM rest r
      UNION ALL SELECT jsonb_build_object('kind','through','recordedAt',t.recorded_at) FROM thru t WHERE want_series
      UNION ALL SELECT f.payload FROM facets f;
    END
    $fn$;
$create$::text);

  -- Expand the fragments (they may name others), then the plain tokens.
  FOR i IN 1..cardinality(bodies) LOOP
    body := bodies[i];
    FOR depth IN 1..6 LOOP
      EXIT WHEN body !~ '@[A-Z]+\([^()@]*\)@';
      FOR tok IN SELECT DISTINCT m[1] AS name, m[2] AS alias FROM regexp_matches(body, '@([A-Z]+)\(([^()@]*)\)@', 'g') m LOOP
        IF NOT tpl ? tok.name THEN RAISE EXCEPTION 'insights spend filters: unknown fragment %', tok.name; END IF;
        body := replace(body, '@'||tok.name||'('||tok.alias||')@', replace(tpl->>tok.name, '$P', tok.alias));
      END LOOP;
    END LOOP;
    IF body ~ '@[A-Z]+\([^()@]*\)@' THEN RAISE EXCEPTION 'insights spend filters: fragments nest too deep'; END IF;
    body := replace(replace(replace(replace(replace(body, '@SCHEMA@', quote_ident(data_schema)), '@OWNER_CHECK@', owner_check),
      '@NIL@', $sql$'00000000-0000-0000-0000-000000000000'::uuid$sql$), '@MAXID@', '9223372036854775807'), '@TREE@', '64');
    IF body ~ '@[A-Z_]+@' THEN RAISE EXCEPTION 'insights spend filters: unexpanded token in %', left(body, 200); END IF;
    EXECUTE body;
  END LOOP;
END
$install$;

REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_filter_level(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_root_filter_level(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_payloads_rooted(uuid, uuid, text, timestamp with time zone, timestamp with time zone, boolean, text, text, boolean, boolean, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_payloads_filtered(uuid, uuid, text, timestamp with time zone, timestamp with time zone, boolean, text, text, boolean, boolean, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone) FROM PUBLIC;

REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_span_apply(uuid, uuid, opengeni_private.insights_usage_root_rollups[], timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_root_top(uuid, uuid, timestamp with time zone, timestamp with time zone, integer, smallint, text, bigint[], bigint[], uuid[], double precision[], double precision[], double precision[], bigint[]) FROM PUBLIC;

-- The root spans are written with the root ranks: a fold's deltas for the
-- days its scope's backfill has built (all of them once its levels are
-- whole), and a backfill step's target for its days; a backfill's first
-- step empties the workspace's spans, so a backfill started again (a
-- TRUNCATE, levels switched on, this migration) does not add to old ones.
-- Patched in place at exact anchors (signature, owner, grants and
-- settings kept); a definition that no longer matches fails the migration.
DO $spans$
DECLARE
  routines constant regprocedure[] := ARRAY[
    'opengeni_insights_internal.insights_usage_day_apply_rooted(uuid,uuid,opengeni_private.insights_usage_root_rollups[])'::regprocedure,
    'opengeni_insights_internal.insights_usage_day_backfill_step(uuid,uuid,integer)'::regprocedure];
  anchors constant text[] := ARRAY[
    $old$      PERFORM opengeni_insights_internal.insights_usage_root_apply(a,w,deltas);
$old$,
    $old$        -- The root rollups of [lo,hi): of the built trees, and of the trees
$old$];
  replacements constant text[] := ARRAY[
    $new$      PERFORM opengeni_insights_internal.insights_usage_span_apply(a,w,deltas,(
        SELECT CASE WHEN s.ready AND s.levels_ready THEN '-infinity'::timestamptz WHEN s.ready THEN coalesce(s.levels_from,'infinity')
          ELSE coalesce(s.backfilled_from,'infinity') END
        FROM opengeni_private.insights_usage_day_rollup_scopes s WHERE s.account_id=a AND s.workspace_id=w));
      PERFORM opengeni_insights_internal.insights_usage_root_apply(a,w,deltas);
$new$,
    $new$        -- The root spans of [lo,hi), started again by a first step.
        IF done_from IS NULL THEN
          DELETE FROM opengeni_private.insights_usage_root_spans s WHERE s.workspace_id=w AND s.account_id=a;
        END IF;
        PERFORM opengeni_insights_internal.insights_usage_span_apply(a,w,target,'-infinity');
        -- The root rollups of [lo,hi): of the built trees, and of the trees
$new$];
  definition text;
  i integer;
BEGIN
  FOR i IN 1..cardinality(routines) LOOP
    definition := pg_catalog.pg_get_functiondef(routines[i]);
    IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchors[i], '')))
      <> pg_catalog.length(anchors[i]) THEN
      RAISE EXCEPTION 'insights spend filters: % changed near: %', routines[i], anchors[i];
    END IF;
    EXECUTE pg_catalog.replace(definition, anchors[i], replacements[i]);
  END LOOP;
END
$spans$;

-- Spend's single-pass reader hands a filtered read that has a level to the
-- filtered reader, with its window's days and months, and ranks a long
-- window's root chats from their spans (a payer filter and windows under
-- eight weeks still rank them from the root ranks). Patched in place at
-- exact anchors (signature, owner, grants, settings and STABLE kept); a
-- definition that no longer matches fails the migration.
DO $reader$
DECLARE
  payloads constant regprocedure :=
    'opengeni_insights_internal.insights_usage_day_payloads_v2(uuid,uuid,text,timestamptz,timestamptz,boolean,boolean,text,text,boolean,boolean)'::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(payloads);
  -- Ranking from the spans (a constant of the read).
  spans constant text := $sql$(payers IS NULL AND last_day-first_day>=interval '56 days')$sql$;
  anchors constant text[] := ARRAY[
    $old$      span:=CASE WHEN want_series THEN '{"span":"window"}'::jsonb ELSE '{}'::jsonb END;
$old$,
    $old$FROM opengeni_private.insights_usage_root_ranks r JOIN items i ON i.id=r.class_id AND i.priced=r.priced$old$,
    $old$WHERE e.kind='item' AND(payers IS NULL OR e.payer=ANY(payers))) x$old$,
    $old$topk AS MATERIALIZED($old$,
    $old$SELECT r.root,r.amount,r.calls FROM ranks r ORDER BY r.amount DESC,r.calls DESC,'item:'||r.root::text LIMIT greatest(lim,6)),$old$,
    $old$tail_n AS(SELECT (SELECT count(*) FROM ranks)-(SELECT count(*) FROM topk) AS n)$old$];
  replacements constant text[] := ARRAY[
    $new$      span:=CASE WHEN want_series THEN '{"span":"window"}'::jsonb ELSE '{}'::jsonb END;
      IF roots IS NULL AND NOT org AND opengeni_insights_internal.insights_usage_filter_level(q) IS NOT NULL THEN
        RETURN QUERY SELECT x.payload FROM opengeni_insights_internal.insights_usage_day_payloads_filtered(a,w,wname,lo,hi,
          personal,owner_key,personal_owner,detail_allowed,shared,first_day,last_day,m_lo,m_hi,mx_lo,mx_hi,in_lo,in_hi,in_mlo,
          in_mhi) x;
        RETURN;
      ELSIF roots IS NULL AND NOT org AND payers IS NULL
        AND opengeni_insights_internal.insights_usage_root_filter_level(q) IS NOT NULL THEN
        RETURN QUERY SELECT x.payload FROM opengeni_insights_internal.insights_usage_day_payloads_rooted(a,w,wname,lo,hi,
          personal,owner_key,personal_owner,detail_allowed,shared,first_day,last_day,m_lo,m_hi,mx_lo,mx_hi,in_lo,in_hi,in_mlo,
          in_mhi) x;
        RETURN;
      END IF;
$new$,
    $new$FROM opengeni_private.insights_usage_root_ranks r JOIN items i ON i.id=r.class_id AND i.priced=r.priced AND NOT @SPANS@$new$,
    $new$WHERE e.kind='item' AND(payers IS NULL OR e.payer=ANY(payers)) AND NOT @SPANS@) x$new$,
    $new$spans_top AS MATERIALIZED(
            SELECT t.root,t.amount,t.calls,t.n
            FROM(SELECT array_agg(g.root ORDER BY g.root NULLS LAST) AS roots,array_agg(g.amount ORDER BY g.root NULLS LAST) AS amounts,
                array_agg(g.calls ORDER BY g.root NULLS LAST) AS calls,array_agg(g.debits ORDER BY g.root NULLS LAST) AS debits
              FROM(SELECT e.root_session_id AS root,sum((e.charged_micros+e."listMicros")::float8) AS amount,sum(e.calls::float8) AS calls,
                  sum(e.debits::float8) AS debits
                FROM ex e WHERE e.kind='item' GROUP BY e.root_session_id) g) e
            CROSS JOIN LATERAL opengeni_insights_internal.insights_usage_root_top(a,w,first_day,last_day,greatest(lim,6),0::smallint,'',
              ARRAY(SELECT i.id FROM items i WHERE i.priced),ARRAY(SELECT i.id FROM items i WHERE NOT i.priced),
              coalesce(e.roots,'{}'),coalesce(e.amounts,'{}'),coalesce(e.calls,'{}'),coalesce(e.debits,'{}'),NULL::bigint[]) t
            WHERE @SPANS@),
          topk AS MATERIALIZED($new$,
    $new$SELECT x.root,x.amount,x.calls FROM(SELECT r.root,r.amount,r.calls FROM ranks r
              ORDER BY r.amount DESC,r.calls DESC,'item:'||r.root::text LIMIT greatest(lim,6)) x
            UNION ALL SELECT s.root,s.amount,s.calls FROM spans_top s),$new$,
    $new$tail_n AS(SELECT (SELECT count(*) FROM ranks)+coalesce((SELECT max(s.n) FROM spans_top s),0)-(SELECT count(*) FROM topk) AS n)$new$];
  i integer;
BEGIN
  FOR i IN 1..cardinality(anchors) LOOP
    IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchors[i], '')))
      <> pg_catalog.length(anchors[i]) THEN
      RAISE EXCEPTION 'insights spend filters: % changed near: %', payloads, anchors[i];
    END IF;
    definition := pg_catalog.replace(definition, anchors[i], pg_catalog.replace(replacements[i], '@SPANS@', spans));
  END LOOP;
  EXECUTE definition;
END
$reader$;
