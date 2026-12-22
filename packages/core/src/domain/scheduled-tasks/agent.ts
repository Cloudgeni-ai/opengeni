import {
  type FirstPartyMcpToolPolicySettings,
  type Settings,
  resolveFirstPartyMcpToolPolicy,
} from "@opengeni/config";
import {
  type AccessGrant,
  type ClaudeProviderAccountAuthoritySnapshotV1,
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  OPENGENI_SLACK_BOT_SESSION_METADATA_KEY,
  type Permission,
  type ScheduledTask,
  type ScheduledTaskAgentConfig,
  type Session,
  SessionSkills,
  type ToolRef,
  type VaultPolicy,
  resolveBundledSkillSelection,
  resolveWorkspaceSessionToolDefaults,
} from "@opengeni/contracts";
import {
  type Database,
  getAgent,
  getNestedAgentDepthDeploymentPolicy,
  getSession,
  getSessionAuthorityProjection,
  requireWorkspace,
  withSessionRlsActorContext,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { isDeepStrictEqual } from "node:util";
import { type AccessGrantAuthorization, hasPermission } from "../../access";
import type { ObjectStorageDependency } from "../../dependencies";
import {
  lockActiveCustomModelForAdmission,
  workspaceCustomModelReference,
} from "../../model-catalog";
import {
  agentPersonalGitHubRepositoryServices,
  resolveAgentPersonalGitHubRepositoryResources,
} from "../agent-personal-github-resources";
import { settingsWithEnabledCapabilityMcpServers } from "../capabilities/runtime-servers";
import { fileOwnerContextForAccess, fileOwnerContextForAgent } from "../file-owner";
import { assertMcpCredentialContentFlowAllowed } from "../mcp-credential-content-flow";
import {
  normalizeResources,
  scheduledTaskRunTools,
  validateFileResources,
  validateGitHubRepositorySelection,
  validateToolRefs,
} from "../resources";
import {
  resolveSessionToolPolicy,
  workspaceSessionToolPolicyDefaultServerIds,
} from "../session-tool-policy";
import {
  assertWorkspaceModelPolicyAllows,
  canonicalConfiguredModel,
  modelUnavailableHttpException,
} from "../sessions/model-policy";
import {
  settingsWithSessionMcpServerInputs,
  validateSessionMcpServersForCreate,
} from "../sessions/mcp-servers";
import {
  hasReservedOpenGeniSlackBotSessionMetadata,
  validateOpenGeniSlackBotConnectionSelection,
} from "../slack-bot";
import { scheduledTaskInitiatorForGrant } from "./pins";

/**
 * Whether a raw scheduled-task payload explicitly set agentConfig.tools.
 * Zod's `.default([])` erases the distinction between "absent" and
 * "explicitly empty", so callers detect it on the raw payload — the same
 * contract sessions use: absent tools mean "give me the workspace defaults
 * (enabled capability MCP servers)", an explicit list (even empty) is taken
 * verbatim.
 */

/** Vault IDs are compared as lowercase text in SQL. */
export function scheduledVaultPolicy(policy: VaultPolicy): VaultPolicy {
  return policy.mode === "all"
    ? { mode: "all" }
    : { mode: "selected", vaultIds: [...new Set(policy.vaultIds.map((id) => id.toLowerCase()))] };
}

export function scheduledTaskToolsProvided(rawPayload: unknown): boolean {
  if (!rawPayload || typeof rawPayload !== "object") {
    return false;
  }
  const agentConfig = (rawPayload as { agentConfig?: unknown }).agentConfig;
  return Boolean(
    agentConfig &&
    typeof agentConfig === "object" &&
    Object.prototype.hasOwnProperty.call(agentConfig, "tools"),
  );
}

/**
 * Only the message survives. The destination chat owns execution: its
 * connectors, and the owner's current accounts resolved at each run. An
 * existing-chat schedule never saves account choices of its own. An agent's
 * automation keeps its agent, which the chat must be bound to.
 */
export function scheduledSessionMessageConfig(
  config: ScheduledTaskAgentConfig,
): ScheduledTaskAgentConfig {
  return {
    ...(config.agentId !== undefined ? { agentId: config.agentId } : {}),
    prompt: config.prompt,
    resources: config.resources,
    tools: [],
    metadata: config.metadata,
    ...(config.approvalTimeoutSeconds !== undefined
      ? { approvalTimeoutSeconds: config.approvalTimeoutSeconds }
      : {}),
  };
}

export function workspaceCustomModelCommitGuard(input: {
  settings: Settings;
  accountId: string;
  workspaceId: string;
  modelId: string;
  claudeAuthoritySnapshot?: ClaudeProviderAccountAuthoritySnapshotV1;
  /** The task an update re-admits (Claude's core route reads its accepted authority). */
  scheduledTaskId?: string;
}): ((tx: Database) => Promise<void>) | undefined {
  const reference = workspaceCustomModelReference(input.settings, input.modelId);
  if (!reference) return undefined;
  return async (tx: Database): Promise<void> => {
    const active = await lockActiveCustomModelForAdmission(tx, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      reference,
      claudeAuthority: input.claudeAuthoritySnapshot
        ? {
            authoritySnapshot: input.claudeAuthoritySnapshot,
            ...(input.scheduledTaskId ? { scheduledTaskId: input.scheduledTaskId } : {}),
          }
        : null,
    });
    if (!active) {
      throw modelUnavailableHttpException(input.modelId);
    }
  };
}

