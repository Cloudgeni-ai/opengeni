import { assertOrganizationIntegrationAllowed, stableJson } from "@opengeni/contracts";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import * as schema from "../schema";
import { apiIntegrationRequiredApprovals } from "../api-integration-approvals";
import {
  assertCapabilityComponentVersionCanChange,
  lockCapabilityComponentIdentity,
} from "../capability-components";
import { connectionScopeKey } from "../connection-scopes";
import { type Database, setSubjectRlsContext, withRlsContext } from "../database";
import {
  IntegrationChangeRequiresAdminError,
  type IntegrationFacetBindingOwner,
  ensureIntegrationFacetDefinition,
  integrationBindingKey,
  integrationRuntimeKey,
  listIntegrationFacetBindingOwners,
  upsertIntegrationFacetBinding,
} from "../integration-bindings";
import { withOrganizationIntegrationPolicyFence } from "../organization-integration-policy";
import {
  applyLegacyApiApprovalChoices,
  migrateApiIntegrationFacetInstallations,
  resetChangedApiToolPreferences,
} from "./facet-migration";
import { installedFacetRows } from "./installed";
import {
  normalizedStrings,
  objectValue,
  storedRevision,
  stringArray,
  stringValue,
} from "./stored-revision";
import {
  ApiIntegrationConnectionReferenceError,
  type InstallApiIntegrationInput,
  type InstalledApiIntegration,
} from "./types";

export async function installApiIntegration(
  db: Database,
  input: InstallApiIntegrationInput,
): Promise<InstalledApiIntegration> {
  // Inputs here are server-resolved immutable previews, not deserialized client
  // provenance. Custom documents never gain curated permission by their URL.
  const snapshot = structuredClone(input);
  const key =
    snapshot.definitionProvenance === "curated"
      ? snapshot.definitionId
      : `custom:${snapshot.protocol}`;
  return withOrganizationIntegrationPolicyFence(db, snapshot, (tx, policy) => {
    // Re-checked under the policy fence: the organization may have reserved
    // turning integrations on for admins since the route checked.
    if (snapshot.memberCreate && policy.personalIntegrationSetup !== "members")
      throw new IntegrationChangeRequiresAdminError(
        "Your organization lets only admins turn on integrations",
      );
    return installApiIntegrationInScope(tx, snapshot, () =>
      assertOrganizationIntegrationAllowed(policy, key),
    );
  });
}

