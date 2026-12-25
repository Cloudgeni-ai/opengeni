import {
  type Settings,
  allowedFirstPartyMcpToolsForSession,
  defaultFirstPartyMcpToolsForSession,
  resolveFirstPartyMcpToolPolicy,
  resolveSessionFirstPartyMcpTools,
} from "@opengeni/config";
import {
  type AccessGrant,
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  type FirstPartyMcpToolName,
  type Permission,
  type Session,
  type SessionAuthorizationPort,
  SessionMcpApprovalPolicy,
  type SessionMcpApprovalPolicyTarget,
  type SessionToolPolicy,
  type ToolRef,
  type UpdateSessionMcpApprovalPolicyResponse,
  type UpdateSessionToolPolicyRequest,
  resolveWorkspaceSessionToolDefaults,
  stableJson,
} from "@opengeni/contracts";
import {
  type Database,
  SessionToolPolicyVersionConflictError,
  appendSessionEventsWithLockedSessionUpdate,
  getSessionGoal,
  meetingSummarySessionScope,
  requireSession,
  requireWorkspace,
} from "@opengeni/db";
import { type EventBus, publishDurableSessionEvents } from "@opengeni/events";
import { HTTPException } from "hono/http-exception";
import {
  type AccessGrantAuthorization,
  authorizationHoldsOrganizationPermission,
  hasPermission,
  requireAgentOrganizationPermissionsHeld,
  requireExplicitPermissionDelegation,
  requirePermission,
} from "../../access";
import {
  developerSetupCredentialRestricted,
  requireDeveloperSetupDelegatablePermissions,
} from "../../developer-setup-credential-ceiling";
import {
  grantHasAgentAttemptAuthority,
  requireSessionAuthorization,
} from "../../session-authorization";
import { applySessionAgentConfigWriteThrough } from "../agent-config-resolution";
import { agentSetupChatPermissions } from "../agent-setups";
import { isConnectorFirstPartyTool } from "../capabilities/connector-first-party-tools";
import { settingsWithEnabledCapabilityMcpServers } from "../capabilities/runtime-servers";
import { assertOrgAgentApprovalPolicyNarrows } from "../org-agents";
import { lapsedPersonalCarriedConnectors } from "../personal-workspace-connectors";
import {
  assertToolRefsSubset,
  availableToolRefs,
  mergeToolRefs,
  validateToolRefs,
  withWorkspaceDefaultMcpTools,
} from "../resources";
import {
  connectorEditFirstPartyAdditions,
  effectiveFirstPartyMcpToolCeiling,
  requireDeploymentFirstPartyMcpTools,
  withFirstPartyTools,
} from "./first-party-tools";
import { settingsWithSessionMcpServerMetadata } from "./mcp-servers";
import { defaultPolicyExclusions, withoutExcludedMcpServers } from "./request-values";

// Keep the durable snapshot below the shared event-preview array boundary so
// the generic lossy projection cannot silently rewrite this audit fact.
const maxToolPolicyAuditRefs = 40;

/**
 * Update one existing session MCP server's approval policy. The database
 * serializes this write with attempt claim under the session lock: an already
 * claimed attempt retains its immutable snapshot, while the next claim captures
 * this value. No attempt is cancelled, restarted, or reinterpreted.
 */
