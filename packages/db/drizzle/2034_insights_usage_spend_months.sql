-- deployment-mode: rolling
-- Spend reads a busy year filtered by project, person, agent or schedule,
-- alone or with a grouping, from pre-summed rows, and its
-- "data through" is the per-chat read's exactly.
--
-- 2002's levels serve Spend's unfiltered reads. A filter (other than payer)
-- still sent the read to the day rollups, one row per day, attribute set,
-- model, payer and schedule: a year of a busy workspace timed out. This
-- migration adds:
-- * insights_usage_month_rollups: the day rollups' priced rows summed per
--   UTC month (per attribute set, provider, model, payer and schedule).
--   An attribute set holds the project, the agent and the person, so a
--   filter by them keeps a few sets' months. Written with the other levels
--   by the same functions from the same deltas, for closed months only: the
--   open month (and any month not closed yet) is read from the day rollups,
--   so a fold of current calls writes no month row. Maintenance closes
--   finished months in bounded pages, independently of incoming calls.
-- * insights_usage_root_spans: each root chat's all-time sums per attribute
--   set, with their first and last day, so a long window ranks and counts
--   its root chats from one row per root (most roots hold all their days
--   inside a year) instead of every root's days.
-- * insights_usage_month_builds: per workspace, the first day whose deltas
--   its month rows and root spans hold, as this release's backfill built
--   them (every day once whole), and the first month its month rows do not
--   hold (months_to). Readers use them only when whole, and the month rows
--   only before months_to.
--
-- A filtered read (insights_usage_day_payloads_filtered) keeps the items
-- its filters keep and returns, as the unfiltered reader does, one row per
-- group for the window and per day the six largest groups and the rest:
-- * a read without the chart (the prior period's totals): the month
--   rollups of the attribute sets the filters keep for the window's whole
--   closed months, and their day rollups for the other days (or a partial
--   month less its days outside the window);
-- * a read with the chart: those sets' day rollups of every window day
--   (found by set, or by schedule, through two new indexes built online by
--   the next migrations);
-- * filters by projects, agents or people that keep every attribute set
--   (such as every project and "unfiled"), without a provider, model or
--   schedule filter: the item classes' axis rollups of the grouped
--   attribute, as an unfiltered read takes them;
-- with the rows not folded yet (insights_usage_day_extra). By root chat
-- filtered by projects, agents or people, the spans choose the largest root
-- chats of the sets the filters keep (every set's when they keep every
-- set). Unfiltered by root chat, the spans rank a window's root chats when
-- that costs clearly less than the root ranks
-- (insights_usage_spans_cheaper).
--
-- "Data through" is the latest recording time of the calls the viewer sees
-- as items in the window, as the per-chat read gives it. Rows keep only an
-- upper bound of it (a move or a delete leaves its time on the rows it
-- leaves), so it was later than the per-chat read after a move. It is now
-- found exactly (insights_usage_through): the rows' bounds rank the
-- window's months and days, and a day's calls are read from the hourly call
-- rollups (the edges also from the calls) latest recording first, each
-- chat classified by its current attributes, until no bound left is later
-- than the time found. 2002's reader takes it, and 1977's when the caller
-- reads through rows (opengeni.insights_usage_day_protocol 2, from #8786).
--
-- Rolling: new owner-only tables and routines; 2002's routines get anchored
-- patches with the same signatures, owner and grants. Spend's reader takes
-- the filtered path only when the caller names its filters
-- (opengeni.insights_usage_day_query's "filter", sent by this release) and
-- the workspace's month rows are whole, so the previous release reads as
-- before. No row is updated here: a backfill step finds a workspace with
-- whole levels whose month rows this release has not built (none have, at
-- first) and builds them on their own progress, the levels untouched, so
-- Spend's reads stay on the levels meanwhile (filtered and root-chat reads
-- as on the previous release). A workspace partway through a backfill when
-- this lands finishes it first, then gets this build. The step that makes
-- a workspace's month rows whole is the only one that runs ANALYZE (on the
-- new tables, when they lack statistics or autovacuum would take them,
-- NOWAIT). Without the next migrations' indexes the
-- filtered reader is slower, never wrong. Locks: the new tables' foreign
-- keys take SHARE ROW EXCLUSIVE on workspaces (writes wait) until this
-- commits; nothing here reads or writes their rows.
SET LOCAL statement_timeout = '5min';

-- A root chat's sums over all its days, per attribute set and whether
-- priced, with the first and last day they have held rows (never narrowed:
-- a row emptied is deleted instead). amount is the ranking amount (charged
-- plus list micros). A window that holds every day of a root's rows takes
-- its sums from here; single marks the root's only row. A tree's chats
-- usually share one attribute set, so a root usually has one row; a filter
-- by project, agent or person keeps the rows of its sets. Written with the
-- root ranks, from the same deltas: a fold's for the days the workspace's
-- month build holds, and a month build step's amounts for its days (a new
-- build's first steps clear them, a batch at a time). Pages keep room for
-- a fold's updates (fillfactor), which change no indexed column unless a
-- span's days grow, so they stay on their page (HOT).
CREATE TABLE opengeni_private.insights_usage_root_spans (
    account_id uuid NOT NULL,
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    root_session_id uuid NOT NULL,
    dim_id bigint NOT NULL,
    class_id bigint NOT NULL,
    priced boolean NOT NULL,
    from_day timestamp with time zone NOT NULL,
    to_day timestamp with time zone NOT NULL,
    calls bigint NOT NULL,
    amount bigint NOT NULL,
    debits bigint NOT NULL,
    single boolean NOT NULL,
    CONSTRAINT insights_usage_root_spans_key PRIMARY KEY (workspace_id, account_id, root_session_id, dim_id, priced)
) WITH (fillfactor = 80);
-- Counting a window's root chats and finding those it does not hold whole
-- read the rows whose last day is in or after the window, from the index
-- alone; ranking those it does hold reads their sums from the table. (No
-- sums in the index, nor an index in ranking order: a fold changes the
-- sums of every row it touches, which could then never stay on its page.)
-- Its key leaves out the account (one per workspace), so a lookup of one
-- root chat's rows takes the primary key even without statistics, as in a
-- new table's first build steps (with the account, both indexes would
-- cost the same there, and this one would read the workspace's rows for
-- each root chat).
CREATE INDEX insights_usage_root_spans_window_idx
  ON opengeni_private.insights_usage_root_spans (workspace_id, to_day)
  INCLUDE (account_id, from_day, root_session_id, class_id, priced, single, dim_id);
COMMENT ON TABLE opengeni_private.insights_usage_root_spans IS
  'All-time sums per root chat and attribute set, with their first and last day (2034). Read only for a ready scope.';
REVOKE ALL ON TABLE opengeni_private.insights_usage_root_spans FROM PUBLIC;

-- The day rollups' priced rows (the only ones a filter keeps: unpriced
-- charges are never items) summed per UTC month, for the days the
-- workspace's month build holds: all of them once whole. A filter by
-- project, agent or person keeps the rows of a few attribute sets (the
-- key starts with the set); a filter by schedule finds its rows by
-- schedule. Pages keep room for a fold's updates (fillfactor), which
-- change no indexed column, so they stay on their page (HOT).
CREATE TABLE opengeni_private.insights_usage_month_rollups (
    account_id uuid NOT NULL,
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    month timestamp with time zone NOT NULL,
    dim_id bigint NOT NULL,
    provider text NOT NULL,
    model text NOT NULL,
    payer text NOT NULL,
    scheduled_task_id uuid,
    calls bigint NOT NULL,
    "tokenKnownCalls" bigint NOT NULL,
    "cacheKnownCalls" bigint NOT NULL,
    "cacheWriteKnownCalls" bigint NOT NULL,
    "listClassKnownCalls" bigint NOT NULL,
    "uncachedInput" bigint NOT NULL,
    "cacheRead" bigint NOT NULL,
    "cacheWrite" bigint NOT NULL,
    output bigint NOT NULL,
    reasoning bigint NOT NULL,
    "listMicros" bigint NOT NULL,
    "pricedCalls" bigint NOT NULL,
    "listApproxCalls" bigint NOT NULL,
    "listUncachedInput" bigint NOT NULL,
    "listCacheRead" bigint NOT NULL,
    "listCacheWrite" bigint NOT NULL,
    "listOutput" bigint NOT NULL,
    charged_micros bigint NOT NULL,
    debits bigint NOT NULL,
    CONSTRAINT insights_usage_month_rollups_key UNIQUE NULLS NOT DISTINCT
      (workspace_id, account_id, dim_id, month, provider, model, payer, scheduled_task_id)
) WITH (fillfactor = 80);
CREATE INDEX insights_usage_month_rollups_schedule_idx
  ON opengeni_private.insights_usage_month_rollups (workspace_id, account_id, scheduled_task_id, month)
  WHERE scheduled_task_id IS NOT NULL;
COMMENT ON TABLE opengeni_private.insights_usage_month_rollups IS
  'Month sums of the day rollups'' priced rows per attribute set, provider, model, payer and schedule (2034). Read only for a ready scope.';
REVOKE ALL ON TABLE opengeni_private.insights_usage_month_rollups FROM PUBLIC;

-- Per workspace with levels, the month build's progress: the first day
-- whose deltas its month rows and root spans hold (built_from: '-infinity'
-- once whole, 'infinity' before its first day), written by this release's
-- backfill steps only, which build them once the levels are whole, the
-- latest days first, without touching the levels. A workspace without a
-- row has none built (its previous rows are cleared first). Folds add to
-- the days from built_from on; readers use the month rows and spans only
-- when whole. months_to (a UTC month start) is the first month the month
-- rows do not hold: they hold the closed months before it, never the open
-- one. Maintenance copies day keys in index order up through close_key.
-- Folds maintain that prefix as well as published months. Readers take
-- everything from months_to on from day rows until atomic publication.
CREATE TYPE opengeni_private.insights_usage_close_key AS (
    day timestamp with time zone, dim_id bigint, provider text, model text, payer text, scheduled_task_id uuid
);
REVOKE ALL ON TYPE opengeni_private.insights_usage_close_key FROM PUBLIC;
CREATE TABLE opengeni_private.insights_usage_month_builds (
    account_id uuid NOT NULL,
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    built_from timestamp with time zone NOT NULL,
    months_to timestamp with time zone NOT NULL,
    close_key opengeni_private.insights_usage_close_key,
    close_end timestamp with time zone,
    CONSTRAINT insights_usage_month_builds_key PRIMARY KEY (workspace_id, account_id)
);
COMMENT ON TABLE opengeni_private.insights_usage_month_builds IS
  'The first day whose deltas a workspace''s month rollups and root spans hold, as this release built them, and the first month its month rollups do not hold (2034).';
REVOKE ALL ON TABLE opengeni_private.insights_usage_month_builds FROM PUBLIC;
-- Discovery only. A scope enters the partial index when its levels become
-- whole (including an old step committing after this migration). Until the
-- month build publishes it stays due. Thereafter the first open month is
-- due once the calendar passes it. A reset enrolls the scope again. Neither
-- readers nor folds use this hint to determine what the build holds.
CREATE FUNCTION opengeni_insights_internal.insights_usage_month_schedule() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $schedule$
  DECLARE
    due timestamp with time zone:='-infinity';
  BEGIN
    IF TG_OP<>'DELETE' AND NEW.built_from='-infinity' THEN due:=NEW.months_to; END IF;
    UPDATE opengeni_private.insights_usage_day_rollup_scopes d SET month_due=due
      WHERE d.account_id=coalesce(NEW.account_id,OLD.account_id)
        AND d.workspace_id=coalesce(NEW.workspace_id,OLD.workspace_id) AND d.month_due<>due;
    RETURN NULL;
  END
  $schedule$;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_month_schedule() FROM PUBLIC;
CREATE TRIGGER insights_usage_month_schedule AFTER INSERT OR DELETE OR UPDATE OF built_from,months_to
  ON opengeni_private.insights_usage_month_builds FOR EACH ROW
  EXECUTE FUNCTION opengeni_insights_internal.insights_usage_month_schedule();

