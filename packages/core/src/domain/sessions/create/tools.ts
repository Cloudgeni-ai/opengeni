import {
  type Settings,
  resolveFirstPartyMcpToolPolicy,
  resolveSessionFirstPartyMcpTools,
} from "@opengeni/config";
import {
  type AccessGrant,
  type AgentConfigCreator,
  type CreateSessionRequest,
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  type ResolvedAgentConfig,
  type Session,
  type SessionToolPolicy,
  type ToolRef,
  type TurnExecutionPolicyV1,
  WORKSPACE_KEY_ACCOUNT_LITERAL_PERMISSIONS,
  type Workspace,
  type resolveWorkspaceSessionToolDefaults,
} from "@opengeni/contracts";
import { HTTPException } from "hono/http-exception";
import {
  type AccessGrantAuthorization,
  hasLiteralPermission,
  hasPermission,
  requireAgentOrganizationPermissionsHeld,
  permissionsToHandOn,
  requireExplicitPermissionDelegation,
} from "../../../access";
import { requireDeveloperSetupDelegatedPermissions } from "../../../developer-setup-credential-ceiling";
import { applySessionAgentConfigWriteThrough } from "../../agent-config-resolution";
import { agentSetupChatPermissions } from "../../agent-setups";
import type { externalCreationMetadata } from "../../external-creation-attribution";
import {
  assertToolRefsSubset,
  availableToolRefs,
  withWorkspaceDefaultMcpTools,
} from "../../resources";
import type { unattendedRequestGoal } from "../../unattended-request-goal";
import type { SessionCreateRequestOptions } from "../create";
import { resolveFirstPartyMcpToolsForCreate, withFirstPartyTools } from "../first-party-tools";
import {
  type validateSessionMcpServersForCreate,
  withSameRequestSessionMcpServerTools,
} from "../mcp-servers";
import { defaultPolicyExclusions, withoutExcludedMcpServers } from "../request-values";
import { requireSetupChatPermissionsLeft } from "../tool-policy";