async function installApiIntegrationInScope(
  db: Database,
  input: InstallApiIntegrationInput,
  assertAcquisition: () => void,
): Promise<InstalledApiIntegration> {
  assertInstallInput(input);
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.subjectId);
      return await scopedDb.transaction(async (tx) => {
        const now = new Date();
        await lockCapabilityComponentIdentity(
          tx as unknown as Database,
          input.workspaceId,
          input.pluginKey,
        );
        const connection = input.connectionId
          ? await loadInstallConnection(tx as unknown as Database, input)
          : null;
        let [plugin] = await tx
          .select()
          .from(schema.capabilityPlugins)
          .where(
            and(
              eq(schema.capabilityPlugins.workspaceId, input.workspaceId),
              eq(schema.capabilityPlugins.pluginKey, input.pluginKey),
            ),
          )
          .for("update")
          .limit(1);
        if (!plugin) {
          [plugin] = await tx
            .insert(schema.capabilityPlugins)
            .values({
              pluginKey: input.pluginKey,
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              name: input.name,
              description: input.description ?? null,
              category: input.category ?? "integrations",
              tags: normalizedStrings(input.tags ?? ["integration", input.protocol], 64),
              provenance: "workspace",
            })
            .returning();
        } else if (plugin.accountId !== input.accountId) {
          throw new Error("API Integration plugin tenant mismatch");
        } else if (
          plugin.name !== input.name ||
          plugin.description !== (input.description ?? null) ||
          plugin.category !== (input.category ?? "integrations")
        ) {
          [plugin] = await tx
            .update(schema.capabilityPlugins)
            .set({
              name: input.name,
              description: input.description ?? null,
              category: input.category ?? "integrations",
              tags: normalizedStrings(input.tags ?? ["integration", input.protocol], 64),
              updatedAt: now,
            })
            .where(eq(schema.capabilityPlugins.id, plugin.id))
            .returning();
        }
        if (!plugin) throw new Error("Failed to create API Integration plugin");

        const manifest = {
          schemaVersion: 1,
          kind: "integration",
          capabilityId: input.capabilityId,
          serverId: input.serverId,
          protocol: input.protocol,
          definitionId: input.definitionId,
          definitionProvenance: input.definitionProvenance,
          provider: input.provider ?? null,
          providerDomain: input.providerDomain,
          baseUrl: input.baseUrl,
          sourceUrl: input.sourceUrl ?? null,
          revisionId: input.revision.id,
          contentSha256: input.revision.contentSha256,
          toolCount: input.revision.tools.length,
        };
        const manifestDigest = sha256(stableJson(manifest));
        let [pluginVersion] = await tx
          .select()
          .from(schema.capabilityPluginVersions)
          .where(
            and(
              eq(schema.capabilityPluginVersions.pluginId, plugin.id),
              eq(schema.capabilityPluginVersions.version, input.revision.id),
            ),
          )
          .for("update")
          .limit(1);
        if (pluginVersion && pluginVersion.manifestDigest !== manifestDigest) {
          throw new Error(
            `API Integration revision ${input.revision.id} conflicts with stored content`,
          );
        }
        if (!pluginVersion) {
          [pluginVersion] = await tx
            .insert(schema.capabilityPluginVersions)
            .values({
              pluginId: plugin.id,
              version: input.revision.id,
              manifestDigest,
              manifest,
              status: "published",
            })
            .returning();
        }
        if (!pluginVersion) throw new Error("Failed to create API Integration version");

        const integrationFacet = await ensureFacet(tx as unknown as Database, {
          pluginVersionId: pluginVersion.id,
          facetKey: "integration",
          kind: "integration",
        });
        const apiFacet = await ensureFacet(tx as unknown as Database, {
          pluginVersionId: pluginVersion.id,
          facetKey: "api",
          kind: "api",
        });
        await tx
          .insert(schema.capabilityIntegrationFacets)
          .values({
            facetId: integrationFacet.id,
            providerDomain: input.providerDomain,
            connectionKinds: connection ? [connection.kind] : [],
            ownership: input.ownership ?? (connection?.subjectId ? "subject" : "workspace"),
            requiredScopes: normalizedStrings(input.requiredScopes ?? [], 256),
            resourceSelection: "none",
          })
          .onConflictDoNothing();
        await tx
          .insert(schema.capabilityApiFacets)
          .values({
            facetId: apiFacet.id,
            protocol: input.protocol,
            baseUrl: input.baseUrl,
            specSourceUrl: input.sourceUrl ?? null,
            authScheme: input.authScheme ?? {},
            integrationFacetId: integrationFacet.id,
          })
          .onConflictDoNothing();
        await tx
          .insert(schema.integrationSpecRevisions)
          .values({
            apiFacetId: apiFacet.id,
            revision: 1,
            protocol: input.protocol,
            sourceUrl: input.sourceUrl ?? null,
            specDigest: input.revision.contentSha256,
            spec: input.revision as unknown as Record<string, unknown>,
            status: "active",
          })
          .onConflictDoNothing();
        await tx
          .insert(schema.integrationTools)
          .values(
            input.revision.tools.map((tool) => ({
              facetId: apiFacet.id,
              toolKey: tool.id,
              name: tool.name,
              description: tool.description || null,
              inputSchema: tool.inputSchema,
              outputSchema: tool.outputSchema ?? null,
              effect: tool.safety,
              active: !tool.deprecated,
            })),
          )
          .onConflictDoNothing();

        const owner: IntegrationFacetBindingOwner = input.owner ?? {
          kind: "direct",
          id: input.capabilityId,
          removable: true,
        };
        const instanceKey = integrationBindingKey(input.connectionId, input.instanceKey);
        const runtimeServerId = integrationRuntimeKey(input.serverId, instanceKey);
        const displayName =
          input.displayName?.trim() ||
          (instanceKey === "default" ? input.name : `${input.name} — connected account`);
        // Capture immutable definition identity before any ensure helper can
        // repair it. A repair/addition is acquisition, not unchanged replay.
        const previousDefinitions = await tx
          .select()
          .from(schema.integrationFacetDefinitions)
          .where(eq(schema.integrationFacetDefinitions.integrationFacetId, integrationFacet.id));
        const toolsFacet = await ensureIntegrationFacetDefinition(tx as unknown as Database, {
          integrationFacetId: integrationFacet.id,
          facetKey: "tools",
          kind: "tools",
          configSchema: {
            type: "object",
            properties: {
              allowedTools: { type: "array", items: { type: "string" } },
              requireApproval: { type: "array", items: { type: "string" } },
            },
            additionalProperties: false,
          },
          capabilities: { protocol: input.protocol, runtime: "mcp" },
        });
        const facetDefinitions = new Map<
          string,
          typeof schema.integrationFacetDefinitions.$inferSelect
        >([[toolsFacet.facetKey, toolsFacet]]);
        for (const definition of input.facetDefinitions ?? []) {
          const facet = await ensureIntegrationFacetDefinition(tx as unknown as Database, {
            integrationFacetId: integrationFacet.id,
            facetKey: definition.facetKey,
            kind: definition.kind,
            configSchema: { ...definition.configSchema },
            capabilities: { ...definition.capabilities },
          });
          facetDefinitions.set(facet.facetKey, facet);
        }

        let [pluginInstallation] = await tx
          .select()
          .from(schema.capabilityPluginInstallations)
          .where(
            and(
              eq(schema.capabilityPluginInstallations.workspaceId, input.workspaceId),
              eq(schema.capabilityPluginInstallations.pluginId, plugin.id),
            ),
          )
          .for("update")
          .limit(1);
        const existingPluginInstallation = pluginInstallation;
        // A member never moves the instances already set up to a new revision.
        if (
          input.memberCreate &&
          pluginInstallation?.status === "active" &&
          pluginInstallation.pluginVersionId !== pluginVersion.id
        )
          throw new IntegrationChangeRequiresAdminError();
        const oldFacetInstallations = pluginInstallation
          ? await installedFacetRows(tx as unknown as Database, pluginInstallation.id)
          : [];
        const oldApi = oldFacetInstallations.find((row) => row.kind === "api");
        const [previousSpec] = oldApi
          ? await tx
              .select({
                revision: schema.integrationSpecRevisions.spec,
                baseUrl: schema.capabilityApiFacets.baseUrl,
                authScheme: schema.capabilityApiFacets.authScheme,
              })
              .from(schema.integrationSpecRevisions)
              .innerJoin(
                schema.capabilityApiFacets,
                eq(schema.capabilityApiFacets.facetId, schema.integrationSpecRevisions.apiFacetId),
              )
              .where(
                and(
                  eq(schema.integrationSpecRevisions.apiFacetId, oldApi.facetId),
                  eq(schema.integrationSpecRevisions.status, "active"),
                ),
              )
              .limit(1)
          : [];
        const previousRevision = previousSpec ? storedRevision(previousSpec.revision) : null;
        const sameEndpoint =
          previousSpec?.baseUrl === input.baseUrl &&
          stableJson(previousSpec.authScheme) === stableJson(input.authScheme ?? {});
        let pluginInstallationGenerationAdvanced = false;
        if (pluginInstallation && pluginInstallation.pluginVersionId !== pluginVersion.id) {
          await assertCapabilityComponentVersionCanChange(tx as unknown as Database, {
            workspaceId: input.workspaceId,
            pluginKey: input.pluginKey,
            pluginInstallationId: pluginInstallation.id,
            owner: {
              kind: owner.kind,
              id: owner.id,
            },
          });
        }
        if (!pluginInstallation) {
          [pluginInstallation] = await tx
            .insert(schema.capabilityPluginInstallations)
            .values({
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              pluginId: plugin.id,
              pluginVersionId: pluginVersion.id,
              status: "active",
              installedBySubjectId: input.subjectId,
            })
            .returning();
        } else if (
          pluginInstallation.pluginVersionId !== pluginVersion.id ||
          pluginInstallation.status !== "active"
        ) {
          [pluginInstallation] = await tx
            .update(schema.capabilityPluginInstallations)
            .set({
              pluginVersionId: pluginVersion.id,
              status: "active",
              version: pluginInstallation.version + 1,
              installedBySubjectId: input.subjectId,
              installedAt: now,
              updatedAt: now,
            })
            .where(eq(schema.capabilityPluginInstallations.id, pluginInstallation.id))
            .returning();
          pluginInstallationGenerationAdvanced = true;
        }
        if (!pluginInstallation) throw new Error("Failed to create API Integration installation");

        const integrationFacetInstallationResult = await ensureFacetInstallation(
          tx as unknown as Database,
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            pluginInstallationId: pluginInstallation.id,
            facetId: integrationFacet.id,
            connectionId: null,
            config: {},
          },
        );
        const integrationFacetInstallation = integrationFacetInstallationResult.row;
        const selectedTools = selectedToolIds(input);
        const apiFacetInstallationResult = await ensureFacetInstallation(
          tx as unknown as Database,
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            pluginInstallationId: pluginInstallation.id,
            facetId: apiFacet.id,
            connectionId: null,
            config: {
              baseServerId: input.serverId,
            },
          },
        );
        const apiFacetInstallation = apiFacetInstallationResult.row;
        if (pluginInstallationGenerationAdvanced) {
          await migrateApiIntegrationFacetInstallations(tx as unknown as Database, {
            workspaceId: input.workspaceId,
            subjectId: input.subjectId,
            oldFacetInstallations,
            integrationFacetInstallationId: integrationFacetInstallation.id,
            apiFacetInstallationId: apiFacetInstallation.id,
            integrationFacetId: integrationFacet.id,
            facetDefinitions,
            excludedRuntimeKey: runtimeServerId,
            revision: input.revision,
            previousRevision,
            sameEndpoint,
            baseUrl: input.baseUrl,
          });
        }
        // This is the same advisory -> row prefix used by the binding upsert.
        // All preceding ensure writes are local to this transaction and roll
        // back if admission below denies a new acquisition.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`integration-binding:${input.workspaceId}:${runtimeServerId}`}, 0))`,
        );
        const [previousBinding] = await tx
          .select()
          .from(schema.integrationFacetBindings)
          .where(
            and(
              eq(schema.integrationFacetBindings.workspaceId, input.workspaceId),
              eq(schema.integrationFacetBindings.runtimeKey, runtimeServerId),
            ),
          )
          .for("update")
          .limit(1);
        const nextConfig = {
          baseServerId: input.serverId,
          allowedTools: selectedTools,
          requireApproval: apiIntegrationRequiredApprovals({
            revision: input.revision,
            previousRevision,
            selectedTools,
            previousConfig: previousBinding?.config ?? null,
            sameAuthority:
              sameEndpoint && previousBinding?.connectionId === (input.connectionId ?? null),
            ...(input.autoApprovedTools === undefined
              ? {}
              : { autoApprovedTools: [...autoApprovedToolIds(input, selectedTools)] }),
          }),
          connectionKind: connection?.kind ?? null,
          subjectScope: connection?.subjectId ? "subject" : connection ? "workspace" : "none",
        };
        const bindingOwners = previousBinding
          ? await listIntegrationFacetBindingOwners(tx as unknown as Database, previousBinding.id)
          : [];
        // A member never changes an instance that is already set up. The one
        // exception is the same plugin installation resuming its own install.
        if (
          input.memberCreate &&
          previousBinding?.status === "active" &&
          !(
            owner.kind === "plugin" &&
            bindingOwners.some(
              (candidate) => candidate.kind === owner.kind && candidate.id === owner.id,
            )
          )
        )
          throw new IntegrationChangeRequiresAdminError();
        const componentOwners = await tx
          .select()
          .from(schema.capabilityComponentOwners)
          .where(
            inArray(schema.capabilityComponentOwners.facetInstallationId, [
              integrationFacetInstallation.id,
              apiFacetInstallation.id,
            ]),
          );
        const [storedSpec] = await tx
          .select()
          .from(schema.integrationSpecRevisions)
          .where(
            and(
              eq(schema.integrationSpecRevisions.apiFacetId, apiFacet.id),
              eq(schema.integrationSpecRevisions.status, "active"),
            ),
          )
          .limit(1);
        const [storedAuthority] = await tx
          .select()
          .from(schema.capabilityIntegrationFacets)
          .where(eq(schema.capabilityIntegrationFacets.facetId, integrationFacet.id))
          .limit(1);
        const [storedApi] = await tx
          .select()
          .from(schema.capabilityApiFacets)
          .where(eq(schema.capabilityApiFacets.facetId, apiFacet.id))
          .limit(1);
        const sameOwner = (candidate: { kind: string; id: string; removable: boolean }) =>
          candidate.kind === owner.kind &&
          candidate.id === owner.id &&
          candidate.removable === owner.removable;
        const unchangedAuthority =
          existingPluginInstallation?.status === "active" &&
          existingPluginInstallation.pluginVersionId === pluginVersion.id &&
          !integrationFacetInstallationResult.changed &&
          !apiFacetInstallationResult.changed &&
          previousBinding?.status === "active" &&
          previousBinding.bindingKey === instanceKey &&
          previousBinding.integrationFacetInstallationId === integrationFacetInstallation.id &&
          previousBinding.facetDefinitionId === toolsFacet.id &&
          previousBinding.connectionId === (input.connectionId ?? null) &&
          isApiIntegrationPermissionReduction(previousBinding.config, nextConfig) &&
          bindingOwners.some(sameOwner) &&
          [integrationFacetInstallation.id, apiFacetInstallation.id].every((id) =>
            componentOwners.some(
              (candidate) =>
                candidate.facetInstallationId === id &&
                sameOwner({
                  kind: candidate.ownerKind,
                  id: candidate.ownerId,
                  removable: candidate.removable,
                }),
            ),
          ) &&
          stableJson(storedSpec?.spec) === stableJson(input.revision) &&
          storedApi?.protocol === input.protocol &&
          storedApi.baseUrl === input.baseUrl &&
          storedApi.specSourceUrl === (input.sourceUrl ?? null) &&
          storedAuthority?.providerDomain === input.providerDomain &&
          stableJson(storedApi?.authScheme) === stableJson(input.authScheme ?? {}) &&
          stableJson(storedAuthority?.requiredScopes) ===
            stableJson(normalizedStrings(input.requiredScopes ?? [], 256)) &&
          storedAuthority?.ownership ===
            (input.ownership ?? (connection?.subjectId ? "subject" : "workspace")) &&
          previousDefinitions.some(
            (definition) =>
              definition.id === toolsFacet.id &&
              definition.kind === toolsFacet.kind &&
              stableJson(definition.configSchema) === stableJson(toolsFacet.configSchema) &&
              stableJson(definition.capabilities) === stableJson(toolsFacet.capabilities),
          ) &&
          (input.facetDefinitions ?? []).every((definition) =>
            previousDefinitions.some(
              (old) =>
                old.facetKey === definition.facetKey &&
                old.kind === definition.kind &&
                stableJson(old.configSchema) === stableJson(definition.configSchema) &&
                stableJson(old.capabilities) === stableJson(definition.capabilities),
            ),
          );
        if (!unchangedAuthority) assertAcquisition();
        const bindingResult = await upsertIntegrationFacetBinding(tx as unknown as Database, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          integrationFacetInstallationId: integrationFacetInstallation.id,
          facetDefinitionId: toolsFacet.id,
          bindingKey: instanceKey,
          displayName,
          runtimeKey: runtimeServerId,
          connectionId: input.connectionId ?? null,
          config: nextConfig,
          createdBySubjectId: input.subjectId,
          owner,
          ...(input.expectedInstanceVersion !== undefined
            ? { expectedVersion: input.expectedInstanceVersion }
            : {}),
        });
        await resetChangedApiToolPreferences(tx as unknown as Database, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: input.subjectId,
          serverId: runtimeServerId,
          connectionId: input.connectionId ?? null,
          baseUrl: input.baseUrl,
          selectedTools,
          previousRevision,
          revision: input.revision,
          sameEndpoint,
        });
        if (input.autoApprovedTools !== undefined)
          await applyLegacyApiApprovalChoices(tx as unknown as Database, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId: input.subjectId,
            serverId: runtimeServerId,
            connectionId: input.connectionId ?? null,
            baseUrl: input.baseUrl,
            choices: input.revision.tools
              .filter((tool) => selectedTools.includes(tool.id) && tool.approvalMode === "ask")
              .map((tool) => ({
                toolName: tool.id,
                policy: input.autoApprovedTools!.includes(tool.id)
                  ? ("allow" as const)
                  : ("ask" as const),
              })),
          });
        if (
          existingPluginInstallation &&
          !pluginInstallationGenerationAdvanced &&
          (integrationFacetInstallationResult.changed ||
            apiFacetInstallationResult.changed ||
            bindingResult.changed)
        ) {
          [pluginInstallation] = await tx
            .update(schema.capabilityPluginInstallations)
            .set({
              version: pluginInstallation.version + 1,
              updatedAt: now,
            })
            .where(eq(schema.capabilityPluginInstallations.id, pluginInstallation.id))
            .returning();
          if (!pluginInstallation) {
            throw new Error("Failed to advance API Integration installation version");
          }
        }
        for (const facetInstallation of [integrationFacetInstallation, apiFacetInstallation]) {
          await tx
            .insert(schema.capabilityComponentOwners)
            .values({
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              facetInstallationId: facetInstallation.id,
              ownerKind: owner.kind,
              ownerId: owner.id,
              removable: owner.removable,
            })
            .onConflictDoNothing();
        }
        if (pluginInstallationGenerationAdvanced && oldFacetInstallations.length > 0) {
          await tx.delete(schema.capabilityFacetInstallations).where(
            inArray(
              schema.capabilityFacetInstallations.id,
              oldFacetInstallations.map((row) => row.id),
            ),
          );
        }

        return {
          capabilityId: input.capabilityId,
          pluginId: plugin.id,
          pluginVersionId: pluginVersion.id,
          integrationFacetId: integrationFacet.id,
          apiFacetId: apiFacet.id,
          pluginInstallationId: pluginInstallation.id,
          integrationFacetInstallationId: integrationFacetInstallation.id,
          apiFacetInstallationId: apiFacetInstallation.id,
          installationVersion: pluginInstallation.version,
          instanceId: bindingResult.row.id,
          instanceKey: bindingResult.row.bindingKey,
          displayName: bindingResult.row.displayName,
          instanceVersion: bindingResult.row.version,
          revisionId: input.revision.id,
          serverId: runtimeServerId,
          status: "installed",
        };
      });
    },
  );
}

