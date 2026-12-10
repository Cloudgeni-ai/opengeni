-- deployment-mode: rolling
-- online-safety-exception: explicit-lock: CREATE TRIGGER takes SHARE ROW EXCLUSIVE on sessions, the calls and their hourly rollups anyway; taking it first on every table this migration locks, in the order an account deletion and a call write lock them, with 300 ms retried attempts, makes a writer wait briefly instead of deadlocking
-- online-safety-exception: unbatched-data: inserts one not-ready scope row per managed account and per workspace (a few thousand in production, no call or session read) under the trigger locks; the day sums are filled online by the worker's batched backfill steps.
-- Spend over 30, 90 and 365 days reads daily sums per kind of chat instead
-- of one row per chat.
--
-- With the charge rollups (1972), Spend still read one row per chat, hour
-- and call identity for every chat of the window, and classified each row
-- against every chat of the workspace (visibility, owner, project, agent,
-- site audience), so its cost grew with the chats in the window: 30 days of
-- a workspace with 2M chats a year read in about 8 s, 365 days timed out.
--
-- What a viewer sees of a chat's usage depends only on a few attributes of
-- the chat and of its root chat, never on which chat it is (except when
-- grouping by root chat). opengeni_private.insights_usage_dims holds each
-- distinct set of those attributes once per workspace: whether the chat and
-- its root exist, their visibility, owner (membership and subject), site
-- audience (restricted, site owner), the root's project and agent, and
-- whether the chat made calls from a site. insights_usage_chat_dims maps
-- each chat with usage to its set, and insights_usage_day_rollups sums the
-- calls' measures and the charges per account, workspace, UTC day,
-- attribute set, provider, model, payer and schedule. A year of a busy
-- workspace is a few hundred thousand rows whatever its number of chats.
--
-- Exact at every moment. Writers only append, as for the charges:
-- * the hourly call rollups (insights_usage_hourly_rollups) get a row
--   trigger that queues each change of a row (the new values minus the old)
--   in insights_usage_call_deltas;
-- * sessions get row triggers that queue the chat in
--   insights_usage_attr_changes when one of the attributes changes, when it
--   is inserted or deleted, and calls with a site queue their chat when
--   inserted, deleted or moved.
-- The worker folds them under each scope's charge fold lock, in the charge
-- fold's transaction: the chats whose attributes changed move their folded
-- amounts (their hourly call rows minus their queued call deltas plus their
-- charge rollups) from their recorded set to their new one; the charge
-- deltas and the queued call deltas are added under each chat's set. So for
-- every chat the day rollups hold exactly its folded amounts under its
-- recorded set. A reader adds, in the same snapshot, the call deltas and
-- charges not folded yet, and for each chat whose attributes changed since
-- (or whose root's did) swaps its folded amounts from the recorded set to
-- its current attributes; it classifies those per-chat rows, and the
-- ragged edges of the window, by looking up only those chats. Days are UTC
-- days; only day buckets read them.
--
-- Readiness is per scope in insights_usage_day_rollup_scopes, backfilled
-- newest first by the worker as the charge rollups are: a range of days
-- gets its call rows minus its queued call deltas plus its charge rollups,
-- under each chat's set, minus what the day rollups hold, in one snapshot
-- under the scope's fold lock. Spend reads the day rollups for a workspace
-- only when both its day and charge scopes are ready, the request is for day
-- buckets, and the caller asked for them (opengeni.insights_usage_day_rollups
-- = on, which the release that knows them sets unless it groups or filters
-- by root chat); otherwise it reads as before.
--
-- One documented difference: a day row's latest recording time never goes
-- down, so after a chat's calls are deleted or the chat is hidden from a
-- viewer, "data through" can show a later time than the per-chat read did.
-- Amounts, groups, series and facets are the same.
--
-- Rolling: new owner-only tables and routines; triggers on sessions, the
-- calls and the hourly call rollups that only insert; the charge fold,
-- charge apply, truncate handler and maintenance definer get new bodies with
-- the same signatures, owner and grants; Spend's reader gets an anchored
-- patch. The previous release never sets the reader's switch and cannot run
-- the maintenance definer (its EXECUTE is still withheld), so it reads as
-- before.
SET LOCAL statement_timeout = '5min';

DO $lock$
DECLARE attempt integer;
BEGIN
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
      LOCK TABLE managed_accounts, workspaces, sessions, model_call_facts, opengeni_private.insights_usage_hourly_rollups
        IN SHARE ROW EXCLUSIVE MODE;
      PERFORM 1 FROM managed_accounts FOR KEY SHARE;
      PERFORM 1 FROM workspaces FOR KEY SHARE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END
$lock$;

-- What a viewer's classification of a chat's usage depends on, for one chat.
-- Absent sessions have null fields. site_calls is only computed when the
-- chat or its root may be hidden (absent or site restricted), else false.
CREATE TYPE opengeni_private.insights_usage_chat_attrs AS (
    session_id uuid,
    root_session_id uuid,
    leaf_present boolean,
    leaf_visibility text,
    leaf_owner_membership uuid,
    leaf_owner_subject text,
    leaf_site_restricted boolean,
    leaf_site_owner text,
    root_present boolean,
    root_visibility text,
    root_owner_membership uuid,
    root_owner_subject text,
    root_site_restricted boolean,
    root_site_owner text,
    root_channel_id uuid,
    root_agent_id uuid,
    site_calls boolean
);

CREATE TABLE opengeni_private.insights_usage_dims (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id uuid NOT NULL,
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    -- The attributes below as one record text, so a set is found by equality.
    attrs_key text NOT NULL,
    leaf_present boolean NOT NULL,
    leaf_visibility text,
    leaf_owner_membership uuid,
    leaf_owner_subject text,
    leaf_site_restricted boolean,
    leaf_site_owner text,
    root_present boolean NOT NULL,
    root_visibility text,
    root_owner_membership uuid,
    root_owner_subject text,
    root_site_restricted boolean,
    root_site_owner text,
    root_channel_id uuid,
    root_agent_id uuid,
    site_calls boolean NOT NULL,
    CONSTRAINT insights_usage_dims_key UNIQUE (account_id, workspace_id, attrs_key)
);
CREATE INDEX insights_usage_dims_workspace_idx ON opengeni_private.insights_usage_dims (workspace_id);
COMMENT ON TABLE opengeni_private.insights_usage_dims IS
  'Distinct chat attribute sets that decide how a viewer sees usage, per workspace (1977).';

CREATE TABLE opengeni_private.insights_usage_chat_dims (
    account_id uuid NOT NULL,
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    session_id uuid NOT NULL,
    -- The chat's root when its set was recorded (null when it had no session).
    root_session_id uuid,
    dim_id bigint NOT NULL,
    PRIMARY KEY (account_id, workspace_id, session_id)
);
-- A root's change moves its chats: they are found by their recorded root.
CREATE INDEX insights_usage_chat_dims_root_idx
  ON opengeni_private.insights_usage_chat_dims (account_id, workspace_id, root_session_id);
CREATE INDEX insights_usage_chat_dims_workspace_idx ON opengeni_private.insights_usage_chat_dims (workspace_id);
COMMENT ON TABLE opengeni_private.insights_usage_chat_dims IS
  'Each chat with usage and the attribute set its folded day rollup amounts are recorded under (1977).';

CREATE TABLE opengeni_private.insights_usage_day_rollups (
    account_id uuid NOT NULL REFERENCES managed_accounts(id) ON DELETE CASCADE,
    -- The workspace; null for the account's debits without one (dim_id null).
    workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE,
    day timestamp with time zone NOT NULL,
    dim_id bigint,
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
    CONSTRAINT insights_usage_day_rollups_key UNIQUE NULLS NOT DISTINCT
      (account_id, workspace_id, day, dim_id, provider, model, payer, scheduled_task_id)
);
CREATE INDEX insights_usage_day_rollups_workspace_idx
  ON opengeni_private.insights_usage_day_rollups (workspace_id) WHERE workspace_id IS NOT NULL;
COMMENT ON TABLE opengeni_private.insights_usage_day_rollups IS
  'Daily sums of calls and charges per chat attribute set, provider, model, payer and schedule (1977). Read only for a ready scope.';

CREATE TABLE opengeni_private.insights_usage_day_rollup_scopes (
    account_id uuid NOT NULL REFERENCES managed_accounts(id) ON DELETE CASCADE,
    workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE,
    ready boolean NOT NULL DEFAULT false,
    -- Days from here on are complete (backfilled newest first).
    backfilled_from timestamp with time zone,
    CONSTRAINT insights_usage_day_rollup_scopes_key UNIQUE NULLS NOT DISTINCT (account_id, workspace_id)
);
CREATE INDEX insights_usage_day_rollup_scopes_workspace_idx
  ON opengeni_private.insights_usage_day_rollup_scopes (workspace_id) WHERE workspace_id IS NOT NULL;
CREATE INDEX insights_usage_day_rollup_scopes_backfill_idx
  ON opengeni_private.insights_usage_day_rollup_scopes (account_id) WHERE NOT ready;
COMMENT ON TABLE opengeni_private.insights_usage_day_rollup_scopes IS
  'Per account and workspace: whether insights_usage_day_rollups holds all usage (1977).';

-- The queues have no foreign keys, so an append checks no parent row.
CREATE TABLE opengeni_private.insights_usage_call_deltas (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    hour timestamp with time zone NOT NULL,
    session_id uuid,
    provider text NOT NULL,
    model text NOT NULL,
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
    "listOutput" bigint NOT NULL
);
-- A fold reads a scope's rows in id order, as a row comparison.
CREATE INDEX insights_usage_call_deltas_scope_idx
  ON opengeni_private.insights_usage_call_deltas (account_id, workspace_id, id);
-- A chat's queued deltas, for a move or a reader's swap.
CREATE INDEX insights_usage_call_deltas_chat_idx
  ON opengeni_private.insights_usage_call_deltas (account_id, workspace_id, session_id);
COMMENT ON TABLE opengeni_private.insights_usage_call_deltas IS
  'Changes of hourly call rollup rows not folded into insights_usage_day_rollups yet (1977).';

CREATE TABLE opengeni_private.insights_usage_attr_changes (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    session_id uuid NOT NULL
);
CREATE INDEX insights_usage_attr_changes_scope_idx
  ON opengeni_private.insights_usage_attr_changes (account_id, workspace_id, id);
COMMENT ON TABLE opengeni_private.insights_usage_attr_changes IS
  'Chats whose attributes may have changed and whose day rollup amounts have not moved yet (1977).';

REVOKE ALL ON TABLE opengeni_private.insights_usage_dims FROM PUBLIC;
REVOKE ALL ON TABLE opengeni_private.insights_usage_chat_dims FROM PUBLIC;
REVOKE ALL ON TABLE opengeni_private.insights_usage_day_rollups FROM PUBLIC;
REVOKE ALL ON TABLE opengeni_private.insights_usage_day_rollup_scopes FROM PUBLIC;
REVOKE ALL ON TABLE opengeni_private.insights_usage_call_deltas FROM PUBLIC;
REVOKE ALL ON TABLE opengeni_private.insights_usage_attr_changes FROM PUBLIC;
REVOKE ALL ON TYPE opengeni_private.insights_usage_chat_attrs FROM PUBLIC;

-- Under the trigger locks: every scope that can have earlier usage.
INSERT INTO opengeni_private.insights_usage_day_rollup_scopes (account_id, workspace_id)
SELECT account.id, NULL::uuid FROM managed_accounts account
UNION ALL
SELECT workspace.account_id, workspace.id FROM workspaces workspace
ORDER BY 1, 2;

DO $install$
DECLARE
  data_schema text := current_schema();
  nil constant text := $sql$'00000000-0000-0000-0000-000000000000'::uuid$sql$;
  maxid constant text := '9223372036854775807';
  measures constant text[] := ARRAY['calls','tokenKnownCalls','cacheKnownCalls','cacheWriteKnownCalls','listClassKnownCalls',
    'uncachedInput','cacheRead','cacheWrite','output','reasoning','listMicros','pricedCalls','listApproxCalls',
    'listUncachedInput','listCacheRead','listCacheWrite','listOutput'];
  owner_check text;
  -- Templates over the 17 call measures; $P is the row alias.
  m_cols text;
  m_neg text;
  m_sum text;
  m_sum_as text;
  m_zero text;
  m_json text;
  m_json_input text;
  m_set text;
  m_is_zero text;
  m_diff text;
  m_changed text;
  m_types text;
  day_of text := $sql$date_trunc('day',$P AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'$sql$;
  attr_cols constant text := 'leaf_present,leaf_visibility,leaf_owner_membership,leaf_owner_subject,leaf_site_restricted,leaf_site_owner,'
    'root_present,root_visibility,root_owner_membership,root_owner_subject,root_site_restricted,root_site_owner,root_channel_id,root_agent_id,site_calls';
  attr_types constant text := 'leaf_present boolean,leaf_visibility text,leaf_owner_membership uuid,leaf_owner_subject text,'
    'leaf_site_restricted boolean,leaf_site_owner text,root_present boolean,root_visibility text,root_owner_membership uuid,'
    'root_owner_subject text,root_site_restricted boolean,root_site_owner text,root_channel_id uuid,root_agent_id uuid,site_calls boolean';
  t_attrs text;
  d_attrs text;
  -- How a viewer sees a row or attribute set ($P), and its kind ($S the
  -- seen row, $U whether it has no provider): one text for both, so the
  -- per-set and per-row readings cannot differ.
  seen_tpl constant text := $sql$
            -- Never null: a null comparison would read as neither seen nor unseen.
            coalesce($P.leaf_present AND(NOT $P.leaf_site_restricted OR subject_value IS NULL OR $P.leaf_site_owner=subject_value
              OR $P.leaf_site_owner=human_value),false) AS leaf_seen,
            coalesce($P.root_present AND(NOT $P.root_site_restricted OR subject_value IS NULL OR $P.root_site_owner=subject_value
              OR $P.root_site_owner=human_value),false) AS root_seen,
            subject_value IS NULL OR $P.leaf_visibility='workspace_shared'
              OR coalesce(($P.leaf_owner_membership::text||':'||$P.leaf_owner_subject)=ANY(keys),false) AS leaf_actor,
            subject_value IS NULL OR $P.root_visibility='workspace_shared'
              OR coalesce(($P.root_owner_membership::text||':'||$P.root_owner_subject)=ANY(keys),false) AS root_actor$sql$;
  kind_tpl constant text := $sql$CASE WHEN org AND personal AND NOT detail_allowed THEN 'personal'
              WHEN $S.leaf_seen AND $S.leaf_visibility='user_private' AND(NOT $S.leaf_actor OR NOT detail_allowed) THEN 'private'
              WHEN $S.leaf_seen AND NOT detail_allowed THEN 'restricted'
              WHEN $U THEN 'restricted'
              WHEN(NOT $S.leaf_seen OR NOT $S.root_seen) AND $S.site_calls THEN 'restricted'
              WHEN NOT $S.leaf_seen OR NOT $S.root_seen THEN 'deleted'
              WHEN NOT $S.leaf_actor OR NOT $S.root_actor THEN 'restricted' ELSE 'item' END$sql$;
  site_sources text[];
  event_names constant text[] := ARRAY['insert', 'delete', 'update'];
  live_call text;
  i int;
BEGIN
  owner_check := pg_catalog.format($sql$IF current_user IS DISTINCT FROM pg_get_userbyid((SELECT relowner FROM pg_class
          WHERE oid='%1$s.credit_ledger_entries'::regclass)) THEN
        RAISE EXCEPTION 'Insights day rollups are owner-maintained only' USING ERRCODE='42501'; END IF;$sql$, data_schema);
  SELECT string_agg('$P.'||quote_ident(m),',' ORDER BY o),string_agg('-$P.'||quote_ident(m),',' ORDER BY o),
    string_agg('sum($P.'||quote_ident(m)||')::bigint',',' ORDER BY o),
    string_agg('sum($P.'||quote_ident(m)||')::bigint AS '||quote_ident(m),',' ORDER BY o),
    string_agg('0::bigint',',' ORDER BY o),string_agg(quote_literal(m)||',$P.'||quote_ident(m),',' ORDER BY o),
    string_agg('(($P->>'||quote_literal(m)||')::bigint)',',' ORDER BY o),
    string_agg(quote_ident(m)||'=r.'||quote_ident(m)||'+excluded.'||quote_ident(m),',' ORDER BY o),
    string_agg('$P.'||quote_ident(m)||'=0',' AND ' ORDER BY o),
    string_agg('NEW.'||quote_ident(m)||'-OLD.'||quote_ident(m),',' ORDER BY o),
    string_agg('NEW.'||quote_ident(m)||'<>OLD.'||quote_ident(m),' OR ' ORDER BY o),
    string_agg(quote_ident(m)||' bigint',',' ORDER BY o)
  INTO m_cols,m_neg,m_sum,m_sum_as,m_zero,m_json,m_json_input,m_set,m_is_zero,m_diff,m_changed,m_types
  FROM unnest(measures) WITH ORDINALITY u(m,o);
  SELECT string_agg('t.'||c,','),string_agg('d.'||c,',') INTO t_attrs,d_attrs FROM unnest(string_to_array(attr_cols,',')) c;
  live_call := pg_catalog.format($sql$EXISTS(SELECT 1 FROM %1$I.workspaces live WHERE live.id=x.workspace_id AND live.account_id=x.account_id)$sql$,
    data_schema);

  -- The record text of a chat's attributes (not its ids): a set's key.
  EXECUTE $create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_dim_key(t opengeni_private.insights_usage_chat_attrs) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT ROW(t.leaf_present,t.leaf_visibility,t.leaf_owner_membership,t.leaf_owner_subject,t.leaf_site_restricted,t.leaf_site_owner,
    t.root_present,t.root_visibility,t.root_owner_membership,t.root_owner_subject,t.root_site_restricted,t.root_site_owner,
    t.root_channel_id,t.root_agent_id,t.site_calls)::text
    $$;
  $create$;

  -- The attributes of some chats of one workspace, read in the caller's
  -- snapshot (stable), each chat and its root by primary key, and the
  -- chat's site calls only when the chat or its root may be hidden from a
  -- viewer (absent or site restricted): exactly what Spend's per-chat read
  -- classifies a chat by. A null id is a call or charge without a chat.
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_chat_attrs_of(a uuid, w uuid, ids uuid[])
    RETURNS SETOF opengeni_private.insights_usage_chat_attrs
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $$
      SELECT x.id,l.root_session_id,l.id IS NOT NULL,l.visibility,l.owner_organization_membership_id,l.owner_subject_id,
        l.site_access_root_id IS NOT NULL,l.site_owner_subject_id,
        r.id IS NOT NULL,r.visibility,r.owner_organization_membership_id,r.owner_subject_id,
        r.site_access_root_id IS NOT NULL,r.site_owner_subject_id,r.channel_id,r.agent_id,
        CASE WHEN l.id IS NULL OR r.id IS NULL OR l.site_access_root_id IS NOT NULL OR r.site_access_root_id IS NOT NULL
          THEN EXISTS(SELECT 1 FROM %1$I.model_call_facts sf WHERE sf.account_id=a AND sf.workspace_id=w
            AND sf.session_id=x.id AND sf.site_id IS NOT NULL)
          ELSE false END
      FROM(SELECT DISTINCT u.id FROM unnest(ids) u(id)) x
      LEFT JOIN LATERAL(SELECT s.id,s.root_session_id,s.visibility,s.owner_organization_membership_id,s.owner_subject_id,
          s.site_access_root_id,s.site_owner_subject_id FROM %1$I.sessions s
        WHERE s.account_id=a AND s.workspace_id=w AND s.id=x.id OFFSET 0) l ON true
      LEFT JOIN LATERAL(SELECT s.id,s.visibility,s.owner_organization_membership_id,s.owner_subject_id,
          s.site_access_root_id,s.site_owner_subject_id,s.channel_id,s.agent_id FROM %1$I.sessions s
        WHERE s.account_id=a AND s.workspace_id=w AND s.id=l.root_session_id OFFSET 0) r ON true
    $$;
  $create$, data_schema);

  -- The set of an absent chat without site calls (also the set of calls and
  -- charges without a chat), created when missing. Folds and steps only.
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_absent_dim(a uuid, w uuid) RETURNS bigint
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    AS $$
    DECLARE k text:=opengeni_insights_internal.insights_usage_dim_key(
        ROW(NULL,NULL,false,NULL,NULL,NULL,false,NULL,false,NULL,NULL,NULL,false,NULL,NULL,NULL,false)::opengeni_private.insights_usage_chat_attrs);
      found_id bigint;
    BEGIN
      SELECT d.id INTO found_id FROM opengeni_private.insights_usage_dims d WHERE d.account_id=a AND d.workspace_id=w AND d.attrs_key=k;
      IF found_id IS NULL THEN
        INSERT INTO opengeni_private.insights_usage_dims(account_id,workspace_id,attrs_key,leaf_present,leaf_site_restricted,
          root_present,root_site_restricted,site_calls)
        VALUES(a,w,k,false,false,false,false,false) RETURNING id INTO found_id;
      END IF;
      RETURN found_id;
    END
    $$;
  $create$, data_schema);

  -- Records a set for each chat of ids that has none yet, from its current
  -- attributes. Only folds and steps call it, under the scope's fold lock.
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_chat_dims_ensure(a uuid, w uuid, ids uuid[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $$
    DECLARE missing opengeni_private.insights_usage_chat_attrs[];
    BEGIN
      %2$s
      missing:=ARRAY(SELECT t FROM opengeni_insights_internal.insights_usage_chat_attrs_of(a,w,ARRAY(
          SELECT DISTINCT x.id FROM unnest(ids) x(id) WHERE x.id IS NOT NULL AND NOT EXISTS(
            SELECT 1 FROM opengeni_private.insights_usage_chat_dims c WHERE c.account_id=a AND c.workspace_id=w AND c.session_id=x.id))) t);
      IF cardinality(missing)=0 THEN RETURN; END IF;
      INSERT INTO opengeni_private.insights_usage_dims(account_id,workspace_id,attrs_key,%3$s)
      SELECT DISTINCT ON(k.key) a,w,k.key,%4$s FROM unnest(missing) t
        CROSS JOIN LATERAL(SELECT opengeni_insights_internal.insights_usage_dim_key(t) AS key) k ORDER BY k.key
      ON CONFLICT(account_id,workspace_id,attrs_key) DO NOTHING;
      INSERT INTO opengeni_private.insights_usage_chat_dims(account_id,workspace_id,session_id,root_session_id,dim_id)
      SELECT a,w,t.session_id,t.root_session_id,d.id FROM unnest(missing) t
        JOIN opengeni_private.insights_usage_dims d ON d.account_id=a AND d.workspace_id=w
          AND d.attrs_key=opengeni_insights_internal.insights_usage_dim_key(t)
      ORDER BY t.session_id;
    END
    $$;
  $create$, data_schema, owner_check, attr_cols, t_attrs);

  -- Adds day rollup deltas, creates a missing scope row ready (its scope
  -- began after the triggers) and deletes rows left empty. Folds and steps
  -- only, under the scope's fold lock.
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_apply(deltas opengeni_private.insights_usage_day_rollups[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $$
    DECLARE emptied tid[];
    BEGIN
      %2$s
      IF cardinality(deltas) IS DISTINCT FROM 0 AND deltas IS NOT NULL THEN
      WITH delta AS (
        SELECT d.account_id,d.workspace_id,d.day,d.dim_id,d.provider,d.model,d.payer,d.scheduled_task_id,
          max(d.recorded_at) AS recorded_at,%3$s,sum(d.charged_micros)::bigint AS charged_micros,sum(d.debits)::bigint AS debits
        FROM unnest(deltas) d
        GROUP BY d.account_id,d.workspace_id,d.day,d.dim_id,d.provider,d.model,d.payer,d.scheduled_task_id
        HAVING NOT(%4$s AND sum(d.charged_micros)=0 AND sum(d.debits)=0) OR max(d.recorded_at) IS NOT NULL
      ), applied AS (
        INSERT INTO opengeni_private.insights_usage_day_rollups AS r
        SELECT * FROM delta ORDER BY account_id,workspace_id,day,dim_id,provider,model,payer,scheduled_task_id
        ON CONFLICT(account_id,workspace_id,day,dim_id,provider,model,payer,scheduled_task_id) DO UPDATE
          SET recorded_at=greatest(r.recorded_at,excluded.recorded_at),%5$s,
            charged_micros=r.charged_micros+excluded.charged_micros,debits=r.debits+excluded.debits
        RETURNING r.ctid AS row_id,r.*
      ), scoped AS (
        INSERT INTO opengeni_private.insights_usage_day_rollup_scopes(account_id,workspace_id,ready)
        SELECT DISTINCT delta.account_id,delta.workspace_id,true FROM delta ORDER BY 1,2
        ON CONFLICT(account_id,workspace_id) DO NOTHING
      ) SELECT array_agg(e.row_id) INTO emptied FROM applied e WHERE %6$s AND e.charged_micros=0 AND e.debits=0;
      -- By the row addresses the upsert returned (a TID scan), so the cost
      -- is linear in the rows emptied.
      IF emptied IS NOT NULL THEN
        DELETE FROM opengeni_private.insights_usage_day_rollups r
        WHERE r.ctid=ANY(emptied) AND %7$s AND r.charged_micros=0 AND r.debits=0;
      END IF;
      END IF;
    END
    $$;
  $create$, data_schema, owner_check, replace(m_sum_as,'$P','d'),
    replace(replace(m_is_zero,'$P.','sum(d.'),'=0',')=0'), m_set, replace(m_is_zero,'$P','e'), replace(m_is_zero,'$P','r'));

  -- A chat's folded amounts in [lo, hi) per UTC day: its hourly call rows
  -- minus its queued call deltas plus its charge rollups, by index on the
  -- chat. Summed per day, so a chat's move or swap costs its days, not its
  -- hours. Stable: it reads in the caller's snapshot.
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_chat_folded(a uuid, w uuid, s uuid, lo timestamp with time zone,
    hi timestamp with time zone)
    RETURNS TABLE(day timestamp with time zone, provider text, model text, payer text, scheduled_task_id uuid,
      recorded_at timestamp with time zone, %3$s, charged_micros bigint, debits bigint)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $$
      SELECT u.day,u.provider,u.model,u.payer,u.scheduled_task_id,max(u.recorded_at),%9$s,
        sum(u.charged_micros)::bigint,sum(u.debits)::bigint
      FROM(
      SELECT %4$s AS day,c.provider,c.model,c.payer,c.scheduled_task_id,c.recorded_at,%5$s,
        0::bigint AS charged_micros,0::bigint AS debits
      FROM opengeni_private.insights_usage_hourly_rollups c
      WHERE c.account_id=a AND c.workspace_id=w AND c.session_id=s AND c.hour>=lo AND c.hour<hi
      UNION ALL
      SELECT %6$s,q.provider,q.model,q.payer,q.scheduled_task_id,NULL::timestamptz,%7$s,0::bigint,0::bigint
      FROM(SELECT q.* FROM opengeni_private.insights_usage_call_deltas q
        WHERE q.account_id=a AND q.workspace_id=w AND q.session_id=s OFFSET 0) q
      WHERE q.hour>=lo AND q.hour<hi
      UNION ALL
      SELECT %8$s,d.provider,d.model,'opengeni_credits'::text,d.scheduled_task_id,NULL::timestamptz,%2$s,d.charged_micros,d.debits
      FROM opengeni_private.insights_usage_charge_rollups d
      WHERE d.account_id=a AND d.workspace_id=w AND d.session_id=s AND d.hour>=lo AND d.hour<hi) u
      GROUP BY u.day,u.provider,u.model,u.payer,u.scheduled_task_id
    $$;
  $create$, data_schema, m_zero, m_types, replace(day_of,'$P','c.hour'), replace(m_cols,'$P','c'),
    replace(day_of,'$P','q.hour'), replace(m_neg,'$P','q'), replace(day_of,'$P','d.hour'), replace(m_sum,'$P','u'));

  -- Charge rollup deltas of one scope added to the day rollups under each
  -- chat's set (none for the account's debits without a workspace).
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_charges(deltas opengeni_private.insights_usage_charge_rollups[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $$
    DECLARE a uuid;w uuid;absent bigint;
    BEGIN
      %2$s
      IF deltas IS NULL OR cardinality(deltas)=0 THEN RETURN; END IF;
      a:=deltas[1].account_id;
      w:=deltas[1].workspace_id;
      IF EXISTS(SELECT 1 FROM unnest(deltas) d WHERE d.account_id<>a OR d.workspace_id IS DISTINCT FROM w) THEN
        RAISE EXCEPTION 'Insights day rollups take one scope''s charges at a time' USING ERRCODE='22023'; END IF;
      IF w IS NULL THEN
        PERFORM opengeni_insights_internal.insights_usage_day_apply(ARRAY(
          SELECT ROW(a,NULL::uuid,%3$s,NULL::bigint,d.provider,d.model,'opengeni_credits',d.scheduled_task_id,NULL::timestamptz,
            %4$s,d.charged_micros,d.debits)::opengeni_private.insights_usage_day_rollups FROM unnest(deltas) d));
        RETURN;
      END IF;
      PERFORM opengeni_insights_internal.insights_usage_chat_dims_ensure(a,w,ARRAY(SELECT d.session_id FROM unnest(deltas) d));
      absent:=opengeni_insights_internal.insights_usage_absent_dim(a,w);
      PERFORM opengeni_insights_internal.insights_usage_day_apply(ARRAY(
        SELECT ROW(a,w,%3$s,coalesce(c.dim_id,absent),d.provider,d.model,'opengeni_credits',d.scheduled_task_id,NULL::timestamptz,
          %4$s,d.charged_micros,d.debits)::opengeni_private.insights_usage_day_rollups
        FROM unnest(deltas) d LEFT JOIN opengeni_private.insights_usage_chat_dims c
          ON c.account_id=a AND c.workspace_id=w AND c.session_id=d.session_id));
    END
    $$;
  $create$, data_schema, owner_check, replace(day_of,'$P','d.hour'), m_zero);

  -- Moves the chats queued in insights_usage_attr_changes (at most max_rows
  -- queue rows of one workspace), and the chats recorded under them as
  -- root, whose set changed: their folded amounts leave the recorded set for
  -- the new one. At most max_rows chats move per call, so a root with a
  -- large tree moves over several folds, each bounded; the queue rows read
  -- are deleted (by id) only once none of their chats differs. The queue
  -- rows and the attributes are read in one statement (one snapshot), so a
  -- change committed meanwhile stays queued. Readers swap every chat of a
  -- queued row, moved or not, so partial moves read exactly.
  -- Folded amounts do not depend on the snapshot (a call row change commits
  -- with its queued delta, and only folds, which hold the scope's lock,
  -- change the charge rollups or the deltas). Returns the queue rows taken,
  -- or the chats moved while some still differ.
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_moves(a uuid, w uuid, max_rows integer) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $$
    DECLARE bound bigint;n integer;taken bigint[];differing bigint;moved opengeni_private.insights_usage_chat_attrs[];
    BEGIN
      %2$s
      SELECT max(q.id) INTO bound FROM(SELECT x.id FROM opengeni_private.insights_usage_attr_changes x
        WHERE x.account_id=a AND x.workspace_id=w AND(x.account_id,x.workspace_id,x.id)>=(a,w,0)
          AND(x.account_id,x.workspace_id,x.id)<=(a,w,%3$s)
        ORDER BY x.account_id,x.workspace_id,x.id LIMIT greatest(max_rows,1)) q;
      IF bound IS NULL THEN RETURN 0; END IF;
      WITH queued AS MATERIALIZED(SELECT x.id,x.session_id FROM opengeni_private.insights_usage_attr_changes x
          WHERE x.account_id=a AND x.workspace_id=w AND(x.account_id,x.workspace_id,x.id)>=(a,w,0)
            AND(x.account_id,x.workspace_id,x.id)<=(a,w,bound)),
        affected AS(SELECT DISTINCT c.session_id FROM(SELECT DISTINCT d.session_id FROM queued d) d CROSS JOIN LATERAL(
            SELECT c.session_id FROM opengeni_private.insights_usage_chat_dims c
            WHERE c.account_id=a AND c.workspace_id=w AND c.session_id=d.session_id
            UNION ALL SELECT c.session_id FROM opengeni_private.insights_usage_chat_dims c
            WHERE c.account_id=a AND c.workspace_id=w AND c.root_session_id=d.session_id) c),
        current_sets AS MATERIALIZED(SELECT t,opengeni_insights_internal.insights_usage_dim_key(t) AS key
          FROM opengeni_insights_internal.insights_usage_chat_attrs_of(a,w,ARRAY(SELECT f.session_id FROM affected f)) t),
        changed AS MATERIALIZED(SELECT x.t FROM current_sets x
          JOIN opengeni_private.insights_usage_chat_dims c ON c.account_id=a AND c.workspace_id=w AND c.session_id=(x.t).session_id
          LEFT JOIN opengeni_private.insights_usage_dims d ON d.account_id=a AND d.workspace_id=w AND d.attrs_key=x.key
          WHERE d.id IS DISTINCT FROM c.dim_id OR c.root_session_id IS DISTINCT FROM (x.t).root_session_id)
      SELECT ARRAY(SELECT q.id FROM queued q),(SELECT count(*) FROM changed),
        ARRAY(SELECT x.t FROM changed x ORDER BY (x.t).session_id LIMIT greatest(max_rows,1))
      INTO taken,differing,moved;
      IF differing<=greatest(max_rows,1) THEN
        DELETE FROM opengeni_private.insights_usage_attr_changes x
        WHERE x.account_id=a AND x.workspace_id=w AND(x.account_id,x.workspace_id,x.id)>=(a,w,0)
          AND(x.account_id,x.workspace_id,x.id)<=(a,w,bound) AND x.id=ANY(taken);
        n:=cardinality(taken);
      ELSE
        n:=cardinality(moved);
      END IF;
      IF cardinality(moved)=0 THEN RETURN n; END IF;
      INSERT INTO opengeni_private.insights_usage_dims(account_id,workspace_id,attrs_key,%4$s)
      SELECT DISTINCT ON(k.key) a,w,k.key,%5$s FROM unnest(moved) t
        CROSS JOIN LATERAL(SELECT opengeni_insights_internal.insights_usage_dim_key(t) AS key) k ORDER BY k.key
      ON CONFLICT(account_id,workspace_id,attrs_key) DO NOTHING;
      -- The amounts move under the recorded sets, then the sets are recorded;
      -- summed per day and pair of sets first, so a root whose chats share a
      -- set moves a few rows per day.
      PERFORM opengeni_insights_internal.insights_usage_day_apply(ARRAY(
        SELECT ROW(a,w,f.day,v.dim,f.provider,f.model,f.payer,f.scheduled_task_id,max(CASE WHEN v.sign>0 THEN f.recorded_at END),
            %6$s,sum(v.sign*f.charged_micros)::bigint,sum(v.sign*f.debits)::bigint)::opengeni_private.insights_usage_day_rollups
        FROM unnest(moved) t
        JOIN opengeni_private.insights_usage_chat_dims c ON c.account_id=a AND c.workspace_id=w AND c.session_id=t.session_id
        JOIN opengeni_private.insights_usage_dims d ON d.account_id=a AND d.workspace_id=w
          AND d.attrs_key=opengeni_insights_internal.insights_usage_dim_key(t)
        CROSS JOIN LATERAL opengeni_insights_internal.insights_usage_day_chat_folded(a,w,t.session_id,'-infinity','infinity') f
        CROSS JOIN LATERAL(VALUES(-1,c.dim_id),(1,d.id)) v(sign,dim)
        WHERE c.dim_id<>d.id
        GROUP BY f.day,v.dim,f.provider,f.model,f.payer,f.scheduled_task_id));
      UPDATE opengeni_private.insights_usage_chat_dims c SET dim_id=d.id,root_session_id=t.root_session_id
      FROM unnest(moved) t JOIN opengeni_private.insights_usage_dims d ON d.account_id=a AND d.workspace_id=w
        AND d.attrs_key=opengeni_insights_internal.insights_usage_dim_key(t)
      WHERE c.account_id=a AND c.workspace_id=w AND c.session_id=t.session_id
        AND(c.dim_id<>d.id OR c.root_session_id IS DISTINCT FROM t.root_session_id);
      RETURN n;
    END
    $$;
  $create$, data_schema, owner_check, maxid, attr_cols, t_attrs,
    (SELECT string_agg('sum(v.sign*f.'||quote_ident(m)||')::bigint',',' ORDER BY o) FROM unnest(measures) WITH ORDINALITY u(m,o)));

  -- Folds at most max_rows queued call deltas of one workspace into the day
  -- rollups under each chat's set. The rows are deleted and read in one
  -- statement. Returns the rows folded.
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_calls_fold(a uuid, w uuid, max_rows integer) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $$
    DECLARE bound bigint;n integer;taken opengeni_private.insights_usage_call_deltas[];absent bigint;
    BEGIN
      %2$s
      SELECT max(q.id) INTO bound FROM(SELECT x.id FROM opengeni_private.insights_usage_call_deltas x
        WHERE x.account_id=a AND x.workspace_id=w AND(x.account_id,x.workspace_id,x.id)>=(a,w,0)
          AND(x.account_id,x.workspace_id,x.id)<=(a,w,%3$s)
        ORDER BY x.account_id,x.workspace_id,x.id LIMIT greatest(max_rows,1)) q;
      IF bound IS NULL THEN RETURN 0; END IF;
      WITH done AS(DELETE FROM opengeni_private.insights_usage_call_deltas x
          WHERE x.account_id=a AND x.workspace_id=w AND(x.account_id,x.workspace_id,x.id)>=(a,w,0)
            AND(x.account_id,x.workspace_id,x.id)<=(a,w,bound) RETURNING x.*)
      SELECT count(*),coalesce(array_agg(d),'{}') INTO n,taken FROM done d;
      PERFORM opengeni_insights_internal.insights_usage_chat_dims_ensure(a,w,ARRAY(SELECT t.session_id FROM unnest(taken) t));
      absent:=opengeni_insights_internal.insights_usage_absent_dim(a,w);
      PERFORM opengeni_insights_internal.insights_usage_day_apply(ARRAY(
        SELECT ROW(a,w,%4$s,coalesce(c.dim_id,absent),t.provider,t.model,t.payer,t.scheduled_task_id,t.recorded_at,
          %5$s,0::bigint,0::bigint)::opengeni_private.insights_usage_day_rollups
        FROM unnest(taken) t LEFT JOIN opengeni_private.insights_usage_chat_dims c
          ON c.account_id=a AND c.workspace_id=w AND c.session_id=t.session_id));
      RETURN n;
    END
    $$;
  $create$, data_schema, owner_check, maxid, replace(day_of,'$P','t.hour'), replace(m_cols,'$P','t'));

  -- One backfill step of one scope's day rollups, under its fold lock: the
  -- days below where it is complete, from a week before its latest older
  -- call row, charge rollup or day rollup (fewer days when they hold more
  -- than max_rows call rows; all of them once nothing older is left), get
  -- their call rows minus their queued call deltas plus their charge rollups
  -- under each chat's set, minus their day rollups, read in one snapshot.
  -- Records the new start, ready once it is -infinity, and returns it; null
  -- for a scope deleted, ready or busy. The caller sets the scope's tenant
  -- context.
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_backfill_step(a uuid, w uuid, max_rows integer)
    RETURNS timestamp with time zone
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $$
    DECLARE
      wk uuid:=coalesce(w,%3$s);
      done_from timestamp with time zone;
      hi timestamp with time zone;
      lo timestamp with time zone;
      top timestamp with time zone;
      nth timestamp with time zone;
      absent bigint;
      deltas opengeni_private.insights_usage_day_rollups[];
    BEGIN
      %2$s
      IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Insights day rollups fold in read committed only' USING ERRCODE='25001'; END IF;
      LOCK TABLE %1$I.model_call_facts, %1$I.credit_ledger_entries, %1$I.sessions,
        opengeni_private.insights_usage_hourly_rollups IN ACCESS SHARE MODE;
      IF NOT pg_try_advisory_xact_lock(opengeni_insights_internal.insights_usage_charge_fold_lock(a,wk)) THEN RETURN NULL; END IF;
      SELECT s.backfilled_from INTO done_from FROM opengeni_private.insights_usage_day_rollup_scopes s
        WHERE s.account_id=a AND s.workspace_id IS NOT DISTINCT FROM w AND NOT s.ready;
      IF NOT FOUND THEN RETURN NULL; END IF;
      PERFORM 1 FROM %1$I.managed_accounts WHERE id=a FOR KEY SHARE;
      IF NOT FOUND THEN RETURN NULL; END IF;
      IF w IS NOT NULL THEN
        PERFORM 1 FROM %1$I.workspaces WHERE id=w AND account_id=a FOR KEY SHARE;
        IF NOT FOUND THEN RETURN NULL; END IF;
      END IF;
      hi:=coalesce(done_from,'infinity');
      IF w IS NULL THEN
        top:=greatest((SELECT max(d.hour) FROM opengeni_private.insights_usage_charge_rollups d
            WHERE d.account_id=a AND d.workspace_id IS NULL AND d.hour<hi),
          (SELECT max(r.day) FROM opengeni_private.insights_usage_day_rollups r WHERE r.account_id=a AND r.workspace_id IS NULL AND r.day<hi));
        lo:=(date_trunc('day',top AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')-interval '6 days';
        IF top IS NULL OR(NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_charge_rollups d
              WHERE d.account_id=a AND d.workspace_id IS NULL AND d.hour<lo)
            AND NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_day_rollups r
              WHERE r.account_id=a AND r.workspace_id IS NULL AND r.day<lo)) THEN
          lo:='-infinity';
        END IF;
        deltas:=ARRAY(
          SELECT ROW(a,NULL::uuid,x.day,NULL::bigint,x.provider,x.model,'opengeni_credits',x.scheduled_task_id,NULL::timestamptz,
            %5$s,sum(x.charged_micros)::bigint,sum(x.debits)::bigint)::opengeni_private.insights_usage_day_rollups
          FROM(SELECT %4$s AS day,d.provider,d.model,d.scheduled_task_id,d.charged_micros,d.debits
              FROM opengeni_private.insights_usage_charge_rollups d
              WHERE d.account_id=a AND d.workspace_id IS NULL AND d.hour>=lo AND d.hour<hi
            UNION ALL SELECT r.day,r.provider,r.model,r.scheduled_task_id,-r.charged_micros,-r.debits
              FROM opengeni_private.insights_usage_day_rollups r
              WHERE r.account_id=a AND r.workspace_id IS NULL AND r.day>=lo AND r.day<hi) x
          GROUP BY x.day,x.provider,x.model,x.scheduled_task_id
          HAVING sum(x.charged_micros)<>0 OR sum(x.debits)<>0);
      ELSE
        top:=greatest((SELECT max(c.hour) FROM opengeni_private.insights_usage_hourly_rollups c
            WHERE c.account_id=a AND c.workspace_id=w AND c.hour<hi),
          (SELECT max(d.hour) FROM opengeni_private.insights_usage_charge_rollups d
            WHERE d.account_id=a AND d.workspace_id=w AND d.hour<hi),
          (SELECT max(r.day) FROM opengeni_private.insights_usage_day_rollups r WHERE r.account_id=a AND r.workspace_id=w AND r.day<hi));
        lo:=(date_trunc('day',top AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')-interval '6 days';
        -- No further back than the day of the max_rows-th latest call row, so
        -- a step reads a bounded number of rows (one day is the smallest).
        nth:=(SELECT c.hour FROM opengeni_private.insights_usage_hourly_rollups c
          WHERE c.account_id=a AND c.workspace_id=w AND c.hour<hi AND c.hour>=lo
          ORDER BY c.hour DESC OFFSET greatest(max_rows,1)-1 LIMIT 1);
        lo:=greatest(lo,date_trunc('day',nth AT TIME ZONE 'UTC') AT TIME ZONE 'UTC');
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
        -- One snapshot (this statement's) for every input.
        deltas:=ARRAY(
          SELECT ROW(a,w,x.day,x.dim_id,x.provider,x.model,x.payer,x.scheduled_task_id,max(x.recorded_at),
            %6$s,sum(x.charged_micros)::bigint,sum(x.debits)::bigint)::opengeni_private.insights_usage_day_rollups
          FROM(SELECT %7$s AS day,coalesce(cd.dim_id,absent) AS dim_id,c.provider,c.model,c.payer,c.scheduled_task_id,
                c.recorded_at,NULL::timestamptz AS held,%8$s,0::bigint AS charged_micros,0::bigint AS debits
              FROM opengeni_private.insights_usage_hourly_rollups c LEFT JOIN opengeni_private.insights_usage_chat_dims cd
                ON cd.account_id=a AND cd.workspace_id=w AND cd.session_id=c.session_id
              WHERE c.account_id=a AND c.workspace_id=w AND c.hour>=lo AND c.hour<hi
            UNION ALL SELECT %9$s,coalesce(cd.dim_id,absent),q.provider,q.model,q.payer,q.scheduled_task_id,NULL,NULL,%10$s,0,0
              FROM opengeni_private.insights_usage_call_deltas q LEFT JOIN opengeni_private.insights_usage_chat_dims cd
                ON cd.account_id=a AND cd.workspace_id=w AND cd.session_id=q.session_id
              WHERE q.account_id=a AND q.workspace_id=w AND(q.account_id,q.workspace_id,q.id)>=(a,w,0) AND q.hour>=lo AND q.hour<hi
            UNION ALL SELECT %11$s,coalesce(cd.dim_id,absent),d.provider,d.model,'opengeni_credits',d.scheduled_task_id,NULL,NULL,
                %12$s,d.charged_micros,d.debits
              FROM opengeni_private.insights_usage_charge_rollups d LEFT JOIN opengeni_private.insights_usage_chat_dims cd
                ON cd.account_id=a AND cd.workspace_id=w AND cd.session_id=d.session_id
              WHERE d.account_id=a AND d.workspace_id=w AND d.hour>=lo AND d.hour<hi
            UNION ALL SELECT r.day,r.dim_id,r.provider,r.model,r.payer,r.scheduled_task_id,NULL,r.recorded_at,%13$s,-r.charged_micros,-r.debits
              FROM opengeni_private.insights_usage_day_rollups r
              WHERE r.account_id=a AND r.workspace_id=w AND r.day>=lo AND r.day<hi) x
          GROUP BY x.day,x.dim_id,x.provider,x.model,x.payer,x.scheduled_task_id
          HAVING NOT(%14$s AND sum(x.charged_micros)=0 AND sum(x.debits)=0)
            OR max(x.recorded_at)>coalesce(max(x.held),'-infinity'));
      END IF;
      PERFORM opengeni_insights_internal.insights_usage_day_apply(deltas);
      UPDATE opengeni_private.insights_usage_day_rollup_scopes s SET backfilled_from=lo,ready=(lo='-infinity')
        WHERE s.account_id=a AND s.workspace_id IS NOT DISTINCT FROM w AND NOT s.ready;
      IF NOT FOUND THEN RAISE EXCEPTION 'Insights day rollup scope changed during a backfill step' USING ERRCODE='40001'; END IF;
      RETURN lo;
    END
    $$;
  $create$, data_schema, owner_check, nil, replace(day_of,'$P','d.hour'), m_zero,
    replace(m_sum,'$P','x'), replace(day_of,'$P','c.hour'), replace(m_cols,'$P','c'), replace(day_of,'$P','q.hour'),
    replace(m_neg,'$P','q'), replace(day_of,'$P','d.hour'), m_zero, replace(m_neg,'$P','r'),
    replace(replace(m_is_zero,'$P.','sum(x.'),'=0',')=0'));

  -- Hourly call rollup rows: queue each change (new minus old). The old
  -- side of a deleted workspace is skipped (its day rollups go with it).
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_hourly_capture() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    AS $$
    BEGIN
      IF TG_OP='INSERT' OR(TG_OP='UPDATE' AND(OLD.account_id,OLD.workspace_id,OLD.hour,OLD.session_id,OLD.provider,OLD.model,OLD.payer,
          OLD.scheduled_task_id) IS DISTINCT FROM(NEW.account_id,NEW.workspace_id,NEW.hour,NEW.session_id,NEW.provider,NEW.model,NEW.payer,
          NEW.scheduled_task_id)) THEN
        IF TG_OP='UPDATE' AND EXISTS(SELECT 1 FROM %1$I.workspaces live WHERE live.id=OLD.workspace_id) THEN
          INSERT INTO opengeni_private.insights_usage_call_deltas(account_id,workspace_id,hour,session_id,provider,model,payer,
            scheduled_task_id,recorded_at,%2$s)
          VALUES(OLD.account_id,OLD.workspace_id,OLD.hour,OLD.session_id,OLD.provider,OLD.model,OLD.payer,OLD.scheduled_task_id,NULL,%3$s);
        END IF;
        INSERT INTO opengeni_private.insights_usage_call_deltas(account_id,workspace_id,hour,session_id,provider,model,payer,
          scheduled_task_id,recorded_at,%2$s)
        VALUES(NEW.account_id,NEW.workspace_id,NEW.hour,NEW.session_id,NEW.provider,NEW.model,NEW.payer,NEW.scheduled_task_id,
          NEW.recorded_at,%4$s);
      ELSIF TG_OP='DELETE' THEN
        IF EXISTS(SELECT 1 FROM %1$I.workspaces live WHERE live.id=OLD.workspace_id) THEN
          INSERT INTO opengeni_private.insights_usage_call_deltas(account_id,workspace_id,hour,session_id,provider,model,payer,
            scheduled_task_id,recorded_at,%2$s)
          VALUES(OLD.account_id,OLD.workspace_id,OLD.hour,OLD.session_id,OLD.provider,OLD.model,OLD.payer,OLD.scheduled_task_id,NULL,%3$s);
        END IF;
      ELSIF %5$s OR coalesce(NEW.recorded_at>OLD.recorded_at,NEW.recorded_at IS NOT NULL AND OLD.recorded_at IS NULL) THEN
        INSERT INTO opengeni_private.insights_usage_call_deltas(account_id,workspace_id,hour,session_id,provider,model,payer,
          scheduled_task_id,recorded_at,%2$s)
        VALUES(NEW.account_id,NEW.workspace_id,NEW.hour,NEW.session_id,NEW.provider,NEW.model,NEW.payer,NEW.scheduled_task_id,
          NEW.recorded_at,%6$s);
      END IF;
      RETURN NULL;
    END
    $$;
  $create$, data_schema, replace(replace(m_cols,'$P.',''),'$P',''), replace(m_neg,'$P','OLD'), replace(m_cols,'$P','NEW'),
    m_changed, m_diff);

  -- Sessions: queue the chat in its scope when it is inserted or deleted or
  -- one of its attributes changes (both scopes when it moves), skipping a
  -- deleted workspace.
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_session_changed() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    AS $$
    BEGIN
      IF TG_OP<>'INSERT' AND EXISTS(SELECT 1 FROM %1$I.workspaces live WHERE live.id=OLD.workspace_id AND live.account_id=OLD.account_id) THEN
        INSERT INTO opengeni_private.insights_usage_attr_changes(account_id,workspace_id,session_id)
        VALUES(OLD.account_id,OLD.workspace_id,OLD.id);
      END IF;
      IF TG_OP='INSERT' OR(TG_OP='UPDATE' AND(OLD.account_id,OLD.workspace_id) IS DISTINCT FROM(NEW.account_id,NEW.workspace_id)) THEN
        INSERT INTO opengeni_private.insights_usage_attr_changes(account_id,workspace_id,session_id)
        VALUES(NEW.account_id,NEW.workspace_id,NEW.id);
      END IF;
      RETURN NULL;
    END
    $$;
  $create$, data_schema);

  -- Calls with a site: queue their chat when inserted, deleted or changed,
  -- since whether a chat made site calls decides how a hidden chat reads.
  site_sources := ARRAY[
    $sql$SELECT DISTINCT x.account_id,x.workspace_id,x.session_id FROM added x WHERE x.site_id IS NOT NULL AND x.session_id IS NOT NULL$sql$,
    pg_catalog.format($sql$SELECT DISTINCT x.account_id,x.workspace_id,x.session_id FROM removed x
      WHERE x.site_id IS NOT NULL AND x.session_id IS NOT NULL AND %1$s$sql$, live_call),
    pg_catalog.format($sql$SELECT DISTINCT v.account_id,v.workspace_id,v.session_id FROM removed o JOIN added n ON n.id=o.id
      CROSS JOIN LATERAL(SELECT x.account_id,x.workspace_id,x.session_id FROM(SELECT o.*) x WHERE %1$s
        UNION ALL SELECT n.account_id,n.workspace_id,n.session_id) v
      WHERE(o.site_id IS NOT NULL OR n.site_id IS NOT NULL) AND v.session_id IS NOT NULL
        AND(o.account_id,o.workspace_id,o.session_id,o.site_id IS NULL) IS DISTINCT FROM(n.account_id,n.workspace_id,n.session_id,n.site_id IS NULL)$sql$,
      live_call)
  ];
  FOR i IN 1..3 LOOP
    EXECUTE pg_catalog.format($body$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_site_calls_%1$s() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %2$I, 'opengeni_private', 'pg_temp'
    AS $$
    BEGIN
      INSERT INTO opengeni_private.insights_usage_attr_changes(account_id,workspace_id,session_id)
      %3$s;
      RETURN NULL;
    END
    $$;
    $body$, event_names[i], data_schema, site_sources[i]);
  END LOOP;

  -- Whether Spend may read a scope's day rollups: its day scope is ready and
  -- its charge scope is ready or absent. 1972 gave every scope that existed
  -- then a row; a scope without one began under the charge triggers, so its
  -- charge rollups plus queue are complete (insights_usage_charge_apply
  -- creates such a row ready), even before its first debit is folded.
  EXECUTE $create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_ready(a uuid, w uuid) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'opengeni_private', 'pg_temp'
    AS $$
  SELECT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_day_rollup_scopes s
      WHERE s.account_id=a AND(s.workspace_id=w OR(w IS NULL AND s.workspace_id IS NULL)) AND s.ready)
    AND NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_charge_rollup_scopes s
      WHERE s.account_id=a AND(s.workspace_id=w OR(w IS NULL AND s.workspace_id IS NULL)) AND NOT s.ready)
    $$;
  $create$;

  -- Spend's day-bucket inputs of one ready workspace scope over [lo, hi),
  -- other than its folded day rollups (insights_usage_day_payloads sums
  -- those per attribute set), with the attributes each row is classified
  -- by. Complete UTC days: for each chat queued in
  -- insights_usage_attr_changes (or recorded under such a root) its folded
  -- amounts leave the recorded set and come back under its current
  -- attributes; the call deltas and charges not folded yet, under their
  -- chats' current attributes. Ragged edges: the per-chat amounts, under
  -- their chats' current attributes. Only the chats of those per-chat rows
  -- are looked up. The rollups, queues and attributes are read in one
  -- snapshot (this function's query); the edges read their own hours.
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_inputs(a uuid, w uuid, lo timestamp with time zone, hi timestamp with time zone)
    RETURNS TABLE(day timestamp with time zone, provider text, model text, payer text, scheduled_task_id uuid,
      recorded_at timestamp with time zone, %3$s, charged_micros bigint, debits bigint, %4$s)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $$
    DECLARE first_day timestamp with time zone;last_day timestamp with time zone;
    BEGIN
      %2$s
      first_day:=CASE WHEN lo=date_trunc('day',lo AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' THEN lo
        ELSE(date_trunc('day',lo AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')+interval '1 day' END;
      last_day:=date_trunc('day',hi AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
      IF last_day<=first_day THEN first_day:=hi;last_day:=hi; END IF;
      RETURN QUERY WITH queued AS MATERIALIZED(
          SELECT DISTINCT q.session_id FROM opengeni_private.insights_usage_attr_changes q
          WHERE q.account_id=a AND q.workspace_id=w AND(q.account_id,q.workspace_id,q.id)>=(a,w,0)
            AND(q.account_id,q.workspace_id,q.id)<=(a,w,%10$s) AND first_day<last_day
        ), pending AS MATERIALIZED(
          SELECT DISTINCT c.session_id,c.dim_id FROM queued q CROSS JOIN LATERAL(
            SELECT c.session_id,c.dim_id FROM opengeni_private.insights_usage_chat_dims c
            WHERE c.account_id=a AND c.workspace_id=w AND c.session_id=q.session_id
            UNION ALL SELECT c.session_id,c.dim_id FROM opengeni_private.insights_usage_chat_dims c
            WHERE c.account_id=a AND c.workspace_id=w AND c.root_session_id=q.session_id) c
        ), folded AS MATERIALIZED(
          SELECT p.session_id,p.dim_id,f.* FROM pending p
          CROSS JOIN LATERAL opengeni_insights_internal.insights_usage_day_chat_folded(a,w,p.session_id,first_day,last_day) f
        ), chat_rows AS MATERIALIZED(
          SELECT f.session_id,f.day,f.provider,f.model,f.payer,f.scheduled_task_id,f.recorded_at,%5$s,f.charged_micros,f.debits
          FROM folded f
          UNION ALL SELECT q.session_id,%6$s,q.provider,q.model,q.payer,q.scheduled_task_id,q.recorded_at,%7$s,0::bigint,0::bigint
          FROM opengeni_private.insights_usage_call_deltas q
          WHERE q.account_id=a AND q.workspace_id=w AND(q.account_id,q.workspace_id,q.id)>=(a,w,0)
            AND(q.account_id,q.workspace_id,q.id)<=(a,w,%10$s)
            AND q.hour>=first_day AND q.hour<last_day
          UNION ALL SELECT u.session_id,%8$s,u.provider,u.model,'opengeni_credits'::text,u.scheduled_task_id,NULL::timestamptz,%9$s,
            u.charged_micros,u.debits
          FROM opengeni_insights_internal.insights_usage_charge_unfolded(a,w,%10$s,%10$s,first_day,last_day) u WHERE first_day<last_day
          UNION ALL SELECT e.session_id,%11$s,e.provider,e.model,e.payer,e.scheduled_task_id,e.recorded_at,%12$s,
            (e.m->>'chargedMicros')::bigint,1::bigint
          FROM opengeni_insights_internal.insights_usage_amount_inputs(a,w,lo,first_day,'day') e WHERE lo<first_day
          UNION ALL SELECT e.session_id,%11$s,e.provider,e.model,e.payer,e.scheduled_task_id,e.recorded_at,%12$s,
            (e.m->>'chargedMicros')::bigint,1::bigint
          FROM opengeni_insights_internal.insights_usage_amount_inputs(a,w,last_day,hi,'day') e WHERE last_day<hi
        ), attrs AS MATERIALIZED(
          SELECT t.* FROM opengeni_insights_internal.insights_usage_chat_attrs_of(a,w,ARRAY(SELECT DISTINCT r.session_id FROM chat_rows r)) t
        )
      SELECT r.day,r.provider,r.model,r.payer,r.scheduled_task_id,r.recorded_at,%13$s,r.charged_micros,r.debits,%14$s
      FROM chat_rows r JOIN attrs t ON coalesce(t.session_id,%15$s)=coalesce(r.session_id,%15$s)
      UNION ALL
      SELECT f.day,f.provider,f.model,f.payer,f.scheduled_task_id,NULL::timestamptz,%18$s,-f.charged_micros,-f.debits,%17$s
      FROM folded f JOIN opengeni_private.insights_usage_dims d ON d.id=f.dim_id;
    END
    $$;
  $create$, data_schema, owner_check, m_types, attr_types, replace(m_cols,'$P','f'), replace(day_of,'$P','q.hour'),
    replace(m_cols,'$P','q'), replace(day_of,'$P','u.hour'), m_zero, maxid, replace(day_of,'$P','e.occurred_at'),
    replace(m_json_input,'$P','e.m'), replace(m_cols,'$P','r'), t_attrs, nil, replace(m_cols,'$P','r'), d_attrs,
    replace(m_neg,'$P','f'));

  -- Spend's payloads of one ready workspace for day buckets: the per-chat
  -- read's classification and projections, applied to attribute sets, with
  -- the visible rows summed per projection and day and the hidden ones per
  -- kind, person, payer, workspace and day, exactly as the per-chat read
  -- sums them. Items name no root chat (callers that group or filter by
  -- root chat read per chat). Called by the Spend reader, as its owner, in
  -- the workspace's tenant context.
  -- The folded day rollups are classified once per attribute set, then
  -- summed per kind and projection in one pass, so their cost is one join
  -- and sum over the window's rows; the other inputs (queued chats,
  -- unfolded queues, ragged edges) are classified per row.
  -- When the caller sets opengeni.insights_usage_day_grain (a comma list of
  -- payer, provider, model, schedule, project, agent, person and facets),
  -- the visible rows are summed per day, payer and only those attributes
  -- (the rest null), marked collapsed, so the rows and lookups scale with the
  -- days times the requested groups, not with the attribute sets; with
  -- facets it also returns kind 'facet' rows, without amounts, one per
  -- visible provider, model and payer, schedule, project, agent and person
  -- in the window, for the filter lists. Unset, the rows are as above.
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_payloads(a uuid, w uuid, wname text, lo timestamp with time zone,
    hi timestamp with time zone, org boolean, personal boolean, owner_key text, personal_owner text, detail_allowed boolean,
    shared boolean)
    RETURNS TABLE(payload jsonb)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $$
    DECLARE
      subject_value text:=nullif(current_setting('opengeni.subject_id',true),'');
      human_value text:=nullif(current_setting('opengeni.initiating_human_subject_id',true),'');
      grain text[]:=string_to_array(nullif(current_setting('opengeni.insights_usage_day_grain',true),''),',');
      g_all boolean:=grain IS NULL;
      g_provider boolean:=g_all OR grain&&ARRAY['provider','model'];
      g_model boolean:=g_all OR 'model'=ANY(grain);
      g_schedule boolean:=g_all OR 'schedule'=ANY(grain);
      g_project boolean:=g_all OR 'project'=ANY(grain);
      g_agent boolean:=g_all OR 'agent'=ANY(grain);
      g_person boolean:=g_all OR 'person'=ANY(grain);
      want_facets boolean:=NOT g_all AND 'facets'=ANY(grain);
      keys text[];
      first_day timestamp with time zone;last_day timestamp with time zone;
    BEGIN
      %2$s
      keys:=coalesce((SELECT %1$I.session_private_actor_visible_keys())::text[],'{}');
      -- The same whole days as insights_usage_day_inputs.
      first_day:=CASE WHEN lo=date_trunc('day',lo AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' THEN lo
        ELSE(date_trunc('day',lo AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')+interval '1 day' END;
      last_day:=date_trunc('day',hi AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
      IF last_day<=first_day THEN first_day:=hi;last_day:=hi; END IF;
      RETURN QUERY WITH sets AS MATERIALIZED(
          SELECT k.*,%13$s AS kind,%14$s AS kind_unpriced
          FROM(SELECT d.id,%16$s,%11$s
            FROM opengeni_private.insights_usage_dims d WHERE d.account_id=a AND d.workspace_id=w) k
        ), seen AS(
          SELECT i.*,%12$s
          FROM opengeni_insights_internal.insights_usage_day_inputs(a,w,lo,hi) i
        ), classified AS MATERIALIZED(
          SELECT s.*,%15$s AS kind FROM seen s
        ), combined AS MATERIALIZED(
          SELECT c.kind,c.day,c.provider,c.model,c.payer,c.scheduled_task_id,c.root_channel_id,c.root_agent_id,
            c.leaf_owner_subject,c.leaf_owner_membership,c.recorded_at,%8$s,c.charged_micros,c.debits
          FROM classified c
          UNION ALL
          SELECT x.kind,x.day,CASE WHEN x.kind='item' AND g_provider THEN x.provider END,
            CASE WHEN x.kind='item' AND g_model THEN x.model END,x.payer,
            CASE WHEN x.kind='item' AND g_schedule THEN x.scheduled_task_id END,
            CASE WHEN x.kind='item' AND g_project THEN x.root_channel_id END,
            CASE WHEN x.kind='item' AND g_agent THEN x.root_agent_id END,
            CASE WHEN(x.kind='item' AND g_person) OR x.kind='private' THEN x.leaf_owner_subject END,
            CASE WHEN(x.kind='item' AND g_person) OR x.kind='private' THEN x.leaf_owner_membership END,
            max(x.recorded_at),%10$s,sum(x.charged_micros)::bigint,sum(x.debits)::bigint
          FROM(SELECT CASE WHEN r.provider IS NULL THEN k.kind_unpriced ELSE k.kind END AS kind,r.day,r.provider,r.model,r.payer,
              r.scheduled_task_id,k.root_channel_id,k.root_agent_id,k.leaf_owner_subject,k.leaf_owner_membership,r.recorded_at,%9$s,
              r.charged_micros,r.debits
            FROM opengeni_private.insights_usage_day_rollups r JOIN sets k ON k.id=r.dim_id
            WHERE r.account_id=a AND r.workspace_id=w AND r.day>=first_day AND r.day<last_day) x
          GROUP BY 1,2,3,4,5,6,7,8,9,10
        ), facet_values AS MATERIALIZED(
          -- Each attribute's visible values with usage in the window: a
          -- day's cell never nets below zero, so a value has usage exactly
          -- when one of its cells does.
          SELECT f.provider,f.model,f.payer,f.scheduled_task_id,f.root_channel_id,f.root_agent_id,f.leaf_owner_subject,
            f.leaf_owner_membership
          FROM(SELECT c.provider,c.model,c.payer,c.scheduled_task_id,c.root_channel_id,c.root_agent_id,c.leaf_owner_subject,
              c.leaf_owner_membership,c.calls,c.debits
            FROM classified c WHERE want_facets AND c.kind='item'
            UNION ALL
            SELECT r.provider,r.model,r.payer,r.scheduled_task_id,k.root_channel_id,k.root_agent_id,k.leaf_owner_subject,
              k.leaf_owner_membership,r.calls,r.debits
            FROM opengeni_private.insights_usage_day_rollups r JOIN sets k ON k.id=r.dim_id
            WHERE want_facets AND r.account_id=a AND r.workspace_id=w AND r.day>=first_day AND r.day<last_day
              AND r.provider IS NOT NULL AND k.kind='item') f
          GROUP BY GROUPING SETS((f.provider,f.model,f.payer),(f.scheduled_task_id),(f.root_channel_id),(f.root_agent_id),
            (f.leaf_owner_subject,f.leaf_owner_membership))
          HAVING sum(f.calls)<>0 OR sum(f.debits)<>0
        ), items AS MATERIALIZED(
          SELECT false AS facet,c.day,CASE WHEN g_provider THEN c.provider END AS provider,CASE WHEN g_model THEN c.model END AS model,
            c.payer,CASE WHEN g_schedule THEN c.scheduled_task_id END AS scheduled_task_id,
            CASE WHEN g_project THEN c.root_channel_id END AS root_channel_id,CASE WHEN g_agent THEN c.root_agent_id END AS root_agent_id,
            CASE WHEN g_person THEN c.leaf_owner_subject END AS leaf_owner_subject,
            CASE WHEN g_person THEN c.leaf_owner_membership END AS leaf_owner_membership,
            max(c.recorded_at) AS recorded_at,%3$s,sum(c.charged_micros)::bigint AS charged_micros
          FROM combined c WHERE c.kind='item'
          GROUP BY 2,3,4,5,6,7,8,9,10
          HAVING sum(c.calls)<>0 OR sum(c.debits)<>0
          UNION ALL
          SELECT true,NULL::timestamptz,f.provider,f.model,f.payer,f.scheduled_task_id,f.root_channel_id,f.root_agent_id,
            f.leaf_owner_subject,f.leaf_owner_membership,NULL::timestamptz,%7$s,NULL::bigint
          FROM facet_values f
        ), hidden AS MATERIALIZED(
          SELECT c.kind,c.day,c.payer,
            CASE WHEN c.kind='private' THEN coalesce(c.leaf_owner_subject,c.leaf_owner_membership::text) END AS person_key,
            CASE WHEN c.kind='private' THEN c.leaf_owner_subject END AS name_subject,
            %3$s,sum(c.charged_micros)::bigint AS charged_micros
          FROM combined c WHERE c.kind<>'item'
          GROUP BY 1,2,3,4,5
          HAVING sum(c.calls)<>0 OR sum(c.debits)<>0
        ), hidden_named AS(
          SELECT h.kind,h.day,h.payer,
            CASE WHEN h.kind='personal' THEN owner_key WHEN h.person_key IS NOT NULL
              THEN encode(sha256(convert_to(a::text||':'||h.person_key,'UTF8')),'hex') END AS person,
            CASE WHEN h.kind='private' THEN coalesce(u.name,access.subject_label) END AS person_name,
            %4$s,h.charged_micros
          FROM hidden h
          LEFT JOIN %1$I.workspace_memberships access ON access.account_id=a AND access.workspace_id=w AND access.subject_id=h.name_subject
          LEFT JOIN %1$I.auth_users u ON access.subject_id='user:'||u.id
        )
      SELECT jsonb_build_object('kind',CASE WHEN i.facet THEN 'facet' ELSE 'item' END,'occurredAt',i.day,'recordedAt',i.recorded_at,
          'workspaceId',w,'workspaceName',wname,
          'personal',personal,'provider',i.provider,'model',i.model,'payer',i.payer,
          'rootSessionId','00000000-0000-0000-0000-000000000000','rootTitle',NULL::text,
          'projectId',project.id,'projectName',project.name,'scheduleId',task.id,'scheduleName',task.name,
          'agentId',i.root_agent_id,'agentName',CASE WHEN agent.visibility='workspace'
            OR agent.owner_subject_id=subject_value OR agent.owner_subject_id=human_value THEN agent.name END,
          'person',CASE WHEN coalesce(i.leaf_owner_subject,i.leaf_owner_membership::text) IS NOT NULL THEN
            encode(sha256(convert_to(a::text||':'||coalesce(i.leaf_owner_subject,i.leaf_owner_membership::text),'UTF8')),'hex') END,
          'personName',coalesce(u.name,access.subject_label),'you',i.leaf_owner_subject=subject_value,
          'm',CASE WHEN NOT i.facet THEN jsonb_build_object(%5$s,'chargedMicros',i.charged_micros) END)
        ||CASE WHEN NOT g_all AND NOT i.facet THEN '{"collapsed":true}'::jsonb ELSE '{}'::jsonb END
      FROM items i
      LEFT JOIN %1$I.channels project ON project.id=i.root_channel_id AND project.account_id=a AND project.workspace_id=w
      LEFT JOIN %1$I.scheduled_tasks task ON task.id=i.scheduled_task_id AND task.account_id=a AND task.workspace_id=w
      LEFT JOIN %1$I.agents agent ON agent.id=i.root_agent_id AND agent.account_id=a
      LEFT JOIN %1$I.workspace_memberships access ON access.account_id=a AND access.workspace_id=w AND access.subject_id=i.leaf_owner_subject
      LEFT JOIN %1$I.auth_users u ON access.subject_id='user:'||u.id
      UNION ALL
      SELECT jsonb_build_object('kind',h.kind,'person',max(h.person),'personName',max(h.person_name),
          'you',CASE WHEN h.kind='personal' THEN coalesce(personal_owner=subject_value,false) ELSE false END,
          'payer',h.payer,'workspaceId',CASE WHEN h.kind IN('restricted','service','deleted') AND shared THEN w END,
          'workspaceName',CASE WHEN h.kind IN('restricted','service','deleted') AND shared THEN wname END,
          'occurredAt',h.day,'recordedAt',NULL::timestamptz,'m',jsonb_build_object(%6$s,'chargedMicros',sum(h.charged_micros)::bigint))
      FROM hidden_named h GROUP BY h.kind,h.person,h.payer,h.day;
    END
    $$;
  $create$, data_schema, owner_check, replace(m_sum_as,'$P','c'), replace(m_cols,'$P','h'), replace(m_json,'$P','i'),
    (SELECT string_agg(quote_literal(m)||',sum(h.'||quote_ident(m)||')::bigint',',' ORDER BY o) FROM unnest(measures) WITH ORDINALITY u(m,o)),
    (SELECT string_agg('NULL::bigint',',' ORDER BY o) FROM unnest(measures) WITH ORDINALITY u(m,o)),
    replace(m_cols,'$P','c'), replace(m_cols,'$P','r'), replace(m_sum,'$P','x'), replace(seen_tpl,'$P','d'),
    replace(seen_tpl,'$P','i'), replace(replace(kind_tpl,'$S','k'),'$U','false'), replace(replace(kind_tpl,'$S','k'),'$U','true'),
    replace(replace(kind_tpl,'$S','s'),'$U','s.provider IS NULL'), d_attrs);

  -- Spend's day-bucket rows of the account's debits without a workspace
  -- (organization reads), for a ready scope: as the per-chat read sums them,
  -- one restricted row per day.
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_day_unassigned(a uuid, lo timestamp with time zone, hi timestamp with time zone)
    RETURNS TABLE(payload jsonb)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $$
    DECLARE first_day timestamp with time zone;last_day timestamp with time zone;
    BEGIN
      %2$s
      first_day:=CASE WHEN lo=date_trunc('day',lo AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' THEN lo
        ELSE(date_trunc('day',lo AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')+interval '1 day' END;
      last_day:=date_trunc('day',hi AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
      IF last_day<=first_day THEN first_day:=hi;last_day:=hi; END IF;
      RETURN QUERY SELECT jsonb_build_object('kind','restricted','payer','opengeni_credits','occurredAt',x.day,
          'm',jsonb_build_object(%3$s,'chargedMicros',sum(x.charged_micros)::bigint))
      FROM(SELECT r.day,%4$s,r.charged_micros,r.debits FROM opengeni_private.insights_usage_day_rollups r
          WHERE r.account_id=a AND r.workspace_id IS NULL AND r.day>=first_day AND r.day<last_day
        UNION ALL SELECT %5$s,%6$s,u.charged_micros,u.debits
          FROM opengeni_insights_internal.insights_usage_charge_unfolded(a,%7$s,%8$s,%8$s,first_day,last_day) u WHERE first_day<last_day
        UNION ALL SELECT %9$s,%10$s,(e.m->>'chargedMicros')::bigint,1::bigint
          FROM opengeni_insights_internal.insights_usage_amount_inputs(a,NULL,lo,first_day,'day') e WHERE lo<first_day
        UNION ALL SELECT %9$s,%10$s,(e.m->>'chargedMicros')::bigint,1::bigint
          FROM opengeni_insights_internal.insights_usage_amount_inputs(a,NULL,last_day,hi,'day') e WHERE last_day<hi) x
      GROUP BY x.day HAVING sum(x.calls)<>0 OR sum(x.debits)<>0;
    END
    $$;
  $create$, data_schema, owner_check,
    (SELECT string_agg(quote_literal(m)||',sum(x.'||quote_ident(m)||')::bigint',',' ORDER BY o) FROM unnest(measures) WITH ORDINALITY u(m,o)),
    replace(m_cols,'$P','r'), replace(day_of,'$P','u.hour'),
    (SELECT string_agg('0::bigint AS '||quote_ident(m),',' ORDER BY o) FROM unnest(measures) WITH ORDINALITY u(m,o)),
    nil, maxid, replace(day_of,'$P','e.occurred_at'), replace(m_json_input,'$P','e.m'));

  -- New bodies for 1972's charge apply, fold, truncate handler and
  -- maintenance definer (same signatures, owner and grants).
  -- The charge apply also adds its deltas to the day rollups, so every
  -- change of the charge rollups (folds and backfill steps) reaches them.
  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_insights_internal.insights_usage_charge_apply(deltas opengeni_private.insights_usage_charge_rollups[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    AS $$
    DECLARE emptied tid[];
    BEGIN
      %2$s
      WITH delta AS (
        SELECT d.account_id,d.workspace_id,d.hour,d.session_id,d.provider,d.model,d.scheduled_task_id,
          sum(d.charged_micros)::bigint AS charged_micros,sum(d.debits)::bigint AS debits
        FROM unnest(deltas) d
        GROUP BY d.account_id,d.workspace_id,d.hour,d.session_id,d.provider,d.model,d.scheduled_task_id
        HAVING sum(d.charged_micros)<>0 OR sum(d.debits)<>0
      ), applied AS (
        INSERT INTO opengeni_private.insights_usage_charge_rollups AS r
        SELECT * FROM delta ORDER BY account_id,workspace_id,hour,session_id,provider,model,scheduled_task_id
        ON CONFLICT(account_id,workspace_id,hour,session_id,provider,model,scheduled_task_id) DO UPDATE
          SET charged_micros=r.charged_micros+excluded.charged_micros,debits=r.debits+excluded.debits
        RETURNING r.ctid AS row_id,r.charged_micros,r.debits
      ), scoped AS (
        INSERT INTO opengeni_private.insights_usage_charge_rollup_scopes(account_id,workspace_id,ready)
        SELECT DISTINCT delta.account_id,delta.workspace_id,true FROM delta ORDER BY 1,2
        ON CONFLICT(account_id,workspace_id) DO NOTHING
      ) SELECT array_agg(e.row_id) INTO emptied FROM applied e WHERE e.charged_micros=0 AND e.debits=0;
      -- By the row addresses the upsert returned (a TID scan), so the cost
      -- is linear in the rows emptied.
      IF emptied IS NOT NULL THEN
        DELETE FROM opengeni_private.insights_usage_charge_rollups r
        WHERE r.ctid=ANY(emptied) AND r.charged_micros=0 AND r.debits=0;
      END IF;
      PERFORM opengeni_insights_internal.insights_usage_day_charges(deltas);
    END
    $$;
  $create$, data_schema, owner_check);

  -- The fold of one scope now also moves the chats whose attributes changed
  -- (before the charge deltas, which go under the chats' new sets) and folds
  -- the queued call deltas, in the same transaction under the same lock.
  -- A deleted scope's queued rows are dropped.
  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_insights_internal.insights_usage_charge_fold_scope(a uuid, wk uuid, max_rows integer) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $$
    DECLARE
      w uuid:=nullif(wk,'00000000-0000-0000-0000-000000000000'::uuid);
      change_bound bigint;
      pending_bound bigint;
      day_queued boolean:=false;
      deltas opengeni_private.insights_usage_charge_rollups[]:='{}';
      n_pending integer:=0;
      n_changes integer:=0;
      n_day integer:=0;
      live boolean;
    BEGIN
      %2$s
      IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Insights charge rollups fold in read committed only' USING ERRCODE='25001'; END IF;
      -- A TRUNCATE of the ledger, the calls, their hourly rollups or the
      -- sessions waits for this transaction.
      LOCK TABLE %1$I.model_call_facts, %1$I.credit_ledger_entries, %1$I.sessions,
        opengeni_private.insights_usage_hourly_rollups IN ACCESS SHARE MODE;
      IF NOT pg_try_advisory_xact_lock(opengeni_insights_internal.insights_usage_charge_fold_lock(a,wk)) THEN RETURN 0; END IF;
      SELECT max(q.id) INTO change_bound FROM(SELECT c.id FROM opengeni_private.insights_usage_charge_call_changes c
        WHERE c.account_id=a AND c.workspace_id=wk AND(c.account_id,c.workspace_id,c.id)>=(a,wk,0) AND(c.account_id,c.workspace_id,c.id)<=(a,wk,9223372036854775807)
        ORDER BY c.account_id,c.workspace_id,c.id LIMIT max_rows) q;
      SELECT max(q.id) INTO pending_bound FROM(SELECT p.id FROM opengeni_private.insights_usage_charge_pending p
        WHERE p.account_id=a AND p.workspace_key=wk AND(p.account_id,p.workspace_key,p.id)>=(a,wk,0) AND(p.account_id,p.workspace_key,p.id)<=(a,wk,9223372036854775807)
        ORDER BY p.account_id,p.workspace_key,p.id LIMIT max_rows) q;
      change_bound:=coalesce(change_bound,0);
      pending_bound:=coalesce(pending_bound,0);
      IF w IS NOT NULL THEN
        day_queued:=EXISTS(SELECT 1 FROM opengeni_private.insights_usage_attr_changes x
            WHERE x.account_id=a AND x.workspace_id=w AND(x.account_id,x.workspace_id,x.id)>=(a,w,0)
              AND(x.account_id,x.workspace_id,x.id)<=(a,w,9223372036854775807)
            ORDER BY x.account_id,x.workspace_id,x.id LIMIT 1)
          OR EXISTS(SELECT 1 FROM opengeni_private.insights_usage_call_deltas x
            WHERE x.account_id=a AND x.workspace_id=w AND(x.account_id,x.workspace_id,x.id)>=(a,w,0)
              AND(x.account_id,x.workspace_id,x.id)<=(a,w,9223372036854775807)
            ORDER BY x.account_id,x.workspace_id,x.id LIMIT 1);
      END IF;
      IF change_bound=0 AND pending_bound=0 AND NOT day_queued THEN RETURN 0; END IF;
      IF change_bound>0 OR pending_bound>0 THEN
        -- One statement, so the deltas and the deleted rows come from one
        -- snapshot: a row committed meanwhile is neither added nor deleted.
        WITH unfolded AS MATERIALIZED(
            SELECT * FROM opengeni_insights_internal.insights_usage_charge_unfolded(a,wk,change_bound,pending_bound,'-infinity','infinity')),
          pending_done AS(DELETE FROM opengeni_private.insights_usage_charge_pending p
            WHERE p.account_id=a AND p.workspace_key=wk AND(p.account_id,p.workspace_key,p.id)>=(a,wk,0) AND(p.account_id,p.workspace_key,p.id)<=(a,wk,pending_bound) RETURNING 1),
          changes_done AS(DELETE FROM opengeni_private.insights_usage_charge_call_changes c
            WHERE c.account_id=a AND c.workspace_id=wk AND(c.account_id,c.workspace_id,c.id)>=(a,wk,0) AND(c.account_id,c.workspace_id,c.id)<=(a,wk,change_bound) RETURNING 1)
        SELECT(SELECT coalesce(array_agg(ROW(a,w,u.hour,u.session_id,u.provider,u.model,u.scheduled_task_id,
              u.charged_micros,u.debits)::opengeni_private.insights_usage_charge_rollups),'{}') FROM unfolded u),
          (SELECT count(*) FROM pending_done),(SELECT count(*) FROM changes_done)
        INTO deltas,n_pending,n_changes;
      END IF;
      -- Rollups need their parents: a deleted scope's queue rows are dropped
      -- (its rollups went with it), and a live scope's parents are kept until
      -- commit. Taken once the charge deltas are known.
      PERFORM 1 FROM %1$I.managed_accounts WHERE id=a FOR KEY SHARE;
      live:=FOUND;
      IF live AND w IS NOT NULL THEN
        PERFORM 1 FROM %1$I.workspaces WHERE id=w AND account_id=a FOR KEY SHARE;
        live:=FOUND;
      END IF;
      IF NOT live THEN
        IF w IS NOT NULL THEN
          WITH attr_done AS(DELETE FROM opengeni_private.insights_usage_attr_changes x WHERE x.id IN(
                SELECT y.id FROM opengeni_private.insights_usage_attr_changes y
                WHERE y.account_id=a AND y.workspace_id=w AND(y.account_id,y.workspace_id,y.id)>=(a,w,0)
                ORDER BY y.account_id,y.workspace_id,y.id LIMIT greatest(max_rows,1)) RETURNING 1),
            calls_done AS(DELETE FROM opengeni_private.insights_usage_call_deltas x WHERE x.id IN(
                SELECT y.id FROM opengeni_private.insights_usage_call_deltas y
                WHERE y.account_id=a AND y.workspace_id=w AND(y.account_id,y.workspace_id,y.id)>=(a,w,0)
                ORDER BY y.account_id,y.workspace_id,y.id LIMIT greatest(max_rows,1)) RETURNING 1)
          SELECT(SELECT count(*) FROM attr_done)+(SELECT count(*) FROM calls_done) INTO n_day;
        END IF;
        RETURN n_pending+n_changes+n_day;
      END IF;
      IF w IS NOT NULL THEN n_day:=opengeni_insights_internal.insights_usage_day_moves(a,w,max_rows); END IF;
      IF cardinality(deltas)>0 THEN PERFORM opengeni_insights_internal.insights_usage_charge_apply(deltas); END IF;
      IF w IS NOT NULL THEN n_day:=n_day+opengeni_insights_internal.insights_usage_day_calls_fold(a,w,max_rows); END IF;
      RETURN n_pending+n_changes+n_day;
    END
    $$;
  $create$, data_schema, owner_check);

  -- TRUNCATE: of the ledger (no charge left) or the calls (every debit's
  -- attribution changes), as before, and every day scope is backfilled
  -- again; of the hourly call rollups, their queued deltas go and every day
  -- scope is backfilled again; of the sessions, every recorded set goes with
  -- the day rollups. Readers return to per-chat rows until then.
  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_insights_internal.insights_usage_charge_truncated() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    AS $$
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
      IF TG_ARGV[0] IN('calls','sessions') THEN
        DELETE FROM opengeni_private.insights_usage_attr_changes;
        DELETE FROM opengeni_private.insights_usage_day_rollups;
        DELETE FROM opengeni_private.insights_usage_chat_dims;
        DELETE FROM opengeni_private.insights_usage_dims;
      END IF;
      UPDATE opengeni_private.insights_usage_day_rollup_scopes SET ready=false,backfilled_from=NULL
        WHERE ready OR backfilled_from IS NOT NULL;
      RETURN NULL;
    END
    $$;
  $create$, data_schema);

  -- The worker's maintenance entry point, one short transaction per call.
  -- With backfill false it folds the scopes with queued rows in turn (the
  -- charge queues, the call deltas and the attribute changes), from where
  -- the last pass stopped (at most max_rows queue rows and 64 scopes per
  -- call, and no further scope once the pass has run 10 seconds, so one
  -- costly scope commits before the call's timeout instead of rolling the
  -- other scopes' folds back), and returns the queue rows folded or
  -- dropped. With backfill true it takes one step of a charge or day scope
  -- that is not ready, picked at
  -- random, and returns 1, or 0 when there is none. Content-free: it returns
  -- a count. It only try-locks scopes.
  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.maintain_insights_usage_charge_rollups_v1(max_rows integer, backfill boolean) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
    SET jit TO 'off'
    AS $$
    DECLARE
      nil constant uuid:='00000000-0000-0000-0000-000000000000';
      batch integer:=greatest(1,least(coalesce(max_rows,5000),50000));
      started timestamp with time zone:=clock_timestamp();
      scope record;
      done integer:=0;
      visited integer:=0;
      stepped boolean:=false;
      own_cursor boolean;
      wrapped boolean:=false;
      ca uuid;
      cw uuid;
      start_a uuid;
      start_w uuid;
      next_a uuid;
      next_w uuid;
      prior_account text:=current_setting('opengeni.account_id',true);
      prior_workspace text:=current_setting('opengeni.workspace_id',true);
      prior_protocol text:=current_setting('opengeni.session_variable_set_attachments_v1',true);
    BEGIN
      LOCK TABLE %1$I.model_call_facts, %1$I.credit_ledger_entries, %1$I.sessions,
        opengeni_private.insights_usage_hourly_rollups IN ACCESS SHARE MODE;
      -- The folds read chats' attributes; this release writes sessions with
      -- variable set attachments, so its maintenance reads them too.
      PERFORM set_config('opengeni.session_variable_set_attachments_v1','1',true);
      IF coalesce(backfill,false) THEN
        FOR scope IN SELECT s.kind,s.account_id,s.workspace_id FROM(
            SELECT 'charge'::text AS kind,c.account_id,c.workspace_id FROM opengeni_private.insights_usage_charge_rollup_scopes c WHERE NOT c.ready
            UNION ALL SELECT 'day',d.account_id,d.workspace_id FROM opengeni_private.insights_usage_day_rollup_scopes d WHERE NOT d.ready) s
            ORDER BY pg_catalog.random() LIMIT 64 LOOP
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
              batch*2) IS NOT NULL;
          ELSE
            stepped:=opengeni_insights_internal.insights_usage_day_backfill_step(scope.account_id,scope.workspace_id,
              batch*2) IS NOT NULL;
          END IF;
          DELETE FROM opengeni_private.insights_fact_read_runtime_capabilities
            WHERE backend_pid=pg_backend_pid() AND transaction_id=pg_current_xact_id() AND capability_kind='model_call_facts';
          EXIT WHEN stepped;
        END LOOP;
        PERFORM set_config('opengeni.account_id',coalesce(prior_account,''),true),
          set_config('opengeni.workspace_id',coalesce(prior_workspace,''),true),
          set_config('opengeni.session_variable_set_attachments_v1',coalesce(prior_protocol,''),true);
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
        done:=done+opengeni_insights_internal.insights_usage_charge_fold_scope(ca,cw,batch-done);
        DELETE FROM opengeni_private.insights_fact_read_runtime_capabilities
          WHERE backend_pid=pg_backend_pid() AND transaction_id=pg_current_xact_id() AND capability_kind='model_call_facts';
        EXIT WHEN done>=batch OR visited>=64 OR clock_timestamp()-started>=interval '10 seconds';
      END LOOP;
      IF own_cursor THEN
        UPDATE opengeni_private.insights_usage_charge_fold_cursor SET account_id=ca,workspace_key=cw;
      END IF;
      PERFORM set_config('opengeni.account_id',coalesce(prior_account,''),true),
        set_config('opengeni.workspace_id',coalesce(prior_workspace,''),true),
        set_config('opengeni.session_variable_set_attachments_v1',coalesce(prior_protocol,''),true);
      RETURN done;
    END
    $$;
  $create$, data_schema);
END
$install$;

REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_dim_key(opengeni_private.insights_usage_chat_attrs) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_chat_attrs_of(uuid, uuid, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_absent_dim(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_chat_dims_ensure(uuid, uuid, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_apply(opengeni_private.insights_usage_day_rollups[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_chat_folded(uuid, uuid, uuid, timestamp with time zone, timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_charges(opengeni_private.insights_usage_charge_rollups[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_moves(uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_calls_fold(uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_backfill_step(uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_hourly_capture() FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_session_changed() FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_site_calls_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_site_calls_delete() FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_site_calls_update() FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_ready(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_inputs(uuid, uuid, timestamp with time zone, timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_payloads(uuid, uuid, text, timestamp with time zone, timestamp with time zone, boolean, boolean, text, text, boolean, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_day_unassigned(uuid, timestamp with time zone, timestamp with time zone) FROM PUBLIC;

CREATE TRIGGER insights_usage_day_capture AFTER INSERT OR UPDATE OR DELETE ON opengeni_private.insights_usage_hourly_rollups
  FOR EACH ROW EXECUTE FUNCTION opengeni_insights_internal.insights_usage_day_hourly_capture();
CREATE TRIGGER insights_usage_day_truncate AFTER TRUNCATE ON opengeni_private.insights_usage_hourly_rollups
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_insights_internal.insights_usage_charge_truncated('hourly');
CREATE TRIGGER insights_usage_day_session AFTER INSERT OR DELETE ON sessions
  FOR EACH ROW EXECUTE FUNCTION opengeni_insights_internal.insights_usage_day_session_changed();
CREATE TRIGGER insights_usage_day_session_update AFTER UPDATE OF account_id, workspace_id, root_session_id, visibility,
    owner_organization_membership_id, owner_subject_id, site_access_root_id, site_owner_subject_id, channel_id, agent_id ON sessions
  FOR EACH ROW WHEN ((OLD.account_id, OLD.workspace_id, OLD.root_session_id, OLD.visibility, OLD.owner_organization_membership_id,
      OLD.owner_subject_id, OLD.site_access_root_id IS NULL, OLD.site_owner_subject_id, OLD.channel_id, OLD.agent_id)
    IS DISTINCT FROM (NEW.account_id, NEW.workspace_id, NEW.root_session_id, NEW.visibility, NEW.owner_organization_membership_id,
      NEW.owner_subject_id, NEW.site_access_root_id IS NULL, NEW.site_owner_subject_id, NEW.channel_id, NEW.agent_id))
  EXECUTE FUNCTION opengeni_insights_internal.insights_usage_day_session_changed();
CREATE TRIGGER insights_usage_day_truncate AFTER TRUNCATE ON sessions
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_insights_internal.insights_usage_charge_truncated('sessions');
CREATE TRIGGER insights_usage_day_site_insert AFTER INSERT ON model_call_facts
  REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_insights_internal.insights_usage_day_site_calls_insert();
CREATE TRIGGER insights_usage_day_site_delete AFTER DELETE ON model_call_facts
  REFERENCING OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_insights_internal.insights_usage_day_site_calls_delete();
CREATE TRIGGER insights_usage_day_site_update AFTER UPDATE ON model_call_facts
  REFERENCING OLD TABLE AS removed NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_insights_internal.insights_usage_day_site_calls_update();

-- Spend's reader: for day buckets of a ready workspace (and the account's
-- debits without one), when the caller asked for the day rollups and reads
-- as a person (not as a site viewer or an agent scoped to one chat), the
-- payloads come from the day rollups; otherwise as before. Patched in place
-- at exact anchors, so the signature, owner, grants, SECURITY DEFINER and
-- SET options are unchanged; a definition that no longer matches fails the
-- migration.
DO $reader$
DECLARE
  usage_rows regprocedure := 'opengeni_private.insights_scoped_usage_rows(uuid,uuid,timestamptz,timestamptz,text,uuid[],boolean)'::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(usage_rows);
  anchors constant text[] := ARRAY[
    $old$      detail_allowed boolean;inventory uuid;
$old$,
    $old$            RETURN QUERY WITH inventory_sessions AS MATERIALIZED(
$old$,
    $old$                'm',jsonb_object_agg(key,amount)) FROM hidden_fields GROUP BY kind,person,payer,workspace,bucket;
$old$,
    $old$        IF p_workspace IS NULL THEN RETURN QUERY
$old$];
  replacements constant text[] := ARRAY[
    $new$      detail_allowed boolean;inventory uuid;
      day_rollups boolean:=p_granularity='day' AND current_setting('opengeni.insights_usage_day_rollups',true)='on'
        AND nullif(current_setting('opengeni.agent_root_session_id',true),'') IS NULL AND coalesce(subject_value,'') NOT LIKE 'site:%';
$new$,
    $new$            IF day_rollups AND opengeni_insights_internal.insights_usage_day_ready(a,w.id) THEN
              RETURN QUERY SELECT x.payload FROM opengeni_insights_internal.insights_usage_day_payloads(a,w.id,w.name,p_since,p_until,
                p_workspace IS NULL,owner_index IS NOT NULL,owner_key,personal_owners[owner_index],detail_allowed,w.id=ANY(shared_ids)) x;
            ELSE
            RETURN QUERY WITH inventory_sessions AS MATERIALIZED(
$new$,
    $new$                'm',jsonb_object_agg(key,amount)) FROM hidden_fields GROUP BY kind,person,payer,workspace,bucket;
            END IF;
$new$,
    $new$        IF p_workspace IS NULL AND day_rollups AND opengeni_insights_internal.insights_usage_day_ready(a,NULL) THEN
          RETURN QUERY SELECT x.payload FROM opengeni_insights_internal.insights_usage_day_unassigned(a,p_since,p_until) x;
        ELSIF p_workspace IS NULL THEN RETURN QUERY
$new$];
  i integer;
BEGIN
  FOR i IN 1..cardinality(anchors) LOOP
    IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchors[i], '')))
      <> pg_catalog.length(anchors[i]) THEN
      RAISE EXCEPTION 'insights day rollups: % changed near: %', usage_rows, anchors[i];
    END IF;
    definition := pg_catalog.replace(definition, anchors[i], replacements[i]);
  END LOOP;
  EXECUTE definition;
END
$reader$;

-- Every SECURITY DEFINER trigger function of the rollups (1972 and this
-- migration) begins with the owner trigger guard, as 1968 wraps the earlier
-- ones: it refuses to run for a table whose owner lacks the function owner's
-- rights. The body is otherwise unchanged and runs as a nested block; owner,
-- grants, SET clauses and triggers stay as they are. A body that cannot be
-- wrapped fails the migration.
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