export async function updateSessionMcpApprovalPolicy(
  deps: {
    db: Database;
    bus: EventBus;
    sessionAuthorization?: SessionAuthorizationPort | null;
  },
  grant: AccessGrant,
  sessionId: string,
  serverId: string,
  requireApproval: SessionMcpApprovalPolicy,
  authorization?: AccessGrantAuthorization,
): Promise<UpdateSessionMcpApprovalPolicyResponse> {
  const normalizedPolicy = SessionMcpApprovalPolicy.parse(requireApproval);
  await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.mcp.approval_policy.write",
    surface: "core",
  });
  requirePermission(grant, "sessions:control");
  // An organization agent's own tool server: the chat may only ask first for more.
  await assertOrgAgentApprovalPolicyNarrows(deps, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId,
    serverId,
    requireApproval: normalizedPolicy,
    // The session proxy passes this route through from the browser, so an end
    // user acting through the organization key never inherits its
    // agents:manage here; the product's server (the key without an actor) can.
    manageAgents: authorizationHoldsOrganizationPermission(authorization, "agents:manage", {
      endUsers: false,
    }),
  });

  const outcome: { server?: SessionMcpApprovalPolicyTarget } = {};
  const events = await appendSessionEventsWithLockedSessionUpdate(
    deps.db,
    grant.workspaceId,
    sessionId,
    async (_session, context) => {
      const result = await context.updateSessionMcpApprovalPolicy(serverId, normalizedPolicy);
      if (!result.server) {
        throw new HTTPException(404, {
          message: "session MCP server not found",
        });
      }
      outcome.server = result.server;
      return {
        events: result.changed
          ? [
              {
                type: "session.mcp.approval_policy.updated" as const,
                payload: {
                  serverId,
                  effectiveFrom: "next_attempt",
                },
              },
            ]
          : [],
      };
    },
    { activity: "semantic" },
  );
  const updatedServer = outcome.server;
  if (!updatedServer) {
    throw new Error("session MCP approval policy update returned no server");
  }
  await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, events);
  return {
    server: updatedServer,
    effectiveFrom: "next_attempt",
  };
}

export function toolPolicyAuditSnapshot(
  session: Session,
  tools: ToolRef[],
  firstPartyMcpTools: FirstPartyMcpToolName[],
  policy = session.toolPolicy,
  firstPartyMcpPermissions?: readonly Permission[],
) {
  // Tool policy refs contain only public server ids and the optional/strict
  // execution mode; they never carry URLs, names, headers, credentials,
  // schemas, or arguments. The request is capped at 64 refs and the mandatory
  // first-party server can add one more, so the complete snapshot remains a
  // small bounded payload rather than silently dropping security-relevant
  // optional/strict changes.
  const allToolRefs = mergeToolRefs([], tools)
    .sort((left, right) => {
      // Keep the mandatory first-party authority visible even when the
      // bounded audit preview has to omit the middle of a large selection.
      const leftMandatory = left.kind === "mcp" && left.id === "opengeni";
      const rightMandatory = right.kind === "mcp" && right.id === "opengeni";
      if (leftMandatory !== rightMandatory) return leftMandatory ? -1 : 1;
      return `${left.kind}:${left.id}`.localeCompare(`${right.kind}:${right.id}`);
    })
    .map((tool) => ({
      kind: tool.kind,
      id: tool.id,
      ...(tool.optional === undefined ? {} : { optional: tool.optional }),
      ...(tool.eager === undefined ? {} : { eager: tool.eager }),
    }));
  const toolRefs = allToolRefs.slice(0, maxToolPolicyAuditRefs);
  return {
    mode: policy.mode,
    ...(policy.firstPartyMode ? { firstPartyMode: policy.firstPartyMode } : {}),
    ...(policy.firstPartyAdditions?.length
      ? { firstPartyAdditions: [...policy.firstPartyAdditions] }
      : {}),
    inheritedFromSessionId: policy.inheritedFromSessionId,
    ...(policy.excludedMcpServerIds?.length
      ? {
          excludedMcpServerIds: policy.excludedMcpServerIds.slice(0, maxToolPolicyAuditRefs),
          excludedMcpServerCount: policy.excludedMcpServerIds.length,
        }
      : {}),
    // IDs only: no MCP URLs, names, headers, credentials, schemas, or args.
    toolIds: [...toolRefs]
      .sort((left, right) => `${left.kind}:${left.id}`.localeCompare(`${right.kind}:${right.id}`))
      .map((tool) => tool.id),
    toolRefs,
    toolCount: allToolRefs.length,
    firstPartyMcpTools: [...firstPartyMcpTools].sort(),
    firstPartyMcpToolCount: firstPartyMcpTools.length,
    ...(firstPartyMcpPermissions
      ? { firstPartyMcpPermissions: [...firstPartyMcpPermissions].sort() }
      : {}),
    truncated:
      allToolRefs.length > toolRefs.length ||
      (policy.excludedMcpServerIds?.length ?? 0) > maxToolPolicyAuditRefs,
  };
}

