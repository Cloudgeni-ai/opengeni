import {
  type LineageNode,
  UpdateSessionArchiveRequest,
  UpdateSessionAttentionRequest,
  UpdateSessionPinRequest,
} from "@opengeni/contracts";
import {
  archiveHumanSessionWorkstream,
  hasVerifiedOwningUserAuthorization,
  readSessionLineage,
  requireAccessGrant,
  requireAccessGrantAuthorization,
} from "@opengeni/core";
import {
  type LineageNodeWithoutSkills,
  SessionArchiveBlockedError,
  SessionArchiveBusyError,
  SessionArchiveFinalError,
  SessionArchivePersonalWorkspaceError,
  SessionArchiveRestoreRootError,
  SessionArchivedPinError,
  SessionAttentionVersionConflictError,
  SessionPinAccessError,
  SessionPinVersionConflictError,
  type SessionWithoutSkills,
  getSessionForSubject,
  projectSessionForRelatedAccess,
  setSessionAttention,
  setSessionPin,
} from "@opengeni/db";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { SESSION_SEQUENCE_HEADER, requireSessionSequence } from "../../http/common";
import { declareRejectionReason } from "../../http/rejection-telemetry";
import { parseRequestBody } from "../../http/request-body";
import type { SessionChatResponse } from "../session-chat-response";
import { commandConflictResponse } from "./http-responses";
import {
  type EffectivePolicyContext,
  acceptsCompactSessionResponse,
  compactSessionResponse,
  loadEffectivePolicyContext,
  sessionAutomationFacts,
  sessionResponse,
  sessionScheduleTargetsForGrant,
  withEffectivePolicy,
} from "./projection";
import type { SessionRouteDeps, SessionRouteHelpers } from "./route-context";