/** The MCP servers a new chat may use and the policy that selection follows. */
export function resolveSessionToolSelection({
  payload,
  parentSession,
  workspaceSessionToolDefaults,
  agentConfigCreator,
  agentConfig,
  settings,
  capabilityRuntimeSettings,
  sessionMcpServers,
  runtimeSettings,
  toolsProvided,
  isLapsedToolRef,
  requestedTools,
}: {
  payload: CreateSessionRequest;
  parentSession: Session | null;
  workspaceSessionToolDefaults: ReturnType<typeof resolveWorkspaceSessionToolDefaults>;
  agentConfigCreator: AgentConfigCreator;
  agentConfig: ResolvedAgentConfig | null;
  settings: Settings;
  capabilityRuntimeSettings: Settings;
  sessionMcpServers: ReturnType<typeof validateSessionMcpServersForCreate>;
  runtimeSettings: Settings;
  toolsProvided: boolean;
  isLapsedToolRef: (tool: ToolRef) => boolean;
  requestedTools: ToolRef[];
}) {
  let selectedTools: ToolRef[];
  let toolPolicy: SessionToolPolicy;
  if (parentSession) {
    const parentTracksWorkspaceDefaults = parentSession.toolPolicy?.mode === "workspace_default";
    const parentEffective = withFirstPartyTools(
      parentTracksWorkspaceDefaults
        ? withWorkspaceDefaultMcpTools(
            availableToolRefs(parentSession.tools, runtimeSettings),
            settings,
            runtimeSettings,
            workspaceSessionToolDefaults,
          )
        : parentSession.tools,
      runtimeSettings,
    ).filter(
      (tool) =>
        tool.id === "opengeni" || !parentSession.toolPolicy.excludedMcpServerIds?.includes(tool.id),
    );
    if (toolsProvided) {
      // Every requested ref, a lapsed one included, must already be the
      // parent's: a lapsed ref counts as allowed only when the parent itself
      // keeps it chosen, so a child can't widen through a lapsed connector.
      assertToolRefsSubset(
        requestedTools,
        [
          ...parentEffective,
          ...parentSession.tools.filter(
            (tool) =>
              isLapsedToolRef(tool) &&
              !parentSession.toolPolicy.excludedMcpServerIds?.includes(tool.id),
          ),
        ],
        "child tools may only narrow the parent session tool policy",
      );
      selectedTools = requestedTools;
      toolPolicy = {
        mode: "explicit",
        inheritedFromSessionId: parentSession.id,
      };
    } else {
      selectedTools = parentEffective;
      toolPolicy = {
        mode: parentTracksWorkspaceDefaults ? "workspace_default" : "inherited",
        inheritedFromSessionId: parentSession.id,
        ...defaultPolicyExclusions(parentSession.toolPolicy.excludedMcpServerIds),
      };
    }
  } else if (toolsProvided) {
    selectedTools = requestedTools;
    toolPolicy = { mode: "explicit", inheritedFromSessionId: null };
  } else {
    selectedTools = withWorkspaceDefaultMcpTools(
      requestedTools,
      settings,
      capabilityRuntimeSettings,
      workspaceSessionToolDefaults,
    );
    toolPolicy = { mode: "workspace_default", inheritedFromSessionId: null };
  }
  if (!parentSession) {
    selectedTools = withSameRequestSessionMcpServerTools(
      selectedTools,
      sessionMcpServers.runtimeServers.map((server) => ({
        id: server.id,
        eager: payload.mcpServers.find((input) => input.id === server.id)?.eager,
      })),
    );
  }
  if (payload.excludedMcpServerIds !== undefined) {
    if (toolPolicy.mode !== "workspace_default") {
      throw new HTTPException(403, {
        message: "connector exclusions require workspace-default tools",
      });
    }
    toolPolicy = {
      ...toolPolicy,
      ...defaultPolicyExclusions([
        ...(toolPolicy.excludedMcpServerIds ?? []),
        ...payload.excludedMcpServerIds,
      ]),
    };
  }
  selectedTools = withoutExcludedMcpServers(selectedTools, toolPolicy.excludedMcpServerIds);
  if (agentConfig) {
    // Product refs survive a connectors-off configuration: servers attached to
    // this session, refs the request named, and a parent's explicit refs.
    const productServerIds = new Set<string>([
      ...sessionMcpServers.runtimeServers.map((server) => server.id),
      ...(toolsProvided ? payload.tools.map((tool) => tool.id) : []),
      ...(parentSession && parentSession.toolPolicy.mode !== "workspace_default"
        ? parentSession.tools.map((tool) => tool.id)
        : []),
    ]);
    const writeThrough = applySessionAgentConfigWriteThrough({
      config: agentConfig,
      firstPartyMcpTools: [],
      tools: selectedTools,
      toolPolicy,
      productServerIds,
      ...(toolsProvided && agentConfigCreator !== "slack"
        ? { explicitServerIds: payload.tools.map((tool) => tool.id) }
        : {}),
    });
    selectedTools = writeThrough.tools;
    toolPolicy = writeThrough.toolPolicy;
  }
  return { selectedTools, toolPolicy };
}

