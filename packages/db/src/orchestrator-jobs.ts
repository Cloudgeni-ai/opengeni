/**
 * The schema migration 1896 creates the Postgres orchestrator's pg-boss job
 * queue in, per data schema: opengeni_jobs for public, `<schema>_jobs`
 * otherwise. The one source for the orchestrator, role provisioning and the
 * migration (whose DO block holds ORCHESTRATOR_JOBS_SCHEMA_SQL verbatim; a test
 * checks it).
 */
export function orchestratorJobsSchema(dbSchema: string): string {
  const schema = dbSchema.trim();
  return schema === "" || schema === "public" ? "opengeni_jobs" : `${schema}_jobs`;
}

/** orchestratorJobsSchema of the connection's current schema, as SQL. */
export const ORCHESTRATOR_JOBS_SCHEMA_SQL =
  "CASE WHEN current_schema() = 'public' THEN 'opengeni_jobs' ELSE current_schema() || '_jobs' END";
