import { type AppRoleTarget, literal } from "./sql-text";

/** Nobody but the owner may attach a trigger function to a table. */
export function triggerFunctionRevocations({ role, schema }: AppRoleTarget): string {
  return `\
  -- A trigger fires its function whatever the writing role holds; EXECUTE
  -- would only let the runtime role attach it to a table of its own
  -- (migrations 1968 and 1989). Last, so no grant above restores it, and over
  -- the same functions as 1989: every trigger function the owner of sessions
  -- owns in the data schema and the opengeni_ schemas, including one a later
  -- migration created with PUBLIC's default grant, and
  -- ensure_workspace_session_activity_revision, which only the activity
  -- revision trigger calls, as the owner. Extension members are left alone.
  FOR routine_signature IN
    SELECT p.oid::pg_catalog.regprocedure::text
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE p.proowner = (
        SELECT c.relowner FROM pg_catalog.pg_class c
        WHERE c.relname = 'sessions'
          AND c.relnamespace = pg_catalog.to_regnamespace(pg_catalog.quote_ident(${literal(schema)}))
      )
      AND (n.nspname = ${literal(schema)} OR n.nspname LIKE 'opengeni\\_%')
      AND (p.prorettype IN ('pg_catalog.trigger'::pg_catalog.regtype,
          'pg_catalog.event_trigger'::pg_catalog.regtype)
        OR p.oid = pg_catalog.to_regprocedure(
          'opengeni_private.ensure_workspace_session_activity_revision(text,uuid,uuid)'))
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass
          AND d.objid = p.oid AND d.deptype = 'e'
      )
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, %I',
      routine_signature, ${literal(role)});
  END LOOP;
`;
}
