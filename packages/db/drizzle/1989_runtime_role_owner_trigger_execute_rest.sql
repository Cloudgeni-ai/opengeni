-- deployment-mode: rolling
-- contract-step: since #8706 (migration 1968, @opengeni/db 6.48.0, the runtime posture baseline) no readiness requires runtime EXECUTE on a trigger function or on ensure_workspace_session_activity_revision, and no code calls either
-- The runtime role and PUBLIC lose EXECUTE on the private trigger functions
-- 1968 left them, and on opengeni_private.ensure_workspace_session_activity_revision.
-- A trigger fires its function with the rights the function declares whatever
-- the writing role holds, so no write needs that grant; it only lets a role
-- run CREATE TRIGGER with the function on a table of its own. Only the
-- activity revision trigger calls the seed, and it runs as the owner.
--
-- 1968 kept these grants because readiness in releases before it read them.
-- Readiness from the release that shipped 1968 on requires neither, and both
-- the runtime posture baseline and production run such a release, so a
-- rolling deploy can revoke them now. Readiness from @opengeni/db 6.15.0 to
-- 6.47.0 reports the missing grants as degraded and its pods keep serving.
--
-- Revoked from PUBLIC and the application roles (opengeni_app and
-- opengeni.migration_application_roles) on every trigger function the
-- migration owner owns in the data schema and the opengeni_ schemas, not only
-- the ones 1968 kept, so a grant restored since is removed too. Extension
-- members are left alone, and the owner keeps its own grants. Rerunning
-- changes nothing. Only ACLs change: no body, owner, setting or trigger.
DO $migration$
DECLARE
  data_schema constant text := pg_catalog.current_schema();
  data_namespace constant oid := pg_catalog.to_regnamespace(pg_catalog.quote_ident(data_schema));
  owner_oid constant oid := (
    SELECT relation.relowner FROM pg_catalog.pg_class relation
    WHERE relation.relname = 'sessions' AND relation.relnamespace = data_namespace
  );
  seed constant oid := pg_catalog.to_regprocedure(
    'opengeni_private.ensure_workspace_session_activity_revision(text,uuid,uuid)');
  owner_schemas oid[];
  application_roles text[];
  application_role text;
  routine record;
  revoked integer := 0;
  original_path constant text := pg_catalog.current_setting('search_path');
BEGIN
  IF owner_oid IS NULL THEN
    RAISE EXCEPTION 'no sessions table in schema %', data_schema;
  END IF;
  -- Render every name fully qualified.
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog', true);

  SELECT pg_catalog.array_agg(namespace.oid) INTO owner_schemas
  FROM pg_catalog.pg_namespace namespace
  WHERE namespace.oid = data_namespace OR namespace.nspname LIKE 'opengeni\_%';

  SELECT pg_catalog.array_agg(DISTINCT role.rolname::text) INTO application_roles
  FROM pg_catalog.pg_roles role
  WHERE role.rolname = 'opengeni_app'
    OR role.rolname IN (
      SELECT configured.value FROM pg_catalog.jsonb_array_elements_text(
        coalesce(nullif(pg_catalog.current_setting('opengeni.migration_application_roles', true), ''),
          '[]')::pg_catalog.jsonb
      ) configured(value)
    );
  application_roles := coalesce(application_roles, ARRAY[]::text[]);

  IF seed IS NULL OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = seed AND p.proowner = owner_oid
  ) THEN
    RAISE WARNING 'ensure_workspace_session_activity_revision is missing or not owned by the migration owner; left as it is';
  END IF;

  FOR routine IN
    SELECT p.oid::pg_catalog.regprocedure::text AS signature
    FROM pg_catalog.pg_proc p
    WHERE p.proowner = owner_oid
      AND p.pronamespace = ANY (owner_schemas)
      AND (p.prorettype IN ('pg_catalog.trigger'::pg_catalog.regtype,
          'pg_catalog.event_trigger'::pg_catalog.regtype)
        OR p.oid = seed)
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend dependency
        WHERE dependency.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass
          AND dependency.objid = p.oid AND dependency.deptype = 'e'
      )
      AND (
        EXISTS (
          SELECT 1 FROM pg_catalog.aclexplode(
            coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl
          WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
        )
        OR EXISTS (
          SELECT 1 FROM pg_catalog.unnest(application_roles) candidate(name)
          WHERE pg_catalog.has_function_privilege(candidate.name, p.oid, 'EXECUTE')
        )
      )
    ORDER BY 1
  LOOP
    EXECUTE pg_catalog.format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', routine.signature);
    FOREACH application_role IN ARRAY application_roles LOOP
      EXECUTE pg_catalog.format(
        'REVOKE EXECUTE ON FUNCTION %s FROM %I', routine.signature, application_role);
      -- Through a role membership or another grantor's grant, EXECUTE survives.
      IF pg_catalog.has_function_privilege(
        application_role, pg_catalog.to_regprocedure(routine.signature), 'EXECUTE')
      THEN
        RAISE WARNING '% keeps EXECUTE on % through a membership or another grantor',
          application_role, routine.signature;
      END IF;
    END LOOP;
    revoked := revoked + 1;
  END LOOP;

  PERFORM pg_catalog.set_config('search_path', original_path, true);
  RAISE NOTICE 'owner trigger EXECUTE: % revoked', revoked;
END
$migration$;
