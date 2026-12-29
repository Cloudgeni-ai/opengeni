-- deployment-mode: rolling
-- The fence trigger on session tables no longer searches pg_locks per row.
--
-- require_session_tenancy_fence() refuses a write unless the transaction holds
-- the workspace's session-tenancy lock. It looked the lock up in pg_locks,
-- which reads every lock and every backend slot on the server, so each row
-- written to one of these tables cost more the larger the server was:
-- 3.8 ms on average on a server with 1,718 connection slots.
--
-- A transaction that takes the fence now also names it in the transaction-local
-- setting opengeni.session_tenancy_fence. When that names this row's
-- workspace, the trigger takes the shared lock again. A lock this transaction
-- already holds is granted from its own memory. The setting is only a hint: if
-- it is wrong, the trigger either takes the real fence, or fails to and checks
-- pg_locks. A fence first taken here covers the time from the write to the end
-- of the transaction, not what the transaction read before it. Callers must
-- still take the fence before they read what the write depends on.
--
-- Without the setting (the previous release, routines and tools that take the
-- lock themselves) the check is the same as before, once each time the
-- workspace being written changes instead of once per row. An exclusive holder
-- others are waiting for is still checked per row. A savepoint that rolls back
-- undoes the setting together with any lock taken inside it. Session-tenancy
-- locks are always transaction-level, so none is released earlier.
--
-- The body starts with the owner check that 1968 put first in every owner
-- trigger function; replacing the function would otherwise drop it.
--
-- Rollback: a new migration that restores this function's body from
-- 0977_baseline_01.sql, with the owner check and the search_path below. The
-- setting is then unused.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION opengeni_private.require_session_tenancy_fence() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO pg_catalog, pg_temp
    AS $$BEGIN
  -- Opengeni: an owner trigger lends its owner's rights to no other table owner.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class relation
    WHERE relation.oid OPERATOR(pg_catalog.=) TG_RELID
      AND pg_catalog.pg_has_role(relation.relowner, CURRENT_USER, 'USAGE')
  ) THEN
    RAISE EXCEPTION 'trigger % runs only on tables whose owner holds its function''s rights', TG_NAME
      USING ERRCODE = '42501';
  END IF;

DECLARE
  workspace_id_value uuid;
  fence text;
  lock_key bigint;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_roles role_value
    WHERE role_value.rolname = session_user
      AND (role_value.rolsuper OR role_value.rolbypassrls)
  ) THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    workspace_id_value := OLD.workspace_id;
  ELSE
    workspace_id_value := NEW.workspace_id;
  END IF;
  IF workspace_id_value IS NULL THEN
    RAISE EXCEPTION 'session tenancy mutation has no workspace fence target'
      USING ERRCODE = '55000';
  END IF;
  fence := 'session-tenancy:' || workspace_id_value::text;
  lock_key := hashtextextended(fence, 0);
  IF current_setting('opengeni.session_tenancy_fence', true) = fence THEN
    IF pg_try_advisory_xact_lock_shared(lock_key) THEN
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END IF;
    -- An exclusive holder with waiters is refused its own shared lock; the
    -- check below still finds the lock it holds.
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_locks held
    WHERE held.locktype = 'advisory'
      AND held.pid = pg_backend_pid()
      AND held.granted
      AND held.classid = (((lock_key >> 32) & 4294967295)::bigint)::oid
      AND held.objid = ((lock_key & 4294967295)::bigint)::oid
      AND held.objsubid = 1
      AND held.mode IN ('ShareLock', 'ExclusiveLock')
  ) THEN
    RAISE EXCEPTION 'session tenancy mutation requires the workspace fence'
      USING ERRCODE = '55000', DETAIL = TG_TABLE_NAME;
  END IF;
  PERFORM set_config('opengeni.session_tenancy_fence', fence, true);
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
END
$$;
