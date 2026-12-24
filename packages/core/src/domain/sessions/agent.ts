import {
  type Settings,
  agentConfigDeploymentPolicy,
  resolveFirstPartyMcpToolPolicy,
  resolveSessionFirstPartyMcpTools,
} from "@opengeni/config";
import {
  type AccessGrant,
  type ResolvedAgentCapabilities,
  type Session,
  type SessionAuthorizationPort,
  type SessionToolPolicy,
  type UpdateSessionAgentRequest,
  agentConfigAddedFirstPartyMcpTools,
  resolveAgentConfigUpdate,
  resolveWorkspaceSessionToolDefaults,
} from "@opengeni/contracts";
import {
  type Database,
  SessionToolPolicyVersionConflictError,
  appendSessionEventsWithLockedSessionUpdate,
  getSessionGoal,
  requireSession,
  requireWorkspace,
} from "@opengeni/db";
import { type EventBus, publishDurableSessionEvents } from "@opengeni/events";
import { HTTPException } from "hono/http-exception";
import { requirePermission } from "../../access";
import {
  grantHasAgentAttemptAuthority,
  requireSessionAuthorization,
} from "../../session-authorization";
import {
  applySessionAgentConfigWriteThrough,
  legacySessionAgentCapabilities,
  withAgentConfigHttpErrors,
} from "../agent-config-resolution";
import { settingsWithEnabledCapabilityMcpServers } from "../capabilities/runtime-servers";
import { availableToolRefs, withWorkspaceDefaultMcpTools } from "../resources";
import { workspaceSessionToolPolicyDefaultServerIdsFor } from "../session-tool-policy";
import { withFirstPartyTools } from "./first-party-tools";
import { settingsWithSessionMcpServerMetadata } from "./mcp-servers";
import { defaultPolicyExclusions, withoutExcludedMcpServers } from "./request-values";
import {
  refuseMeetingSummaryToolChange,
  sessionToolPolicyCeiling,
  toolPolicyAuditSnapshot,
} from "./tool-policy";
import { stableJson } from "@opengeni/contracts/values";

/**
 * Replace a running session's agent configuration (`PUT .../agent`). Omitted
 * request fields keep their current values; a legacy (null) session converts
 * from its current effective state without widening. The configuration and
 * its write-through to the legacy tool columns (and the instructions alias)
 * commit under the same tool-policy version CAS, so tool-policy and agent
 * updates cannot race. Effective from the next attempt. Agent callers may only
 * narrow; a child never widens past its parent.
 */
