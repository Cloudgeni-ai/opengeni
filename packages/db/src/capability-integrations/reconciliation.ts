import type { IntegrationSourceInput } from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import { integrationBindingKey, listIntegrationFacetBindingOwners } from "../integration-bindings";
import { listOwnApiIntegrationsInRlsContext } from "./installed";
import type { ApiIntegrationRuntime } from "./types";
import { recordOrEmpty, nonEmptyText } from "@opengeni/contracts/values";

/** No discovery or new authority: recover only an exact, currently visible and
 * directly owned installed source. The installer must still lock and recheck
 * the snapshot before committing; this read is not installation admission.
 */
export async function getApiIntegrationReconciliationSnapshot(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    source: IntegrationSourceInput;
    connectionId?: string;
    instanceKey?: string;
    expectedRevisionId: string;
    expectedContentSha256: string;
    allowedTools?: string[];
  },
): Promise<{
  runtime: ApiIntegrationRuntime;
  baseServerId: string;
  name: string;
  provider: string | null;
  requiredScopes: string[];
} | null> {
  return withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const instanceKey = integrationBindingKey(input.connectionId, input.instanceKey);
    // Only this workspace's own installations can be reconciled: the
    // organization's API integrations are never a stored installation here.
    const candidates = (
      await listOwnApiIntegrationsInRlsContext(tx, input.workspaceId, input.subjectId)
    ).filter((runtime) => {
      if (
        runtime.instanceKey !== instanceKey ||
        (runtime.connectionRef?.connectionId ?? null) !== (input.connectionId ?? null) ||
        runtime.revision.id !== input.expectedRevisionId ||
        runtime.revision.contentSha256 !== input.expectedContentSha256 ||
        !(input.allowedTools ?? runtime.revision.tools.map((tool) => tool.id)).every((tool) =>
          runtime.allowedTools.includes(tool),
        )
      )
        return false;
      const source = input.source;
      if (source.kind === "definition")
        return (
          runtime.definitionProvenance === "curated" && runtime.definitionId === source.definitionId
        );
      if (runtime.definitionProvenance !== "workspace") return false;
      // No stored-preview recovery for inline documents: they carry their
      // full content in the request, so ordinary resolution always applies.
      if (source.kind === "openapi_document") return false;
      if (source.kind === "graphql")
        return runtime.protocol === "graphql" && source.endpoint === runtime.sourceUrl;
      return (
        (source.kind === "auto" || runtime.protocol === "openapi") &&
        source.url === runtime.sourceUrl &&
        (source.baseUrl === undefined || source.baseUrl === runtime.baseUrl)
      );
    });
    if (candidates.length !== 1) return null;
    const runtime = candidates[0]!;
    const owners = await listIntegrationFacetBindingOwners(tx, runtime.instanceId);
    if (
      !owners.some(
        (owner) => owner.kind === "direct" && owner.id === runtime.capabilityId && owner.removable,
      )
    )
      return null;
    const [stored] = await tx
      .select({
        manifest: schema.capabilityPluginVersions.manifest,
        name: schema.capabilityPlugins.name,
        requiredScopes: schema.capabilityIntegrationFacets.requiredScopes,
      })
      .from(schema.capabilityPluginInstallations)
      .innerJoin(
        schema.capabilityPlugins,
        eq(schema.capabilityPlugins.id, schema.capabilityPluginInstallations.pluginId),
      )
      .innerJoin(
        schema.capabilityPluginVersions,
        eq(
          schema.capabilityPluginVersions.id,
          schema.capabilityPluginInstallations.pluginVersionId,
        ),
      )
      .innerJoin(
        schema.integrationFacetBindings,
        eq(schema.integrationFacetBindings.id, runtime.instanceId),
      )
      .innerJoin(
        schema.integrationFacetDefinitions,
        eq(
          schema.integrationFacetDefinitions.id,
          schema.integrationFacetBindings.facetDefinitionId,
        ),
      )
      .innerJoin(
        schema.capabilityIntegrationFacets,
        eq(
          schema.capabilityIntegrationFacets.facetId,
          schema.integrationFacetDefinitions.integrationFacetId,
        ),
      )
      .where(
        and(
          eq(schema.capabilityPluginInstallations.id, runtime.pluginInstallationId),
          eq(schema.capabilityPluginInstallations.accountId, input.accountId),
          eq(schema.capabilityPluginInstallations.workspaceId, input.workspaceId),
          eq(schema.capabilityPluginInstallations.status, "active"),
        ),
      )
      .limit(1);
    const manifest = recordOrEmpty(stored?.manifest);
    const baseServerId = nonEmptyText(manifest.serverId);
    if (
      !stored ||
      !baseServerId ||
      manifest.revisionId !== runtime.revision.id ||
      manifest.contentSha256 !== runtime.revision.contentSha256 ||
      manifest.capabilityId !== runtime.capabilityId
    )
      return null;
    return {
      runtime,
      baseServerId,
      name: stored.name,
      provider: nonEmptyText(manifest.provider) ?? null,
      requiredScopes: stored.requiredScopes,
    };
  });
}
