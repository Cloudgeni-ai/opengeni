import {
  agentCloudIdentitiesFrom,
  agentRepositoriesFrom,
  AgentSkillRef,
  AgentToolPermissionRule,
  ReasoningEffort,
  SessionAvatar,
  slackAgentHandle,
  slackAgentNameKey,
  type Agent,
  type AgentChat,
  type AgentRevision,
  type AgentSlackAvailability,
  type AgentSummary,
  type AgentVisibility,
  type AccessGrant,
} from "@opengeni/contracts";
import type {
  AgentChatRecord,
  AgentRecord,
  AgentRevisionRecord,
  AgentSlackInstallRecord,
  AudienceSubjects,
  Database,
} from "@opengeni/db";
import { hasPermission } from "../access";
import { audienceSubjectsForGrant } from "./scheduled-task-audience";

/**
 * Agents (docs/agents.md): who may see and change one, and how it reads.
 *
 * A shared (`workspace`) agent is for everyone in its home workspace and
 * works in every Slack workspace linked to it; an Only me (`private`) one
 * exists only for its owner, like an Only me chat. "Anyone in <organization>"
 * (`organization`) is a shared agent that full members of its organization may
 * also use from chat integrations; choosing it needs an organization admin,
 * decided by the caller from the request. Whoever made an agent and the admins
 * of its workspace may change it (a workspace-level caller without a person
 * may too, as with bot templates); a shared agent whose "Who can edit" is
 * everyone in the workspace may be edited by anyone there who can start
 * chats. Who can use or edit it, and deleting it, stay with its creator and
 * admins.
 */

/**
 * Who reads an agent: the person (null for a service) and whose Only me agents
 * they see (null once an agent goes on after that person left), whether they
 * administer the workspace, and whether they may start chats there.
 */
export type AgentViewer = AudienceSubjects & { admin: boolean; contributor: boolean };

/** The person a grant reads agents as (or the person an agent acts for). */
export async function agentViewerForGrant(db: Database, grant: AccessGrant): Promise<AgentViewer> {
  return {
    ...(await audienceSubjectsForGrant(db, grant)),
    admin: hasPermission(grant.permissions, "workspace:admin", grant.permissionMode),
    contributor: hasPermission(grant.permissions, "sessions:create", grant.permissionMode),
  };
}

/** Whether the viewer may see the agent at all. */
export function agentVisibleTo(
  viewer: Pick<AgentViewer, "privateSubject">,
  agent: Pick<AgentRecord, "visibility" | "ownerSubjectId">,
): boolean {
  return (
    agent.visibility === "workspace" ||
    (viewer.privateSubject !== null && agent.ownerSubjectId === viewer.privateSubject)
  );
}

/**
 * Whether the viewer may change who can use or edit the agent, or delete it:
 * its creator, its Only me owner, an admin, or a workspace-level caller.
 */
export function agentManageableBy(
  viewer: AgentViewer,
  agent: Pick<AgentRecord, "visibility" | "ownerSubjectId" | "createdBySubjectId">,
): boolean {
  if (!agentVisibleTo(viewer, agent)) return false;
  if (viewer.admin || viewer.subjectId === null) return true;
  if (!viewer.contributor) return false;
  return (
    viewer.subjectId === agent.createdBySubjectId ||
    (agent.visibility === "private" && viewer.subjectId === agent.ownerSubjectId)
  );
}

/**
 * Whether the viewer may edit the agent (its name, Instructions, Memory, Can
 * use, Skills, triggers): whoever may manage it, and on a shared agent whose
 * "Who can edit" is everyone, anyone in its workspace who can start chats.
 */
export function agentEditableBy(
  viewer: AgentViewer,
  agent: Pick<AgentRecord, "visibility" | "ownerSubjectId" | "createdBySubjectId"> & {
    editAccess?: AgentRecord["editAccess"];
  },
): boolean {
  if (agentManageableBy(viewer, agent)) return true;
  return (
    agentVisibleTo(viewer, agent) &&
    viewer.contributor &&
    agent.visibility === "workspace" &&
    agent.editAccess === "everyone"
  );
}

/**
 * Whether the viewer may make the agent Only me. It then belongs to the
 * person who made it, so only they or an admin may take a shared one away
 * from everyone; an agent no person made has nobody to keep it.
 */
