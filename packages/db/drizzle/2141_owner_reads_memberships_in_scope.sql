-- deployment-mode: rolling
-- organization_memberships: the owner of the database's routines sees, and may
-- lock, the memberships of the organization in scope.
--
-- Routines read a membership to answer "may this person do this?". They run as
-- the database owner in the scope of one organization. On other tables that
-- scope admits an owner without BYPASSRLS, through the table's tenant policy.
-- This table has none, only one narrow policy per access, so a routine that
-- opened no access found no membership and refused what it should allow: forking
-- a chat, a child chat of a private chat, a company profile proposal, a schedule
-- with a personal environment. A routine whose access could read a membership
-- but not lock it (FOR SHARE needs an UPDATE policy as well) failed the same way.
--
-- What these two policies admit:
--   * the owner alone. They are granted to that role and test CURRENT_USER too,
--     so neither the runtime role nor a member of the owner's role gains a row;
--   * the organization in opengeni.account_id alone, which the caller's own
--     scope sets. No scope, no row;
--   * reading and locking, never writing: WITH CHECK (false).
-- An owner that bypasses row security evaluates neither and already sees more.
--
-- One table in this migration, so CREATE POLICY holds ACCESS EXCLUSIVE on it
-- alone. Each attempt waits at most 300 ms for the lock and a busy table is
-- retried (under 20 s in all). Running this file again changes nothing.
DO $migration$
DECLARE
  target constant regclass := 'organization_memberships'::regclass;
  owner_role name;
  in_scope text;
  attempt integer;
BEGIN
  SELECT pg_catalog.pg_get_userbyid(relation.relowner) INTO STRICT owner_role
  FROM pg_catalog.pg_class relation WHERE relation.oid = target;
  in_scope := pg_catalog.format(
    'account_id = opengeni_private.current_account_id() AND CURRENT_USER = '
    '(SELECT pg_catalog.pg_get_userbyid(relation.relowner) FROM pg_catalog.pg_class relation '
    'WHERE relation.oid = %L::regclass)', target);
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
      EXECUTE pg_catalog.format('DROP POLICY IF EXISTS zz_owner_account_scope_read ON %s', target);
      EXECUTE pg_catalog.format('DROP POLICY IF EXISTS zz_owner_account_scope_lock ON %s', target);
      EXECUTE pg_catalog.format(
        'CREATE POLICY zz_owner_account_scope_read ON %s FOR SELECT TO %I USING (%s)',
        target, owner_role, in_scope);
      EXECUTE pg_catalog.format(
        'CREATE POLICY zz_owner_account_scope_lock ON %s FOR UPDATE TO %I USING (%s) WITH CHECK (false)',
        target, owner_role, in_scope);
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END
$migration$;