-- Best-effort position only, never a work claim. Advance after the last
-- attempt, including a skipped one. No lock is held across page work.
CREATE TABLE opengeni_private.insights_usage_month_cursor (
  singleton boolean PRIMARY KEY CHECK(singleton),
  due timestamp with time zone NOT NULL, workspace_id uuid NOT NULL, account_id uuid NOT NULL
);
REVOKE ALL ON TABLE opengeni_private.insights_usage_month_cursor FROM PUBLIC;
INSERT INTO opengeni_private.insights_usage_month_cursor VALUES
  (true,'-infinity','00000000-0000-0000-0000-000000000000','00000000-0000-0000-0000-000000000000');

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
  -- The reader's shared parts (insights_usage_day_payloads_v2's variables).
  tpl := tpl || jsonb_build_object(
    -- The attribute sets matching $P, as a viewer sees them.
    'DIMS', $sql$SELECT k.*,@KIND(k)@ AS kind,@KINDU(k)@ AS kind_unpriced
          FROM(SELECT d.id,d.class_id,@ATTRS(d)@,@SEEN(d)@ FROM opengeni_private.insights_usage_dims d
            WHERE d.account_id=a AND d.workspace_id=w AND $P) k$sql$,
    -- What the rollups do not hold yet, as the viewer sees it.
    'EX', $sql$ex AS MATERIALIZED(SELECT e.*,@KINDROW(e)@ AS kind FROM(SELECT x.*,@SEEN(x)@
            FROM opengeni_insights_internal.insights_usage_day_extra(a,w,lo,hi,first_day,last_day) x) e)$sql$,
    -- The filter lists: each visible value with usage in the window, from
    -- the axis rows' months (of the item classes) and days, as 2002's
    -- reader reads them, and the extra rows (a cell never nets below zero).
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
          CROSS JOIN LATERAL opengeni_insights_internal.insights_usage_day_chat_folded(a,w,c.session_id,first_day,last_day) f$sql$);
  -- The filtered readers' parts.
  tpl := tpl || jsonb_build_object(
    'FILTERVARS', $sql$f_provider text[];f_model text[];f_agent text[];f_person text[];
      f_sched uuid[];f_chan uuid[];f_unfiled boolean:=false;f_chans uuid[]:='{}';
      fsets bigint[];fout bigint[];fneg boolean:=false;nkept bigint;nout bigint;by_sched boolean;dim_idx boolean;ftotal boolean:=false;
      fax smallint;$sql$,
    -- The filters, and the attribute sets the project, agent and person
    -- filters keep (fsets; null without those filters). A project or
    -- schedule must still exist; "unfiled" keeps the sets of no project
    -- or a deleted one; a person is the hash of a set's owner subject, or
    -- of its membership without one. Filters that keep every set (ftotal:
    -- such as every project and unfiled), with no provider, model or
    -- schedule filter, read the axis rollups of the grouped attribute (fax)
    -- instead of every set's rows, as the unfiltered reader does; filters
    -- that keep most sets but not all (fneg: such as every project but not
    -- unfiled) read them too, less the rows of the sets they leave out
    -- (fout). The day rollups are read per set when the index by set is
    -- built (the next migration builds it online).
    'FILTERS', $sql$IF qf ? 'provider' THEN f_provider:=ARRAY(SELECT jsonb_array_elements_text(qf->'provider')); END IF;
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
      IF f_chan IS NOT NULL OR f_agent IS NOT NULL OR f_person IS NOT NULL THEN
        -- One pass over the workspace's sets: those kept, those left out,
        -- whether that is all of them, and how many of each are chats'
        -- sets rather than visibility classes alone.
        SELECT coalesce(array_agg(d.id) FILTER(WHERE d.kept),'{}'),
            coalesce(array_agg(d.id) FILTER(WHERE NOT d.kept),'{}'),coalesce(bool_and(d.kept),false),
            count(*) FILTER(WHERE d.kept AND d.class_id IS DISTINCT FROM d.id),
            count(*) FILTER(WHERE NOT d.kept AND d.class_id IS DISTINCT FROM d.id)
          INTO fsets,fout,ftotal,nkept,nout
        FROM(SELECT d.id,d.class_id,coalesce((f_chan IS NULL OR d.root_channel_id=ANY(f_chan)
              OR f_unfiled AND(d.root_channel_id IS NULL OR NOT d.root_channel_id=ANY(f_chans)))
            AND(f_agent IS NULL OR d.root_agent_id::text=ANY(f_agent))
            AND(f_person IS NULL OR @PERSON(p.pk)@=ANY(f_person)),
            false) AS kept
          FROM opengeni_private.insights_usage_dims d
          CROSS JOIN LATERAL(SELECT coalesce(d.leaf_owner_subject,d.leaf_owner_membership::text) AS pk) p
          WHERE d.account_id=a AND d.workspace_id=w) d;
      END IF;
      ftotal:=ftotal AND f_provider IS NULL AND f_model IS NULL AND f_sched IS NULL
        AND group_by IN('none','payer','provider','model','schedule','project','agent','person');
      fneg:=NOT ftotal AND nout<nkept AND f_provider IS NULL AND f_model IS NULL
        AND f_sched IS NULL AND group_by IN('none','payer','provider','model','schedule','project','agent','person');
      fax:=CASE group_by WHEN 'provider' THEN 1 WHEN 'model' THEN 1 WHEN 'schedule' THEN 2 WHEN 'project' THEN 3
        WHEN 'agent' THEN 4 WHEN 'person' THEN 5 ELSE 0 END;
      by_sched:=fsets IS NULL AND f_sched IS NOT NULL;
      dim_idx:=EXISTS(SELECT 1 FROM pg_catalog.pg_index i
        WHERE i.indexrelid=pg_catalog.to_regclass('opengeni_private.insights_usage_day_rollups_dim_idx') AND i.indisvalid);$sql$,
    -- The visible items the filters keep, unsummed (fsrc): without a chart
    -- the kept sets' (fd; filtered by schedule alone, the schedule's) month
    -- rollups of months mx_lo to mx_hi and day rollups of the window's
    -- other days, less those months' days outside the window (signed); and
    -- the extra rows (extra, with their root chat). For a chart the kept
    -- sets' day rollups of every window day instead, summed per day by the
    -- grouped attribute (fdays, insights_usage_filtered_days). Filters that
    -- keep every set (ftotal) read no set's rows: the item classes' axis
    -- rollups of the grouped attribute instead, the same months and days
    -- (for a chart, every window day). Filters that keep most sets (fneg)
    -- read those axis rollups too, and the rows of the sets they leave out
    -- (fd holds those), subtracted.
    'FROWS', $sql$fd AS MATERIALIZED(
          SELECT d.id,d.root_channel_id AS chan,d.root_agent_id AS agent,d.leaf_owner_subject AS subject,
            d.leaf_owner_membership AS membership,CASE WHEN fneg THEN -1 ELSE 1 END::bigint AS sign
          FROM opengeni_private.insights_usage_dims d JOIN cls k ON k.id=d.class_id
          WHERE NOT ftotal AND d.account_id=a AND d.workspace_id=w AND k.kind='item'
            AND(fsets IS NULL OR d.id=ANY(CASE WHEN fneg THEN fout ELSE fsets END))),
        franges AS MATERIALIZED(
          SELECT g.f,g.t FROM(VALUES(least(first_day,mx_lo),greatest(first_day,mx_lo)),
              (least(last_day,mx_hi),greatest(last_day,mx_hi))) g(f,t)
          WHERE NOT want_series AND g.f<g.t),
        fdays AS MATERIALIZED(
          SELECT f.day,f.payer,f.provider,f.model,f.sched,f.chan,f.agent,f.pkey,f.subject,@MSIGNAS(f)@,
            v.sign*f.charged_micros AS charged_micros,v.sign*f.debits AS debits
          FROM opengeni_insights_internal.insights_usage_filtered_days(a,w,ARRAY(SELECT d.id FROM fd d),by_sched,
            first_day,last_day,group_by,f_provider,f_model,f_sched,payers) f
          CROSS JOIN(SELECT CASE WHEN fneg THEN -1 ELSE 1 END::bigint AS sign) v WHERE want_series),
        fsrc AS MATERIALIZED(
          SELECT y.* FROM(
            SELECT r.day,r.payer,r.provider,r.model,r.scheduled_task_id AS sched,d.chan,d.agent,d.subject,d.membership,
              NULL::uuid AS root,false AS extra,@MSIGNAS(r)@,v.sign*r.charged_micros AS charged_micros,v.sign*r.debits AS debits
            FROM franges g CROSS JOIN fd d CROSS JOIN LATERAL(SELECT r.* FROM opengeni_private.insights_usage_day_rollups r
              WHERE r.account_id=a AND r.workspace_id=w AND r.dim_id=d.id AND r.day>=g.f AND r.day<g.t AND r.provider IS NOT NULL
              OFFSET 0) r
            CROSS JOIN LATERAL(SELECT d.sign*CASE WHEN r.day>=first_day AND r.day<last_day THEN 1 ELSE -1 END::bigint AS sign) v
            WHERE dim_idx AND NOT by_sched
            UNION ALL
            SELECT r.day,r.payer,r.provider,r.model,r.scheduled_task_id,d.chan,d.agent,d.subject,d.membership,NULL,false,
              @MSIGNROW(r)@,v.sign*r.charged_micros,v.sign*r.debits
            FROM franges g JOIN opengeni_private.insights_usage_day_rollups r ON r.day>=g.f AND r.day<g.t
            JOIN fd d ON d.id=r.dim_id
            CROSS JOIN LATERAL(SELECT d.sign*CASE WHEN r.day>=first_day AND r.day<last_day THEN 1 ELSE -1 END::bigint AS sign) v
            WHERE(NOT dim_idx OR by_sched) AND r.account_id=a AND r.workspace_id=w AND r.provider IS NOT NULL
              AND(NOT by_sched OR r.scheduled_task_id IS NOT NULL AND r.scheduled_task_id=ANY(f_sched))
            UNION ALL
            SELECT r.month,r.payer,r.provider,r.model,r.scheduled_task_id,d.chan,d.agent,d.subject,d.membership,NULL,false,
              @MSIGNROW(r)@,v.sign*r.charged_micros,v.sign*r.debits
            FROM fd d CROSS JOIN LATERAL(SELECT r.* FROM opengeni_private.insights_usage_month_rollups r
              WHERE r.workspace_id=w AND r.account_id=a AND r.dim_id=d.id AND r.month>=mx_lo AND r.month<mx_hi OFFSET 0) r
            CROSS JOIN LATERAL(SELECT d.sign AS sign) v
            WHERE NOT want_series AND NOT by_sched
            UNION ALL
            SELECT r.month,r.payer,r.provider,r.model,r.scheduled_task_id,d.chan,d.agent,d.subject,d.membership,NULL,false,
              @MCOLS(r)@,r.charged_micros,r.debits
            FROM opengeni_private.insights_usage_month_rollups r JOIN fd d ON d.id=r.dim_id
            WHERE NOT want_series AND by_sched AND r.workspace_id=w AND r.account_id=a AND r.scheduled_task_id IS NOT NULL
              AND r.scheduled_task_id=ANY(f_sched) AND r.month>=mx_lo AND r.month<mx_hi
            UNION ALL
            SELECT r.start,r.payer,r.provider,r.model,CASE WHEN fax=2 THEN r.value_id END,CASE WHEN fax=3 THEN r.value_id END,
              CASE WHEN fax=4 THEN r.value_id END,CASE WHEN fax=5 THEN r.value_text END,CASE WHEN fax=5 THEN r.value_id END,
              NULL,false,@MSIGNAS(r)@,v.sign*r.charged_micros,v.sign*r.debits
            FROM cls k CROSS JOIN(SELECT true AS monthly,mx_lo AS f,mx_hi AS t WHERE NOT want_series AND mx_lo<mx_hi
                UNION ALL SELECT false,g.f,g.t FROM franges g
                UNION ALL SELECT false,first_day,last_day WHERE want_series AND first_day<last_day) g
            CROSS JOIN LATERAL(SELECT r.* FROM opengeni_private.insights_usage_axis_rollups r
              WHERE r.account_id=a AND r.workspace_id=w AND r.axis=fax AND r.monthly=g.monthly AND r.class_id=k.id AND r.priced
                AND r.start>=g.f AND r.start<g.t OFFSET 0) r
            CROSS JOIN LATERAL(SELECT CASE WHEN g.monthly OR r.start>=first_day AND r.start<last_day THEN 1 ELSE -1 END::bigint
              AS sign) v
            WHERE(ftotal OR fneg) AND k.kind='item' AND k.class_id=k.id
            UNION ALL
            SELECT e.day,e.payer,e.provider,e.model,e.scheduled_task_id,e.root_channel_id,e.root_agent_id,e.leaf_owner_subject,
              e.leaf_owner_membership,e.root_session_id,true,@MCOLS(e)@,e.charged_micros,e.debits
            FROM ex e CROSS JOIN LATERAL(SELECT coalesce(e.leaf_owner_subject,e.leaf_owner_membership::text) AS pk) p
            WHERE e.kind='item'
              AND(f_chan IS NULL OR e.root_channel_id=ANY(f_chan)
                OR f_unfiled AND(e.root_channel_id IS NULL OR NOT e.root_channel_id=ANY(f_chans)))
              AND(f_agent IS NULL OR e.root_agent_id::text=ANY(f_agent))
              AND(f_person IS NULL OR @PERSON(p.pk)@=ANY(f_person))) y
          WHERE(f_provider IS NULL OR y.provider=ANY(f_provider))
            AND(f_model IS NULL OR y.provider||'/'||y.model=ANY(f_model))
            AND(f_sched IS NULL OR y.sched=ANY(f_sched))
            AND(payers IS NULL OR y.payer=ANY(payers)))$sql$,
    -- "Data through" of the window, unfiltered (insights_usage_through).
    'THROUGH', $sql$opengeni_insights_internal.insights_usage_through(a,w,lo,hi,in_lo,in_hi,in_mlo,in_mhi,org,personal,
          detail_allowed,ARRAY(SELECT k.id FROM cls k WHERE k.class_id=k.id AND k.kind='item'),
          ARRAY(SELECT e.day FROM ex e WHERE e.kind='item' AND e.recorded_at IS NOT NULL ORDER BY e.day,e.recorded_at),
          ARRAY(SELECT e.recorded_at FROM ex e WHERE e.kind='item' AND e.recorded_at IS NOT NULL ORDER BY e.day,e.recorded_at))$sql$);

  -- Adds root rollup deltas of one workspace to its root spans: the days
  -- from built_from on (a fold passes the first day its scope's backfill
  -- has built, a step its own days), rows left empty deleted, and the
  -- single marks set again of the roots that gained or lost a row. A delta
  -- row with calls, amounts or debits widens its span's days even when the
  -- root's deltas net to nothing (a call moved from one day to another).
  -- Each changed root's rows are counted from the key in key order (no
  -- other index gives them so), so the marks take one probe per row
  -- whatever the statistics (the new table has none during its first build
  -- steps, and a join could then rescan a workspace's rows for each one).
  -- Folds and steps only, under the scope's fold lock.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_span_apply(a uuid, w uuid,
    deltas opengeni_private.insights_usage_root_rollups[], built_from timestamp with time zone) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
    DECLARE emptied tid[];changed uuid[];
    BEGIN
      @OWNER_CHECK@
      IF deltas IS NULL OR cardinality(deltas)=0 OR built_from IS NULL THEN RETURN; END IF;
      WITH delta AS(
          SELECT a AS account_id,w AS workspace_id,g.root_session_id,g.dim_id,k.class_id,
            g.provider IS NOT NULL AS priced,min(g.day) FILTER(WHERE z.moved) AS from_day,
            max(g.day) FILTER(WHERE z.moved) AS to_day,sum(g.calls)::bigint AS calls,
            sum(g.charged_micros+g."listMicros")::bigint AS amount,sum(g.debits)::bigint AS debits,true AS single
          FROM unnest(deltas) g JOIN opengeni_private.insights_usage_dims k ON k.id=g.dim_id
          CROSS JOIN LATERAL(SELECT g.calls<>0 OR g.charged_micros+g."listMicros"<>0 OR g.debits<>0 AS moved) z
          WHERE g.root_session_id IS NOT NULL AND g.day>=built_from
          GROUP BY g.root_session_id,g.dim_id,k.class_id,g.provider IS NOT NULL
          HAVING bool_or(z.moved)),
        applied AS(
          INSERT INTO opengeni_private.insights_usage_root_spans AS s
          SELECT * FROM delta ORDER BY root_session_id,dim_id,priced
          ON CONFLICT(workspace_id,account_id,root_session_id,dim_id,priced) DO UPDATE
            SET from_day=least(s.from_day,excluded.from_day),to_day=greatest(s.to_day,excluded.to_day),
              calls=s.calls+excluded.calls,amount=s.amount+excluded.amount,debits=s.debits+excluded.debits
          -- Even a zero-net move must widen the bounds, but an interior
          -- move with no net change needs no new heap tuple.
          WHERE excluded.calls<>0 OR excluded.amount<>0 OR excluded.debits<>0
            OR excluded.from_day<s.from_day OR excluded.to_day>s.to_day
          -- xmax is 0 on a row this statement inserted.
          RETURNING s.ctid AS row_id,s.xmax::text='0' AS inserted,s.root_session_id,s.calls,s.amount,s.debits),
        marked AS(
          SELECT e.*,e.calls=0 AND e.amount=0 AND e.debits=0 AS empty FROM applied e)
      SELECT array_agg(e.row_id) FILTER(WHERE e.empty),array_agg(DISTINCT e.root_session_id) FILTER(WHERE e.inserted OR e.empty)
        INTO emptied,changed
      FROM marked e;
      IF emptied IS NOT NULL THEN
        DELETE FROM opengeni_private.insights_usage_root_spans s
        WHERE s.ctid=ANY(emptied) AND s.calls=0 AND s.amount=0 AND s.debits=0;
      END IF;
      IF changed IS NULL THEN RETURN; END IF;
      UPDATE opengeni_private.insights_usage_root_spans s SET single=NOT s.single
      WHERE s.workspace_id=w AND s.account_id=a AND s.root_session_id=ANY(changed)
        AND s.single<>((SELECT count(*) FROM(SELECT 1 FROM opengeni_private.insights_usage_root_spans x
            WHERE x.workspace_id=s.workspace_id AND x.account_id=s.account_id AND x.root_session_id=s.root_session_id
            ORDER BY x.workspace_id,x.account_id,x.root_session_id LIMIT 2) y)=1);
    END
    $fn$;
