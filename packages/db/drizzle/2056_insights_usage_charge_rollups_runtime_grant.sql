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
  IF position('OG056' IN original)>0 THEN RETURN; END IF;
  -- PL/pgSQL variables survive subtransaction rollback. Reserve NULL for
  -- our own skip, never a helper error (even with the same code/message).
  patched:=replace(original, '            -- Only a step that advanced wins back a halving:', $new$            IF NOT stepped THEN
              stepped:=NULL;
              RAISE EXCEPTION 'Skipped Spend backfill step' USING ERRCODE='OG056';
            END IF;
            -- Only a step that advanced wins back a halving:$new$);
  IF patched=original THEN RAISE EXCEPTION 'Missing backfill result'; END IF;
  original:=patched;
  patched:=replace(original, E'\n          EXCEPTION WHEN query_canceled THEN', $new$
          EXCEPTION WHEN SQLSTATE 'OG056' THEN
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
