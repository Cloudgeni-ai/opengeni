-- deployment-mode: rolling
-- The two organization-lifecycle policies on subscription_connections admit a
-- session whose CURRENT_USER owns
-- to_regprocedure('finalize_organization_retention_deletion(uuid,uuid,uuid,text)').
-- to_regprocedure looks that text up when the policy runs, with the calling
-- session's search_path. A runtime session that can create in any schema it
-- puts on its path (PUBLIC keeps CREATE on `public` in clusters created
-- before PostgreSQL 15, which embedded installs may share) could create its
-- own function of that name there, own it, and so pass both policies and
-- read or delete another tenant's connections. The lookup now names this
-- install's schema and every argument type's schema, so it finds only the
-- owner's routine, whatever the caller's path. Same rows otherwise.
--
-- ALTER POLICY holds ACCESS EXCLUSIVE on subscription_connections. Each
-- attempt waits at most 300 ms for the lock; a busy table is retried after a
-- short random pause (under 20 s in all). A policy already rewritten is left
-- as it is, so rerunning changes nothing; one that no longer has the expected
-- lookup is left alone with a warning.
DO $migration$
DECLARE
  target constant regclass := 'subscription_connections'::regclass;
  unqualified constant text := '''finalize_organization_retention_deletion(uuid,uuid,uuid,text)''::text';
  qualified constant text := pg_catalog.quote_literal(pg_catalog.format(
    '%I.finalize_organization_retention_deletion(pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.text)',
    current_schema())) || '::text';
  policy_name text;
  qual text;
  attempt integer;
BEGIN
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
      FOREACH policy_name IN ARRAY ARRAY[
        'subscription_connections_membership_lifecycle',
        'subscription_connections_membership_lifecycle_read'
      ] LOOP
        SELECT pg_catalog.pg_get_expr(pol.polqual, pol.polrelid) INTO qual
        FROM pg_catalog.pg_policy pol
        WHERE pol.polrelid = target AND pol.polname = policy_name;
        IF qual IS NULL THEN
          RAISE WARNING 'policy % on % is missing; left alone', policy_name, target;
        ELSIF pg_catalog.strpos(qual, qualified) > 0 THEN
          NULL;
        ELSIF (pg_catalog.length(qual) - pg_catalog.length(pg_catalog.replace(qual, unqualified, '')))
            <> pg_catalog.length(unqualified) THEN
          RAISE WARNING 'policy % on % no longer has the expected routine lookup; left alone',
            policy_name, target;
        ELSE
          EXECUTE pg_catalog.format('ALTER POLICY %I ON %s USING (%s)', policy_name, target,
            pg_catalog.replace(qual, unqualified, qualified));
        END IF;
      END LOOP;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END
$migration$;