/** Resolve the target's current tool policy before choosing its owner's accounts. */
export async function scheduledConnectionTools(
  db: Database,
  workspaceId: string,
  settings: Settings,
  target: Pick<Session, "tools" | "toolPolicy" | "mcpServers"> | null,
  taskTools: ToolRef[],
  subjectId?: string,
): Promise<ToolRef[]> {
  if (!target) return [...taskTools, { kind: "mcp", id: "opengeni" }];
  return resolveSessionToolPolicy({
    toolPolicy: target.toolPolicy,
    sessionTools: target.tools,
    availableMcpServerIds: [
      "opengeni",
      ...settings.mcpServers.map(({ id }) => id),
      ...target.mcpServers.map(({ id }) => id),
    ],
    // Explicit and inherited selections ignore workspace defaults. Their current
    // registry is already supplied above; account authority is resolved by callers.
    defaultMcpServerIds:
      target.toolPolicy.mode === "workspace_default"
        ? await workspaceSessionToolPolicyDefaultServerIds(db, workspaceId, settings, subjectId)
        : [],
  }).toolRefs;
}

/** The config with a patched agent: an id sets it, null removes it. */
export function withPatchedAgent(
  config: ScheduledTaskAgentConfig,
  agentId: string | null | undefined,
): ScheduledTaskAgentConfig {
  if (agentId === undefined) return config;
  const { agentId: _previous, ...rest } = config;
  return agentId === null ? rest : { ...rest, agentId };
}

export function withoutPatchedAgent<T extends { agentId?: unknown }>(
  patch: T | undefined,
): Omit<T, "agentId"> {
  const { agentId: _agent, ...rest } = patch ?? ({} as T);
  return rest;
}