export function agentViewerCanMakePrivate(
  viewer: AgentViewer,
  agent: Pick<AgentRecord, "visibility" | "ownerSubjectId" | "createdBySubjectId">,
): boolean {
  if (agent.visibility === "private") return agentManageableBy(viewer, agent);
  if (
    agent.createdBySubjectId === null ||
    agent.createdBySubjectId.startsWith("slack-agent:") ||
    agent.createdBySubjectId.startsWith("teams-agent:")
  ) {
    return false;
  }
  if (!agentManageableBy(viewer, agent)) return false;
  return viewer.admin || viewer.subjectId === agent.createdBySubjectId;
}

/** Who can use an agent, as the API says it. */
export function agentVisibilityValue(
  agent: Pick<AgentRecord, "visibility" | "organizationAccess">,
): AgentVisibility {
  if (agent.visibility === "private") return "private";
  return agent.organizationAccess ? "organization" : "workspace";
}

/**
 * A requested "Who can use it" as stored: the visibility, and whether anyone
 * in the organization can use it.
 */
export function agentVisibilityRecord(visibility: AgentVisibility): {
  visibility: "private" | "workspace";
  organizationAccess: boolean;
} {
  return visibility === "private"
    ? { visibility: "private", organizationAccess: false }
    : { visibility: "workspace", organizationAccess: visibility === "organization" };
}

export type AgentViewContext = {
  viewer: AgentViewer;
  installs: readonly AgentSlackInstallRecord[];
  slackTeamNames: ReadonlyMap<string, string | null>;
  memoryReviewFirst: boolean;
  /** The request carries an organization admin's proof. */
  viewerIsOrganizationAdmin: boolean;
};

function slackAvailability(
  agent: AgentRecord,
  install: AgentSlackInstallRecord,
  teamNames: ReadonlyMap<string, string | null>,
): AgentSlackAvailability {
  return {
    connectionId: install.connectionId,
    slackTeamId: install.slackTeamId,
    slackTeamName: teamNames.get(install.connectionId) ?? null,
    // Slack routes by the installation's name key; an older name stored under
    // another key is reached by that key.
    handle:
      slackAgentNameKey(agent.name) === install.nameKey
        ? slackAgentHandle(agent.name)
        : install.nameKey,
    // Anyone in the organization is the agent's own setting
    // (`agents.organization_access`); installations no longer decide it.
    open: agent.organizationAccess,
    enabledBySubjectId: install.enabledBySubjectId,
    version: install.version,
    createdAt: install.createdAt.toISOString(),
    updatedAt: install.updatedAt.toISOString(),
  };
}

export function agentSlackAvailabilityView(
  agent: AgentRecord,
  install: AgentSlackInstallRecord,
  teamNames: ReadonlyMap<string, string | null>,
): AgentSlackAvailability {
  return slackAvailability(agent, install, teamNames);
}

/**
 * An agent's stored Can use rules, each read through the contract. A rule a
 * later release wrote in a shape this one cannot read is skipped.
 */
export function agentToolPermissionsOf(agent: Pick<AgentRecord, "toolPermissions">) {
  return agent.toolPermissions.flatMap((rule) => {
    const parsed = AgentToolPermissionRule.safeParse(rule);
    return parsed.success ? [parsed.data] : [];
  });
}

/**
 * The rule sets a chat enforces for one agent, each applied on its own with
 * the strictest decision across sets winning. A rule this release can't read
 * fully (for example a permission a later release added) still asks first
 * rather than being ignored: it keeps its connector and tool when readable,
 * else covers every tool of its connector, or of every connector. Those
 * fallbacks form a separate set, so they can only make a call stricter and
 * never outrank a readable Block.
 */
export function agentToolPermissionSetsForEnforcement(
  agent: Pick<AgentRecord, "toolPermissions">,
): AgentToolPermissionRule[][] {
  const readable: AgentToolPermissionRule[] = [];
  const fallbacks: AgentToolPermissionRule[] = [];
  for (const rule of agent.toolPermissions) {
    const parsed = AgentToolPermissionRule.safeParse(rule);
    if (parsed.success) {
      readable.push(parsed.data);
      continue;
    }
    const raw = rule && typeof rule === "object" ? (rule as Record<string, unknown>) : {};
    const fallback = AgentToolPermissionRule.safeParse({ ...raw, permission: "ask" });
    if (fallback.success) {
      fallbacks.push(fallback.data);
      continue;
    }
    const connector = AgentToolPermissionRule.safeParse({
      connector: raw.connector,
      tool: "*",
      permission: "ask",
    });
    fallbacks.push(
      connector.success ? connector.data : { connector: "*", tool: "*", permission: "ask" },
    );
  }
  return fallbacks.length > 0 ? [readable, fallbacks] : [readable];
}