async function loadInstallConnection(
  db: Database,
  input: InstallApiIntegrationInput,
): Promise<typeof schema.connections.$inferSelect> {
  const [connection] = await db
    .select()
    .from(schema.connections)
    .where(
      and(
        eq(schema.connections.workspaceId, input.workspaceId),
        eq(schema.connections.id, input.connectionId!),
      ),
    )
    .limit(1);
  if (!connection || connection.accountId !== input.accountId) {
    throw new ApiIntegrationConnectionReferenceError(
      "not_found",
      "API Integration connection was not found in this workspace",
    );
  }
  if (connection.subjectId && connection.subjectId !== input.subjectId) {
    // Do not reveal the existence or owner of a Connection the caller cannot use.
    throw new ApiIntegrationConnectionReferenceError(
      "not_found",
      "API Integration connection was not found in this workspace",
    );
  }
  if (connection.status !== "active") {
    throw new ApiIntegrationConnectionReferenceError(
      "inactive",
      "API Integration connection is not active",
    );
  }
  if (connection.providerDomain.toLowerCase() !== input.providerDomain.toLowerCase()) {
    throw new ApiIntegrationConnectionReferenceError(
      "provider_mismatch",
      "API Integration connection provider does not match the destination",
    );
  }
  assertConnectionKindMatchesAuth(input.authScheme, connection.kind);
  const grantedScopes = new Set(
    connection.grantedScopes.map((scope) => connectionScopeKey(connection.providerDomain, scope)),
  );
  const missing = normalizedStrings(input.requiredScopes ?? [], 256).filter(
    (scope) => !grantedScopes.has(connectionScopeKey(connection.providerDomain, scope)),
  );
  if (missing.length > 0) {
    throw new ApiIntegrationConnectionReferenceError(
      "scope_mismatch",
      "API Integration connection is missing required scopes",
    );
  }
  return connection;
}

