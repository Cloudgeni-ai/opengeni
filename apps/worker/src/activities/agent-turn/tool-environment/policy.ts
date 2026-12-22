import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  type Permission,
  resolveAgentToolFamilies,
} from "@opengeni/contracts";
import {
  hasPermission,
  pendingSessionRepositoryCleanup,
  requireExplicitPermissionDelegation,
  resolveTurnToolPolicy,
  scheduledTurnMcpServerIds,
  withoutRemovedRepositories,
  workspaceSessionToolPolicyDefaultServers,
} from "@opengeni/core";
import { listSandboxGroupRepositoryResources, settleSessionRepositoryCleanup } from "@opengeni/db";
import { mergeResourceRefs } from "../../common";
import { withFirstPartyTools } from "../../goals";
import type { RunAgentTurnInput, TurnActivityServices as ActivityServices } from "../../types";
import type { ClaimTurnOk } from "../claim";
import type { UnavailableMcpConnector } from "../errors/mcp-connectors";
import { runtimeResourcesForTurn } from "../file-resources";
import type { GovernanceModelOk } from "../governance-model";

/**
 * The largest personal SKILL.md the Skill index reads for showing in full: a
 * description of up to 1,024 characters plus a body within the index's own
 * inline bound. Larger Skills are never transferred just to build the index.
 */
export const PERSONAL_SKILL_MARKDOWN_MAX_BYTES = 8 * 1024;

/** A linked turn's immutable policy must survive array and token boundaries. */
export function linkedTurnFirstPartyPermissions(
  selected: Permission[] | null,
  linked: { permissions: Permission[]; permissionMode?: "legacy" | "explicit" } | null,
): Permission[] | null {
  if (!linked) return selected;
  const permissions = (selected ?? DEFAULT_FIRST_PARTY_MCP_PERMISSIONS).filter((permission) =>
    hasPermission(linked.permissions, permission, linked.permissionMode),
  );
  requireExplicitPermissionDelegation(linked, permissions);
  return permissions;
}

export type PrepareTurnToolPolicyDeps = {
  input: RunAgentTurnInput;
  db: ActivityServices["db"];
  cancellationSignal: AbortSignal | undefined;
  turn: ClaimTurnOk["turn"];
  session: ClaimTurnOk["session"];
  fileAuthoritySubjectId: ClaimTurnOk["fileAuthoritySubjectId"];
  capabilitySettings: ClaimTurnOk["capabilitySettings"];
  runSettings: GovernanceModelOk["runSettings"];
  rigVersion: GovernanceModelOk["rigVersion"];
};

