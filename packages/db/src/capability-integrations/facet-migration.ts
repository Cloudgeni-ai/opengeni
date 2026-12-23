import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import * as schema from "../schema";
import {
  apiIntegrationRequiredApprovals,
  apiIntegrationToolMeaningUnchanged,
} from "../api-integration-approvals";
import {
  connectorActionPolicyDecision,
  resolveConnectorActionPolicy,
} from "../connector-action-policy";
import type { Database } from "../database";
import type { InstalledFacetRow } from "./installed";
import { stringArray } from "./stored-revision";
import type { StoredApiIntegrationRevision } from "./types";
import { recordOrEmpty } from "@opengeni/contracts/values";

/** Compatibility input adapter: legacy exemptions write ordinary preferences. */
export async function applyLegacyApiApprovalChoices(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    serverId: string;
    connectionId: string | null;
    baseUrl: string;
    choices: Array<{ toolName: string; policy: "allow" | "ask" }>;
  },
) {
  if (!input.choices.length) return;
  const connectionId =
    input.connectionId ??
    `session-mcp:${input.serverId}:${createHash("sha256").update(input.baseUrl, "utf8").digest("hex")}`;
  await db.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`connector-tool-permissions:${input.workspaceId}`}, 0))`,
  );
  const existing = await db
    .select()
    .from(schema.connectorActionPolicies)
    .where(eq(schema.connectorActionPolicies.workspaceId, input.workspaceId));
  const choices = input.choices.filter(
    ({ toolName, policy }) =>
      !existing.some(
        (row) =>
          row.connectionId === connectionId &&
          row.serverId === input.serverId &&
          row.toolName === toolName &&
          row.actionName === "*" &&
          row.policy === policy,
      ),
  );
  const names = input.choices.map((choice) => choice.toolName);
  const removedExceptions = await db
    .delete(schema.connectorActionPolicies)
    .where(
      and(
        eq(schema.connectorActionPolicies.workspaceId, input.workspaceId),
        eq(schema.connectorActionPolicies.connectionId, connectionId),
        eq(schema.connectorActionPolicies.serverId, input.serverId),
        inArray(schema.connectorActionPolicies.toolName, names),
        ne(schema.connectorActionPolicies.actionName, "*"),
      ),
    )
    .returning({
      toolName: schema.connectorActionPolicies.toolName,
      actionName: schema.connectorActionPolicies.actionName,
    });
  const added = choices.filter(
    ({ toolName }) =>
      !existing.some(
        (row) =>
          row.connectionId === connectionId &&
          row.serverId === input.serverId &&
          row.toolName === toolName &&
          row.actionName === "*",
      ),
  );
  if (existing.length - removedExceptions.length + added.length > 2048)
    throw new Error("The workspace tool permission limit has been reached");
  if (!choices.length && !removedExceptions.length) return;
  if (choices.length)
    await db
      .insert(schema.connectorActionPolicies)
      .values(
        choices.map(({ toolName, policy }) => ({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          connectionId,
          serverId: input.serverId,
          toolName,
          actionName: "*",
          policy,
          createdBySubjectId: input.subjectId,
          updatedBySubjectId: input.subjectId,
        })),
      )
      .onConflictDoUpdate({
        target: [
          schema.connectorActionPolicies.workspaceId,
          schema.connectorActionPolicies.connectionId,
          schema.connectorActionPolicies.serverId,
          schema.connectorActionPolicies.toolName,
          schema.connectorActionPolicies.actionName,
        ],
        set: {
          policy: sql`excluded.policy`,
          version: sql`${schema.connectorActionPolicies.version} + 1`,
          updatedBySubjectId: input.subjectId,
          updatedAt: new Date(),
        },
      });
  await db.insert(schema.auditEvents).values({
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
    action: "connector.action.preferences_changed",
    targetType: "connector_action_policy",
    targetId: connectionId,
    metadata: {
      source: "api_install_compatibility",
      serverId: input.serverId,
      choices,
      removedExceptions,
    },
  });
}

/** A changed operation must not silently reuse Allow granted to its former
 * meaning. The resulting Ask is an ordinary editable preference, never a floor. */
export async function resetChangedApiToolPreferences(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    serverId: string;
    connectionId: string | null;
    baseUrl: string;
    selectedTools: readonly string[];
    previousRevision: StoredApiIntegrationRevision | null;
    revision: StoredApiIntegrationRevision;
    sameEndpoint: boolean;
  },
) {
  const changed = input.selectedTools.filter(
    (id) =>
      !input.sameEndpoint ||
      !apiIntegrationToolMeaningUnchanged(input.previousRevision, input.revision, id),
  );
  if (!changed.length) return;
  const connectionId =
    input.connectionId ??
    `session-mcp:${input.serverId}:${createHash("sha256").update(input.baseUrl, "utf8").digest("hex")}`;
  await db.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`connector-tool-permissions:${input.workspaceId}`}, 0))`,
  );
  const all = await db
    .select()
    .from(schema.connectorActionPolicies)
    .where(eq(schema.connectorActionPolicies.workspaceId, input.workspaceId));
  const policies = all.filter((row) => row.connectionId === connectionId);
  let count = all.length;
  for (const toolName of changed) {
    const actions = new Set([
      toolName,
      ...policies
        .filter(
          (row) =>
            (row.serverId === input.serverId || row.serverId === "*") &&
            (row.toolName === toolName || row.toolName === "*") &&
            row.actionName !== "*",
        )
        .map((row) => row.actionName),
    ]);
    for (const action of actions) {
      const resolved = resolveConnectorActionPolicy(policies, {
        connectionId,
        serverId: input.serverId,
        toolName,
        actionName: action,
      });
      if (!resolved.managed || connectorActionPolicyDecision(resolved) !== "allow") continue;
      const actionName = action === toolName && resolved.entry?.actionName === "*" ? "*" : action;
      const existing = policies.find(
        (row) =>
          row.serverId === input.serverId &&
          row.toolName === toolName &&
          row.actionName === actionName,
      );
      if (!existing && ++count > 2048)
        throw new Error("The workspace tool permission limit has been reached");
      const [updated] = await db
        .insert(schema.connectorActionPolicies)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          connectionId,
          serverId: input.serverId,
          toolName,
          actionName,
          policy: "ask",
          createdBySubjectId: input.subjectId,
          updatedBySubjectId: input.subjectId,
        })
        .onConflictDoUpdate({
          target: [
            schema.connectorActionPolicies.workspaceId,
            schema.connectorActionPolicies.connectionId,
            schema.connectorActionPolicies.serverId,
            schema.connectorActionPolicies.toolName,
            schema.connectorActionPolicies.actionName,
          ],
          set: {
            policy: "ask",
            version: sql`${schema.connectorActionPolicies.version} + 1`,
            updatedBySubjectId: input.subjectId,
            updatedAt: new Date(),
          },
        })
        .returning();
      if (updated)
        await db.insert(schema.auditEvents).values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: input.subjectId,
          action: "connector.action.policy_reset",
          targetType: "connector_action_policy",
          targetId: updated.id,
          metadata: { reason: "operation_changed", policy: "ask", version: updated.version },
        });
    }
  }
}

