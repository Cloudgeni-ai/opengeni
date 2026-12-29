-- deployment-mode: rolling
-- The pinned previous binary knows the 1972 definer, including 2002's
-- fold/backfill implementation, and accepts it with or without EXECUTE.
-- Install the fold-first check before any existing worker can see the grant.
-- Keep 1972's schema-qualified owner check, attributes and helper ACL intact.
DO $guard$
DECLARE
  original text := pg_catalog.pg_get_functiondef(
    'opengeni_insights_internal.insights_usage_charge_backfill_step(uuid,uuid,integer)'::regprocedure);
  patched text;
BEGIN
  IF position('charge queues first' IN original)>0 THEN RETURN; END IF;
  -- The hour bound limits which debits to reconcile, but unfolded() also
  -- materializes both entire queues for the scope. A timeout backs off the
  -- very folds that could shrink them. Yield like a busy scope while either
  -- has more than one normal fold batch. Never subtract a partial queue.
  -- CASE and ARRAY must use the SAME statement snapshot: new commits cannot
  -- enlarge the input between the probes and the reconciliation.
  patched := replace(original, 'deltas:=ARRAY(', $new$
      -- Drain large charge queues first. A skipped step changes no watermark.
      deltas:=CASE WHEN EXISTS (
        SELECT 1 FROM opengeni_private.insights_usage_charge_pending p
        WHERE p.account_id=a AND p.workspace_key=wk AND (p.account_id,p.workspace_key,p.id)>=(a,wk,0)
        ORDER BY p.account_id,p.workspace_key,p.id OFFSET 5000 LIMIT 1
      ) OR EXISTS (
        SELECT 1 FROM opengeni_private.insights_usage_charge_call_changes c
        WHERE c.account_id=a AND c.workspace_id=wk AND (c.account_id,c.workspace_id,c.id)>=(a,wk,0)
        ORDER BY c.account_id,c.workspace_id,c.id OFFSET 5000 LIMIT 1
      ) THEN NULL ELSE ARRAY($new$);
  IF patched=original THEN RAISE EXCEPTION 'Missing charge backfill reconciliation'; END IF;
  original:=patched;
  patched:=replace(original,'sum(x.debits)<>0);',$new$sum(x.debits)<>0) END;
      IF deltas IS NULL THEN RETURN NULL; END IF;$new$);
  IF patched=original THEN RAISE EXCEPTION 'Missing charge backfill aggregate'; END IF;
  EXECUTE patched;
END $guard$;

-- Both charge and day helpers can acquire the same transaction advisory
-- lock and then yield (including a candidate made stale by another worker).
-- Roll back 2002's existing per-candidate block on a skip, before moving to
-- the next scope. This releases its locks and undoes its temporary capability
-- and tenant settings. Successful steps still keep their locks until commit.
DO $release$
DECLARE
  original text := pg_catalog.pg_get_functiondef(
    'opengeni_private.maintain_insights_usage_charge_rollups_v1(integer,boolean)'::regprocedure);
  patched text;
BEGIN
  IF position('OG316' IN original)>0 THEN RETURN; END IF;
  -- PL/pgSQL variables survive subtransaction rollback. Reserve NULL for
  -- our own skip, never a helper error (even with the same code/message).
  patched:=replace(original, '            -- Only a step that advanced wins back a halving:', $new$            IF NOT stepped THEN
              stepped:=NULL;
              RAISE EXCEPTION 'Skipped Spend backfill step' USING ERRCODE='OG316';
            END IF;
            -- Only a step that advanced wins back a halving:$new$);
  IF patched=original THEN RAISE EXCEPTION 'Missing backfill result'; END IF;
  original:=patched;
  patched:=replace(original, E'\n          EXCEPTION WHEN query_canceled THEN', $new$
          EXCEPTION WHEN SQLSTATE 'OG316' THEN
            IF stepped IS NOT NULL OR SQLERRM<>'Skipped Spend backfill step' THEN
              failure:=SQLERRM;
            END IF;
            stepped:=false;
          WHEN query_canceled THEN$new$);
  IF patched=original THEN RAISE EXCEPTION 'Missing backfill handler'; END IF;
  -- Failure can occur even after the helper returned true, for example
  -- while removing its temporary capability. No rolled-back step counts.
  original:=patched;
  patched:=replace(original, E'\n          IF failure IS NOT NULL THEN', $new$
          IF failure IS NOT NULL THEN
            stepped:=false;$new$);
  IF patched=original THEN RAISE EXCEPTION 'Missing backfill failure path'; END IF;
  EXECUTE patched;
