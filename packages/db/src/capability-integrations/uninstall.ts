import { and, asc, eq, ne, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { effectiveCapabilityOwnerSql } from "../capability-components";
import {
  type Database,
  setSubjectRlsContext,
  withRlsContext,
  withWorkspaceSubjectRls,
} from "../database";
import {
  IntegrationChangeRequiresAdminError,
  type IntegrationFacetBindingOwner,
  integrationDefinitionHasBindingOwner,
  listIntegrationFacetBindingOwners,
  removeIntegrationFacetBindingOwner,
} from "../integration-bindings";
import { integrationInstanceContext } from "./instances";
import {
  ApiIntegrationInstallationVersionConflictError,
  type ApiIntegrationOwner,
  type ApiIntegrationUninstallPreview,
  type UninstallApiIntegrationResult,
} from "./types";

export async function getApiIntegrationUninstallPreview(
  db: Database,
  workspaceId: string,
  subjectId: string,
  capabilityId: string,
  instanceKey: string,
): Promise<ApiIntegrationUninstallPreview> {
  return await withWorkspaceSubjectRls(db, workspaceId, subjectId, async (scopedDb) => {
    const context = await integrationInstanceContext(
      scopedDb,
      workspaceId,
      subjectId,
      capabilityId,
      instanceKey,
    );
    if (!context) {
      return {
        capabilityId,
        instanceKey,
        displayName: null,
        installed: false,
        installationVersion: null,
        instanceVersion: null,
        directOwner: null,
        remainingOwners: [],
        removesRuntimeIntegration: false,
        removesDefinition: false,
      };
    }
    const owners = await listIntegrationFacetBindingOwners(scopedDb, context.instanceId);
    const directOwner = owners.find(
      (owner) => owner.kind === "direct" && owner.id === capabilityId,
    );
    const remainingOwners = owners.filter(
      (owner) => !(owner.kind === "direct" && owner.id === capabilityId),
    );
    const definitionOwners = await integrationOwners(scopedDb, context.pluginInstallationId);
    const remainingDefinitionOwners = definitionOwners.filter(
      (owner) => !(owner.kind === "direct" && owner.id === capabilityId),
    );
    const hasOtherDirectInstance = await integrationDefinitionHasOtherBindingOwner(scopedDb, {
      workspaceId,
      pluginInstallationId: context.pluginInstallationId,
      excludedBindingId: context.instanceId,
      owner: { kind: "direct", id: capabilityId },
    });
    return {
      capabilityId,
      instanceKey,
      displayName: context.displayName,
      installed: true,
      installationVersion: context.installationVersion,
      instanceVersion: context.instanceVersion,
      directOwner: directOwner ?? null,
      remainingOwners,
      removesRuntimeIntegration: remainingOwners.length === 0,
      removesDefinition:
        remainingOwners.length === 0 &&
        !hasOtherDirectInstance &&
        remainingDefinitionOwners.length === 0,
    };
  });
}

export async function uninstallApiIntegration(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    capabilityId: string;
    instanceKey: string;
    expectedInstallationVersion: number;
    expectedInstanceVersion: number;
    /**
     * A member's removal: only an instance this subject added. One an admin
     * or another person added throws {@link IntegrationChangeRequiresAdminError}.
     */
    memberRemoval?: boolean;
  },
): Promise<UninstallApiIntegrationResult> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.subjectId);
      return await scopedDb.transaction(async (tx) => {
        const context = await integrationInstanceContext(
          tx as unknown as Database,
          input.workspaceId,
          input.subjectId,
          input.capabilityId,
          input.instanceKey,
          true,
        );
        if (!context) {
          return {
            capabilityId: input.capabilityId,
            instanceKey: input.instanceKey,
            status: "not_installed",
            remainingOwners: [],
            definitionStatus: "retained",
          };
        }
        if (input.memberRemoval && context.createdBySubjectId !== input.subjectId)
          throw new IntegrationChangeRequiresAdminError(
            "Only an admin can remove an account someone else added.",
          );
        if (context.installationVersion !== input.expectedInstallationVersion) {
          throw new ApiIntegrationInstallationVersionConflictError(
            input.capabilityId,
            input.expectedInstallationVersion,
            context.installationVersion,
          );
        }
        const bindingOwners = await listIntegrationFacetBindingOwners(
          tx as unknown as Database,
          context.instanceId,
        );
        if (
          !bindingOwners.some((owner) => owner.kind === "direct" && owner.id === input.capabilityId)
        ) {
          return {
            capabilityId: input.capabilityId,
            instanceKey: input.instanceKey,
            status: "not_installed",
            remainingOwners: bindingOwners,
            definitionStatus: "retained",
          };
        }
        const removed = await removeIntegrationFacetBindingOwner(tx as unknown as Database, {
          workspaceId: input.workspaceId,
          bindingId: context.instanceId,
          owner: { kind: "direct", id: input.capabilityId },
          expectedVersion: input.expectedInstanceVersion,
        });
        const hasAnotherDirectInstance = await integrationDefinitionHasBindingOwner(
          tx as unknown as Database,
          {
            workspaceId: input.workspaceId,
            pluginInstallationId: context.pluginInstallationId,
            owner: { kind: "direct", id: input.capabilityId },
          },
        );
        if (!hasAnotherDirectInstance) {
          await tx.delete(schema.capabilityComponentOwners).where(
            and(
              eq(schema.capabilityComponentOwners.workspaceId, input.workspaceId),
              eq(schema.capabilityComponentOwners.ownerKind, "direct"),
              eq(schema.capabilityComponentOwners.ownerId, input.capabilityId),
              sql`${schema.capabilityComponentOwners.facetInstallationId} in (
                  select id from ${schema.capabilityFacetInstallations}
                  where plugin_installation_id = ${context.pluginInstallationId}
                )`,
            ),
          );
        }
        const remainingDefinitionOwners = await integrationOwners(
          tx as unknown as Database,
          context.pluginInstallationId,
        );
        const now = new Date();
        if (remainingDefinitionOwners.length > 0 || hasAnotherDirectInstance) {
          await tx
            .update(schema.capabilityPluginInstallations)
            .set({ version: context.installationVersion + 1, updatedAt: now })
            .where(eq(schema.capabilityPluginInstallations.id, context.pluginInstallationId));
          return {
            capabilityId: input.capabilityId,
            instanceKey: input.instanceKey,
            status: removed.remainingOwners.length > 0 ? "retained_by_other_owners" : "uninstalled",
            remainingOwners: removed.remainingOwners,
            definitionStatus: "retained",
          };
        }
        await tx
          .delete(schema.capabilityFacetInstallations)
          .where(
            eq(
              schema.capabilityFacetInstallations.pluginInstallationId,
              context.pluginInstallationId,
            ),
          );
        await tx
          .update(schema.capabilityPluginInstallations)
          .set({
            status: "disabled",
            version: context.installationVersion + 1,
            updatedAt: now,
          })
          .where(eq(schema.capabilityPluginInstallations.id, context.pluginInstallationId));
        return {
          capabilityId: input.capabilityId,
          instanceKey: input.instanceKey,
          status: removed.remainingOwners.length > 0 ? "retained_by_other_owners" : "uninstalled",
          remainingOwners: removed.remainingOwners,
          definitionStatus: "disabled",
        };
      });
    },
  );
}

