-- deployment-mode: rolling
-- Allowance maintenance never waits for a workspace while it holds others.
--
-- maintain_usage_allowances (0977) maintains up to p_limit due workspaces in
-- one transaction. For each it took the workspace's `usage-allowance:<id>`
-- advisory key with pg_advisory_xact_lock, a wait, and kept it until commit.
-- Every API replica runs this pass, so passes overlap. Each pass orders its
-- workspaces by when they came due, as of its own snapshot, and a commit in
-- between (another pass, a paged member walk, a failure retry, a membership
-- change) can reorder them. Two passes then held one workspace each and
-- waited for the other's: a deadlock (40P01). Every allowance command and
-- debit of those workspaces (usage_allowance_command, the debit triggers)
-- queued behind them, and PostgreSQL's deadlock check can cancel any member
-- of that queue, so a live request's allowance call failed with the passes.
-- Every other taker of the key holds only that one key, so the passes are
-- the only place a cycle can form.
--
-- A pass now takes each key with pg_try_advisory_xact_lock. A workspace
-- another transaction holds (a command, a debit, another pass) is skipped
-- and stays due, so a later pass maintains it. The workspace row is read
-- FOR KEY SHARE SKIP LOCKED for the same reason: only a delete or key change
-- of the workspace holds it, and the pass skipped a workspace it could not
-- find before too. A pass never waits for a lock while it holds another
-- workspace's key, so passes, commands and debits can no longer deadlock on
-- these keys, and a live command never waits behind a queued pass.
--
-- The result now also counts the workspaces skipped as busy, so the API's
-- pump comes back after its short interval instead of its idle cap; that
-- result is only ever used as "found work".
--
-- Rolling: same signature, so owner and EXECUTE grants stay. The function
-- runs in the database, so every binary's pass uses this body once it is
-- installed, and the previous binary reads the result the same way.
SET LOCAL lock_timeout = '5s';