function assertConnectionKindMatchesAuth(
  authScheme: Record<string, unknown> | undefined,
  connectionKind: string,
): void {
  const auth = objectValue(authScheme);
  const authKind = stringValue(auth.kind);
  if (authKind === undefined || authKind === "none") return;
  if (authKind === "oauth2") {
    if (connectionKind !== "oauth2") {
      throw new ApiIntegrationConnectionReferenceError(
        "kind_mismatch",
        "API Integration requires an OAuth Connection",
      );
    }
    return;
  }
  if (authKind === "api_key" || authKind === "http") {
    if (connectionKind !== "api_key") {
      throw new ApiIntegrationConnectionReferenceError(
        "kind_mismatch",
        "API Integration requires a credential Connection, not OAuth",
      );
    }
    return;
  }
  throw new Error("API Integration auth scheme is unsupported");
}

async function ensureFacet(
  db: Database,
  input: { pluginVersionId: string; facetKey: string; kind: "integration" | "api" },
): Promise<typeof schema.capabilityFacets.$inferSelect> {
  const [existing] = await db
    .select()
    .from(schema.capabilityFacets)
    .where(
      and(
        eq(schema.capabilityFacets.pluginVersionId, input.pluginVersionId),
        eq(schema.capabilityFacets.facetKey, input.facetKey),
      ),
    )
    .limit(1);
  if (existing) {
    if (existing.kind !== input.kind)
      throw new Error(`Capability facet ${input.facetKey} changed kind`);
    return existing;
  }
  const [created] = await db
    .insert(schema.capabilityFacets)
    .values({
      pluginVersionId: input.pluginVersionId,
      facetKey: input.facetKey,
      kind: input.kind,
      activationMode: "workspace_managed",
      required: true,
    })
    .returning();
  if (!created) throw new Error(`Failed to create capability facet ${input.facetKey}`);
  return created;
}

