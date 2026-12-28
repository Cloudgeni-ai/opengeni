import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";

type IntegrationInstanceContext = {
  instanceId: string;
  instanceVersion: number;
  displayName: string;
  pluginInstallationId: string;
  installationVersion: number;
  /** Who added this instance; a member removes only their own. */
  createdBySubjectId: string;
};

export async function integrationInstanceContext(
  db: Database,
  workspaceId: string,
  subjectId: string,
  capabilityId: string,
  instanceKey: string,
  lock = false,
): Promise<IntegrationInstanceContext | null> {
  let query = db
    .select({
      instanceId: schema.integrationFacetBindings.id,
      instanceVersion: schema.integrationFacetBindings.version,
      displayName: schema.integrationFacetBindings.displayName,
      pluginInstallationId: schema.capabilityPluginInstallations.id,
      installationVersion: schema.capabilityPluginInstallations.version,
      createdBySubjectId: schema.integrationFacetBindings.createdBySubjectId,
    })
    .from(schema.integrationFacetBindings)
    .innerJoin(
      schema.integrationFacetDefinitions,
      eq(schema.integrationFacetDefinitions.id, schema.integrationFacetBindings.facetDefinitionId),
    )
    .innerJoin(
      schema.capabilityFacetInstallations,
      eq(
        schema.capabilityFacetInstallations.id,
        schema.integrationFacetBindings.integrationFacetInstallationId,
      ),
    )
    .innerJoin(
      schema.capabilityPluginInstallations,
      eq(
        schema.capabilityPluginInstallations.id,
        schema.capabilityFacetInstallations.pluginInstallationId,
      ),
    )
    .innerJoin(
      schema.capabilityPluginVersions,
      eq(schema.capabilityPluginVersions.id, schema.capabilityPluginInstallations.pluginVersionId),
    )
    .where(
      and(
        eq(schema.integrationFacetBindings.workspaceId, workspaceId),
        eq(schema.integrationFacetBindings.bindingKey, instanceKey),
        eq(schema.integrationFacetDefinitions.kind, "tools"),
        sql`${schema.capabilityPluginVersions.manifest} ->> 'capabilityId' = ${capabilityId}`,
        sql`(
          ${schema.integrationFacetBindings.connectionId} is null
          or exists (
            select 1 from ${schema.connections} connection
            where connection.id = ${schema.integrationFacetBindings.connectionId}
              and (connection.subject_id is null or connection.subject_id = ${subjectId})
          )
        )`,
      ),
    )
    .limit(2);
  if (lock) query = query.for("update") as typeof query;
  const rows = await query;
  if (rows.length === 0) return null;
  if (rows.length !== 1) throw new Error(`API Integration ${capabilityId} instance is ambiguous`);
  return rows[0]!;
}
