-- deployment-mode: rolling
-- Every subscription access check writes a row that only its own transaction
-- can use, and a trigger removes the rows of finished transactions. It did so
-- on every check: once through the backend's own old rows, and once through
-- the whole table for up to eight rows of any other backend. There are almost
-- never eight, so it passed every dead row each time. While a transaction
-- stays open (a nightly dump holds one for more than an hour), dead rows can't
-- be cleaned up, and each check got slower with every check before it.
--
-- Now about one check in 256 removes all leftovers at once, and the others do
-- nothing. A leftover grants nothing: every reader asks for the current
-- transaction's ID. The table keeps a few hundred of them at a time.
--
-- CREATE OR REPLACE keeps the owner, ACL, signature and trigger.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION opengeni_private.reclaim_finished_subscription_runtime_capabilities()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$BEGIN
  -- Opengeni: an owner trigger lends its owner's rights to no other table owner.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class relation
    WHERE relation.oid OPERATOR(pg_catalog.=) TG_RELID
      AND pg_catalog.pg_has_role(relation.relowner, CURRENT_USER, 'USAGE')
  ) THEN
    RAISE EXCEPTION 'trigger % runs only on tables whose owner holds its function''s rights', TG_NAME
      USING ERRCODE = '42501';
  END IF;

  -- By chance and not by counting, so that no pattern of transactions can miss
  -- it for ever. Outside READ COMMITTED, removing a row that another check just
  -- removed would fail this transaction.
  IF pg_catalog.random() >= 1.0 / 256
    OR pg_catalog.current_setting('transaction_isolation') <> 'read committed'
  THEN
    RETURN NEW;
  END IF;
  -- The limit only spreads the work after a long transaction has held it up.
  DELETE FROM opengeni_private.subscription_runtime_capabilities finished
  WHERE finished.ctid = ANY (ARRAY(
    SELECT stale.ctid
    FROM opengeni_private.subscription_runtime_capabilities stale
    WHERE stale.transaction_id
      < pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot())
    LIMIT 2048
    FOR UPDATE SKIP LOCKED
  ));
  RETURN NEW;
END
$function$;