async function ensureFacetInstallation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    pluginInstallationId: string;
    facetId: string;
    connectionId: string | null;
    config: Record<string, unknown>;
  },
): Promise<{ row: typeof schema.capabilityFacetInstallations.$inferSelect; changed: boolean }> {
  const [existing] = await db
    .select()
    .from(schema.capabilityFacetInstallations)
    .where(
      and(
        eq(schema.capabilityFacetInstallations.pluginInstallationId, input.pluginInstallationId),
        eq(schema.capabilityFacetInstallations.facetId, input.facetId),
      ),
    )
    .limit(1);
  if (!existing) {
    const [created] = await db
      .insert(schema.capabilityFacetInstallations)
      .values({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        pluginInstallationId: input.pluginInstallationId,
        facetId: input.facetId,
        connectionId: input.connectionId,
        status: "active",
        config: input.config,
      })
      .returning();
    if (!created) throw new Error("Failed to create capability facet installation");
    return { row: created, changed: true };
  }
  if (
    existing.connectionId === input.connectionId &&
    stableJson(existing.config) === stableJson(input.config) &&
    existing.status === "active"
  ) {
    return { row: existing, changed: false };
  }
  const [updated] = await db
    .update(schema.capabilityFacetInstallations)
    .set({
      connectionId: input.connectionId,
      status: "active",
      config: input.config,
      version: existing.version + 1,
      attentionCode: null,
      updatedAt: new Date(),
    })
    .where(eq(schema.capabilityFacetInstallations.id, existing.id))
    .returning();
  if (!updated) throw new Error("Failed to update capability facet installation");
  return { row: updated, changed: true };
}