END $release$;

-- After a long pause one workspace can hold most of a very large backlog,
-- and only one worker at a time can fold it. A fold spends most of its time on
-- index lookups per call, and neighbouring calls share index pages, so fold a
-- long queue 20,000 calls at a time instead of the workers' 5,000. Chosen here
-- so that older workers do it too. A batch that fails is still halved. Chat
-- moves cost more per row and keep the workers' batch.
DO $batch$
DECLARE
  original text := pg_catalog.pg_get_functiondef(
    'opengeni_private.maintain_insights_usage_charge_rollups_v1(integer,boolean)'::regprocedure);
  patched text;
BEGIN
  IF position('Fold a long queue in larger batches' IN original)>0 THEN RETURN; END IF;
  patched:=replace(original, $old$          got:=opengeni_insights_internal.insights_usage_charge_fold_scope(ca,cw,
            least(batch-done,greatest(1,batch>>least(coalesce(fails,0),30))));$old$, $new$          -- Fold a long queue in larger batches; a caller's smaller limit holds.
          got:=opengeni_insights_internal.insights_usage_charge_fold_scope(ca,cw,
            CASE WHEN batch>=5000 AND (EXISTS(
                SELECT 1 FROM opengeni_private.insights_usage_charge_pending p
                WHERE p.account_id=ca AND p.workspace_key=cw AND (p.account_id,p.workspace_key,p.id)>=(ca,cw,0)
                ORDER BY p.account_id,p.workspace_key,p.id OFFSET 20000 LIMIT 1
              ) OR EXISTS(
                SELECT 1 FROM opengeni_private.insights_usage_charge_call_changes c
                WHERE c.account_id=ca AND c.workspace_id=cw AND (c.account_id,c.workspace_id,c.id)>=(ca,cw,0)
                ORDER BY c.account_id,c.workspace_id,c.id OFFSET 20000 LIMIT 1
              ))
              THEN greatest(1,greatest(batch,20000)>>least(coalesce(fails,0),30))
              ELSE least(batch-done,greatest(1,batch>>least(coalesce(fails,0),30))) END);$new$);
  IF patched=original THEN RAISE EXCEPTION 'Missing fold batch'; END IF;
  EXECUTE patched;

  original:=pg_catalog.pg_get_functiondef(
    'opengeni_insights_internal.insights_usage_charge_fold_scope(uuid,uuid,integer)'::regprocedure);
  patched:=replace(original, 'insights_usage_day_moves(a,w,max_rows)', 'insights_usage_day_moves(a,w,least(max_rows,5000))');
  IF patched=original THEN RAISE EXCEPTION 'Missing chat moves'; END IF;
  EXECUTE patched;
END $batch$;

-- Emergency stop for the fold. An owner-only row that the fold itself reads
-- before doing anything, so every worker version obeys it, also after a
-- restart. Installed before the grant below: no application role can ever run
-- a fold that ignores it. Pausing loses nothing; the queues keep every change.
CREATE TABLE IF NOT EXISTS opengeni_private.insights_usage_fold_control (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  active boolean NOT NULL,
  changed_at timestamp with time zone NOT NULL,
  changed_by text NOT NULL,
  reason text NOT NULL,
  -- When the guard was last installed, until every transaction from before then has ended.
  unsettled_since timestamp with time zone DEFAULT clock_timestamp()
);
REVOKE ALL ON opengeni_private.insights_usage_fold_control FROM PUBLIC;
COMMENT ON TABLE opengeni_private.insights_usage_fold_control IS
  'Owner-only switch for the Spend fold. Use set_spend_fold; a missing row means paused.';
INSERT INTO opengeni_private.insights_usage_fold_control(singleton, active, changed_at, changed_by, reason)
  VALUES (true, true, clock_timestamp(), session_user, 'installed active') ON CONFLICT (singleton) DO NOTHING;

