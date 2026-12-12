-- deployment-mode: rolling
-- online-safety-exception: explicit-lock: takes SHARE ROW EXCLUSIVE on workspaces (as the new foreign keys do anyway) and ACCESS EXCLUSIVE on the owner-only day rollup tables (as the new columns need anyway) first, in 300 ms retried attempts, so a Spend read in flight is waited out instead of failing the migration and no fold writes the tables while this migration empties them; no later statement needs a stronger lock; a previous release's fold already under way may still add rows after this migration commits, and the backfill makes every level whole against its own rows
-- online-safety-exception: unbatched-data: empties the owner-only day rollup tables, chat sets and attribute sets, which hold no rows in production because the worker cannot run their folds yet; every scope is then backfilled again by the worker's batched steps
-- online-safety-exception: nonconcurrent-index: the scopes table holds one row per workspace and is already held in ACCESS EXCLUSIVE mode by this migration; the partial index is empty until a ready scope gets its levels
-- Spend reads stay under a second at a year of a busy workspace, by root
-- chat too.
--
-- 1977's day rollups sum usage per day and attribute set. A year of a
-- workspace with 2M chats still holds millions of day rows (one per day,
-- attribute set, provider, model, payer and schedule), so a 365-day read
-- summed them for seconds, and grouping or filtering by root chat read one
-- row per chat. This migration adds three levels above them, all exact for
-- every viewer, kept only for large workspaces (below):
-- * insights_usage_root_rollups: the day rollups of each large root chat
--   (a tree that has reached 64 recorded chats, insights_usage_root_trees;
--   it keeps its root rollups if it shrinks again). For each such root and
--   attribute set they hold exactly the folded amounts of the chats
--   recorded under that root and set. They make a large root's
--   change cheap to fold and to read (its chats move as sets, not one by
--   one) and serve reads filtered by it. Most roots are single chats or
--   small trees: they keep no root rows, and reads and moves take them per
--   chat, which costs a few rows.
-- * insights_usage_axis_rollups: per day (and per UTC month) the sums per
--   visibility class and one grouping value: none (axis 0), provider and
--   model (1), schedule (2), project (3), agent (4) or person (5). A class
--   is an attribute set with only what decides how a viewer sees usage (the
--   project, the agent and the owners of shared chats left out), so a day
--   has a few rows per value instead of one per attribute set. Spend sums
--   its groups and filter lists from the month rows of the window's whole
--   months and the day rows of the others (or a partial month's row less
--   its days outside the window, when those are fewer); its chart reads day
--   rows only of the classes that hold the largest groups, and the rest
--   from axis 0.
-- * insights_usage_root_ranks: per day the calls, list and charged amounts
--   per root chat, class, pricing and payer (nothing else), for ranking
--   and counting root chats.
-- The day rollups stay (filters other than payer and root chat read them),
-- and every level is written by one function (day_apply_rooted) from the
-- same deltas, so they always agree.
--
-- Only large workspaces keep these levels: a day scope gets them
-- (insights_usage_day_rollup_scopes.levels) once its workspace holds at
-- least opengeni.insights_usage_level_hours hourly call rollup rows
-- (100,000 unless set, or set to something other than a whole number),
-- decided when its backfill starts or, for a ready scope, at the end of a
-- fold that adds calls. A ready scope that gets them stays ready: its
-- levels alone are backfilled (levels_from), and Spend reads its day
-- rollups as before until they are whole (levels_ready). A ready scope
-- recounts its hourly rows only once the calls its folds added since the
-- last count (level_hours, an upper bound: each new hourly row queues a
-- call delta) could have reached the threshold. A smaller workspace's day
-- rollups are small enough to read directly: Spend reads them as 1977
-- does, and by root chat per chat. So a workspace with little usage keeps
-- no rows beyond 1977's.
--
-- Spend's new reader (insights_usage_day_payloads_v2, used when the caller
-- sets opengeni.insights_usage_day_protocol = 2 and the scope has the
-- levels, whole) reads in one statement:
-- the pre-summed rows, the corrections not folded yet (queued attribute
-- changes, call deltas and charges) and the ragged edges. A queued large
-- root swaps its tree per attribute set from the root rollups, not one row
-- per chat and day. An edge shorter than its day's complement is read as
-- such; otherwise the whole day is read and the complement subtracted. The
-- edges read the hourly call and charge rollups of their whole hours and
-- take each chat's attributes from its recorded set unless it or its root
-- is queued. In a workspace it ranks the groups as Spend does and returns
-- one row per group for the window and one per day for the six largest
-- groups and the rest, instead of one row per day and value.
--
-- Folds: a large root's change moves its root rollups per set; a small
-- tree's chats, and chats whose own attributes changed, move one by one.
-- Each scope folds in its own
-- subtransaction with a lock timeout, and a scope that fails or runs out of
-- time backs off, so one slow workspace no longer stops the others.
-- A failure is also raised as a warning (the worker logs it), and each
-- consecutive failure halves the scope's batch, so a batch too large for
-- the call's time shrinks until it fits.
--
-- "Data through" (the latest recording time of the visible items) never
-- takes a call of a chat the viewer cannot see once folded: a fold gives
-- no recording time to the deltas of chats whose move is still queued, and
-- a move resets the recording time of the rows it takes amounts from (to
-- their day's start, a month row to its days' latest) when that time may
-- have been the moved amounts', before the amounts reach their new rows.
--
-- Every day, hour and month boundary is a UTC one whatever the session's
-- TimeZone: a calendar interval added to a timestamptz counts in that
-- zone, so days are added as 24 hours and months through UTC wall time
-- (1977's readers are patched the same way below).
--
-- Rolling: new owner-only tables and routines; 1977's routines get new
-- bodies with the same signatures, owner and grants; Spend's reader gets
-- an anchored patch that calls the new payloads only when the caller sets
-- the new protocol and the scope's levels are whole (and per chat, for a
-- root chat read of a scope without them), so the previous release reads
-- as before. Spend's readers become STABLE, so a read takes the rollups
-- and the queues in one snapshot. The day rollups are emptied and every
-- day scope is backfilled
-- again (production has none ready: the worker still cannot run the
-- maintenance definer).
SET LOCAL statement_timeout = '5min';

DO $lock$
DECLARE attempt integer;
BEGIN
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
      LOCK TABLE workspaces IN SHARE ROW EXCLUSIVE MODE;
      -- ACCESS EXCLUSIVE, which the column additions below need anyway: a
      -- weaker lock here would leave that upgrade to one try outside this
      -- loop, which an in-flight Spend read (ACCESS SHARE) would fail.
      LOCK TABLE opengeni_private.insights_usage_day_rollup_scopes, opengeni_private.insights_usage_day_rollups,
        opengeni_private.insights_usage_chat_dims, opengeni_private.insights_usage_dims IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END
$lock$;

-- Each attribute set's visibility class: an attribute set itself, with the
-- class's attributes, so the same classification reads both.
ALTER TABLE opengeni_private.insights_usage_dims ADD COLUMN class_id bigint;
-- Whether the scope keeps the levels above its day rollups (large
-- workspaces only); whether they are whole, so Spend reads them; how far
-- back a ready scope's levels are backfilled; and an upper bound of its
-- hourly call rollup rows while it has no levels.
ALTER TABLE opengeni_private.insights_usage_day_rollup_scopes ADD COLUMN levels boolean NOT NULL DEFAULT false,
  ADD COLUMN levels_ready boolean NOT NULL DEFAULT false, ADD COLUMN levels_from timestamp with time zone,
  ADD COLUMN level_hours bigint;
CREATE INDEX insights_usage_day_rollup_scopes_levels_idx
  ON opengeni_private.insights_usage_day_rollup_scopes (account_id) WHERE ready AND levels AND NOT levels_ready;

CREATE TABLE opengeni_private.insights_usage_root_rollups (
    account_id uuid NOT NULL,
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    -- The recorded root chat, one of the workspace's large trees.
    root_session_id uuid NOT NULL,
    day timestamp with time zone NOT NULL,
    dim_id bigint NOT NULL,
    provider text,
    model text,
    payer text NOT NULL,
    scheduled_task_id uuid,
    recorded_at timestamp with time zone,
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
    CONSTRAINT insights_usage_root_rollups_key UNIQUE NULLS NOT DISTINCT
      (workspace_id, account_id, root_session_id, day, dim_id, provider, model, payer, scheduled_task_id)
);
COMMENT ON TABLE opengeni_private.insights_usage_root_rollups IS
  'Day rollups of the large root chats (insights_usage_root_trees): per root and attribute set exactly the folded amounts of its recorded chats (1998).';

-- The root chats whose trees have reached 64 recorded chats. Only these
-- keep root rollups; a smaller tree is read per chat. A root is marked
-- (built false) when its tree reaches the threshold and its root rollups
-- are built from its chats' folded amounts at the end of that fold or
-- backfill step. A tree that shrinks again stays built (its root rollups
-- stay exact).
CREATE TABLE opengeni_private.insights_usage_root_trees (
    account_id uuid NOT NULL,
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    root_session_id uuid NOT NULL,
    built boolean NOT NULL,
    PRIMARY KEY (workspace_id, account_id, root_session_id)
);
COMMENT ON TABLE opengeni_private.insights_usage_root_trees IS
  'Root chats whose recorded trees are large enough to keep root rollups (1998).';

CREATE TABLE opengeni_private.insights_usage_axis_rollups (
    account_id uuid NOT NULL,
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    -- 0 none, 1 provider and model, 2 schedule, 3 project, 4 agent, 5 person.
    axis smallint NOT NULL,
    monthly boolean NOT NULL,
    -- The UTC day, or the UTC month when monthly.
    start timestamp with time zone NOT NULL,
    class_id bigint NOT NULL,
    -- Whether the rows have a provider (unpriced charges read as restricted).
    priced boolean NOT NULL,
    payer text NOT NULL,
    provider text,
    model text,
    value_id uuid,
    value_text text,
    recorded_at timestamp with time zone,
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
    CONSTRAINT insights_usage_axis_rollups_key UNIQUE NULLS NOT DISTINCT
      (workspace_id, account_id, axis, monthly, start, class_id, priced, payer, provider, model, value_id, value_text)
);
-- The chart reads the day rows of the classes that hold its largest groups.
CREATE INDEX insights_usage_axis_rollups_class_idx
  ON opengeni_private.insights_usage_axis_rollups (account_id, workspace_id, axis, monthly, class_id, start);
COMMENT ON TABLE opengeni_private.insights_usage_axis_rollups IS
  'Day and month sums per visibility class and one grouping value (1998). Read only for a ready scope.';

CREATE TABLE opengeni_private.insights_usage_root_ranks (
    account_id uuid NOT NULL,
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    day timestamp with time zone NOT NULL,
    root_session_id uuid NOT NULL,
    class_id bigint NOT NULL,
    priced boolean NOT NULL,
    payer text NOT NULL,
    -- Only what ranking needs: the amount, the calls and the debits.
    calls bigint NOT NULL,
    "listMicros" bigint NOT NULL,
    charged_micros bigint NOT NULL,
    debits bigint NOT NULL,
    -- Ranking reads the window's days.
    CONSTRAINT insights_usage_root_ranks_key PRIMARY KEY (workspace_id, account_id, day, root_session_id, class_id, priced, payer)
);
COMMENT ON TABLE opengeni_private.insights_usage_root_ranks IS
  'Day sums per root chat, visibility class and payer, for ranking root chats (1998). Read only for a ready scope.';

-- Per scope: a fold that failed or ran out of time waits before its retry,
-- and takes half the batch per failure (failures) until four successes in
-- a row (wins: folds that took work, backfill steps that advanced; an
-- attempt skipped because another pass holds the scope does not count)
-- let it double again.
CREATE TABLE opengeni_private.insights_usage_fold_backoff (
    account_id uuid NOT NULL,
    workspace_key uuid NOT NULL,
    failures integer NOT NULL,
    wins integer NOT NULL DEFAULT 0,
    retry_at timestamp with time zone NOT NULL,
    last_error text,
    PRIMARY KEY (account_id, workspace_key)
);
COMMENT ON TABLE opengeni_private.insights_usage_fold_backoff IS
  'Scopes whose folds failed or ran out of time: when the next pass may fold them again, and how far their batch is halved (1998).';

CREATE TYPE opengeni_private.insights_usage_day_move AS (
    session_id uuid,
    from_root uuid,
    from_dim bigint,
    to_root uuid,
    attrs opengeni_private.insights_usage_chat_attrs,
    attrs_key text
);

REVOKE ALL ON TABLE opengeni_private.insights_usage_root_rollups FROM PUBLIC;
REVOKE ALL ON TABLE opengeni_private.insights_usage_root_trees FROM PUBLIC;
REVOKE ALL ON TABLE opengeni_private.insights_usage_axis_rollups FROM PUBLIC;
REVOKE ALL ON TABLE opengeni_private.insights_usage_root_ranks FROM PUBLIC;
REVOKE ALL ON TABLE opengeni_private.insights_usage_fold_backoff FROM PUBLIC;
REVOKE ALL ON TYPE opengeni_private.insights_usage_day_move FROM PUBLIC;

-- Every level is rebuilt by the worker's backfill: the day sums, chat sets
-- and attribute sets go (the queues stay: the backfill subtracts them).
DELETE FROM opengeni_private.insights_usage_day_rollups;
DELETE FROM opengeni_private.insights_usage_chat_dims;
DELETE FROM opengeni_private.insights_usage_dims;
UPDATE opengeni_private.insights_usage_day_rollup_scopes SET ready=false, backfilled_from=NULL
  WHERE ready OR backfilled_from IS NOT NULL;

-- The routines. Each body names its shared fragments as @NAME(alias)@ (the
-- 17 call measures, a day or month of a time, the attribute columns, how a
-- viewer sees a row); they are expanded once below, before each CREATE.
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
              x.recorded_at,@MCOLS(x)@,x.charged_micros,x.debits,x.cut_at
            FROM(SELECT r.start AS day,CASE WHEN r.priced THEN k.kind ELSE k.kind_unpriced END AS kind,r.payer,r.provider,r.model,
                r.value_id,r.value_text,k.leaf_owner_subject AS owner_subject,k.leaf_owner_membership AS owner_membership,
                CASE WHEN v.sign>0 THEN r.recorded_at END AS recorded_at,@MSIGNAS(r)@,v.sign*r.charged_micros AS charged_micros,
                v.sign*r.debits AS debits,CASE WHEN v.sign<0 THEN r.recorded_at END AS cut_at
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
                NULL::timestamptz
              FROM opengeni_private.insights_usage_axis_rollups r JOIN cls k ON k.id=r.class_id
              WHERE NOT org AND r.account_id=a AND r.workspace_id=w AND r.axis=axis_n AND r.monthly
                AND r.start>=mx_lo AND r.start<mx_hi
              UNION ALL
              SELECT e.day,e.kind,e.payer,e.provider,e.model,
                CASE axis_n WHEN 2 THEN e.scheduled_task_id WHEN 3 THEN e.root_channel_id WHEN 4 THEN e.root_agent_id
                  WHEN 5 THEN e.leaf_owner_membership END,
                e.leaf_owner_subject,e.leaf_owner_subject,e.leaf_owner_membership,e.recorded_at,@MCOLS(e)@,e.charged_micros,e.debits,
                e.cut_at
              FROM ex e) x$sql$,
    -- The window's sums per kind, payer and the value of axis axis_n (items)
    -- or the person (private chats); per day for an organization.
    'WCELLS', $sql$wcells AS MATERIALIZED(
          SELECT CASE WHEN org THEN y.day END AS day,y.kind,y.payer,y.provider,y.model,y.value_id,y.value_text,y.person_key,
            y.name_subject,ROW(y.kind,y.provider,y.model,y.value_id,y.value_text,y.person_key)::text AS vkey,
            max(y.recorded_at) AS recorded_at,@MSUMAS(y)@,sum(y.charged_micros)::bigint AS charged_micros,sum(y.debits)::bigint AS debits,
            max(y.cut_at) AS cut_at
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
    -- its chats.
    'ROOTROWS', $sql$SELECT r.root_session_id AS root,r.day,r.dim_id,r.provider,r.model,r.payer,r.scheduled_task_id,r.recorded_at,
            @MCOLS(r)@,r.charged_micros,r.debits
          FROM $P p JOIN opengeni_private.insights_usage_root_trees b ON b.workspace_id=w AND b.account_id=a
            AND b.root_session_id=p.root AND b.built
          CROSS JOIN LATERAL(SELECT r.* FROM opengeni_private.insights_usage_root_rollups r WHERE r.workspace_id=w
            AND r.account_id=a AND r.root_session_id=p.root AND r.day>=first_day AND r.day<last_day OFFSET 0) r
          UNION ALL
          SELECT c.root_session_id,f.day,c.dim_id,f.provider,f.model,f.payer,f.scheduled_task_id,f.recorded_at,@MCOLS(f)@,
            f.charged_micros,f.debits
          FROM $P p CROSS JOIN LATERAL(SELECT c.session_id,c.root_session_id,c.dim_id FROM opengeni_private.insights_usage_chat_dims c
            WHERE c.account_id=a AND c.workspace_id=w AND c.root_session_id=p.root OFFSET 0) c
          CROSS JOIN LATERAL opengeni_insights_internal.insights_usage_day_chat_folded(a,w,c.session_id,first_day,last_day) f
          WHERE first_day<last_day AND NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_root_trees b
            WHERE b.workspace_id=w AND b.account_id=a AND b.root_session_id=p.root AND b.built)$sql$,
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
    -- The same from the window's rows alone: the month rows of its whole
    -- months, the day rows of its other whole days, the extra rows of
    -- those days, and the window's part of an edge day read whole (from
    -- the hourly rollups and the calls, as an edge).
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
            UNION ALL SELECT e.recorded_at FROM(SELECT x.*,@SEEN(x)@ FROM opengeni_insights_internal.insights_usage_day_extra(
                a,w,lo,in_lo,in_lo,in_lo) x WHERE first_day<in_lo) e WHERE @KINDROW(e)@='item'
            UNION ALL SELECT e.recorded_at FROM(SELECT x.*,@SEEN(x)@ FROM opengeni_insights_internal.insights_usage_day_extra(
                a,w,in_hi,hi,in_hi,in_hi) x WHERE in_hi<last_day) e WHERE @KINDROW(e)@='item') x)$sql$,
    -- The window's latest recording time ($P: a row of top and cut). The
    -- top of rows that may hold parts outside the window is the window's
    -- when those parts' own latest time (cut) is lower: it then comes from
    -- inside. Otherwise (rarely: a part outside holds the latest
    -- recording) it is read from the window's rows, a subquery evaluated
    -- only then.
    'THRU', $sql$thru AS(SELECT CASE WHEN o.cut IS NULL OR o.cut<o.top THEN o.top ELSE @THRUEXACT()@ END AS recorded_at
          FROM $P o)$sql$);

  -- Whether a workspace's day scope keeps the levels above its day rollups.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_levels(a uuid, w uuid) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'opengeni_private', 'pg_temp'
    AS $fn$
      SELECT coalesce((SELECT s.levels FROM opengeni_private.insights_usage_day_rollup_scopes s
        WHERE s.account_id=a AND s.workspace_id=w),false)
    $fn$;
$create$::text);

  -- The recorded root and set of each of these chats, in one statement
  -- whatever the chat sets' statistics. The ids are planned as a constant
  -- (a custom plan for every call), so the chats are found by primary key
  -- or, if the planner takes another index of the workspace's chat sets,
  -- in one pass that checks them against a hashed list: never one pass of
  -- the workspace's chat sets per chat, as a lookup per chat is when its
  -- statistics predate the workspace's rows (right after a backfill starts).
  -- It is planned for 10 rows: most calls look up a few chats, and a caller
  -- that passes thousands still hashes the result (as measured up to 20,000).
  -- The reader's join of the window's rows to chat sets by chat (its small
  -- trees) needs no helper: with statistics that predate the workspace's
  -- rows it plans a nested loop over the workspace's chat sets with an
  -- index probe for each, and with current ones a hash join; both are one
  -- pass, and the reader forces custom plans, so no generic plan repeats a
  -- pass per chat. Only a lookup forced per chat (a LATERAL with OFFSET 0)
  -- repeats a pass of the workspace's chat sets for each chat. The move's
  -- UPDATEs look chat sets up by the moving chats' ids, or per set by its
  -- root.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_chat_sets_of(a uuid, w uuid, ids uuid[])
    RETURNS TABLE(session_id uuid, root_session_id uuid, dim_id bigint)
    LANGUAGE plpgsql STABLE ROWS 10
    SET search_path TO 'pg_catalog', 'opengeni_private', 'pg_temp'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $fn$
    BEGIN
      RETURN QUERY SELECT c.session_id,c.root_session_id,c.dim_id FROM opengeni_private.insights_usage_chat_dims c
        WHERE c.account_id=a AND c.workspace_id=w AND c.session_id=ANY(ids);
    END
    $fn$;
$create$::text);

  -- How many hourly call rollup rows make a workspace large enough for the
  -- levels: opengeni.insights_usage_level_hours, or 100,000 when it is not
  -- set or not a whole number (with a warning, so a bad setting never
  -- stops the folds).
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_level_threshold() RETURNS bigint
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
    DECLARE v text:=btrim(coalesce(current_setting('opengeni.insights_usage_level_hours',true),''));
    BEGIN
      IF v='' THEN RETURN 100000; END IF;
      IF v ~ '^-?[0-9]{1,18}$' THEN RETURN greatest(v::bigint,0); END IF;
      RAISE WARNING 'Insights usage rollups: opengeni.insights_usage_level_hours is not a whole number (%), so 100000 is used',
        left(v,100);
      RETURN 100000;
    END
    $fn$;
$create$::text);

  -- Whether a workspace is large enough for the levels: it holds at least
  -- the threshold's hourly call rollup rows (counted no further than that).
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_level_due(a uuid, w uuid) RETURNS boolean
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'opengeni_private', 'pg_temp'
    AS $fn$
    DECLARE t bigint:=opengeni_insights_internal.insights_usage_level_threshold();
    BEGIN
      RETURN w IS NOT NULL AND(SELECT count(*) FROM(SELECT 1 FROM opengeni_private.insights_usage_hourly_rollups h
        WHERE h.account_id=a AND h.workspace_id=w LIMIT greatest(t,1)) x)>=t;
    END
    $fn$;