export async function migrateApiIntegrationFacetInstallations(
  db: Database,
  input: {
    workspaceId: string;
    subjectId: string;
    oldFacetInstallations: InstalledFacetRow[];
    integrationFacetInstallationId: string;
    apiFacetInstallationId: string;
    /** The target revision's integration facet, which owns its facet definitions. */
    integrationFacetId: string;
    facetDefinitions: ReadonlyMap<string, typeof schema.integrationFacetDefinitions.$inferSelect>;
    excludedRuntimeKey: string;
    revision: StoredApiIntegrationRevision;
    previousRevision: StoredApiIntegrationRevision | null;
    sameEndpoint: boolean;
    baseUrl: string;
  },
): Promise<void> {
  if (input.oldFacetInstallations.length === 0) return;
  const oldIntegration = input.oldFacetInstallations.find((row) => row.kind === "integration");
  const targetByKind = new Map<string, string>([
    ["integration", input.integrationFacetInstallationId],
    ["api", input.apiFacetInstallationId],
  ]);
  const oldIds = input.oldFacetInstallations.map((row) => row.id);
  const owners = await db
    .select({
      facetInstallationId: schema.capabilityComponentOwners.facetInstallationId,
      accountId: schema.capabilityComponentOwners.accountId,
      workspaceId: schema.capabilityComponentOwners.workspaceId,
      ownerKind: schema.capabilityComponentOwners.ownerKind,
      ownerId: schema.capabilityComponentOwners.ownerId,
      removable: schema.capabilityComponentOwners.removable,
    })
    .from(schema.capabilityComponentOwners)
    .where(inArray(schema.capabilityComponentOwners.facetInstallationId, oldIds));
  const kindByOldId = new Map(input.oldFacetInstallations.map((row) => [row.id, row.kind]));
  for (const owner of owners) {
    const targetId = targetByKind.get(kindByOldId.get(owner.facetInstallationId) ?? "");
    if (!targetId) continue;
    await db
      .insert(schema.capabilityComponentOwners)
      .values({
        accountId: owner.accountId,
        workspaceId: owner.workspaceId,
        facetInstallationId: targetId,
        ownerKind: owner.ownerKind,
        ownerId: owner.ownerId,
        removable: owner.removable,
      })
      .onConflictDoNothing();
  }
  if (!oldIntegration) return;
  const bindings = await db
    .select({
      binding: schema.integrationFacetBindings,
      facetKey: schema.integrationFacetDefinitions.facetKey,
      facetKind: schema.integrationFacetDefinitions.kind,
    })
    .from(schema.integrationFacetBindings)
    .innerJoin(
      schema.integrationFacetDefinitions,
      eq(schema.integrationFacetDefinitions.id, schema.integrationFacetBindings.facetDefinitionId),
    )
    .where(
      and(
        eq(schema.integrationFacetBindings.workspaceId, input.workspaceId),
        eq(schema.integrationFacetBindings.integrationFacetInstallationId, oldIntegration.id),
        or(
          sql`${schema.integrationFacetBindings.runtimeKey} is null`,
          ne(schema.integrationFacetBindings.runtimeKey, input.excludedRuntimeKey),
        ),
      ),
    )
    .for("update");
  const available = new Set(input.revision.tools.map((tool) => tool.id));
  const previousTools = input.previousRevision?.tools.map((tool) => tool.id) ?? [];
  // Tools that call operations no other tool covers (a reviewed definition's
  // generic path tools). They keep a removed tool's operation reachable.
  const genericTools = input.revision.tools
    .map((tool) => tool.id)
    .filter((id) => {
      const binding = (input.revision.bindings as Record<string, { genericPath?: unknown }>)[id];
      return binding?.genericPath !== undefined;
    });
  for (const row of bindings) {
    const binding = row.binding;
    const targetFacet = input.facetDefinitions.get(row.facetKey);
    if (!targetFacet || targetFacet.kind !== row.facetKind) {
      throw new Error(`API Integration update would remove configured facet ${row.facetKey}`);
    }
    const config = recordOrEmpty(binding.config);
    const toolsConfig = row.facetKind === "tools";
    const previouslySelected = toolsConfig ? (stringArray(config.allowedTools) ?? []) : [];
    const selected = !toolsConfig
      ? []
      : previousTools.length > 0 && previousTools.every((tool) => previouslySelected.includes(tool))
        ? // An instance that had every tool keeps having every tool, so
          // moving other people's instances never narrows them.
          [...available]
        : [
            ...new Set([
              ...previouslySelected.filter((tool) => available.has(tool)),
              // A selected tool the new revision drops stays reachable
              // through the generic tools, when the definition has them.
              ...(previouslySelected.some((tool) => !available.has(tool)) ? genericTools : []),
            ]),
          ];
    const requireApproval = toolsConfig
      ? apiIntegrationRequiredApprovals({
          revision: input.revision,
          previousRevision: input.previousRevision,
          selectedTools: selected,
          previousConfig: config,
          sameAuthority: input.sameEndpoint,
        })
      : [];
    await db
      .update(schema.integrationFacetBindings)
      .set({
        integrationFacetInstallationId: input.integrationFacetInstallationId,
        facetDefinitionId: targetFacet.id,
        config: toolsConfig ? { ...config, allowedTools: selected, requireApproval } : config,
        status: toolsConfig && selected.length === 0 ? "needs_attention" : binding.status,
        lastErrorCode:
          toolsConfig && selected.length === 0 ? "selected_tools_removed" : binding.lastErrorCode,
        version: binding.version + 1,
        updatedAt: new Date(),
      })
      .where(eq(schema.integrationFacetBindings.id, binding.id));
    if (toolsConfig && binding.runtimeKey)
      await resetChangedApiToolPreferences(db, {
        accountId: binding.accountId,
        workspaceId: input.workspaceId,
        subjectId: input.subjectId,
        serverId: binding.runtimeKey,
        connectionId: binding.connectionId,
        baseUrl: input.baseUrl,
        selectedTools: selected,
        previousRevision: input.previousRevision,
        revision: input.revision,
        sameEndpoint: input.sameEndpoint,
      });
  }
}