export async function prepareTurnToolPolicy(deps: PrepareTurnToolPolicyDeps) {
  const { input, db, turn, session, fileAuthoritySubjectId, capabilitySettings, runSettings } =
    deps;

  // A repository a person removed from the chat stays out of every later
  // turn: a turn queued before the removal never restores it from its own
  // resource snapshot. The record lasts until a person attaches it again.
  const turnResources = withoutRemovedRepositories(
    mergeResourceRefs(session.resources, turn.resources),
    session,
  );
  // Repositories remain durable workspace inputs. File attachments do not:
  // only files attached to this exact turn enter the sandbox manifest and
  // eager materialization path. Historical file ids remain in canonical
  // history/session metadata and are recoverable through the Files MCP.
  const runtimeResources = withoutRemovedRepositories(
    runtimeResourcesForTurn(session.resources, turn.resources),
    session,
  );
  // The folders and credential bindings of newly removed repositories are
  // removed from the sandbox before the agent runs. Child sessions share
  // their parent's box by default: the cleanup keeps any folder or binding
  // another session in the box still uses.
  const pendingCleanup = pendingSessionRepositoryCleanup(session);
  const repositoryRemoval =
    pendingCleanup.length > 0
      ? {
          removed: pendingCleanup.map((entry) => entry.resource),
          retained: await listSandboxGroupRepositoryResources(
            db,
            input.workspaceId,
            session.sandboxGroupId,
            input.sessionId,
          ),
          // Settles exactly these removals; a later removal stays pending.
          onCleaned: async () =>
            await settleSessionRepositoryCleanup(
              db,
              input.workspaceId,
              input.sessionId,
              pendingCleanup.map((entry) => entry.id),
            ),
        }
      : null;
  // Attach the first-party MCP server to EVERY turn, regardless of how/when
  // the session was created (API, scheduled task, or a pre-existing session
  // whose stored tools predate this). The server registration is then
  // narrowed by the session's exact firstPartyMcpTools selection and
  // authorization. Idempotent: mergeToolRefs dedupes if already present.
  // Resolve the durable policy at the turn boundary. Workspace-default
  // sessions follow the current configured MCP set,
  // while explicit, inherited-fixed, and legacy sessions remain narrowed
  // to their stored materialized allow-list.
  const scheduledMcpServerIds = scheduledTurnMcpServerIds(turn);
  const workspaceDefaults =
    scheduledMcpServerIds === null && session.toolPolicy.mode === "workspace_default"
      ? await workspaceSessionToolPolicyDefaultServers(
          db,
          input.workspaceId,
          capabilitySettings,
          fileAuthoritySubjectId ?? undefined,
        )
      : [];
  const resolvedToolPolicy = resolveTurnToolPolicy({
    toolPolicy: session.toolPolicy,
    session,
    turn,
    availableMcpServerIds: runSettings.mcpServers.map((server) => server.id),
    defaultMcpServerIds: workspaceDefaults.map((server) => server.id),
  });
  const families = resolveAgentToolFamilies(session.agent, {
    productServerIds: new Set([
      ...session.mcpServers.map((server) => server.id),
      ...(session.toolPolicy.mode !== "workspace_default"
        ? session.tools.map((tool) => tool.id)
        : []),
    ]),
  });
  const effectivePolicyTools = resolvedToolPolicy.toolRefs.filter(
    (tool) => tool.kind !== "mcp" || families.allowsMcpServer(tool.id),
  );
  const unavailableMcpConnectors = unavailableMcpConnectorsForPolicy({
    session,
    scheduledMcpServerIds,
    workspaceDefaults,
    availableMcpServerIds: runSettings.mcpServers.map((server) => server.id),
    droppedIds: resolvedToolPolicy.effectivePolicy.droppedIds,
    droppedCount: resolvedToolPolicy.effectivePolicy.counts.dropped,
    allowsMcpServer: (id) => families.allowsMcpServer(id),
  });
  const turnTools = withFirstPartyTools(runSettings, effectivePolicyTools);
  // Nothing user-defined is injected into the sandbox environment. User
  // secrets reach a command only through `{{secret:…}}` references resolved at
  // the exec boundary.
  const connectionScope = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
  };
  return {
    turnResources,
    runtimeResources,
    repositoryRemoval,
    unavailableMcpConnectors,
    turnTools,
    connectionScope,
  };
}

/** Opengeni's own servers are not connectors a person configures. */
const BUILT_IN_SESSION_MCP_SERVER_IDS = new Set(["opengeni", "files", "docs"]);

/**
 * The connectors connected for this turn: selected MCP connectors that were
 * not left out, and the API integrations whose accounts this turn routes. The
 * availability notice names them beside the connectors it runs without, so a
 * connector whose tools wait behind tool search is not taken for an
 * unavailable one with a similar name. Left out: connectors already reported
 * unavailable, selections narrowed to no tools, and connectors whose every
 * routed account stopped working (the notice lists those for reconnecting).
 * Tools are listed after this, so a connector here can still fail to connect.
 */
