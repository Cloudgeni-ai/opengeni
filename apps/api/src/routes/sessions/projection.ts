import type { AccessGrant, Session } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  hasPermission,
  resolveSessionToolPolicy,
  scheduledTaskViewerSubjectForGrant,
  sessionWithEffectiveToolPolicy,
  workspaceSessionEffectiveToolsContext,
  workspaceSessionToolPolicyContext,
} from "@opengeni/core";
import {
  type SessionScheduleTargets,
  type SessionWithoutSkills,
  requireWorkspace,
  sessionScheduleTargets,
} from "@opengeni/db";
import type { Context } from "hono";
import type { ZodError, z } from "zod";
import {
  type CodexSessionPointerProjection,
  loadCodexSessionPointerProjection,
} from "../../codex-session-pointers";
import { parseRequestBody } from "../../http/request-body";
import { type SessionChatResponse, sessionChatResponse } from "../session-chat-response";

/** Readers without schedule authority see no schedule relationship at all. */
const NO_SESSION_SCHEDULE_TARGETS: SessionScheduleTargets = {
  scheduled: new Set<string>(),
  upcoming: new Set<string>(),
  waitingForEvents: new Set<string>(),
  waits: null,
};

/**
 * The automations posting into these sessions, for a reader allowed to run
 * schedules and control chats; wait details cover what that person can see.
 */
export async function sessionScheduleTargetsForGrant(
  db: ApiRouteDeps["db"],
  grant: AccessGrant,
  workspaceId: string,
  sessionIds: string[],
): Promise<SessionScheduleTargets> {
  if (
    !hasPermission(grant.permissions, "scheduled_tasks:run") ||
    !hasPermission(grant.permissions, "sessions:control")
  ) {
    return NO_SESSION_SCHEDULE_TARGETS;
  }
  return await sessionScheduleTargets(db, workspaceId, sessionIds, {
    viewer: async () => await scheduledTaskViewerSubjectForGrant(db, grant),
  });
}

/** What the session list and header show about the automations posting into a chat. */
export function sessionAutomationFacts(targets: SessionScheduleTargets, sessionId: string) {
  return {
    hasSchedules: targets.scheduled.has(sessionId),
    hasUpcomingSchedules: targets.upcoming.has(sessionId),
    waitingForEvents: targets.waitingForEvents.has(sessionId),
    ...(targets.waits ? { automationWait: targets.waits.get(sessionId) ?? null } : {}),
  };
}

export async function parseChannelABody<Schema extends z.ZodType>(
  c: Context,
  schema: Schema,
): Promise<z.output<Schema>> {
  const raw = await c.req.json().catch(() => undefined);
  return parseRequestBody(schema, raw ?? {}, { status: 400, message: "invalid request body" });
}

export function zodErrorFields(error: ZodError): string {
  const paths = [
    ...new Set(
      error.issues.map((issue) => {
        const path = issue.path.map(String).join(".");
        return path || "request";
      }),
    ),
  ];
  const shown = paths.slice(0, 5);
  const remainder = paths.length - shown.length;
  return `${shown.join(", ")}${remainder > 0 ? `, and ${remainder} more` : ""}`;
}

export function compactSessionResponse(c: Context): boolean {
  c.header("Vary", "Accept", { append: true });
  return acceptsCompactSessionResponse(c);
}

/** Whether the client asked for the compact chat projection, without declaring
 * the Vary header; callers that respond must still call compactSessionResponse. */
export function acceptsCompactSessionResponse(c: Context): boolean {
  return (c.req.header("accept") ?? "")
    .split(",")
    .some((value) => value.trim() === "application/json; opengeni-session=chat");
}

export type EffectivePolicyContext = {
  workspaceServerIds: string[];
  workspaceDefaultServerIds: string[];
  /** The Codex session pointers by cutover disposition (see codex-session-pointers). */
  codexPointers: CodexSessionPointerProjection;
  toolsContext: Awaited<ReturnType<typeof workspaceSessionEffectiveToolsContext>> | undefined;
};

/**
 * Everything a Session response projection needs, loaded once for all the
 * sessions it returns. Every route that returns a Session projects it through
 * `sessionResponse` with this context.
 */
export async function loadEffectivePolicyContext(
  deps: ApiRouteDeps,
  workspaceId: string,
  subjectId: string,
  sessions: readonly SessionWithoutSkills[],
  compact: boolean,
): Promise<EffectivePolicyContext> {
  // Both projections read the same workspace row; hydrate it once.
  const workspaceRead = requireWorkspace(deps.db, workspaceId);
  void workspaceRead.catch(() => undefined);
  const [policy, codexPointers, toolsContext] = await Promise.all([
    workspaceSessionToolPolicyContext(
      deps.db,
      workspaceId,
      deps.settings,
      subjectId,
      workspaceRead,
    ),
    loadCodexSessionPointerProjection(deps.db, workspaceId, sessions),
    compact
      ? undefined
      : workspaceSessionEffectiveToolsContext(
          deps,
          workspaceId,
          subjectId,
          sessions.map(sessionWithSkills),
          workspaceRead,
        ),
  ]);
  return { ...policy, codexPointers, toolsContext };
}

/** Only compact responses read a Session without its Skill folders. */
function sessionWithSkills(session: Session | SessionWithoutSkills): Session {
  if (!("skills" in session))
    throw new Error("A complete Session response requires the Session's Skill folders");
  return session;
}

/** The response projection of one Session: Codex pointers and effective tool policy. */
export function sessionResponse(
  session: Session | SessionWithoutSkills,
  policy: EffectivePolicyContext,
): SessionChatResponse {
  // Preserve the public response for previously shipped clients. Current SDKs
  // explicitly request the compact projection on every request.
  if (policy.toolsContext) {
    return sessionWithEffectiveToolPolicy(
      policy.codexPointers(sessionWithSkills(session)),
      policy.workspaceServerIds,
      policy.workspaceDefaultServerIds,
      policy.toolsContext,
    );
  }
  // The compact policy is used by the composer. The full tool catalog belongs
  // only to /configuration; don't resolve it on every chat read or mutation.
  const { effectivePolicy } = resolveSessionToolPolicy({
    toolPolicy: session.toolPolicy,
    sessionTools: session.tools,
    availableMcpServerIds: [
      ...policy.workspaceServerIds,
      ...session.mcpServers.map((server) => server.id),
    ],
    defaultMcpServerIds: policy.workspaceDefaultServerIds,
  });
  return sessionChatResponse({
    ...policy.codexPointers(session),
    effectiveToolPolicy: effectivePolicy,
  });
}

export async function withEffectivePolicy(
  deps: ApiRouteDeps,
  workspaceId: string,
  subjectId: string,
  session: Session,
  compact: boolean,
): Promise<SessionChatResponse> {
  const policy = await loadEffectivePolicyContext(deps, workspaceId, subjectId, [session], compact);
  return sessionResponse(session, policy);
}