/** The first-party permissions a new chat holds: never more than its creator, or its parent. */
export function resolveFirstPartyPermissions({
  grant,
  authorization,
  requestOptions,
  payload,
  creationMetadata,
  parentSession,
  automaticGoal,
  effectiveGoal,
  turnExecutionPolicy,
}: {
  grant: AccessGrant;
  authorization: AccessGrantAuthorization | undefined;
  requestOptions: SessionCreateRequestOptions;
  payload: CreateSessionRequest;
  creationMetadata: ReturnType<typeof externalCreationMetadata>;
  parentSession: Session | null;
  automaticGoal: ReturnType<typeof unattendedRequestGoal>;
  effectiveGoal:
    | NonNullable<CreateSessionRequest["goal"]>
    | ReturnType<typeof unattendedRequestGoal>;
  turnExecutionPolicy: TurnExecutionPolicyV1;
}) {
  // Parent linkage was resolved above, before context validation. A child with
  // no explicit permission override inherits the creating session's effective
  // grant instead of silently expanding to standalone worker defaults.
  // A session's first-party MCP token can carry a non-default permission set
  // (how an operator hands a manager-style session the orchestration tools),
  // but never one out-ranking its creator: every requested permission must be
  // held by the creating grant. A top-level omission keeps the deployment's
  // normal worker defaults. A child omission inherits its creator's exact
  // effective grant, preserving a host/operator's narrowed capability boundary
  // through the whole session tree.
  const parentFirstPartyMcpPermissions = parentSession
    ? [...(parentSession.firstPartyMcpPermissions ?? DEFAULT_FIRST_PARTY_MCP_PERMISSIONS)]
    : null;
  requireDeveloperSetupDelegatedPermissions(turnExecutionPolicy, payload.firstPartyMcpPermissions);
  if (
    parentFirstPartyMcpPermissions &&
    payload.firstPartyMcpPermissions?.some(
      (permission) => !hasPermission(parentFirstPartyMcpPermissions, permission),
    )
  ) {
    throw new HTTPException(403, {
      message: "child first-party MCP permissions may only narrow the parent session grant",
    });
  }
  // What a child inherits is limited to what its person may do at each call it
  // makes, so it is taken from the agent's own permissions. A set the agent
  // names itself never goes beyond what its person may do now.
  const ceiling =
    parentFirstPartyMcpPermissions && !payload.firstPartyMcpPermissions
      ? permissionsToHandOn(grant)
      : grant.permissions;
  // A worker-signed creator may itself carry less authority than its parent
  // session (for example a narrowly delegated spawn token). Inherit the
  // intersection in the shared canonical default order so null/default parent
  // policies cannot expand when runtime signing resolves them. Organization
  // powers are inherited only when the token carries them literally, so a
  // narrowed token leaves them out instead of refusing the child.
  let firstPartyMcpPermissions =
    payload.firstPartyMcpPermissions ??
    (parentFirstPartyMcpPermissions
      ? parentFirstPartyMcpPermissions.filter((permission) =>
          WORKSPACE_KEY_ACCOUNT_LITERAL_PERMISSIONS.includes(permission)
            ? hasLiteralPermission(ceiling, permission)
            : hasPermission(ceiling, permission),
        )
      : grant.permissionMode === "explicit"
        ? DEFAULT_FIRST_PARTY_MCP_PERMISSIONS.filter((permission) =>
            hasPermission(grant.permissions, permission),
          )
        : null);
  if (!parentSession) {
    // A ready-made agent's setup chat adds no automations itself (see
    // agentSetupChatPermissions); its children inherit the narrower set.
    const setupChatPermissions = agentSetupChatPermissions(
      creationMetadata,
      firstPartyMcpPermissions ??
        DEFAULT_FIRST_PARTY_MCP_PERMISSIONS.filter((permission) =>
          hasPermission(grant.permissions, permission),
        ),
    );
    firstPartyMcpPermissions =
      requireSetupChatPermissionsLeft(setupChatPermissions) ?? firstPartyMcpPermissions;
  }
  if (firstPartyMcpPermissions && firstPartyMcpPermissions.length === 0) {
    // An empty set would sign an unusable zero-permission token; the default
    // worker set is expressed by omitting the field.
    throw new HTTPException(422, {
      message:
        "firstPartyMcpPermissions must not be empty; omit it for the default worker permission set",
    });
  }
  requireExplicitPermissionDelegation(
    { permissions: ceiling, permissionMode: grant.permissionMode },
    firstPartyMcpPermissions ?? [],
  );
  // A child keeps what its parent's agent literally holds (that was checked
  // when the parent got it) and the token creating it still carries literally;
  // anything else needs the caller's own grant. A token narrowed below its
  // chat's set never hands a child back what it lacks.
  requireAgentOrganizationPermissionsHeld(
    authorization ?? requestOptions.organizationAuthority,
    grant,
    (firstPartyMcpPermissions ?? []).filter(
      (permission) =>
        !parentFirstPartyMcpPermissions?.includes(permission) ||
        !hasLiteralPermission(grant.permissions, permission),
    ),
  );
  for (const permission of firstPartyMcpPermissions ?? []) {
    if (!hasPermission(ceiling, permission)) {
      throw new HTTPException(403, {
        message: `cannot grant first-party MCP permission beyond the creating grant: ${permission}`,
      });
    }
  }
  // A goal-bearing session with an explicit/effective permission set must
  // already carry goals:manage. Without it the worker cannot stop its own
  // continuation loop, but silently adding it would violate the child
  // authority contract: a child inherits or narrows its creator's exact grant
  // and never gains an unrequested permission. Top-level omission remains the
  // deployment's worker default, which includes the goal tools. Nor does a
  // child get a goal its person may not manage right now.
  if (
    effectiveGoal &&
    firstPartyMcpPermissions &&
    !(
      firstPartyMcpPermissions.includes("goals:manage") &&
      hasPermission(grant.permissions, "goals:manage")
    )
  ) {
    if (effectiveGoal === automaticGoal) effectiveGoal = undefined;
    else
      throw new HTTPException(422, {
        message:
          "goal-bearing sessions require goals:manage in the resulting first-party MCP permission set",
      });
  }
  return { firstPartyMcpPermissions, effectiveGoal };
}