/** The stored reasoning level as the contract reads it. */
export function agentReasoningEffortOf(
  agent: Pick<AgentRecord, "reasoningEffort">,
): ReasoningEffort | null {
  const parsed = ReasoningEffort.safeParse(agent.reasoningEffort);
  return parsed.success ? parsed.data : null;
}

function agentSkillsOf(agent: Pick<AgentRecord, "skills">) {
  return agent.skills.flatMap((skill) => {
    const parsed = AgentSkillRef.safeParse(skill);
    return parsed.success ? [parsed.data] : [];
  });
}

/** An agent as lists show it. */
export function agentSummaryView(agent: AgentRecord, context: AgentViewContext): AgentSummary {
  const avatar = SessionAvatar.safeParse(agent.avatar);
  const canEdit = agentEditableBy(context.viewer, agent);
  return {
    id: agent.id,
    workspaceId: agent.workspaceId,
    name: agent.name,
    description: agent.description,
    avatar: avatar.success ? avatar.data : null,
    visibility: agentVisibilityValue(agent),
    ownerSubjectId: agent.ownerSubjectId,
    editAccess: agent.editAccess,
    model: agent.model,
    reasoningEffort: agentReasoningEffortOf(agent),
    origin: agent.origin,
    sourceSessionId: agent.sourceSessionId,
    createdBySubjectId: agent.createdBySubjectId,
    revision: agent.currentRevision,
    hasFirstMessage: false,
    memory: {
      enabled: agent.memoryEnabled,
      collectionId: agent.memoryCollectionId,
      scope: agent.visibility === "private" ? "personal" : "workspace",
      reviewFirst: context.memoryReviewFirst,
    },
    toolPermissions: agentToolPermissionsOf(agent),
    skills: agentSkillsOf(agent),
    repositories: agentRepositoriesFrom(agent.repositories),
    cloudIdentities: agentCloudIdentitiesFrom(agent.cloudIdentities),
    templateKey: agent.templateKey,
    slack: context.installs
      .filter((install) => install.agentId === agent.id)
      .map((install) => slackAvailability(agent, install, context.slackTeamNames)),
    viewer: {
      canEdit,
      canManage: agentManageableBy(context.viewer, agent),
      canManageSlack: context.viewer.admin && agent.visibility === "workspace",
      canOpenInSlack:
        context.viewer.admin &&
        context.viewerIsOrganizationAdmin &&
        agent.visibility === "workspace",
    },
    version: agent.version,
    createdAt: agent.createdAt.toISOString(),
    updatedAt: agent.updatedAt.toISOString(),
  };
}

/** One agent with its current Instructions (its First message fields are always empty). */
export function agentView(agent: AgentRecord, context: AgentViewContext): Agent {
  return {
    ...agentSummaryView(agent, context),
    instructions: agent.content?.instructions ?? "",
    firstMessage: "",
    revisionCreatedBySubjectId: agent.content?.createdBySubjectId ?? null,
    revisionCreatedAt: (agent.content?.createdAt ?? agent.updatedAt).toISOString(),
  };
}

export function agentRevisionView(revision: AgentRevisionRecord): AgentRevision {
  return {
    revision: revision.revision,
    name: revision.name,
    description: revision.description,
    instructions: revision.instructions,
    firstMessage: "",
    createdBySubjectId: revision.createdBySubjectId,
    createdAt: revision.createdAt.toISOString(),
  };
}

export function agentChatView(chat: AgentChatRecord): AgentChat {
  return {
    sessionId: chat.sessionId,
    title: chat.title,
    visibility: chat.visibility,
    createdBySubjectId: chat.createdBySubjectId,
    source: chat.slack ? "slack" : "app",
    slack: chat.slack,
    createdAt: chat.createdAt.toISOString(),
    updatedAt: chat.updatedAt.toISOString(),
  };
}