-- Is the exact guard the first step of the live body? Fingerprint of everything
-- between the first BEGIN of the body and the guard's end marker.
CREATE OR REPLACE FUNCTION opengeni_insights_internal.spend_fold_pause_guard_installed() RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $f$
  SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
    WHERE p.oid = pg_catalog.to_regprocedure('opengeni_private.maintain_insights_usage_charge_rollups_v1(integer,boolean)')
      AND pg_catalog.md5(pg_catalog.split_part(pg_catalog.split_part(p.prosrc, E'\n    BEGIN\n', 2), '-- spend-fold-pause-guard end', 1))
        = '83a2e2e4c901bf5493092c3bbbf47b00')
$f$;
REVOKE ALL ON FUNCTION opengeni_insights_internal.spend_fold_pause_guard_installed() FROM PUBLIC;

-- The one way to pause or resume. Not SECURITY DEFINER: only the owner of the
-- control row can use it. It commits itself, so a returned row is an
-- acknowledgement; inside a caller's transaction it fails and changes nothing.
CREATE OR REPLACE PROCEDURE opengeni_insights_internal.set_spend_fold(want text, why text,
  INOUT result text DEFAULT NULL, INOUT waited interval DEFAULT NULL)
LANGUAGE plpgsql AS $p$
DECLARE
  started timestamp with time zone := pg_catalog.clock_timestamp();
  was boolean;
  changed integer;
  unsettled timestamp with time zone;
  before_guard text[];
  blocking text;
  settle_until timestamp with time zone;
  canceled boolean := false;
BEGIN
  IF want IS NULL OR want NOT IN ('paused', 'active') OR coalesce(pg_catalog.btrim(why), '') = '' THEN
    RAISE EXCEPTION 'Use: CALL opengeni_insights_internal.set_spend_fold(''paused'' or ''active'', ''reason'')';
  END IF;
  IF NOT opengeni_insights_internal.spend_fold_pause_guard_installed() THEN
    RAISE EXCEPTION 'NOT CHANGED: the exact pause guard is missing, so the switch may do nothing'
      USING HINT = 'Run SELECT opengeni_insights_internal.install_spend_fold_pause_guard(); it repairs the guard and keeps the switch as it is. To stop the fold meanwhile, revoke EXECUTE from the app role; FORCE provisioning grants it back.';
  END IF;
  -- One lock, so one wait: a call may run 60 s. New calls return 0 meanwhile.
  PERFORM pg_catalog.set_config('lock_timeout', '75s', true);
  -- An acknowledged change must survive a crash.
  IF pg_catalog.current_setting('synchronous_commit') IN ('off', 'local') THEN
    PERFORM pg_catalog.set_config('synchronous_commit', 'on', true);
  END IF;
  BEGIN
    LOCK TABLE opengeni_private.insights_usage_fold_control IN EXCLUSIVE MODE;
  EXCEPTION WHEN lock_not_available OR query_canceled THEN
    RAISE EXCEPTION 'NOT CHANGED: the switch was still in use after %, normally by a running Spend fold call',
      pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp() - started)
      USING ERRCODE = 'lock_not_available', HINT = 'The fold keeps its previous state. Check status, then try again.';
  END;
  SELECT c.active INTO was FROM opengeni_private.insights_usage_fold_control c WHERE c.singleton;
  INSERT INTO opengeni_private.insights_usage_fold_control AS c (active, changed_at, changed_by, reason)
    VALUES (want = 'active', pg_catalog.clock_timestamp(), session_user, why)
    ON CONFLICT (singleton) DO UPDATE SET active = excluded.active,
      -- Repeating the same state keeps the time it began.
      changed_at = CASE WHEN c.active = excluded.active THEN c.changed_at ELSE excluded.changed_at END,
      changed_by = excluded.changed_by, reason = excluded.reason
    RETURNING c.unsettled_since INTO unsettled;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 1 THEN RAISE EXCEPTION 'NOT CHANGED: expected one control row, found %', changed; END IF;
  COMMIT;

  -- First use after the guard was installed: a transaction from before then may
  -- still run the unguarded function. Wait until all of them have ended. The
  -- COMMIT above cannot succeed inside the install's own transaction.
  IF unsettled IS NOT NULL THEN
    settle_until := pg_catalog.clock_timestamp() + interval '90 seconds';
    -- Autovacuum has no user; a non-superuser owner cannot see backend_type.
    before_guard := ARRAY(SELECT l.virtualxid FROM pg_catalog.pg_locks l
      LEFT JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid
      WHERE l.locktype = 'virtualxid' AND l.mode = 'ExclusiveLock' AND l.granted AND l.pid <> pg_catalog.pg_backend_pid()
        AND (a.pid IS NULL OR a.datname = current_database() AND a.usesysid IS NOT NULL));
    LOOP
      SELECT pg_catalog.string_agg(pg_catalog.format('pid %s (user %s, open for %s)', l.pid, coalesce(a.usename::text, 'unknown'),
          coalesce(pg_catalog.date_trunc('second', pg_catalog.clock_timestamp() - a.xact_start)::text, 'a time only an admin can see')), ', ')
        INTO blocking
        FROM pg_catalog.pg_locks l LEFT JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid
        WHERE l.locktype = 'virtualxid' AND l.mode = 'ExclusiveLock' AND l.virtualxid = ANY(before_guard);
      -- Read second: a listed transaction may turn into a prepared one.
      IF blocking IS NULL THEN
        SELECT pg_catalog.string_agg(pg_catalog.format('prepared transaction %L (user %s)', x.gid, x.owner), ', ')
          INTO blocking FROM pg_catalog.pg_prepared_xacts x WHERE x.database = current_database();
      END IF;
      EXIT WHEN blocking IS NULL;
      IF canceled OR pg_catalog.clock_timestamp() > settle_until THEN
        RAISE EXCEPTION 'NOT CONFIRMED: % was set, but older transactions may still run the unguarded fold: %', want, blocking
          USING HINT = 'Someone else may have changed the switch since, so check status first. If it still shows your change, wait for these transactions or end them, then run the same CALL again.';
      END IF;
      BEGIN
        PERFORM pg_catalog.pg_sleep(0.1);
      EXCEPTION WHEN query_canceled THEN
        canceled := true;
      END;
      COMMIT; -- so two of these calls never wait for each other
    END LOOP;
    -- Confirm only the state asked for: someone may have changed it during the
    -- wait. Already NULL: another of these calls settled it first.
    PERFORM pg_catalog.set_config('lock_timeout', '75s', true);
    BEGIN
      UPDATE opengeni_private.insights_usage_fold_control SET unsettled_since = NULL
        WHERE active = (want = 'active')
          AND (unsettled_since = unsettled OR unsettled_since IS NULL);
    EXCEPTION WHEN lock_not_available OR query_canceled THEN
      RAISE EXCEPTION 'NOT CONFIRMED: % was set, but another transaction is using the control row', want
        USING ERRCODE = 'lock_not_available',
          HINT = 'It may be changing the switch, so check status first. Run the same CALL again only if you still want that state.';
    END;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT CONFIRMED: % was set, but someone else may have changed the switch since, or the guard was reinstalled or the row deleted', want
        USING HINT = 'Check status first. Running the same CALL again would undo another person''s change.';
    END IF;
    COMMIT;
  END IF;
  result := CASE WHEN was = (want = 'active') THEN 'was already ' ELSE '' END || want
    || CASE WHEN was IS NULL THEN ' (control row was missing)' ELSE '' END;
  waited := pg_catalog.clock_timestamp() - started;