$create$::text);

  -- How Spend reads a workspace's day buckets: 0 per chat (not ready, or a
  -- root chat read of a scope without the levels, whose day rollups name no
  -- root chat), 1 from the day rollups (1977's payloads, and the previous
  -- release's protocol), 2 from the levels (insights_usage_day_payloads_v2)
  -- once they are whole. While a ready scope's levels are backfilled it
  -- reads as a scope without them.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_reader(a uuid, w uuid) RETURNS smallint
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'opengeni_private', 'pg_temp'
    AS $fn$
    DECLARE q jsonb;
    BEGIN
      IF NOT opengeni_insights_internal.insights_usage_day_ready(a,w) THEN RETURN 0; END IF;
      IF current_setting('opengeni.insights_usage_day_protocol',true) IS DISTINCT FROM '2' THEN RETURN 1; END IF;
      IF EXISTS(SELECT 1 FROM opengeni_private.insights_usage_day_rollup_scopes s
          WHERE s.account_id=a AND s.workspace_id=w AND s.levels AND s.levels_ready) THEN RETURN 2; END IF;
      q:=coalesce(nullif(current_setting('opengeni.insights_usage_day_query',true),'')::jsonb,'{}'::jsonb);
      IF jsonb_typeof(q->'roots')='array' OR q->>'groupBy'='rootSession' THEN RETURN 0; END IF;
      RETURN 1;
    END
    $fn$;
$create$::text);

  -- Records the visibility class of each set of ids that has none: the
  -- class is itself a set (created when missing) and is its own class.
  -- Folds and steps only, under the scope's fold lock.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_classify(a uuid, w uuid, ids bigint[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
    DECLARE need bigint[];
    BEGIN
      @OWNER_CHECK@
      need:=ARRAY(SELECT d.id FROM opengeni_private.insights_usage_dims d
        WHERE d.id=ANY(ids) AND d.class_id IS NULL AND d.account_id=a AND d.workspace_id=w ORDER BY d.id);
      IF cardinality(need)=0 THEN RETURN; END IF;
      WITH classes AS MATERIALIZED(
          SELECT DISTINCT ON(k.key) k.key,k.t FROM opengeni_private.insights_usage_dims d
          CROSS JOIN LATERAL(SELECT @CLASS(d)@ AS t) c
          CROSS JOIN LATERAL(SELECT opengeni_insights_internal.insights_usage_dim_key(c.t) AS key,c.t) k
          WHERE d.id=ANY(need) ORDER BY k.key)
      INSERT INTO opengeni_private.insights_usage_dims(account_id,workspace_id,attrs_key,@ATTRNAMES()@)
      SELECT a,w,c.key,@ATTRS(t)@ FROM classes c CROSS JOIN LATERAL(SELECT (c.t).*) t ORDER BY c.key
      ON CONFLICT(account_id,workspace_id,attrs_key) DO NOTHING;
      UPDATE opengeni_private.insights_usage_dims d SET class_id=coalesce(d.class_id,x.class_id)
      FROM(SELECT n.id,c.id AS class_id FROM opengeni_private.insights_usage_dims n
          CROSS JOIN LATERAL(SELECT c.id FROM opengeni_private.insights_usage_dims c WHERE c.account_id=a AND c.workspace_id=w
            AND c.attrs_key=opengeni_insights_internal.insights_usage_dim_key(@CLASS(n)@) OFFSET 0) c
          WHERE n.id=ANY(need)
        UNION ALL SELECT c.id,c.id FROM opengeni_private.insights_usage_dims n
          CROSS JOIN LATERAL(SELECT c.id,c.class_id FROM opengeni_private.insights_usage_dims c WHERE c.account_id=a
            AND c.workspace_id=w AND c.attrs_key=opengeni_insights_internal.insights_usage_dim_key(@CLASS(n)@) OFFSET 0) c
          WHERE n.id=ANY(need) AND c.class_id IS NULL) x
      WHERE d.id=x.id AND d.class_id IS NULL;
    END
    $fn$;
$create$::text);

  -- The root attributes of some chats of one workspace, read in the
  -- caller's snapshot by primary key, as insights_usage_chat_attrs_of reads
  -- a chat's root.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_root_parts(a uuid, w uuid, ids uuid[])
    RETURNS TABLE(id uuid, root_present boolean, root_visibility text, root_owner_membership uuid, root_owner_subject text,
      root_site_restricted boolean, root_site_owner text, root_channel_id uuid, root_agent_id uuid)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
      SELECT x.id,r.id IS NOT NULL,r.visibility,r.owner_organization_membership_id,r.owner_subject_id,
        r.site_access_root_id IS NOT NULL,r.site_owner_subject_id,r.channel_id,r.agent_id
      FROM(SELECT DISTINCT u.id FROM unnest(ids) u(id) WHERE u.id IS NOT NULL) x
      LEFT JOIN LATERAL(SELECT s.id,s.visibility,s.owner_organization_membership_id,s.owner_subject_id,
          s.site_access_root_id,s.site_owner_subject_id,s.channel_id,s.agent_id FROM @SCHEMA@.sessions s
        WHERE s.account_id=a AND s.workspace_id=w AND s.id=x.id OFFSET 0) r ON true
    $fn$;
$create$::text);

  -- Adds axis rollup deltas of one workspace, given as day rows, to its axis
  -- rollups per day and per month; rows left empty are deleted by the
  -- addresses the upserts returned. A month row whose recording time may
  -- have been a deleted day row's (no later than it) takes its remaining
  -- days' latest, so a month read whole minus its days outside a window
  -- never shows the time of a call that is gone: the reader's check of the
  -- days it subtracts only sees the days that still have rows. Folds and
  -- steps only, under the scope's fold lock.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_axis_apply(a uuid, w uuid,
    deltas opengeni_private.insights_usage_axis_rollups[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
    DECLARE emptied tid[];gone opengeni_private.insights_usage_axis_rollups[];found tid[];
    BEGIN
      @OWNER_CHECK@
      IF deltas IS NULL OR cardinality(deltas)=0 THEN RETURN; END IF;
      IF EXISTS(SELECT 1 FROM unnest(deltas) d WHERE d.account_id<>a OR d.workspace_id IS DISTINCT FROM w OR d.monthly) THEN
        RAISE EXCEPTION 'Insights axis rollups take one workspace''s day deltas at a time' USING ERRCODE='22023'; END IF;
      -- The day rows first; the month rows from those (far fewer than the
      -- deltas).
      WITH days AS MATERIALIZED(
          SELECT x.axis,x.start AS day,x.class_id,x.priced,x.payer,x.provider,x.model,x.value_id,x.value_text,
            max(x.recorded_at) AS recorded_at,@MSUMAS(x)@,sum(x.charged_micros)::bigint AS charged_micros,
            sum(x.debits)::bigint AS debits
          FROM unnest(deltas) x
          GROUP BY x.axis,x.start,x.class_id,x.priced,x.payer,x.provider,x.model,x.value_id,x.value_text),
        delta AS(
          SELECT a AS account_id,w AS workspace_id,d.axis,false AS monthly,d.day AS start,d.class_id,d.priced,d.payer,d.provider,
            d.model,d.value_id,d.value_text,d.recorded_at,@MCOLS(d)@,d.charged_micros,d.debits
          FROM days d
          WHERE NOT(@MISZERO(d)@ AND d.charged_micros=0 AND d.debits=0) OR d.recorded_at IS NOT NULL
          UNION ALL
          SELECT a,w,d.axis,true,@MONTH(d.day)@,d.class_id,d.priced,d.payer,d.provider,d.model,d.value_id,d.value_text,
            max(d.recorded_at),@MSUM(d)@,sum(d.charged_micros)::bigint,sum(d.debits)::bigint
          FROM days d
          GROUP BY d.axis,@MONTH(d.day)@,d.class_id,d.priced,d.payer,d.provider,d.model,d.value_id,d.value_text
          HAVING NOT(@MSUMZERO(d)@ AND sum(d.charged_micros)=0 AND sum(d.debits)=0) OR max(d.recorded_at) IS NOT NULL),
        applied AS(
          INSERT INTO opengeni_private.insights_usage_axis_rollups AS r
          SELECT * FROM delta ORDER BY axis,monthly,start,class_id,priced,payer,provider,model,value_id,value_text
          ON CONFLICT(workspace_id,account_id,axis,monthly,start,class_id,priced,payer,provider,model,value_id,value_text) DO UPDATE
            SET recorded_at=greatest(r.recorded_at,excluded.recorded_at),@MSET(r)@,
              charged_micros=r.charged_micros+excluded.charged_micros,debits=r.debits+excluded.debits
          RETURNING r.ctid AS row_id,r.*)
      SELECT array_agg(e.row_id) INTO emptied FROM applied e WHERE @MISZERO(e)@ AND e.charged_micros=0 AND e.debits=0;
      IF emptied IS NOT NULL THEN
        WITH deleted AS(DELETE FROM opengeni_private.insights_usage_axis_rollups r
            WHERE r.ctid=ANY(emptied) AND @MISZERO(r)@ AND r.charged_micros=0 AND r.debits=0
            RETURNING r.axis,r.monthly,r.start,r.class_id,r.priced,r.payer,r.provider,r.model,r.value_id,r.value_text,r.recorded_at)
        SELECT array_agg(ROW(a,w,x.axis,true,x.start,x.class_id,x.priced,x.payer,x.provider,x.model,x.value_id,x.value_text,
            x.recorded_at,@MZERO()@,0::bigint,0::bigint)::opengeni_private.insights_usage_axis_rollups) INTO gone
        FROM(SELECT d.axis,@MONTH(d.start)@ AS start,d.class_id,d.priced,d.payer,d.provider,d.model,d.value_id,d.value_text,
            max(d.recorded_at) AS recorded_at
          FROM deleted d WHERE NOT d.monthly AND d.recorded_at IS NOT NULL GROUP BY 1,2,3,4,5,6,7,8,9) x;
      END IF;
      IF gone IS NOT NULL THEN
        -- Each month finds its row by the table's key (a lateral) and is
        -- updated by row id alone, as the settle's month rows are.
        found:=ARRAY(SELECT x.ctid FROM unnest(gone) m
          CROSS JOIN LATERAL(SELECT r.ctid FROM opengeni_private.insights_usage_axis_rollups r
            WHERE r.workspace_id=w AND r.account_id=a AND r.axis=m.axis AND r.monthly AND r.start=m.start AND r.class_id=m.class_id
              AND r.priced=m.priced AND r.payer=m.payer AND r.provider IS NOT DISTINCT FROM m.provider
              AND r.model IS NOT DISTINCT FROM m.model AND r.value_id IS NOT DISTINCT FROM m.value_id
              AND r.value_text IS NOT DISTINCT FROM m.value_text AND r.recorded_at<=m.recorded_at OFFSET 0) x);
        UPDATE opengeni_private.insights_usage_axis_rollups r SET recorded_at=(
            SELECT max(d.recorded_at) FROM opengeni_private.insights_usage_axis_rollups d
            WHERE d.account_id=a AND d.workspace_id=w AND d.axis=r.axis AND NOT d.monthly AND d.class_id=r.class_id
              AND d.start>=r.start AND d.start<@NEXTMONTH(r.start)@ AND d.priced=r.priced AND d.payer=r.payer
              AND d.provider IS NOT DISTINCT FROM r.provider AND d.model IS NOT DISTINCT FROM r.model
              AND d.value_id IS NOT DISTINCT FROM r.value_id AND d.value_text IS NOT DISTINCT FROM r.value_text)
        WHERE r.ctid=ANY(found) AND r.monthly;
      END IF;
    END
    $fn$;
$create$::text);

  -- Adds day rollup deltas of one workspace to the day rollups (and a
  -- missing scope row, ready) and, per class and grouping value, to the
  -- axis rollups. Folds and steps only, under the scope's fold lock.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_apply_levels(a uuid, w uuid,
    deltas opengeni_private.insights_usage_day_rollups[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
    BEGIN
      @OWNER_CHECK@
      IF deltas IS NULL OR cardinality(deltas)=0 THEN RETURN; END IF;
      IF EXISTS(SELECT 1 FROM unnest(deltas) d WHERE d.account_id<>a OR d.workspace_id IS DISTINCT FROM w) THEN
        RAISE EXCEPTION 'Insights day rollups take one workspace''s deltas at a time' USING ERRCODE='22023'; END IF;
      PERFORM opengeni_insights_internal.insights_usage_classify(a,w,ARRAY(SELECT DISTINCT g.dim_id FROM unnest(deltas) g));
      PERFORM opengeni_insights_internal.insights_usage_day_apply(deltas);
      PERFORM opengeni_insights_internal.insights_usage_axis_apply(a,w,ARRAY(
        SELECT ROW(a,w,x.axis,false,x.day,x.class_id,x.priced,x.payer,x.provider,x.model,x.value_id,x.value_text,
            max(x.recorded_at),@MSUM(x)@,sum(x.charged_micros)::bigint,sum(x.debits)::bigint)::opengeni_private.insights_usage_axis_rollups
        FROM(SELECT @AXES(g)@ FROM unnest(deltas) g JOIN opengeni_private.insights_usage_dims k ON k.id=g.dim_id
          CROSS JOIN @AXISN()@) x
        GROUP BY x.axis,x.day,x.class_id,x.priced,x.payer,x.provider,x.model,x.value_id,x.value_text));
    END
    $fn$;
$create$::text);

  -- Adds root rank deltas of one workspace (ranking amounts per day, root
  -- chat, class and payer); rows left empty are deleted. Folds and steps
  -- only, under the scope's fold lock.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_rank_apply(a uuid, w uuid,
    deltas opengeni_private.insights_usage_root_ranks[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
    DECLARE emptied tid[];
    BEGIN
      @OWNER_CHECK@
      IF deltas IS NULL OR cardinality(deltas)=0 THEN RETURN; END IF;
      WITH delta AS(
          SELECT a AS account_id,w AS workspace_id,g.day,g.root_session_id,g.class_id,g.priced,g.payer,
            sum(g.calls)::bigint AS calls,sum(g."listMicros")::bigint AS "listMicros",
            sum(g.charged_micros)::bigint AS charged_micros,sum(g.debits)::bigint AS debits
          FROM unnest(deltas) g
          WHERE g.root_session_id IS NOT NULL
          GROUP BY g.day,g.root_session_id,g.class_id,g.priced,g.payer
          HAVING sum(g.calls)<>0 OR sum(g."listMicros")<>0 OR sum(g.charged_micros)<>0 OR sum(g.debits)<>0),
        applied AS(
          INSERT INTO opengeni_private.insights_usage_root_ranks AS r
          SELECT * FROM delta ORDER BY day,root_session_id,class_id,priced,payer
          ON CONFLICT(workspace_id,account_id,day,root_session_id,class_id,priced,payer) DO UPDATE
            SET calls=r.calls+excluded.calls,"listMicros"=r."listMicros"+excluded."listMicros",
              charged_micros=r.charged_micros+excluded.charged_micros,debits=r.debits+excluded.debits
          RETURNING r.ctid AS row_id,r.*)
      SELECT array_agg(e.row_id) INTO emptied FROM applied e
      WHERE e.calls=0 AND e."listMicros"=0 AND e.charged_micros=0 AND e.debits=0;
      IF emptied IS NOT NULL THEN
        DELETE FROM opengeni_private.insights_usage_root_ranks r
        WHERE r.ctid=ANY(emptied) AND r.calls=0 AND r."listMicros"=0 AND r.charged_micros=0 AND r.debits=0;
      END IF;
    END
    $fn$;
$create$::text);

  -- Adds root rollup deltas of one workspace to the root rollups of its
  -- built large trees (the deltas of other roots are not kept); rows left
  -- empty are deleted. Folds and steps only, under the scope's fold lock.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_root_apply(a uuid, w uuid,
    deltas opengeni_private.insights_usage_root_rollups[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
    DECLARE emptied tid[];
    BEGIN
      @OWNER_CHECK@
      IF deltas IS NULL OR cardinality(deltas)=0 THEN RETURN; END IF;
      WITH delta AS(
          SELECT a AS account_id,w AS workspace_id,d.root_session_id,d.day,d.dim_id,d.provider,d.model,d.payer,d.scheduled_task_id,
            max(d.recorded_at) AS recorded_at,@MSUMAS(d)@,sum(d.charged_micros)::bigint AS charged_micros,sum(d.debits)::bigint AS debits
          FROM unnest(deltas) d
          WHERE d.root_session_id IN(SELECT t.root_session_id FROM opengeni_private.insights_usage_root_trees t
            WHERE t.workspace_id=w AND t.account_id=a AND t.built)
          GROUP BY d.root_session_id,d.day,d.dim_id,d.provider,d.model,d.payer,d.scheduled_task_id
          HAVING NOT(@MSUMZERO(d)@ AND sum(d.charged_micros)=0 AND sum(d.debits)=0) OR max(d.recorded_at) IS NOT NULL),
        applied AS(
          INSERT INTO opengeni_private.insights_usage_root_rollups AS r
          SELECT * FROM delta ORDER BY root_session_id,day,dim_id,provider,model,payer,scheduled_task_id
          ON CONFLICT(workspace_id,account_id,root_session_id,day,dim_id,provider,model,payer,scheduled_task_id) DO UPDATE
            SET recorded_at=greatest(r.recorded_at,excluded.recorded_at),@MSET(r)@,
              charged_micros=r.charged_micros+excluded.charged_micros,debits=r.debits+excluded.debits
          RETURNING r.ctid AS row_id,r.*)
      SELECT array_agg(e.row_id) INTO emptied FROM applied e WHERE @MISZERO(e)@ AND e.charged_micros=0 AND e.debits=0;
      IF emptied IS NOT NULL THEN
        DELETE FROM opengeni_private.insights_usage_root_rollups r
        WHERE r.ctid=ANY(emptied) AND @MISZERO(r)@ AND r.charged_micros=0 AND r.debits=0;
      END IF;
    END
    $fn$;
$create$::text);

  -- Adds deltas per recorded root chat of one workspace to every level: the
  -- day and axis rollups, the root ranks and the root rollups of the large
  -- trees; to the day rollups only when the scope keeps no levels. Folds
  -- and steps only, under the scope's fold lock.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_apply_rooted(a uuid, w uuid,
    deltas opengeni_private.insights_usage_root_rollups[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
    BEGIN
      @OWNER_CHECK@
      IF deltas IS NULL OR cardinality(deltas)=0 THEN RETURN; END IF;
      IF EXISTS(SELECT 1 FROM unnest(deltas) d WHERE d.account_id<>a OR d.workspace_id IS DISTINCT FROM w) THEN
        RAISE EXCEPTION 'Insights root rollups take one workspace''s deltas at a time' USING ERRCODE='22023'; END IF;
      IF NOT opengeni_insights_internal.insights_usage_day_levels(a,w) THEN
        PERFORM opengeni_insights_internal.insights_usage_day_apply(ARRAY(
          SELECT ROW(a,w,d.day,d.dim_id,d.provider,d.model,d.payer,d.scheduled_task_id,d.recorded_at,@MCOLS(d)@,
            d.charged_micros,d.debits)::opengeni_private.insights_usage_day_rollups FROM unnest(deltas) d));
        RETURN;
      END IF;
      PERFORM opengeni_insights_internal.insights_usage_day_apply_levels(a,w,ARRAY(
        SELECT ROW(a,w,d.day,d.dim_id,d.provider,d.model,d.payer,d.scheduled_task_id,d.recorded_at,@MCOLS(d)@,
          d.charged_micros,d.debits)::opengeni_private.insights_usage_day_rollups FROM unnest(deltas) d));
      PERFORM opengeni_insights_internal.insights_usage_rank_apply(a,w,ARRAY(
        SELECT ROW(a,w,d.day,d.root_session_id,k.class_id,d.provider IS NOT NULL,d.payer,d.calls,d."listMicros",
          d.charged_micros,d.debits)::opengeni_private.insights_usage_root_ranks
        FROM unnest(deltas) d JOIN opengeni_private.insights_usage_dims k ON k.id=d.dim_id WHERE d.root_session_id IS NOT NULL));
      PERFORM opengeni_insights_internal.insights_usage_root_apply(a,w,deltas);
    END
    $fn$;
$create$::text);

  -- Marks the given root chats of one workspace whose recorded trees reach
  -- @TREE@ chats as large (not built yet), when the scope keeps the levels.
  -- Folds and steps only, under the scope's fold lock.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_root_trees_grow(a uuid, w uuid, roots uuid[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
    BEGIN
      @OWNER_CHECK@
      IF roots IS NULL OR cardinality(roots)=0 THEN RETURN; END IF;
      IF NOT opengeni_insights_internal.insights_usage_day_levels(a,w) THEN RETURN; END IF;
      INSERT INTO opengeni_private.insights_usage_root_trees(account_id,workspace_id,root_session_id,built)
      SELECT a,w,r.id,false FROM(SELECT DISTINCT u.id FROM unnest(roots) u(id) WHERE u.id IS NOT NULL) r
      WHERE NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_root_trees t
          WHERE t.workspace_id=w AND t.account_id=a AND t.root_session_id=r.id)
        AND(SELECT count(*) FROM(SELECT 1 FROM opengeni_private.insights_usage_chat_dims c
          WHERE c.account_id=a AND c.workspace_id=w AND c.root_session_id=r.id LIMIT @TREE@) x)>=@TREE@
      ORDER BY r.id
      ON CONFLICT(workspace_id,account_id,root_session_id) DO NOTHING;
    END
    $fn$;