export async function updateSessionAgent(
  deps: {
    db: Database;
    bus: EventBus;
    settings: Settings;
    sessionAuthorization?: SessionAuthorizationPort | null;
  },
  grant: AccessGrant,
  sessionId: string,
  request: UpdateSessionAgentRequest,
): Promise<Session> {
  await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.tool_policy.write",
    surface: "core",
  });
  requirePermission(grant, "sessions:control");
  await refuseMeetingSummaryToolChange(deps.db, grant.workspaceId, sessionId);
  const agentAttemptCaller = grantHasAgentAttemptAuthority(grant);
  const workspace = await requireWorkspace(deps.db, grant.workspaceId);
  const goal = await getSessionGoal(deps.db, grant.workspaceId, sessionId);
  const goalOpen = goal !== null && goal.status !== "completed";
  const deploymentPolicy = agentConfigDeploymentPolicy(deps.settings);
  const deploymentFirstPartyMcpToolPolicy = resolveFirstPartyMcpToolPolicy(deps.settings);
  const workspaceSessionToolDefaults = resolveWorkspaceSessionToolDefaults(workspace.settings);
  const defaultFirstPartyTools = [
    ...(workspaceSessionToolDefaults?.firstPartyMcpTools?.filter((tool) =>
      deploymentFirstPartyMcpToolPolicy.allowed.includes(tool),
    ) ?? deploymentFirstPartyMcpToolPolicy.default),
  ];
  const capabilityRuntimeSettings = await settingsWithEnabledCapabilityMcpServers(
    deps.db,
    grant.workspaceId,
    deps.settings,
    {
      subjectId: grant.subjectId,
    },
  );
  const runtimeMcpServers = capabilityRuntimeSettings.mcpServers;
  const runtimeServerIds = new Set(runtimeMcpServers.map((server) => server.id));
  const workspaceDefaultServerIds = workspaceSessionToolPolicyDefaultServerIdsFor(
    runtimeMcpServers,
    workspace.settings,
  );
  const events = await appendSessionEventsWithLockedSessionUpdate(
    deps.db,
    grant.workspaceId,
    sessionId,
    async (session, context) => {
      const currentVersion = session.toolPolicyVersion ?? 1;
      if (request.expectedVersion !== currentVersion) {
        throw new SessionToolPolicyVersionConflictError(currentVersion);
      }
      let parentCeiling: ResolvedAgentCapabilities | undefined;
      let parent: Session | null = null;
      if (session.parentSessionId) {
        parent = await context.getLockedSession(session.parentSessionId);
        if (!parent) {
          throw new HTTPException(409, { message: "parent session is no longer available" });
        }
        parentCeiling =
          parent.agent?.capabilities ??
          legacySessionAgentCapabilities(deps.settings, parent, workspace.settings);
      }
      const parentTools = parent
        ? sessionToolPolicyCeiling(
            parent,
            deps.settings,
            settingsWithSessionMcpServerMetadata(capabilityRuntimeSettings, session.mcpServers),
            workspaceSessionToolDefaults,
          )
        : null;
      const legacyCeiling = legacySessionAgentCapabilities(
        deps.settings,
        session,
        workspace.settings,
        workspaceDefaultServerIds,
      );
      const previousCapabilities = session.agent?.capabilities ?? legacyCeiling;
      const next = withAgentConfigHttpErrors(() =>
        resolveAgentConfigUpdate({
          current: session.agent,
          legacyCeiling,
          request: request.agent,
          deployment: deploymentPolicy,
          onlyNarrow: agentAttemptCaller,
          ...(parentCeiling ? { parentCeiling } : {}),
          goal: goalOpen,
        }),
      );
      const currentFirstPartyMcpTools = resolveSessionFirstPartyMcpTools(
        deps.settings,
        session,
        workspace.settings,
      );
      const added = agentAttemptCaller
        ? []
        : agentConfigAddedFirstPartyMcpTools(
            previousCapabilities,
            next,
            parentTools?.firstPartyMcpTools ?? defaultFirstPartyTools,
          );
      let tools = [...session.tools];
      let toolPolicy: SessionToolPolicy = { ...session.toolPolicy };
      if (!agentAttemptCaller) {
        // Re-enabled built-ins come back; re-enabled connectors track the
        // workspace defaults again for a top-level session.
        const reEnabled = (id: "workspaceFiles" | "knowledge" | "workspaceConnectors") =>
          !previousCapabilities[id] && next.capabilities[id];
        for (const [capability, serverId] of [
          ["workspaceFiles", "files"],
          ["knowledge", "docs"],
        ] as const) {
          if (!reEnabled(capability)) continue;
          if (toolPolicy.excludedMcpServerIds?.includes(serverId)) {
            const excluded = toolPolicy.excludedMcpServerIds.filter((id) => id !== serverId);
            const { excludedMcpServerIds: _removed, ...rest } = toolPolicy;
            toolPolicy = excluded.length ? { ...rest, excludedMcpServerIds: excluded } : rest;
          } else if (
            toolPolicy.mode !== "workspace_default" &&
            runtimeServerIds.has(serverId) &&
            !tools.some((tool) => tool.id === serverId)
          ) {
            tools.push({ kind: "mcp", id: serverId, optional: true });
          }
          const parentTool = parentTools?.tools.find((tool) => tool.id === serverId);
          if (parentTool && !tools.some((tool) => tool.id === serverId)) tools.push(parentTool);
        }
        if (
          reEnabled("workspaceConnectors") &&
          !session.parentSessionId &&
          toolPolicy.mode === "explicit"
        ) {
          toolPolicy = { ...toolPolicy, mode: "workspace_default", inheritedFromSessionId: null };
        }
      }
      let firstPartyMcpTools = [...new Set([...currentFirstPartyMcpTools, ...added])];
      if (parent && parentTools) {
        // Family booleans are not exact tool authority: re-enabling a family
        // restores only selections the locked parent actually permits.
        const runtimeSettings = settingsWithSessionMcpServerMetadata(
          capabilityRuntimeSettings,
          session.mcpServers,
        );
        const parentFirstPartyTools = new Set(parentTools.firstPartyMcpTools);
        firstPartyMcpTools = firstPartyMcpTools.filter((tool) => parentFirstPartyTools.has(tool));
        if (toolPolicy.mode === "workspace_default") {
          tools = withoutExcludedMcpServers(
            withFirstPartyTools(
              withWorkspaceDefaultMcpTools(
                availableToolRefs(tools, runtimeSettings),
                deps.settings,
                runtimeSettings,
                workspaceSessionToolDefaults,
              ),
              runtimeSettings,
            ),
            toolPolicy.excludedMcpServerIds,
          );
          if (parent.toolPolicy.mode !== "workspace_default") {
            // An explicit parent cannot authorize future workspace additions.
            toolPolicy = { mode: "inherited", inheritedFromSessionId: parent.id };
          } else {
            toolPolicy = {
              ...toolPolicy,
              ...defaultPolicyExclusions([
                ...(parent.toolPolicy.excludedMcpServerIds ?? []),
                ...(toolPolicy.excludedMcpServerIds ?? []),
              ]),
            };
          }
        }
        const parentToolIds = new Set(parentTools.tools.map((tool) => `${tool.kind}:${tool.id}`));
        tools = tools.filter((tool) => parentToolIds.has(`${tool.kind}:${tool.id}`));
      }
      const writeThrough = applySessionAgentConfigWriteThrough({
        config: next,
        firstPartyMcpTools,
        tools,
        toolPolicy,
        productServerIds: [
          ...session.mcpServers.map((server) => server.id),
          ...(session.toolPolicy.mode !== "workspace_default"
            ? session.tools.map((tool) => tool.id)
            : []),
        ],
      });
      tools = writeThrough.tools;
      toolPolicy = writeThrough.toolPolicy;
      const nextInstructions =
        request.agent.instructions !== undefined
          ? request.agent.instructions
          : (session.instructions ?? null);
      if (goalOpen && !writeThrough.firstPartyMcpTools.includes("goal_complete")) {
        throw new HTTPException(422, {
          message: "a session with an open goal must keep its goal tools",
        });
      }
      const unchanged =
        stableJson({
          agent: session.agent,
          instructions: session.instructions ?? null,
          firstPartyMcpTools: currentFirstPartyMcpTools,
          tools: session.tools,
          policy: session.toolPolicy,
        }) ===
        stableJson({
          agent: next,
          instructions: nextInstructions,
          firstPartyMcpTools: writeThrough.firstPartyMcpTools,
          tools,
          policy: toolPolicy,
        });
      if (unchanged) return { events: [] };
      const nextVersion = currentVersion + 1;
      return {
        events: [
          {
            type: "session.agent.updated" as const,
            payload: {
              before: session.agent,
              after: next,
              instructionsChanged: nextInstructions !== (session.instructions ?? null),
              toolPolicy: {
                before: toolPolicyAuditSnapshot(
                  session,
                  session.tools,
                  currentFirstPartyMcpTools,
                  session.toolPolicy,
                ),
                after: toolPolicyAuditSnapshot(
                  session,
                  tools,
                  writeThrough.firstPartyMcpTools,
                  toolPolicy,
                ),
              },
              version: nextVersion,
              effectiveFrom: "next_attempt",
            },
          },
        ],
        update: {
          agentConfig: next,
          ...(nextInstructions !== (session.instructions ?? null)
            ? { instructions: nextInstructions }
            : {}),
          tools,
          firstPartyMcpTools: writeThrough.firstPartyMcpTools,
          toolPolicy,
          toolPolicyVersion: nextVersion,
          expectedToolPolicyVersion: request.expectedVersion,
        },
      };
    },
    { activity: "semantic", lockParentSession: true },
  );
  if (events.length > 0) {
    await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, events);
  }
  return await requireSession(deps.db, grant.workspaceId, sessionId);
}