export function registerSessionStateRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { db } = deps;
  const { relatedSessionAccessFor } = helpers;
  // Personal pin only: this is organization state for the authenticated member,
  // not a mutation of the shared session. It deliberately requires read access
  // (not session control) and returns 404 for a foreign/inaccessible session.
  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/pin", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:read",
    );
    const grant = authorization.grant;
    const sessionId = c.req.param("sessionId");
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const parsed = parseRequestBody(UpdateSessionPinRequest, await c.req.json().catch(() => null), {
      status: 400,
      message: "invalid session pin request",
    });
    try {
      const session = await setSessionPin(db, {
        workspaceId,
        subjectId: grant.subjectId,
        sessionId,
        // Same owner-only personal-workspace fallback as the list above.
        personalWorkspaceOwnerException: hasVerifiedOwningUserAuthorization(authorization),
        ...parsed,
      });
      if (!session) {
        throw new HTTPException(404, { message: "session not found" });
      }
      return c.json(
        await withEffectivePolicy(
          deps,
          workspaceId,
          grant.subjectId,
          projectSessionForRelatedAccess(session, relatedSessionAccessFor(c)),
          compactSessionResponse(c),
        ),
      );
    } catch (error) {
      if (error instanceof SessionPinAccessError) {
        throw new HTTPException(403, { message: error.message, cause: error });
      }
      if (error instanceof SessionPinVersionConflictError) {
        return c.json(
          {
            message: "session pin changed in another client",
            current: error.current,
          },
          409,
        );
      }
      if (error instanceof SessionArchivedPinError) {
        return c.json({ message: error.message, code: error.code }, 409);
      }
      throw error;
    }
  });

  // Personal follow-up state. Session reads stay side-effect free; clients use
  // this explicit mutation after a deliberate read/unread action. The managed
  // web console treats an exact foreground chat event frontier as that action,
  // while the actively-working label remains independent of acknowledgment.
  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/attention", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:read",
    );
    const grant = authorization.grant;
    const sessionId = c.req.param("sessionId");
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const parsed = parseRequestBody(
      UpdateSessionAttentionRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "invalid session attention request" },
    );
    try {
      const session = await setSessionAttention(db, {
        workspaceId,
        subjectId: grant.subjectId,
        sessionId,
        personalWorkspaceOwnerException: hasVerifiedOwningUserAuthorization(authorization),
        ...parsed,
      });
      if (!session) throw new HTTPException(404, { message: "session not found" });
      return c.json(
        await withEffectivePolicy(
          deps,
          workspaceId,
          grant.subjectId,
          projectSessionForRelatedAccess(session, relatedSessionAccessFor(c)),
          compactSessionResponse(c),
        ),
      );
    } catch (error) {
      if (error instanceof SessionPinAccessError) {
        throw new HTTPException(403, { message: error.message, cause: error });
      }
      if (error instanceof SessionAttentionVersionConflictError) {
        return c.json(
          {
            message: "session attention changed in another client",
            current: error.current,
          },
          409,
        );
      }
      throw error;
    }
  });

  // Archive a chat for everyone, or bring it back with archived: false (an
  // exact undo within the short window; later, stored content is restored in
  // the background). Archive refuses while a sub-chat is in use unless the
  // caller confirms it. mode, confirmPause, expectedVersion and clientEventId
  // are accepted for older clients and ignored.
  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/archive", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:control",
    );
    const grant = authorization.grant;
    const sessionId = c.req.param("sessionId");
    const parsed = parseRequestBody(
      UpdateSessionArchiveRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "invalid session archive request" },
    );
    try {
      const result = await archiveHumanSessionWorkstream(
        deps,
        {
          accountId: grant.accountId,
          workspaceId,
          subjectId: grant.subjectId,
          sessionId,
          authorizationSurface: "http",
        },
        {
          archived: parsed.archived,
          ...(parsed.confirmActiveSubChats
            ? { confirmActiveSubChats: parsed.confirmActiveSubChats }
            : {}),
          ...(parsed.confirmKeepLive ? { confirmKeepLive: parsed.confirmKeepLive } : {}),
          personalWorkspaceOwnerException: hasVerifiedOwningUserAuthorization(authorization),
        },
      );
      if (!result) throw new HTTPException(404, { message: "session not found" });
      const session = await getSessionForSubject(
        db,
        workspaceId,
        sessionId,
        grant.subjectId,
        relatedSessionAccessFor(c),
      );
      if (!session) throw new HTTPException(404, { message: "session not found" });
      return c.json(
        await withEffectivePolicy(
          deps,
          workspaceId,
          grant.subjectId,
          projectSessionForRelatedAccess(session, relatedSessionAccessFor(c)),
          compactSessionResponse(c),
        ),
      );
    } catch (error) {
      if (error instanceof SessionArchivePersonalWorkspaceError) {
        throw new HTTPException(403, { message: error.message, cause: error });
      }
      if (error instanceof SessionArchiveBlockedError) {
        declareRejectionReason(c.req.raw, error.code);
        return c.json({ code: error.code, message: error.message, blockers: error.blockers }, 409);
      }
      if (error instanceof SessionArchiveFinalError || error instanceof SessionArchiveBusyError) {
        declareRejectionReason(c.req.raw, error.code);
        return c.json({ code: error.code, message: error.message }, 409);
      }
      if (error instanceof SessionArchiveRestoreRootError) {
        declareRejectionReason(c.req.raw, error.code);
        return c.json(
          { code: error.code, message: error.message, rootSessionId: error.rootSessionId },
          409,
        );
      }
      return commandConflictResponse(c, error);
    }
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/lineage", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const observedSequence = await requireSessionSequence(
      db,
      workspaceId,
      c.req.param("sessionId"),
    );
    // A compact response never carries Skill folders, so its read leaves them unread.
    const lineage = await readSessionLineage(
      deps,
      grant,
      c.req.param("sessionId"),
      acceptsCompactSessionResponse(c) ? "omit" : "read",
    );
    const sessionIds = [
      c.req.param("sessionId"),
      ...lineage.ancestors.map((session) => session.id),
    ];
    const lineageSessions: SessionWithoutSkills[] = [...lineage.ancestors];
    const collect = (nodes: LineageNodeWithoutSkills[]) => {
      for (const node of nodes) {
        sessionIds.push(node.session.id);
        lineageSessions.push(node.session);
        collect(node.children);
      }
    };
    collect(lineage.children);
    // Independent reads about the same sessions run together; a failure is
    // still reported in the order they used to run.
    const policyRead = loadEffectivePolicyContext(
      deps,
      workspaceId,
      grant.subjectId,
      lineageSessions,
      acceptsCompactSessionResponse(c),
    );
    void policyRead.catch(() => undefined);
    const targets = await sessionScheduleTargetsForGrant(db, grant, workspaceId, sessionIds);
    const decorateNodes = (nodes: ChatLineageNode[]): ChatLineageNode[] =>
      nodes.map((node) => ({
        ...node,
        session: {
          ...node.session,
          ...sessionAutomationFacts(targets, node.session.id),
        },
        children: decorateNodes(node.children),
      }));
    compactSessionResponse(c);
    const policy = await policyRead;
    c.header(SESSION_SEQUENCE_HEADER, String(observedSequence));
    return c.json({
      ...lineage,
      sessionHasSchedules: targets.scheduled.has(c.req.param("sessionId")),
      sessionHasUpcomingSchedules: targets.upcoming.has(c.req.param("sessionId")),
      sessionWaitingForEvents: targets.waitingForEvents.has(c.req.param("sessionId")),
      ...(targets.waits
        ? { sessionAutomationWait: targets.waits.get(c.req.param("sessionId")) ?? null }
        : {}),
      ancestors: lineage.ancestors.map((session) =>
        sessionResponse(
          {
            ...session,
            ...sessionAutomationFacts(targets, session.id),
          },
          policy,
        ),
      ),
      children: decorateNodes(mapLineageNodes(lineage.children, policy)),
    });
  });
}

type ChatLineageNode = Omit<LineageNode, "session" | "children"> & {
  session: SessionChatResponse;
  children: ChatLineageNode[];
};

function mapLineageNodes(
  nodes: LineageNodeWithoutSkills[],
  policy: EffectivePolicyContext,
): ChatLineageNode[] {
  return nodes.map((node) => ({
    ...node,
    session: sessionResponse(node.session, policy),
    children: mapLineageNodes(node.children, policy),
  }));
}
