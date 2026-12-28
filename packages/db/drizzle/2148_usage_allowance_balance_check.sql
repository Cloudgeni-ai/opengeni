-- deployment-mode: rolling
-- online-safety-exception: nonconcurrent-index: usage_allowance_fold_state holds one short row per workspace, so its account index builds in milliseconds.
-- Allowance balances checked against the credit ledger.
--
-- Since migration 2020 a debit is queued and folded into the allowance
-- counters later, so a fault in the queue or the fold could leave a workspace's balance wrong
-- with nothing to show it. This adds the check:
-- opengeni_private.check_usage_allowance_balances_v1.
--
-- What must hold, in any one snapshot, for every workspace:
--   counted = what its period counters hold from credit debits
--             + its queued debits
--   counted = its ledger debits - its counted video debits since refunded
-- A debit and its queued row commit together, a fold deletes the rows it adds
-- in one transaction, and a refund lowers the counter in its own, so the two
-- sides agree exactly at every moment, however long the queue is.
--
-- Cost. The ledger is never summed. Each workspace keeps ledger_base, what
-- the ledger said through ledger_from; a check adds only the ledger rows from
-- there on, one range of credit_ledger_entries_account_created_idx for each
-- organization, and then moves ledger_from up to an hour ago. A round over
-- the deployment therefore reads the rows of about the last two rounds,
-- whatever the size of the ledger.
-- created_at is the writer's transaction start, so a row appears behind
-- ledger_from only if its transaction stays open for more than that hour
-- before it commits; such a row would show as drift.
--
-- Where it starts. Counters are older than this check and do not cover all
-- of an old ledger, so the first check of an existing workspace records where
-- its two sides stand; drift from before that is not seen. A workspace
-- created after the check started is compared from its first debit.
-- A repaired counter clears the drift by itself: ledger_base follows the
-- ledger and is never moved to match the counters. Deleting a workspace's
-- usage_allowance_balance_checks row records a new start instead.
--
-- Unbilled usage counted at list price has no ledger row, so the counters now
-- say how much of `used` it is (workspace_allowance_counters.unbilled_used,
-- on the workspace's own row, written by the fold). Usage folded before this
-- migration keeps 0 there, which the first check absorbs.
-- Grants are checked too: the credit taken from a workspace's grants must
-- keep matching the credit its counters say came from grants.
--
-- Rolling: a column with a constant default, two owner-only tables, an index
-- on a table with one row per workspace, and the fold's own body with one
-- more column written; nothing the previous release reads or calls changes.
-- The new definer is withheld from the runtime for one release
-- (DEFERRED_RUNTIME_PRIVATE_ROUTINES), because the previous release refuses a
-- runtime grant on a definer it does not know. Until a later migration grants
-- it, nothing is checked and the worker exports none of its metrics.
SET LOCAL statement_timeout = '5min';

ALTER TABLE opengeni_private.workspace_allowance_counters
  ADD COLUMN unbilled_used bigint NOT NULL DEFAULT 0;
COMMENT ON COLUMN opengeni_private.workspace_allowance_counters.unbilled_used IS
  'On the workspace''s own row (subject ''''): how much of used is usage that debited no credits, folded since 2148.';

-- The accounts to walk, in order, without reading every workspace.
CREATE INDEX usage_allowance_fold_state_account_idx
  ON opengeni_private.usage_allowance_fold_state (account_id);

CREATE TABLE opengeni_private.usage_allowance_balance_checks (
  workspace_id uuid PRIMARY KEY,
  account_id uuid NOT NULL,
  -- When this workspace's comparison began.
  baseline_at timestamptz NOT NULL,
  -- The ledger rows created from here on are added at the next check;
  -- ledger_base is what those before it came to, on the counters' scale.
  ledger_from timestamptz NOT NULL,
  ledger_base bigint NOT NULL,
  -- Credit taken from grants minus credit counted as taken, at the start.
  grant_base bigint NOT NULL,
  -- The last check: counted minus expected, in USD micros. 0 is right.
  used_drift bigint NOT NULL DEFAULT 0,
  grant_drift bigint NOT NULL DEFAULT 0,
  -- Since when either has been wrong without a break.
  drifted_since timestamptz,
  checked_at timestamptz NOT NULL,
  FOREIGN KEY (workspace_id, account_id) REFERENCES workspaces(id, account_id) ON DELETE CASCADE
);
CREATE INDEX usage_allowance_balance_checks_account_idx
  ON opengeni_private.usage_allowance_balance_checks (account_id);
CREATE INDEX usage_allowance_balance_checks_drift_idx
  ON opengeni_private.usage_allowance_balance_checks (drifted_since) WHERE drifted_since IS NOT NULL;
COMMENT ON TABLE opengeni_private.usage_allowance_balance_checks IS
  'Per workspace: the allowance balance last recomputed from the credit ledger (2148).';

-- One row per data schema: the walk over its organizations.
CREATE TABLE opengeni_private.usage_allowance_balance_rounds (
  data_schema text PRIMARY KEY,
  started_at timestamptz,
  next_at timestamptz NOT NULL DEFAULT '-infinity',
  after_account uuid,
  -- Organizations the current round could not check.
  failed integer NOT NULL DEFAULT 0,
  -- When a round last checked every organization. A round with a failure does
  -- not count, so an organization that can never be checked keeps this from
  -- moving instead of passing unnoticed.
  completed_at timestamptz
);
COMMENT ON TABLE opengeni_private.usage_allowance_balance_rounds IS
  'Per data schema: when allowance balances were last checked, and how far the current round is (2148).';
INSERT INTO opengeni_private.usage_allowance_balance_rounds (data_schema) VALUES (current_schema())
  ON CONFLICT DO NOTHING;
REVOKE ALL ON opengeni_private.usage_allowance_balance_checks,
  opengeni_private.usage_allowance_balance_rounds FROM PUBLIC;

-- The fold, as it is, also adding the unbilled part. Each edit must match
-- exactly once, or the migration stops.
DO $fold$
DECLARE
  target constant regprocedure :=
    'fold_usage_allowance_pending(uuid,uuid,integer,timestamptz)'::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(target);
  edit text[];
  edits constant text[][] := ARRAY[
    ARRAY[
      '(workspace_id,account_id,period_key,subject_id,used,included_used,grants_used)' || E'\n'
        '    SELECT p_workspace,p_account,u.period_key,'''',sum(u.amount),sum(u.included),sum(u.grants)' || E'\n'
        '      FROM unnest(k_key,r_amount,k_inc,k_grant,k_counted) u(period_key,amount,included,grants,counted)',
      '(workspace_id,account_id,period_key,subject_id,used,included_used,grants_used,unbilled_used)' || E'\n'
        '    SELECT p_workspace,p_account,u.period_key,'''',sum(u.amount),sum(u.included),sum(u.grants),' || E'\n'
        '      coalesce(sum(u.amount) FILTER (WHERE u.kind<>''debit''),0)' || E'\n'
        '      FROM unnest(k_key,r_amount,k_inc,k_grant,k_counted,r_kind) u(period_key,amount,included,grants,counted,kind)'],
    ARRAY[
      'grants_used=opengeni_private.workspace_allowance_counters.grants_used+excluded.grants_used;',
      'grants_used=opengeni_private.workspace_allowance_counters.grants_used+excluded.grants_used,' || E'\n'
        '      unbilled_used=opengeni_private.workspace_allowance_counters.unbilled_used+excluded.unbilled_used;']];
BEGIN
  FOREACH edit SLICE 1 IN ARRAY edits LOOP
    IF (length(definition) - length(replace(definition, edit[1], ''))) <> length(edit[1]) THEN
      RAISE EXCEPTION 'allowance balance check: the fold is not the one this migration expects';
    END IF;
    definition := replace(definition, edit[1], edit[2]);
  END LOOP;
  EXECUTE definition;
END
$fold$;

DO $install$
DECLARE
  data_schema text := current_schema();
BEGIN
  -- Checks up to p_accounts organizations of the current round, and starts a
  -- round once p_period_seconds have passed since the last one started.
  -- Whether or not it checked anything, it returns the deployment's state, so
  -- every control worker reports the same:
  --   {"checked", "failed", "more", "drifted", "driftMicros", "roundAgeSeconds",
  --    "oldestPendingSeconds",
  --    "found": [{"workspaceId","usedDriftMicros","grantDriftMicros"}]}
  -- found names up to 20 workspaces this call saw go wrong, for the log.
  -- It writes only the check's own tables; it never changes a balance.
  EXECUTE format($create$
CREATE FUNCTION opengeni_private.check_usage_allowance_balances_v1(p_accounts integer, p_period_seconds integer)
  RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
  SET jit TO 'off'
  SET plan_cache_mode TO 'force_custom_plan'
  AS $body$
DECLARE
  v_data_schema constant text := %1$L;
  v_round opengeni_private.usage_allowance_balance_rounds%%ROWTYPE;
  v_accounts uuid[] := '{}'; v_account uuid;
  v_limit constant integer := greatest(1,least(coalesce(p_accounts,100),1000));
  v_checked integer := 0; v_failed integer := 0; v_rows integer;
  v_found jsonb := '[]'::jsonb; v_seen jsonb;
  v_more boolean := false; v_from timestamptz; v_next timestamptz;
  v_previous_account text := current_setting('opengeni.account_id',true);
  v_previous_workspace text := current_setting('opengeni.workspace_id',true);
BEGIN
  SELECT * INTO v_round FROM opengeni_private.usage_allowance_balance_rounds r
    WHERE r.data_schema=v_data_schema AND (r.after_account IS NOT NULL OR r.next_at<=clock_timestamp())
    FOR UPDATE SKIP LOCKED;
  IF FOUND THEN
    IF v_round.after_account IS NULL THEN
      v_round.started_at := coalesce(v_round.started_at,clock_timestamp());
      v_round.next_at := clock_timestamp()+make_interval(secs => greatest(60,p_period_seconds));
      v_round.failed := 0;
    END IF;
    -- One index descent for each organization, in id order.
    WITH RECURSIVE walk(account_id,n) AS (
      SELECT (SELECT s.account_id FROM opengeni_private.usage_allowance_fold_state s
        WHERE s.account_id>coalesce(v_round.after_account,'00000000-0000-0000-0000-000000000000')
        ORDER BY s.account_id LIMIT 1),1
      UNION ALL
      SELECT (SELECT s.account_id FROM opengeni_private.usage_allowance_fold_state s
        WHERE s.account_id>walk.account_id ORDER BY s.account_id LIMIT 1),walk.n+1
      FROM walk WHERE walk.account_id IS NOT NULL AND walk.n<v_limit)
    SELECT coalesce(array_agg(walk.account_id ORDER BY walk.n),'{}') INTO v_accounts
      FROM walk WHERE walk.account_id IS NOT NULL;
    FOREACH v_account IN ARRAY v_accounts LOOP
      BEGIN
        PERFORM set_config('opengeni.account_id',v_account::text,true);
        PERFORM set_config('opengeni.workspace_id','',true);
        -- Lets this definer read the organization's counters, grants and
        -- video allocations, as every allowance routine does.
        INSERT INTO opengeni_private.usage_allowance_capabilities
          SELECT pg_backend_pid(),pg_current_xact_id(),v_data_schema,v_account,s.workspace_id
          FROM opengeni_private.usage_allowance_fold_state s JOIN workspaces w
            ON w.id=s.workspace_id AND w.account_id=s.account_id
          WHERE s.account_id=v_account
          ON CONFLICT DO NOTHING;
        v_next := clock_timestamp()-interval '1 hour';
        v_from := least(v_next,
          (SELECT min(c.ledger_from) FROM opengeni_private.usage_allowance_balance_checks c
            WHERE c.account_id=v_account));
        -- A workspace created since the checks began, and not checked yet,
        -- is compared from its first debit.
        v_from := least(v_from,
          (SELECT min(w.created_at) FROM opengeni_private.usage_allowance_fold_state s
            JOIN workspaces w ON w.id=s.workspace_id AND w.account_id=s.account_id
            WHERE s.account_id=v_account AND w.created_at>=v_round.started_at
              AND NOT EXISTS (SELECT 1 FROM opengeni_private.usage_allowance_balance_checks c
                WHERE c.workspace_id=s.workspace_id)));
        -- One statement, so counters, queue and ledger are one snapshot.
        WITH target AS MATERIALIZED (
          SELECT s.workspace_id,prior.workspace_id IS NOT NULL AS known,
            w.created_at>=v_round.started_at AS complete,
            coalesce(prior.ledger_from,CASE WHEN w.created_at>=v_round.started_at THEN w.created_at END) AS ledger_from,
            coalesce(prior.baseline_at,CASE WHEN w.created_at>=v_round.started_at THEN w.created_at
              ELSE clock_timestamp() END) AS baseline_at,
            coalesce(prior.ledger_base,0) AS ledger_base,prior.grant_base,prior.drifted_since
          FROM opengeni_private.usage_allowance_fold_state s
          JOIN workspaces w ON w.id=s.workspace_id AND w.account_id=s.account_id
          LEFT JOIN opengeni_private.usage_allowance_balance_checks prior ON prior.workspace_id=s.workspace_id
          WHERE s.account_id=v_account),
        entry AS (
          SELECT l.workspace_id,l.created_at,-l.amount_micros AS amount
          FROM credit_ledger_entries l
          WHERE l.account_id=v_account AND l.created_at>=v_from
            AND l.workspace_id IS NOT NULL AND l.amount_micros<0
          UNION ALL
          -- A refund counts once it took its debit back out of the counters,
          -- or cancelled the debit while it was still queued (it then has no
          -- allocation, though its debit is one this comparison includes).
          SELECT l.workspace_id,l.created_at,-l.amount_micros
          FROM credit_ledger_entries l JOIN target t ON t.workspace_id=l.workspace_id
          WHERE l.account_id=v_account AND l.created_at>=v_from AND l.amount_micros>0
            AND l.type='video_generation_refund'
            AND (EXISTS (SELECT 1 FROM opengeni_private.workspace_video_allowance_allocations a
                WHERE a.reversed_by_ledger_id=l.id)
              OR (EXISTS (SELECT 1 FROM credit_ledger_entries debit
                  WHERE debit.idempotency_key='credit:video_generation_debit:'||l.source_id
                    AND debit.account_id=l.account_id AND debit.workspace_id=l.workspace_id
                    AND debit.created_at>=t.baseline_at-interval '1 day')
                AND NOT EXISTS (SELECT 1 FROM opengeni_private.workspace_video_allowance_allocations a
                  WHERE a.account_id=l.account_id AND a.workspace_id=l.workspace_id
                    AND a.operation_id::text=l.source_id)))),
        ledger AS (
          SELECT t.workspace_id,coalesce(sum(e.amount) FILTER (WHERE e.created_at>=t.ledger_from),0) AS since,
            coalesce(sum(e.amount) FILTER (WHERE e.created_at>=v_next),0) AS after_next
          FROM target t LEFT JOIN entry e ON e.workspace_id=t.workspace_id GROUP BY t.workspace_id),
        measured AS (
          SELECT t.*,ledger.since,ledger.after_next,
            counters.counted+queued.amount AS counted,grants.taken-counters.grants AS grant_offset
          FROM target t JOIN ledger USING (workspace_id)
          CROSS JOIN LATERAL (SELECT coalesce(sum(c.used-c.unbilled_used),0) AS counted,
              coalesce(sum(c.grants_used),0) AS grants
            FROM opengeni_private.workspace_allowance_counters c
            WHERE c.workspace_id=t.workspace_id AND c.subject_id='') counters
          CROSS JOIN LATERAL (SELECT coalesce(sum(q.amount),0) AS amount
            FROM opengeni_private.usage_allowance_pending q
            WHERE q.workspace_id=t.workspace_id AND q.kind='debit') queued
          CROSS JOIN LATERAL (SELECT coalesce(sum(g.credits-g.remaining),0) AS taken
            FROM opengeni_private.workspace_allowance_grants g
            WHERE g.workspace_id=t.workspace_id) grants),
        judged AS (
          SELECT m.*,CASE WHEN m.known OR m.complete THEN m.ledger_base+m.since ELSE m.counted END AS expected,
            coalesce(m.grant_base,CASE WHEN m.complete THEN 0 ELSE m.grant_offset END) AS grant_expected
          FROM measured m),
        saved AS (
          INSERT INTO opengeni_private.usage_allowance_balance_checks AS c
            (workspace_id,account_id,baseline_at,ledger_from,ledger_base,grant_base,used_drift,grant_drift,
              drifted_since,checked_at)
          SELECT j.workspace_id,v_account,j.baseline_at,v_next,j.expected-j.after_next,j.grant_expected,
            j.counted-j.expected,j.grant_offset-j.grant_expected,
            CASE WHEN j.counted<>j.expected OR j.grant_offset<>j.grant_expected
              THEN coalesce(j.drifted_since,clock_timestamp()) END,clock_timestamp()
          FROM judged j
          ON CONFLICT (workspace_id) DO UPDATE SET ledger_from=excluded.ledger_from,
            ledger_base=excluded.ledger_base,used_drift=excluded.used_drift,grant_drift=excluded.grant_drift,
            drifted_since=excluded.drifted_since,checked_at=excluded.checked_at
          RETURNING c.workspace_id,c.used_drift,c.grant_drift)
        SELECT count(*),coalesce(jsonb_agg(jsonb_build_object('workspaceId',s.workspace_id,
            'usedDriftMicros',s.used_drift,'grantDriftMicros',s.grant_drift))
            FILTER (WHERE (s.used_drift<>0 OR s.grant_drift<>0) AND j.drifted_since IS NULL),'[]'::jsonb)
          INTO v_rows,v_seen FROM saved s JOIN judged j USING (workspace_id);
        v_checked := v_checked+v_rows;
        IF jsonb_array_length(v_found)<20 THEN v_found := v_found||v_seen; END IF;
        DELETE FROM opengeni_private.usage_allowance_capabilities c
          WHERE c.backend_pid=pg_backend_pid() AND c.transaction_id=pg_current_xact_id()
            AND c.data_schema=v_data_schema AND c.account_id=v_account;
      EXCEPTION WHEN OTHERS THEN
        -- One organization that cannot be checked never keeps the others from
        -- being checked; the caller logs and counts it.
        RAISE WARNING 'usage allowance balance check of organization %% failed: %%',v_account,SQLSTATE;
        v_failed := v_failed+1;
      END;
    END LOOP;
    v_more := cardinality(v_accounts)=v_limit;
    UPDATE opengeni_private.usage_allowance_balance_rounds r SET started_at=v_round.started_at,
      next_at=v_round.next_at,after_account=CASE WHEN v_more THEN v_accounts[v_limit] END,
      failed=v_round.failed+v_failed,
      completed_at=CASE WHEN v_more OR v_round.failed+v_failed>0 THEN r.completed_at ELSE clock_timestamp() END
      WHERE r.data_schema=v_data_schema;
    PERFORM set_config('opengeni.account_id',coalesce(v_previous_account,''),true);
    PERFORM set_config('opengeni.workspace_id',coalesce(v_previous_workspace,''),true);
  END IF;
  RETURN (SELECT jsonb_build_object('checked',v_checked,'failed',v_failed,'more',v_more,
      'drifted',drift.workspaces,'driftMicros',drift.micros,
      -- Until a round has checked everything, since the first one started.
      'roundAgeSeconds',(SELECT extract(epoch FROM clock_timestamp()-coalesce(r.completed_at,r.started_at))
        FROM opengeni_private.usage_allowance_balance_rounds r WHERE r.data_schema=v_data_schema),
      -- Rows leave the queue oldest first in each workspace, so the lowest id
      -- is the oldest row still waiting.
      'oldestPendingSeconds',coalesce((SELECT greatest(0,extract(epoch FROM clock_timestamp()-q.settled_at))
        FROM opengeni_private.usage_allowance_pending q WHERE q.data_schema=v_data_schema
        ORDER BY q.id LIMIT 1),0),
      'found',(SELECT coalesce(jsonb_agg(f.value),'[]'::jsonb) FROM (
        SELECT e.value FROM jsonb_array_elements(v_found) e LIMIT 20) f))
    FROM (SELECT count(*) AS workspaces,coalesce(sum(abs(c.used_drift)+abs(c.grant_drift)),0) AS micros
      FROM opengeni_private.usage_allowance_balance_checks c WHERE c.drifted_since IS NOT NULL) drift);
END $body$
$create$, data_schema);
END
$install$;

REVOKE ALL ON FUNCTION opengeni_private.check_usage_allowance_balances_v1(integer, integer) FROM PUBLIC;