$create$::text);

  -- Builds the root rollups of the workspace's large trees marked since
  -- the last build, from their recorded chats' folded amounts. Called where
  -- every taken queue row is applied (the end of a fold or backfill step),
  -- so the folded amounts are exactly what the other levels hold.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_root_trees_build(a uuid, w uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
    DECLARE marked uuid[];
    BEGIN
      @OWNER_CHECK@
      marked:=ARRAY(SELECT t.root_session_id FROM opengeni_private.insights_usage_root_trees t
        WHERE t.workspace_id=w AND t.account_id=a AND NOT t.built ORDER BY 1);
      IF cardinality(marked)=0 THEN RETURN; END IF;
      UPDATE opengeni_private.insights_usage_root_trees t SET built=true
      WHERE t.workspace_id=w AND t.account_id=a AND t.root_session_id=ANY(marked);
      PERFORM opengeni_insights_internal.insights_usage_root_apply(a,w,ARRAY(
        SELECT ROW(a,w,c.root_session_id,f.day,c.dim_id,f.provider,f.model,f.payer,f.scheduled_task_id,f.recorded_at,@MCOLS(f)@,
          f.charged_micros,f.debits)::opengeni_private.insights_usage_root_rollups
        FROM unnest(marked) m(id) CROSS JOIN LATERAL(SELECT c.session_id,c.root_session_id,c.dim_id
          FROM opengeni_private.insights_usage_chat_dims c
          WHERE c.account_id=a AND c.workspace_id=w AND c.root_session_id=m.id OFFSET 0) c
        CROSS JOIN LATERAL opengeni_insights_internal.insights_usage_day_chat_folded(a,w,c.session_id,'-infinity','infinity') f));
    END
    $fn$;
$create$::text);

  -- As 1977's, with each attribute set's key computed once, and a tree that
  -- reaches the threshold marked large.
  bodies := bodies || ($create$
CREATE OR REPLACE FUNCTION opengeni_insights_internal.insights_usage_chat_dims_ensure(a uuid, w uuid, ids uuid[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
    DECLARE missing opengeni_private.insights_usage_chat_attrs[];
    BEGIN
      @OWNER_CHECK@
      missing:=ARRAY(SELECT t FROM opengeni_insights_internal.insights_usage_chat_attrs_of(a,w,ARRAY(
          SELECT x.id FROM unnest(ids) x(id) WHERE x.id IS NOT NULL
          EXCEPT SELECT c.session_id FROM opengeni_insights_internal.insights_usage_chat_sets_of(a,w,ids) c)) t);
      IF cardinality(missing)=0 THEN RETURN; END IF;
      -- Each chat's key computed once, in one pass over the chats (an array
      -- read by subscript would walk it from the start for every chat).
      WITH keyed AS MATERIALIZED(
          SELECT t.*,opengeni_insights_internal.insights_usage_dim_key(ROW(t.*)::opengeni_private.insights_usage_chat_attrs) AS key
          FROM unnest(missing) t),
        sets AS(
          INSERT INTO opengeni_private.insights_usage_dims(account_id,workspace_id,attrs_key,@ATTRNAMES()@)
          SELECT DISTINCT ON(k.key) a,w,k.key,@ATTRS(k)@ FROM keyed k ORDER BY k.key
          ON CONFLICT(account_id,workspace_id,attrs_key) DO NOTHING
          RETURNING id,attrs_key)
      INSERT INTO opengeni_private.insights_usage_chat_dims(account_id,workspace_id,session_id,root_session_id,dim_id)
      SELECT a,w,k.session_id,k.root_session_id,coalesce(s.id,d.id) FROM keyed k
      LEFT JOIN sets s ON s.attrs_key=k.key
      LEFT JOIN LATERAL(SELECT d.id FROM opengeni_private.insights_usage_dims d
        WHERE s.id IS NULL AND d.account_id=a AND d.workspace_id=w AND d.attrs_key=k.key OFFSET 0) d ON true
      ORDER BY k.session_id;
      PERFORM opengeni_insights_internal.insights_usage_root_trees_grow(a,w,ARRAY(
        SELECT DISTINCT t.root_session_id FROM unnest(missing) t WHERE t.root_session_id IS DISTINCT FROM t.session_id));
    END
    $fn$;
$create$::text);

  -- Charge rollup deltas of one scope: a workspace's go to every level
  -- under each chat's recorded root and set; the account's debits without a
  -- workspace to its day rollups, as before. The chats' sets are looked up
  -- in one statement (insights_usage_chat_sets_of), whatever the chat sets'
  -- statistics.
  bodies := bodies || ($create$
CREATE OR REPLACE FUNCTION opengeni_insights_internal.insights_usage_day_charges(deltas opengeni_private.insights_usage_charge_rollups[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
    DECLARE a uuid;w uuid;absent bigint;
    BEGIN
      @OWNER_CHECK@
      IF deltas IS NULL OR cardinality(deltas)=0 THEN RETURN; END IF;
      a:=deltas[1].account_id;
      w:=deltas[1].workspace_id;
      IF EXISTS(SELECT 1 FROM unnest(deltas) d WHERE d.account_id<>a OR d.workspace_id IS DISTINCT FROM w) THEN
        RAISE EXCEPTION 'Insights day rollups take one scope''s charges at a time' USING ERRCODE='22023'; END IF;
      IF w IS NULL THEN
        PERFORM opengeni_insights_internal.insights_usage_day_apply(ARRAY(
          SELECT ROW(a,NULL::uuid,@DAY(d.hour)@,NULL::bigint,d.provider,d.model,'opengeni_credits',d.scheduled_task_id,NULL::timestamptz,
            @MZERO()@,d.charged_micros,d.debits)::opengeni_private.insights_usage_day_rollups FROM unnest(deltas) d));
        RETURN;
      END IF;
      PERFORM opengeni_insights_internal.insights_usage_chat_dims_ensure(a,w,ARRAY(SELECT d.session_id FROM unnest(deltas) d));
      absent:=opengeni_insights_internal.insights_usage_absent_dim(a,w);
      PERFORM opengeni_insights_internal.insights_usage_day_apply_rooted(a,w,ARRAY(
        SELECT ROW(a,w,c.root_session_id,@DAY(d.hour)@,coalesce(c.dim_id,absent),d.provider,d.model,'opengeni_credits',
          d.scheduled_task_id,NULL::timestamptz,@MZERO()@,d.charged_micros,d.debits)::opengeni_private.insights_usage_root_rollups
        FROM unnest(deltas) d LEFT JOIN opengeni_insights_internal.insights_usage_chat_sets_of(a,w,ARRAY(
          SELECT DISTINCT d.session_id FROM unnest(deltas) d WHERE d.session_id IS NOT NULL)) c ON c.session_id=d.session_id));
    END
    $fn$;
$create$::text);

  -- Folds at most max_rows queued call deltas of one workspace into every
  -- level under each chat's recorded root and set (summed per chat and day
  -- first, so each chat is looked up once). The rows are deleted and read in
  -- one statement. A chat whose move (or its recorded root's) is still
  -- queued adds no recording time: its recorded set may no longer be how a
  -- viewer sees it, and its move adds the time under its current one. A
  -- ready scope without the levels that has grown large enough gets them
  -- (it stays ready, and its levels alone are backfilled). Then builds the
  -- root rollups of trees marked large. Returns the rows folded.
  bodies := bodies || ($create$
CREATE OR REPLACE FUNCTION opengeni_insights_internal.insights_usage_day_calls_fold(a uuid, w uuid, max_rows integer) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
    DECLARE bound bigint;n integer;taken opengeni_private.insights_usage_call_deltas[];absent bigint;stale uuid[];
      t bigint;seen bigint;
    BEGIN
      @OWNER_CHECK@
      SELECT max(q.id) INTO bound FROM(SELECT x.id FROM opengeni_private.insights_usage_call_deltas x
        WHERE x.account_id=a AND x.workspace_id=w AND(x.account_id,x.workspace_id,x.id)>=(a,w,0)
          AND(x.account_id,x.workspace_id,x.id)<=(a,w,@MAXID@)
        ORDER BY x.account_id,x.workspace_id,x.id LIMIT greatest(max_rows,1)) q;
      IF bound IS NULL THEN
        PERFORM opengeni_insights_internal.insights_usage_root_trees_build(a,w);
        RETURN 0;
      END IF;
      WITH done AS(DELETE FROM opengeni_private.insights_usage_call_deltas x
          WHERE x.account_id=a AND x.workspace_id=w AND(x.account_id,x.workspace_id,x.id)>=(a,w,0)
            AND(x.account_id,x.workspace_id,x.id)<=(a,w,bound) RETURNING x.*)
      SELECT count(*),coalesce(array_agg(d),'{}') INTO n,taken FROM done d;
      PERFORM opengeni_insights_internal.insights_usage_chat_dims_ensure(a,w,ARRAY(SELECT t.session_id FROM unnest(taken) t));
      absent:=opengeni_insights_internal.insights_usage_absent_dim(a,w);
      stale:=ARRAY(SELECT DISTINCT x.session_id FROM opengeni_private.insights_usage_attr_changes x
        WHERE x.account_id=a AND x.workspace_id=w AND(x.account_id,x.workspace_id,x.id)>=(a,w,0)
          AND(x.account_id,x.workspace_id,x.id)<=(a,w,@MAXID@));
      PERFORM opengeni_insights_internal.insights_usage_day_apply_rooted(a,w,ARRAY(
        SELECT ROW(a,w,c.root_session_id,t.day,coalesce(c.dim_id,absent),t.provider,t.model,t.payer,t.scheduled_task_id,
          CASE WHEN q.session_id IS NULL AND r.session_id IS NULL THEN t.recorded_at END,@MCOLS(t)@,0::bigint,0::bigint)
          ::opengeni_private.insights_usage_root_rollups
        FROM(SELECT t.session_id,@DAY(t.hour)@ AS day,t.provider,t.model,t.payer,t.scheduled_task_id,max(t.recorded_at) AS recorded_at,
            @MSUMAS(t)@ FROM unnest(taken) t GROUP BY t.session_id,2,t.provider,t.model,t.payer,t.scheduled_task_id) t
        LEFT JOIN opengeni_insights_internal.insights_usage_chat_sets_of(a,w,ARRAY(
          SELECT DISTINCT t.session_id FROM unnest(taken) t WHERE t.session_id IS NOT NULL)) c ON c.session_id=t.session_id
        LEFT JOIN(SELECT DISTINCT u.id AS session_id FROM unnest(stale) u(id)) q ON q.session_id=t.session_id
        LEFT JOIN(SELECT DISTINCT u.id AS session_id FROM unnest(stale) u(id)) r ON r.session_id=c.root_session_id));
      -- A ready scope without the levels: the calls added since its last
      -- count bound its new hourly rows, so it counts them again only once
      -- that bound could reach the threshold.
      IF n>0 THEN
        UPDATE opengeni_private.insights_usage_day_rollup_scopes s SET level_hours=s.level_hours+n
          WHERE s.account_id=a AND s.workspace_id=w AND s.ready AND NOT s.levels
          RETURNING s.level_hours INTO seen;
        IF FOUND THEN
          t:=opengeni_insights_internal.insights_usage_level_threshold();
          IF seen IS NULL OR seen>=t THEN
            SELECT count(*) INTO seen FROM(SELECT 1 FROM opengeni_private.insights_usage_hourly_rollups h
              WHERE h.account_id=a AND h.workspace_id=w LIMIT greatest(t,1)) x;
            IF seen>=t THEN
              -- The scope stays ready and reads its day rollups while its
              -- levels alone are backfilled; its large trees are marked now
              -- and built below.
              UPDATE opengeni_private.insights_usage_day_rollup_scopes s
                SET levels=true,levels_ready=false,levels_from=NULL,level_hours=NULL
                WHERE s.account_id=a AND s.workspace_id=w;
              PERFORM opengeni_insights_internal.insights_usage_root_trees_grow(a,w,ARRAY(
                SELECT c.root_session_id FROM opengeni_private.insights_usage_chat_dims c
                WHERE c.account_id=a AND c.workspace_id=w AND c.root_session_id IS NOT NULL
                GROUP BY c.root_session_id HAVING count(*)>=@TREE@));
            ELSE
              UPDATE opengeni_private.insights_usage_day_rollup_scopes s SET level_hours=seen
                WHERE s.account_id=a AND s.workspace_id=w;
            END IF;
          END IF;
        END IF;
      END IF;
      PERFORM opengeni_insights_internal.insights_usage_root_trees_build(a,w);
      RETURN n;
    END
    $fn$;
$create$::text);

  -- One backfill step of one scope, as 1977's. A workspace's first step
  -- decides whether the scope keeps the levels (a scope that has them keeps
  -- them). Each level gets the difference between the step's amounts and
  -- its own rows of those days, so a level a previous release's fold did
  -- not write is made whole too. The chats' sets are looked up in one
  -- statement (insights_usage_chat_sets_of), so a step reads the chat sets
  -- once even when their statistics predate the workspace's rows, as they
  -- do right after this migration empties them. A
  -- chat whose move (or its recorded root's) is queued adds no recording
  -- time, as in a fold. A ready scope whose levels are not whole yet steps
  -- through its levels alone (from levels_from back), while its folds and
  -- reads carry on with the day rollups.
  bodies := bodies || ($create$
CREATE OR REPLACE FUNCTION opengeni_insights_internal.insights_usage_day_backfill_step(a uuid, w uuid, max_rows integer)
    RETURNS timestamp with time zone
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
    DECLARE
      wk uuid:=coalesce(w,@NIL@);
      done_from timestamp with time zone;
      hi timestamp with time zone;
      lo timestamp with time zone;
      top timestamp with time zone;
      nth timestamp with time zone;
      absent bigint;
      lv boolean;
      only_levels boolean;
      levels_done_from timestamp with time zone;
      deltas opengeni_private.insights_usage_day_rollups[];
      target opengeni_private.insights_usage_root_rollups[];
    BEGIN
      @OWNER_CHECK@
      IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Insights day rollups fold in read committed only' USING ERRCODE='25001'; END IF;
      LOCK TABLE @SCHEMA@.model_call_facts, @SCHEMA@.credit_ledger_entries, @SCHEMA@.sessions,
        opengeni_private.insights_usage_hourly_rollups IN ACCESS SHARE MODE;
      IF NOT pg_try_advisory_xact_lock(opengeni_insights_internal.insights_usage_charge_fold_lock(a,wk)) THEN RETURN NULL; END IF;
      SELECT s.ready,s.backfilled_from,s.levels_from INTO only_levels,done_from,levels_done_from
        FROM opengeni_private.insights_usage_day_rollup_scopes s
        WHERE s.account_id=a AND s.workspace_id IS NOT DISTINCT FROM w AND(NOT s.ready OR(s.levels AND NOT s.levels_ready));
      IF NOT FOUND THEN RETURN NULL; END IF;
      IF only_levels THEN
        IF w IS NULL THEN RETURN NULL; END IF;
        done_from:=levels_done_from;
      END IF;
      PERFORM 1 FROM @SCHEMA@.managed_accounts WHERE id=a FOR KEY SHARE;
      IF NOT FOUND THEN RETURN NULL; END IF;
      IF w IS NOT NULL THEN
        PERFORM 1 FROM @SCHEMA@.workspaces WHERE id=w AND account_id=a FOR KEY SHARE;
        IF NOT FOUND THEN RETURN NULL; END IF;
        IF done_from IS NULL AND NOT only_levels THEN
          UPDATE opengeni_private.insights_usage_day_rollup_scopes s SET levels=true
          WHERE s.account_id=a AND s.workspace_id=w AND NOT s.levels AND opengeni_insights_internal.insights_usage_level_due(a,w);
        END IF;
        lv:=opengeni_insights_internal.insights_usage_day_levels(a,w);
        -- A backfill's first step marks the large trees among the chat
        -- sets that already exist (folds create them before a scope is
        -- ready, as at the release that grants these folds); the chat sets
        -- it creates itself mark their trees as they are made. The trees
        -- are built at the end of the step.
        IF done_from IS NULL AND lv THEN
          PERFORM opengeni_insights_internal.insights_usage_root_trees_grow(a,w,ARRAY(
            SELECT c.root_session_id FROM opengeni_private.insights_usage_chat_dims c
            WHERE c.account_id=a AND c.workspace_id=w AND c.root_session_id IS NOT NULL
            GROUP BY c.root_session_id HAVING count(*)>=@TREE@));
        END IF;
      END IF;
      hi:=coalesce(done_from,'infinity');
      IF w IS NULL THEN
        top:=greatest((SELECT max(d.hour) FROM opengeni_private.insights_usage_charge_rollups d
            WHERE d.account_id=a AND d.workspace_id IS NULL AND d.hour<hi),
          (SELECT max(r.day) FROM opengeni_private.insights_usage_day_rollups r WHERE r.account_id=a AND r.workspace_id IS NULL AND r.day<hi));
        lo:=@DAY(top)@-interval '144 hours';
        IF top IS NULL OR(NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_charge_rollups d
              WHERE d.account_id=a AND d.workspace_id IS NULL AND d.hour<lo)
            AND NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_day_rollups r
              WHERE r.account_id=a AND r.workspace_id IS NULL AND r.day<lo)) THEN
          lo:='-infinity';
        END IF;
        deltas:=ARRAY(
          SELECT ROW(a,NULL::uuid,x.day,NULL::bigint,x.provider,x.model,'opengeni_credits',x.scheduled_task_id,NULL::timestamptz,
            @MZERO()@,sum(x.charged_micros)::bigint,sum(x.debits)::bigint)::opengeni_private.insights_usage_day_rollups
          FROM(SELECT @DAY(d.hour)@ AS day,d.provider,d.model,d.scheduled_task_id,d.charged_micros,d.debits
              FROM opengeni_private.insights_usage_charge_rollups d
              WHERE d.account_id=a AND d.workspace_id IS NULL AND d.hour>=lo AND d.hour<hi
            UNION ALL SELECT r.day,r.provider,r.model,r.scheduled_task_id,-r.charged_micros,-r.debits
              FROM opengeni_private.insights_usage_day_rollups r
              WHERE r.account_id=a AND r.workspace_id IS NULL AND r.day>=lo AND r.day<hi) x
          GROUP BY x.day,x.provider,x.model,x.scheduled_task_id
          HAVING sum(x.charged_micros)<>0 OR sum(x.debits)<>0);
        PERFORM opengeni_insights_internal.insights_usage_day_apply(deltas);
      ELSE
        top:=greatest((SELECT max(c.hour) FROM opengeni_private.insights_usage_hourly_rollups c
            WHERE c.account_id=a AND c.workspace_id=w AND c.hour<hi),
          (SELECT max(d.hour) FROM opengeni_private.insights_usage_charge_rollups d
            WHERE d.account_id=a AND d.workspace_id=w AND d.hour<hi),
          (SELECT max(r.day) FROM opengeni_private.insights_usage_day_rollups r WHERE r.account_id=a AND r.workspace_id=w AND r.day<hi));
        lo:=@DAY(top)@-interval '144 hours';
        nth:=(SELECT c.hour FROM opengeni_private.insights_usage_hourly_rollups c
          WHERE c.account_id=a AND c.workspace_id=w AND c.hour<hi AND c.hour>=lo
          ORDER BY c.hour DESC OFFSET greatest(max_rows,1)-1 LIMIT 1);
        lo:=greatest(lo,@DAY(nth)@);
        IF top IS NULL OR(NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_hourly_rollups c
              WHERE c.account_id=a AND c.workspace_id=w AND c.hour<lo)
            AND NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_charge_rollups d
              WHERE d.account_id=a AND d.workspace_id=w AND d.hour<lo)
            AND NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_day_rollups r
              WHERE r.account_id=a AND r.workspace_id=w AND r.day<lo)) THEN
          lo:='-infinity';
        END IF;
        PERFORM opengeni_insights_internal.insights_usage_chat_dims_ensure(a,w,ARRAY(
          SELECT c.session_id FROM opengeni_private.insights_usage_hourly_rollups c
            WHERE c.account_id=a AND c.workspace_id=w AND c.hour>=lo AND c.hour<hi
          UNION SELECT d.session_id FROM opengeni_private.insights_usage_charge_rollups d
            WHERE d.account_id=a AND d.workspace_id=w AND d.hour>=lo AND d.hour<hi
          UNION SELECT q.session_id FROM opengeni_private.insights_usage_call_deltas q
            WHERE q.account_id=a AND q.workspace_id=w AND(q.account_id,q.workspace_id,q.id)>=(a,w,0) AND q.hour>=lo AND q.hour<hi));
        absent:=opengeni_insights_internal.insights_usage_absent_dim(a,w);
        -- The workspace's amounts in [lo,hi) per day, recorded root chat and
        -- set, from one snapshot (this statement's); the chats' sets in one
        -- lookup (the chat sets may have no statistics of them yet).
        target:=ARRAY(
          WITH src AS MATERIALIZED(
              SELECT u.day,u.session_id,u.provider,u.model,u.payer,u.scheduled_task_id,max(u.recorded_at) AS recorded_at,
                @MSUMAS(u)@,sum(u.charged_micros)::bigint AS charged_micros,sum(u.debits)::bigint AS debits
              FROM(SELECT @DAY(c.hour)@ AS day,c.session_id,c.provider,c.model,c.payer,c.scheduled_task_id,c.recorded_at,
                    @MCOLS(c)@,0::bigint AS charged_micros,0::bigint AS debits
                  FROM opengeni_private.insights_usage_hourly_rollups c
                  WHERE c.account_id=a AND c.workspace_id=w AND c.hour>=lo AND c.hour<hi
                UNION ALL SELECT @DAY(q.hour)@,q.session_id,q.provider,q.model,q.payer,q.scheduled_task_id,NULL,@MNEG(q)@,0,0
                  FROM opengeni_private.insights_usage_call_deltas q
                  WHERE q.account_id=a AND q.workspace_id=w AND(q.account_id,q.workspace_id,q.id)>=(a,w,0) AND q.hour>=lo AND q.hour<hi
                UNION ALL SELECT @DAY(d.hour)@,d.session_id,d.provider,d.model,'opengeni_credits',d.scheduled_task_id,NULL,
                    @MZERO()@,d.charged_micros,d.debits
                  FROM opengeni_private.insights_usage_charge_rollups d
                  WHERE d.account_id=a AND d.workspace_id=w AND d.hour>=lo AND d.hour<hi) u
              GROUP BY 1,2,3,4,5,6),
            chats AS MATERIALIZED(
              SELECT s.session_id,c.root_session_id,c.dim_id FROM(SELECT DISTINCT s.session_id FROM src s) s
              LEFT JOIN opengeni_insights_internal.insights_usage_chat_sets_of(a,w,ARRAY(
                SELECT DISTINCT s.session_id FROM src s WHERE s.session_id IS NOT NULL)) c ON c.session_id=s.session_id),
            stale AS MATERIALIZED(
              SELECT DISTINCT x.session_id FROM opengeni_private.insights_usage_attr_changes x
              WHERE x.account_id=a AND x.workspace_id=w AND(x.account_id,x.workspace_id,x.id)>=(a,w,0)
                AND(x.account_id,x.workspace_id,x.id)<=(a,w,@MAXID@))
          SELECT ROW(a,w,c.root_session_id,s.day,coalesce(c.dim_id,absent),s.provider,s.model,s.payer,s.scheduled_task_id,
              CASE WHEN q.session_id IS NULL AND r.session_id IS NULL THEN s.recorded_at END,@MCOLS(s)@,s.charged_micros,s.debits)
              ::opengeni_private.insights_usage_root_rollups
          FROM src s JOIN chats c ON coalesce(c.session_id,@NIL@)=coalesce(s.session_id,@NIL@)
          LEFT JOIN stale q ON q.session_id=s.session_id LEFT JOIN stale r ON r.session_id=c.root_session_id);
        IF lv THEN
          PERFORM opengeni_insights_internal.insights_usage_classify(a,w,ARRAY(SELECT DISTINCT t.dim_id FROM unnest(target) t));
        END IF;
        -- Each level gets the difference between these amounts and its own
        -- rows of [lo,hi) (folds may have added some already). A ready
        -- scope's day rollups are whole already.
        IF NOT only_levels THEN
        PERFORM opengeni_insights_internal.insights_usage_day_apply(ARRAY(
          SELECT ROW(a,w,x.day,x.dim_id,x.provider,x.model,x.payer,x.scheduled_task_id,max(x.recorded_at),@MSUM(x)@,
              sum(x.charged_micros)::bigint,sum(x.debits)::bigint)::opengeni_private.insights_usage_day_rollups
          FROM(SELECT t.day,t.dim_id,t.provider,t.model,t.payer,t.scheduled_task_id,t.recorded_at,NULL::timestamptz AS held,
                @MCOLS(t)@,t.charged_micros,t.debits FROM unnest(target) t
            UNION ALL SELECT r.day,r.dim_id,r.provider,r.model,r.payer,r.scheduled_task_id,NULL,r.recorded_at,@MNEG(r)@,
                -r.charged_micros,-r.debits
              FROM opengeni_private.insights_usage_day_rollups r WHERE r.account_id=a AND r.workspace_id=w AND r.day>=lo AND r.day<hi) x
          GROUP BY x.day,x.dim_id,x.provider,x.model,x.payer,x.scheduled_task_id
          HAVING NOT(@MSUMZERO(x)@ AND sum(x.charged_micros)=0 AND sum(x.debits)=0)
            OR max(x.recorded_at)>coalesce(max(x.held),'-infinity')));
        END IF;
      END IF;
      IF w IS NOT NULL AND lv THEN
        PERFORM opengeni_insights_internal.insights_usage_axis_apply(a,w,ARRAY(
          SELECT ROW(a,w,x.axis,false,x.day,x.class_id,x.priced,x.payer,x.provider,x.model,x.value_id,x.value_text,
              max(x.recorded_at),@MSUM(x)@,sum(x.charged_micros)::bigint,sum(x.debits)::bigint)
              ::opengeni_private.insights_usage_axis_rollups
          FROM(SELECT @AXES(t)@,NULL::timestamptz AS held FROM unnest(target) t
              JOIN opengeni_private.insights_usage_dims k ON k.id=t.dim_id CROSS JOIN @AXISN()@
            UNION ALL SELECT r.axis,r.start,r.class_id,r.priced,r.payer,r.provider,r.model,r.value_id,r.value_text,NULL,@MNEG(r)@,
                -r.charged_micros,-r.debits,r.recorded_at
              FROM opengeni_private.insights_usage_axis_rollups r
              WHERE r.workspace_id=w AND r.account_id=a AND r.axis IN(0,1,2,3,4,5) AND NOT r.monthly AND r.start>=lo AND r.start<hi) x
          GROUP BY x.axis,x.day,x.class_id,x.priced,x.payer,x.provider,x.model,x.value_id,x.value_text
          HAVING NOT(@MSUMZERO(x)@ AND sum(x.charged_micros)=0 AND sum(x.debits)=0)
            OR max(x.recorded_at)>coalesce(max(x.held),'-infinity')));
        PERFORM opengeni_insights_internal.insights_usage_rank_apply(a,w,ARRAY(
          SELECT ROW(a,w,x.day,x.root,x.class_id,x.priced,x.payer,sum(x.calls)::bigint,sum(x."listMicros")::bigint,
              sum(x.charged_micros)::bigint,sum(x.debits)::bigint)::opengeni_private.insights_usage_root_ranks
          FROM(SELECT t.day,t.root_session_id AS root,k.class_id,t.provider IS NOT NULL AS priced,t.payer,t.calls,t."listMicros",
                t.charged_micros,t.debits
              FROM unnest(target) t JOIN opengeni_private.insights_usage_dims k ON k.id=t.dim_id WHERE t.root_session_id IS NOT NULL
            UNION ALL SELECT r.day,r.root_session_id,r.class_id,r.priced,r.payer,-r.calls,-r."listMicros",-r.charged_micros,-r.debits
              FROM opengeni_private.insights_usage_root_ranks r WHERE r.workspace_id=w AND r.account_id=a AND r.day>=lo AND r.day<hi) x
          GROUP BY x.day,x.root,x.class_id,x.priced,x.payer
          HAVING sum(x.calls)<>0 OR sum(x."listMicros")<>0 OR sum(x.charged_micros)<>0 OR sum(x.debits)<>0));
        PERFORM opengeni_insights_internal.insights_usage_root_apply(a,w,ARRAY(
          SELECT ROW(a,w,x.root_session_id,x.day,x.dim_id,x.provider,x.model,x.payer,x.scheduled_task_id,max(x.recorded_at),
              @MSUM(x)@,sum(x.charged_micros)::bigint,sum(x.debits)::bigint)::opengeni_private.insights_usage_root_rollups
          FROM(SELECT t.root_session_id,t.day,t.dim_id,t.provider,t.model,t.payer,t.scheduled_task_id,t.recorded_at,
                NULL::timestamptz AS held,@MCOLS(t)@,t.charged_micros,t.debits FROM unnest(target) t
              WHERE t.root_session_id IN(SELECT b.root_session_id FROM opengeni_private.insights_usage_root_trees b
                WHERE b.workspace_id=w AND b.account_id=a AND b.built)
            UNION ALL SELECT r.root_session_id,r.day,r.dim_id,r.provider,r.model,r.payer,r.scheduled_task_id,NULL,r.recorded_at,
                @MNEG(r)@,-r.charged_micros,-r.debits
              FROM opengeni_private.insights_usage_root_trees b CROSS JOIN LATERAL(SELECT r.*
                FROM opengeni_private.insights_usage_root_rollups r WHERE r.workspace_id=w AND r.account_id=a
                  AND r.root_session_id=b.root_session_id AND r.day>=lo AND r.day<hi OFFSET 0) r
              WHERE b.workspace_id=w AND b.account_id=a AND b.built) x
          GROUP BY x.root_session_id,x.day,x.dim_id,x.provider,x.model,x.payer,x.scheduled_task_id
          HAVING NOT(@MSUMZERO(x)@ AND sum(x.charged_micros)=0 AND sum(x.debits)=0)
            OR max(x.recorded_at)>coalesce(max(x.held),'-infinity')));
        PERFORM opengeni_insights_internal.insights_usage_root_trees_build(a,w);
      END IF;
      IF only_levels THEN
        UPDATE opengeni_private.insights_usage_day_rollup_scopes s SET levels_from=lo,levels_ready=(lo='-infinity')
          WHERE s.account_id=a AND s.workspace_id=w AND s.ready AND s.levels AND NOT s.levels_ready;
      ELSE
        -- A scope backfilled whole has whole levels too, if it keeps them.
        -- Its hourly row bound is dropped, so its first fold counts again.
        UPDATE opengeni_private.insights_usage_day_rollup_scopes s SET backfilled_from=lo,ready=(lo='-infinity'),
            levels_ready=(lo='-infinity' AND s.levels),levels_from=NULL,level_hours=NULL
          WHERE s.account_id=a AND s.workspace_id IS NOT DISTINCT FROM w AND NOT s.ready;
      END IF;
      IF NOT FOUND THEN RAISE EXCEPTION 'Insights day rollup scope changed during a backfill step' USING ERRCODE='40001'; END IF;
      RETURN lo;
    END
    $fn$;
$create$::text);

  -- After a move took amounts out of some rows (moved: their keys per
  -- recorded root, with the latest recording time moved), the rows whose
  -- recording time may have been the moved amounts' (no later than it) fall
  -- back to their day's start, and the month rows of those axis rows to
  -- their days' latest, so "data through" no longer shows a call that left
  -- them. Called before the move's apply, which raises a row the amounts
  -- reach (also when it is the row they left) to their recording time.
  -- Folds only, under the scope's fold lock.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_settle(a uuid, w uuid,
    moved opengeni_private.insights_usage_root_rollups[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
    DECLARE axes opengeni_private.insights_usage_axis_rollups[];found tid[];
    BEGIN
      @OWNER_CHECK@
      IF moved IS NULL OR NOT EXISTS(SELECT 1 FROM unnest(moved) m WHERE m.recorded_at IS NOT NULL) THEN RETURN; END IF;
      -- Each moved key finds its own rows by the table's key (a lateral),
      -- and they are updated by row id alone (a TID scan, as the applies
      -- delete emptied rows): no plan joins the workspace's rows against
      -- the moved keys or reads them for the workspace's key, whatever the
      -- statistics. The rows were found in this call, under the scope's
      -- fold lock, so no other writer changes them in between.
      found:=ARRAY(SELECT x.ctid FROM(SELECT m.day,m.dim_id,m.provider,m.model,m.payer,m.scheduled_task_id,max(m.recorded_at) AS mx
          FROM unnest(moved) m WHERE m.recorded_at IS NOT NULL GROUP BY 1,2,3,4,5,6) m
        CROSS JOIN LATERAL(SELECT r.ctid FROM opengeni_private.insights_usage_day_rollups r
          WHERE r.account_id=a AND r.workspace_id=w AND r.day=m.day AND r.dim_id=m.dim_id AND r.provider IS NOT DISTINCT FROM m.provider
            AND r.model IS NOT DISTINCT FROM m.model AND r.payer=m.payer AND r.scheduled_task_id IS NOT DISTINCT FROM m.scheduled_task_id
            AND r.recorded_at>r.day AND r.recorded_at<=m.mx OFFSET 0) x);
      UPDATE opengeni_private.insights_usage_day_rollups r SET recorded_at=r.day
      WHERE r.ctid=ANY(found) AND r.recorded_at>r.day;
      IF NOT opengeni_insights_internal.insights_usage_day_levels(a,w) THEN RETURN; END IF;
      found:=ARRAY(SELECT x.ctid FROM(SELECT m.root_session_id,m.day,m.dim_id,m.provider,m.model,m.payer,m.scheduled_task_id,
            max(m.recorded_at) AS mx
          FROM unnest(moved) m WHERE m.recorded_at IS NOT NULL AND m.root_session_id IS NOT NULL GROUP BY 1,2,3,4,5,6,7) m
        CROSS JOIN LATERAL(SELECT r.ctid FROM opengeni_private.insights_usage_root_rollups r
          WHERE r.workspace_id=w AND r.account_id=a AND r.root_session_id=m.root_session_id AND r.day=m.day AND r.dim_id=m.dim_id
            AND r.provider IS NOT DISTINCT FROM m.provider AND r.model IS NOT DISTINCT FROM m.model AND r.payer=m.payer
            AND r.scheduled_task_id IS NOT DISTINCT FROM m.scheduled_task_id AND r.recorded_at>r.day AND r.recorded_at<=m.mx
          OFFSET 0) x);
      UPDATE opengeni_private.insights_usage_root_rollups r SET recorded_at=r.day
      WHERE r.ctid=ANY(found) AND r.recorded_at>r.day;
      axes:=ARRAY(SELECT ROW(a,w,x.axis,false,x.day,x.class_id,x.priced,x.payer,x.provider,x.model,x.value_id,x.value_text,
          max(x.recorded_at),@MZERO()@,0::bigint,0::bigint)::opengeni_private.insights_usage_axis_rollups
        FROM(SELECT @AXES(m)@ FROM unnest(moved) m JOIN opengeni_private.insights_usage_dims k ON k.id=m.dim_id
          CROSS JOIN @AXISN()@ WHERE m.recorded_at IS NOT NULL) x
        GROUP BY x.axis,x.day,x.class_id,x.priced,x.payer,x.provider,x.model,x.value_id,x.value_text);
      found:=ARRAY(SELECT x.ctid FROM unnest(axes) m
        CROSS JOIN LATERAL(SELECT r.ctid FROM opengeni_private.insights_usage_axis_rollups r
          WHERE r.workspace_id=w AND r.account_id=a AND r.axis=m.axis AND NOT r.monthly AND r.start=m.start AND r.class_id=m.class_id
            AND r.priced=m.priced AND r.payer=m.payer AND r.provider IS NOT DISTINCT FROM m.provider
            AND r.model IS NOT DISTINCT FROM m.model AND r.value_id IS NOT DISTINCT FROM m.value_id
            AND r.value_text IS NOT DISTINCT FROM m.value_text AND r.recorded_at>r.start AND r.recorded_at<=m.recorded_at OFFSET 0) x);
      UPDATE opengeni_private.insights_usage_axis_rollups r SET recorded_at=r.start
      WHERE r.ctid=ANY(found) AND NOT r.monthly AND r.recorded_at>r.start;
      found:=ARRAY(SELECT x.ctid FROM(SELECT m.axis,@MONTH(m.start)@ AS start,m.class_id,m.priced,m.payer,m.provider,m.model,
            m.value_id,m.value_text,max(m.recorded_at) AS mx FROM unnest(axes) m GROUP BY 1,2,3,4,5,6,7,8,9) m
        CROSS JOIN LATERAL(SELECT r.ctid FROM opengeni_private.insights_usage_axis_rollups r
          WHERE r.workspace_id=w AND r.account_id=a AND r.axis=m.axis AND r.monthly AND r.start=m.start AND r.class_id=m.class_id
            AND r.priced=m.priced AND r.payer=m.payer AND r.provider IS NOT DISTINCT FROM m.provider
            AND r.model IS NOT DISTINCT FROM m.model AND r.value_id IS NOT DISTINCT FROM m.value_id
            AND r.value_text IS NOT DISTINCT FROM m.value_text AND r.recorded_at<=m.mx OFFSET 0) x);
      UPDATE opengeni_private.insights_usage_axis_rollups r SET recorded_at=(
          SELECT max(d.recorded_at) FROM opengeni_private.insights_usage_axis_rollups d
          WHERE d.account_id=a AND d.workspace_id=w AND d.axis=r.axis AND NOT d.monthly AND d.class_id=r.class_id
            AND d.start>=r.start AND d.start<@NEXTMONTH(r.start)@ AND d.priced=r.priced AND d.payer=r.payer
            AND d.provider IS NOT DISTINCT FROM r.provider AND d.model IS NOT DISTINCT FROM r.model
            AND d.value_id IS NOT DISTINCT FROM r.value_id AND d.value_text IS NOT DISTINCT FROM r.value_text)
      WHERE r.ctid=ANY(found) AND r.monthly;
    END
    $fn$;
$create$::text);

  -- Moves the chats queued in insights_usage_attr_changes (at most max_rows
  -- queue rows of one workspace) whose recorded root or set differs from
  -- their current ones, one by one (at most max_rows per call), and the
  -- trees of queued root chats per set: the root rollups of a root and set
  -- move to the set with the root's current attributes, and its chats are
  -- recorded under it, without reading the chats. A set whose chats may
  -- now be hidden (the root was deleted or became site restricted) while
  -- they could not before moves one chat at a time, since only then do
  -- their site calls count. The queue rows are deleted, and the sets move,
  -- once no chat differs. Queue rows, recorded sets and attributes are read
  -- in one statement (one snapshot). Returns the queue rows taken, or the
  -- chats moved while some still differ.
  bodies := bodies || ($create$
CREATE OR REPLACE FUNCTION opengeni_insights_internal.insights_usage_day_moves(a uuid, w uuid, max_rows integer) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $fn$
    DECLARE bound bigint;n integer;taken bigint[];differing bigint;lim integer:=greatest(max_rows,1);
      chats opengeni_private.insights_usage_day_move[];sets opengeni_private.insights_usage_day_move[];
      chat_ids uuid[];rr record;
      applied opengeni_private.insights_usage_root_rollups[];settled opengeni_private.insights_usage_root_rollups[];
    BEGIN
      @OWNER_CHECK@
      SELECT max(q.id) INTO bound FROM(SELECT x.id FROM opengeni_private.insights_usage_attr_changes x
        WHERE x.account_id=a AND x.workspace_id=w AND(x.account_id,x.workspace_id,x.id)>=(a,w,0)
          AND(x.account_id,x.workspace_id,x.id)<=(a,w,@MAXID@)
        ORDER BY x.account_id,x.workspace_id,x.id LIMIT lim) q;
      IF bound IS NULL THEN RETURN 0; END IF;
      WITH queued AS MATERIALIZED(SELECT x.id,x.session_id FROM opengeni_private.insights_usage_attr_changes x
          WHERE x.account_id=a AND x.workspace_id=w AND(x.account_id,x.workspace_id,x.id)>=(a,w,0)
            AND(x.account_id,x.workspace_id,x.id)<=(a,w,bound)),
        ids AS MATERIALIZED(SELECT DISTINCT q.session_id FROM queued q),
        own AS MATERIALIZED(SELECT c.session_id,c.root_session_id,c.dim_id
            FROM opengeni_insights_internal.insights_usage_chat_sets_of(a,w,ARRAY(SELECT i.session_id FROM ids i)) c),
        parts AS MATERIALIZED(SELECT p.* FROM opengeni_insights_internal.insights_usage_root_parts(a,w,ARRAY(SELECT i.session_id FROM ids i)) p),
        root_sets AS MATERIALIZED(SELECT DISTINCT p.id AS root,c.dim_id FROM parts p CROSS JOIN LATERAL(
            SELECT c.dim_id FROM opengeni_private.insights_usage_chat_dims c
            WHERE c.account_id=a AND c.workspace_id=w AND c.root_session_id=p.id OFFSET 0) c),
        taus AS MATERIALIZED(SELECT s.root,s.dim_id,d.attrs_key AS old_key,t.t,
            opengeni_insights_internal.insights_usage_dim_key(t.t) AS key,
            -- A set moves one chat at a time when its chats may now be
            -- hidden while they could not before, or its tree keeps no
            -- root rollups.
            (NOT @HIDEABLE(d)@ AND @TAUHIDE(d)@) OR NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_root_trees b
              WHERE b.workspace_id=w AND b.account_id=a AND b.root_session_id=s.root AND b.built) AS unsafe
          FROM root_sets s JOIN opengeni_private.insights_usage_dims d ON d.id=s.dim_id JOIN parts p ON p.id=s.root
          CROSS JOIN LATERAL(SELECT @TAU(d)@ AS t) t),
        -- The chats of the sets that move one chat at a time: one read of
        -- each such root's chats, not one per set.
        candidates AS MATERIALIZED(SELECT o.session_id,o.root_session_id,o.dim_id FROM own o
          UNION SELECT c.session_id,c.root_session_id,c.dim_id FROM(SELECT t.root,array_agg(t.dim_id) AS dims FROM taus t
              WHERE t.unsafe AND t.key<>t.old_key GROUP BY t.root) t CROSS JOIN LATERAL(
              SELECT c.session_id,c.root_session_id,c.dim_id FROM opengeni_private.insights_usage_chat_dims c
              WHERE c.account_id=a AND c.workspace_id=w AND c.root_session_id=t.root AND c.dim_id=ANY(t.dims) OFFSET 0) c),
        cur AS MATERIALIZED(SELECT t AS attrs,opengeni_insights_internal.insights_usage_dim_key(t) AS key
          FROM opengeni_insights_internal.insights_usage_chat_attrs_of(a,w,ARRAY(SELECT c.session_id FROM candidates c)) t),
        moving AS MATERIALIZED(SELECT ROW(p.session_id,p.root_session_id,p.dim_id,(c.attrs).root_session_id,c.attrs,c.key)
            ::opengeni_private.insights_usage_day_move AS m
          FROM candidates p JOIN cur c ON (c.attrs).session_id=p.session_id
          JOIN opengeni_private.insights_usage_dims d ON d.id=p.dim_id
          WHERE d.attrs_key<>c.key OR p.root_session_id IS DISTINCT FROM (c.attrs).root_session_id)
      SELECT ARRAY(SELECT q.id FROM queued q),(SELECT count(*) FROM moving),
        ARRAY(SELECT m.m FROM moving m ORDER BY (m.m).session_id LIMIT lim),
        ARRAY(SELECT ROW(NULL::uuid,t.root,t.dim_id,t.root,t.t,t.key)::opengeni_private.insights_usage_day_move
          FROM taus t WHERE NOT t.unsafe AND t.key<>t.old_key ORDER BY t.root,t.dim_id)
      INTO taken,differing,chats,sets;
      IF differing<=lim THEN
        DELETE FROM opengeni_private.insights_usage_attr_changes x
        WHERE x.account_id=a AND x.workspace_id=w AND(x.account_id,x.workspace_id,x.id)>=(a,w,0)
          AND(x.account_id,x.workspace_id,x.id)<=(a,w,bound) AND x.id=ANY(taken);
        n:=cardinality(taken);
      ELSE
        -- Sets move once their own chats all have.
        n:=cardinality(chats);
        sets:='{}';
      END IF;
      IF cardinality(chats)+cardinality(sets)=0 THEN RETURN n; END IF;
      INSERT INTO opengeni_private.insights_usage_dims(account_id,workspace_id,attrs_key,@ATTRNAMES()@)
      SELECT DISTINCT ON(m.attrs_key) a,w,m.attrs_key,@ATTRS(t)@ FROM unnest(chats||sets) m CROSS JOIN LATERAL(SELECT (m.attrs).*) t
      ORDER BY m.attrs_key
      ON CONFLICT(account_id,workspace_id,attrs_key) DO NOTHING;
      IF cardinality(chats)>0 THEN
        -- A chat's folded amounts leave its recorded root and set for its
        -- current ones (with its recording times); summed per day first.
        -- Each chat looks up its attribute set by key, and the chat sets
        -- are found by the moving chats' ids (at most one pass of the
        -- workspace's chat sets whatever the statistics).
        chat_ids:=ARRAY(SELECT m.session_id FROM unnest(chats) m ORDER BY 1);
        WITH g AS MATERIALIZED(
            SELECT x.sign,x.root,x.day,x.dim,x.provider,x.model,x.payer,x.scheduled_task_id,max(x.recorded_at) AS recorded_at,
              @MSUMAS(x)@,sum(x.charged_micros)::bigint AS charged_micros,sum(x.debits)::bigint AS debits
            FROM(SELECT v.sign,v.root,f.day,v.dim,f.provider,f.model,f.payer,f.scheduled_task_id,f.recorded_at,@MSIGNAS(f)@,
                v.sign*f.charged_micros AS charged_micros,v.sign*f.debits AS debits
              FROM unnest(chats) m
              CROSS JOIN LATERAL(SELECT d.id FROM opengeni_private.insights_usage_dims d
                WHERE d.account_id=a AND d.workspace_id=w AND d.attrs_key=m.attrs_key OFFSET 0) d
              CROSS JOIN LATERAL opengeni_insights_internal.insights_usage_day_chat_folded(a,w,m.session_id,'-infinity','infinity') f
              CROSS JOIN LATERAL(VALUES(-1::bigint,m.from_root,m.from_dim),(1::bigint,m.to_root,d.id)) v(sign,root,dim)) x
            GROUP BY x.sign,x.root,x.day,x.dim,x.provider,x.model,x.payer,x.scheduled_task_id)
        SELECT ARRAY(SELECT ROW(a,w,g.root,g.day,g.dim,g.provider,g.model,g.payer,g.scheduled_task_id,
              CASE WHEN g.sign>0 THEN g.recorded_at END,@MCOLS(g)@,g.charged_micros,g.debits)::opengeni_private.insights_usage_root_rollups
            FROM g),
          ARRAY(SELECT ROW(a,w,g.root,g.day,g.dim,g.provider,g.model,g.payer,g.scheduled_task_id,g.recorded_at,@MCOLS(g)@,
              g.charged_micros,g.debits)::opengeni_private.insights_usage_root_rollups FROM g WHERE g.sign<0 AND g.recorded_at IS NOT NULL)
        INTO applied,settled;
        -- Settled first: a row the amounts leave and the row they reach can
        -- be one (an axis row keyed by a value the move keeps), and the
        -- apply then raises its recording time back to the moved calls'.
        PERFORM opengeni_insights_internal.insights_usage_day_settle(a,w,settled);
        PERFORM opengeni_insights_internal.insights_usage_day_apply_rooted(a,w,applied);
        UPDATE opengeni_private.insights_usage_chat_dims c SET dim_id=d.id,root_session_id=m.to_root
        FROM unnest(chats) m CROSS JOIN LATERAL(SELECT d.id FROM opengeni_private.insights_usage_dims d
          WHERE d.account_id=a AND d.workspace_id=w AND d.attrs_key=m.attrs_key OFFSET 0) d
        WHERE c.account_id=a AND c.workspace_id=w AND c.session_id=ANY(chat_ids) AND c.session_id=m.session_id;
        PERFORM opengeni_insights_internal.insights_usage_root_trees_grow(a,w,ARRAY(
          SELECT m.to_root FROM unnest(chats) m WHERE m.to_root IS DISTINCT FROM m.from_root));
      END IF;
      IF cardinality(sets)>0 THEN
        -- A root's sets move whole: their root rollups, then their chats.
        -- Each moving root reads its root rollups once (a lateral on the
        -- key by root, its moving sets picked from them by array position)
        -- and its chats once, by its root: never a pass of a root's rows per
        -- set (the key's day precedes its set), nor of the workspace's rows,
        -- whatever the statistics. The signed deltas are taken from the rows
        -- before the settle resets their recording times, so the rows they
        -- reach keep the moved calls' latest time.
        WITH r AS MATERIALIZED(SELECT m.from_root AS root,array_agg(m.from_dim ORDER BY m.from_dim) AS froms,
              array_agg(d.id ORDER BY m.from_dim) AS tos
            FROM unnest(sets) m CROSS JOIN LATERAL(SELECT d.id FROM opengeni_private.insights_usage_dims d
              WHERE d.account_id=a AND d.workspace_id=w AND d.attrs_key=m.attrs_key OFFSET 0) d
            GROUP BY m.from_root),
          src AS MATERIALIZED(SELECT x.*,r.tos[array_position(r.froms,x.dim_id)] AS to_dim
            FROM r CROSS JOIN LATERAL(SELECT x.* FROM opengeni_private.insights_usage_root_rollups x WHERE x.workspace_id=w
              AND x.account_id=a AND x.root_session_id=r.root OFFSET 0) x
            WHERE array_position(r.froms,x.dim_id) IS NOT NULL)
        SELECT ARRAY(SELECT ROW(a,w,s.root_session_id,s.day,v.dim,s.provider,s.model,s.payer,s.scheduled_task_id,
              CASE WHEN v.sign>0 THEN s.recorded_at END,@MSIGNROW(s)@,v.sign*s.charged_micros,v.sign*s.debits)
              ::opengeni_private.insights_usage_root_rollups
            FROM src s CROSS JOIN LATERAL(VALUES(-1::bigint,s.dim_id),(1::bigint,s.to_dim)) v(sign,dim)),
          ARRAY(SELECT ROW(a,w,s.root_session_id,s.day,s.dim_id,s.provider,s.model,s.payer,s.scheduled_task_id,s.recorded_at,
              @MCOLS(s)@,s.charged_micros,s.debits)::opengeni_private.insights_usage_root_rollups
            FROM src s WHERE s.recorded_at IS NOT NULL)
        INTO applied,settled;
        -- Settled before the apply, as for chats.
        PERFORM opengeni_insights_internal.insights_usage_day_settle(a,w,settled);
        PERFORM opengeni_insights_internal.insights_usage_day_apply_rooted(a,w,applied);
        FOR rr IN SELECT m.from_root AS root,array_agg(m.from_dim ORDER BY m.from_dim) AS froms,
            array_agg(d.id ORDER BY m.from_dim) AS tos
          FROM unnest(sets) m CROSS JOIN LATERAL(SELECT d.id FROM opengeni_private.insights_usage_dims d
            WHERE d.account_id=a AND d.workspace_id=w AND d.attrs_key=m.attrs_key OFFSET 0) d
          GROUP BY m.from_root ORDER BY m.from_root LOOP
          UPDATE opengeni_private.insights_usage_chat_dims c SET dim_id=rr.tos[array_position(rr.froms,c.dim_id)]
          WHERE c.account_id=a AND c.workspace_id=w AND c.root_session_id=rr.root AND c.dim_id=ANY(rr.froms);
        END LOOP;
      END IF;
      RETURN n;
    END
    $fn$;
$create$::text);

  -- What a workspace's rollups do not hold yet for a window, as rows under
  -- each chat's current root and attributes (the caller classifies them):
  -- * a queued root chat's recorded sets with usage in the window swap from
  --   their set to the set with the root's current attributes, summed per
  --   set from the root rollups, not per chat;
  -- * chats that differ from what that swap assumes (their own attributes or
  --   root changed, or a set whose chats may now be hidden while they could
  --   not before, whose site calls count only then) swap their own folded
  --   amounts from what the rollups or the set swap put them under to their
  --   current attributes;
  -- * the call deltas and charges not folded yet, and the ragged edges
  --   (their whole hours from the hourly call and charge rollups, as
  --   Spend's amounts read them).
  -- These rows are summed per recorded root and set for each chat whose
  -- recorded set is its current attributes (neither it nor its recorded
  -- root is queued), so only the other chats' attributes are looked up.
  -- The rollups, queues and attributes are read in one snapshot (this
  -- function's query); the sub-hour parts of the edges read their own rows.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_extra(a uuid, w uuid, lo timestamp with time zone,
    hi timestamp with time zone, first_day timestamp with time zone, last_day timestamp with time zone)
    RETURNS TABLE(root_session_id uuid, day timestamp with time zone, provider text, model text, payer text, scheduled_task_id uuid,
      recorded_at timestamp with time zone, cut_at timestamp with time zone, @MTYPES()@, charged_micros bigint, debits bigint,
      @ATTRTYPES()@)
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $fn$
    DECLARE
      -- The ragged edges [x1,y1) (between lo and first_day) and [x2,y2)
      -- (between last_day and hi), added when inside [lo,hi) and subtracted
      -- when the caller reads a whole edge day from the rollups. Their whole
      -- hours [h1,h1e) and [h2,h2e) come from the hourly rollups, the rest
      -- ([x1,h1), [h1e,y1), [x2,h2) and [h2e,y2)) from the calls and debits.
      x1 timestamp with time zone:=least(lo,first_day);
      y1 timestamp with time zone:=greatest(lo,first_day);
      s1 bigint:=CASE WHEN lo<first_day THEN 1 ELSE -1 END;
      x2 timestamp with time zone:=least(hi,last_day);
      y2 timestamp with time zone:=greatest(hi,last_day);
      s2 bigint:=CASE WHEN last_day<hi THEN 1 ELSE -1 END;
      h1 timestamp with time zone:=least(CASE WHEN x1=@HOUR(x1)@ THEN x1 ELSE @HOUR(x1)@+interval '1 hour' END,y1);
      h1e timestamp with time zone:=greatest(@HOUR(y1)@,h1);
      h2 timestamp with time zone:=least(CASE WHEN x2=@HOUR(x2)@ THEN x2 ELSE @HOUR(x2)@+interval '1 hour' END,y2);
      h2e timestamp with time zone:=greatest(@HOUR(y2)@,h2);
    BEGIN
      @OWNER_CHECK@
      RETURN QUERY WITH queued AS MATERIALIZED(
          SELECT DISTINCT q.session_id FROM opengeni_private.insights_usage_attr_changes q
          WHERE q.account_id=a AND q.workspace_id=w AND(q.account_id,q.workspace_id,q.id)>=(a,w,0)
            AND(q.account_id,q.workspace_id,q.id)<=(a,w,@MAXID@) AND first_day<last_day
        ), parts AS MATERIALIZED(
          SELECT p.* FROM opengeni_insights_internal.insights_usage_root_parts(a,w,ARRAY(SELECT q.session_id FROM queued q)) p
        ), sets AS MATERIALIZED(
          SELECT s.root,s.dim_id,t.t,NOT @HIDEABLE(d)@ AND @TAUHIDE(d)@ AS unsafe,d AS dim
          FROM(SELECT DISTINCT x.root_session_id AS root,x.dim_id FROM parts p CROSS JOIN LATERAL(
              SELECT r.root_session_id,r.dim_id FROM opengeni_private.insights_usage_root_rollups r
              WHERE r.account_id=a AND r.workspace_id=w AND r.root_session_id=p.id AND r.day>=first_day AND r.day<last_day
              OFFSET 0) x) s
          JOIN parts p ON p.id=s.root JOIN opengeni_private.insights_usage_dims d ON d.id=s.dim_id
          CROSS JOIN LATERAL(SELECT @TAU(d)@ AS t) t
          WHERE opengeni_insights_internal.insights_usage_dim_key(t.t)<>d.attrs_key
        ), set_rows AS MATERIALIZED(
          -- The swapped sets' rows in the window: one read of each root's
          -- rows (the key's day precedes its set), not one per set.
          SELECT r.* FROM(SELECT s.root,array_agg(s.dim_id) AS dims FROM sets s GROUP BY s.root) g
          CROSS JOIN LATERAL(SELECT r.* FROM opengeni_private.insights_usage_root_rollups r WHERE r.workspace_id=w
            AND r.account_id=a AND r.root_session_id=g.root AND r.day>=first_day AND r.day<last_day OFFSET 0) r
          WHERE array_position(g.dims,r.dim_id) IS NOT NULL
        ), candidates AS MATERIALIZED(
          SELECT c.session_id,c.root_session_id,c.dim_id
          FROM opengeni_insights_internal.insights_usage_chat_sets_of(a,w,ARRAY(SELECT DISTINCT q.session_id FROM queued q)) c
          UNION SELECT c.session_id,c.root_session_id,c.dim_id FROM(SELECT s.root,array_agg(s.dim_id) AS dims FROM sets s
              WHERE s.unsafe GROUP BY s.root) s CROSS JOIN LATERAL(
            SELECT c.session_id,c.root_session_id,c.dim_id FROM opengeni_private.insights_usage_chat_dims c
            WHERE c.account_id=a AND c.workspace_id=w AND c.root_session_id=s.root AND c.dim_id=ANY(s.dims) OFFSET 0) c
          -- A queued root without root rollups (a small tree): its chats.
          UNION SELECT c.session_id,c.root_session_id,c.dim_id FROM parts p CROSS JOIN LATERAL(
            SELECT c.session_id,c.root_session_id,c.dim_id FROM opengeni_private.insights_usage_chat_dims c
            WHERE c.account_id=a AND c.workspace_id=w AND c.root_session_id=p.id OFFSET 0) c
          WHERE NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_root_trees b
            WHERE b.workspace_id=w AND b.account_id=a AND b.root_session_id=p.id AND b.built)
        ), cur AS MATERIALIZED(
          SELECT t AS attrs,opengeni_insights_internal.insights_usage_dim_key(t) AS key
          FROM opengeni_insights_internal.insights_usage_chat_attrs_of(a,w,ARRAY(SELECT c.session_id FROM candidates c)) t
        ), moving AS MATERIALIZED(
          SELECT c.session_id,c.root_session_id AS from_root,
            coalesce(s.t,ROW(NULL,NULL,@ATTRS(d)@)::opengeni_private.insights_usage_chat_attrs) AS from_attrs,
            (x.attrs).root_session_id AS to_root,x.attrs AS to_attrs
          FROM candidates c JOIN cur x ON (x.attrs).session_id=c.session_id
          JOIN opengeni_private.insights_usage_dims d ON d.id=c.dim_id
          LEFT JOIN sets s ON s.root=c.root_session_id AND s.dim_id=c.dim_id
          WHERE CASE WHEN s.root IS NULL THEN d.attrs_key ELSE opengeni_insights_internal.insights_usage_dim_key(s.t) END<>x.key
            OR c.root_session_id IS DISTINCT FROM (x.attrs).root_session_id
        ), folded AS MATERIALIZED(
          SELECT m.from_root,m.from_attrs,m.to_root,m.to_attrs,f.* FROM moving m
          CROSS JOIN LATERAL opengeni_insights_internal.insights_usage_day_chat_folded(a,w,m.session_id,first_day,last_day) f
        ), chat_rows AS MATERIALIZED(
          SELECT q.session_id,@DAY(q.hour)@ AS day,q.provider,q.model,q.payer,q.scheduled_task_id,q.recorded_at,@MCOLS(q)@,
            0::bigint AS charged_micros,0::bigint AS debits,NULL::timestamptz AS cut_at
          FROM opengeni_private.insights_usage_call_deltas q
          WHERE q.account_id=a AND q.workspace_id=w AND(q.account_id,q.workspace_id,q.id)>=(a,w,0)
            AND(q.account_id,q.workspace_id,q.id)<=(a,w,@MAXID@) AND q.hour>=first_day AND q.hour<last_day
          UNION ALL SELECT u.session_id,@DAY(u.hour)@,u.provider,u.model,'opengeni_credits'::text,u.scheduled_task_id,NULL::timestamptz,
            @MZERO()@,u.charged_micros,u.debits,NULL::timestamptz
          FROM opengeni_insights_internal.insights_usage_charge_unfolded(a,w,@MAXID@,@MAXID@,first_day,last_day) u WHERE first_day<last_day
          -- The ragged edges, signed: their whole hours from the hourly call
          -- and charge rollups and the charges not folded yet, the rest of an
          -- hour from the calls and debits.
          UNION ALL SELECT r.session_id,@DAY(r.hour)@,r.provider,r.model,r.payer,r.scheduled_task_id,
            CASE WHEN v.sign>0 THEN r.recorded_at END,@MSIGNROW(r)@,0::bigint,0::bigint,CASE WHEN v.sign<0 THEN r.recorded_at END
          FROM(SELECT r.session_id,r.hour,r.provider,r.model,r.payer,r.scheduled_task_id,r.recorded_at,@MCOLS(r)@,
                CASE WHEN r.hour<y1 THEN s1 ELSE s2 END AS sg
              FROM opengeni_private.insights_usage_hourly_rollups r WHERE r.account_id=a AND r.workspace_id=w
                AND(r.hour>=h1 AND r.hour<h1e OR r.hour>=h2 AND r.hour<h2e)
            UNION ALL SELECT x.session_id,x.hour,x.provider,x.model,x.payer,x.scheduled_task_id,x.recorded_at,@MCOLS(x)@,s1 FROM opengeni_insights_internal.insights_usage_hourly_scan(a,w,x1,h1) x WHERE x1<h1
            UNION ALL SELECT x.session_id,x.hour,x.provider,x.model,x.payer,x.scheduled_task_id,x.recorded_at,@MCOLS(x)@,s1 FROM opengeni_insights_internal.insights_usage_hourly_scan(a,w,h1e,y1) x WHERE h1e<y1
            UNION ALL SELECT x.session_id,x.hour,x.provider,x.model,x.payer,x.scheduled_task_id,x.recorded_at,@MCOLS(x)@,s2 FROM opengeni_insights_internal.insights_usage_hourly_scan(a,w,x2,h2) x WHERE x2<h2
            UNION ALL SELECT x.session_id,x.hour,x.provider,x.model,x.payer,x.scheduled_task_id,x.recorded_at,@MCOLS(x)@,s2 FROM opengeni_insights_internal.insights_usage_hourly_scan(a,w,h2e,y2) x WHERE h2e<y2) r
          CROSS JOIN LATERAL(SELECT r.sg AS sign) v
          -- A day's charges of a call identity, as Spend's amounts sum them
          -- (none when its debits net to nothing).
          UNION ALL SELECT c.session_id,c.day,c.provider,c.model,'opengeni_credits'::text,c.scheduled_task_id,
            NULL::timestamptz,@MZERO()@,c.sg*sum(c.charged_micros)::bigint,c.sg*sum(c.debits)::bigint,NULL::timestamptz
          FROM(SELECT c.session_id,@DAY(c.hour)@ AS day,c.provider,c.model,c.scheduled_task_id,c.charged_micros,c.debits,
              CASE WHEN c.hour<y1 THEN s1 ELSE s2 END AS sg
            FROM opengeni_private.insights_usage_charge_rollups c WHERE c.account_id=a AND c.workspace_id=w
              AND(c.hour>=h1 AND c.hour<h1e OR c.hour>=h2 AND c.hour<h2e)
            UNION ALL SELECT x.session_id,@DAY(x.hour)@,x.provider,x.model,x.scheduled_task_id,x.charged_micros,x.debits,s1 FROM opengeni_insights_internal.insights_usage_charge_unfolded(a,w,@MAXID@,@MAXID@,h1,h1e) x
              WHERE h1<h1e
            UNION ALL SELECT x.session_id,@DAY(x.hour)@,x.provider,x.model,x.scheduled_task_id,x.charged_micros,x.debits,s2 FROM opengeni_insights_internal.insights_usage_charge_unfolded(a,w,@MAXID@,@MAXID@,h2,h2e) x
              WHERE h2<h2e
            UNION ALL SELECT x.session_id,@DAY(x.hour)@,x.provider,x.model,x.scheduled_task_id,x.charged_micros,x.debits,s1 FROM opengeni_insights_internal.insights_usage_charge_scan(a,w,x1,h1) x WHERE x1<h1
            UNION ALL SELECT x.session_id,@DAY(x.hour)@,x.provider,x.model,x.scheduled_task_id,x.charged_micros,x.debits,s1 FROM opengeni_insights_internal.insights_usage_charge_scan(a,w,h1e,y1) x WHERE h1e<y1
            UNION ALL SELECT x.session_id,@DAY(x.hour)@,x.provider,x.model,x.scheduled_task_id,x.charged_micros,x.debits,s2 FROM opengeni_insights_internal.insights_usage_charge_scan(a,w,x2,h2) x WHERE x2<h2
            UNION ALL SELECT x.session_id,@DAY(x.hour)@,x.provider,x.model,x.scheduled_task_id,x.charged_micros,x.debits,s2 FROM opengeni_insights_internal.insights_usage_charge_scan(a,w,h2e,y2) x WHERE h2e<y2) c
          GROUP BY c.session_id,c.day,c.provider,c.model,c.scheduled_task_id,c.sg HAVING sum(c.debits)<>0
        ), stale AS MATERIALIZED(
          -- Every queued chat (whatever the window): its recorded set may
          -- no longer be its attributes, nor its tree's.
          SELECT DISTINCT q.session_id FROM opengeni_private.insights_usage_attr_changes q
          WHERE q.account_id=a AND q.workspace_id=w AND(q.account_id,q.workspace_id,q.id)>=(a,w,0)
            AND(q.account_id,q.workspace_id,q.id)<=(a,w,@MAXID@)
        ), known AS MATERIALIZED(
          -- A chat with a recorded set, neither it nor its recorded root
          -- queued: its current attributes are its recorded set's.
          SELECT c.session_id,c.root_session_id,c.dim_id
          FROM opengeni_insights_internal.insights_usage_chat_sets_of(a,w,ARRAY(
            SELECT DISTINCT r.session_id FROM chat_rows r WHERE r.session_id IS NOT NULL)) c
          WHERE NOT EXISTS(SELECT 1 FROM stale q WHERE q.session_id=c.session_id)
            AND NOT EXISTS(SELECT 1 FROM stale q WHERE q.session_id=c.root_session_id)
        ), attrs AS MATERIALIZED(
          SELECT t.* FROM opengeni_insights_internal.insights_usage_chat_attrs_of(a,w,ARRAY(SELECT DISTINCT r.session_id FROM chat_rows r
            WHERE NOT EXISTS(SELECT 1 FROM known k WHERE k.session_id=r.session_id))) t
        )
      SELECT x.root_session_id,x.day,x.provider,x.model,x.payer,x.scheduled_task_id,x.recorded_at,x.cut_at,@MCOLS(x)@,
        x.charged_micros,x.debits,@ATTRS(d)@
      FROM(SELECT k.root_session_id,k.dim_id,r.day,r.provider,r.model,r.payer,r.scheduled_task_id,max(r.recorded_at) AS recorded_at,
          max(r.cut_at) AS cut_at,
          @MSUMAS(r)@,sum(r.charged_micros)::bigint AS charged_micros,sum(r.debits)::bigint AS debits
        FROM chat_rows r JOIN known k ON k.session_id=r.session_id
        GROUP BY k.root_session_id,k.dim_id,r.day,r.provider,r.model,r.payer,r.scheduled_task_id) x
      JOIN opengeni_private.insights_usage_dims d ON d.id=x.dim_id
      UNION ALL
      SELECT t.root_session_id,r.day,r.provider,r.model,r.payer,r.scheduled_task_id,r.recorded_at,r.cut_at,@MCOLS(r)@,
        r.charged_micros,r.debits,@ATTRS(t)@
      FROM chat_rows r JOIN attrs t ON coalesce(t.session_id,@NIL@)=coalesce(r.session_id,@NIL@)
      UNION ALL
      SELECT f.to_root,f.day,f.provider,f.model,f.payer,f.scheduled_task_id,f.recorded_at,NULL::timestamptz,@MCOLS(f)@,f.charged_micros,f.debits,@ATTRS(t)@
      FROM folded f CROSS JOIN LATERAL(SELECT (f.to_attrs).*) t
      UNION ALL
      SELECT f.from_root,f.day,f.provider,f.model,f.payer,f.scheduled_task_id,NULL::timestamptz,NULL::timestamptz,@MNEG(f)@,-f.charged_micros,
        -f.debits,@ATTRS(t)@
      FROM folded f CROSS JOIN LATERAL(SELECT (f.from_attrs).*) t
      UNION ALL
      SELECT r.root_session_id,r.day,r.provider,r.model,r.payer,r.scheduled_task_id,r.recorded_at,NULL::timestamptz,@MCOLS(r)@,
        r.charged_micros,r.debits,@ATTRS(t)@
      FROM set_rows r JOIN sets s ON s.root=r.root_session_id AND s.dim_id=r.dim_id
      CROSS JOIN LATERAL(SELECT (s.t).*) t
      UNION ALL
      SELECT r.root_session_id,r.day,r.provider,r.model,r.payer,r.scheduled_task_id,NULL::timestamptz,NULL::timestamptz,@MNEG(r)@,
        -r.charged_micros,-r.debits,@ATTRS(d)@
      FROM set_rows r JOIN sets s ON s.root=r.root_session_id AND s.dim_id=r.dim_id
      CROSS JOIN LATERAL(SELECT (s.dim).*) d;
    END
    $fn$;
$create$::text);

  -- Spend's group key of a payload row, exactly as the reader computes it
  -- (packages/db/src/insights-unified.ts grouping()).
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_group_key(p jsonb, g text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
      SELECT CASE WHEN p->>'kind' IN('private','personal') THEN (p->>'kind')||':'||(p->>'person')
        WHEN p->>'kind'<>'item' THEN (p->>'kind')
          ||CASE WHEN g='workspace' AND p->>'workspaceId' IS NOT NULL THEN ':'||(p->>'workspaceId') ELSE '' END
        ELSE CASE WHEN g='project' AND p->>'projectId' IS NULL THEN 'unfiled'
            WHEN g='agent' AND(p->>'agentId' IS NULL OR p->>'agentName' IS NULL) THEN 'unfiled'
            WHEN g='person' AND coalesce(p->>'person','service')='service' THEN 'service'
            WHEN g='schedule' AND coalesce(p->>'scheduleId','service')='service' THEN 'service' ELSE 'item' END
          ||':'||(CASE g WHEN 'model' THEN (p->>'provider')||'/'||(p->>'model') WHEN 'provider' THEN p->>'provider'
            WHEN 'payer' THEN p->>'payer' WHEN 'workspace' THEN p->>'workspaceId'
            WHEN 'project' THEN coalesce(p->>'projectId','unfiled') WHEN 'rootSession' THEN coalesce(p->>'rootSessionId','deleted')
            WHEN 'person' THEN coalesce(p->>'person','service') WHEN 'schedule' THEN coalesce(p->>'scheduleId','service')
            WHEN 'agent' THEN CASE WHEN p->>'agentId' IS NULL THEN 'none' WHEN p->>'agentName' IS NULL THEN 'unavailable'
              ELSE p->>'agentId' END END) END
    $fn$;
$create$::text);

  -- Spend's payloads of one ready workspace for day buckets, in one
  -- statement, when the caller sets opengeni.insights_usage_day_protocol =
  -- 2 and describes the read in opengeni.insights_usage_day_query (a JSON
  -- object: groupBy, roots (the root chat filter), payers (the payer
  -- filter), fine (other filters), limit, series and facets). Rows are as
  -- insights_usage_day_payloads returns them, plus:
  -- * span 'window' rows hold a group's sums for the whole window and span
  --   'series' rows a day's sums of one of the six largest groups or of the
  --   rest (kind 'rest'), so a reader sums totals and groups from the window
  --   rows and the chart from the series rows;
  -- * kind 'tail' rows (root chat groups) hold the sums of the root chats
  --   after the largest ones, per payer, and n the number of those chats;
  -- * a kind 'through' row holds the window's latest recording time of
  --   the visible items ("data through"; item rows carry none), from the
  --   window's rows only: a recording outside the window in an edge day
  --   or partial month read whole and subtracted never shows.
  -- The read:
  -- * no filter but the payer's: the sums per kind and value of the grouped
  --   attribute come from the axis rollups (month rows of the whole months,
  --   day rows of the others, or a partial month's row less its days outside
  --   the window when those are fewer), ranked as Spend ranks groups; the chart reads
  --   the day rows of the classes that hold the six largest groups, and the
  --   rest as every passing row of axis 0 minus those. An organization read
  --   returns per-day rows instead;
  -- * by root chat: the root chats are ranked from the root ranks, the
  --   largest max(limit, 6) read per day, the hidden kinds and the totals
  --   from axis 0 as above, the chart's other groups and the rest from its
  --   day rows;
  -- * filtered by root chat: the root rollups of those root chats;
  -- * other filters: the day rollups (with a root grouping, the root
  --   rollups), per day and only the filtered and grouped attributes, as
  --   insights_usage_day_payloads.
  -- The filter lists come from the axis rollups' month rows of the whole
  -- months and their day rows of the other days.
  bodies := bodies || ($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_payloads_v2(a uuid, w uuid, wname text, lo timestamp with time zone,
    hi timestamp with time zone, org boolean, personal boolean, owner_key text, personal_owner text, detail_allowed boolean,
    shared boolean)
    RETURNS TABLE(payload jsonb)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    SET work_mem TO '128MB'
    -- The CTEs' row estimates are guesses: a merge join would sort a whole
    -- side of a large join to match a few rows.
    SET enable_mergejoin TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $fn$
    DECLARE
      subject_value text:=nullif(current_setting('opengeni.subject_id',true),'');
      human_value text:=nullif(current_setting('opengeni.initiating_human_subject_id',true),'');
      grain text[]:=string_to_array(nullif(current_setting('opengeni.insights_usage_day_grain',true),''),',');
      q jsonb:=coalesce(nullif(current_setting('opengeni.insights_usage_day_query',true),'')::jsonb,'{}'::jsonb);
      group_by text:=coalesce(q->>'groupBy','none');
      roots uuid[]:=CASE WHEN jsonb_typeof(q->'roots')='array' THEN ARRAY(SELECT x::uuid FROM jsonb_array_elements_text(q->'roots') x) END;
      payers text[]:=CASE WHEN jsonb_typeof(q->'payers')='array' THEN ARRAY(SELECT x FROM jsonb_array_elements_text(q->'payers') x) END;
      fine boolean:=coalesce((q->>'fine')::boolean,false);
      lim integer:=greatest(coalesce((q->>'limit')::integer,10),1);
      want_series boolean:=coalesce((q->>'series')::boolean,false) AND NOT org;
      want_facets boolean:=coalesce((q->>'facets')::boolean,false);
      g_all boolean:=grain IS NULL;
      g_provider boolean:=g_all OR grain&&ARRAY['provider','model'];
      g_model boolean:=g_all OR 'model'=ANY(grain);
      g_schedule boolean:=g_all OR 'schedule'=ANY(grain);
      g_project boolean:=g_all OR 'project'=ANY(grain);
      g_agent boolean:=g_all OR 'agent'=ANY(grain);
      g_person boolean:=g_all OR 'person'=ANY(grain);
      axis_n smallint;
      use_roots boolean;
      keys text[];
      first_day timestamp with time zone;last_day timestamp with time zone;
      m_lo timestamp with time zone;m_hi timestamp with time zone;
      mx_lo timestamp with time zone;mx_hi timestamp with time zone;
      in_lo timestamp with time zone;in_hi timestamp with time zone;
      in_mlo timestamp with time zone;in_mhi timestamp with time zone;
      span jsonb;
    BEGIN
      @OWNER_CHECK@
      keys:=coalesce((SELECT @SCHEMA@.session_private_actor_visible_keys())::text[],'{}');
      -- The same whole days as insights_usage_day_inputs, and the whole UTC
      -- months among them. Every boundary is a UTC one whatever the session's
      -- TimeZone: days advance by 24 hours, months through UTC wall time.
      first_day:=CASE WHEN lo=@DAY(lo)@ THEN lo ELSE @DAY(lo)@+interval '24 hours' END;
      last_day:=@DAY(hi)@;
      IF last_day<=first_day THEN first_day:=hi;last_day:=hi; END IF;
      -- The window's own whole days and whole months, before the shortcuts
      -- below read an edge day whole: "data through" reads only these and
      -- the window's parts of the edge days when the rows read whole might
      -- hold a later recording outside the window (THRU).
      in_lo:=first_day;in_hi:=last_day;
      in_mlo:=@MONTH(in_lo)@;
      IF in_mlo<in_lo THEN in_mlo:=@NEXTMONTH(in_mlo)@; END IF;
      in_mhi:=@MONTH(in_hi)@;
      IF in_mhi<=in_mlo THEN in_mlo:=in_lo;in_mhi:=in_lo; END IF;
      -- A first ragged edge longer than its day's complement: the whole day
      -- from the rollups, minus the complement (insights_usage_day_extra
      -- signs it).
      IF first_day<last_day THEN
        IF lo<>@DAY(lo)@ AND lo-@DAY(lo)@<first_day-lo THEN first_day:=@DAY(lo)@; END IF;
        -- A window ending at the latest usage (now, usually): no calls in
        -- the whole hours after it, so its whole last day and the (near
        -- empty) complement cost less than the day so far, and the day's
        -- latest recorded call is the window's.
        IF hi<>last_day AND NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_hourly_rollups r
            WHERE r.account_id=a AND r.workspace_id=w AND r.hour>=@HOUR(hi)@+interval '1 hour'
              AND r.hour<last_day+interval '24 hours') THEN
          last_day:=last_day+interval '24 hours';
        END IF;
      END IF;
      m_lo:=@MONTH(first_day)@;
      IF m_lo<first_day THEN m_lo:=@NEXTMONTH(m_lo)@; END IF;
      m_hi:=@MONTH(last_day)@;
      IF m_hi<=m_lo THEN m_lo:=first_day;m_hi:=first_day; END IF;
      -- The month rows read: the whole months, and the partial month at
      -- either end when its days outside the window are fewer (first) or
      -- hold nothing (last); those days' rows are then subtracted.
      mx_lo:=m_lo;mx_hi:=m_hi;
      IF m_lo<m_hi THEN
        IF first_day<m_lo AND first_day-@MONTH(first_day)@<m_lo-first_day THEN mx_lo:=@MONTH(first_day)@; END IF;
        IF m_hi<last_day AND NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_axis_rollups r
            WHERE r.workspace_id=w AND r.account_id=a AND r.axis=0 AND NOT r.monthly AND r.start>=last_day
              AND r.start<@NEXTMONTH(m_hi)@) THEN
          mx_hi:=@NEXTMONTH(m_hi)@;
        END IF;
      END IF;
      span:=CASE WHEN want_series THEN '{"span":"window"}'::jsonb ELSE '{}'::jsonb END;
      IF roots IS NULL AND NOT fine AND group_by<>'rootSession' THEN
        axis_n:=CASE group_by WHEN 'model' THEN 1 WHEN 'provider' THEN 1 WHEN 'schedule' THEN 2 WHEN 'project' THEN 3
          WHEN 'agent' THEN 4 WHEN 'person' THEN 5 ELSE 0 END;
        RETURN QUERY WITH cls AS MATERIALIZED(@DIMS(d.class_id=d.id)@), @EX()@, @WCELLS()@, @NAMED(wcells)@, @KEYED(wcells)@,
          @FACETS()@,
          thru_in AS(SELECT(SELECT max(c.recorded_at) FROM wcells c WHERE c.kind='item') AS top,
            greatest((SELECT max(c.cut_at) FROM wcells c),(SELECT max(e.cut_at) FROM ex e)) AS cut),
          @THRU(thru_in)@,
          top AS MATERIALIZED(
            SELECT k.key FROM keyed k WHERE want_series AND k.passes GROUP BY k.key
            ORDER BY sum(k.charged_micros)+sum(k."listMicros") DESC,sum(k.calls) DESC,k.key LIMIT 6),
          -- The chart: per day the cell values of the six largest groups,
          -- and the rest (every passing row, from axis 0, minus those).
          topv AS MATERIALIZED(
            SELECT c.vkey,k.key,c.payer,c.kind,c.provider,c.model,c.value_id,c.value_text,c.person_key
            FROM wcells c JOIN keyed k ON k.vkey=c.vkey AND k.payer=c.payer AND k.passes JOIN top t ON t.key=k.key),
          -- A class's rows can be in a top group only as items (the rows of
          -- axis axis_n) or as its hidden kind (one value per class: axis 0).
          srcs AS MATERIALIZED(
            SELECT k.id AS class_id,p.priced,CASE WHEN p.kind='item' THEN axis_n ELSE 0 END AS axis
            FROM cls k CROSS JOIN LATERAL(VALUES(true,k.kind),(false,k.kind_unpriced)) p(priced,kind)
            WHERE want_series AND EXISTS(SELECT 1 FROM topv v WHERE v.kind=p.kind AND(p.kind='item'
              OR v.person_key IS NOT DISTINCT FROM CASE WHEN p.kind='private'
                THEN coalesce(k.leaf_owner_subject,k.leaf_owner_membership::text) END))),
          -- Per day and top group (one of its cell values names it): a
          -- group can hold many cell values, such as every deleted project
          -- in "unfiled".
          tops AS MATERIALIZED(
            SELECT y.day,min(v.vkey) AS vkey,y.payer,@MSUMAS(y)@,sum(y.charged_micros)::bigint AS charged_micros
            FROM(SELECT x.day,x.kind,x.payer,
                CASE WHEN x.kind='item' AND axis_n=1 THEN x.provider END AS provider,
                CASE WHEN x.kind='item' AND axis_n=1 THEN x.model END AS model,
                CASE WHEN x.kind='item' AND axis_n>1 THEN x.value_id END AS value_id,
                CASE WHEN x.kind='item' AND axis_n=5 THEN x.value_text END AS value_text,
                CASE WHEN x.kind='private' THEN coalesce(x.owner_subject,x.owner_membership::text) END AS person_key,
                @MCOLS(x)@,x.charged_micros,x.debits
              FROM(SELECT r.start AS day,CASE WHEN r.priced THEN k.kind ELSE k.kind_unpriced END AS kind,r.payer,r.provider,r.model,
                  r.value_id,r.value_text,k.leaf_owner_subject AS owner_subject,k.leaf_owner_membership AS owner_membership,
                  @MCOLS(r)@,r.charged_micros,r.debits
                FROM srcs c JOIN cls k ON k.id=c.class_id CROSS JOIN LATERAL(
                  SELECT r.* FROM opengeni_private.insights_usage_axis_rollups r
                  WHERE r.account_id=a AND r.workspace_id=w AND r.axis=c.axis AND NOT r.monthly AND r.class_id=c.class_id
                    AND r.start>=first_day AND r.start<last_day OFFSET 0) r
                WHERE r.priced=c.priced
                UNION ALL
                SELECT e.day,e.kind,e.payer,e.provider,e.model,
                  CASE axis_n WHEN 2 THEN e.scheduled_task_id WHEN 3 THEN e.root_channel_id WHEN 4 THEN e.root_agent_id
                    WHEN 5 THEN e.leaf_owner_membership END,
                  e.leaf_owner_subject,e.leaf_owner_subject,e.leaf_owner_membership,@MCOLS(e)@,e.charged_micros,e.debits
                FROM ex e WHERE want_series) x) y
            JOIN topv v ON v.payer=y.payer AND v.kind=y.kind
              AND coalesce(v.provider,'')=coalesce(y.provider,'') AND (v.provider IS NULL)=(y.provider IS NULL)
              AND coalesce(v.model,'')=coalesce(y.model,'') AND (v.model IS NULL)=(y.model IS NULL)
              AND coalesce(v.value_id,@NIL@)=coalesce(y.value_id,@NIL@) AND (v.value_id IS NULL)=(y.value_id IS NULL)
              AND coalesce(v.value_text,'')=coalesce(y.value_text,'') AND (v.value_text IS NULL)=(y.value_text IS NULL)
              AND coalesce(v.person_key,'')=coalesce(y.person_key,'') AND (v.person_key IS NULL)=(y.person_key IS NULL)
            GROUP BY y.day,v.key,y.payer HAVING sum(y.calls)<>0 OR sum(y.debits)<>0),
          rest AS(
            SELECT x.day,x.payer,@MSUMAS(x)@,sum(x.charged_micros)::bigint AS charged_micros
            FROM(SELECT r.start AS day,r.payer,@MCOLS(r)@,r.charged_micros
                FROM opengeni_private.insights_usage_axis_rollups r
                WHERE want_series AND payers IS NULL AND r.account_id=a AND r.workspace_id=w AND r.axis=0 AND NOT r.monthly
                  AND r.start>=first_day AND r.start<last_day
              UNION ALL SELECT r.start,r.payer,@MCOLS(r)@,r.charged_micros
                FROM opengeni_private.insights_usage_axis_rollups r JOIN cls k ON k.id=r.class_id
                WHERE want_series AND payers IS NOT NULL AND r.account_id=a AND r.workspace_id=w AND r.axis=0 AND NOT r.monthly
                  AND r.start>=first_day AND r.start<last_day AND r.payer=ANY(payers)
                  AND CASE WHEN r.priced THEN k.kind ELSE k.kind_unpriced END NOT IN('private','personal')
              UNION ALL SELECT e.day,e.payer,@MCOLS(e)@,e.charged_micros FROM ex e
                WHERE want_series AND(payers IS NULL OR(e.payer=ANY(payers) AND e.kind NOT IN('private','personal')))
              UNION ALL SELECT t.day,t.payer,@MNEG(t)@,-t.charged_micros FROM tops t) x
            GROUP BY x.day,x.payer HAVING NOT(@MSUMZERO(x)@ AND sum(x.charged_micros)=0)),
          series AS(
            SELECT t.day,t.vkey,t.payer,@MCOLS(t)@,t.charged_micros FROM tops t
            UNION ALL SELECT r.day,NULL::text,r.payer,@MCOLS(r)@,r.charged_micros FROM rest r)
        SELECT x.p||jsonb_build_object('occurredAt',coalesce(x.day,lo),'recordedAt',NULL::timestamptz,
            'm',jsonb_build_object(@MJSON(x)@,'chargedMicros',x.charged_micros))||span
        FROM keyed x
        UNION ALL
        SELECT CASE WHEN s.vkey IS NULL THEN jsonb_build_object('kind','rest','payer',s.payer) ELSE n.f||jsonb_build_object('payer',s.payer) END
          ||jsonb_build_object('occurredAt',s.day,'recordedAt',NULL::timestamptz,'span','series',
            'm',jsonb_build_object(@MJSON(s)@,'chargedMicros',s.charged_micros))
        FROM series s LEFT JOIN named n ON n.vkey=s.vkey
        UNION ALL SELECT jsonb_build_object('kind','through','recordedAt',t.recorded_at) FROM thru t
          WHERE coalesce((q->>'series')::boolean,false)
        UNION ALL SELECT f.payload FROM facets f;
      ELSIF roots IS NULL AND NOT fine AND NOT org THEN
        -- By root chat: items per root chat, everything else per kind. The
        -- window's sums come from month rows (axis 0) as for other groupings.
        axis_n:=0;
        RETURN QUERY WITH cls AS MATERIALIZED(@DIMS(true)@), @EX()@, @WCELLS()@, @NAMED(wcells)@, @KEYED(wcells)@,
          @FACETS()@,
          thru_in AS(SELECT(SELECT max(c.recorded_at) FROM wcells c WHERE c.kind='item') AS top,
            greatest((SELECT max(c.cut_at) FROM wcells c),(SELECT max(e.cut_at) FROM ex e)) AS cut),
          @THRU(thru_in)@,
          -- The classes (and pricing) a viewer sees as items.
          items AS MATERIALIZED(
            SELECT k.id,p.priced FROM cls k
            CROSS JOIN LATERAL(VALUES(true,k.kind),(false,k.kind_unpriced)) p(priced,kind) WHERE k.class_id=k.id AND p.kind='item'),
          -- Each root chat's visible items. The sums are of whole numbers far
          -- below 2^53, so their float sums are exact (and cheaper than
          -- numeric ones); they only rank the root chats and decide whether
          -- one nets to nothing.
          ranks AS MATERIALIZED(
            SELECT x.root,sum(x.amount) AS amount,sum(x.calls) AS calls
            FROM(SELECT r.root_session_id AS root,(r.charged_micros+r."listMicros")::float8 AS amount,r.calls::float8 AS calls,
                  r.debits::float8 AS debits
                FROM opengeni_private.insights_usage_root_ranks r JOIN items i ON i.id=r.class_id AND i.priced=r.priced
                WHERE r.workspace_id=w AND r.account_id=a AND r.day>=first_day AND r.day<last_day
                  AND(payers IS NULL OR r.payer=ANY(payers))
              UNION ALL SELECT e.root_session_id,(e.charged_micros+e."listMicros")::float8,e.calls::float8,e.debits::float8 FROM ex e
                WHERE e.kind='item' AND(payers IS NULL OR e.payer=ANY(payers))) x
            GROUP BY x.root HAVING sum(x.calls)<>0 OR sum(x.debits)<>0),
          topk AS MATERIALIZED(
            SELECT r.root,r.amount,r.calls FROM ranks r ORDER BY r.amount DESC,r.calls DESC,'item:'||r.root::text LIMIT greatest(lim,6)),
          -- The largest root chats' visible items per day, from their root
          -- rollups or chats, and the extra rows.
          kd AS MATERIALIZED(
            SELECT x.root,x.day,x.payer,max(x.recorded_at) AS recorded_at,@MSUMAS(x)@,sum(x.charged_micros)::bigint AS charged_micros,
              sum(x.debits)::bigint AS debits
            FROM(SELECT r.root,r.day,r.payer,r.recorded_at,@MCOLS(r)@,r.charged_micros,r.debits
                FROM(@ROOTROWS(topk)@) r JOIN cls k ON k.id=r.dim_id
                WHERE CASE WHEN r.provider IS NULL THEN k.kind_unpriced ELSE k.kind END='item' AND(payers IS NULL OR r.payer=ANY(payers))
              UNION ALL SELECT e.root_session_id,e.day,e.payer,e.recorded_at,@MCOLS(e)@,e.charged_micros,e.debits FROM ex e
                WHERE e.kind='item' AND e.root_session_id IN(SELECT t.root FROM topk t) AND(payers IS NULL OR e.payer=ANY(payers))) x
            GROUP BY x.root,x.day,x.payer HAVING sum(x.calls)<>0 OR sum(x.debits)<>0),
          rwin AS MATERIALIZED(
            SELECT d.root,d.payer,max(d.recorded_at) AS recorded_at,@MSUMAS(d)@,sum(d.charged_micros)::bigint AS charged_micros
            FROM kd d GROUP BY d.root,d.payer HAVING sum(d.calls)<>0 OR sum(d.debits)<>0),
          rnamed AS MATERIALIZED(
            SELECT t.root,jsonb_build_object('kind','item','workspaceId',w,'workspaceName',wname,'personal',personal,
              'rootSessionId',t.root,'rootTitle',(SELECT s.title FROM @SCHEMA@.sessions s
                WHERE s.account_id=a AND s.workspace_id=w AND s.id=t.root),'collapsed',true) AS f
            FROM topk t),
          top AS MATERIALIZED(
            SELECT g.key FROM(SELECT 'item:'||t.root::text AS key,t.amount,t.calls FROM topk t
              UNION ALL SELECT k.key,sum(k.charged_micros)+sum(k."listMicros"),sum(k.calls) FROM keyed k
                WHERE k.passes AND k.p->>'kind'<>'item' GROUP BY k.key) g
            WHERE want_series ORDER BY g.amount DESC,g.calls DESC,g.key LIMIT 6),
          -- The chart: per day the largest root chats (above), the largest
          -- other groups from their classes' day rows, and the rest (every
          -- passing row, from axis 0, minus those).
          topv AS MATERIALIZED(
            SELECT c.vkey,c.payer,c.kind,c.person_key
            FROM wcells c JOIN keyed k ON k.vkey=c.vkey AND k.payer=c.payer AND k.passes JOIN top t ON t.key=k.key
            WHERE c.kind<>'item'),
          srcs AS MATERIALIZED(
            SELECT k.id AS class_id,p.priced
            FROM cls k CROSS JOIN LATERAL(VALUES(true,k.kind),(false,k.kind_unpriced)) p(priced,kind)
            WHERE want_series AND k.class_id=k.id AND EXISTS(SELECT 1 FROM topv v WHERE v.kind=p.kind
              AND v.person_key IS NOT DISTINCT FROM CASE WHEN p.kind='private'
                THEN coalesce(k.leaf_owner_subject,k.leaf_owner_membership::text) END)),
          tops AS MATERIALIZED(
            SELECT y.day,v.vkey,y.payer,@MSUMAS(y)@,sum(y.charged_micros)::bigint AS charged_micros
            FROM(SELECT r.start AS day,CASE WHEN r.priced THEN k.kind ELSE k.kind_unpriced END AS kind,r.payer,
                  coalesce(k.leaf_owner_subject,k.leaf_owner_membership::text) AS owner_key,@MCOLS(r)@,r.charged_micros,r.debits
                FROM srcs c JOIN cls k ON k.id=c.class_id CROSS JOIN LATERAL(
                  SELECT r.* FROM opengeni_private.insights_usage_axis_rollups r
                  WHERE r.account_id=a AND r.workspace_id=w AND r.axis=0 AND NOT r.monthly AND r.class_id=c.class_id
                    AND r.start>=first_day AND r.start<last_day OFFSET 0) r
                WHERE r.priced=c.priced
                UNION ALL
                SELECT e.day,e.kind,e.payer,coalesce(e.leaf_owner_subject,e.leaf_owner_membership::text),@MCOLS(e)@,e.charged_micros,
                  e.debits
                FROM ex e WHERE want_series AND e.kind<>'item') y
            JOIN topv v ON v.payer=y.payer AND v.kind=y.kind
              AND v.person_key IS NOT DISTINCT FROM CASE WHEN y.kind='private' THEN y.owner_key END
            GROUP BY y.day,v.vkey,y.payer HAVING sum(y.calls)<>0 OR sum(y.debits)<>0),
          series AS MATERIALIZED(
            SELECT d.day,d.root,NULL::text AS vkey,d.payer,@MCOLS(d)@,d.charged_micros FROM kd d
            WHERE want_series AND 'item:'||d.root::text IN(SELECT t.key FROM top t)
            UNION ALL SELECT t.day,NULL::uuid,t.vkey,t.payer,@MCOLS(t)@,t.charged_micros FROM tops t),
          rest AS(
            SELECT x.day,x.payer,@MSUMAS(x)@,sum(x.charged_micros)::bigint AS charged_micros
            FROM(SELECT r.start AS day,r.payer,@MCOLS(r)@,r.charged_micros
                FROM opengeni_private.insights_usage_axis_rollups r
                WHERE want_series AND payers IS NULL AND r.account_id=a AND r.workspace_id=w AND r.axis=0 AND NOT r.monthly
                  AND r.start>=first_day AND r.start<last_day
              UNION ALL SELECT r.start,r.payer,@MCOLS(r)@,r.charged_micros
                FROM opengeni_private.insights_usage_axis_rollups r JOIN cls k ON k.id=r.class_id
                WHERE want_series AND payers IS NOT NULL AND r.account_id=a AND r.workspace_id=w AND r.axis=0 AND NOT r.monthly
                  AND r.start>=first_day AND r.start<last_day AND r.payer=ANY(payers)
                  AND CASE WHEN r.priced THEN k.kind ELSE k.kind_unpriced END NOT IN('private','personal')
              UNION ALL SELECT e.day,e.payer,@MCOLS(e)@,e.charged_micros FROM ex e
                WHERE want_series AND(payers IS NULL OR(e.payer=ANY(payers) AND e.kind NOT IN('private','personal')))
              UNION ALL SELECT s.day,s.payer,@MNEG(s)@,-s.charged_micros FROM series s) x
            GROUP BY x.day,x.payer HAVING NOT(@MSUMZERO(x)@ AND sum(x.charged_micros)=0)),
          tail AS(
            SELECT x.payer,@MSUMAS(x)@,sum(x.charged_micros)::bigint AS charged_micros
            FROM(SELECT k.payer,@MCOLS(k)@,k.charged_micros FROM keyed k WHERE k.passes AND k.p->>'kind'='item'
              UNION ALL SELECT r.payer,@MNEG(r)@,-r.charged_micros FROM rwin r) x
            GROUP BY x.payer),
          tail_n AS(SELECT (SELECT count(*) FROM ranks)-(SELECT count(*) FROM topk) AS n)
        SELECT n.f||jsonb_build_object('payer',r.payer,'occurredAt',lo,'recordedAt',NULL::timestamptz,
            'm',jsonb_build_object(@MJSON(r)@,'chargedMicros',r.charged_micros))||span
        FROM rwin r JOIN rnamed n ON n.root=r.root
        UNION ALL
        SELECT k.p||jsonb_build_object('occurredAt',lo,'recordedAt',NULL::timestamptz,
            'm',jsonb_build_object(@MJSON(k)@,'chargedMicros',k.charged_micros))||span
        FROM keyed k WHERE k.p->>'kind'<>'item'
        UNION ALL
        SELECT jsonb_build_object('kind','tail','payer',t.payer,'occurredAt',lo,'recordedAt',NULL::timestamptz,
            'n',CASE WHEN t.payer=min(t.payer) OVER() THEN c.n ELSE 0 END,
            'm',jsonb_build_object(@MJSON(t)@,'chargedMicros',t.charged_micros))||span
        FROM tail t CROSS JOIN tail_n c WHERE c.n>0
        UNION ALL
        SELECT CASE WHEN s.root IS NOT NULL THEN rn.f ELSE n.f END||jsonb_build_object('payer',s.payer,'occurredAt',s.day,
            'recordedAt',NULL::timestamptz,'span','series','m',jsonb_build_object(@MJSON(s)@,'chargedMicros',s.charged_micros))
        FROM series s LEFT JOIN rnamed rn ON rn.root=s.root LEFT JOIN named n ON n.vkey=s.vkey
        UNION ALL
        SELECT jsonb_build_object('kind','rest','payer',r.payer,'occurredAt',r.day,'recordedAt',NULL::timestamptz,'span','series',
            'm',jsonb_build_object(@MJSON(r)@,'chargedMicros',r.charged_micros))
        FROM rest r
        UNION ALL SELECT jsonb_build_object('kind','through','recordedAt',t.recorded_at) FROM thru t WHERE want_series
        UNION ALL SELECT f.payload FROM facets f;
      ELSE
        -- Per day at the grain of the filtered and grouped attributes; by
        -- root chat (grouped or filtered) from the root rollups.
        use_roots:=roots IS NOT NULL OR group_by='rootSession';
        RETURN QUERY WITH sets AS MATERIALIZED(@DIMS(true)@), cls AS MATERIALIZED(SELECT s.* FROM sets s
            JOIN opengeni_private.insights_usage_dims d ON d.id=s.id AND d.class_id=d.id),
          @EX()@, @FACETS()@,
          -- The root chats read per root: those filtered, or by root chat
          -- every large tree (the small ones are read per chat).
          wanted AS MATERIALIZED(
            SELECT DISTINCT u.id AS root FROM unnest(roots) u(id) WHERE u.id IS NOT NULL
            UNION SELECT b.root_session_id FROM opengeni_private.insights_usage_root_trees b
            WHERE use_roots AND roots IS NULL AND b.workspace_id=w AND b.account_id=a AND b.built),
          combined AS MATERIALIZED(
            SELECT x.kind,x.day,x.root,x.provider,x.model,x.payer,x.scheduled_task_id,x.root_channel_id,x.root_agent_id,
              x.leaf_owner_subject,x.leaf_owner_membership,max(x.recorded_at) AS recorded_at,@MSUMAS(x)@,
              sum(x.charged_micros)::bigint AS charged_micros,sum(x.debits)::bigint AS debits
            FROM(SELECT y.kind,y.day,CASE WHEN y.kind='item' AND use_roots THEN y.root END AS root,
                CASE WHEN y.kind='item' AND g_provider THEN y.provider END AS provider,
                CASE WHEN y.kind='item' AND g_model THEN y.model END AS model,y.payer,
                CASE WHEN y.kind='item' AND g_schedule THEN y.scheduled_task_id END AS scheduled_task_id,
                CASE WHEN y.kind='item' AND g_project THEN y.root_channel_id END AS root_channel_id,
                CASE WHEN y.kind='item' AND g_agent THEN y.root_agent_id END AS root_agent_id,
                CASE WHEN(y.kind='item' AND g_person) OR y.kind='private' THEN y.leaf_owner_subject END AS leaf_owner_subject,
                CASE WHEN(y.kind='item' AND g_person) OR y.kind='private' THEN y.leaf_owner_membership END AS leaf_owner_membership,
                y.recorded_at,@MCOLS(y)@,y.charged_micros,y.debits
              FROM(SELECT CASE WHEN r.provider IS NULL THEN k.kind_unpriced ELSE k.kind END AS kind,r.day,NULL::uuid AS root,
                  r.provider,r.model,r.payer,r.scheduled_task_id,k.root_channel_id,k.root_agent_id,k.leaf_owner_subject,
                  k.leaf_owner_membership,r.recorded_at,@MCOLS(r)@,r.charged_micros,r.debits
                FROM opengeni_private.insights_usage_day_rollups r JOIN sets k ON k.id=r.dim_id
                WHERE(NOT use_roots OR roots IS NULL) AND r.account_id=a AND r.workspace_id=w AND r.day>=first_day AND r.day<last_day
                  -- By root chat, the items come per root chat below.
                  AND(NOT use_roots OR CASE WHEN r.provider IS NULL THEN k.kind_unpriced ELSE k.kind END<>'item')
                UNION ALL
                -- Per root chat: the root rollups of the large trees and the
                -- chats of the small ones.
                SELECT CASE WHEN r.provider IS NULL THEN k.kind_unpriced ELSE k.kind END,r.day,r.root,
                  r.provider,r.model,r.payer,r.scheduled_task_id,k.root_channel_id,k.root_agent_id,k.leaf_owner_subject,
                  k.leaf_owner_membership,r.recorded_at,@MCOLS(r)@,r.charged_micros,r.debits
                FROM(@ROOTROWS(wanted)@
                  UNION ALL SELECT s.* FROM(@SMALLROWS()@) s WHERE use_roots AND roots IS NULL) r
                JOIN sets k ON k.id=r.dim_id
                WHERE CASE WHEN r.provider IS NULL THEN k.kind_unpriced ELSE k.kind END='item'
                UNION ALL
                SELECT e.kind,e.day,e.root_session_id,e.provider,e.model,e.payer,e.scheduled_task_id,e.root_channel_id,
                  e.root_agent_id,e.leaf_owner_subject,e.leaf_owner_membership,e.recorded_at,@MCOLS(e)@,e.charged_micros,e.debits
                FROM ex e WHERE roots IS NULL OR e.root_session_id=ANY(roots)) y
              WHERE roots IS NULL OR y.kind='item') x
            GROUP BY 1,2,3,4,5,6,7,8,9,10,11),
          items AS MATERIALIZED(
            SELECT c.day,c.root,c.provider,c.model,c.payer,c.scheduled_task_id,c.root_channel_id,c.root_agent_id,c.leaf_owner_subject,
              c.leaf_owner_membership,c.recorded_at,@MCOLS(c)@,c.charged_micros
            ,coalesce(c.leaf_owner_subject,c.leaf_owner_membership::text) AS person_key
            FROM combined c WHERE c.kind='item' AND(c.calls<>0 OR c.debits<>0)),
          -- The items read here are all of them unless filtered by root chat.
          thru_in AS(SELECT CASE WHEN roots IS NULL THEN(SELECT max(i.recorded_at) FROM items i) ELSE @THRUTOP()@ END AS top,
            (SELECT max(e.cut_at) FROM ex e) AS cut),
          @THRU(thru_in)@,
          hidden AS MATERIALIZED(
            SELECT c.kind,c.day,c.payer,
              CASE WHEN c.kind='private' THEN coalesce(c.leaf_owner_subject,c.leaf_owner_membership::text) END AS person_key,
              CASE WHEN c.kind='private' THEN c.leaf_owner_subject END AS name_subject,
              @MSUMAS(c)@,sum(c.charged_micros)::bigint AS charged_micros
            FROM combined c WHERE c.kind<>'item'
            GROUP BY 1,2,3,4,5
            HAVING sum(c.calls)<>0 OR sum(c.debits)<>0)
        SELECT jsonb_build_object('kind','item','occurredAt',i.day,'recordedAt',NULL::timestamptz,
            'workspaceId',w,'workspaceName',wname,'personal',personal,'provider',i.provider,'model',i.model,'payer',i.payer,
            'rootSessionId',CASE WHEN use_roots THEN i.root ELSE @NIL@ END,'rootTitle',CASE WHEN use_roots THEN(SELECT root.title FROM @SCHEMA@.sessions root
              WHERE root.account_id=a AND root.workspace_id=w AND root.id=i.root) END,
            'projectId',project.id,'projectName',project.name,'scheduleId',task.id,'scheduleName',task.name,
            'agentId',i.root_agent_id,'agentName',CASE WHEN agent.visibility='workspace'
              OR agent.owner_subject_id=subject_value OR agent.owner_subject_id=human_value THEN agent.name END,
            'person',CASE WHEN i.person_key IS NOT NULL THEN @PERSON(i.person_key)@ END,
            'personName',coalesce(u.name,access.subject_label),'you',i.leaf_owner_subject=subject_value,
            'm',jsonb_build_object(@MJSON(i)@,'chargedMicros',i.charged_micros),'collapsed',true)
        FROM items i
        LEFT JOIN @SCHEMA@.channels project ON project.id=i.root_channel_id AND project.account_id=a AND project.workspace_id=w
        LEFT JOIN @SCHEMA@.scheduled_tasks task ON task.id=i.scheduled_task_id AND task.account_id=a AND task.workspace_id=w
        LEFT JOIN @SCHEMA@.agents agent ON agent.id=i.root_agent_id AND agent.account_id=a
        LEFT JOIN @SCHEMA@.workspace_memberships access ON access.account_id=a AND access.workspace_id=w
          AND access.subject_id=i.leaf_owner_subject
        LEFT JOIN @SCHEMA@.auth_users u ON access.subject_id='user:'||u.id
        UNION ALL
        SELECT jsonb_build_object('kind',h.kind,'person',CASE WHEN h.kind='personal' THEN owner_key
              WHEN h.person_key IS NOT NULL THEN @PERSON(h.person_key)@ END,
            'personName',CASE WHEN h.kind='private' THEN coalesce(u.name,access.subject_label) END,
            'you',CASE WHEN h.kind='personal' THEN coalesce(personal_owner=subject_value,false) ELSE false END,
            'payer',h.payer,'workspaceId',CASE WHEN h.kind IN('restricted','service','deleted') AND shared THEN w END,
            'workspaceName',CASE WHEN h.kind IN('restricted','service','deleted') AND shared THEN wname END,
            'occurredAt',h.day,'recordedAt',NULL::timestamptz,'m',jsonb_build_object(@MJSON(h)@,'chargedMicros',h.charged_micros))
        FROM hidden h
        LEFT JOIN @SCHEMA@.workspace_memberships access ON access.account_id=a AND access.workspace_id=w
          AND access.subject_id=h.name_subject
        LEFT JOIN @SCHEMA@.auth_users u ON access.subject_id='user:'||u.id
        UNION ALL SELECT jsonb_build_object('kind','through','recordedAt',t.recorded_at) FROM thru t
          WHERE coalesce((q->>'series')::boolean,false)
        UNION ALL SELECT f.payload FROM facets f;
      END IF;
    END
    $fn$;