function assertInstallInput(input: InstallApiIntegrationInput): void {
  if (input.revision.protocol !== input.protocol)
    throw new Error("API Integration protocol mismatch");
  if (!input.definitionId.trim() || input.revision.definitionId !== input.definitionId) {
    throw new Error("API Integration Definition identity mismatch");
  }
  if (
    input.revision.contentSha256.length !== 64 ||
    !/^[0-9a-f]+$/.test(input.revision.contentSha256)
  ) {
    throw new Error("API Integration revision digest is invalid");
  }
  if (input.revision.tools.length === 0 || input.revision.tools.length > 2_000) {
    throw new Error("API Integration revision must expose 1-2000 tools");
  }
  if (new Set(input.revision.tools.map((tool) => tool.id)).size !== input.revision.tools.length) {
    throw new Error("API Integration revision has duplicate tool ids");
  }
  const facetDefinitions = input.facetDefinitions ?? [];
  if (facetDefinitions.length > 128) {
    throw new Error("API Integration exposes too many facet definitions");
  }
  if (new Set(facetDefinitions.map((facet) => facet.facetKey)).size !== facetDefinitions.length) {
    throw new Error("API Integration has duplicate facet keys");
  }
  const base = new URL(input.baseUrl);
  if (base.protocol !== "https:" || base.username || base.password || base.hash) {
    throw new Error("API Integration baseUrl must be a credential-free HTTPS URL");
  }
  if (
    base.hostname !== input.providerDomain &&
    !base.hostname.endsWith(`.${input.providerDomain}`)
  ) {
    throw new Error("API Integration providerDomain does not match baseUrl");
  }
  const authKind = objectValue(input.authScheme).kind;
  if (authKind !== undefined && authKind !== "none" && !input.connectionId) {
    throw new Error("Authenticated API Integrations require a Connection");
  }
}