/**
 * Whether an explicit selection names other connectors than the chat uses now.
 * While a chat follows the connector defaults, clients rebuild their refs from
 * ids, so only the ids tell; an explicit chat's refs are compared exactly.
 */
function connectorSelectionChanged(
  session: Session,
  requested: ToolRef[],
  current: ToolRef[],
): boolean {
  const key = (tool: ToolRef) =>
    session.toolPolicy.mode === "workspace_default" ? `${tool.kind}:${tool.id}` : stableJson(tool);
  const keys = (tools: ToolRef[]) => [...new Set(tools.map(key))].sort();
  return stableJson(keys(requested)) !== stableJson(keys(current));
}

/** Exact parent authority shared by tool-policy and agent-configuration writes. */
export function sessionToolPolicyCeiling(
  session: Session,
  settings: Settings,
  runtimeSettings: Settings,
  workspaceDefaults: ReturnType<typeof resolveWorkspaceSessionToolDefaults>,
): { tools: ToolRef[]; firstPartyMcpTools: FirstPartyMcpToolName[] } {
  return {
    tools: withFirstPartyTools(
      session.toolPolicy.mode === "workspace_default"
        ? withWorkspaceDefaultMcpTools(
            availableToolRefs(session.tools, runtimeSettings),
            settings,
            runtimeSettings,
            workspaceDefaults,
          )
        : session.tools,
      runtimeSettings,
    ).filter(
      (tool) =>
        tool.id === "opengeni" || !session.toolPolicy.excludedMcpServerIds?.includes(tool.id),
    ),
    firstPartyMcpTools: resolveSessionFirstPartyMcpTools(settings, session, {
      sessionToolDefaults: workspaceDefaults,
    }),
  };
}

/**
 * A built-in meeting-summary chat keeps exactly its meeting tools for its
 * whole life (docs/recordings.md, "Built-in summary"); the database refuses
 * the same change.
 */
