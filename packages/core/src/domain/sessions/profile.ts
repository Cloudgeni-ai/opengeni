import {
  type AccessGrant,
  type Session,
  type SessionAuthorizationPort,
  type SessionAvatar,
  type SessionSkill,
  SessionSkills,
  type UpdateSessionSkillsRequest,
  normalizeAutomaticSessionTitle,
} from "@opengeni/contracts";
import {
  type Database,
  type SessionLineage,
  type SessionLineageWithoutSkills,
  type SessionSkillsRead,
  SessionToolPolicyVersionConflictError,
  type SetSessionKeepLiveResult,
  type SetSessionUnattendedResult,
  appendSessionEventsWithLockedSessionUpdate,
  getSession,
  getSessionLineage,
  requireSession,
  setSessionKeepLive,
  setSessionUnattendedSetting,
  updateSessionProfileWithEvent,
  updateSessionTitleWithEvent,
} from "@opengeni/db";
import { type EventBus, publishDurableSessionEvents } from "@opengeni/events";
import { HTTPException } from "hono/http-exception";
import { requirePermission } from "../../access/index";
import type { ApiRouteDeps } from "../../dependencies";
import {
  grantHasAgentAttemptAuthority,
  requireSessionAuthorization,
} from "../../session-authorization";
import { refuseMeetingSummaryToolChange } from "./tool-policy";
import { stableJson } from "@opengeni/contracts/values";

/**
 * Shared title-write path for the manual rename route AND both MCP tools
 * (set_session_title / set_other_session_title). The clobber guard lives in
 * the db `updateSessionTitle` UPDATE: an agent write is skipped when a user
 * title already pinned the session. On a real write we emit `session.title_set`
 * exactly like goal mutations emit their events; when nothing changed (agent
 * write blocked by the user lock) we emit nothing. Returns whether a write
 * happened so callers can avoid double work.
 */
export async function updateSessionTitle(
  deps: {
    db: Database;
    bus: EventBus;
    sessionAuthorization?: SessionAuthorizationPort | null;
  },
  grant: AccessGrant,
  sessionId: string,
  title: string,
  source: "user" | "agent",
): Promise<{
  updated: boolean;
  title: string | null;
  relatedSessionAccess: "target" | "root";
}> {
  const { db, bus } = deps;
  const authorization = await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.title.write",
    surface: "core",
  });
  const workspaceId = grant.workspaceId;
  const result = await updateSessionTitleWithEvent(db, {
    workspaceId,
    sessionId,
    title,
    source,
  });
  if (result.events.length > 0) {
    await publishDurableSessionEvents(bus, workspaceId, sessionId, result.events);
  }
  return {
    updated: result.updated,
    title: result.title,
    relatedSessionAccess: authorization?.relatedSessionAccess ?? "root",
  };
}

/**
 * Rename a chat and change its description or avatar: the shared path for the
 * PATCH route and the agent's title tools. Only what is named changes.
 *
 * A rename through this path is a deliberate name, whoever makes it: the
 * agent's title is cleaned like any model-written title, then stored as a
 * chosen name, so automatic titling never replaces it. Only automatic titling
 * (which writes through `updateSessionTitle` directly) is kept off a chosen
 * name. An image avatar must already have been checked by the caller.
 */
export async function updateSessionProfile(
  deps: {
    db: Database;
    bus: EventBus;
    sessionAuthorization?: SessionAuthorizationPort | null;
  },
  grant: AccessGrant,
  sessionId: string,
  change: {
    title?: string | undefined;
    description?: string | null | undefined;
    avatar?: SessionAvatar | null | undefined;
  },
  source: "user" | "agent",
): Promise<{
  titleUpdated: boolean;
  profileUpdated: boolean;
  title: string | null;
  description: string | null;
  avatar: SessionAvatar | null;
  relatedSessionAccess: "target" | "root";
}> {
  let title: string | null = null;
  let titleUpdated = false;
  let relatedSessionAccess: "target" | "root" = "root";
  if (change.title !== undefined) {
    const name = source === "agent" ? normalizeAutomaticSessionTitle(change.title) : change.title;
    if (name !== null) {
      const result = await updateSessionTitle(deps, grant, sessionId, name, "user");
      title = result.title;
      titleUpdated = result.updated;
      relatedSessionAccess = result.relatedSessionAccess;
    }
  }
  if (change.description === undefined && change.avatar === undefined) {
    const current = await getSession(deps.db, grant.workspaceId, sessionId);
    return {
      titleUpdated,
      profileUpdated: false,
      title: title ?? current?.title ?? null,
      description: current?.description ?? null,
      avatar: current?.avatar ?? null,
      relatedSessionAccess,
    };
  }
  const authorization = await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.title.write",
    surface: "core",
  });
  relatedSessionAccess = authorization?.relatedSessionAccess ?? relatedSessionAccess;
  const result = await updateSessionProfileWithEvent(deps.db, {
    workspaceId: grant.workspaceId,
    sessionId,
    ...(change.description !== undefined ? { description: change.description } : {}),
    ...(change.avatar !== undefined ? { avatar: change.avatar } : {}),
    source,
  });
  if (result.events.length > 0) {
    await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, result.events);
  }
  if (title === null) {
    title = (await getSession(deps.db, grant.workspaceId, sessionId))?.title ?? null;
  }
  return {
    titleUpdated,
    profileUpdated: result.updated,
    title,
    description: result.description,
    avatar: result.avatar,
    relatedSessionAccess,
  };
}

