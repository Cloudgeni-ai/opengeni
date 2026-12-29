import { orchestratorJobsSchema } from "../orchestrator-jobs";
import { type AppRoleTarget, literal } from "./sql-text";

/** The orchestrator's job queue schema. */
export function jobQueueGrants({ role, schema }: AppRoleTarget): string {
  return `\
    -- Migration 2014: the Postgres orchestrator's job queue (pg-boss) lives in
    -- <schema>_jobs (opengeni_jobs for public). Its tables are not
    -- tenant-scoped; the runtime role gets DML and EXECUTE and owns nothing.
    IF EXISTS (
      SELECT 1 FROM pg_namespace WHERE nspname = ${literal(orchestratorJobsSchema(schema))}
    ) THEN
      EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', ${literal(orchestratorJobsSchema(schema))}, ${literal(role)});
      EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM %I', ${literal(orchestratorJobsSchema(schema))}, ${literal(role)});
      EXECUTE format(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %I',
        ${literal(orchestratorJobsSchema(schema))}, ${literal(role)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA %I TO %I',
        ${literal(orchestratorJobsSchema(schema))}, ${literal(role)}
      );
      EXECUTE format(
        'GRANT USAGE ON TYPE %I.job_state TO %I',
        ${literal(orchestratorJobsSchema(schema))}, ${literal(role)}
      );
    END IF;
`;
}