export async function validateScheduledTaskAgentConfig(input: {
  settings: Settings;
  db: Database;
  objectStorage: ObjectStorageDependency;
  grant: AccessGrant;
  authorization?: AccessGrantAuthorization;
  payload: {
    agentConfig: ScheduledTaskAgentConfig;
    runMode?: string;
    targetSessionId?: string | null | undefined;
  };
  workspaceId: string;
  toolsProvided?: boolean;
  /** Only an already materialized reusable chat may retain unused creation defaults. */
  retainedCreationConfig?: ScheduledTaskAgentConfig;
  /**
   * The connector policy the schedule already follows. An edit that does not
   * name a policy keeps it, so replacing the configuration (for example with
   * the tools a read returned) never turns the defaults into a fixed list.
   */
  existingToolPolicy?: ScheduledTaskAgentConfig["toolPolicy"];
  /** Asks GitHub as the person in All my repositories; tests replace it. */
  githubPersonalFetch?: typeof fetch | undefined;
  /** A new schedule that runs as the workspace: no person's capability connectors. */
  workspaceRun?: boolean | undefined;
}): Promise<ScheduledTaskAgentConfig> {
  const existingChat = input.payload.runMode === "existing_session";
  if (existingChat)
    input = {
      ...input,
      payload: {
        ...input.payload,
        agentConfig: scheduledSessionMessageConfig(input.payload.agentConfig),
      },
      toolsProvided: true,
    };
  const unchangedCreationField = (key: keyof ScheduledTaskAgentConfig) =>
    input.retainedCreationConfig !== undefined &&
    isDeepStrictEqual(input.payload.agentConfig[key], input.retainedCreationConfig[key]);
  const actor = scheduledTaskInitiatorForGrant(input.grant).actor;
  const parent =
    actor && !existingChat ? await getSession(input.db, input.workspaceId, actor.sessionId) : null;
  if (!existingChat && actor && (!parent || parent.accountId !== input.grant.accountId)) {
    throw new HTTPException(403, {
      message: "Scheduled Skill selection requires the creating agent's session",
    });
  }
  let bundledSkillIds: ScheduledTaskAgentConfig["bundledSkillIds"];
  try {
    bundledSkillIds = existingChat
      ? undefined
      : unchangedCreationField("bundledSkillIds")
        ? input.payload.agentConfig.bundledSkillIds
        : resolveBundledSkillSelection(
            input.payload.agentConfig.bundledSkillIds,
            parent?.bundledSkillIds,
          );
  } catch (error) {
    throw new HTTPException(422, {
      message: error instanceof Error ? error.message : "Invalid bundled Skill selection",
    });
  }
  // Reject a curated-out model before touching the DB: a scheduled task is a
  // session the worker runs later, so it must pass the same allow-list as the
  // session choke points (a `scheduled_tasks:manage` holder could otherwise set
  // a model the host does not expose). An omitted model inherits the host
  // default downstream, which is always configured.
  const model = unchangedCreationField("model")
    ? input.payload.agentConfig.model
    : canonicalConfiguredModel(input.settings, input.payload.agentConfig.model);
  // Same policy vetting as the session choke points; an omitted model flows
  // through session creation later, where the effective default is vetted.
  if (!unchangedCreationField("model"))
    await assertWorkspaceModelPolicyAllows(input.db, input.settings, input.workspaceId, model);
  // An agent may name a repository as the person with just uri, ref and
  // connectionType; its own turn's Your GitHub delegation fills in the rest.
  const resources = normalizeResources(
    await resolveAgentPersonalGitHubRepositoryResources({
      grant: input.grant,
      workspaceId: input.workspaceId,
      settings: input.settings,
      resources: input.payload.agentConfig.resources ?? [],
      services: agentPersonalGitHubRepositoryServices({
        db: input.db,
        settings: input.settings,
        workspaceId: input.workspaceId,
        accountId: input.grant.accountId,
        githubPersonalFetch: input.githubPersonalFetch,
      }),
    }),
  );
  const runtimeSettings = await settingsWithEnabledCapabilityMcpServers(
    input.db,
    input.workspaceId,
    input.settings,
    input.workspaceRun ? {} : { subjectId: input.grant.subjectId },
  );
  const retainTools = unchangedCreationField("tools");
  const requestedTools = retainTools
    ? input.payload.agentConfig.tools
    : // Tools may name the servers the task attaches to each chat it starts, as
      // a session create's may; those servers are validated below.
      validateToolRefs(
        input.payload.agentConfig.tools ?? [],
        settingsWithSessionMcpServerInputs(
          runtimeSettings,
          input.payload.agentConfig.mcpServers ?? [],
        ),
      );
  const workspace = await requireWorkspace(input.db, input.workspaceId);
  if (
    parent?.tenancy?.visibility === "private" &&
    workspace.kind !== "personal" &&
    input.payload.runMode !== "existing_session" &&
    !input.payload.targetSessionId
  ) {
    throw new HTTPException(422, {
      message:
        "Schedule this private chat as the existing-session target, or create the task in your Personal workspace.",
    });
  }
  const workspaceSessionToolDefaults = resolveWorkspaceSessionToolDefaults(workspace.settings);
  // A schedule that starts its own session and whose creator did not choose
  // tools follows the workspace's default connectors at each run, exactly
  // like a new chat: nothing about the defaults is copied into the schedule,
  // so a connector the workspace adds later reaches its next run. A request
  // may also say so explicitly (`toolPolicy`), with the defaults a person
  // turned off; its `tools` are then added on top. An edit keeps the policy
  // the schedule already follows. Only a new schedule created with a list of
  // tools and no policy gets exactly that list.
  const toolPolicy = existingChat
    ? undefined
    : (input.payload.agentConfig.toolPolicy ??
      input.existingToolPolicy ??
      (retainTools || (input.toolsProvided ?? true)
        ? undefined
        : { mode: "workspace_default" as const, excludedMcpServerIds: [] }));
  const tools = requestedTools;
  const prompt = input.payload.agentConfig.prompt.trim();
  if (!prompt) {
    throw new HTTPException(422, { message: "scheduled task prompt is required" });
  }
  if (hasReservedOpenGeniSlackBotSessionMetadata(input.payload.agentConfig.metadata)) {
    throw new HTTPException(422, {
      message: `${OPENGENI_SLACK_BOT_SESSION_METADATA_KEY} is reserved for scheduler routing`,
    });
  }
  await validateGitHubRepositorySelection(input.db, input.workspaceId, resources);
  if (resources.some((resource) => resource.kind === "file") && !input.objectStorage) {
    throw new HTTPException(503, { message: "object storage is not configured" });
  }
  const fileActor =
    resources.some((resource) => resource.kind === "file") &&
    hasPermission(input.grant.permissions, "files:read")
      ? input.authorization
        ? await fileOwnerContextForAccess({ db: input.db }, input.authorization, "files:read")
        : input.grant.principalKind === "agent_attempt"
          ? await fileOwnerContextForAgent({ db: input.db }, input.grant, "files:read")
          : { subjectId: input.grant.subjectId, privateFileOwnerSubjectId: null }
      : { subjectId: input.grant.subjectId, privateFileOwnerSubjectId: null };
  await withSessionRlsActorContext(fileActor, async () => {
    const target =
      input.payload.targetSessionId && input.payload.runMode !== "new_session_per_run"
        ? await getSessionAuthorityProjection(
            input.db,
            input.workspaceId,
            input.payload.targetSessionId,
          )
        : null;
    const privateDestination =
      (target?.visibility === "user_private" &&
        target.ownerSubjectId === fileActor.privateFileOwnerSubjectId) ||
      (target?.memoryScope === "user" &&
        target.scopeSubjectId === fileActor.privateFileOwnerSubjectId);
    await validateFileResources(
      input.db,
      input.grant.accountId,
      input.workspaceId,
      input.grant.subjectId,
      resources,
      {
        ...fileActor,
        privateFileOwnerSubjectId: privateDestination
          ? (fileActor.privateFileOwnerSubjectId ?? null)
          : null,
      },
    );
  });
  if (input.payload.agentConfig.slackBotConnectionId) {
    await validateOpenGeniSlackBotConnectionSelection(
      input.db,
      input.grant,
      input.workspaceId,
      input.payload.agentConfig.slackBotConnectionId,
    );
  }
  const requestedMaxDepth = input.payload.agentConfig.maxNestedAgentDepth;
  // Servers attached to each chat the task starts pass the same checks as a
  // session-create attach. They carry no static headers.
  const mcpServers = input.payload.agentConfig.mcpServers;
  if (mcpServers?.length && !unchangedCreationField("mcpServers")) {
    validateSessionMcpServersForCreate(runtimeSettings, input.grant, mcpServers);
    for (const server of mcpServers) {
      await assertMcpCredentialContentFlowAllowed(input.db, {
        target: { accountId: input.grant.accountId, workspaceId: input.workspaceId },
        url: server.url,
      });
    }
  }
  if (requestedMaxDepth !== undefined && !unchangedCreationField("maxNestedAgentDepth")) {
    const workspaceMaxDepth = workspace.settings.maxNestedAgentDepth;
    const deploymentPolicy = await getNestedAgentDepthDeploymentPolicy(input.db);
    const inheritedMaxDepth =
      typeof workspaceMaxDepth === "number"
        ? workspaceMaxDepth
        : deploymentPolicy.maxNestedAgentDepth;
    if (
      requestedMaxDepth > inheritedMaxDepth &&
      !hasPermission(input.grant.permissions, "workspace:admin")
    ) {
      throw new HTTPException(403, {
        message: `scheduled task maxNestedAgentDepth ${requestedMaxDepth} exceeds inherited limit ${inheritedMaxDepth}; only a workspace admin can raise it`,
      });
    }
  }
  const { toolPolicy: _requestedToolPolicy, ...requestedConfig } = input.payload.agentConfig;
  // Inline Skills are validated like a session create's and stored normalized.
  let skills: ScheduledTaskAgentConfig["skills"];
  if (requestedConfig.skills !== undefined) {
    const parsed = SessionSkills.safeParse(requestedConfig.skills);
    if (!parsed.success) {
      throw new HTTPException(422, {
        message: `agentConfig.skills is invalid: ${parsed.error.issues[0]?.message ?? "invalid Skill"}`,
      });
    }
    skills = parsed.data;
  }
  const validated = {
    ...requestedConfig,
    ...(skills !== undefined ? { skills } : {}),
    ...(bundledSkillIds !== undefined ? { bundledSkillIds } : {}),
    ...(model === undefined || model === null ? {} : { model }),
    prompt,
    resources,
    tools,
    ...(toolPolicy ? { toolPolicy } : {}),
  };
  // Incident preflight names the connectors it needs; judge it on what a run
  // would get now, including the defaults the schedule follows.
  validateIncidentTelemetryPreflightSelection(input.settings, {
    ...validated,
    tools: scheduledTaskRunTools({
      agentConfig: validated,
      settings: input.settings,
      runtimeSettings,
      workspaceDefaults: workspaceSessionToolDefaults,
    }),
  });
  return existingChat ? scheduledSessionMessageConfig(validated) : validated;
}