END $p$;
REVOKE ALL ON PROCEDURE opengeni_insights_internal.set_spend_fold(text, text, text, interval) FROM PUBLIC;

-- Puts the guard before every other step of the fold, or repairs a damaged
-- one; never changes the switch. A migration that replaces the fold must call
-- it before it ends.
CREATE OR REPLACE FUNCTION opengeni_insights_internal.install_spend_fold_pause_guard() RETURNS text
LANGUAGE plpgsql AS $install$
DECLARE
  fn constant regprocedure := 'opengeni_private.maintain_insights_usage_charge_rollups_v1(integer,boolean)';
  body text := pg_catalog.replace(pg_catalog.pg_get_functiondef(fn), E'\r\n', E'\n');
  parts text[];
  foreign_code text;
  application_roles text := pg_catalog.current_setting('opengeni.migration_application_roles', true);
  never_granted boolean := false;
  guard constant text := $guard$
      -- spend-fold-pause-guard v1: must stay the first step, in both modes.
      -- Only read committed reads the row below with a snapshot newer than the lock.
      IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RETURN 0; END IF;
      BEGIN
        LOCK TABLE opengeni_private.insights_usage_fold_control IN ROW SHARE MODE NOWAIT;
      EXCEPTION WHEN lock_not_available THEN
        RETURN 0; -- the owner is changing the switch
      END;
      PERFORM 1 FROM opengeni_private.insights_usage_fold_control WHERE singleton AND active;
      IF NOT FOUND THEN RETURN 0; END IF; -- paused, or the row is missing
      -- spend-fold-pause-guard end$guard$;