export function connectedMcpConnectors(input: {
  servers: readonly { id: string; name?: string | null | undefined }[];
  tools: readonly { id: string; allowedTools?: readonly string[] | undefined }[];
  unavailableIds: Iterable<string>;
  bindings: readonly { canonicalServerId: string; connectionId: string }[] | null | undefined;
  apiIntegrations: readonly {
    serverId: string;
    name: string;
    connectionRef?: { connectionId?: string | null | undefined } | null | undefined;
  }[];
  brokenConnectionIds: ReadonlySet<string>;
}): { id: string; name: string }[] {
  const selected = new Map<string, boolean>();
  for (const tool of input.tools) {
    const hasTools = tool.allowedTools === undefined || tool.allowedTools.length > 0;
    selected.set(tool.id, (selected.get(tool.id) ?? false) || hasTools);
  }
  const unavailable = new Set(input.unavailableIds);
  const allBroken = (connectionIds: readonly (string | null | undefined)[]) =>
    connectionIds.length > 0 &&
    connectionIds.every((id) => typeof id === "string" && input.brokenConnectionIds.has(id));
  const connectors: { id: string; name: string }[] = [];
  for (const server of input.servers) {
    if (
      !selected.get(server.id) ||
      unavailable.has(server.id) ||
      BUILT_IN_SESSION_MCP_SERVER_IDS.has(server.id)
    )
      continue;
    const routed = (input.bindings ?? [])
      .filter((binding) => binding.canonicalServerId === server.id)
      .map((binding) => binding.connectionId);
    if (allBroken(routed)) continue;
    connectors.push({ id: server.id, name: server.name ?? server.id });
  }
  // Routes of one integration share its name; it is connected while one works.
  const integrations = new Map<string, { id: string; connectionIds: (string | null)[] }>();
  for (const integration of input.apiIntegrations) {
    if (!selected.get(integration.serverId) || unavailable.has(integration.serverId)) continue;
    const entry = integrations.get(integration.name) ?? {
      id: integration.serverId,
      connectionIds: [],
    };
    entry.connectionIds.push(
      integration.connectionRef ? (integration.connectionRef.connectionId ?? null) : null,
    );
    integrations.set(integration.name, entry);
  }
  for (const [name, entry] of integrations) {
    if (allBroken(entry.connectionIds)) continue;
    connectors.push({ id: entry.id, name });
  }
  return connectors;
}

/**
 * Configured connectors the tool policy leaves out of this turn because they
 * are not in its registry: a selected connector that is gone (`droppedIds`),
 * and a workspace default (or a scheduled run's frozen connector) that this
 * turn's registry lacks although it is configured for the chat. The second
 * used to vanish without a word, because defaults absent from the registry
 * never entered the effective selection. Connectors the agent configuration
 * itself does not allow are not reported: they were never meant to be here.
 */
export function unavailableMcpConnectorsForPolicy(input: {
  session: Pick<ClaimTurnOk["session"], "toolPolicy" | "mcpServers">;
  scheduledMcpServerIds: readonly string[] | null;
  workspaceDefaults: readonly { id: string; name: string | undefined }[];
  availableMcpServerIds: readonly string[];
  droppedIds: readonly string[];
  droppedCount: number;
  allowsMcpServer: (id: string) => boolean;
}): { connectors: UnavailableMcpConnector[]; omittedCount: number } {
  const available = new Set(input.availableMcpServerIds);
  const names = new Map<string, string | undefined>([
    ...input.workspaceDefaults.map((server) => [server.id, server.name] as const),
    ...input.session.mcpServers.map((server) => [server.id, server.name ?? undefined] as const),
  ]);
  const policy = input.session.toolPolicy;
  const excluded = new Set(policy.mode === "workspace_default" ? policy.excludedMcpServerIds : []);
  const missingDefaults =
    policy.mode === "workspace_default"
      ? (input.scheduledMcpServerIds ?? input.workspaceDefaults.map((server) => server.id)).filter(
          (id) => !available.has(id) && !excluded.has(id),
        )
      : [];
  const connectors = new Map<string, UnavailableMcpConnector>();
  for (const id of [...input.droppedIds, ...missingDefaults]) {
    if (BUILT_IN_SESSION_MCP_SERVER_IDS.has(id) || !input.allowsMcpServer(id)) continue;
    connectors.set(id, { id, name: names.get(id), reason: "not_available" });
  }
  return {
    connectors: [...connectors.values()],
    omittedCount: Math.max(0, input.droppedCount - input.droppedIds.length),
  };
}

export type PrepareTurnToolPolicyOk = Awaited<ReturnType<typeof prepareTurnToolPolicy>>;