$create$::text);

  -- The largest root chats of a window (at most lim, by visible amount,
  -- then calls, then id, as Spend ranks them) and how many have visible
  -- calls or debits in it (n, on every row). A root whose visible rows all
  -- lie inside the window's days counts with its spans' sums; one with
  -- several rows adds them up, and one with rows not folded yet (ex_*: the
  -- window's extra rows per root, already filtered) adds those. A root with
  -- a visible row reaching outside the window's days (partial) is summed
  -- over the window's days: from the root ranks of the window's first or
  -- last 8 days when all its rows in the window lie there (most roots run a
  -- few days; the ranks hold no attribute set, so not with sets), else from
  -- its root rollups or chats. Visible: the classes a viewer sees as items,
  -- priced and unpriced (items_*), and of those only the attribute sets in
  -- sets when not null (a filter by project, agent or person). The window
  -- is read twice (the count, then the largest), each query alone and run
  -- with EXECUTE so it may take parallel workers (a static SELECT INTO
  -- runs without them).
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_root_top(a uuid, w uuid, first_day timestamp with time zone,
    last_day timestamp with time zone, lim integer, items_priced bigint[], items_unpriced bigint[],
    ex_root uuid[], ex_amount double precision[], ex_calls double precision[], ex_debits double precision[], sets bigint[],
    exclude_sets boolean DEFAULT false)
    RETURNS TABLE(root uuid, amount double precision, calls double precision, n bigint)
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    SET work_mem TO '128MB'
    SET enable_mergejoin TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $fn$
    DECLARE whole bigint;partial uuid[];several uuid[];ex_ids uuid[];near uuid[];far uuid[];
      edge constant interval:=interval '192 hours';
      top_root uuid[];top_amount double precision[];top_calls double precision[];
    BEGIN
      @OWNER_CHECK@
      -- The extras' root chats (one may be null: rows of no root chat).
      ex_ids:=array_remove(coalesce(ex_root,'{}'),NULL);
      -- One pass over the window index: the root chats without extras the
      -- window holds whole in one row (counted), those with a row it does
      -- not hold whole (partial: summed per day), and those with several
      -- rows it holds whole (several: summed from their rows). A root can
      -- repeat in them.
      EXECUTE $q$SELECT count(*) FILTER(WHERE x.single AND x.from_day>=$3 AND x.to_day<$4 AND x.root_session_id<>ALL($8)),
          array_agg(x.root_session_id) FILTER(WHERE NOT(x.from_day>=$3 AND x.to_day<$4)),
          array_agg(x.root_session_id) FILTER(WHERE NOT x.single AND x.from_day>=$3 AND x.to_day<$4)
        FROM opengeni_private.insights_usage_root_spans x
        WHERE x.workspace_id=$2 AND x.account_id=$1 AND x.to_day>=$3 AND x.from_day<$4
          AND(x.priced AND x.class_id=ANY($5) OR NOT x.priced AND x.class_id=ANY($6)) AND($7 IS NULL OR (x.dim_id=ANY($7))<>$9)$q$
        INTO whole,partial,several USING a,w,first_day,last_day,items_priced,items_unpriced,sets,ex_ids,exclude_sets;
      partial:=coalesce(partial,'{}');several:=coalesce(several,'{}');
      -- The partial roots whose rows (any of them) in the window all lie in
      -- its first or last 8 days (near), and the others (far).
      SELECT array_agg(p.root) FILTER(WHERE p.near),array_agg(p.root) FILTER(WHERE NOT p.near) INTO near,far
      FROM(SELECT u.root,sets IS NULL AND least(max(x.to_day)+interval '24 hours',last_day)-greatest(min(x.from_day),first_day)<=edge
            AS near
        FROM(SELECT DISTINCT p.root FROM unnest(partial) p(root)) u
        CROSS JOIN LATERAL(SELECT x.from_day,x.to_day FROM opengeni_private.insights_usage_root_spans x
          WHERE x.workspace_id=w AND x.account_id=a AND x.root_session_id=u.root AND x.to_day>=first_day AND x.from_day<last_day
          OFFSET 0) x
        GROUP BY u.root) p;
      near:=coalesce(near,'{}');far:=coalesce(far,'{}');
      -- The largest root chats without extras the window holds whole in one
      -- row: the window index's range of rows ending in the window, ranked.
      EXECUTE $q$SELECT array_agg(c.root),array_agg(c.amount),array_agg(c.calls)
        FROM(SELECT x.root_session_id AS root,x.amount::float8 AS amount,x.calls::float8 AS calls
          FROM opengeni_private.insights_usage_root_spans x
          WHERE x.workspace_id=$2 AND x.account_id=$1 AND x.to_day>=$3 AND x.to_day<$4 AND x.from_day>=$3 AND x.single
            AND(x.priced AND x.class_id=ANY($5) OR NOT x.priced AND x.class_id=ANY($6))
            AND x.root_session_id<>ALL($8) AND($7 IS NULL OR (x.dim_id=ANY($7))<>$10)
          ORDER BY x.amount DESC,x.calls DESC,x.root_session_id LIMIT $9) c$q$
        INTO top_root,top_amount,top_calls USING a,w,first_day,last_day,items_priced,items_unpriced,sets,ex_ids,lim,exclude_sets;
      RETURN QUERY
      WITH items AS MATERIALIZED(
          SELECT u.id,true AS priced FROM unnest(items_priced) u(id) UNION ALL SELECT u.id,false FROM unnest(items_unpriced) u(id)),
        ex AS MATERIALIZED(
          SELECT e.root,e.amount,e.calls,e.debits FROM unnest(ex_root,ex_amount,ex_calls,ex_debits) e(root,amount,calls,debits)),
        strad AS MATERIALIZED(SELECT p.root FROM unnest(far) p(root)),
        exact AS MATERIALIZED(
          SELECT y.root,sum(y.amount) AS amount,sum(y.calls) AS calls
          FROM(SELECT x.root_session_id AS root,x.amount::float8 AS amount,x.calls::float8 AS calls,x.debits::float8 AS debits
              FROM opengeni_private.insights_usage_root_spans x JOIN items i ON i.id=x.class_id AND i.priced=x.priced
              WHERE x.workspace_id=w AND x.account_id=a AND x.root_session_id=ANY(several||ex_ids)
                AND x.from_day>=first_day AND x.to_day<last_day AND x.root_session_id<>ALL(partial)
                AND(sets IS NULL OR (x.dim_id=ANY(sets))<>exclude_sets)
            UNION ALL
            SELECT r.root,(r.charged_micros+r."listMicros")::float8,r.calls::float8,r.debits::float8
            FROM(@ROOTROWS(strad)@) r
            JOIN opengeni_private.insights_usage_dims k ON k.id=r.dim_id
            JOIN items i ON i.id=k.class_id AND i.priced=(r.provider IS NOT NULL)
            WHERE sets IS NULL OR (r.dim_id=ANY(sets))<>exclude_sets
            UNION ALL
            SELECT r.root_session_id,(r.charged_micros+r."listMicros")::float8,r.calls::float8,r.debits::float8
            FROM(VALUES(first_day,least(first_day+edge,last_day)),(greatest(last_day-edge,first_day+edge),last_day)) g(f,t)
            CROSS JOIN LATERAL(SELECT r.* FROM opengeni_private.insights_usage_root_ranks r
              WHERE r.workspace_id=w AND r.account_id=a AND r.day>=g.f AND r.day<g.t AND r.root_session_id=ANY(near) OFFSET 0) r
            JOIN items i ON i.id=r.class_id AND i.priced=r.priced
            WHERE g.f<g.t AND cardinality(near)>0
            UNION ALL SELECT e.root,e.amount,e.calls,e.debits FROM ex e) y
          GROUP BY y.root HAVING sum(y.calls)<>0 OR sum(y.debits)<>0),
        top AS(
          SELECT t.root,t.amount,t.calls FROM unnest(top_root,top_amount,top_calls) t(root,amount,calls)
          UNION ALL SELECT x.root,x.amount,x.calls FROM exact x)
      SELECT t.root,t.amount,t.calls,whole+(SELECT count(*) FROM exact) FROM top t
      ORDER BY t.amount DESC,t.calls DESC,'item:'||t.root::text LIMIT lim;
    END
    $fn$;
$create$::text);

  -- Whether ranking a window's root chats (unfiltered) from their spans
  -- costs clearly less than from the root ranks, in rank rows: the root
  -- ranks read are the window's, counted on 7 of its days spread evenly;
  -- the spans must cost under three quarters of them (a choice near even
  -- takes the ranks, as the previous release does). The spans read are the
  -- rows ending in or after the window (each about 8 rank rows: a span row
  -- is read from the table, a rank row from the index), and a root chat
  -- with days on both sides of its start or end beyond its edge days (far,
  -- as insights_usage_root_top tells them) is summed over the window: a
  -- small one from its chats (about 120 rank rows a span), a large one
  -- (with root rollups) from its root rollups of the window (about 4 rank
  -- rows each). The spans ending today (the most) are counted first, at
  -- most as many as the ranks could pay for (a workspace with many root
  -- chats resumed today stops there); the others on 28 fixed days spread
  -- evenly; the large root chats' spans and root rollups by their keys, at
  -- most as many as the ranks could still pay for. The days counted depend
  -- only on the window, so the same rows give the same choice. (Measured on
  -- PG17 at 200k and 2M chats with many short, many spans, many resumed and
  -- few long-lived large root chats.)
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_spans_cheaper(a uuid, w uuid, first_day timestamp with time zone,
    last_day timestamp with time zone) RETURNS boolean
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $fn$
    DECLARE spans double precision;far_small double precision;far_trees uuid[];ranks double precision;budget double precision;
      days double precision;before double precision;k integer;today timestamp with time zone;
      left_over double precision;tree_rows bigint;s bigint;f bigint;
      edge constant interval:=interval '192 hours';span_cost constant double precision:=8;
      far_cost constant double precision:=120;margin constant double precision:=0.75;
    BEGIN
      @OWNER_CHECK@
      days:=extract(epoch FROM last_day-first_day)/86400;
      IF days<1 THEN RETURN false; END IF;
      SELECT count(*)*days/7 INTO ranks
      FROM generate_series(0,7-1) g(i)
      CROSS JOIN LATERAL(SELECT 1 FROM opengeni_private.insights_usage_root_ranks r
        WHERE r.workspace_id=w AND r.account_id=a
          AND r.day=first_day+floor(g.i*days/7)*interval '24 hours' OFFSET 0) r;
      budget:=ranks*margin;
      IF budget<span_cost THEN RETURN false; END IF;
      -- The large root chats (their spans are counted from their keys).
      far_trees:=ARRAY(SELECT t.root_session_id FROM opengeni_private.insights_usage_root_trees t
        WHERE t.workspace_id=w AND t.account_id=a AND t.built);
      today:=greatest(first_day+floor(extract(epoch FROM now()-first_day)/86400)*interval '24 hours',first_day);
      SELECT count(*),count(*) FILTER(WHERE x.far AND NOT x.root_session_id=ANY(far_trees)) INTO s,f
      FROM(SELECT x.root_session_id,x.from_day<first_day AND x.to_day>=first_day+edge
          OR x.to_day>=last_day AND x.from_day<last_day-edge AS far
        FROM opengeni_private.insights_usage_root_spans x
        WHERE x.workspace_id=w AND x.account_id=a AND x.to_day>=today AND x.from_day<last_day
        LIMIT floor(budget/span_cost)::bigint+1) x;
      IF s*span_cost+f*far_cost>=budget THEN RETURN false; END IF;
      spans:=s;far_small:=f;
      before:=extract(epoch FROM today-first_day)/86400;
      k:=least(floor(before),28)::integer;
      IF k>0 THEN
        SELECT count(*)*before/k,count(*) FILTER(WHERE x.far AND NOT x.root_session_id=ANY(far_trees))*before/k INTO s,f
        FROM generate_series(0,k-1) g(i)
        CROSS JOIN LATERAL(SELECT x.root_session_id,x.from_day<first_day AND x.to_day>=first_day+edge
            OR x.to_day>=last_day AND x.from_day<last_day-edge AS far
          FROM opengeni_private.insights_usage_root_spans x
          WHERE x.workspace_id=w AND x.account_id=a AND x.to_day=first_day+floor(g.i*before/k)*interval '24 hours'
            AND x.from_day<last_day OFFSET 0) x;
        spans:=spans+s;far_small:=far_small+f;
      END IF;
      left_over:=budget-spans*span_cost-far_small*far_cost;
      IF left_over<=0 THEN RETURN false; END IF;
      far_trees:=ARRAY(SELECT DISTINCT x.root_session_id FROM opengeni_private.insights_usage_root_spans x
        WHERE x.workspace_id=w AND x.account_id=a AND x.root_session_id=ANY(far_trees)
          AND x.to_day>=first_day AND x.from_day<last_day
          AND(x.from_day<first_day AND x.to_day>=first_day+edge OR x.to_day>=last_day AND x.from_day<last_day-edge));
      IF cardinality(far_trees)=0 THEN RETURN true; END IF;
      SELECT count(*) INTO tree_rows FROM(SELECT 1 FROM opengeni_private.insights_usage_root_rollups r
        WHERE r.workspace_id=w AND r.account_id=a AND r.root_session_id=ANY(far_trees) AND r.day>=first_day AND r.day<last_day
        LIMIT floor(left_over/4)::bigint+1) r;
      RETURN tree_rows*4<left_over;
    END
    $fn$;