async function integrationDefinitionHasOtherBindingOwner(
  db: Database,
  input: {
    workspaceId: string;
    pluginInstallationId: string;
    excludedBindingId: string;
    owner: Pick<IntegrationFacetBindingOwner, "kind" | "id">;
  },
): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.integrationFacetBindingOwners.id })
    .from(schema.integrationFacetBindingOwners)
    .innerJoin(
      schema.integrationFacetBindings,
      eq(schema.integrationFacetBindings.id, schema.integrationFacetBindingOwners.bindingId),
    )
    .innerJoin(
      schema.capabilityFacetInstallations,
      eq(
        schema.capabilityFacetInstallations.id,
        schema.integrationFacetBindings.integrationFacetInstallationId,
      ),
    )
    .where(
      and(
        eq(schema.integrationFacetBindingOwners.workspaceId, input.workspaceId),
        eq(schema.integrationFacetBindingOwners.ownerKind, input.owner.kind),
        eq(schema.integrationFacetBindingOwners.ownerId, input.owner.id),
        ne(schema.integrationFacetBindingOwners.bindingId, input.excludedBindingId),
        eq(schema.capabilityFacetInstallations.pluginInstallationId, input.pluginInstallationId),
        or(
          eq(schema.integrationFacetBindings.status, "active"),
          eq(schema.integrationFacetBindings.status, "needs_attention"),
          eq(schema.integrationFacetBindings.status, "paused"),
        ),
      ),
    )
    .limit(1);
  return Boolean(row);
}

async function integrationOwners(
  db: Database,
  pluginInstallationId: string,
): Promise<ApiIntegrationOwner[]> {
  const rows = await db
    .select({
      kind: schema.capabilityComponentOwners.ownerKind,
      id: schema.capabilityComponentOwners.ownerId,
      removable: schema.capabilityComponentOwners.removable,
    })
    .from(schema.capabilityComponentOwners)
    .innerJoin(
      schema.capabilityFacetInstallations,
      eq(
        schema.capabilityFacetInstallations.id,
        schema.capabilityComponentOwners.facetInstallationId,
      ),
    )
    .where(
      and(
        eq(schema.capabilityFacetInstallations.pluginInstallationId, pluginInstallationId),
        effectiveCapabilityOwnerSql(
          schema.capabilityComponentOwners.ownerKind,
          schema.capabilityComponentOwners.ownerId,
        ),
      ),
    )
    .orderBy(
      asc(schema.capabilityComponentOwners.ownerKind),
      asc(schema.capabilityComponentOwners.ownerId),
    );
  const owners = new Map<string, ApiIntegrationOwner>();
  for (const row of rows) {
    if (row.kind !== "direct" && row.kind !== "plugin" && row.kind !== "migration") {
      throw new Error(`Unknown API Integration owner kind: ${row.kind}`);
    }
    const key = `${row.kind}\0${row.id}`;
    const existing = owners.get(key);
    owners.set(key, {
      kind: row.kind,
      id: row.id,
      removable: (existing?.removable ?? true) && row.removable,
    });
  }
  return [...owners.values()];
}
