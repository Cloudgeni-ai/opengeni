import type postgres from "postgres";
import { runtimeTableGrants } from "./tables";
import { usageAndTenancyGrants } from "./usage-and-tenancy";
import { knowledgeAndLearningGrants } from "./knowledge-and-learning";
import { peopleAndOrganizationGrants } from "./people-and-organizations";
import { sessionVisibilityGrants, sessionCreationGrants } from "./sessions";
import { billingSwitchGrants } from "./billing-switches";
import { personalResourceGrants } from "./personal-resources";
import { machineAndScheduleGrants } from "./machines-and-schedules";
import {
  privateRoutineGrants,
  privateTableGrants,
  privateCapabilityGrants,
  settingsAndCleanupGrants,
} from "./private-schema";
import { artifactWorkerGrants } from "./artifact-workers";
import { jobQueueGrants } from "./job-queue";
import { triggerFunctionRevocations } from "./trigger-functions";
import { declaredAccessGrants } from "./declared-access";
import { type AppRoleTarget, literal } from "./sql-text";

/**
 * Grant the app role table DML in the Opengeni data schema + EXECUTE on the
 * `opengeni_private` helper functions. Schema-parameterized (Step I): standalone
 * passes `public`; embedded passes the dedicated schema. The grants are guarded
 * on schema existence so provisioning before migrate is a safe no-op. CONNECT
 * on the current database is granted explicitly rather than inherited from
 * PUBLIC, which a hardened host may have revoked.
 *
 * The parts run in this order in one statement, so a later revoke wins over an
 * earlier grant. Each part is the plain SQL text of one subject. What the
 * migrations declare comes last: it also covers tables no list here names.
 */
export async function grantAppRoleIfSchemaExists(
  sql: postgres.Sql,
  role: string,
  schema: string,
): Promise<void> {
  const target: AppRoleTarget = { role, schema };
  await sql.unsafe(
    [
      `
DO $$
DECLARE
  owner_role text := current_user;
  runtime_table text;
  cutover_pair text[];
  cutover_committed boolean;
  routine_signature text;
BEGIN
  EXECUTE format('REVOKE CREATE ON DATABASE %I FROM %I', current_database(), ${literal(role)});
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = ${literal(schema)}) THEN
`,
      runtimeTableGrants(target),
      usageAndTenancyGrants(target),
      knowledgeAndLearningGrants(target),
      peopleAndOrganizationGrants(target),
      sessionVisibilityGrants(target),
      billingSwitchGrants(target),
      sessionCreationGrants(target),
      personalResourceGrants(target),
      machineAndScheduleGrants(target),
      privateRoutineGrants(target),
      privateTableGrants(target),
      privateCapabilityGrants(target),
      artifactWorkerGrants(target),
      settingsAndCleanupGrants(target),
      jobQueueGrants(target),
      `\
  END IF;
`,
      triggerFunctionRevocations(target),
      declaredAccessGrants(target),
      `\
END $$;
`,
    ].join(""),
  );
}