$create$::text);

  -- The first day whose deltas a workspace's month rows and root spans
  -- hold: every day once whole, else the days this release's backfill has
  -- built (a fold adds its deltas of those days only; the backfill adds the
  -- others), none before it starts.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_built_from(a uuid, w uuid) RETURNS timestamp with time zone
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
      SELECT coalesce((SELECT b.built_from FROM opengeni_private.insights_usage_month_builds b
        WHERE b.workspace_id=w AND b.account_id=a),'infinity'::timestamptz)
    $fn$;
$create$::text);

  -- The first month a workspace's month rows do not hold when they and its
  -- root spans are whole, else null (readers use them only then, the month
  -- rows before it only).
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_months_to(a uuid, w uuid) RETURNS timestamp with time zone
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
      SELECT b.months_to FROM opengeni_private.insights_usage_month_builds b
      WHERE b.workspace_id=w AND b.account_id=a AND b.built_from='-infinity'
    $fn$;
$create$::text);

  -- Adds day rollup deltas of one workspace (as root rollup rows) to its
  -- month rollups: the priced rows of the days from built_from on and
  -- before months_to or already copied by a close, summed per month; rows left
  -- empty are deleted. Folds and steps only, under the scope's fold lock.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_month_apply(a uuid, w uuid,
    deltas opengeni_private.insights_usage_root_rollups[], built_from timestamp with time zone,
    months_to timestamp with time zone, copied opengeni_private.insights_usage_close_key DEFAULT NULL) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
    DECLARE emptied tid[];
    BEGIN
      @OWNER_CHECK@
      IF deltas IS NULL OR cardinality(deltas)=0 OR built_from IS NULL OR months_to IS NULL OR built_from>=months_to THEN
        RETURN;
      END IF;
      WITH delta AS(
          SELECT a AS account_id,w AS workspace_id,@MONTH(g.day)@ AS month,g.dim_id,g.provider,g.model,g.payer,g.scheduled_task_id,
            @MSUMAS(g)@,sum(g.charged_micros)::bigint AS charged_micros,sum(g.debits)::bigint AS debits
          FROM unnest(deltas) g
          -- Named composites compare NULLs last like the day index, unlike
          -- SQL row constructors (a null schedule is an ordinary key).
          WHERE g.day>=built_from AND g.provider IS NOT NULL AND g.dim_id IS NOT NULL AND
            (g.day<months_to OR copied.day IS NOT NULL AND
              ROW(g.day,g.dim_id,g.provider,g.model,g.payer,g.scheduled_task_id)::opengeni_private.insights_usage_close_key <= copied)
          GROUP BY 3,4,5,6,7,8
          HAVING NOT(@MSUMZERO(g)@ AND sum(g.charged_micros)=0 AND sum(g.debits)=0)),
        applied AS(
          INSERT INTO opengeni_private.insights_usage_month_rollups AS r
          SELECT * FROM delta ORDER BY dim_id,month,provider,model,payer,scheduled_task_id
          ON CONFLICT(workspace_id,account_id,dim_id,month,provider,model,payer,scheduled_task_id) DO UPDATE
            SET @MSET(r)@,charged_micros=r.charged_micros+excluded.charged_micros,debits=r.debits+excluded.debits
          RETURNING r.ctid AS row_id,r.*)
      SELECT array_agg(e.row_id) INTO emptied FROM applied e WHERE @MISZERO(e)@ AND e.charged_micros=0 AND e.debits=0;
      IF emptied IS NOT NULL THEN
        DELETE FROM opengeni_private.insights_usage_month_rollups r
        WHERE r.ctid=ANY(emptied) AND @MISZERO(r)@ AND r.charged_micros=0 AND r.debits=0;
      END IF;
    END
    $fn$;
$create$::text);

  -- A backfill step's month rows: its days' day rollups (whole by then),
  -- added to the months. Steps only, under the scope's fold lock.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_month_backfill(a uuid, w uuid, lo timestamp with time zone,
    hi timestamp with time zone) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
    BEGIN
      @OWNER_CHECK@
      PERFORM opengeni_insights_internal.insights_usage_month_apply(a,w,ARRAY(
        SELECT ROW(a,w,NULL::uuid,r.day,r.dim_id,r.provider,r.model,r.payer,r.scheduled_task_id,NULL::timestamptz,@MCOLS(r)@,
            r.charged_micros,r.debits)::opengeni_private.insights_usage_root_rollups
        FROM opengeni_private.insights_usage_day_rollups r
        WHERE r.account_id=a AND r.workspace_id=w AND r.day>=lo AND r.day<hi AND r.provider IS NOT NULL),'-infinity',
        'infinity');
    END
    $fn$;
$create$::text);

  -- One page per backfill invocation, under the same advisory lock as
  -- folds. Freeze the end on the first page so new months cannot extend
  -- this job. Never page by physical location: corrections move tuples.
  -- Split the lexicographic seek into disjoint index ranges, deepest key
  -- first. A plain row > cursor skips NULLs and a coalesced comparison
  -- cannot seek the existing index within a very dense day. Only fixed
  -- column names enter SQL; all values are bound. Count unpriced rows too.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_month_close(a uuid, w uuid, max_rows integer) RETURNS timestamp with time zone
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
    DECLARE
      k opengeni_private.insights_usage_close_key;
      progress opengeni_private.insights_usage_month_builds;
      was timestamp with time zone;
      stop_at timestamp with time zone;
      cols constant text[]:=ARRAY['day','dim_id','provider','model','payer','scheduled_task_id'];
      missing boolean[];
      prefix text[]:=ARRAY[''];
      ranges text[]:='{}';
      term text;
      page opengeni_private.insights_usage_root_rollups[];
      last_row opengeni_private.insights_usage_root_rollups;
      remaining integer:=greatest(1,least(max_rows,5000));
    BEGIN
      @OWNER_CHECK@
      SELECT b.* INTO progress FROM opengeni_private.insights_usage_month_builds b
        WHERE b.workspace_id=w AND b.account_id=a AND b.built_from='-infinity';
      IF NOT FOUND THEN RETURN NULL; END IF;
      was:=progress.months_to;
      k:=progress.close_key;
      stop_at:=coalesce(progress.close_end,date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC');
      IF was>=stop_at THEN RETURN NULL; END IF;
      IF k.day IS NULL THEN
        ranges:=ARRAY['r.day >= $3'];
      ELSE
        missing:=ARRAY[false,k.dim_id IS NULL,k.provider IS NULL,k.model IS NULL,false,k.scheduled_task_id IS NULL];
        FOR i IN 1..6 LOOP
          term:='r.'||cols[i];
          prefix[i+1]:=prefix[i]||term||CASE WHEN missing[i] THEN ' IS NULL' ELSE '=($4).'||cols[i] END||' AND ';
          IF NOT missing[i] THEN
            IF i IN(2,3,4,6) THEN ranges:=array_prepend(prefix[i]||term||' IS NULL',ranges); END IF;
            ranges:=array_prepend(prefix[i]||term||'>($4).'||cols[i],ranges);
          END IF;
        END LOOP;
      END IF;
      FOREACH term IN ARRAY ranges LOOP
        EXECUTE $q$SELECT ARRAY(SELECT ROW($1,$2,NULL::uuid,r.day,r.dim_id,r.provider,r.model,r.payer,r.scheduled_task_id,
            NULL::timestamptz,@MCOLS(r)@,r.charged_micros,r.debits)::opengeni_private.insights_usage_root_rollups
          FROM opengeni_private.insights_usage_day_rollups r
          WHERE r.account_id=$1 AND r.workspace_id=$2 AND r.day<$5 AND $q$||term||$q$
          ORDER BY r.day,r.dim_id,r.provider,r.model,r.payer,r.scheduled_task_id LIMIT $6)$q$
          INTO page USING a,w,was,k,stop_at,remaining;
        CONTINUE WHEN cardinality(page)=0;
        PERFORM opengeni_insights_internal.insights_usage_month_apply(a,w,page,was,stop_at);
        remaining:=remaining-cardinality(page);
        IF remaining=0 THEN
          last_row:=page[cardinality(page)];
          UPDATE opengeni_private.insights_usage_month_builds b SET close_end=stop_at,
            close_key=ROW(last_row.day,last_row.dim_id,last_row.provider,last_row.model,last_row.payer,last_row.scheduled_task_id)
            WHERE b.workspace_id=w AND b.account_id=a;
          RETURN was;
        END IF;
      END LOOP;
      UPDATE opengeni_private.insights_usage_month_builds b SET months_to=stop_at,close_end=NULL,close_key=NULL
        WHERE b.workspace_id=w AND b.account_id=a;
      RETURN stop_at;
    END
    $fn$;
$create$::text);

  -- The latest recording time of the calls in [x,y) of the chats a viewer
  -- sees as items, among the calls recorded after above (all when null), as
  -- the per-chat read gives it: their whole hours from the hourly call
  -- rollups (which hold every call, folded or not, and are recomputed from
  -- the calls when one is deleted), the rest from the calls. Read latest
  -- recording first, a batch of rows at a time (growing): the batch's chats
  -- are classified by their current attributes, and the first batch with an
  -- item holds the answer (the rows after it were recorded no later). A
  -- batch leaves out the chats already classified.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_through_in(a uuid, w uuid, x timestamp with time zone,
    y timestamp with time zone, above timestamp with time zone, org boolean, personal boolean, detail_allowed boolean,
    subject_value text, human_value text, keys text[]) RETURNS timestamp with time zone
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $fn$
    DECLARE hs timestamp with time zone;he timestamp with time zone;ids uuid[];ats timestamp with time zone[];
      seen uuid[]:='{}';bound timestamp with time zone:='infinity';lowest timestamp with time zone;got integer;
      batch integer:=256;found timestamp with time zone;
    BEGIN
      @OWNER_CHECK@
      IF x IS NULL OR y IS NULL OR x>=y THEN RETURN NULL; END IF;
      hs:=@HOURUP(x)@;he:=@HOUR(y)@;
      IF hs>=he THEN hs:=y;he:=y; END IF;
      LOOP
        SELECT array_agg(s.session_id),array_agg(s.at),min(s.at),sum(s.n)::integer INTO ids,ats,lowest,got
        FROM(SELECT t.session_id,max(t.recorded_at) AS at,count(*) AS n FROM(
            SELECT u.session_id,u.recorded_at FROM(
                SELECT r.session_id,r.recorded_at FROM opengeni_private.insights_usage_hourly_rollups r
                WHERE r.account_id=a AND r.workspace_id=w AND r.hour>=hs AND r.hour<he
                UNION ALL SELECT f.session_id,f.recorded_at FROM @SCHEMA@.model_call_facts f
                WHERE f.account_id=a AND f.workspace_id=w AND f.occurred_at>=x AND f.occurred_at<hs
                UNION ALL SELECT f.session_id,f.recorded_at FROM @SCHEMA@.model_call_facts f
                WHERE f.account_id=a AND f.workspace_id=w AND f.occurred_at>=he AND f.occurred_at<y) u
              WHERE u.session_id IS NOT NULL AND u.recorded_at<=bound AND(above IS NULL OR u.recorded_at>above)
                AND NOT u.session_id=ANY(seen)
              ORDER BY u.recorded_at DESC LIMIT batch) t
          GROUP BY t.session_id) s;
        IF ids IS NULL THEN RETURN NULL; END IF;
        SELECT max(s.at) INTO found
        FROM unnest(ids,ats) s(session_id,at)
        JOIN(SELECT t.*,@SEEN(t)@ FROM opengeni_insights_internal.insights_usage_chat_attrs_of(a,w,ids) t) t
          ON t.session_id=s.session_id
        WHERE @KIND(t)@='item';
        IF found IS NOT NULL THEN RETURN found; END IF;
        IF got<batch THEN RETURN NULL; END IF;
        seen:=seen||ids;bound:=lowest;batch:=least(batch*4,65536);
      END LOOP;
    END
    $fn$;