/** The first-party tools a new chat gets, narrowed by its agent's capabilities. */
export function resolveFirstPartyTools({
  grant,
  requestOptions,
  payload,
  parentSession,
  workspace,
  workspaceSessionToolDefaults,
  agentConfigCreator,
  agentConfig,
  settings,
  toolPolicy,
}: {
  grant: AccessGrant;
  requestOptions: SessionCreateRequestOptions;
  payload: CreateSessionRequest;
  parentSession: Session | null;
  workspace: Workspace;
  workspaceSessionToolDefaults: ReturnType<typeof resolveWorkspaceSessionToolDefaults>;
  agentConfigCreator: AgentConfigCreator;
  agentConfig: ResolvedAgentConfig | null;
  settings: Settings;
  toolPolicy: SessionToolPolicy;
}) {
  // Tool visibility is independent from permission authority. A child that
  // omits the field inherits the parent's exact effective selection; a
  // top-level omission selects the workspace's exact default catalog (or the
  // deployment default when the workspace has not configured one).
  const deploymentFirstPartyMcpToolPolicy = resolveFirstPartyMcpToolPolicy(settings);
  const workspaceFirstPartyDefaults = workspaceSessionToolDefaults?.firstPartyMcpTools?.filter(
    (tool) => deploymentFirstPartyMcpToolPolicy.allowed.includes(tool),
  );
  const resolvedCreatorFirstPartyMcpTools = resolveFirstPartyMcpToolsForCreate(
    payload.firstPartyMcpTools,
    parentSession
      ? resolveSessionFirstPartyMcpTools(settings, parentSession, workspace.settings)
      : undefined,
    workspaceFirstPartyDefaults && !parentSession
      ? {
          ...deploymentFirstPartyMcpToolPolicy,
          default: workspaceFirstPartyDefaults,
        }
      : deploymentFirstPartyMcpToolPolicy,
  );
  // Capabilities only narrow the creator's exact legacy selection; "all" keeps it.
  const followsFirstPartyDefaults =
    payload.firstPartyMcpTools === undefined &&
    (!parentSession || parentSession.toolPolicy.firstPartyMode === "workspace_default");
  // A child following defaults keeps its parent's guaranteed additions; a
  // top-level session takes them from its trusted entry point.
  const firstPartyAdditions = followsFirstPartyDefaults
    ? (parentSession
        ? (parentSession.toolPolicy.firstPartyAdditions ?? [])
        : (requestOptions.firstPartyMcpToolAdditions ?? [])
      ).filter((tool) => deploymentFirstPartyMcpToolPolicy.allowed.includes(tool))
    : [];
  if (followsFirstPartyDefaults) {
    toolPolicy = {
      ...toolPolicy,
      firstPartyMode: "workspace_default",
      ...(firstPartyAdditions.length
        ? { firstPartyAdditions: [...new Set(firstPartyAdditions)] }
        : {}),
    };
  }
  const creatorFirstPartyMcpTools = firstPartyAdditions.length
    ? [...new Set([...resolvedCreatorFirstPartyMcpTools, ...firstPartyAdditions])]
    : resolvedCreatorFirstPartyMcpTools;
  const firstPartyMcpTools = applySessionAgentConfigWriteThrough({
    config: agentConfig,
    firstPartyMcpTools: creatorFirstPartyMcpTools,
    // Only an agent's own explicit list is checked strictly against the
    // capabilities: it reads the live tool catalog, so a conflict is its
    // mistake. An API or SDK client was built against a capability map that
    // grows (a tool can move under a capability it turns off), so its list is
    // narrowed to the capabilities like the default selection, never refused.
    // Slack computes its own baseline selection.
    explicitFirstPartyMcpTools:
      agentConfigCreator === "slack" || grant.principalKind !== "agent_attempt"
        ? undefined
        : payload.firstPartyMcpTools,
    tools: [],
    toolPolicy,
    productServerIds: [],
  }).firstPartyMcpTools;
  return { firstPartyMcpTools, toolPolicy };
}