$create$::text);

  -- 1977's truncate handler; a TRUNCATE of the calls or the sessions also
  -- empties the root, axis and rank rollups.
  bodies := bodies || ($create$
CREATE OR REPLACE FUNCTION opengeni_insights_internal.insights_usage_charge_truncated() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', @SCHEMA@, 'opengeni_private', 'pg_temp'
    AS $fn$
    BEGIN
      IF TG_ARGV[0]='ledger' THEN
        DELETE FROM opengeni_private.insights_usage_charge_pending;
        DELETE FROM opengeni_private.insights_usage_charge_rollups;
      ELSIF TG_ARGV[0]='calls' THEN
        UPDATE opengeni_private.insights_usage_charge_rollup_scopes SET ready=false,backfilled_from=NULL
          WHERE ready OR backfilled_from IS NOT NULL;
      ELSIF TG_ARGV[0]='hourly' THEN
        DELETE FROM opengeni_private.insights_usage_call_deltas;
      END IF;
      -- Recorded sets hold site calls (from the calls) and chat attributes
      -- (from the sessions): either truncation drops them with the rollups.
      IF TG_ARGV[0] IN('calls','chats') THEN
        DELETE FROM opengeni_private.insights_usage_attr_changes;
        DELETE FROM opengeni_private.insights_usage_day_rollups;
        DELETE FROM opengeni_private.insights_usage_root_rollups;
        DELETE FROM opengeni_private.insights_usage_root_trees;
        DELETE FROM opengeni_private.insights_usage_axis_rollups;
        DELETE FROM opengeni_private.insights_usage_root_ranks;
        DELETE FROM opengeni_private.insights_usage_chat_dims;
        DELETE FROM opengeni_private.insights_usage_dims;
      END IF;
      UPDATE opengeni_private.insights_usage_day_rollup_scopes SET ready=false,backfilled_from=NULL,level_hours=NULL
        WHERE ready OR backfilled_from IS NOT NULL OR level_hours IS NOT NULL;
      RETURN NULL;
    END
    $fn$;
$create$::text);

  -- The worker's maintenance entry point, as 1977's, with each scope
  -- contained: a scope's fold (or backfill step) runs in its own
  -- subtransaction with a 1 s lock timeout. A scope whose fold fails, waits
  -- on a lock or runs out of the call's time is rolled back alone and backs
  -- off (2^failures seconds, at most an hour) in insights_usage_fold_backoff,
  -- with a warning the worker logs, and the pass moves on; a fold that ran
  -- out of time ends the pass there, with the cursor past that scope, and
  -- the call commits the other scopes' folds. A scope still backing off is
  -- skipped; once retried, it takes half the batch per failure, so a batch
  -- too large for the call's time shrinks until it fits, and keeps that
  -- batch until four successes in a row let it double again. A pass
  -- enters at most 63 scopes (one subtransaction each, within the 64 a
  -- backend caches) and looks at most at 1,000. Reads stay exact meanwhile
  -- (they add what is not folded).
  bodies := bodies || ($create$
CREATE OR REPLACE FUNCTION opengeni_private.maintain_insights_usage_charge_rollups_v1(max_rows integer, backfill boolean) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', @SCHEMA@, 'pg_temp'
    SET jit TO 'off'
    -- The worker calls this on one long-lived connection, where PL/pgSQL
    -- would switch to generic plans of its statements after a few calls;
    -- planned for small scopes, those take a large scope's fold from about
    -- 8 s to 29 s (and into its time limit). Every statement below is
    -- planned for its own scope.
    SET plan_cache_mode TO 'force_custom_plan'
    AS $fn$
    DECLARE
      nil constant uuid:='00000000-0000-0000-0000-000000000000';
      batch integer:=greatest(1,least(coalesce(max_rows,5000),50000));
      started timestamp with time zone:=clock_timestamp();
      scope record;
      done integer:=0;
      got integer;
      visited integer:=0;
      entered integer:=0;
      fails integer;
      waiting boolean;
      stepped boolean:=false;
      own_cursor boolean;
      wrapped boolean:=false;
      timed_out boolean:=false;
      failure text;
      ca uuid;
      cw uuid;
      start_a uuid;
      start_w uuid;
      next_a uuid;
      next_w uuid;
      prior_account text:=current_setting('opengeni.account_id',true);
      prior_workspace text:=current_setting('opengeni.workspace_id',true);
      prior_protocol text:=current_setting('opengeni.session_variable_set_attachments_v1',true);
      prior_lock_timeout text:=current_setting('lock_timeout');
    BEGIN
      LOCK TABLE @SCHEMA@.model_call_facts, @SCHEMA@.credit_ledger_entries, @SCHEMA@.sessions,
        opengeni_private.insights_usage_hourly_rollups IN ACCESS SHARE MODE;
      -- The folds read chats' attributes; this release writes sessions with
      -- variable set attachments, so its maintenance reads them too.
      PERFORM set_config('opengeni.session_variable_set_attachments_v1','1',true);
      IF coalesce(backfill,false) THEN
        FOR scope IN SELECT s.kind,s.account_id,s.workspace_id FROM(
            SELECT 'charge'::text AS kind,c.account_id,c.workspace_id FROM opengeni_private.insights_usage_charge_rollup_scopes c WHERE NOT c.ready
            UNION ALL SELECT 'day',d.account_id,d.workspace_id FROM opengeni_private.insights_usage_day_rollup_scopes d WHERE NOT d.ready
            UNION ALL SELECT 'day',d.account_id,d.workspace_id FROM opengeni_private.insights_usage_day_rollup_scopes d
              WHERE d.ready AND d.levels AND NOT d.levels_ready) s
            WHERE NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_fold_backoff b
              WHERE b.account_id=s.account_id AND b.workspace_key=coalesce(s.workspace_id,nil) AND b.retry_at>clock_timestamp())
            ORDER BY pg_catalog.random() LIMIT 63 LOOP
          SELECT b.failures INTO fails FROM opengeni_private.insights_usage_fold_backoff b
            WHERE b.account_id=scope.account_id AND b.workspace_key=coalesce(scope.workspace_id,nil);
          BEGIN
            PERFORM set_config('lock_timeout','1s',true);
            -- In this scope's tenant context, with the fact-read capability,
            -- the owner sees the calls of one workspace, private chats
            -- included, as insights_usage_hourly_raw does.
            PERFORM set_config('opengeni.account_id',scope.account_id::text,true),
              set_config('opengeni.workspace_id',coalesce(scope.workspace_id::text,''),true);
            IF scope.workspace_id IS NOT NULL THEN
              INSERT INTO opengeni_private.insights_fact_read_runtime_capabilities
                (backend_pid,transaction_id,capability_kind,account_id,workspace_id,subject_id,initiating_human_subject_id)
              VALUES(pg_backend_pid(),pg_current_xact_id(),'model_call_facts',scope.account_id,scope.workspace_id,NULL,NULL)
              ON CONFLICT(backend_pid,transaction_id,capability_kind) DO UPDATE SET
                account_id=excluded.account_id,workspace_id=excluded.workspace_id,
                subject_id=excluded.subject_id,initiating_human_subject_id=excluded.initiating_human_subject_id;
            END IF;
            -- A step reads at most two rows per fold row of the batch.
            IF scope.kind='charge' THEN
              stepped:=opengeni_insights_internal.insights_usage_charge_backfill_step(scope.account_id,scope.workspace_id,
                greatest(1,(batch*2)>>least(coalesce(fails,0),30))) IS NOT NULL;
            ELSE
              stepped:=opengeni_insights_internal.insights_usage_day_backfill_step(scope.account_id,scope.workspace_id,
                greatest(1,(batch*2)>>least(coalesce(fails,0),30))) IS NOT NULL;
            END IF;
            DELETE FROM opengeni_private.insights_fact_read_runtime_capabilities
              WHERE backend_pid=pg_backend_pid() AND transaction_id=pg_current_xact_id() AND capability_kind='model_call_facts';
            -- Only a step that advanced wins back a halving: one skipped
            -- (another pass holds the scope) proves nothing about its batch.
            IF fails IS NOT NULL AND stepped THEN
              UPDATE opengeni_private.insights_usage_fold_backoff b
                SET failures=b.failures-(b.wins>=3)::integer,wins=CASE WHEN b.wins>=3 THEN 0 ELSE b.wins+1 END,
                  retry_at=clock_timestamp()
                WHERE b.account_id=scope.account_id AND b.workspace_key=coalesce(scope.workspace_id,nil)
                RETURNING b.failures INTO fails;
              IF fails<=0 THEN
                DELETE FROM opengeni_private.insights_usage_fold_backoff b
                  WHERE b.account_id=scope.account_id AND b.workspace_key=coalesce(scope.workspace_id,nil);
              END IF;
            END IF;
          EXCEPTION WHEN query_canceled THEN
            timed_out:=true;
            failure:=SQLERRM;
          WHEN OTHERS THEN
            failure:=SQLERRM;
          END;
          IF failure IS NOT NULL THEN
            INSERT INTO opengeni_private.insights_usage_fold_backoff AS b(account_id,workspace_key,failures,retry_at,last_error)
            VALUES(scope.account_id,coalesce(scope.workspace_id,nil),1,clock_timestamp()+interval '1 second',left(failure,500))
            ON CONFLICT(account_id,workspace_key) DO UPDATE SET failures=b.failures+1,wins=0,
              retry_at=clock_timestamp()+least(interval '1 second'*power(2,least(b.failures,12)),interval '1 hour'),
              last_error=excluded.last_error
            RETURNING b.failures INTO fails;
            RAISE WARNING 'Insights usage rollups: % backfill step of scope %/% failed (its batch is now halved % times): %',
              scope.kind,scope.account_id,coalesce(scope.workspace_id,nil),fails,failure;
            failure:=NULL;
          END IF;
          EXIT WHEN stepped OR timed_out;
        END LOOP;
        PERFORM set_config('opengeni.account_id',coalesce(prior_account,''),true),
          set_config('opengeni.workspace_id',coalesce(prior_workspace,''),true),
          set_config('opengeni.session_variable_set_attachments_v1',coalesce(prior_protocol,''),true),
          set_config('lock_timeout',prior_lock_timeout,true);
        RETURN stepped::integer;
      END IF;
      SELECT c.account_id,c.workspace_key INTO ca,cw FROM opengeni_private.insights_usage_charge_fold_cursor c
        FOR UPDATE SKIP LOCKED;
      own_cursor:=FOUND;
      IF NOT own_cursor THEN ca:=gen_random_uuid(); cw:=nil; END IF;
      start_a:=ca;
      start_w:=cw;
      LOOP
        -- The next scope with queued rows after the last one folded; once
        -- wrapped around, no further than where the pass started, so a pass
        -- walks each queue index at most once, dead entries included.
        IF wrapped THEN
          SELECT o.account_id,o.workspace_key INTO next_a,next_w
          FROM((SELECT p.account_id,p.workspace_key FROM opengeni_private.insights_usage_charge_pending p
                WHERE(p.account_id,p.workspace_key)>(ca,cw) AND(p.account_id,p.workspace_key)<=(start_a,start_w)
                ORDER BY p.account_id,p.workspace_key LIMIT 1)
            UNION ALL(SELECT c.account_id,c.workspace_id FROM opengeni_private.insights_usage_charge_call_changes c
                WHERE(c.account_id,c.workspace_id)>(ca,cw) AND(c.account_id,c.workspace_id)<=(start_a,start_w)
                ORDER BY c.account_id,c.workspace_id LIMIT 1)
            UNION ALL(SELECT c.account_id,c.workspace_id FROM opengeni_private.insights_usage_call_deltas c
                WHERE(c.account_id,c.workspace_id)>(ca,cw) AND(c.account_id,c.workspace_id)<=(start_a,start_w)
                ORDER BY c.account_id,c.workspace_id LIMIT 1)
            UNION ALL(SELECT c.account_id,c.workspace_id FROM opengeni_private.insights_usage_attr_changes c
                WHERE(c.account_id,c.workspace_id)>(ca,cw) AND(c.account_id,c.workspace_id)<=(start_a,start_w)
                ORDER BY c.account_id,c.workspace_id LIMIT 1)) o
          ORDER BY 1,2 LIMIT 1;
        ELSE
          SELECT o.account_id,o.workspace_key INTO next_a,next_w
          FROM((SELECT p.account_id,p.workspace_key FROM opengeni_private.insights_usage_charge_pending p
                WHERE(p.account_id,p.workspace_key)>(ca,cw) ORDER BY p.account_id,p.workspace_key LIMIT 1)
            UNION ALL(SELECT c.account_id,c.workspace_id FROM opengeni_private.insights_usage_charge_call_changes c
                WHERE(c.account_id,c.workspace_id)>(ca,cw) ORDER BY c.account_id,c.workspace_id LIMIT 1)
            UNION ALL(SELECT c.account_id,c.workspace_id FROM opengeni_private.insights_usage_call_deltas c
                WHERE(c.account_id,c.workspace_id)>(ca,cw) ORDER BY c.account_id,c.workspace_id LIMIT 1)
            UNION ALL(SELECT c.account_id,c.workspace_id FROM opengeni_private.insights_usage_attr_changes c
                WHERE(c.account_id,c.workspace_id)>(ca,cw) ORDER BY c.account_id,c.workspace_id LIMIT 1)) o
          ORDER BY 1,2 LIMIT 1;
        END IF;
        IF NOT FOUND THEN
          EXIT WHEN wrapped;
          wrapped:=true;
          ca:=nil;
          cw:=nil;
          CONTINUE;
        END IF;
        ca:=next_a;
        cw:=next_w;
        visited:=visited+1;
        SELECT b.failures,b.retry_at>clock_timestamp() INTO fails,waiting FROM opengeni_private.insights_usage_fold_backoff b
          WHERE b.account_id=ca AND b.workspace_key=cw;
        IF coalesce(waiting,false) THEN
          EXIT WHEN visited>=1000;
          CONTINUE;
        END IF;
        entered:=entered+1;
        BEGIN
          PERFORM set_config('lock_timeout','1s',true);
          PERFORM set_config('opengeni.account_id',ca::text,true),
            set_config('opengeni.workspace_id',CASE WHEN cw=nil THEN '' ELSE cw::text END,true);
          IF cw<>nil THEN
            INSERT INTO opengeni_private.insights_fact_read_runtime_capabilities
              (backend_pid,transaction_id,capability_kind,account_id,workspace_id,subject_id,initiating_human_subject_id)
            VALUES(pg_backend_pid(),pg_current_xact_id(),'model_call_facts',ca,cw,NULL,NULL)
            ON CONFLICT(backend_pid,transaction_id,capability_kind) DO UPDATE SET
              account_id=excluded.account_id,workspace_id=excluded.workspace_id,
              subject_id=excluded.subject_id,initiating_human_subject_id=excluded.initiating_human_subject_id;
          END IF;
          got:=opengeni_insights_internal.insights_usage_charge_fold_scope(ca,cw,
            least(batch-done,greatest(1,batch>>least(coalesce(fails,0),30))));
          done:=done+got;
          DELETE FROM opengeni_private.insights_fact_read_runtime_capabilities
            WHERE backend_pid=pg_backend_pid() AND transaction_id=pg_current_xact_id() AND capability_kind='model_call_facts';
          -- Only a fold that took work wins back a halving: one skipped
          -- (another pass holds the scope) proves nothing about its batch.
          IF fails IS NOT NULL AND got>0 THEN
            UPDATE opengeni_private.insights_usage_fold_backoff b
              SET failures=b.failures-(b.wins>=3)::integer,wins=CASE WHEN b.wins>=3 THEN 0 ELSE b.wins+1 END,
                retry_at=clock_timestamp()
              WHERE b.account_id=ca AND b.workspace_key=cw
              RETURNING b.failures INTO fails;
            IF fails<=0 THEN
              DELETE FROM opengeni_private.insights_usage_fold_backoff b WHERE b.account_id=ca AND b.workspace_key=cw;
            END IF;
          END IF;
        EXCEPTION WHEN query_canceled THEN
          timed_out:=true;
          failure:=SQLERRM;
        WHEN OTHERS THEN
          failure:=SQLERRM;
        END;
        IF failure IS NOT NULL THEN
          INSERT INTO opengeni_private.insights_usage_fold_backoff AS b(account_id,workspace_key,failures,retry_at,last_error)
          VALUES(ca,cw,1,clock_timestamp()+interval '1 second',left(failure,500))
          ON CONFLICT(account_id,workspace_key) DO UPDATE SET failures=b.failures+1,wins=0,
            retry_at=clock_timestamp()+least(interval '1 second'*power(2,least(b.failures,12)),interval '1 hour'),
            last_error=excluded.last_error
          RETURNING b.failures INTO fails;
          RAISE WARNING 'Insights usage rollups: fold of scope %/% failed (its batch is now halved % times): %',ca,cw,fails,failure;
          failure:=NULL;
        END IF;
        EXIT WHEN timed_out OR done>=batch OR entered>=63 OR visited>=1000 OR clock_timestamp()-started>=interval '10 seconds';
      END LOOP;
      IF own_cursor THEN
        UPDATE opengeni_private.insights_usage_charge_fold_cursor SET account_id=ca,workspace_key=cw;
      END IF;
      PERFORM set_config('opengeni.account_id',coalesce(prior_account,''),true),
        set_config('opengeni.workspace_id',coalesce(prior_workspace,''),true),
        set_config('opengeni.session_variable_set_attachments_v1',coalesce(prior_protocol,''),true),
        set_config('lock_timeout',prior_lock_timeout,true);
      RETURN done;
    END
    $fn$;