$create$::text);

  -- "Data through" of a window: the latest recording time of the calls in
  -- [lo,hi) of the chats a viewer sees as items, exactly as the per-chat
  -- read gives it. Rows keep only an upper bound of it (a call moved or
  -- deleted leaves its time on the rows it leaves), so the bounds rank the
  -- window's parts and only the latest are read exactly: the edges before
  -- in_lo and from in_hi first, then, latest bound first, a month's day
  -- bounds or a day's calls (insights_usage_through_in), until no bound
  -- left is later than the time found. The bounds: with items (the item
  -- classes of a reader of the levels), axis 0's priced month rows of
  -- [in_mlo,in_mhi) and day rows of the window's other whole days; the
  -- extra rows' bounds (ex_days, ex_ats: not folded yet) in any case, which
  -- without items (1977's reader) hold every item row's.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_through(a uuid, w uuid, lo timestamp with time zone,
    hi timestamp with time zone, in_lo timestamp with time zone, in_hi timestamp with time zone, in_mlo timestamp with time zone,
    in_mhi timestamp with time zone, org boolean, personal boolean, detail_allowed boolean, items bigint[],
    ex_days timestamp with time zone[], ex_ats timestamp with time zone[]) RETURNS timestamp with time zone
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $fn$
    DECLARE
      subject_value text:=nullif(current_setting('opengeni.subject_id',true),'');
      human_value text:=nullif(current_setting('opengeni.initiating_human_subject_id',true),'');
      keys text[];
      best timestamp with time zone;
      u_start timestamp with time zone[];u_month boolean[];u_at timestamp with time zone[];
      pick bigint;s timestamp with time zone;
    BEGIN
      @OWNER_CHECK@
      keys:=coalesce((SELECT @SCHEMA@.session_private_actor_visible_keys())::text[],'{}');
      best:=greatest(
        opengeni_insights_internal.insights_usage_through_in(a,w,lo,least(in_lo,hi),NULL,org,personal,detail_allowed,
          subject_value,human_value,keys),
        opengeni_insights_internal.insights_usage_through_in(a,w,greatest(in_hi,lo),hi,NULL,org,personal,detail_allowed,
          subject_value,human_value,keys));
      -- A row with calls and no recording time (a chat whose move was
      -- queued) bounds nothing: its part is read.
      SELECT array_agg(g.s),array_agg(g.m),array_agg(g.at) INTO u_start,u_month,u_at
      FROM(SELECT CASE WHEN x.m THEN @MONTH(x.d)@ ELSE x.d END AS s,x.m,max(x.at) AS at
        FROM(SELECT r.start AS d,true AS m,CASE WHEN r.recorded_at IS NOT NULL THEN r.recorded_at
              WHEN r.calls<>0 THEN 'infinity'::timestamptz END AS at
            FROM opengeni_private.insights_usage_axis_rollups r
            WHERE items IS NOT NULL AND r.account_id=a AND r.workspace_id=w AND r.axis=0 AND r.monthly AND r.priced
              AND r.class_id=ANY(items) AND r.start>=in_mlo AND r.start<in_mhi
          UNION ALL
          SELECT r.start,false,CASE WHEN r.recorded_at IS NOT NULL THEN r.recorded_at WHEN r.calls<>0 THEN 'infinity'::timestamptz END
            FROM(VALUES(in_lo,least(in_mlo,in_hi)),(greatest(in_mhi,in_lo),in_hi)) g(f,t)
            CROSS JOIN LATERAL(SELECT r.* FROM opengeni_private.insights_usage_axis_rollups r
              WHERE items IS NOT NULL AND r.account_id=a AND r.workspace_id=w AND r.axis=0 AND NOT r.monthly AND r.priced
                AND r.class_id=ANY(items) AND r.start>=g.f AND r.start<g.t OFFSET 0) r
          UNION ALL
          SELECT @DAY(e.d)@,items IS NOT NULL AND e.d>=in_mlo AND e.d<in_mhi,e.at FROM unnest(ex_days,ex_ats) e(d,at)
            WHERE e.d>=in_lo AND e.d<in_hi AND e.at IS NOT NULL) x
        WHERE x.at IS NOT NULL GROUP BY 1,2) g;
      LOOP
        SELECT u.i INTO pick FROM unnest(u_at) WITH ORDINALITY u(at,i) WHERE u.at IS NOT NULL ORDER BY u.at DESC LIMIT 1;
        EXIT WHEN pick IS NULL OR best>=u_at[pick];
        s:=u_start[pick];
        u_at[pick]:=NULL;
        IF u_month[pick] THEN
          -- The month's day bounds, as days to read.
          SELECT u_start||coalesce(array_agg(g.d),'{}'),u_month||coalesce(array_agg(false),'{}'),u_at||coalesce(array_agg(g.at),'{}')
            INTO u_start,u_month,u_at
          FROM(SELECT x.d,max(x.at) AS at FROM(
              SELECT r.start AS d,CASE WHEN r.recorded_at IS NOT NULL THEN r.recorded_at
                  WHEN r.calls<>0 THEN 'infinity'::timestamptz END AS at
                FROM opengeni_private.insights_usage_axis_rollups r
                WHERE r.account_id=a AND r.workspace_id=w AND r.axis=0 AND NOT r.monthly AND r.priced AND r.class_id=ANY(items)
                  AND r.start>=s AND r.start<@NEXTMONTH(s)@
              UNION ALL SELECT @DAY(e.d)@,e.at FROM unnest(ex_days,ex_ats) e(d,at)
                WHERE e.d>=s AND e.d<@NEXTMONTH(s)@ AND e.d>=in_lo AND e.d<in_hi) x
            WHERE x.at IS NOT NULL GROUP BY x.d) g;
        ELSE
          best:=greatest(best,opengeni_insights_internal.insights_usage_through_in(a,w,s,s+interval '24 hours',best,org,personal,
            detail_allowed,subject_value,human_value,keys));
        END IF;
      END LOOP;
      RETURN best;
    END
    $fn$;
$create$::text);

  -- Whether a filtered read is the filtered reader's: a filter by schedule,
  -- project, agent or person (with any of those and provider and model),
  -- with no grouping, or grouped by payer, provider, model, schedule,
  -- project, agent or person.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_filter_route(q jsonb) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
    DECLARE f jsonb:=q->'filter';k text;
    BEGIN
      IF f IS NULL OR jsonb_typeof(f)<>'object' OR NOT(f?|ARRAY['scheduleId','projectId','agentId','person'])
        OR coalesce(q->>'groupBy','none') NOT IN('none','payer','provider','model','schedule','project','agent','person') THEN
        RETURN false; END IF;
      FOR k IN SELECT jsonb_object_keys(f) LOOP
        IF k NOT IN('provider','model','scheduleId','projectId','agentId','person') OR jsonb_typeof(f->k)<>'array' THEN
          RETURN false; END IF;
      END LOOP;
      RETURN true;
    END
    $fn$;
$create$::text);

  -- The kept day rollups of a chart's window (the filtered readers'
  -- fdays): the rows of the attribute sets dims (filtered by schedule
  -- alone, by_sched, those of the schedules sched) from first_day to
  -- last_day the other filters keep, summed per day, payer and the
  -- attribute group_by groups by. One query, so it can run in parallel:
  -- the planner otherwise reads the sets' days through the index by set
  -- in one process (about 0.57 s for a year's 190k rows of 2,000 sets
  -- against 0.32 s by a parallel bitmap scan); summing them is cheaper
  -- hashed than sorted.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_filtered_days(a uuid, w uuid, dims bigint[], by_sched boolean,
    first_day timestamp with time zone, last_day timestamp with time zone, group_by text, f_provider text[],
    f_model text[], f_sched uuid[], payers text[])
    RETURNS TABLE(day timestamp with time zone, payer text, provider text, model text, sched uuid, chan uuid, agent uuid,
      pkey text, subject text, @MTYPES()@, charged_micros bigint, debits bigint)
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    SET work_mem TO '128MB'
    SET enable_mergejoin TO 'off'
    SET enable_indexscan TO 'off'
    SET enable_sort TO 'off'
    SET parallel_setup_cost TO '100'
    SET parallel_tuple_cost TO '0.001'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $fn$
    #variable_conflict use_column
    BEGIN
      @OWNER_CHECK@
      RETURN QUERY SELECT r.day,r.payer,CASE WHEN group_by IN('provider','model') THEN r.provider END,
          CASE WHEN group_by='model' THEN r.model END,CASE WHEN group_by='schedule' THEN r.scheduled_task_id END,
          CASE WHEN group_by='project' THEN d.root_channel_id END,CASE WHEN group_by='agent' THEN d.root_agent_id END,
          CASE WHEN group_by='person' THEN coalesce(d.leaf_owner_subject,d.leaf_owner_membership::text) END,
          CASE WHEN group_by='person' THEN d.leaf_owner_subject END,@MSUM(r)@,sum(r.charged_micros)::bigint,
          sum(r.debits)::bigint
        FROM opengeni_private.insights_usage_day_rollups r
        JOIN opengeni_private.insights_usage_dims d ON d.id=r.dim_id
        WHERE r.account_id=a AND r.workspace_id=w AND r.dim_id=ANY(dims) AND r.day>=first_day AND r.day<last_day
          AND r.provider IS NOT NULL
          AND(NOT by_sched OR r.scheduled_task_id IS NOT NULL AND r.scheduled_task_id=ANY(f_sched))
          AND(f_provider IS NULL OR r.provider=ANY(f_provider))
          AND(f_model IS NULL OR r.provider||'/'||r.model=ANY(f_model))
          AND(f_sched IS NULL OR r.scheduled_task_id=ANY(f_sched))
          AND(payers IS NULL OR r.payer=ANY(payers))
        GROUP BY 1,2,3,4,5,6,7,8,9;
    END
    $fn$;
$create$::text);

  -- Whether a read by root chat is the rooted reader's: filtered by
  -- projects, agents or people (only).
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_root_route(q jsonb) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
    DECLARE f jsonb:=q->'filter';k text;
    BEGIN
      IF coalesce(q->>'groupBy','none')<>'rootSession' OR f IS NULL OR jsonb_typeof(f)<>'object'
        OR NOT(f?|ARRAY['projectId','agentId','person']) THEN
        RETURN false; END IF;
      FOR k IN SELECT jsonb_object_keys(f) LOOP
        IF k NOT IN('projectId','agentId','person') OR jsonb_typeof(f->k)<>'array' THEN RETURN false; END IF;
      END LOOP;
      RETURN true;
    END
    $fn$;