/**
 * Set or clear the session's keep-live exemption from the idle-session archive.
 * Archived sessions are read-only and reject the change.
 */
export async function setSessionRetention(
  deps: {
    db: Database;
    sessionAuthorization?: SessionAuthorizationPort | null;
  },
  grant: AccessGrant,
  sessionId: string,
  keepLive: boolean,
): Promise<{
  result: SetSessionKeepLiveResult;
  relatedSessionAccess: "target" | "root";
}> {
  const authorization = await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.retention.write",
    surface: "core",
  });
  const result = await setSessionKeepLive(deps.db, {
    workspaceId: grant.workspaceId,
    sessionId,
    keepLive,
  });
  return { result, relatedSessionAccess: authorization?.relatedSessionAccess ?? "root" };
}

/**
 * Turn a chat's unattended mode on or off ("work without me") from its next
 * turn. An explicit choice: a person's later message does not change it.
 */
export async function setSessionUnattended(
  deps: {
    db: Database;
    sessionAuthorization?: SessionAuthorizationPort | null;
  },
  grant: AccessGrant,
  sessionId: string,
  unattended: boolean,
): Promise<{
  result: SetSessionUnattendedResult;
  relatedSessionAccess: "target" | "root";
}> {
  requirePermission(grant, "sessions:control");
  const authorization = await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.tool_policy.write",
    surface: "core",
  });
  const result = await setSessionUnattendedSetting(deps.db, {
    workspaceId: grant.workspaceId,
    sessionId,
    unattended,
  });
  return { result, relatedSessionAccess: authorization?.relatedSessionAccess ?? "root" };
}

/**
 * Replace the Skills a session carries itself. The worker reads them at the
 * start of every attempt, so the change applies from the next attempt; work
 * already running keeps the Skill index it started with. Shares the
 * tool-policy version (409 when stale) with the other agent-configuration
 * writes. An agent may only remove Skills, never add or change one.
 */
export async function updateSessionSkills(
  deps: {
    db: Database;
    bus: EventBus;
    sessionAuthorization?: SessionAuthorizationPort | null;
  },
  grant: AccessGrant,
  sessionId: string,
  request: UpdateSessionSkillsRequest,
): Promise<Session> {
  await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.tool_policy.write",
    surface: "core",
  });
  requirePermission(grant, "sessions:control");
  await refuseMeetingSummaryToolChange(deps.db, grant.workspaceId, sessionId);
  let skills: SessionSkill[];
  try {
    skills = SessionSkills.parse(request.skills);
  } catch (error) {
    throw new HTTPException(422, {
      message: error instanceof Error ? error.message : "invalid session Skill selection",
    });
  }
  const agentAttemptCaller = grantHasAgentAttemptAuthority(grant);
  const events = await appendSessionEventsWithLockedSessionUpdate(
    deps.db,
    grant.workspaceId,
    sessionId,
    (session) => {
      const currentVersion = session.toolPolicyVersion ?? 1;
      if (request.expectedVersion !== currentVersion) {
        throw new SessionToolPolicyVersionConflictError(currentVersion);
      }
      const current = new Set(session.skills.map((skill) => stableJson(skill)));
      if (agentAttemptCaller && skills.some((skill) => !current.has(stableJson(skill)))) {
        throw new HTTPException(403, {
          message: "An agent can only remove Skills from a session.",
        });
      }
      if (stableJson(session.skills) === stableJson(skills)) return { events: [] };
      const nextVersion = currentVersion + 1;
      return {
        events: [
          {
            type: "session.skills.updated" as const,
            payload: {
              before: session.skills.map((skill) => skill.name),
              after: skills.map((skill) => skill.name),
              version: nextVersion,
              effectiveFrom: "next_attempt",
            },
          },
        ],
        update: {
          skills,
          toolPolicyVersion: nextVersion,
          expectedToolPolicyVersion: request.expectedVersion,
        },
      };
    },
    { activity: "semantic" },
  );
  if (events.length > 0) {
    await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, events);
  }
  return await requireSession(deps.db, grant.workspaceId, sessionId);
}

/** A response that never carries the Skill folders passes `skills: "omit"`. */
export async function readSessionLineage(
  deps: Pick<ApiRouteDeps, "db" | "sessionAuthorization">,
  grant: AccessGrant,
  sessionId: string,
  skills: SessionSkillsRead,
): Promise<SessionLineageWithoutSkills>;

export async function readSessionLineage(
  deps: Pick<ApiRouteDeps, "db" | "sessionAuthorization">,
  grant: AccessGrant,
  sessionId: string,
  skills?: "read",
): Promise<SessionLineage>;

export async function readSessionLineage(
  deps: Pick<ApiRouteDeps, "db" | "sessionAuthorization">,
  grant: AccessGrant,
  sessionId: string,
  skills: SessionSkillsRead = "read",
): Promise<SessionLineage | SessionLineageWithoutSkills> {
  const authorization = await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.lineage.read",
    surface: "core",
  });
  if (authorization?.relatedSessionAccess === "target") {
    const session = await getSession(deps.db, grant.workspaceId, sessionId);
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    return { ancestors: [], children: [], truncated: false };
  }
  const lineage = await getSessionLineage(deps.db, grant.workspaceId, sessionId, skills);
  if (!lineage) {
    throw new HTTPException(404, { message: "session not found" });
  }
  return lineage;
}