$create$::text);

  -- Expand the fragments (they may name others), then the plain tokens.
  FOR i IN 1..cardinality(bodies) LOOP
    body := bodies[i];
    FOR depth IN 1..6 LOOP
      EXIT WHEN body !~ '@[A-Z]+\([^()@]*\)@';
      FOR tok IN SELECT DISTINCT m[1] AS name, m[2] AS alias FROM regexp_matches(body, '@([A-Z]+)\(([^()@]*)\)@', 'g') m LOOP
        IF NOT tpl ? tok.name THEN RAISE EXCEPTION 'insights spend scale: unknown fragment %', tok.name; END IF;
        body := replace(body, '@'||tok.name||'('||tok.alias||')@', replace(tpl->>tok.name, '$P', tok.alias));
      END LOOP;
    END LOOP;
    IF body ~ '@[A-Z]+\([^()@]*\)@' THEN RAISE EXCEPTION 'insights spend scale: fragments nest too deep'; END IF;
    body := replace(replace(replace(replace(replace(body, '@SCHEMA@', quote_ident(data_schema)), '@OWNER_CHECK@', owner_check),
      '@NIL@', $sql$'00000000-0000-0000-0000-000000000000'::uuid$sql$), '@MAXID@', '9223372036854775807'), '@TREE@', '64');
    IF body ~ '@[A-Z_]+@' THEN RAISE EXCEPTION 'insights spend scale: unexpanded token in %', left(body, 200); END IF;
    EXECUTE body;
  END LOOP;