$create$::text);

  -- A filtered read of one workspace's whole levels (Spend's reader calls
  -- it with its window's days and months when insights_usage_filter_route
  -- says so): the visible items the filters keep, one row per group for
  -- the window, and per day the six largest groups and the rest (as one of
  -- the rest's items). The rows read are the attribute sets the project,
  -- agent and person filters keep (or, filtered by schedule alone, that
  -- schedule's rows): for a chart their day rollups of every window day,
  -- else their month rollups of the window's months and day rollups of its
  -- other days; and the extra rows (insights_usage_day_extra: not folded
  -- yet, and the ragged edges). Every row says it is already filtered
  -- (filtered), as the caller's filter would keep it: a project or
  -- schedule must still exist (an item of a deleted project is "unfiled"),
  -- a person is the hash of its subject or membership. "Data through" and
  -- the filter lists are unfiltered, as the unfiltered reader reads them.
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
      keys text[];
      span jsonb;
      @FILTERVARS()@
    BEGIN
      @OWNER_CHECK@
      IF NOT opengeni_insights_internal.insights_usage_filter_route(q) THEN
        RAISE EXCEPTION 'Insights filtered usage needs a filter the filtered reader serves' USING ERRCODE='22023'; END IF;
      keys:=coalesce((SELECT @SCHEMA@.session_private_actor_visible_keys())::text[],'{}');
      span:=CASE WHEN want_series THEN '{"span":"window"}'::jsonb ELSE '{}'::jsonb END;
      @FILTERS()@
      RETURN QUERY WITH cls AS MATERIALIZED(@DIMS(d.class_id=d.id)@), @EX()@, @FACETS()@, @FROWS()@,
        -- The kept rows by day, payer and the grouped attribute, not summed
        -- again (fdays already are; the cells and the chart sum them).
        fday AS MATERIALIZED(
          SELECT ROW(y.provider,y.model,y.sched,y.chan,y.agent,y.pkey)::text AS vkey,y.*
          FROM(SELECT x.day,x.payer,CASE WHEN group_by IN('provider','model') THEN x.provider END AS provider,
              CASE WHEN group_by='model' THEN x.model END AS model,CASE WHEN group_by='schedule' THEN x.sched END AS sched,
              CASE WHEN group_by='project' THEN x.chan END AS chan,CASE WHEN group_by='agent' THEN x.agent END AS agent,
              CASE WHEN group_by='person' THEN coalesce(x.subject,x.membership::text) END AS pkey,
              CASE WHEN group_by='person' THEN x.subject END AS subject,@MCOLS(x)@,x.charged_micros,x.debits
            FROM fsrc x
            UNION ALL SELECT f.* FROM fdays f) y),
        fcells AS MATERIALIZED(
          SELECT d.vkey,d.payer,d.provider,d.model,d.sched,d.chan,d.agent,d.pkey,d.subject,@MSUMAS(d)@,
            sum(d.charged_micros)::bigint AS charged_micros
          FROM fday d GROUP BY d.vkey,d.payer,d.provider,d.model,d.sched,d.chan,d.agent,d.pkey,d.subject
          HAVING sum(d.calls)<>0 OR sum(d.debits)<>0),
        -- Each cell value's fields, as the per-chat read names them.
        fnamed AS MATERIALIZED(
          SELECT v.vkey,jsonb_build_object('kind','item','workspaceId',w,'workspaceName',wname,'personal',personal,
              'provider',v.provider,'model',v.model,'rootSessionId',@NIL@,'rootTitle',NULL::text,
              'projectId',project.id,'projectName',project.name,'scheduleId',task.id,'scheduleName',task.name,
              'agentId',v.agent,'agentName',CASE WHEN agent.visibility='workspace'
                OR agent.owner_subject_id=subject_value OR agent.owner_subject_id=human_value THEN agent.name END,
              'person',CASE WHEN v.pkey IS NOT NULL THEN @PERSON(v.pkey)@ END,
              'personName',coalesce(u.name,access.subject_label),'you',CASE WHEN group_by='person' THEN v.subject=subject_value END,
              'collapsed',true,'filtered',true) AS f
          FROM(SELECT DISTINCT c.vkey,c.provider,c.model,c.sched,c.chan,c.agent,c.pkey,c.subject FROM fcells c) v
          LEFT JOIN @SCHEMA@.channels project ON project.id=v.chan AND project.account_id=a AND project.workspace_id=w
          LEFT JOIN @SCHEMA@.scheduled_tasks task ON task.id=v.sched AND task.account_id=a AND task.workspace_id=w
          LEFT JOIN @SCHEMA@.agents agent ON agent.id=v.agent AND agent.account_id=a
          LEFT JOIN @SCHEMA@.workspace_memberships access ON access.account_id=a AND access.workspace_id=w
            AND access.subject_id=v.subject
          LEFT JOIN @SCHEMA@.auth_users u ON access.subject_id='user:'||u.id),
        -- Spend's group key.
        fkeyed AS MATERIALIZED(
          SELECT x.*,opengeni_insights_internal.insights_usage_group_key(x.p,group_by) AS key
          FROM(SELECT c.*,n.f||jsonb_build_object('payer',c.payer) AS p FROM fcells c JOIN fnamed n ON n.vkey=c.vkey) x),
        top AS MATERIALIZED(
          SELECT k.key FROM fkeyed k WHERE want_series GROUP BY k.key
          ORDER BY sum(k.charged_micros)+sum(k."listMicros") DESC,sum(k.calls) DESC,k.key LIMIT 6),
        -- The chart: per day the six largest groups and the rest, each named
        -- by one of its cell values.
        fser AS(
          SELECT d.day,min(k.vkey) AS vkey,d.payer,@MSUMAS(d)@,sum(d.charged_micros)::bigint AS charged_micros
          FROM fday d JOIN fkeyed k ON k.vkey=d.vkey AND k.payer=d.payer
          LEFT JOIN top t ON t.key=k.key
          WHERE want_series
          GROUP BY d.day,t.key,d.payer HAVING NOT(@MSUMZERO(d)@ AND sum(d.charged_micros)=0))
      SELECT x.p||jsonb_build_object('occurredAt',lo,'recordedAt',NULL::timestamptz,
          'm',jsonb_build_object(@MJSON(x)@,'chargedMicros',x.charged_micros))||span
      FROM fkeyed x
      UNION ALL
      SELECT n.f||jsonb_build_object('payer',s.payer,'occurredAt',s.day,'recordedAt',NULL::timestamptz,'span','series',
          'm',jsonb_build_object(@MJSON(s)@,'chargedMicros',s.charged_micros))
      FROM fser s JOIN fnamed n ON n.vkey=s.vkey
      UNION ALL SELECT jsonb_build_object('kind','through','recordedAt',@THROUGH()@) WHERE want_series
      UNION ALL SELECT x.payload FROM facets x;
    END
    $fn$;
$create$::text);

  -- A read by root chat with filters (insights_usage_root_route): the
  -- largest root chats from their spans (insights_usage_root_top, the
  -- attribute sets the filters keep), their days from their root rollups
  -- or chats, and the window's and each day's sums as
  -- insights_usage_day_payloads_filtered reads them, so the rest of the
  -- root chats is those less the largest ones. Every row is already
  -- filtered and says so (filtered).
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
      group_by constant text:='none';
      subject_value text:=nullif(current_setting('opengeni.subject_id',true),'');
      human_value text:=nullif(current_setting('opengeni.initiating_human_subject_id',true),'');
      q jsonb:=coalesce(nullif(current_setting('opengeni.insights_usage_day_query',true),'')::jsonb,'{}'::jsonb);
      qf jsonb:=q->'filter';
      lim integer:=greatest(coalesce((q->>'limit')::integer,10),1);
      want_series boolean:=coalesce((q->>'series')::boolean,false);
      want_facets boolean:=coalesce((q->>'facets')::boolean,false);
      keys text[];
      span jsonb;
      use_spans boolean:=true;
      @FILTERVARS()@
    BEGIN
      @OWNER_CHECK@
      IF NOT opengeni_insights_internal.insights_usage_root_route(q) THEN
        RAISE EXCEPTION 'Insights usage by root chat needs a filter the root spans serve' USING ERRCODE='22023'; END IF;
      keys:=coalesce((SELECT @SCHEMA@.session_private_actor_visible_keys())::text[],'{}');
      span:=CASE WHEN want_series THEN '{"span":"window"}'::jsonb ELSE '{}'::jsonb END;
      @FILTERS()@
      -- Filters that keep every set rank and sum every set's root chats,
      -- from the root ranks (as unfiltered) when the spans cost more.
      IF ftotal THEN
        fsets:=NULL;
        use_spans:=opengeni_insights_internal.insights_usage_spans_cheaper(a,w,first_day,last_day);
      END IF;
      RETURN QUERY WITH cls AS MATERIALIZED(@DIMS(true)@), @EX()@, @FACETS()@, @FROWS()@,
        fex AS MATERIALIZED(SELECT y.* FROM fsrc y WHERE y.extra),
        -- The kept rows per day and payer.
        ftot AS MATERIALIZED(
          SELECT y.day,y.payer,@MSUMAS(y)@,sum(y.charged_micros)::bigint AS charged_micros
          FROM(SELECT x.day,x.payer,@MCOLS(x)@,x.charged_micros FROM fsrc x
            UNION ALL SELECT f.day,f.payer,@MCOLS(f)@,f.charged_micros FROM fdays f) y
          GROUP BY y.day,y.payer),
        items AS MATERIALIZED(
          SELECT k.id,p.priced FROM cls k
          CROSS JOIN LATERAL(VALUES(true,k.kind),(false,k.kind_unpriced)) p(priced,kind) WHERE k.class_id=k.id AND p.kind='item'),
        topk AS MATERIALIZED(
          SELECT t.root,t.amount,t.calls,t.n
          FROM(SELECT array_agg(g.root ORDER BY g.root NULLS LAST) AS roots,array_agg(g.amount ORDER BY g.root NULLS LAST) AS amounts,
              array_agg(g.calls ORDER BY g.root NULLS LAST) AS calls,array_agg(g.debits ORDER BY g.root NULLS LAST) AS debits
            FROM(SELECT e.root AS root,sum((e.charged_micros+e."listMicros")::float8) AS amount,sum(e.calls::float8) AS calls,
                sum(e.debits::float8) AS debits
              FROM fex e GROUP BY e.root) g) e
          CROSS JOIN LATERAL opengeni_insights_internal.insights_usage_root_top(a,w,first_day,last_day,greatest(lim,6),
            ARRAY(SELECT i.id FROM items i WHERE i.priced),ARRAY(SELECT i.id FROM items i WHERE NOT i.priced),
            coalesce(e.roots,'{}'),coalesce(e.amounts,'{}'),coalesce(e.calls,'{}'),coalesce(e.debits,'{}'),
            CASE WHEN fneg THEN fout ELSE fsets END,fneg) t
          WHERE use_spans
          UNION ALL
          SELECT z.root,z.amount,z.calls,z.n FROM(SELECT r.root,r.amount,r.calls,r.n
          FROM(SELECT x.root,sum(x.amount) AS amount,sum(x.calls) AS calls,count(*) OVER() AS n
            FROM(SELECT r.root_session_id AS root,(r.charged_micros+r."listMicros")::float8 AS amount,r.calls::float8 AS calls,
                r.debits::float8 AS debits
              FROM opengeni_private.insights_usage_root_ranks r JOIN items i ON i.id=r.class_id AND i.priced=r.priced
              WHERE NOT use_spans AND r.workspace_id=w AND r.account_id=a AND r.day>=first_day AND r.day<last_day
              UNION ALL SELECT e.root,(e.charged_micros+e."listMicros")::float8,e.calls::float8,e.debits::float8 FROM fex e
              WHERE NOT use_spans) x
            GROUP BY x.root HAVING sum(x.calls)<>0 OR sum(x.debits)<>0) r
          ORDER BY r.amount DESC,r.calls DESC,'item:'||r.root::text LIMIT greatest(lim,6)) z),
        -- The largest root chats' kept items per day.
        kd AS MATERIALIZED(
          SELECT x.root,x.day,x.payer,@MSUMAS(x)@,sum(x.charged_micros)::bigint AS charged_micros,sum(x.debits)::bigint AS debits
          FROM(SELECT r.root,r.day,r.payer,@MCOLS(r)@,r.charged_micros,r.debits
              FROM(@ROOTROWS(topk)@) r JOIN cls k ON k.id=r.dim_id
              WHERE CASE WHEN r.provider IS NULL THEN k.kind_unpriced ELSE k.kind END='item'
                AND(fsets IS NULL OR (r.dim_id=ANY(CASE WHEN fneg THEN fout ELSE fsets END))<>fneg)
            UNION ALL SELECT e.root,e.day,e.payer,@MCOLS(e)@,e.charged_micros,e.debits FROM fex e
              WHERE e.root IN(SELECT t.root FROM topk t)) x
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
      UNION ALL SELECT jsonb_build_object('kind','through','recordedAt',@THROUGH()@) WHERE want_series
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
        IF NOT tpl ? tok.name THEN RAISE EXCEPTION 'insights spend months: unknown fragment %', tok.name; END IF;
        body := replace(body, '@'||tok.name||'('||tok.alias||')@', replace(tpl->>tok.name, '$P', tok.alias));
      END LOOP;
    END LOOP;
    IF body ~ '@[A-Z]+\([^()@]*\)@' THEN RAISE EXCEPTION 'insights spend months: fragments nest too deep'; END IF;
    body := replace(replace(replace(replace(replace(body, '@SCHEMA@', quote_ident(data_schema)), '@OWNER_CHECK@', owner_check),
      '@NIL@', $sql$'00000000-0000-0000-0000-000000000000'::uuid$sql$), '@MAXID@', '9223372036854775807'), '@TREE@', '64');
    IF body ~ '@[A-Z_]+(@|\()' THEN RAISE EXCEPTION 'insights spend months: unexpanded token in %', left(body, 200); END IF;
    EXECUTE body;
  END LOOP;
END
$install$;

REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_built_from(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_months_to(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_month_close(uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_spans_cheaper(uuid, uuid, timestamp with time zone, timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_month_apply(uuid, uuid, opengeni_private.insights_usage_root_rollups[], timestamp with time zone, timestamp with time zone, opengeni_private.insights_usage_close_key) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_month_backfill(uuid, uuid, timestamp with time zone, timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_through_in(uuid, uuid, timestamp with time zone, timestamp with time zone, timestamp with time zone, boolean, boolean, boolean, text, text, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_through(uuid, uuid, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, boolean, boolean, boolean, bigint[], timestamp with time zone[], timestamp with time zone[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_filter_route(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_root_route(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_filtered_days(uuid, uuid, bigint[], boolean, timestamp with time zone, timestamp with time zone, text, text[], text[], uuid[], text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_payloads_rooted(uuid, uuid, text, timestamp with time zone, timestamp with time zone, boolean, text, text, boolean, boolean, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_payloads_filtered(uuid, uuid, text, timestamp with time zone, timestamp with time zone, boolean, text, text, boolean, boolean, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_span_apply(uuid, uuid, opengeni_private.insights_usage_root_rollups[], timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_root_top(uuid, uuid, timestamp with time zone, timestamp with time zone, integer, bigint[], bigint[], uuid[], double precision[], double precision[], double precision[], bigint[], boolean) FROM PUBLIC;

-- The month rows and root spans are written with the other levels by a
-- fold: its deltas of the days this release's month build holds
-- (insights_usage_built_from: all of them once whole), the month rows of
-- the closed months and the prefix already copied by maintenance.
-- The build has its
-- own progress (insights_usage_month_builds), written only by this
-- release's steps: once a workspace's levels are whole, a step that finds
-- its month rows not whole builds them alone, the latest days first (its
-- spans from its days' amounts, its months from its days' day rollups),
-- and leaves the levels whole, so Spend reads them meanwhile. A workspace
-- without a build (none at first, or after its day rollups were backfilled
-- again) first clears the rows a previous build left, a bounded batch a
-- step (folds and readers leave them meanwhile), so no day is held twice
-- or missed and no step deletes more than a batch. A previous release's
-- step never writes them. Indexed month work is independent of the original
-- three backfill probes. A truncation that starts
-- every backfill again empties them. The step that makes a workspace's
-- month rows whole updates their statistics when they have none yet or
-- autovacuum would (it would only after its next nap), unless a vacuum or
-- analyze holds them. Patched in place at exact anchors (signature, owner,
-- grants and settings kept); a definition that no longer matches fails the
-- migration.
DO $levels$
DECLARE
  step constant regprocedure :=
    'opengeni_insights_internal.insights_usage_day_backfill_step(uuid,uuid,integer)'::regprocedure;
  routines constant regprocedure[] := ARRAY[
    'opengeni_insights_internal.insights_usage_day_apply_rooted(uuid,uuid,opengeni_private.insights_usage_root_rollups[])'::regprocedure,
    step, step, step, step, step,
    'opengeni_private.maintain_insights_usage_charge_rollups_v1(integer,boolean)'::regprocedure,
    'opengeni_private.maintain_insights_usage_charge_rollups_v1(integer,boolean)'::regprocedure,
    'opengeni_private.maintain_insights_usage_charge_rollups_v1(integer,boolean)'::regprocedure,
    'opengeni_private.maintain_insights_usage_charge_rollups_v1(integer,boolean)'::regprocedure,
    'opengeni_insights_internal.insights_usage_charge_truncated()'::regprocedure];
  anchors constant text[] := ARRAY[
    $old$      PERFORM opengeni_insights_internal.insights_usage_root_apply(a,w,deltas);
$old$,
    $old$      levels_done_from timestamp with time zone;
$old$,
    $old$      SELECT s.ready,s.backfilled_from,s.levels_from INTO only_levels,done_from,levels_done_from
        FROM opengeni_private.insights_usage_day_rollup_scopes s
        WHERE s.account_id=a AND s.workspace_id IS NOT DISTINCT FROM w AND(NOT s.ready OR(s.levels AND NOT s.levels_ready));
      IF NOT FOUND THEN RETURN NULL; END IF;
$old$,
    $old$      IF w IS NOT NULL AND lv THEN
        PERFORM opengeni_insights_internal.insights_usage_axis_apply(a,w,ARRAY(
$old$,
    $old$      IF only_levels THEN
        UPDATE opengeni_private.insights_usage_day_rollup_scopes s SET levels_from=lo,levels_ready=(lo='-infinity')
$old$,
    $old$      IF NOT FOUND THEN RAISE EXCEPTION 'Insights day rollup scope changed during a backfill step' USING ERRCODE='40001'; END IF;
$old$,
    $old$      stepped boolean:=false;
$old$,
    $old$        FOR scope IN SELECT s.kind,s.account_id,s.workspace_id FROM(
            SELECT 'charge'::text AS kind,c.account_id,c.workspace_id FROM opengeni_private.insights_usage_charge_rollup_scopes c WHERE NOT c.ready
            UNION ALL SELECT 'day',d.account_id,d.workspace_id FROM opengeni_private.insights_usage_day_rollup_scopes d WHERE NOT d.ready
            UNION ALL SELECT 'day',d.account_id,d.workspace_id FROM opengeni_private.insights_usage_day_rollup_scopes d
              WHERE d.ready AND d.levels AND NOT d.levels_ready) s
            WHERE NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_fold_backoff b
              WHERE b.account_id=s.account_id AND b.workspace_key=coalesce(s.workspace_id,nil) AND b.retry_at>clock_timestamp())
            ORDER BY pg_catalog.random() LIMIT 63 LOOP
$old$,
    $old$        RETURN stepped::integer;
$old$,
    $old$              stepped:=opengeni_insights_internal.insights_usage_day_backfill_step(scope.account_id,scope.workspace_id,
                greatest(1,(batch*2)>>least(coalesce(fails,0),30))) IS NOT NULL;
$old$,
    $old$      UPDATE opengeni_private.insights_usage_day_rollup_scopes SET ready=false,backfilled_from=NULL,level_hours=NULL
$old$];
  replacements constant text[] := ARRAY[
    $new$      PERFORM opengeni_insights_internal.insights_usage_span_apply(a,w,deltas,x.built_from),
        opengeni_insights_internal.insights_usage_month_apply(a,w,deltas,x.built_from,x.months_to,x.close_key)
      FROM opengeni_private.insights_usage_month_builds x WHERE x.account_id=a AND x.workspace_id=w;
      PERFORM opengeni_insights_internal.insights_usage_root_apply(a,w,deltas);
$new$,
    $new$      levels_done_from timestamp with time zone;
      levels_whole boolean;
      months_only boolean;
      built timestamp with time zone;
      months_end timestamp with time zone;
      cleared bigint;
$new$,
    $new$      -- IS NOT DISTINCT FROM can't seek the second key. An account
      -- with many workspaces must not be scanned once per page.
      IF w IS NULL THEN
        SELECT s.ready,s.backfilled_from,s.levels_from,s.levels_ready
          INTO only_levels,done_from,levels_done_from,levels_whole
          FROM opengeni_private.insights_usage_day_rollup_scopes s
          WHERE s.account_id=a AND s.workspace_id IS NULL AND NOT s.ready;
      ELSE
        SELECT s.ready,s.backfilled_from,s.levels_from,s.levels_ready
          INTO only_levels,done_from,levels_done_from,levels_whole
          FROM opengeni_private.insights_usage_day_rollup_scopes s
          WHERE s.account_id=a AND s.workspace_id=w AND(NOT s.ready OR s.levels);
      END IF;
      IF NOT FOUND THEN RETURN NULL; END IF;
      -- Whole levels and month rows that are not: this step builds the
      -- month rows and root spans alone, from where their build stopped,
      -- and leaves the levels whole. A new build first clears the rows a
      -- previous one left, a bounded batch a step, going no further while
      -- any are left.
      months_only:=only_levels AND levels_whole;
      IF months_only THEN
        SELECT b.built_from,b.months_to INTO built,months_end FROM opengeni_private.insights_usage_month_builds b
          WHERE b.workspace_id=w AND b.account_id=a;
        IF built='-infinity' THEN
          RETURN opengeni_insights_internal.insights_usage_month_close(a,w,max_rows);
        END IF;
        IF NOT FOUND THEN
          DELETE FROM opengeni_private.insights_usage_root_spans s WHERE s.ctid=ANY(ARRAY(
            SELECT x.ctid FROM opengeni_private.insights_usage_root_spans x
            WHERE x.workspace_id=w AND x.account_id=a LIMIT greatest(max_rows,1)::bigint*4));
          GET DIAGNOSTICS cleared=ROW_COUNT;
          IF cleared=0 THEN
            DELETE FROM opengeni_private.insights_usage_month_rollups r WHERE r.ctid=ANY(ARRAY(
              SELECT x.ctid FROM opengeni_private.insights_usage_month_rollups x
              WHERE x.workspace_id=w AND x.account_id=a LIMIT greatest(max_rows,1)::bigint*4));
            GET DIAGNOSTICS cleared=ROW_COUNT;
          END IF;
          IF cleared>0 THEN RETURN 'infinity'::timestamptz; END IF;
          -- Its month rows hold the months before the open one (UTC).
          months_end:=date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
          INSERT INTO opengeni_private.insights_usage_month_builds(account_id,workspace_id,built_from,months_to)
            VALUES(a,w,'infinity',months_end);
          built:='infinity';
        END IF;
        levels_done_from:=built;
      ELSIF w IS NOT NULL AND NOT only_levels AND done_from IS NULL THEN
        -- Day rollups backfilled again from the start: the month build
        -- starts again once they and the levels are whole (folds and
        -- readers leave its rows meanwhile).
        DELETE FROM opengeni_private.insights_usage_month_builds b WHERE b.workspace_id=w AND b.account_id=a;
      END IF;
$new$,
    $new$      IF months_only THEN
        -- The root spans of [lo,hi), and its month rows before months_to.
        PERFORM opengeni_insights_internal.insights_usage_span_apply(a,w,target,'-infinity');
        PERFORM opengeni_insights_internal.insights_usage_month_backfill(a,w,lo,least(hi,months_end));
      ELSIF w IS NOT NULL AND lv THEN
        PERFORM opengeni_insights_internal.insights_usage_axis_apply(a,w,ARRAY(
$new$,
    $new$      IF months_only THEN
        UPDATE opengeni_private.insights_usage_month_builds b SET built_from=lo WHERE b.workspace_id=w AND b.account_id=a;
      ELSIF only_levels THEN
        UPDATE opengeni_private.insights_usage_day_rollup_scopes s SET levels_from=lo,levels_ready=(lo='-infinity')
$new$,
    $new$      IF NOT FOUND THEN RAISE EXCEPTION 'Insights day rollup scope changed during a backfill step' USING ERRCODE='40001'; END IF;
      -- Month rows made whole: their statistics, if autovacuum would take
      -- them.
      IF months_only AND lo='-infinity' AND EXISTS(SELECT 1 FROM pg_catalog.pg_class c
          WHERE c.oid IN('opengeni_private.insights_usage_root_spans'::regclass,
            'opengeni_private.insights_usage_month_rollups'::regclass)
            AND(c.reltuples<0 OR pg_catalog.pg_stat_get_mod_since_analyze(c.oid)>50+0.1*c.reltuples
              OR coalesce(pg_catalog.pg_stat_get_last_analyze_time(c.oid),
                pg_catalog.pg_stat_get_last_autoanalyze_time(c.oid)) IS NULL)) THEN
        BEGIN
          LOCK TABLE opengeni_private.insights_usage_root_spans, opengeni_private.insights_usage_month_rollups
            IN SHARE UPDATE EXCLUSIVE MODE NOWAIT;
          ANALYZE opengeni_private.insights_usage_root_spans, opengeni_private.insights_usage_month_rollups;
        EXCEPTION WHEN lock_not_available THEN NULL;
        END;
      END IF;
$new$,
    $new$      stepped boolean:=false;
      pos opengeni_private.insights_usage_month_cursor;
      tried opengeni_private.insights_usage_month_cursor;
      months_first boolean;
      boundary timestamp with time zone;
$new$,
    $new$        SELECT * INTO STRICT pos FROM opengeni_private.insights_usage_month_cursor;
        boundary:=date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
        months_first:=pg_catalog.random()<0.5;
        -- Keep the original three partial-index probes. Give each class
        -- of work a turn independent of the size of the other backlog.
        -- Two bounded seeks (tail, then wrap) cover a cursor anywhere in
        -- the index, even if its row has gone away. Check retries AFTER
        -- the limit so a long prefix in backoff can't turn into a scan.
        FOR scope IN WITH ordinary AS MATERIALIZED (
          SELECT s.kind,s.account_id,s.workspace_id FROM(
            SELECT 'charge'::text AS kind,c.account_id,c.workspace_id FROM opengeni_private.insights_usage_charge_rollup_scopes c WHERE NOT c.ready
            UNION ALL SELECT 'day',d.account_id,d.workspace_id FROM opengeni_private.insights_usage_day_rollup_scopes d WHERE NOT d.ready
            UNION ALL SELECT 'day',d.account_id,d.workspace_id FROM opengeni_private.insights_usage_day_rollup_scopes d
              WHERE d.ready AND d.levels AND NOT d.levels_ready) s
            WHERE NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_fold_backoff b
              WHERE b.account_id=s.account_id AND b.workspace_key=coalesce(s.workspace_id,nil) AND b.retry_at>clock_timestamp())
            ORDER BY pg_catalog.random() LIMIT 63
        ), ahead AS MATERIALIZED (
          SELECT d.month_due,d.workspace_id,d.account_id
            FROM opengeni_private.insights_usage_day_rollup_scopes d
            WHERE d.ready AND d.levels AND d.levels_ready AND d.workspace_id IS NOT NULL AND d.month_due<boundary
              AND (d.month_due,d.workspace_id,d.account_id)>(pos.due,pos.workspace_id,pos.account_id)
            ORDER BY d.month_due,d.workspace_id,d.account_id LIMIT 63
        ), months AS MATERIALIZED (
          SELECT false AS wrap,h.* FROM ahead h
          UNION ALL
          (SELECT true,d.month_due,d.workspace_id,d.account_id
            FROM opengeni_private.insights_usage_day_rollup_scopes d
            WHERE d.ready AND d.levels AND d.levels_ready AND d.workspace_id IS NOT NULL AND d.month_due<boundary
              AND (d.month_due,d.workspace_id,d.account_id)<=(pos.due,pos.workspace_id,pos.account_id)
            ORDER BY d.month_due,d.workspace_id,d.account_id LIMIT (SELECT 63-count(*) FROM ahead))
        ) SELECT x.* FROM (
          SELECT o.*,NULL::timestamptz AS due,NULL::boolean AS wrap FROM ordinary o
          UNION ALL SELECT CASE WHEN m.month_due='-infinity' THEN 'build' ELSE 'close' END,
            m.account_id,m.workspace_id,m.month_due,m.wrap FROM months m
        ) x ORDER BY (x.due IS NOT NULL)=months_first DESC,CASE WHEN x.due IS NULL THEN pg_catalog.random() END,
          x.wrap,x.due,x.workspace_id,x.account_id LIMIT 63 LOOP
          IF scope.due IS NOT NULL THEN
            tried:=ROW(true,scope.due,scope.workspace_id,scope.account_id);
            CONTINUE WHEN EXISTS(SELECT 1 FROM opengeni_private.insights_usage_fold_backoff h
              WHERE h.account_id=scope.account_id AND h.workspace_key=scope.workspace_id AND h.retry_at>clock_timestamp());
            -- Skip before setting tenant context or writing capabilities.
            CONTINUE WHEN NOT pg_try_advisory_xact_lock(
              opengeni_insights_internal.insights_usage_charge_fold_lock(scope.account_id,scope.workspace_id));
          END IF;
$new$,
    $new$        IF tried.due IS NOT NULL AND tried IS DISTINCT FROM pos THEN
          UPDATE opengeni_private.insights_usage_month_cursor m
            SET due=tried.due,workspace_id=tried.workspace_id,account_id=tried.account_id
            WHERE m.singleton IN (SELECT c.singleton FROM opengeni_private.insights_usage_month_cursor c
              WHERE c=pos FOR UPDATE SKIP LOCKED);
        END IF;
        RETURN stepped::integer;
$new$,
    $new$              stepped:=opengeni_insights_internal.insights_usage_day_backfill_step(scope.account_id,scope.workspace_id,
                greatest(1,(CASE WHEN scope.kind='close' THEN least(5000,batch*2) ELSE batch*2 END)
                  >>least(coalesce(fails,0),30))) IS NOT NULL;
$new$,
    $new$      DELETE FROM opengeni_private.insights_usage_month_builds;
      DELETE FROM opengeni_private.insights_usage_month_rollups;
      DELETE FROM opengeni_private.insights_usage_root_spans;
      UPDATE opengeni_private.insights_usage_day_rollup_scopes SET ready=false,backfilled_from=NULL,level_hours=NULL
$new$];
  definition text;
  i integer;
BEGIN
  FOR i IN 1..cardinality(routines) LOOP
    definition := pg_catalog.pg_get_functiondef(routines[i]);
    IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchors[i], '')))
      <> pg_catalog.length(anchors[i]) THEN
      RAISE EXCEPTION 'insights spend months: % changed near: %', routines[i], anchors[i];
    END IF;
    EXECUTE pg_catalog.replace(definition, anchors[i], replacements[i]);
  END LOOP;
END
$levels$;

-- Spend's single-pass reader hands a filtered read the filtered readers
-- serve to them, with its window's days and months (the closed months the
-- month rows hold: the months from months_to on are read from day rows);
-- ranks a window's root
-- chats from their spans when that costs less than from the root ranks
-- (insights_usage_spans_cheaper; a payer filter still ranks them from the
-- root ranks); and reads "data through" exactly
-- (insights_usage_through). Patched in place at exact anchors (signature,
-- owner, grants, settings and STABLE kept); a definition that no longer
-- matches fails the migration.
DO $reader$
DECLARE
  payloads constant regprocedure :=
    'opengeni_insights_internal.insights_usage_day_payloads_v2(uuid,uuid,text,timestamptz,timestamptz,boolean,boolean,text,text,boolean,boolean)'::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(payloads);
  -- Ranking from the spans (a variable of the read, set before its query).
  spans constant text := 'use_spans';
  through constant text := $sql$jsonb_build_object('kind','through','recordedAt',
          opengeni_insights_internal.insights_usage_through(a,w,lo,hi,in_lo,in_hi,in_mlo,in_mhi,org,personal,detail_allowed,
            ARRAY(SELECT k.id FROM cls k WHERE k.class_id=k.id AND k.kind='item'),
            ARRAY(SELECT e.day FROM ex e WHERE e.kind='item' AND e.recorded_at IS NOT NULL ORDER BY e.day,e.recorded_at),
            ARRAY(SELECT e.recorded_at FROM ex e WHERE e.kind='item' AND e.recorded_at IS NOT NULL ORDER BY e.day,e.recorded_at)))$sql$;
  anchors constant text[] := ARRAY[
    $old$      span jsonb;
    BEGIN
$old$,
    $old$      span:=CASE WHEN want_series THEN '{"span":"window"}'::jsonb ELSE '{}'::jsonb END;
$old$,
    $old$FROM opengeni_private.insights_usage_root_ranks r JOIN items i ON i.id=r.class_id AND i.priced=r.priced$old$,
    $old$WHERE e.kind='item' AND(payers IS NULL OR e.payer=ANY(payers))) x$old$,
    $old$topk AS MATERIALIZED($old$,
    $old$SELECT r.root,r.amount,r.calls FROM ranks r ORDER BY r.amount DESC,r.calls DESC,'item:'||r.root::text LIMIT greatest(lim,6)),$old$,
    $old$tail_n AS(SELECT (SELECT count(*) FROM ranks)-(SELECT count(*) FROM topk) AS n)$old$];
  replacements constant text[] := ARRAY[
    $new$      span jsonb;
      months_whole boolean;
      months_to timestamp with time zone;
      fx_lo timestamp with time zone;
      fx_hi timestamp with time zone;
      use_spans boolean:=false;
    BEGIN
$new$,
    $new$      span:=CASE WHEN want_series THEN '{"span":"window"}'::jsonb ELSE '{}'::jsonb END;
      -- The month rows and root spans serve only once this release built
      -- them whole; until then the reads below are as before.
      months_to:=CASE WHEN roots IS NULL AND NOT org THEN opengeni_insights_internal.insights_usage_months_to(a,w) END;
      months_whole:=months_to IS NOT NULL;
      -- The filtered readers' months: those of mx_lo to mx_hi the month rows
      -- hold (before months_to); the days after them, to the window's end,
      -- from day rows. None left: every window day from day rows (a point
      -- inside the window as both bounds).
      fx_lo:=mx_lo;fx_hi:=least(mx_hi,months_to);
      IF fx_hi<=fx_lo THEN
        fx_lo:=greatest(first_day,least(months_to,last_day));fx_hi:=fx_lo;
      END IF;
      IF months_whole AND opengeni_insights_internal.insights_usage_filter_route(q) THEN
        RETURN QUERY SELECT x.payload FROM opengeni_insights_internal.insights_usage_day_payloads_filtered(a,w,wname,lo,hi,
          personal,owner_key,personal_owner,detail_allowed,shared,first_day,last_day,m_lo,m_hi,fx_lo,fx_hi,in_lo,in_hi,in_mlo,
          in_mhi) x;
        RETURN;
      ELSIF months_whole AND payers IS NULL AND opengeni_insights_internal.insights_usage_root_route(q) THEN
        RETURN QUERY SELECT x.payload FROM opengeni_insights_internal.insights_usage_day_payloads_rooted(a,w,wname,lo,hi,
          personal,owner_key,personal_owner,detail_allowed,shared,first_day,last_day,m_lo,m_hi,fx_lo,fx_hi,in_lo,in_hi,in_mlo,
          in_mhi) x;
        RETURN;
      END IF;
      -- Unfiltered by root chat, the spans rank the window's root chats when
      -- they read less than the root ranks.
      use_spans:=months_whole AND payers IS NULL AND NOT fine AND group_by='rootSession'
        AND opengeni_insights_internal.insights_usage_spans_cheaper(a,w,first_day,last_day);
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
            CROSS JOIN LATERAL opengeni_insights_internal.insights_usage_root_top(a,w,first_day,last_day,greatest(lim,6),
              ARRAY(SELECT i.id FROM items i WHERE i.priced),ARRAY(SELECT i.id FROM items i WHERE NOT i.priced),
              coalesce(e.roots,'{}'),coalesce(e.amounts,'{}'),coalesce(e.calls,'{}'),coalesce(e.debits,'{}'),NULL::bigint[]) t
            WHERE @SPANS@),
          topk AS MATERIALIZED($new$,
    $new$SELECT x.root,x.amount,x.calls FROM(SELECT r.root,r.amount,r.calls FROM ranks r
              ORDER BY r.amount DESC,r.calls DESC,'item:'||r.root::text LIMIT greatest(lim,6)) x
            UNION ALL SELECT s.root,s.amount,s.calls FROM spans_top s),$new$,
    $new$tail_n AS(SELECT (SELECT count(*) FROM ranks)+coalesce((SELECT max(s.n) FROM spans_top s),0)-(SELECT count(*) FROM topk) AS n)$new$];
  thru_anchor constant text := $old$jsonb_build_object('kind','through','recordedAt',t.recorded_at) FROM thru t$old$;
  i integer;
BEGIN
  FOR i IN 1..cardinality(anchors) LOOP
    IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchors[i], '')))
      <> pg_catalog.length(anchors[i]) THEN
      RAISE EXCEPTION 'insights spend months: % changed near: %', payloads, anchors[i];
    END IF;
    definition := pg_catalog.replace(definition, anchors[i], pg_catalog.replace(replacements[i], '@SPANS@', spans));
  END LOOP;
  -- Each branch's "data through" (unfiltered, as the per-chat read).
  IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, thru_anchor, '')))
    <> 3 * pg_catalog.length(thru_anchor) THEN
    RAISE EXCEPTION 'insights spend months: % changed near: %', payloads, thru_anchor;
  END IF;
  EXECUTE pg_catalog.replace(definition, thru_anchor, through);
END
$reader$;

-- 1977's reader (a scope without levels, or levels being built) reads
-- "data through" the same way for a caller that reads through rows (#8786
-- on, which sets opengeni.insights_usage_day_protocol to 2): with Spend's
-- current read (the facets grain), its item rows carry no recording time
-- and one through row holds the window's, with its item rows' days as the
-- bounds. An older caller takes the latest of its item rows' times, so it
-- gets them as before, and no through row. Patched in
-- place at exact anchors (signature, owner, grants, settings and STABLE
-- kept); a definition that no longer matches fails the migration.
DO $through$
DECLARE
  payloads constant regprocedure :=
    'opengeni_insights_internal.insights_usage_day_payloads(uuid,uuid,text,timestamptz,timestamptz,boolean,boolean,text,text,boolean,boolean)'::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(payloads);
  anchors constant text[] := ARRAY[
    $old$'occurredAt',i.day,'recordedAt',i.recorded_at,$old$,
    $old$FROM hidden_named h GROUP BY h.kind,h.person,h.payer,h.day;$old$];
  replacements constant text[] := ARRAY[
    $new$'occurredAt',i.day,'recordedAt',CASE WHEN NOT want_facets OR current_setting('opengeni.insights_usage_day_protocol',true)
        IS DISTINCT FROM '2' THEN i.recorded_at END,$new$,
    $new$FROM hidden_named h GROUP BY h.kind,h.person,h.payer,h.day
      UNION ALL
      SELECT jsonb_build_object('kind','through','recordedAt',
          opengeni_insights_internal.insights_usage_through(a,w,lo,hi,first_day,last_day,first_day,first_day,org,personal,
            detail_allowed,NULL::bigint[],
            ARRAY(SELECT i.day FROM items i WHERE NOT i.facet AND i.recorded_at IS NOT NULL ORDER BY i.day,i.recorded_at),
            ARRAY(SELECT i.recorded_at FROM items i WHERE NOT i.facet AND i.recorded_at IS NOT NULL ORDER BY i.day,i.recorded_at)))
      WHERE want_facets AND current_setting('opengeni.insights_usage_day_protocol',true)='2';$new$];
  i integer;
BEGIN
  FOR i IN 1..cardinality(anchors) LOOP
    IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchors[i], '')))
      <> pg_catalog.length(anchors[i]) THEN
      RAISE EXCEPTION 'insights spend months: % changed near: %', payloads, anchors[i];
    END IF;
    definition := pg_catalog.replace(definition, anchors[i], replacements[i]);
  END LOOP;
  EXECUTE definition;
END
$through$;
