import {
  SessionCodexAccountPinRequest,
  SessionMcpServerId,
  SetSessionUsageLimitRequest,
  UpdateSessionChannelRequest,
  UpdateSessionMcpApprovalPolicyRequest,
  UpdateSessionRequest,
  UpdateSessionRetentionRequest,
  UpdateSessionToolPolicyRequest,
  UpdateSessionUnattendedRequest,
} from "@opengeni/contracts";
import {
  OrgAgentSessionCreateError,
  SessionUsageLimitHttpError,
  getSessionUsageLimitForAccess,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requireSessionAuthorization,
  setSessionRetention,
  setSessionUnattended,
  setSessionUsageLimitForAccess,
  updateSessionMcpApprovalPolicy,
  updateSessionProfile,
  updateSessionToolPolicy,
} from "@opengeni/core";
import {
  ChannelAudienceMismatchError,
  ChannelNotFoundError,
  SessionToolPolicyVersionConflictError,
  deleteSessionTreeIfQuiescent,
  deliverSubscriptionCoreCodexWake,
  getSessionForSubject,
  getSubscriptionCoreSessionCodexAccounts,
  pinSubscriptionCoreSessionCodexAccount,
  setSessionChannel,
  workspaceControlRequestLockTimeoutMs,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { isAgentActingAsPerson } from "../../http/acting-person";
import { ApiHttpError } from "../../http/api-error";
import { assertSessionExists } from "../../http/common";
import { parseRequestBody, parseRequestJson } from "../../http/request-body";
import { codexAccountJson } from "../codex/overview";
import { requireUsableSessionAvatar } from "../session-avatar";
import { sessionAuthorizationHttpError } from "./http-responses";
import { compactSessionResponse, withEffectivePolicy } from "./projection";
import type { SessionRouteDeps, SessionRouteHelpers } from "./route-context";

export function registerSessionPolicyRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { db, bus } = deps;
  const { relatedSessionAccessFor } = helpers;
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/codex-accounts", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    // authorizeSessionHttp has already enforced private-session and agent scope.
    const projection = await getSubscriptionCoreSessionCodexAccounts(db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId: c.req.param("sessionId"),
      // A turn on the viewer's own personal connection shows it to them.
      viewerSubjectId: grant.subjectId,
    });
    if (!projection) throw new HTTPException(404, { message: "session not found" });
    const activeAccountId = projection.rotation?.activeCredentialId ?? null;
    return c.json({
      accounts: projection.accounts.map((account) => codexAccountJson(account)),
      activeAccountId,
      settings: {
        rotationEnabled: projection.rotation?.rotationEnabled ?? false,
        rotationStrategy: "sharded",
        activeCredentialId: activeAccountId,
      },
      currentSelection: projection.currentSelection,
      currentAccount: projection.currentAccount
        ? codexAccountJson(projection.currentAccount)
        : null,
      pinnedAccountId: projection.pinnedAccountId,
      lastAccountId: projection.lastAccountId,
    });
  });

  // Pin (or unpin) the session's Codex account. body { target: "auto" | "<id>" }:
  // "auto" clears only the Codex pin (shared-core automatic selection); a
  // uuid pins the session to that specific account. Overrides a capacity-blocked
  // turn; a running attempt keeps its account. 404 when the session or the target
  // account id isn't in the workspace.
  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/codex-account", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    const { target } = await parseRequestJson(c, SessionCodexAccountPinRequest, {
      status: 400,
      message: 'target is required ("auto" or an account id)',
    });
    if (!deps.sessionAuthorization) {
      try {
        await requireSessionAuthorization(deps, grant, {
          sessionId,
          operation: "session.model_account.write",
          surface: "http",
        });
      } catch (error) {
        throw sessionAuthorizationHttpError(error);
      }
    }
    const pinned = target === "auto" ? null : target;

    const core = await pinSubscriptionCoreSessionCodexAccount(db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId,
      connectionId: pinned,
      subjectId: grant.subjectId,
    });
    if (!core.result.changed) {
      throw new HTTPException(404, { message: "session or codex account not found" });
    }
    await deliverSubscriptionCoreCodexWake(db, core.wake);
    await publishDurableSessionEvents(bus, workspaceId, sessionId, core.result.events);
    return c.json({
      pinned: target === "auto" ? "auto" : target,
      appliedTo: core.result.appliedTo,
    });
  });

  // Re-file the session into a workspace channel (rail organization only;
  // null = back to the unfiled inbox). Shared, workspace-visible state, so it
  // requires sessions:control like rename. Returns the refreshed session.
  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/channel", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    await requireSessionAuthorization(deps, grant, {
      sessionId,
      operation: "session.control",
      surface: "http",
    });
    const payload = await parseRequestJson(c, UpdateSessionChannelRequest);
    try {
      const updated = await setSessionChannel(db, {
        workspaceId,
        sessionId,
        channelId: payload.channelId,
      });
      if (!updated) {
        throw new HTTPException(404, { message: "session not found" });
      }
    } catch (error) {
      if (error instanceof ChannelNotFoundError || error instanceof ChannelAudienceMismatchError) {
        throw new HTTPException(422, { message: error.message });
      }
      throw error;
    }
    const session = await getSessionForSubject(
      db,
      workspaceId,
      sessionId,
      grant.subjectId,
      relatedSessionAccessFor(c),
    );
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    return c.json(
      await withEffectivePolicy(
        deps,
        workspaceId,
        grant.subjectId,
        session,
        compactSessionResponse(c),
      ),
    );
  });

  // Manual rename and description/avatar edit. A user-set title is permanent:
  // the db write is unconditional (source='user'), so it always pins the
  // session over later automatic agent titles. Returns the refreshed session,
  // mirroring GET detail.
  app.patch("/v1/workspaces/:workspaceId/sessions/:sessionId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const payload = await parseRequestJson(c, UpdateSessionRequest);
    await requireUsableSessionAvatar(deps, grant, payload.avatar, {
      sessionId,
    });
    const titleUpdate = await updateSessionProfile(
      deps,
      grant,
      sessionId,
      {
        title: payload.title,
        description: payload.description,
        avatar: payload.avatar,
      },
      "user",
    );
    // A session-returning member route must preserve the caller's private pin
    // projection. Returning the generic mapSession() default here would reset a
    // pinned React consumer to false/version 0 after a harmless rename.
    const session = await getSessionForSubject(
      db,
      workspaceId,
      sessionId,
      grant.subjectId,
      titleUpdate.relatedSessionAccess,
    );
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    return c.json(
      await withEffectivePolicy(
        deps,
        workspaceId,
        grant.subjectId,
        session,
        compactSessionResponse(c),
      ),
    );
  });

  // Workspace-wide keep-live exemption from the idle-session archive. Distinct
  // from the personal rail archive above; archived sessions are read-only.
  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/retention", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    const payload = await parseRequestJson(c, UpdateSessionRetentionRequest);
    const { result, relatedSessionAccess } = await setSessionRetention(
      deps,
      grant,
      sessionId,
      payload.keepLive,
    );
    if (result.status === "not_found") {
      throw new HTTPException(404, { message: "session not found" });
    }
    if (result.status === "archived") {
      return c.json(
        {
          code: "SESSION_ARCHIVED_READ_ONLY",
          message:
            "This session is already archived, so its keep-live setting can no longer change.",
        },
        409,
      );
    }
    const session = await getSessionForSubject(
      db,
      workspaceId,
      sessionId,
      grant.subjectId,
      relatedSessionAccess,
    );
    if (!session) throw new HTTPException(404, { message: "session not found" });
    return c.json(
      await withEffectivePolicy(
        deps,
        workspaceId,
        grant.subjectId,
        session,
        compactSessionResponse(c),
      ),
    );
  });

  // "Work without me": turn a chat's unattended mode on or off from its next
  // turn. An explicit choice that a person's later message does not change.
  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/unattended", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    const payload = await parseRequestJson(c, UpdateSessionUnattendedRequest);
    const { result, relatedSessionAccess } = await setSessionUnattended(
      deps,
      grant,
      sessionId,
      payload.unattended,
    );
    if (result.status === "not_found") {
      throw new HTTPException(404, { message: "session not found" });
    }
    if (result.status === "archived") {
      return c.json(
        {
          code: "SESSION_ARCHIVED_READ_ONLY",
          message: "This session is archived, so whether it runs unattended can no longer change.",
        },
        409,
      );
    }
    const session = await getSessionForSubject(
      db,
      workspaceId,
      sessionId,
      grant.subjectId,
      relatedSessionAccess,
    );
    if (!session) throw new HTTPException(404, { message: "session not found" });
    return c.json(
      await withEffectivePolicy(
        deps,
        workspaceId,
        grant.subjectId,
        session,
        compactSessionResponse(c),
      ),
    );
  });

  // Per-task usage limit. Reads follow session read access; a child
  // returns its root's shared state. Writes are compare-and-set on the ROOT
  // by a person in the app or the host's server key only, never an agent
  // (including one acting for a person), and never wake or resume work.
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/usage-limit", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:read",
    );
    return c.json(await getSessionUsageLimitForAccess(deps, authorization, sessionId));
  });

  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/usage-limit", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    // Checked first: an agent acting for a person (connected agent, admin
    // access, personal API key) is refused whatever access it holds.
    if (isAgentActingAsPerson(c)) {
      throw new SessionUsageLimitHttpError(
        403,
        "session_usage_limit_forbidden",
        "Only a person or the application's server can change a task usage limit.",
      );
    }
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:control",
    );
    const payload = await parseRequestJson(c, SetSessionUsageLimitRequest);
    return c.json(
      await setSessionUsageLimitForAccess(deps, authorization, sessionId, payload, c.req.raw),
    );
  });

  app.delete("/v1/workspaces/:workspaceId/sessions/:sessionId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const deleted = await deleteSessionTreeIfQuiescent(db, {
      workspaceId,
      subjectId: grant.subjectId,
      sessionId: c.req.param("sessionId"),
      controlLockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
    });
    switch (deleted.status) {
      case "deleted":
        return c.json({ deletedSessionCount: deleted.deletedSessionCount });
      case "not_found":
        throw new HTTPException(404, { message: "session not found" });
      case "not_root":
        throw new ApiHttpError(409, {
          code: "conflict",
          message: "Delete the chat this one belongs to; sub-chats are removed with it.",
          retryable: false,
          outcomeUnknown: false,
          details: { code: "session_delete_not_root" },
        });
      case "active_sessions":
        throw new ApiHttpError(409, {
          code: "conflict",
          message:
            "This chat is still running. Stop it, then delete it once its current turn has finished.",
          retryable: true,
          outcomeUnknown: false,
          details: { code: "session_delete_active_sessions" },
        });
      case "unfinished_automation_run":
        throw new ApiHttpError(409, {
          code: "conflict",
          message:
            "An automation's run in this chat hasn't finished. Stop the chat or wait for the run to finish, then delete it.",
          retryable: true,
          outcomeUnknown: false,
          details: { code: "session_delete_unfinished_automation_run" },
        });
      case "active_video_generations":
        throw new ApiHttpError(409, {
          code: "conflict",
          message: "Wait for this chat's video generations to finish before deleting it.",
          retryable: false,
          outcomeUnknown: false,
          details: { code: "session_delete_active_video_generations" },
        });
      case "active_background_commands":
        throw new ApiHttpError(409, {
          code: "conflict",
          message: "Stop this chat's background commands before deleting it.",
          retryable: false,
          outcomeUnknown: false,
          details: { code: "session_delete_active_background_commands" },
        });
      case "live_sandboxes":
        throw new ApiHttpError(409, {
          code: "conflict",
          message:
            "This chat's computer is still shutting down. Try deleting it again in a moment.",
          retryable: true,
          outcomeUnknown: false,
          details: { code: "session_delete_live_sandboxes" },
        });
      case "externally_referenced":
        throw new ApiHttpError(409, {
          code: "conflict",
          message:
            "This chat has saved workspace outputs or forks that depend on it. Archive it instead.",
          retryable: false,
          outcomeUnknown: false,
          details: { code: "session_delete_externally_referenced" },
        });
    }
  });

  app.patch(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/mcp-servers/:serverId/approval-policy",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const authorization = await requireAccessGrantAuthorization(
        c,
        deps,
        workspaceId,
        "sessions:control",
      );
      const grant = authorization.grant;
      const sessionId = c.req.param("sessionId");
      const parsedServerId = SessionMcpServerId.safeParse(c.req.param("serverId"));
      const rawPayload = await c.req.json().catch(() => null);
      if (!parsedServerId.success) {
        throw new HTTPException(400, {
          message: "invalid MCP approval-policy request",
        });
      }
      const payload = parseRequestBody(UpdateSessionMcpApprovalPolicyRequest, rawPayload, {
        status: 400,
        message: "invalid MCP approval-policy request",
      });
      await assertSessionExists(db, workspaceId, sessionId);
      try {
        return c.json(
          await updateSessionMcpApprovalPolicy(
            deps,
            grant,
            sessionId,
            parsedServerId.data,
            payload.requireApproval,
            authorization,
          ),
        );
      } catch (error) {
        if (error instanceof OrgAgentSessionCreateError) {
          // An organization agent's "Ask first": `details.code` names the reason.
          return c.json(
            { code: "forbidden", message: error.message, details: { code: error.code } },
            error.httpStatus,
          );
        }
        throw error;
      }
    },
  );

  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/tool-policy", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:control",
    );
    const { grant } = authorization;
    const sessionId = c.req.param("sessionId");
    const payload = parseRequestBody(
      UpdateSessionToolPolicyRequest,
      await c.req.json().catch(() => null),
    );
    try {
      const session = await updateSessionToolPolicy(deps, grant, sessionId, payload, authorization);
      return c.json(
        await withEffectivePolicy(
          deps,
          workspaceId,
          grant.subjectId,
          session,
          compactSessionResponse(c),
        ),
      );
    } catch (error) {
      if (error instanceof SessionToolPolicyVersionConflictError) {
        return c.json(
          {
            code: error.code,
            message: error.message,
            currentVersion: error.currentVersion,
          },
          409,
        );
      }
      throw error;
    }
  });
}