export async function refuseMeetingSummaryToolChange(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<void> {
  if (await meetingSummarySessionScope(db, { workspaceId, sessionId })) {
    throw new HTTPException(409, {
      message: "A meeting notes chat keeps only its meeting tools.",
    });
  }
}

/**
 * A ready-made setup chat's set (agentSetupChatPermissions), refused when
 * nothing is left rather than falling back to the set asked for. Null for
 * any other chat.
 */
export function requireSetupChatPermissionsLeft(
  permissions: Permission[] | null,
): Permission[] | null {
  if (permissions?.length === 0) {
    throw new HTTPException(422, {
      message:
        "A ready-made agent's setup chat can't use automation permissions or workspace:admin; include at least one other permission",
    });
  }
  return permissions;
}

/**
 * Replace the durable session tool policy. The target and its parent (when
 * present) are locked by the DB event-writer helper, and the update/event are
 * committed under one version-fenced transaction. An already claimed turn
 * keeps its immutable snapshot; the next attempt observes this policy.
 */
export async function updateSessionToolPolicy(
  deps: {
    db: Database;
    bus: EventBus;
    settings: Settings;
    sessionAuthorization?: SessionAuthorizationPort | null;
  },
  grant: AccessGrant,
  sessionId: string,
  request: UpdateSessionToolPolicyRequest,
  authorization?: AccessGrantAuthorization,
): Promise<Session> {
  await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.tool_policy.write",
    surface: "core",
  });
  requirePermission(grant, "sessions:control");
  await refuseMeetingSummaryToolChange(deps.db, grant.workspaceId, sessionId);
  const agentAttemptCaller = grantHasAgentAttemptAuthority(grant);

  const existingSession = await requireSession(deps.db, grant.workspaceId, sessionId);
  // A new permission set never out-ranks the caller: the same delegation
  // rules as creating a session with that set. Parent, agent-narrowing and
  // goal checks run under the session lock below.
  let requestedFirstPartyMcpPermissions = request.firstPartyMcpPermissions
    ? [...new Set(request.firstPartyMcpPermissions)]
    : null;
  // A ready-made setup chat never gains automations later either.
  if (requestedFirstPartyMcpPermissions && !existingSession.parentSessionId) {
    requestedFirstPartyMcpPermissions =
      requireSetupChatPermissionsLeft(
        agentSetupChatPermissions(existingSession.metadata, requestedFirstPartyMcpPermissions),
      ) ?? requestedFirstPartyMcpPermissions;
  }
  if (requestedFirstPartyMcpPermissions) {
    requireDeveloperSetupDelegatablePermissions(
      developerSetupCredentialRestricted({
        grant,
        trustedMetadata: [existingSession.metadata],
      }),
      requestedFirstPartyMcpPermissions,
    );
    requireExplicitPermissionDelegation(grant, requestedFirstPartyMcpPermissions);
    for (const permission of requestedFirstPartyMcpPermissions) {
      if (!hasPermission(grant.permissions, permission)) {
        throw new HTTPException(403, {
          message: `cannot grant first-party MCP permission beyond the calling grant: ${permission}`,
        });
      }
    }
  }
  const sessionGoal = requestedFirstPartyMcpPermissions
    ? await getSessionGoal(deps.db, grant.workspaceId, sessionId)
    : null;
  if (
    requestedFirstPartyMcpPermissions &&
    sessionGoal !== null &&
    sessionGoal.status !== "completed" &&
    !hasPermission(requestedFirstPartyMcpPermissions, "goals:manage")
  ) {
    throw new HTTPException(422, {
      message:
        "goal-bearing sessions require goals:manage in the resulting first-party MCP permission set",
    });
  }
  const workspace = await requireWorkspace(deps.db, grant.workspaceId);
  const workspaceSessionToolDefaults = resolveWorkspaceSessionToolDefaults(workspace.settings);
  const capabilityRuntimeSettings = await settingsWithEnabledCapabilityMcpServers(
    deps.db,
    grant.workspaceId,
    deps.settings,
    { subjectId: grant.subjectId },
  );
  const runtimeSettings = settingsWithSessionMcpServerMetadata(
    capabilityRuntimeSettings,
    existingSession.mcpServers,
  );
  const explicitRequest = request.mode === "workspace_default" ? null : request;
  const requestedMode = explicitRequest ? "explicit" : "workspace_default";
  const connectorOnlyEdit =
    request.mode === "workspace_default" && request.excludedMcpServerIds !== undefined;
  const requestedExclusions =
    request.mode === "workspace_default" ? (request.excludedMcpServerIds ?? []) : [];
  const availableIds = new Set(runtimeSettings.mcpServers.map((server) => server.id));
  // The person's own carried connector whose account stopped working is kept
  // like a disconnected stored selection: chosen, but not run until reconnected.
  const lapsedCarriedIds = explicitRequest
    ? new Set(
        (
          await lapsedPersonalCarriedConnectors(deps.db, {
            workspaceId: grant.workspaceId,
            subjectId: grant.subjectId,
            accountId: grant.accountId,
            serverIds: explicitRequest.tools.flatMap((tool) =>
              tool.kind === "mcp" && !availableIds.has(tool.id) ? [tool.id] : [],
            ),
            ownServers: runtimeSettings.mcpServers,
          })
        ).map((omitted) => omitted.serverId),
      )
    : new Set<string>();
  const explicitRequestedTools = explicitRequest
    ? (() => {
        // A disconnected stored selection remains policy truth, not executable
        // authority. Preserve exact existing refs while validating every new or
        // changed ref against the current runtime registry.
        const retainedUnavailableRefs = explicitRequest.tools.filter(
          (tool) =>
            !availableIds.has(tool.id) &&
            (existingSession.tools.some((existing) => stableJson(existing) === stableJson(tool)) ||
              (tool.kind === "mcp" && lapsedCarriedIds.has(tool.id))),
        );
        const retainedIds = new Set(retainedUnavailableRefs.map((tool) => tool.id));
        const validatedCurrentRefs = validateToolRefs(
          explicitRequest.tools.filter((tool) => !retainedIds.has(tool.id)),
          runtimeSettings,
        );
        const validatedTools = explicitRequest.tools.filter(
          (tool) =>
            retainedUnavailableRefs.includes(tool) ||
            validatedCurrentRefs.some((validated) => validated.id === tool.id),
        );
        const validatedIds = new Set(validatedTools.map((tool) => `${tool.kind}:${tool.id}`));
        const unknown = explicitRequest.tools.find(
          (tool) => !validatedIds.has(`${tool.kind}:${tool.id}`),
        );
        if (unknown) {
          throw new HTTPException(422, {
            message: `unknown MCP server id: ${unknown.id}`,
          });
        }
        return withFirstPartyTools(validatedTools, runtimeSettings);
      })()
    : null;
  const deploymentFirstPartyMcpToolPolicy = resolveFirstPartyMcpToolPolicy(deps.settings);
  // Echoing the session's stored catalog (or create defaults) can include a
  // tool the deployment later removed. Runtime already strips those; failing
  // the whole connector save would block unrelated MCP toggles. A newly added
  // disabled tool, however, is explicit intent and fails rather than vanishing.
  if (explicitRequest) {
    requireDeploymentFirstPartyMcpTools(
      explicitRequest.firstPartyMcpTools,
      deploymentFirstPartyMcpToolPolicy.allowed,
      [
        // A session without a stored selection was shown the unfiltered defaults.
        ...(existingSession.firstPartyMcpTools ??
          deps.settings.defaultFirstPartyMcpTools ??
          DEFAULT_FIRST_PARTY_MCP_TOOLS),
        ...(workspaceSessionToolDefaults?.firstPartyMcpTools ?? []),
        ...(existingSession.toolPolicy.firstPartyAdditions ?? []),
      ],
    );
  }
  const explicitRequestedFirstPartyTools = explicitRequest
    ? allowedFirstPartyMcpToolsForSession(deps.settings, explicitRequest.firstPartyMcpTools)
    : null;
  const workspaceDefaultTools = withFirstPartyTools(
    withWorkspaceDefaultMcpTools(
      [],
      deps.settings,
      capabilityRuntimeSettings,
      workspaceSessionToolDefaults,
    ),
    runtimeSettings,
  );
  const workspaceDefaultFirstPartyTools = defaultFirstPartyMcpToolsForSession(
    deps.settings,
    workspaceSessionToolDefaults?.firstPartyMcpTools,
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

      let nextTools: ToolRef[];
      let nextFirstPartyMcpTools: FirstPartyMcpToolName[];
      let nextPolicy: SessionToolPolicy;
      // Guaranteed additions belong to the session, not to one tool choice: an
      // explicit edit stops applying them and a reset to defaults restores them.
      // The tools a connector brought leave with the connectors a reset takes out.
      const keptFirstPartyAdditions = (session.toolPolicy.firstPartyAdditions ?? []).filter(
        (tool) =>
          requestedMode !== "workspace_default" ||
          connectorOnlyEdit ||
          !isConnectorFirstPartyTool(tool),
      );
      const sessionFirstPartyAdditions = keptFirstPartyAdditions.length
        ? { firstPartyAdditions: keptFirstPartyAdditions }
        : {};
      // A connector edit on a chat that follows the built-in defaults: null
      // when this isn't one, else the tools the connector itself brings.
      const connectorAdditions =
        explicitRequest && session.toolPolicy.firstPartyMode === "workspace_default"
          ? connectorEditFirstPartyAdditions({
              shown: allowedFirstPartyMcpToolsForSession(deps.settings, session.firstPartyMcpTools),
              requested: explicitRequestedFirstPartyTools!,
              connectorsChanged: connectorSelectionChanged(
                session,
                explicitRequestedTools!,
                sessionToolPolicyCeiling(
                  session,
                  deps.settings,
                  runtimeSettings,
                  workspaceSessionToolDefaults,
                ).tools,
              ),
            })
          : null;
      if (session.parentSessionId) {
        const parent = await context.getLockedSession(session.parentSessionId);
        if (!parent) {
          throw new HTTPException(409, {
            message: "parent session is no longer available",
          });
        }
        const parentTracksWorkspaceDefaults = parent.toolPolicy?.mode === "workspace_default";
        const { tools: parentEffective, firstPartyMcpTools: parentFirstPartyMcpTools } =
          sessionToolPolicyCeiling(
            parent,
            deps.settings,
            runtimeSettings,
            workspaceSessionToolDefaults,
          );
        if (requestedMode === "workspace_default") {
          if (!parentTracksWorkspaceDefaults) {
            throw new HTTPException(403, {
              message:
                "a child may adopt workspace defaults only while its parent tracks workspace defaults",
            });
          }
          nextTools = parentEffective;
          nextFirstPartyMcpTools = parentFirstPartyMcpTools;
          nextPolicy = {
            mode: "workspace_default",
            inheritedFromSessionId: parent.id,
            ...(parent.toolPolicy.firstPartyMode === "workspace_default"
              ? {
                  firstPartyMode: "workspace_default" as const,
                  ...(parent.toolPolicy.firstPartyAdditions?.length
                    ? { firstPartyAdditions: [...parent.toolPolicy.firstPartyAdditions] }
                    : {}),
                }
              : {}),
            ...defaultPolicyExclusions([
              ...(parent.toolPolicy.excludedMcpServerIds ?? []),
              ...requestedExclusions,
            ]),
          };
        } else {
          nextTools = explicitRequestedTools!;
          assertToolRefsSubset(
            nextTools,
            parentEffective,
            "session tools may only narrow the parent session tool policy",
          );
          const parentFirstPartySet = new Set(parentFirstPartyMcpTools);
          const widenedFirstPartyTool = (
            connectorAdditions ?? explicitRequestedFirstPartyTools!
          ).find((tool) => !parentFirstPartySet.has(tool));
          if (widenedFirstPartyTool) {
            throw new HTTPException(403, {
              message: `session first-party tools may only narrow the parent policy: ${widenedFirstPartyTool}`,
            });
          }
          nextFirstPartyMcpTools = explicitRequestedFirstPartyTools!;
          nextPolicy = {
            mode: "explicit",
            inheritedFromSessionId: parent.id,
          };
        }
      } else {
        nextTools =
          requestedMode === "workspace_default" ? workspaceDefaultTools : explicitRequestedTools!;
        nextFirstPartyMcpTools =
          requestedMode === "workspace_default"
            ? [
                ...new Set([
                  ...workspaceDefaultFirstPartyTools,
                  ...keptFirstPartyAdditions.filter((tool) =>
                    deploymentFirstPartyMcpToolPolicy.allowed.includes(tool),
                  ),
                ]),
              ]
            : explicitRequestedFirstPartyTools!;
        nextPolicy = {
          mode: requestedMode,
          inheritedFromSessionId: null,
          ...sessionFirstPartyAdditions,
          ...(requestedMode === "workspace_default"
            ? {
                firstPartyMode: "workspace_default" as const,
                ...defaultPolicyExclusions(requestedExclusions),
              }
            : {}),
        };
      }
      if (connectorOnlyEdit) {
        if (session.toolPolicy.mode !== "workspace_default") {
          throw new HTTPException(409, {
            message: "adopt workspace defaults before editing connector exclusions",
          });
        }
        // A connector switch never rewrites built-in tool choices or selected refs.
        nextTools = session.tools;
        nextFirstPartyMcpTools = [
          ...(session.firstPartyMcpTools ?? deploymentFirstPartyMcpToolPolicy.default),
        ];
        delete nextPolicy.firstPartyMode;
        if (session.toolPolicy.firstPartyMode) {
          nextPolicy.firstPartyMode = session.toolPolicy.firstPartyMode;
        }
      }
      if (connectorAdditions) {
        // Changing connectors leaves the built-in tools alone: the chat keeps
        // following the defaults, plus the tools its own connectors brought.
        nextFirstPartyMcpTools = [
          ...new Set([...session.firstPartyMcpTools, ...connectorAdditions]),
        ];
        nextPolicy = {
          ...nextPolicy,
          ...sessionFirstPartyAdditions,
          firstPartyMode: "workspace_default",
        };
      }
      if (!connectorOnlyEdit) {
        nextTools = withoutExcludedMcpServers(nextTools, nextPolicy.excludedMcpServerIds);
      }
      if (session.agent) {
        // The agent configuration is the ceiling of a configured session's
        // legacy tool columns: a tool-policy edit can narrow within it but
        // never re-add a tool of a capability the configuration turns off.
        const clamped = applySessionAgentConfigWriteThrough({
          config: session.agent,
          firstPartyMcpTools: nextFirstPartyMcpTools,
          tools: nextTools,
          toolPolicy: nextPolicy,
          productServerIds: [
            ...session.mcpServers.map((server) => server.id),
            ...(explicitRequest ? explicitRequest.tools.map((tool) => tool.id) : []),
          ],
        });
        nextFirstPartyMcpTools = clamped.firstPartyMcpTools;
        nextTools = clamped.tools;
        nextPolicy = clamped.toolPolicy;
      }
      const keptConnectorAdditions = connectorAdditions?.filter((tool) =>
        nextFirstPartyMcpTools.includes(tool),
      );
      if (keptConnectorAdditions?.length) {
        nextPolicy = {
          ...nextPolicy,
          firstPartyAdditions: [
            ...new Set([
              ...(session.toolPolicy.firstPartyAdditions ?? []),
              ...keptConnectorAdditions,
            ]),
          ],
        };
      }
      if (agentAttemptCaller && !session.parentSessionId) {
        if (
          nextPolicy.firstPartyMode === "workspace_default" &&
          session.toolPolicy.firstPartyMode !== "workspace_default"
        ) {
          throw new HTTPException(403, {
            message: "an agent may not replace a pinned built-in selection with future defaults",
          });
        }
        // A human or API key may widen a top-level session; a live agent
        // attempt may only narrow relative to the session's CURRENT
        // effective policy, in either mode. Adopting workspace defaults is a
        // widen whenever it adds a server or tool the session does not hold.
        const sessionTracksWorkspaceDefaults = session.toolPolicy?.mode === "workspace_default";
        const currentEffectiveTools = withFirstPartyTools(
          sessionTracksWorkspaceDefaults
            ? withWorkspaceDefaultMcpTools(
                availableToolRefs(session.tools, runtimeSettings),
                deps.settings,
                runtimeSettings,
                workspaceSessionToolDefaults,
              )
            : session.tools,
          runtimeSettings,
        );
        const currentAllowedTools = withoutExcludedMcpServers(
          currentEffectiveTools,
          session.toolPolicy.excludedMcpServerIds,
        );
        const nextEffectiveTools =
          nextPolicy.mode === "workspace_default"
            ? withFirstPartyTools(
                withWorkspaceDefaultMcpTools(
                  availableToolRefs(nextTools, runtimeSettings),
                  deps.settings,
                  runtimeSettings,
                  workspaceSessionToolDefaults,
                ),
                runtimeSettings,
              )
            : nextTools;
        if (
          nextPolicy.mode === "workspace_default" &&
          (session.toolPolicy.excludedMcpServerIds ?? []).some(
            (id) => !nextPolicy.excludedMcpServerIds?.includes(id),
          )
        ) {
          throw new HTTPException(403, {
            message: "an agent may not remove session connector exclusions",
          });
        }
        assertToolRefsSubset(
          withoutExcludedMcpServers(nextEffectiveTools, nextPolicy.excludedMcpServerIds),
          currentAllowedTools,
          "an agent may only narrow its session tool policy",
        );
        const currentFirstPartyCeiling = effectiveFirstPartyMcpToolCeiling(
          resolveSessionFirstPartyMcpTools(deps.settings, session, workspace.settings),
          deploymentFirstPartyMcpToolPolicy,
        );
        const widenedFirstPartyTool = (keptConnectorAdditions ?? nextFirstPartyMcpTools).find(
          (tool) => !currentFirstPartyCeiling.has(tool),
        );
        if (widenedFirstPartyTool) {
          throw new HTTPException(403, {
            message: `an agent may only narrow its session first-party tools: ${widenedFirstPartyTool}`,
          });
        }
      }

      const currentFirstPartyMcpPermissions = [
        ...(session.firstPartyMcpPermissions ?? DEFAULT_FIRST_PARTY_MCP_PERMISSIONS),
      ];
      // What the chat already holds may stay; an organization power it gains
      // needs the caller's own organization grant.
      if (requestedFirstPartyMcpPermissions)
        requireAgentOrganizationPermissionsHeld(
          authorization,
          grant,
          requestedFirstPartyMcpPermissions.filter(
            (permission) => !currentFirstPartyMcpPermissions.includes(permission),
          ),
        );
      if (requestedFirstPartyMcpPermissions && session.parentSessionId) {
        const parent = await context.getLockedSession(session.parentSessionId);
        if (!parent) {
          throw new HTTPException(409, { message: "parent session is no longer available" });
        }
        const parentPermissions =
          parent.firstPartyMcpPermissions ?? DEFAULT_FIRST_PARTY_MCP_PERMISSIONS;
        const widened = requestedFirstPartyMcpPermissions.find(
          (permission) => !hasPermission(parentPermissions, permission),
        );
        if (widened) {
          throw new HTTPException(403, {
            message: `child first-party MCP permissions may only narrow the parent session grant: ${widened}`,
          });
        }
      }
      if (requestedFirstPartyMcpPermissions && agentAttemptCaller) {
        const widened = requestedFirstPartyMcpPermissions.find(
          (permission) => !hasPermission(currentFirstPartyMcpPermissions, permission),
        );
        if (widened) {
          throw new HTTPException(403, {
            message: `an agent may only narrow its session first-party permissions: ${widened}`,
          });
        }
      }
      // An equal set (in any order) keeps the stored value, so restating the
      // default never pins it.
      const permissionsChanged =
        requestedFirstPartyMcpPermissions !== null &&
        stableJson([...requestedFirstPartyMcpPermissions].sort()) !==
          stableJson([...currentFirstPartyMcpPermissions].sort());
      const nextFirstPartyMcpPermissions = permissionsChanged
        ? requestedFirstPartyMcpPermissions!
        : currentFirstPartyMcpPermissions;

      const currentPolicy = session.toolPolicy;
      // JSONB normalizes object-key order on the round trip, so plain
      // JSON.stringify would turn an identical retry into a second mutation
      // (and version bump) merely because the persisted key order differs from
      // the request object. Compare canonical JSON instead.
      const unchanged =
        stableJson({
          tools: session.tools,
          firstPartyMcpTools:
            session.firstPartyMcpTools ?? deploymentFirstPartyMcpToolPolicy.default,
          policy: currentPolicy,
        }) ===
        stableJson({
          tools: nextTools,
          firstPartyMcpTools: nextFirstPartyMcpTools,
          policy: nextPolicy,
        });
      if (unchanged && !permissionsChanged) {
        return { events: [] };
      }

      const nextVersion = currentVersion + 1;
      return {
        events: [
          {
            type: "session.tool_policy.updated" as const,
            payload: {
              before: toolPolicyAuditSnapshot(
                session,
                session.tools,
                [...(session.firstPartyMcpTools ?? deploymentFirstPartyMcpToolPolicy.default)],
                currentPolicy,
                currentFirstPartyMcpPermissions,
              ),
              after: toolPolicyAuditSnapshot(
                session,
                nextTools,
                nextFirstPartyMcpTools,
                nextPolicy,
                nextFirstPartyMcpPermissions,
              ),
              version: nextVersion,
              effectiveFrom: "next_attempt",
            },
          },
        ],
        update: {
          tools: nextTools,
          firstPartyMcpTools: nextFirstPartyMcpTools,
          toolPolicy: nextPolicy,
          toolPolicyVersion: nextVersion,
          expectedToolPolicyVersion: request.expectedVersion,
          ...(permissionsChanged ? { firstPartyMcpPermissions: nextFirstPartyMcpPermissions } : {}),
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
