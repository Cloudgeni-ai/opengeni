import type {
  GoalSpec,
  SessionAgentAccess,
  SessionGoalSnapshot,
  SessionMemoryScope,
  SessionScopeSubjectId,
} from "@opengeni/contracts";
import { HTTPException } from "hono/http-exception";

/**
 * Full create-session flow shared by `POST /sessions` and the first-party MCP
 * `session_create` tool: payload validation, resource/tool
 * checks, usage limits, session start, and usage recording. `rawPayload` is
 * the unparsed request body so absent-vs-empty execution-context fields keep
 * their meaning: a child inherits repositories (never files), tools, and MCP
 * servers from its trusted immediate parent when omitted; explicit arrays
 * (including []) win. A
 * top-level create with omitted tools applies workspace-default capability MCPs.
 */
export function resolveChildGoalFromAcceptedSnapshot(
  goal: GoalSpec,
  parentGoalSnapshot: SessionGoalSnapshot,
): GoalSpec {
  const inheritedRootConstraints =
    parentGoalSnapshot.state === "none" ? [] : parentGoalSnapshot.rootConstraints;
  const requestedRootConstraints = goal.rootConstraints;
  if (
    requestedRootConstraints?.some((constraint) => !inheritedRootConstraints.includes(constraint))
  ) {
    throw new Error(
      "child goal rootConstraints must be an exact subset of the calling turn's frozen root constraints",
    );
  }
  return {
    ...goal,
    rootConstraints: requestedRootConstraints ?? inheritedRootConstraints,
  };
}

export function resolveSessionCreateVisibility(input: {
  requestedVisibility: "private" | "workspace";
  visibilityProvided: boolean;
  parentVisibility: "user_private" | "workspace_shared" | null;
}): "user_private" | "workspace_shared" {
  if (input.parentVisibility === "user_private") {
    if (input.visibilityProvided && input.requestedVisibility !== "private") {
      throw new Error("A private parent cannot create a workspace-visible child");
    }
    return "user_private";
  }
  if (input.parentVisibility === "workspace_shared") {
    if (input.visibilityProvided && input.requestedVisibility === "private") {
      throw new Error("A workspace-visible parent cannot create a private child");
    }
    return "workspace_shared";
  }
  return input.requestedVisibility === "private" ? "user_private" : "workspace_shared";
}

export type SessionCreateScope = {
  agentAccess: SessionAgentAccess;
  scopeSubjectId: SessionScopeSubjectId | null;
  memoryScope: SessionMemoryScope;
};

const AGENT_ACCESS_WIDTH: Record<SessionAgentAccess, number> = {
  session: 0,
  user: 1,
  workspace: 2,
};

const MEMORY_SCOPE_WIDTH: Record<SessionMemoryScope, number> = {
  off: 0,
  user: 2,
  workspace: 3,
};

/**
 * Resolve a new session's agent-access scope, end-user label, and Memory
 * selector (migration 0427). A top-level request takes its own values. An
 * agent-created child inherits every omitted value from its trusted parent
 * and may only NARROW an explicit one: agent access workspace > user >
 * session, memory workspace > user > session > off, and the label must equal
 * the parent's. Widening is a 403 because the parent's declared reach is a
 * security boundary the child's own request cannot cross; a memory `user`
 * selector without a label is a 422 in either position.
 */
export function resolveSessionCreateScope(input: {
  requested: {
    agentAccess: SessionAgentAccess;
    agentAccessProvided: boolean;
    scopeSubjectId: SessionScopeSubjectId | null;
    endUserProvided: boolean;
    memoryScope: SessionMemoryScope;
    memoryScopeProvided: boolean;
  };
  parent: SessionCreateScope | null;
}): SessionCreateScope {
  const { requested, parent } = input;
  let resolved: SessionCreateScope;
  if (!parent) {
    resolved = {
      agentAccess: requested.agentAccess,
      scopeSubjectId: requested.scopeSubjectId,
      memoryScope: requested.memoryScope,
    };
  } else {
    const agentAccess = requested.agentAccessProvided ? requested.agentAccess : parent.agentAccess;
    if (AGENT_ACCESS_WIDTH[agentAccess] > AGENT_ACCESS_WIDTH[parent.agentAccess]) {
      throw new HTTPException(403, {
        message: "child agent access may only narrow the parent session",
      });
    }
    if (requested.endUserProvided) {
      const same =
        requested.scopeSubjectId !== null &&
        parent.scopeSubjectId !== null &&
        requested.scopeSubjectId === parent.scopeSubjectId;
      if (!same) {
        throw new HTTPException(403, {
          message: "child end-user label must equal the parent session label",
        });
      }
    }
    const memoryScope = requested.memoryScopeProvided ? requested.memoryScope : parent.memoryScope;
    if (MEMORY_SCOPE_WIDTH[memoryScope] > MEMORY_SCOPE_WIDTH[parent.memoryScope]) {
      throw new HTTPException(403, {
        message: "child memory scope may only narrow the parent session",
      });
    }
    resolved = { agentAccess, scopeSubjectId: parent.scopeSubjectId, memoryScope };
  }
  if (resolved.memoryScope === "user" && resolved.scopeSubjectId === null) {
    throw new HTTPException(422, { message: 'memoryScope "user" requires an authenticated user' });
  }
  return resolved;
}