DO $usage_allowance_maintenance_never_waits$
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION maintain_usage_allowances(p_limit integer, p_member_limit integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', {{schema}}, 'pg_temp'
    AS $$
DECLARE
  target record; saved opengeni_private.workspace_usage_allowances%ROWTYPE; p record; member_row record;
  opened integer; tenant_opened integer; processed integer:=0; busy integer:=0; seen integer;
  last_subject text; previous_account text:=current_setting('opengeni.account_id',true);
  previous_workspace text:=current_setting('opengeni.workspace_id',true);
  v_data_schema text:=(SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.oid='workspaces'::regclass);
  member_limit integer:=greatest(1,least(coalesce(p_member_limit,100),200));
BEGIN
  IF NOT EXISTS (SELECT 1 FROM opengeni_private.usage_maintenance_due
    WHERE data_schema=v_data_schema AND kind='allowance' AND due_at<=clock_timestamp())
    AND NOT EXISTS (SELECT 1 FROM opengeni_private.usage_maintenance_due projection
      JOIN opengeni_private.usage_allowance_membership_changes changes
        ON changes.data_schema=projection.data_schema AND changes.account_id=projection.account_id
      WHERE projection.data_schema=v_data_schema AND projection.kind='allowance'
        AND projection.membership_ready AND changes.revision>projection.seen_membership_revision) THEN
    RETURN 0;
  END IF;
  INSERT INTO opengeni_private.usage_allowance_capabilities VALUES(pg_backend_pid(),pg_current_xact_id(),
    v_data_schema,'00000000-0000-0000-0000-000000000000','00000000-0000-0000-0000-000000000000')
    ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS opened=ROW_COUNT;
  FOR target IN SELECT policy.account_id,policy.workspace_id,
      coalesce(changes.revision,0) AS membership_target_revision
    FROM opengeni_private.workspace_usage_allowances policy
    LEFT JOIN opengeni_private.usage_allowance_membership_changes changes
      ON changes.data_schema=v_data_schema AND changes.account_id=policy.account_id
    WHERE policy.config IS NOT NULL AND (policy.maintenance_next_at<=clock_timestamp()
      OR (policy.maintenance_error IS NULL AND policy.maintenance_membership_revision<coalesce(changes.revision,0)))
    ORDER BY least(policy.maintenance_next_at,CASE WHEN policy.maintenance_error IS NULL
      AND policy.maintenance_membership_revision<coalesce(changes.revision,0) THEN changes.changed_at END),
      policy.workspace_id LIMIT greatest(1,least(coalesce(p_limit,20),100))
  LOOP
    PERFORM set_config('opengeni.account_id',target.account_id::text,true);
    PERFORM set_config('opengeni.workspace_id',target.workspace_id::text,true);
    -- Never wait while holding earlier workspaces' keys: a workspace someone
    -- else holds stays due for a later pass.
    PERFORM 1 FROM workspaces WHERE id=target.workspace_id AND account_id=target.account_id
      FOR KEY SHARE SKIP LOCKED;
    IF NOT FOUND THEN CONTINUE; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended('usage-allowance:'||target.workspace_id::text,0)) THEN
      busy:=busy+1;
      CONTINUE;
    END IF;
    INSERT INTO opengeni_private.usage_allowance_capabilities VALUES(pg_backend_pid(),pg_current_xact_id(),
      v_data_schema,target.account_id,target.workspace_id) ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS tenant_opened=ROW_COUNT;
    BEGIN
      SELECT * INTO saved FROM opengeni_private.workspace_usage_allowances WHERE workspace_id=target.workspace_id;
      IF saved.config IS NOT NULL AND (saved.maintenance_next_at<=clock_timestamp()
        OR (saved.maintenance_error IS NULL AND saved.maintenance_membership_revision<target.membership_target_revision)) THEN
        IF saved.maintenance_membership_revision<target.membership_target_revision THEN
          saved.maintenance_cursor:=NULL;
        END IF;
        SELECT * INTO p FROM usage_allowance_effective_period(target.workspace_id,saved.config,clock_timestamp());
        IF saved.active_period_key IS DISTINCT FROM p.period_key THEN
          UPDATE opengeni_private.workspace_allowance_periods SET closed_at=coalesce(saved.active_end_at,clock_timestamp())
            WHERE workspace_id=target.workspace_id AND period_key=saved.active_period_key AND closed_at IS NULL;
          saved.maintenance_cursor:=NULL;
        END IF;
        UPDATE opengeni_private.workspace_usage_allowances SET active_period_key=p.period_key,active_start_at=p.start_at,
          active_end_at=p.end_at WHERE workspace_id=target.workspace_id;
        PERFORM capture_usage_allowance_period(target.account_id,target.workspace_id,saved.config,clock_timestamp());
        INSERT INTO opengeni_private.workspace_allowance_counters(account_id,workspace_id,period_key,subject_id)
          VALUES(target.account_id,target.workspace_id,p.period_key,'') ON CONFLICT DO NOTHING;
        PERFORM emit_usage_allowance_notifications(target.account_id,target.workspace_id,saved.config,p.period_key,p.end_at,NULL);
        seen:=0; last_subject:=NULL;
        FOR member_row IN SELECT subject_id FROM usage_allowance_members(target.account_id,target.workspace_id)
          WHERE saved.maintenance_cursor IS NULL OR subject_id>saved.maintenance_cursor
          ORDER BY subject_id LIMIT member_limit+1
        LOOP
          seen:=seen+1;
          EXIT WHEN seen>member_limit;
          INSERT INTO opengeni_private.workspace_allowance_counters(account_id,workspace_id,period_key,subject_id)
            VALUES(target.account_id,target.workspace_id,p.period_key,member_row.subject_id) ON CONFLICT DO NOTHING;
          PERFORM emit_usage_allowance_notifications(target.account_id,target.workspace_id,saved.config,
            p.period_key,p.end_at,member_row.subject_id);
          last_subject:=member_row.subject_id;
        END LOOP;
        UPDATE opengeni_private.workspace_usage_allowances SET membership_revision=CASE WHEN seen>member_limit THEN saved.membership_revision ELSE greatest(saved.membership_revision,target.membership_target_revision) END,
          maintenance_membership_revision=greatest(saved.maintenance_membership_revision,target.membership_target_revision),
          maintenance_cursor=CASE WHEN seen>member_limit THEN last_subject END,
          maintenance_next_at=CASE WHEN seen>member_limit
            THEN clock_timestamp()+interval '1 second'
            ELSE least(p.end_at,(SELECT min(expires_at)
              FROM opengeni_private.workspace_allowance_grants
              WHERE workspace_id=target.workspace_id AND remaining>0 AND expires_at>clock_timestamp())) END,
          maintenance_error=NULL WHERE workspace_id=target.workspace_id;
        processed:=processed+1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      UPDATE opengeni_private.workspace_usage_allowances SET maintenance_next_at=clock_timestamp()+interval '1 minute',
        maintenance_error=SQLSTATE WHERE workspace_id=target.workspace_id;
    END;
    IF tenant_opened=1 THEN DELETE FROM opengeni_private.usage_allowance_capabilities
      WHERE backend_pid=pg_backend_pid() AND transaction_id=pg_current_xact_id_if_assigned()
        AND usage_allowance_capabilities.data_schema=v_data_schema
        AND workspace_id=target.workspace_id; END IF;
  END LOOP;
  IF opened=1 THEN DELETE FROM opengeni_private.usage_allowance_capabilities
    WHERE backend_pid=pg_backend_pid() AND transaction_id=pg_current_xact_id_if_assigned()
      AND usage_allowance_capabilities.data_schema=v_data_schema
      AND workspace_id='00000000-0000-0000-0000-000000000000'::uuid; END IF;
  PERFORM set_config('opengeni.account_id',coalesce(previous_account,''),true);
  PERFORM set_config('opengeni.workspace_id',coalesce(previous_workspace,''),true);
  -- Busy workspaces are still due: counting them brings the pump back soon.
  RETURN processed+busy;
END $$;
$definition$, '{{schema}}', pg_catalog.quote_ident(current_schema()));
END
$usage_allowance_maintenance_never_waits$;