/**
 * Static incident-telemetry admission validates only already-selected task
 * authority. It never discovers a resource, reads a variable value, probes a
 * provider, or treats ambient worker credentials as responder capability.
 * Mutable rig/variable-set metadata is revalidated again at dispatch.
 */
export function validateIncidentTelemetryPreflightSelection(
  settings: FirstPartyMcpToolPolicySettings,
  agentConfig: ScheduledTaskAgentConfig,
): void {
  const executionClass = agentConfig.executionClass;
  const preflight = agentConfig.incidentTelemetryPreflight;
  if (executionClass === undefined && preflight === undefined) return;
  if (executionClass !== "incident_telemetry" || !preflight) {
    throw new HTTPException(422, {
      message:
        "executionClass=incident_telemetry and incidentTelemetryPreflight must be configured together",
    });
  }

  for (const required of preflight.requiredResources) {
    if (!agentConfig.resources.some((selected) => isDeepStrictEqual(selected, required))) {
      throw new HTTPException(422, {
        message: "incidentTelemetryPreflight.requiredResources must be exact selected resources",
      });
    }
  }

  const selectedMcpServerIds = new Set(agentConfig.tools.map((tool) => tool.id));
  // Scheduled dispatch always attaches the first-party Opengeni MCP server.
  selectedMcpServerIds.add("opengeni");
  if (preflight.requiredMcpServerIds.some((id) => !selectedMcpServerIds.has(id))) {
    throw new HTTPException(422, {
      message: "incidentTelemetryPreflight.requiredMcpServerIds must be exact selected MCP servers",
    });
  }

  const selectedFirstPartyTools = new Set(resolveFirstPartyMcpToolPolicy(settings).default);
  if (preflight.requiredFirstPartyMcpTools.some((tool) => !selectedFirstPartyTools.has(tool))) {
    throw new HTTPException(422, {
      message:
        "incidentTelemetryPreflight.requiredFirstPartyMcpTools must be present in the selected first-party tool policy",
    });
  }

  const selectedFirstPartyPermissions = new Set<Permission>(DEFAULT_FIRST_PARTY_MCP_PERMISSIONS);
  if (
    (preflight.requiredFirstPartyMcpPermissions ?? []).some(
      (permission) => !selectedFirstPartyPermissions.has(permission),
    )
  ) {
    throw new HTTPException(422, {
      message:
        "incidentTelemetryPreflight.requiredFirstPartyMcpPermissions must be present in the scheduled responder permission policy",
    });
  }

  const route = preflight.dataSource.route;
  if (route.kind === "mcp" && !selectedMcpServerIds.has(route.serverId)) {
    throw new HTTPException(422, {
      message: "incidentTelemetryPreflight.dataSource.route must use a selected MCP server",
    });
  }
  if (route.kind === "first_party" && !selectedFirstPartyTools.has(route.tool)) {
    throw new HTTPException(422, {
      message: "incidentTelemetryPreflight.dataSource.route must use a selected first-party tool",
    });
  }
  if (route.kind === "vault") {
    const declaredVaults = new Set(preflight.requiredVaultNames);
    const declaredSecrets = new Set(preflight.requiredSecretNames);
    if (
      !declaredVaults.has(route.vaultName) ||
      route.secretNames.some((name) => !declaredSecrets.has(name))
    ) {
      throw new HTTPException(422, {
        message:
          "incidentTelemetryPreflight.dataSource.route vault metadata must be declared as required",
      });
    }
  }
  if (route.kind === "rig_credential_hook") {
    if (!preflight.requiredRig?.credentialHookIds.includes(route.credentialHookId)) {
      throw new HTTPException(422, {
        message:
          "incidentTelemetryPreflight.dataSource.route rig hook must be declared as required",
      });
    }
  }
}