function selectedToolIds(input: InstallApiIntegrationInput): string[] {
  const available = new Set(input.revision.tools.map((tool) => tool.id));
  const selected =
    input.allowedTools === undefined
      ? [...available]
      : normalizedStrings(input.allowedTools, 2_000);
  if (selected.some((tool) => !available.has(tool))) {
    throw new Error("API Integration selected an unknown tool");
  }
  return selected;
}

function autoApprovedToolIds(
  input: InstallApiIntegrationInput,
  selectedTools: readonly string[],
): Set<string> {
  const requested = normalizedStrings(input.autoApprovedTools ?? [], 2_000);
  if (requested.some((tool) => !selectedTools.includes(tool))) {
    throw new Error("API Integration auto-approved a tool that is not selected");
  }
  return new Set(requested);
}

function isApiIntegrationPermissionReduction(
  previous: Record<string, unknown>,
  next: Record<string, unknown>,
): boolean {
  const {
    allowedTools: previousTools,
    requireApproval: previousApproval,
    ...previousIdentity
  } = previous;
  const { allowedTools: nextTools, requireApproval: nextApproval, ...nextIdentity } = next;
  const before = stringArray(previousTools);
  const after = stringArray(nextTools);
  const requiredBefore = stringArray(previousApproval);
  const requiredAfter = stringArray(nextApproval);
  return (
    before !== undefined &&
    after !== undefined &&
    requiredAfter !== undefined &&
    (previousApproval === true || requiredBefore !== undefined) &&
    stableJson(previousIdentity) === stableJson(nextIdentity) &&
    after.every(
      (tool) =>
        before.includes(tool) &&
        (!(previousApproval === true || requiredBefore?.includes(tool)) ||
          requiredAfter.includes(tool)),
    )
  );
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