BEGIN
  IF opengeni_insights_internal.spend_fold_pause_guard_installed() THEN
    RETURN 'already installed';
  END IF;
  -- 1: up to the body's BEGIN. 2: whatever stands before its first original
  -- statement, so nothing or a guard. 3: the rest.
  parts := pg_catalog.regexp_match(body, '^(.*?\n    BEGIN)(\n.*?)?(\n      LOCK TABLE [^\n]*\.model_call_facts,.*)$');
  IF parts IS NULL
    OR parts[2] IS NOT NULL AND pg_catalog.strpos(parts[2], 'insights_usage_fold_control') = 0
    OR pg_catalog.strpos(parts[1] || parts[3], 'insights_usage_fold_control') > 0
    OR pg_catalog.strpos(parts[1] || parts[3], 'spend-fold-pause-guard') > 0 THEN
    RAISE EXCEPTION 'NOT INSTALLED: unexpected Spend fold body'
      USING HINT = 'In one transaction, restore this release''s original function definition, then run this function again.';
  END IF;
  -- Replace only the guard's own lines, each at most once, ignoring comments.
  SELECT pg_catalog.btrim(pg_catalog.regexp_replace(l.line, '--.*$', '')) AS code INTO foreign_code
    FROM pg_catalog.regexp_split_to_table(parts[2], '\n') l(line)
    WHERE l.line !~ '^\s*(--.*)?$'
  EXCEPT ALL
  SELECT pg_catalog.btrim(pg_catalog.regexp_replace(g.line, '--.*$', ''))
    FROM pg_catalog.regexp_split_to_table(guard, '\n') g(line)
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'NOT INSTALLED: code that is not part of the guard stands before the first original statement: %', foreign_code
      USING HINT = 'Nothing changed. Find out who added it. To drop it, use the manual repair: in one transaction, restore this release''s original function definition, then run this function again.';
  END IF;
  EXECUTE parts[1] || guard || parts[3];
  IF NOT opengeni_insights_internal.spend_fold_pause_guard_installed() THEN
    RAISE EXCEPTION 'NOT INSTALLED: the guard check still fails';
  END IF;
  -- A session holding the older body also holds its older privileges, since
  -- both are one catalog row. If the migration sees that no application role
  -- could run it, no open transaction can still fold without the guard.
  IF coalesce(application_roles, '') <> '' THEN
    SELECT p.proacl IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) x WHERE x.grantee <> p.proowner)
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements_text(application_roles::jsonb) c(name)
          JOIN pg_catalog.pg_roles r ON r.rolname::text = c.name WHERE pg_catalog.has_function_privilege(r.oid, p.oid, 'EXECUTE'))
      INTO never_granted FROM pg_catalog.pg_proc p WHERE p.oid = fn;
  END IF;
  UPDATE opengeni_private.insights_usage_fold_control
    SET unsettled_since = CASE WHEN never_granted THEN NULL ELSE pg_catalog.clock_timestamp() END;
  RETURN 'installed';
END $install$;
REVOKE ALL ON FUNCTION opengeni_insights_internal.install_spend_fold_pause_guard() FROM PUBLIC;

-- What the fold is doing now, and whether someone has to act.
CREATE OR REPLACE FUNCTION opengeni_insights_internal.spend_fold_status()
RETURNS TABLE(state text, paused_for interval, needs_attention text, reason text, changed_at timestamp with time zone, changed_by text,
  running_calls bigint, oldest_call_pid integer, oldest_call_age interval, backfill_scopes bigint, failing_scopes bigint, last_error text,
  queued_rows bigint, largest_workspace_calls bigint, oldest_queued_call_age interval)
LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $status$
    SELECT
      CASE WHEN NOT opengeni_insights_internal.spend_fold_pause_guard_installed() THEN
             CASE WHEN strpos(f.prosrc, 'insights_usage_fold_control') > 0
               THEN 'NOT PROTECTED: guard changed; it may or may not still work'
               ELSE 'NOT PROTECTED: guard missing; the fold ignores the switch' END
           WHEN c.active IS NULL THEN 'paused (control row missing)'
           WHEN NOT c.active AND c.unsettled_since IS NOT NULL THEN 'paused, NOT CONFIRMED: run the pause again'
           WHEN NOT c.active THEN 'paused'
           WHEN l.owner_waiting THEN 'active, change waiting for a running call'
           WHEN l.state LIKE 'idle in transaction%' THEN 'active, transaction left open'
           WHEN l.running_calls > 0 AND l.state IS NULL THEN 'active, folding now or transaction left open'
           WHEN l.running_calls > 0 THEN 'active, folding now'
           WHEN b.failing_scopes > 0 THEN 'active, failing'
           WHEN q.queued_rows > 0 THEN 'active, work queued'
           WHEN r.backfill_scopes > 0 THEN 'active, backfill remaining'
           ELSE 'active, idle' END AS state,
      CASE WHEN NOT c.active THEN date_trunc('second', now() - c.changed_at) END AS paused_for,
      CASE WHEN NOT opengeni_insights_internal.spend_fold_pause_guard_installed() THEN 'repair the guard'
           WHEN c.active IS NULL OR c.changed_at < now() - interval '1 hour' AND NOT c.active THEN 'resume, or confirm that the emergency is still open'
           WHEN q.largest_workspace_calls > 45000 THEN 'Spend reads of the largest workspace may time out' END AS needs_attention,
      c.reason, c.changed_at, c.changed_by,
      l.running_calls, l.oldest_call_pid, l.oldest_call_age,
      r.backfill_scopes, b.failing_scopes, b.last_error, q.queued_rows, q.largest_workspace_calls, q.oldest_queued_call_age
    FROM (VALUES (true)) one(singleton)
    LEFT JOIN opengeni_private.insights_usage_fold_control c USING (singleton)
    LEFT JOIN pg_proc f ON f.oid = to_regprocedure('opengeni_private.maintain_insights_usage_charge_rollups_v1(integer,boolean)')
    CROSS JOIN (
      -- Transactions that called the fold and have not ended. Age and state need
      -- pg_read_all_stats, unless the app connects as this role.
      SELECT count(DISTINCT k.virtualtransaction) FILTER (WHERE k.mode = 'RowShareLock' AND k.granted) AS running_calls,
        count(*) FILTER (WHERE k.mode IN ('ExclusiveLock', 'AccessExclusiveLock')) > 0 AS owner_waiting,
        (array_agg(k.pid ORDER BY a.xact_start) FILTER (WHERE k.mode = 'RowShareLock' AND k.granted))[1] AS oldest_call_pid,
        (array_agg(a.state ORDER BY a.xact_start) FILTER (WHERE k.mode = 'RowShareLock' AND k.granted))[1] AS state,
        max(clock_timestamp() - a.xact_start) FILTER (WHERE k.mode = 'RowShareLock' AND k.granted) AS oldest_call_age
      FROM pg_locks k LEFT JOIN pg_stat_activity a ON a.pid = k.pid
      WHERE k.locktype = 'relation' AND k.relation = 'opengeni_private.insights_usage_fold_control'::regclass
        AND k.database = (SELECT d.oid FROM pg_database d WHERE d.datname = current_database())
    ) l
    CROSS JOIN (
      SELECT count(*) AS backfill_scopes FROM (
        SELECT account_id, workspace_id FROM opengeni_private.insights_usage_charge_rollup_scopes WHERE NOT ready
        UNION SELECT account_id, workspace_id FROM opengeni_private.insights_usage_day_rollup_scopes
          WHERE NOT ready OR levels AND NOT levels_ready) s
    ) r
    CROSS JOIN (
      -- wins = 0: the last attempt failed. A row with wins is recovering.
      SELECT count(*) AS failing_scopes, (array_agg(last_error ORDER BY retry_at DESC))[1] AS last_error
      FROM opengeni_private.insights_usage_fold_backoff WHERE wins = 0
    ) b
    CROSS JOIN (
      SELECT n.debits + n.call_changes + n.call_deltas + n.attribute_changes AS queued_rows, n.*
      FROM (SELECT
        (SELECT count(*) FROM opengeni_private.insights_usage_charge_pending) AS debits,
        (SELECT count(*) FROM opengeni_private.insights_usage_charge_call_changes) AS call_changes,
        (SELECT count(*) FROM opengeni_private.insights_usage_call_deltas) AS call_deltas,
        (SELECT count(*) FROM opengeni_private.insights_usage_attr_changes) AS attribute_changes,
        (SELECT coalesce(max(w.n), 0) FROM (SELECT count(*) AS n FROM opengeni_private.insights_usage_call_deltas
          GROUP BY account_id, workspace_id) w) AS largest_workspace_calls,
        now() - (SELECT min(d.recorded_at) FROM opengeni_private.insights_usage_call_deltas d) AS oldest_queued_call_age) n
    ) q
