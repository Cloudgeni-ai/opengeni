import { type AppRoleTarget, literal } from "./sql-text";

/**
 * Every right the migrations declare for the runtime
 * (`opengeni_private.runtime_access_contract`, 2151) that the role does not
 * hold yet. It covers what no list in this directory names: tables of a newer
 * release, and the operator's own tables, whose rights the table revoke at the
 * start took away. A table of those without the shape readiness asks for stays
 * closed: granting on it would make the installation refuse to start.
 */
export function declaredAccessGrants({ role }: AppRoleTarget): string {
  return `\
  IF to_regprocedure('opengeni_private.missing_runtime_access(name)') IS NOT NULL THEN
    DECLARE
      missing record;
    BEGIN
      FOR missing IN EXECUTE 'SELECT privilege, target FROM opengeni_private.missing_runtime_access($1) WHERE guarded'
        USING ${literal(role)}::name LOOP
        EXECUTE format('GRANT %s ON %s TO %I', missing.privilege, missing.target, ${literal(role)});
      END LOOP;
    END;
  END IF;
`;
}