END
$install$;

REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_levels(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_level_threshold() FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_chat_sets_of(uuid, uuid, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_level_due(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_reader(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_axis_apply(uuid, uuid, opengeni_private.insights_usage_axis_rollups[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_settle(uuid, uuid, opengeni_private.insights_usage_root_rollups[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_classify(uuid, uuid, bigint[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_root_parts(uuid, uuid, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_apply_levels(uuid, uuid, opengeni_private.insights_usage_day_rollups[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_rank_apply(uuid, uuid, opengeni_private.insights_usage_root_ranks[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_root_apply(uuid, uuid, opengeni_private.insights_usage_root_rollups[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_root_trees_grow(uuid, uuid, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_root_trees_build(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_apply_rooted(uuid, uuid, opengeni_private.insights_usage_root_rollups[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_extra(uuid, uuid, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_group_key(jsonb, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_payloads_v2(uuid, uuid, text, timestamp with time zone, timestamp with time zone, boolean, boolean, text, text, boolean, boolean) FROM PUBLIC;

-- Spend's readers only read. As VOLATILE functions (1977 declared none
-- otherwise) each statement of theirs took its own snapshot, so 1977's
-- payloads read the folded day rollups in one snapshot and the queues not
-- folded yet (insights_usage_day_inputs) in a later one: a fold that
-- committed in between was missing from both. STABLE, every function of a
-- read sees the snapshot of the statement that called it.
ALTER FUNCTION opengeni_insights_internal.insights_usage_day_payloads(uuid, uuid, text, timestamp with time zone, timestamp with time zone, boolean, boolean, text, text, boolean, boolean) STABLE;
ALTER FUNCTION opengeni_insights_internal.insights_usage_day_inputs(uuid, uuid, timestamp with time zone, timestamp with time zone) STABLE;
ALTER FUNCTION opengeni_insights_internal.insights_usage_day_unassigned(uuid, timestamp with time zone, timestamp with time zone) STABLE;
ALTER FUNCTION opengeni_insights_internal.insights_usage_amount_inputs(uuid, uuid, timestamp with time zone, timestamp with time zone, text) STABLE;
ALTER FUNCTION opengeni_insights_internal.insights_usage_day_payloads_v2(uuid, uuid, text, timestamp with time zone, timestamp with time zone, boolean, boolean, text, text, boolean, boolean) STABLE;

-- 1977's readers take the first whole UTC day after a ragged window start
-- as that day's start plus interval '1 day'. Added to a timestamptz, a
-- calendar day counts in the session's TimeZone: on a session in
-- America/New_York a day across a DST change is 23 or 25 hours, so the
-- first whole "day" started an hour off a UTC midnight and the window's edge
-- and its whole days overlapped or left an hour out. A UTC day is always 24
-- hours. Patched in place at exact anchors (signature, owner, grants,
-- settings and STABLE kept); a definition that no longer matches fails the
-- migration.
DO $utc_days$
DECLARE
  routines constant regprocedure[] := ARRAY[
    'opengeni_insights_internal.insights_usage_day_inputs(uuid,uuid,timestamptz,timestamptz)'::regprocedure,
    'opengeni_insights_internal.insights_usage_day_payloads(uuid,uuid,text,timestamptz,timestamptz,boolean,boolean,text,text,boolean,boolean)'::regprocedure,
    'opengeni_insights_internal.insights_usage_day_unassigned(uuid,timestamptz,timestamptz)'::regprocedure];
  anchor constant text := $old$ELSE(date_trunc('day',lo AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')+interval '1 day' END;$old$;
  replacement constant text := $new$ELSE(date_trunc('day',lo AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')+interval '24 hours' END;$new$;
  definition text;
  i integer;
BEGIN
  FOR i IN 1..cardinality(routines) LOOP
    definition := pg_catalog.pg_get_functiondef(routines[i]);
    IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchor, '')))
      <> pg_catalog.length(anchor) THEN
      RAISE EXCEPTION 'insights spend scale: % changed near: %', routines[i], anchor;
    END IF;
    definition := pg_catalog.replace(definition, anchor, replacement);
    IF definition ~* $re$interval\s*'[0-9]+\s*(day|days|mon|mons|month|months|week|weeks|year|years)'$re$ THEN
      RAISE EXCEPTION 'insights spend scale: % still adds a calendar interval', routines[i];
    END IF;
    EXECUTE definition;
  END LOOP;
END
$utc_days$;

-- Spend's reader calls the single-pass payloads when the caller sets the
-- new protocol and the scope's levels are whole, and 1977's otherwise (the
-- previous release, smaller scopes, and levels still being backfilled); a
-- root chat read of a scope without them reads per chat
-- (insights_usage_day_reader). Patched
-- in place at exact anchors, as 1977 did; a definition that no longer
-- matches fails the migration.
DO $reader$
DECLARE
  usage_rows regprocedure := 'opengeni_private.insights_scoped_usage_rows(uuid,uuid,timestamptz,timestamptz,text,uuid[],boolean)'::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(usage_rows);
  anchors constant text[] := ARRAY[
    $old$            IF day_rollups AND opengeni_insights_internal.insights_usage_day_ready(a,w.id) THEN
$old$,
    $old$              RETURN QUERY SELECT x.payload FROM opengeni_insights_internal.insights_usage_day_payloads(a,w.id,w.name,p_since,p_until,
                p_workspace IS NULL,owner_index IS NOT NULL,owner_key,personal_owners[owner_index],detail_allowed,w.id=ANY(shared_ids)) x;
$old$];
  replacements constant text[] := ARRAY[
    $new$            IF day_rollups AND opengeni_insights_internal.insights_usage_day_reader(a,w.id)>0 THEN
$new$,
    $new$              IF opengeni_insights_internal.insights_usage_day_reader(a,w.id)=2 THEN
                RETURN QUERY SELECT x.payload FROM opengeni_insights_internal.insights_usage_day_payloads_v2(a,w.id,w.name,p_since,p_until,
                  p_workspace IS NULL,owner_index IS NOT NULL,owner_key,personal_owners[owner_index],detail_allowed,w.id=ANY(shared_ids)) x;
              ELSE
              RETURN QUERY SELECT x.payload FROM opengeni_insights_internal.insights_usage_day_payloads(a,w.id,w.name,p_since,p_until,
                p_workspace IS NULL,owner_index IS NOT NULL,owner_key,personal_owners[owner_index],detail_allowed,w.id=ANY(shared_ids)) x;
              END IF;
$new$];
  i integer;
BEGIN
  FOR i IN 1..cardinality(anchors) LOOP
    IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchors[i], '')))
      <> pg_catalog.length(anchors[i]) THEN
      RAISE EXCEPTION 'insights spend scale: % changed near: %', usage_rows, anchors[i];
    END IF;
    definition := pg_catalog.replace(definition, anchors[i], replacements[i]);
  END LOOP;
  EXECUTE definition;
END
$reader$;

-- The truncate handler has a new body: it begins with the owner trigger
-- guard again, as 1977 wraps every SECURITY DEFINER trigger function of the
-- rollups (a body already guarded is left as it is).
DO $guard$
DECLARE
  guard constant text :=
    E'BEGIN\n'
    '  -- Opengeni: an owner trigger lends its owner''s rights to no other table owner.\n'
    '  IF NOT EXISTS (\n'
    '    SELECT 1 FROM pg_catalog.pg_class relation\n'
    '    WHERE relation.oid OPERATOR(pg_catalog.=) TG_RELID\n'
    '      AND pg_catalog.pg_has_role(relation.relowner, CURRENT_USER, ''USAGE'')\n'
    '  ) THEN\n'
    '    RAISE EXCEPTION ''trigger % runs only on tables whose owner holds its function''''s rights'', TG_NAME\n'
    '      USING ERRCODE = ''42501'';\n'
    '  END IF;\n';
  routine record;
  body text;
  definition text;
  original_path constant text := pg_catalog.current_setting('search_path');
BEGIN
  -- Render every name fully qualified.
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog', true);
  FOR routine IN
    SELECT p.oid, p.oid::pg_catalog.regprocedure::text AS signature, p.prosrc AS source
    FROM pg_catalog.pg_proc p
    WHERE p.pronamespace = 'opengeni_insights_internal'::pg_catalog.regnamespace
      AND p.prosecdef AND p.prorettype = 'pg_catalog.trigger'::pg_catalog.regtype
    ORDER BY 2
  LOOP
    CONTINUE WHEN pg_catalog.starts_with(routine.source, guard);
    body := pg_catalog.rtrim(routine.source, E' \t\r\n');
    definition := pg_catalog.pg_get_functiondef(routine.oid);
    IF body ~ '(^|\n)\s*#' OR body !~* '(^|\s)END(\s+[a-z_][a-z0-9_]*)?\s*;?$'
      OR pg_catalog.strpos(definition, routine.source) = 0
      OR pg_catalog.strpos(
        pg_catalog.substr(definition, pg_catalog.strpos(definition, routine.source) + 1),
        routine.source) <> 0
    THEN
      RAISE EXCEPTION 'insights rollups: trigger function % cannot be guarded', routine.signature;
    END IF;
    IF pg_catalog.right(body, 1) <> ';' THEN
      body := body || ';';
    END IF;
    EXECUTE pg_catalog.replace(definition, routine.source, guard || body || E'\nEND\n');
  END LOOP;
  PERFORM pg_catalog.set_config('search_path', original_path, true);
END
$guard$;