$status$;
REVOKE ALL ON FUNCTION opengeni_insights_internal.spend_fold_status() FROM PUBLIC;

-- While paused, Spend adds every queued call at read time. If one workspace's
-- queue makes that too slow, this returns it to raw reads; it is backfilled
-- again after resuming.
CREATE OR REPLACE FUNCTION opengeni_insights_internal.read_spend_raw_while_paused(account uuid, workspace uuid) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fallback$
DECLARE
  charge_rows integer;
  day_rows integer;
BEGIN
  -- Held to the end, so nobody can resume halfway.
  LOCK TABLE opengeni_private.insights_usage_fold_control IN ROW SHARE MODE;
  IF NOT EXISTS (SELECT 1 FROM opengeni_private.insights_usage_fold_control WHERE NOT active) THEN
    RAISE EXCEPTION 'NOT CHANGED: the Spend fold is not paused';
  END IF;
  UPDATE opengeni_private.insights_usage_charge_rollup_scopes SET ready=false, backfilled_from=NULL
    WHERE account_id=account AND workspace_id=workspace;
  GET DIAGNOSTICS charge_rows = ROW_COUNT;
  UPDATE opengeni_private.insights_usage_day_rollup_scopes SET ready=false, backfilled_from=NULL,
    levels_ready=false, levels_from=NULL, level_hours=NULL
    WHERE account_id=account AND workspace_id=workspace;
  GET DIAGNOSTICS day_rows = ROW_COUNT;
  IF charge_rows + day_rows = 0 THEN
    RAISE EXCEPTION 'NOT CHANGED: no Spend rollups for workspace % in account %', workspace, account;
  END IF;
  RETURN 'reads raw until backfilled again';
END $fallback$;
REVOKE ALL ON FUNCTION opengeni_insights_internal.read_spend_raw_while_paused(uuid, uuid) FROM PUBLIC;

-- The fold runs as its owner, which must own the switch as well, also when an
-- administrator other than that owner applies this file.
DO $owner$
DECLARE
  fold_owner regrole := (SELECT p.proowner::regrole FROM pg_catalog.pg_proc p
    WHERE p.oid = 'opengeni_private.maintain_insights_usage_charge_rollups_v1(integer,boolean)'::regprocedure);
  routine regprocedure;
BEGIN
  IF (SELECT c.relowner FROM pg_catalog.pg_class c
      WHERE c.oid = 'opengeni_private.insights_usage_fold_control'::regclass) <> fold_owner THEN
    EXECUTE pg_catalog.format('ALTER TABLE opengeni_private.insights_usage_fold_control OWNER TO %s', fold_owner);
  END IF;
  FOR routine IN SELECT p.oid FROM pg_catalog.pg_proc p
    WHERE p.pronamespace = 'opengeni_insights_internal'::regnamespace AND p.proowner <> fold_owner
      AND p.proname IN ('spend_fold_pause_guard_installed', 'set_spend_fold', 'install_spend_fold_pause_guard',
        'spend_fold_status', 'read_spend_raw_while_paused') LOOP
    EXECUTE pg_catalog.format('ALTER ROUTINE %s OWNER TO %s', routine, fold_owner);
  END LOOP;
END $owner$;
SELECT opengeni_insights_internal.install_spend_fold_pause_guard();

DO $charge_rollups_grant$
DECLARE
  application_role text;
BEGIN
  FOR application_role IN
    SELECT DISTINCT r.rolname
    FROM pg_catalog.jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''),
        '["opengeni_app"]')::jsonb
    ) configured(value)
    JOIN pg_catalog.pg_roles r ON r.rolname::text = configured.value
  LOOP
    EXECUTE pg_catalog.format(
      'GRANT EXECUTE ON FUNCTION opengeni_private.maintain_insights_usage_charge_rollups_v1(integer, boolean) TO %I',
      application_role
    );
  END LOOP;
END $charge_rollups_grant$;
