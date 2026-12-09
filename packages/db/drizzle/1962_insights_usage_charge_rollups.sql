-- deployment-mode: rolling
-- online-safety-exception: explicit-lock: CREATE TRIGGER takes SHARE ROW EXCLUSIVE on the ledger and the calls anyway; taking it first on all four tables, in the order an account deletion locks them, with 300 ms retried attempts, makes a writer wait briefly instead of deadlocking
-- online-safety-exception: unbatched-data: inserts one not-ready scope row per managed account and per workspace (a few thousand in production, no ledger or fact read) under the trigger locks; the charge sums are filled online by the worker's batched backfill steps.
-- Spend's charged amounts over a month or longer answer from hourly charge
-- rollups instead of reading every debit of the window.
--
-- insights_usage_amount_inputs (Spend's totals, series and breakdown) summed
-- every model_usage_debit of the window and found each debit's call to
-- attribute it to a chat, provider, model and schedule: about 281k debits and
-- as many call lookups for 30 days of a busy workspace (7 s), and 90 days hit
-- the 10 s timeout. Model call facts already have hourly rollups; charges did
-- not.
--
-- opengeni_private.insights_usage_charge_rollups holds, per account, debit
-- workspace, UTC hour of the debit and call identity (chat, provider, model,
-- schedule), the charged micros and the number of debits, attributed exactly
-- as the raw reader does: a debit (type model_usage_debit, source
-- model_response, negative amount) matches the call with its workspace, turn
-- (left(source_id,36), when source_id starts with a uuid and a colon) and
-- source key (substr(source_id,38)); otherwise its own metadata sessionId (a
-- valid uuid) names the chat and provider, model and schedule are null.
--
-- Writers only append. Statement triggers on the ledger and the calls insert
-- what changed into two owner-only queues and take no lock and read nothing:
-- * insights_usage_charge_pending: one signed row per eligible debit
--   inserted, deleted or moved (+1 for the new version, -1 for the old), with
--   its hour, call key and metadata chat.
-- * insights_usage_charge_call_changes: one row per call key whose call was
--   inserted, deleted or changed, with the identity the key had before the
--   change (all null when it had no call).
-- A debit and its call written concurrently never need to see each other:
-- attribution happens later, when the worker folds the queues into the
-- rollups (opengeni_private.maintain_insights_usage_charge_rollups_v1), and
-- readers add the part not folded yet (insights_usage_charge_unfolded), so
-- the rollups plus the unfolded part equal the debits' hourly groups in every
-- snapshot. No writer waits for another writer of the workspace or for the
-- fold, so there is no write-path ceiling or deadlock from these triggers.
--
-- The fold of one scope runs under a fold-only advisory lock that writers
-- never take. In one statement (one snapshot) it computes the deltas of the
-- queue rows up to a bound and deletes exactly those rows:
-- * a pending debit goes to the group of its key's call as of the folded
--   call changes (that call, or its metadata chat when there is none);
-- * a key with folded call changes moves its debits already in the rollups
--   (its ledger debits minus its unfolded pending rows) from the identity
--   before the first change (the old values on its earliest queued change)
--   to the identity after the last folded one (the old values on its next
--   queued change, or the call recorded now).
-- That reconstruction needs the changes of one key to commit in id order: a
-- call's row lock and its unique (workspace, turn, source key) entry make
-- every later change of the key wait for the earlier transaction, and the
-- identity sequence hands out ids in call order (cache 1, the default), so a
-- change row is never visible before an earlier change row of its key.
-- Debits are matched to a call by their source id, built from the lowercase
-- uuid text Postgres writes (or its uppercase form), as console spend does; a
-- debit with a mixed-case turn id, which no writer produces, is not moved
-- when its call changes later.
-- Changes in a deleted account or workspace are skipped or dropped by the
-- fold: its rollups and scope rows are removed by their foreign keys, and a
-- workspace deletion moves its debits (workspace_id set null) to the
-- account's unmatched rows, which the ledger trigger queues there.
--
-- A fold reads the queue rows it folds and, by index, the other rows of
-- their call keys, so its cost follows the rows folded, not the length of
-- the queue. Each worker pass folds the scopes with queued rows in turn
-- (round robin from where the last pass stopped), so one scope's backlog
-- never holds up another's. Folds and backfill steps run in separate
-- transactions and lock the account and workspace rows only to write their
-- deltas, so sessions that update those rows wait only for that write.
--
-- Readiness is per scope (account and workspace, or the account's debits
-- without a workspace) in insights_usage_charge_rollup_scopes. Under the
-- trigger locks every existing scope gets a not-ready row and no ledger is
-- read. The worker then backfills a scope newest first, at most a week and
-- about 10,000 of its debits per step under the scope's fold lock: the raw
-- sums minus the rollups minus the unfolded part of a range of hours, read
-- in one snapshot, added to the rollups. It records how far back the scope
-- is complete and
-- marks it ready when nothing older remains. Folds and steps only add, so
-- they commute with each other and with writers. A scope without a row was
-- created later, so the fold creates it ready. Readers use the rollups only
-- for a ready scope and read the debits as before otherwise, for 5-minute
-- buckets and for the ragged edges of a window that does not start or end on
-- a UTC hour.
--
-- Rolling: new owner-only tables and routines in opengeni_private and
-- opengeni_insights_internal (the trigger definers run as the owner and only
-- insert), triggers on the ledger and the facts, and a new body for
-- insights_usage_amount_inputs with the same signature, owner, grants and
-- result. The worker's runtime EXECUTE on the maintenance definer is withheld
-- for one release (DEFERRED_RUNTIME_PRIVATE_ROUTINES): the previous release
-- does not know it and would refuse the grant. Until a later migration grants
-- it the queues only grow (one small row per charge), no scope becomes ready
-- and Spend reads the debits as before.
SET LOCAL statement_timeout = '5min';

-- Lock the four tables first, briefly and with retries, in the order an
-- account deletion takes them, so a concurrent writer is never caught in a
-- cycle with this migration. Every later statement here finds its locks held.
DO $lock$
DECLARE attempt integer;
BEGIN
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
      LOCK TABLE managed_accounts, workspaces, model_call_facts, credit_ledger_entries IN SHARE ROW EXCLUSIVE MODE;
      -- The scope rows' foreign keys below lock every account and workspace
      -- row; a session holding one for update (a workspace deletion or
      -- setting change) is waited out here, with the same retries.
      PERFORM 1 FROM managed_accounts FOR KEY SHARE;
      PERFORM 1 FROM workspaces FOR KEY SHARE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END
$lock$;

CREATE TABLE opengeni_private.insights_usage_charge_rollups (
    account_id uuid NOT NULL REFERENCES managed_accounts(id) ON DELETE CASCADE,
    -- The debit's workspace; null for debits without one.
    workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE,
    hour timestamp with time zone NOT NULL,
    session_id uuid,
    provider text,
    model text,
    scheduled_task_id uuid,
    -- sum(-amount_micros) and count of the group's debits. A scope that is
    -- not ready yet may hold negative partial sums; a group whose debits all
    -- moved away is deleted.
    charged_micros bigint NOT NULL,
    debits bigint NOT NULL,
    CONSTRAINT insights_usage_charge_rollups_key UNIQUE NULLS NOT DISTINCT
      (account_id, workspace_id, hour, session_id, provider, model, scheduled_task_id)
);
-- A workspace deletion's cascade finds the workspace's rows by this index.
CREATE INDEX insights_usage_charge_rollups_workspace_idx
  ON opengeni_private.insights_usage_charge_rollups (workspace_id) WHERE workspace_id IS NOT NULL;
-- The day rollups (1967) recompute one chat's folded charges by this index.
CREATE INDEX insights_usage_charge_rollups_chat_idx
  ON opengeni_private.insights_usage_charge_rollups (account_id, workspace_id, session_id, hour);
COMMENT ON TABLE opengeni_private.insights_usage_charge_rollups IS
  'Hourly sums of model_usage_debit charges per call identity, folded from the charge queues (1962); with the unfolded queue rows they equal the debits. Read only for a ready scope.';

CREATE TABLE opengeni_private.insights_usage_charge_rollup_scopes (
    account_id uuid NOT NULL REFERENCES managed_accounts(id) ON DELETE CASCADE,
    workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE,
    -- The rollups include the debits written before the triggers.
    ready boolean NOT NULL DEFAULT false,
    -- Hours from here on already include the debits written before the
    -- triggers (backfilled newest first); null before the first step.
    backfilled_from timestamp with time zone,
    CONSTRAINT insights_usage_charge_rollup_scopes_key UNIQUE NULLS NOT DISTINCT (account_id, workspace_id)
);
CREATE INDEX insights_usage_charge_rollup_scopes_workspace_idx
  ON opengeni_private.insights_usage_charge_rollup_scopes (workspace_id) WHERE workspace_id IS NOT NULL;
-- The scopes still to backfill; empty once every scope is ready.
CREATE INDEX insights_usage_charge_rollup_scopes_backfill_idx
  ON opengeni_private.insights_usage_charge_rollup_scopes (account_id) WHERE NOT ready;
COMMENT ON TABLE opengeni_private.insights_usage_charge_rollup_scopes IS
  'Per account and debit workspace: whether insights_usage_charge_rollups holds every debit (1962).';

-- The queues have no foreign keys, so an append checks no parent row. The
-- workspace key is the debit's workspace, or the nil uuid for debits without
-- one, so a scope is one equality on the index.
CREATE TABLE opengeni_private.insights_usage_charge_pending (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id uuid NOT NULL,
    workspace_key uuid NOT NULL,
    hour timestamp with time zone NOT NULL,
    -- The debit's call key; null when its source id names no call.
    turn_id uuid,
    source_key text,
    metadata_session uuid,
    -- +/- the debit's charged micros, and +1 or -1.
    charged_micros bigint NOT NULL,
    debits integer NOT NULL
);
-- A fold reads a scope's rows in id order, always as a row comparison on
-- (account_id, workspace_key, id), which no other index can serve.
CREATE INDEX insights_usage_charge_pending_scope_idx
  ON opengeni_private.insights_usage_charge_pending (account_id, workspace_key, id);
-- A fold finds the queued debits of a call key whose call changed, by the
-- key alone (checking the scope after), so the scope index can't serve it.
CREATE INDEX insights_usage_charge_pending_key_idx
  ON opengeni_private.insights_usage_charge_pending (turn_id, source_key)
  WHERE turn_id IS NOT NULL;
COMMENT ON TABLE opengeni_private.insights_usage_charge_pending IS
  'Eligible debits inserted, deleted or moved and not folded into insights_usage_charge_rollups yet (1962).';

-- Ids must follow call order (cache 1, the identity default); see above.
CREATE TABLE opengeni_private.insights_usage_charge_call_changes (
    id bigint GENERATED ALWAYS AS IDENTITY (CACHE 1) PRIMARY KEY,
    account_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    turn_id uuid NOT NULL,
    source_key text NOT NULL,
    -- The key's call before this change; all null when it had none.
    session_id uuid,
    provider text,
    model text,
    scheduled_task_id uuid
);
CREATE INDEX insights_usage_charge_call_changes_scope_idx
  ON opengeni_private.insights_usage_charge_call_changes (account_id, workspace_id, id);
-- A fold finds the first change of a key after the rows it folds, by the
-- key alone, as for the pending debits.
CREATE INDEX insights_usage_charge_call_changes_key_idx
  ON opengeni_private.insights_usage_charge_call_changes (turn_id, source_key, id);
COMMENT ON TABLE opengeni_private.insights_usage_charge_call_changes IS
  'Call keys whose call changed, with the identity before the change, not folded into insights_usage_charge_rollups yet (1962).';

-- The scope after which the next fold pass starts, so every scope with
-- queued rows gets its turn however large another scope's backlog is.
CREATE TABLE opengeni_private.insights_usage_charge_fold_cursor (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    account_id uuid NOT NULL,
    workspace_key uuid NOT NULL
);
INSERT INTO opengeni_private.insights_usage_charge_fold_cursor (account_id, workspace_key)
VALUES ('00000000-0000-0000-0000-000000000000', '00000000-0000-0000-0000-000000000000');
COMMENT ON TABLE opengeni_private.insights_usage_charge_fold_cursor IS
  'Where the last pass of maintain_insights_usage_charge_rollups_v1 stopped folding (1962).';

REVOKE ALL ON TABLE opengeni_private.insights_usage_charge_rollups FROM PUBLIC;
REVOKE ALL ON TABLE opengeni_private.insights_usage_charge_rollup_scopes FROM PUBLIC;
REVOKE ALL ON TABLE opengeni_private.insights_usage_charge_pending FROM PUBLIC;
REVOKE ALL ON TABLE opengeni_private.insights_usage_charge_call_changes FROM PUBLIC;
REVOKE ALL ON TABLE opengeni_private.insights_usage_charge_fold_cursor FROM PUBLIC;

DO $install$
DECLARE
  data_schema text := current_schema();
  uuid_prefix constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
  owner_check text;
  debit_columns text;
  debit_eligible constant text := $sql$x.type='model_usage_debit' AND x.source_type='model_response' AND x.amount_micros<0$sql$;
  live_debit text;
  live_call text;
  ledger_sources text[];
  facts_sources text[];
  event_names constant text[] := ARRAY['insert', 'delete', 'update'];
  i int;
BEGIN
  owner_check := pg_catalog.format($sql$IF current_user IS DISTINCT FROM pg_get_userbyid((SELECT relowner FROM pg_class
          WHERE oid='%1$s.credit_ledger_entries'::regclass)) THEN
        RAISE EXCEPTION 'Insights charge rollups are owner-maintained only' USING ERRCODE='42501'; END IF;$sql$, data_schema);
  -- A debit's queue columns with a sign.
  debit_columns := pg_catalog.format($sql$x.account_id,coalesce(x.workspace_id,'00000000-0000-0000-0000-000000000000'::uuid),
      date_trunc('hour',x.occurred_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
      CASE WHEN x.source_id~'%1$s:.' THEN left(x.source_id,36)::uuid END,
      CASE WHEN x.source_id~'%1$s:.' THEN substr(x.source_id,38) END,
      CASE WHEN x.metadata->>'sessionId'~'%1$s$' THEN(x.metadata->>'sessionId')::uuid END,
      -%%1$s*x.amount_micros,%%1$s$sql$, uuid_prefix);
  live_debit := pg_catalog.format($sql$EXISTS(SELECT 1 FROM %1$I.managed_accounts live WHERE live.id=x.account_id)
      AND(x.workspace_id IS NULL OR EXISTS(SELECT 1 FROM %1$I.workspaces live WHERE live.id=x.workspace_id))$sql$, data_schema);
  live_call := pg_catalog.format($sql$EXISTS(SELECT 1 FROM %1$I.workspaces live WHERE live.id=x.workspace_id AND live.account_id=x.account_id)$sql$,
    data_schema);

  -- Hourly charge groups of one scope read from the debits, exactly as the
  -- raw reader attributes them. Stable: it reads in its caller's snapshot.
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_charge_scan(a uuid, w uuid, lo timestamp with time zone, hi timestamp with time zone)
    RETURNS TABLE(hour timestamp with time zone, session_id uuid, provider text, model text, scheduled_task_id uuid, charged_micros bigint, debits bigint)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $$
      WITH debits AS MATERIALIZED(
        -- One branch per kind of scope, so the debit index finds the scope's
        -- workspace in every plan of this function, whatever the arguments.
        SELECT -c.amount_micros AS charged,date_trunc('hour',c.occurred_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS hour,
          CASE WHEN c.source_id~'%2$s:.' THEN left(c.source_id,36)::uuid END AS turn_id,substr(c.source_id,38) AS source_key,
          c.metadata->>'sessionId' AS metadata_session
        FROM %1$I.credit_ledger_entries c
        WHERE w IS NOT NULL AND c.account_id=a AND c.workspace_id=w AND c.type='model_usage_debit'
          AND c.source_type='model_response' AND c.amount_micros<0 AND c.occurred_at>=lo AND c.occurred_at<hi
        UNION ALL
        SELECT -c.amount_micros AS charged,date_trunc('hour',c.occurred_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS hour,
          CASE WHEN c.source_id~'%2$s:.' THEN left(c.source_id,36)::uuid END AS turn_id,substr(c.source_id,38) AS source_key,
          c.metadata->>'sessionId' AS metadata_session
        FROM %1$I.credit_ledger_entries c
        WHERE w IS NULL AND c.account_id=a AND c.workspace_id IS NULL AND c.type='model_usage_debit'
          AND c.source_type='model_response' AND c.amount_micros<0 AND c.occurred_at>=lo AND c.occurred_at<hi
      ), matched AS(
        SELECT d.charged,d.hour,f.provider,f.model,f.scheduled_task_id,
          coalesce(f.session_id,CASE WHEN d.metadata_session~'%2$s$' THEN d.metadata_session::uuid END) AS session_id
        FROM debits d LEFT JOIN LATERAL(SELECT f.session_id,f.provider,f.model,f.scheduled_task_id FROM %1$I.model_call_facts f
          WHERE f.account_id=a AND f.workspace_id=w AND f.turn_id=d.turn_id AND f.source_key=d.source_key LIMIT 1) f ON true
      ) SELECT m.hour,m.session_id,m.provider,m.model,m.scheduled_task_id,sum(m.charged)::bigint,count(*)::bigint
      FROM matched m GROUP BY m.hour,m.session_id,m.provider,m.model,m.scheduled_task_id
    $$;
  $create$, data_schema, uuid_prefix);

  -- The part of one scope's charge groups not folded into the rollups yet
  -- (wk: the workspace, or the nil uuid for debits without one), within
  -- [lo, hi). Folding queue rows up to change_through and pending_through
  -- adds exactly this to the rollups; with both at the bigint maximum it is
  -- everything the rollups lack. Stable: it reads in its caller's snapshot,
  -- and every input is read in that one snapshot. It reads the queue rows up
  -- to the bounds and, by index, only the other rows of their call keys, so
  -- a fold costs the rows it folds, however long the scope's queue. A SQL
  -- function's plan does not know its arguments, and the queues' statistics
  -- may be stale, so the plan must not depend on estimates. A scope's queue
  -- rows are read as a row comparison that only the scope index can serve,
  -- next to plain equalities on the scope that keep the row estimates small
  -- (a row comparison alone is estimated at a large share of the queue);
  -- every other read is a per-row LATERAL lookup, kept out of join
  -- reordering by a LIMIT or OFFSET. A queue lookup by call key names only
  -- the key, and a ledger lookup only the account and the source id (the
  -- scope is checked after), so only the key or source index matches all
  -- of its conditions. No two row sets are joined, so no estimate can turn a fold
  -- into a scan of a whole table, of other scopes' backlog, or a nested loop
  -- over two queue batches. The rollup functions run without JIT: a fold's
  -- plans are made on every call, and compiling them would cost more than
  -- the fold.
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_charge_unfolded(a uuid, wk uuid, change_through bigint,
    pending_through bigint, lo timestamp with time zone, hi timestamp with time zone)
    RETURNS TABLE(hour timestamp with time zone, session_id uuid, provider text, model text, scheduled_task_id uuid, charged_micros bigint, debits bigint)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $$
      WITH changes AS MATERIALIZED(
        SELECT c.id,c.turn_id,c.source_key,c.session_id,c.provider,c.model,c.scheduled_task_id
        FROM opengeni_private.insights_usage_charge_call_changes c
        WHERE c.account_id=a AND c.workspace_id=wk AND(c.account_id,c.workspace_id,c.id)>=(a,wk,0) AND(c.account_id,c.workspace_id,c.id)<=(a,wk,change_through)
      ), moved AS MATERIALIZED(
        -- Keys with folded changes, and the identity they had before them.
        -- The key's debit source ids are columns here: under row security an
        -- expression of the key computed inside the ledger lookup can't be an
        -- index condition, so the lookup would walk the account's debits.
        SELECT DISTINCT ON(c.turn_id,c.source_key) c.turn_id,c.source_key,c.session_id,c.provider,c.model,c.scheduled_task_id,
          c.turn_id::text||':'||c.source_key AS source_lower,upper(c.turn_id::text)||':'||c.source_key AS source_upper
        FROM changes c ORDER BY c.turn_id,c.source_key,c.id
      ), pending AS MATERIALIZED(
        SELECT p.id,p.hour,p.turn_id,p.source_key,p.metadata_session,p.charged_micros,p.debits
        FROM opengeni_private.insights_usage_charge_pending p
        WHERE p.account_id=a AND p.workspace_key=wk AND(p.account_id,p.workspace_key,p.id)>=(a,wk,0) AND(p.account_id,p.workspace_key,p.id)<=(a,wk,pending_through)
      ), deltas AS(
        -- A moved key's debits already in the rollups (its ledger debits
        -- minus every queued row of the key, folded now or later) move from
        -- the identity before its folded changes to the one after them: the
        -- identity before its first change that is not folded, else its call.
        SELECT x.hour,coalesce(v.session_id,x.metadata_session) AS session_id,v.provider,v.model,v.scheduled_task_id,
          v.sign*x.charged AS charged,v.sign*x.n AS n
        FROM moved m
        LEFT JOIN LATERAL(SELECT true AS found,c.session_id,c.provider,c.model,c.scheduled_task_id
          FROM(SELECT c.* FROM opengeni_private.insights_usage_charge_call_changes c
            WHERE c.turn_id=m.turn_id AND c.source_key=m.source_key AND c.id>change_through OFFSET 0) c
          WHERE c.account_id=a AND c.workspace_id=wk ORDER BY c.id LIMIT 1) l ON true
        LEFT JOIN LATERAL(SELECT f.session_id,f.provider,f.model,f.scheduled_task_id FROM %1$I.model_call_facts f
          WHERE l.found IS NULL AND f.account_id=a AND f.workspace_id=wk AND f.turn_id=m.turn_id AND f.source_key=m.source_key LIMIT 1) f ON true
        CROSS JOIN LATERAL(
          SELECT date_trunc('hour',c.occurred_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS hour,
            CASE WHEN c.metadata->>'sessionId'~'%2$s$' THEN(c.metadata->>'sessionId')::uuid END AS metadata_session,
            -c.amount_micros AS charged,1::bigint AS n
          FROM(SELECT c.occurred_at,c.metadata,c.amount_micros,c.workspace_id FROM %1$I.credit_ledger_entries c
            WHERE m.source_key<>'' AND c.account_id=a
              AND c.source_id IN(m.source_lower,m.source_upper)
              AND c.type='model_usage_debit' AND c.source_type='model_response' AND c.amount_micros<0 OFFSET 0) c
          WHERE c.workspace_id=wk
          UNION ALL
          SELECT p.hour,p.metadata_session,-p.charged_micros,-p.debits::bigint
          FROM(SELECT p.* FROM opengeni_private.insights_usage_charge_pending p
            WHERE p.turn_id=m.turn_id AND p.source_key=m.source_key OFFSET 0) p
          WHERE p.account_id=a AND p.workspace_key=wk
          -- Not flattened into the outer query: each key probes the indexes
          -- by its own call key, whatever the estimates.
          OFFSET 0) x
        CROSS JOIN LATERAL(VALUES(-1,m.session_id,m.provider,m.model,m.scheduled_task_id),
          (1,CASE WHEN l.found IS NULL THEN f.session_id ELSE l.session_id END,CASE WHEN l.found IS NULL THEN f.provider ELSE l.provider END,
            CASE WHEN l.found IS NULL THEN f.model ELSE l.model END,
            CASE WHEN l.found IS NULL THEN f.scheduled_task_id ELSE l.scheduled_task_id END)
        ) v(sign,session_id,provider,model,scheduled_task_id)
        UNION ALL
        -- Queued debits, at their key's identity once the folded changes
        -- apply (none for a debit that names no call).
        SELECT p.hour,coalesce(CASE WHEN l.found IS NULL THEN f.session_id ELSE l.session_id END,p.metadata_session),
          CASE WHEN l.found IS NULL THEN f.provider ELSE l.provider END,CASE WHEN l.found IS NULL THEN f.model ELSE l.model END,
          CASE WHEN l.found IS NULL THEN f.scheduled_task_id ELSE l.scheduled_task_id END,p.charged_micros,p.debits
        FROM pending p
        LEFT JOIN LATERAL(SELECT true AS found,c.session_id,c.provider,c.model,c.scheduled_task_id
          FROM(SELECT c.* FROM opengeni_private.insights_usage_charge_call_changes c
            WHERE c.turn_id=p.turn_id AND c.source_key=p.source_key AND c.id>change_through OFFSET 0) c
          WHERE c.account_id=a AND c.workspace_id=wk ORDER BY c.id LIMIT 1) l ON true
        LEFT JOIN LATERAL(SELECT f.session_id,f.provider,f.model,f.scheduled_task_id FROM %1$I.model_call_facts f
          WHERE l.found IS NULL AND f.account_id=a AND f.workspace_id=wk AND f.turn_id=p.turn_id AND f.source_key=p.source_key LIMIT 1) f ON true
      ) SELECT d.hour,d.session_id,d.provider,d.model,d.scheduled_task_id,sum(d.charged)::bigint,sum(d.n)::bigint
      FROM deltas d WHERE d.hour>=lo AND d.hour<hi
      GROUP BY d.hour,d.session_id,d.provider,d.model,d.scheduled_task_id
      HAVING sum(d.charged)<>0 OR sum(d.n)<>0
    $$;
  $create$, data_schema, uuid_prefix);

  -- The advisory lock of one scope's fold and backfill steps. Writers never
  -- take it.
  EXECUTE $create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_charge_fold_lock(a uuid, wk uuid) RETURNS bigint
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT hashtextextended('insights-usage-charge-fold:'||a::text||':'||wk::text,0)
    $$;
  $create$;

  -- Adds group deltas, creates a missing scope row ready (its scope began
  -- after the triggers) and deletes groups left empty. Only folds and
  -- backfill steps call it, each under its scope's fold lock.
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_charge_apply(deltas opengeni_private.insights_usage_charge_rollups[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    AS $$
    DECLARE emptied opengeni_private.insights_usage_charge_rollups[];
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
        RETURNING r.*
      ), scoped AS (
        INSERT INTO opengeni_private.insights_usage_charge_rollup_scopes(account_id,workspace_id,ready)
        SELECT DISTINCT delta.account_id,delta.workspace_id,true FROM delta ORDER BY 1,2
        ON CONFLICT(account_id,workspace_id) DO NOTHING
      ) SELECT array_agg(ROW(e.account_id,e.workspace_id,e.hour,e.session_id,e.provider,e.model,e.scheduled_task_id,
          e.charged_micros,e.debits)::opengeni_private.insights_usage_charge_rollups)
        INTO emptied FROM applied e WHERE e.charged_micros=0 AND e.debits=0;
      IF emptied IS NOT NULL THEN
        DELETE FROM opengeni_private.insights_usage_charge_rollups r USING unnest(emptied) e
        WHERE r.account_id=e.account_id AND r.workspace_id IS NOT DISTINCT FROM e.workspace_id AND r.hour=e.hour
          AND r.session_id IS NOT DISTINCT FROM e.session_id AND r.provider IS NOT DISTINCT FROM e.provider
          AND r.model IS NOT DISTINCT FROM e.model AND r.scheduled_task_id IS NOT DISTINCT FROM e.scheduled_task_id
          AND r.charged_micros=0 AND r.debits=0;
      END IF;
    END
    $$;
  $create$, data_schema, owner_check);

  -- Ledger triggers, one per event (transition tables need single-event
  -- triggers): queue the changed eligible debits with a sign; an update
  -- queues a debit only if a column of its group or amount changed. The old
  -- side of a deleted account or workspace is skipped (its rollups go with
  -- it), so an account deletion queues nothing for its debits.
  ledger_sources := ARRAY[
    pg_catalog.format($sql$SELECT %1$s FROM added x WHERE %2$s$sql$, pg_catalog.format(debit_columns, '1'), debit_eligible),
    pg_catalog.format($sql$SELECT %1$s FROM removed x WHERE %2$s AND %3$s$sql$, pg_catalog.format(debit_columns, '(-1)'), debit_eligible, live_debit),
    pg_catalog.format($sql$SELECT v.* FROM removed o JOIN added n ON n.id=o.id CROSS JOIN LATERAL(
        SELECT %1$s FROM(SELECT o.*) x WHERE %3$s AND %4$s
        UNION ALL SELECT %2$s FROM(SELECT n.*) x WHERE %3$s) v
      WHERE(o.account_id,o.workspace_id,o.type,o.source_type,o.amount_micros,o.source_id,o.occurred_at,o.metadata->>'sessionId')
        IS DISTINCT FROM(n.account_id,n.workspace_id,n.type,n.source_type,n.amount_micros,n.source_id,n.occurred_at,n.metadata->>'sessionId')$sql$,
      pg_catalog.format(debit_columns, '(-1)'), pg_catalog.format(debit_columns, '1'), debit_eligible, live_debit)
  ];
  FOR i IN 1..3 LOOP
    EXECUTE pg_catalog.format($body$
CREATE FUNCTION opengeni_insights_internal.insights_usage_charge_ledger_%1$s() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %2$I, 'opengeni_private', 'pg_temp'
    AS $$
    BEGIN
      INSERT INTO opengeni_private.insights_usage_charge_pending
        (account_id,workspace_key,hour,turn_id,source_key,metadata_session,charged_micros,debits)
      %3$s;
      RETURN NULL;
    END
    $$;
    $body$, event_names[i], data_schema, ledger_sources[i]);
  END LOOP;

  -- Fact triggers: queue each call key whose call was inserted, deleted or
  -- changed, with the identity it had before (null for an inserted key).
  -- Within one statement the old keys come first, so a key freed and taken
  -- again by the same statement keeps its order.
  facts_sources := ARRAY[
    $sql$SELECT x.account_id,x.workspace_id,x.turn_id,x.source_key,NULL::uuid,NULL::text,NULL::text,NULL::uuid FROM added x$sql$,
    pg_catalog.format($sql$SELECT x.account_id,x.workspace_id,x.turn_id,x.source_key,x.session_id,x.provider,x.model,x.scheduled_task_id
      FROM removed x WHERE %1$s$sql$, live_call),
    pg_catalog.format($sql$SELECT v.account_id,v.workspace_id,v.turn_id,v.source_key,v.session_id,v.provider,v.model,v.scheduled_task_id
      FROM removed o JOIN added n ON n.id=o.id CROSS JOIN LATERAL(
        SELECT 0 AS phase,x.account_id,x.workspace_id,x.turn_id,x.source_key,x.session_id,x.provider,x.model,x.scheduled_task_id
          FROM(SELECT o.*) x WHERE %1$s
        UNION ALL SELECT 1,n.account_id,n.workspace_id,n.turn_id,n.source_key,NULL::uuid,NULL::text,NULL::text,NULL::uuid
          WHERE(o.account_id,o.workspace_id,o.turn_id,o.source_key) IS DISTINCT FROM(n.account_id,n.workspace_id,n.turn_id,n.source_key)) v
      WHERE(o.account_id,o.workspace_id,o.turn_id,o.source_key,o.session_id,o.provider,o.model,o.scheduled_task_id)
        IS DISTINCT FROM(n.account_id,n.workspace_id,n.turn_id,n.source_key,n.session_id,n.provider,n.model,n.scheduled_task_id)
      ORDER BY v.phase$sql$, live_call)
  ];
  FOR i IN 1..3 LOOP
    EXECUTE pg_catalog.format($body$
CREATE FUNCTION opengeni_insights_internal.insights_usage_charge_facts_%1$s() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %2$I, 'opengeni_private', 'pg_temp'
    AS $$
    BEGIN
      INSERT INTO opengeni_private.insights_usage_charge_call_changes
        (account_id,workspace_id,turn_id,source_key,session_id,provider,model,scheduled_task_id)
      %3$s;
      RETURN NULL;
    END
    $$;
    $body$, event_names[i], data_schema, facts_sources[i]);
  END LOOP;

  -- A TRUNCATE of the ledger leaves no charge; one of the calls changes the
  -- attribution of every debit without queueing it, so every scope is
  -- backfilled again and readers return to the debits until then. Each
  -- trigger names its table by its argument.
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_charge_truncated() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    AS $$
    BEGIN
      IF TG_ARGV[0]='ledger' THEN
        DELETE FROM opengeni_private.insights_usage_charge_pending;
        DELETE FROM opengeni_private.insights_usage_charge_rollups;
      ELSE
        UPDATE opengeni_private.insights_usage_charge_rollup_scopes SET ready=false,backfilled_from=NULL
          WHERE ready OR backfilled_from IS NOT NULL;
      END IF;
      RETURN NULL;
    END
    $$;
  $create$, data_schema);

  -- Folds the oldest queue rows of one scope (up to max_rows of each queue)
  -- into its rollups, unless another fold of the scope holds its lock.
  -- Returns the queue rows folded or dropped; 0 when it found nothing or the
  -- scope was busy. The caller sets the scope's tenant context. Read
  -- committed only: each statement must see what the previous fold committed.
  -- The account and workspace rows are locked only once the deltas are
  -- known, right before they are written, so a session updating the
  -- workspace row waits for the write, not for the reads.
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_charge_fold_scope(a uuid, wk uuid, max_rows integer) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $$
    DECLARE
      w uuid:=nullif(wk,'00000000-0000-0000-0000-000000000000'::uuid);
      change_bound bigint;
      pending_bound bigint;
      deltas opengeni_private.insights_usage_charge_rollups[];
      n_pending integer;
      n_changes integer;
    BEGIN
      %2$s
      IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Insights charge rollups fold in read committed only' USING ERRCODE='25001'; END IF;
      -- A TRUNCATE of the ledger or the calls waits for this transaction,
      -- so it never lands between the statements below.
      LOCK TABLE %1$I.model_call_facts, %1$I.credit_ledger_entries IN ACCESS SHARE MODE;
      IF NOT pg_try_advisory_xact_lock(opengeni_insights_internal.insights_usage_charge_fold_lock(a,wk)) THEN RETURN 0; END IF;
      -- Row comparisons, so the scope index is the only one that can serve
      -- these reads in any plan, whatever the queues' statistics, with plain
      -- equalities that keep the estimates (and so the plans) small.
      SELECT max(q.id) INTO change_bound FROM(SELECT c.id FROM opengeni_private.insights_usage_charge_call_changes c
        WHERE c.account_id=a AND c.workspace_id=wk AND(c.account_id,c.workspace_id,c.id)>=(a,wk,0) AND(c.account_id,c.workspace_id,c.id)<=(a,wk,9223372036854775807)
        ORDER BY c.account_id,c.workspace_id,c.id LIMIT max_rows) q;
      SELECT max(q.id) INTO pending_bound FROM(SELECT p.id FROM opengeni_private.insights_usage_charge_pending p
        WHERE p.account_id=a AND p.workspace_key=wk AND(p.account_id,p.workspace_key,p.id)>=(a,wk,0) AND(p.account_id,p.workspace_key,p.id)<=(a,wk,9223372036854775807)
        ORDER BY p.account_id,p.workspace_key,p.id LIMIT max_rows) q;
      change_bound:=coalesce(change_bound,0);
      pending_bound:=coalesce(pending_bound,0);
      IF change_bound=0 AND pending_bound=0 THEN RETURN 0; END IF;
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
      -- Rollups need their parents: the deltas of a deleted scope are
      -- dropped with its queue rows (its rollups went with it), and a live
      -- scope's parents are kept until commit.
      IF cardinality(deltas)>0 THEN
        PERFORM 1 FROM %1$I.managed_accounts WHERE id=a FOR KEY SHARE;
        IF FOUND AND w IS NOT NULL THEN
          PERFORM 1 FROM %1$I.workspaces WHERE id=w AND account_id=a FOR KEY SHARE;
        END IF;
        IF FOUND THEN PERFORM opengeni_insights_internal.insights_usage_charge_apply(deltas); END IF;
      END IF;
      RETURN n_pending+n_changes;
    END
    $$;
  $create$, data_schema, owner_check);

  -- One backfill step of one scope, under its fold lock: the hours below
  -- where it is complete and from about a week before its latest older debit
  -- or rollup, or fewer hours when they hold more than max_debits debits
  -- (all of them when nothing older is left), get their debits'
  -- hourly groups minus their rollups minus their unfolded part, read in one
  -- snapshot. Records the new start on the scope, ready once it is
  -- -infinity, and returns it; null for a scope deleted, ready or busy. The
  -- caller sets the scope's tenant context. Like a fold, it locks the
  -- account and workspace rows only to write, after its reads; the fold
  -- lock alone keeps other steps and folds of the scope out.
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_insights_internal.insights_usage_charge_backfill_step(a uuid, w uuid, max_debits integer)
    RETURNS timestamp with time zone
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', %1$I, 'opengeni_private', 'pg_temp'
    SET jit TO 'off'
    AS $$
    DECLARE
      wk uuid:=coalesce(w,'00000000-0000-0000-0000-000000000000'::uuid);
      done_from timestamp with time zone;
      hi timestamp with time zone;
      lo timestamp with time zone;
      top timestamp with time zone;
      nth timestamp with time zone;
      deltas opengeni_private.insights_usage_charge_rollups[];
    BEGIN
      %2$s
      IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Insights charge rollups fold in read committed only' USING ERRCODE='25001'; END IF;
      LOCK TABLE %1$I.model_call_facts, %1$I.credit_ledger_entries IN ACCESS SHARE MODE;
      IF NOT pg_try_advisory_xact_lock(opengeni_insights_internal.insights_usage_charge_fold_lock(a,wk)) THEN RETURN NULL; END IF;
      SELECT s.backfilled_from INTO done_from FROM opengeni_private.insights_usage_charge_rollup_scopes s
        WHERE s.account_id=a AND s.workspace_id IS NOT DISTINCT FROM w AND NOT s.ready;
      IF NOT FOUND THEN RETURN NULL; END IF;
      hi:=coalesce(done_from,'infinity');
      -- A week before the latest older debit or rollup row, and no further
      -- back than the hour of the max_debits-th latest older debit, so a
      -- step reads a bounded number of debits however busy or long the
      -- scope's history (one hour is the smallest step), and an idle stretch
      -- costs no step; all of the rest once nothing is older. Both bounds
      -- are UTC hours (168 hours, not 7 days, whatever the session's time
      -- zone), so the debits of the range are exactly the debits of its
      -- rollup hours. Each kind of scope has its own queries, so the
      -- workspace debit index (1966) finds the scope's debits in every plan,
      -- and a scope with few or no debits in a busy account costs probes.
      IF w IS NULL THEN
        top:=greatest((SELECT max(c.occurred_at) FROM %1$I.credit_ledger_entries c WHERE c.account_id=a AND c.workspace_id IS NULL
            AND c.type='model_usage_debit' AND c.source_type='model_response' AND c.amount_micros<0 AND c.occurred_at<hi),
          (SELECT max(r.hour) FROM opengeni_private.insights_usage_charge_rollups r
            WHERE r.account_id=a AND r.workspace_id IS NULL AND r.hour<hi));
        lo:=(date_trunc('hour',top AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')-interval '168 hours';
        nth:=(SELECT c.occurred_at FROM %1$I.credit_ledger_entries c WHERE c.account_id=a AND c.workspace_id IS NULL
            AND c.type='model_usage_debit' AND c.source_type='model_response' AND c.amount_micros<0 AND c.occurred_at<hi AND c.occurred_at>=lo
          ORDER BY c.occurred_at DESC OFFSET greatest(max_debits,1)-1 LIMIT 1);
        lo:=greatest(lo,date_trunc('hour',nth AT TIME ZONE 'UTC') AT TIME ZONE 'UTC');
        IF top IS NULL OR(NOT EXISTS(SELECT 1 FROM %1$I.credit_ledger_entries c WHERE c.account_id=a AND c.workspace_id IS NULL
              AND c.type='model_usage_debit' AND c.source_type='model_response' AND c.amount_micros<0 AND c.occurred_at<lo)
            AND NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_charge_rollups r
              WHERE r.account_id=a AND r.workspace_id IS NULL AND r.hour<lo)) THEN
          lo:='-infinity';
        END IF;
      ELSE
        top:=greatest((SELECT max(c.occurred_at) FROM %1$I.credit_ledger_entries c WHERE c.account_id=a AND c.workspace_id=w
            AND c.type='model_usage_debit' AND c.source_type='model_response' AND c.amount_micros<0 AND c.occurred_at<hi),
          (SELECT max(r.hour) FROM opengeni_private.insights_usage_charge_rollups r
            WHERE r.account_id=a AND r.workspace_id=w AND r.hour<hi));
        lo:=(date_trunc('hour',top AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')-interval '168 hours';
        nth:=(SELECT c.occurred_at FROM %1$I.credit_ledger_entries c WHERE c.account_id=a AND c.workspace_id=w
            AND c.type='model_usage_debit' AND c.source_type='model_response' AND c.amount_micros<0 AND c.occurred_at<hi AND c.occurred_at>=lo
          ORDER BY c.occurred_at DESC OFFSET greatest(max_debits,1)-1 LIMIT 1);
        lo:=greatest(lo,date_trunc('hour',nth AT TIME ZONE 'UTC') AT TIME ZONE 'UTC');
        IF top IS NULL OR(NOT EXISTS(SELECT 1 FROM %1$I.credit_ledger_entries c WHERE c.account_id=a AND c.workspace_id=w
              AND c.type='model_usage_debit' AND c.source_type='model_response' AND c.amount_micros<0 AND c.occurred_at<lo)
            AND NOT EXISTS(SELECT 1 FROM opengeni_private.insights_usage_charge_rollups r
              WHERE r.account_id=a AND r.workspace_id=w AND r.hour<lo)) THEN
          lo:='-infinity';
        END IF;
      END IF;
      -- The debits, the rollups and the queues are read in one snapshot
      -- (this statement's). Changes committed after it are queued, and folds
      -- only add, so the deltas stay right for the latest row versions.
      deltas:=ARRAY(
      SELECT ROW(a,w,x.hour,x.session_id,x.provider,x.model,x.scheduled_task_id,
        sum(x.charged_micros)::bigint,sum(x.debits)::bigint)::opengeni_private.insights_usage_charge_rollups
      FROM(SELECT s.hour,s.session_id,s.provider,s.model,s.scheduled_task_id,s.charged_micros,s.debits
          FROM opengeni_insights_internal.insights_usage_charge_scan(a,w,lo,hi) s
        UNION ALL SELECT r.hour,r.session_id,r.provider,r.model,r.scheduled_task_id,-r.charged_micros,-r.debits
          FROM opengeni_private.insights_usage_charge_rollups r
          WHERE w IS NOT NULL AND r.account_id=a AND r.workspace_id=w AND r.hour>=lo AND r.hour<hi
        UNION ALL SELECT r.hour,r.session_id,r.provider,r.model,r.scheduled_task_id,-r.charged_micros,-r.debits
          FROM opengeni_private.insights_usage_charge_rollups r
          WHERE w IS NULL AND r.account_id=a AND r.workspace_id IS NULL AND r.hour>=lo AND r.hour<hi
        UNION ALL SELECT u.hour,u.session_id,u.provider,u.model,u.scheduled_task_id,-u.charged_micros,-u.debits
          FROM opengeni_insights_internal.insights_usage_charge_unfolded(a,wk,9223372036854775807,9223372036854775807,lo,hi) u) x
      GROUP BY x.hour,x.session_id,x.provider,x.model,x.scheduled_task_id
      HAVING sum(x.charged_micros)<>0 OR sum(x.debits)<>0);
      -- The scope row goes with its account or workspace, so a scope deleted
      -- since the read above is not found here, and one found stays until
      -- commit.
      PERFORM 1 FROM %1$I.managed_accounts WHERE id=a FOR KEY SHARE;
      IF NOT FOUND THEN RETURN NULL; END IF;
      IF w IS NOT NULL THEN
        PERFORM 1 FROM %1$I.workspaces WHERE id=w AND account_id=a FOR KEY SHARE;
        IF NOT FOUND THEN RETURN NULL; END IF;
      END IF;
      PERFORM opengeni_insights_internal.insights_usage_charge_apply(deltas);
      UPDATE opengeni_private.insights_usage_charge_rollup_scopes s SET backfilled_from=lo,ready=(lo='-infinity')
        WHERE s.account_id=a AND s.workspace_id IS NOT DISTINCT FROM w AND NOT s.ready;
      IF NOT FOUND THEN RAISE EXCEPTION 'Insights charge rollup scope changed during a backfill step' USING ERRCODE='40001'; END IF;
      RETURN lo;
    END
    $$;
  $create$, data_schema, owner_check);

  -- The worker's maintenance entry point, one short transaction per call.
  -- With backfill false it folds the scopes with queued rows in turn, from
  -- where the last pass stopped (at most max_rows queue rows and 64 scopes
  -- per call), so a scope's backlog never holds up the others, and returns
  -- the queue rows folded or dropped. With backfill true it takes one step of
  -- a scope that is not ready, picked at random so a scope whose steps fail
  -- holds up no other, and returns 1, or 0 when there is none. The worker
  -- calls both until both return 0; folds and steps are separate
  -- transactions, so neither holds the other's locks. Content-free: it
  -- returns a count. It only try-locks scopes, and a pass that finds the
  -- cursor taken starts at a random scope, so concurrent workers spread out.
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_private.maintain_insights_usage_charge_rollups_v1(max_rows integer, backfill boolean) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
    SET jit TO 'off'
    AS $$
    DECLARE
      nil constant uuid:='00000000-0000-0000-0000-000000000000';
      batch integer:=greatest(1,least(coalesce(max_rows,5000),50000));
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
    BEGIN
      LOCK TABLE %1$I.model_call_facts, %1$I.credit_ledger_entries IN ACCESS SHARE MODE;
      IF coalesce(backfill,false) THEN
        FOR scope IN SELECT s.account_id,s.workspace_id FROM opengeni_private.insights_usage_charge_rollup_scopes s
            WHERE NOT s.ready ORDER BY pg_catalog.random() LIMIT 64 LOOP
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
          -- A step reads at most two debits per fold row of the batch (the
          -- worker's 5,000 rows: 10,000 debits, a fraction of a second warm and
          -- well within the call timeout with a cold cache).
          stepped:=opengeni_insights_internal.insights_usage_charge_backfill_step(scope.account_id,scope.workspace_id,
            batch*2) IS NOT NULL;
          DELETE FROM opengeni_private.insights_fact_read_runtime_capabilities
            WHERE backend_pid=pg_backend_pid() AND transaction_id=pg_current_xact_id() AND capability_kind='model_call_facts';
          EXIT WHEN stepped;
        END LOOP;
        PERFORM set_config('opengeni.account_id',coalesce(prior_account,''),true),
          set_config('opengeni.workspace_id',coalesce(prior_workspace,''),true);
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
                ORDER BY c.account_id,c.workspace_id LIMIT 1)) o
          ORDER BY 1,2 LIMIT 1;
        ELSE
          SELECT o.account_id,o.workspace_key INTO next_a,next_w
          FROM((SELECT p.account_id,p.workspace_key FROM opengeni_private.insights_usage_charge_pending p
                WHERE(p.account_id,p.workspace_key)>(ca,cw) ORDER BY p.account_id,p.workspace_key LIMIT 1)
            UNION ALL(SELECT c.account_id,c.workspace_id FROM opengeni_private.insights_usage_charge_call_changes c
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
        EXIT WHEN done>=batch OR visited>=64;
      END LOOP;
      IF own_cursor THEN
        UPDATE opengeni_private.insights_usage_charge_fold_cursor SET account_id=ca,workspace_key=cw;
      END IF;
      PERFORM set_config('opengeni.account_id',coalesce(prior_account,''),true),
        set_config('opengeni.workspace_id',coalesce(prior_workspace,''),true);
      RETURN done;
    END
    $$;
  $create$, data_schema);
END
$install$;

REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_charge_scan(uuid, uuid, timestamp with time zone, timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_charge_unfolded(uuid, uuid, bigint, bigint, timestamp with time zone, timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_charge_fold_lock(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_charge_apply(opengeni_private.insights_usage_charge_rollups[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_charge_ledger_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_charge_ledger_delete() FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_charge_ledger_update() FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_charge_facts_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_charge_facts_delete() FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_charge_facts_update() FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_charge_truncated() FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_charge_fold_scope(uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_insights_internal.insights_usage_charge_backfill_step(uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.maintain_insights_usage_charge_rollups_v1(integer, boolean) FROM PUBLIC;

CREATE TRIGGER insights_usage_charge_insert AFTER INSERT ON model_call_facts
  REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_insights_internal.insights_usage_charge_facts_insert();
CREATE TRIGGER insights_usage_charge_delete AFTER DELETE ON model_call_facts
  REFERENCING OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_insights_internal.insights_usage_charge_facts_delete();
CREATE TRIGGER insights_usage_charge_update AFTER UPDATE ON model_call_facts
  REFERENCING OLD TABLE AS removed NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_insights_internal.insights_usage_charge_facts_update();
CREATE TRIGGER insights_usage_charge_truncate AFTER TRUNCATE ON model_call_facts
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_insights_internal.insights_usage_charge_truncated('calls');
CREATE TRIGGER insights_usage_charge_insert AFTER INSERT ON credit_ledger_entries
  REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_insights_internal.insights_usage_charge_ledger_insert();
CREATE TRIGGER insights_usage_charge_delete AFTER DELETE ON credit_ledger_entries
  REFERENCING OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_insights_internal.insights_usage_charge_ledger_delete();
CREATE TRIGGER insights_usage_charge_update AFTER UPDATE ON credit_ledger_entries
  REFERENCING OLD TABLE AS removed NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_insights_internal.insights_usage_charge_ledger_update();
CREATE TRIGGER insights_usage_charge_truncate AFTER TRUNCATE ON credit_ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_insights_internal.insights_usage_charge_truncated('ledger');

-- Under the trigger locks: every scope that can have earlier debits
-- (managed_accounts and workspaces have no forced row security).
INSERT INTO opengeni_private.insights_usage_charge_rollup_scopes (account_id, workspace_id)
SELECT account.id, NULL::uuid FROM managed_accounts account
UNION ALL
SELECT workspace.account_id, workspace.id FROM workspaces workspace
ORDER BY 1, 2;

-- Spend's amounts for a ready scope: complete UTC hours come from the call
-- and charge rollups plus the charges not folded yet, only the ragged edges
-- from the calls and debits. Each bucket's charges join the call row of the
-- same identity (a call paid in credits, with the same chat, provider, model
-- and schedule) instead of following it as a separate row; a charge without
-- such a call row stays a charge row. The caller classifies a row by its
-- chat and, for a charge row, by whether it names a provider, and both rows
-- of a merged pair have the same chat and a provider, so every row keeps its
-- kind and every bucket and group sums the same amounts with about half the
-- rows. 5-minute buckets and a scope that is not ready read as before.
DO $reader$
DECLARE
  amounts regprocedure := 'opengeni_insights_internal.insights_usage_amount_inputs(uuid,uuid,timestamptz,timestamptz,text)'::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(amounts);
  anchor constant text := $old$      ELSE
      -- Complete UTC hours use rollups; each ragged edge uses an exact raw
      -- predicate. Even a sub-hour request reads each fact exactly once.
$old$;
  replacement constant text := $new$      ELSIF EXISTS(SELECT 1 FROM opengeni_private.insights_usage_charge_rollup_scopes s
          WHERE s.account_id=a AND(s.workspace_id=w OR(w IS NULL AND s.workspace_id IS NULL)) AND s.ready) THEN
      RETURN QUERY WITH bounds AS (
        SELECT CASE WHEN lo=date_trunc('hour',lo AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' THEN lo
          ELSE (date_trunc('hour',lo AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')+interval '1 hour' END AS first_hour,
          date_trunc('hour',hi AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS last_hour
      ), amounts AS (
        SELECT r.* FROM opengeni_private.insights_usage_hourly_rollups r CROSS JOIN bounds b
          WHERE r.account_id=a AND r.workspace_id=w AND r.hour>=b.first_hour AND r.hour<b.last_hour
        UNION ALL SELECT r.* FROM bounds b CROSS JOIN LATERAL
          opengeni_insights_internal.insights_usage_hourly_scan(a,w,lo,least(hi,b.first_hour)) r WHERE lo<b.first_hour
        UNION ALL SELECT r.* FROM bounds b CROSS JOIN LATERAL
          opengeni_insights_internal.insights_usage_hourly_scan(a,w,greatest(lo,b.last_hour),hi) r
          WHERE hi>b.last_hour AND b.last_hour>=b.first_hour
      ), charges AS (
        -- One branch per kind of scope, so the rollup key finds the scope's
        -- workspace in every plan of this function.
        SELECT r.hour,r.session_id,r.provider,r.model,r.scheduled_task_id,r.charged_micros,r.debits
        FROM opengeni_private.insights_usage_charge_rollups r CROSS JOIN bounds b
        WHERE w IS NOT NULL AND r.account_id=a AND r.workspace_id=w
          AND r.hour>=b.first_hour AND r.hour<b.last_hour
        UNION ALL SELECT r.hour,r.session_id,r.provider,r.model,r.scheduled_task_id,r.charged_micros,r.debits
        FROM opengeni_private.insights_usage_charge_rollups r CROSS JOIN bounds b
        WHERE w IS NULL AND r.account_id=a AND r.workspace_id IS NULL
          AND r.hour>=b.first_hour AND r.hour<b.last_hour
        -- The charges the worker has not folded yet, in the same snapshot.
        UNION ALL SELECT u.* FROM bounds b CROSS JOIN LATERAL
          opengeni_insights_internal.insights_usage_charge_unfolded(a,coalesce(w,'00000000-0000-0000-0000-000000000000'::uuid),
            9223372036854775807,9223372036854775807,b.first_hour,b.last_hour) u
          WHERE b.last_hour>b.first_hour
        UNION ALL SELECT g.* FROM bounds b CROSS JOIN LATERAL
          opengeni_insights_internal.insights_usage_charge_scan(a,w,lo,least(hi,b.first_hour)) g WHERE lo<b.first_hour
        UNION ALL SELECT g.* FROM bounds b CROSS JOIN LATERAL
          opengeni_insights_internal.insights_usage_charge_scan(a,w,greatest(lo,b.last_hour),hi) g
          WHERE hi>b.last_hour AND b.last_hour>=b.first_hour
      ), bucketed AS (
        SELECT date_trunc(p_granularity,r.hour AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS hour,
          r.session_id,r.provider,r.model,r.payer,r.scheduled_task_id,max(r.recorded_at) AS recorded_at,
          sum(r.calls)::bigint AS calls,sum(r."tokenKnownCalls")::bigint AS "tokenKnownCalls",
          sum(r."cacheKnownCalls")::bigint AS "cacheKnownCalls",sum(r."cacheWriteKnownCalls")::bigint AS "cacheWriteKnownCalls",
          sum(r."listClassKnownCalls")::bigint AS "listClassKnownCalls",sum(r."uncachedInput")::bigint AS "uncachedInput",
          sum(r."cacheRead")::bigint AS "cacheRead",sum(r."cacheWrite")::bigint AS "cacheWrite",
          sum(r.output)::bigint AS output,sum(r.reasoning)::bigint AS reasoning,sum(r."listMicros")::bigint AS "listMicros",
          sum(r."pricedCalls")::bigint AS "pricedCalls",sum(r."listApproxCalls")::bigint AS "listApproxCalls",
          sum(r."listUncachedInput")::bigint AS "listUncachedInput",sum(r."listCacheRead")::bigint AS "listCacheRead",
          sum(r."listCacheWrite")::bigint AS "listCacheWrite",sum(r."listOutput")::bigint AS "listOutput"
        FROM amounts r GROUP BY 1,r.session_id,r.provider,r.model,r.payer,r.scheduled_task_id
      ), charged AS (
        SELECT date_trunc(p_granularity,c.hour AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS hour,
          c.session_id,c.provider,c.model,c.scheduled_task_id,sum(c.charged_micros)::bigint AS charged_micros
        FROM charges c GROUP BY 1,c.session_id,c.provider,c.model,c.scheduled_task_id HAVING sum(c.debits)<>0
      ) SELECT coalesce(r.session_id,c.session_id),coalesce(r.provider,c.provider),coalesce(r.model,c.model),
        coalesce(r.payer,'opengeni_credits'),coalesce(r.scheduled_task_id,c.scheduled_task_id),coalesce(r.hour,c.hour),r.recorded_at,
        CASE WHEN r.hour IS NULL THEN jsonb_build_object('calls',0,'tokenKnownCalls',0,'cacheKnownCalls',0,'cacheWriteKnownCalls',0,'listClassKnownCalls',0,
            'uncachedInput',0,'cacheRead',0,'cacheWrite',0,'output',0,'reasoning',0,'chargedMicros',c.charged_micros,
            'listMicros',0,'pricedCalls',0,'listApproxCalls',0,'listUncachedInput',0,'listCacheRead',0,'listCacheWrite',0,'listOutput',0)
          ELSE jsonb_build_object('calls',r.calls,'tokenKnownCalls',r."tokenKnownCalls",'cacheKnownCalls',r."cacheKnownCalls",
            'cacheWriteKnownCalls',r."cacheWriteKnownCalls",'listClassKnownCalls',r."listClassKnownCalls",'uncachedInput',r."uncachedInput",
            'cacheRead',r."cacheRead",'cacheWrite',r."cacheWrite",'output',r.output,'reasoning',r.reasoning,
            'chargedMicros',coalesce(c.charged_micros,0),'listMicros',r."listMicros",'pricedCalls',r."pricedCalls",
            'listApproxCalls',r."listApproxCalls",'listUncachedInput',r."listUncachedInput",'listCacheRead',r."listCacheRead",
            'listCacheWrite',r."listCacheWrite",'listOutput',r."listOutput") END,
        r.hour IS NULL
      -- Null-safe identity as plain equalities (a value and its null flag), so
      -- every identity column is a hash key.
      FROM bucketed r FULL JOIN charged c ON r.payer='opengeni_credits' AND c.provider IS NOT NULL AND c.hour=r.hour
        AND coalesce(c.session_id,'00000000-0000-0000-0000-000000000000'::uuid)
          =coalesce(r.session_id,'00000000-0000-0000-0000-000000000000'::uuid)
        AND (c.session_id IS NULL)=(r.session_id IS NULL) AND c.provider=r.provider AND c.model=r.model
        AND coalesce(c.scheduled_task_id,'00000000-0000-0000-0000-000000000000'::uuid)
          =coalesce(r.scheduled_task_id,'00000000-0000-0000-0000-000000000000'::uuid)
        AND (c.scheduled_task_id IS NULL)=(r.scheduled_task_id IS NULL);
      RETURN;
      ELSE
      -- Complete UTC hours use rollups; each ragged edge uses an exact raw
      -- predicate. Even a sub-hour request reads each fact exactly once.
$new$;
BEGIN
  IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchor, '')))
    <> pg_catalog.length(anchor) THEN
    RAISE EXCEPTION 'insights charge rollups: % changed near: %', amounts, anchor;
  END IF;
  EXECUTE pg_catalog.replace(definition, anchor, replacement);
END
$reader$;