/**
 * An automation that starts chats with an agent (its "Starts when"): the
 * agent must be one of this workspace's that the task's owner can use, and an
 * automation that posts into an existing chat must use a chat bound to that
 * agent (the chat itself is checked as the owner's by the target check).
 * Checked again when each run binds.
 */
export async function validateScheduledTaskAgent(
  db: Database,
  input: {
    grant: AccessGrant;
    agentId: string | undefined;
    runMode: ScheduledTask["runMode"];
    /** The chat an existing-chat automation posts into. */
    targetSession: Pick<Session, "agentId"> | null;
    ownerSubjectId: string | null;
    privateTask: boolean;
  },
): Promise<void> {
  if (!input.agentId) return;
  // A chat's agent never changes, so an existing chat must already be the
  // agent's. A reusable chat is started with the agent and replaced when the
  // automation's agent changes.
  if (input.runMode === "existing_session" && input.targetSession?.agentId !== input.agentId) {
    throw new HTTPException(422, {
      message: "That chat isn't with this agent. Choose one of the agent's chats.",
    });
  }
  const agent = await getAgent(
    db,
    { accountId: input.grant.accountId, workspaceId: input.grant.workspaceId },
    input.agentId,
  );
  const usable =
    agent !== null &&
    (agent.visibility === "workspace" ||
      (input.ownerSubjectId !== null && agent.ownerSubjectId === input.ownerSubjectId));
  if (!usable) {
    throw new HTTPException(422, { message: "That agent is not available in this workspace." });
  }
  if (agent.visibility === "private" && !input.privateTask) {
    throw new HTTPException(422, {
      message: "This agent is Only me, so its automations are Only me too.",
    });
  }
}
