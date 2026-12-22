import {
  DeleteSessionQueueItemRequest,
  EditSessionQueueItemRequest,
  MoveSessionQueueItemRequest,
  SandboxRecoveryRequest,
  SaveComposerDraftRequest,
  type SessionQueueSnapshot,
  SteerSessionQueueItemRequest,
} from "@opengeni/contracts";
import {
  consentManagedHumanSandboxRecovery,
  deleteHumanQueuePrompt,
  editHumanQueuePrompt,
  getHumanComposerDraft,
  getManagedHumanSandboxRecovery,
  moveHumanQueuePrompt,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requireFreshAccessGrant,
  rotateSessionMcpCredentialsForRequest,
  saveHumanComposerDraft,
  steerHumanQueuePrompt,
} from "@opengeni/core";
import {
  SandboxRecoveryConflictError,
  SessionCommandIdempotencyError,
  getSession,
  getSessionQueueSnapshot,
  projectEffectiveControlForRelatedAccess,
} from "@opengeni/db";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  SESSION_SEQUENCE_HEADER,
  assertSessionExists,
  requireSessionSequence,
} from "../../http/common";
import { parseRequestBody, parseRequestJson } from "../../http/request-body";
import { withChannelARead } from "../../sandbox/channel-a";
import { requireAiProcessingConsent } from "../ai-processing-consent";
import { commandConflictResponse, sessionTenancyHttpError } from "./http-responses";
import type { SessionRouteDeps, SessionRouteHelpers } from "./route-context";

const projectQueueSnapshot = (
  snapshot: SessionQueueSnapshot,
  sessionId: string,
  access: "target" | "root",
): SessionQueueSnapshot => ({
  ...snapshot,
  effectiveControl: projectEffectiveControlForRelatedAccess(
    snapshot.effectiveControl,
    sessionId,
    access,
  ),
});

export function registerSessionQueueRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { db } = deps;
  const { relatedSessionAccessFor } = helpers;
  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/mcp-credentials/rotate", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:control",
    );
    const payload = await c.req.json().catch(() => null);
    c.header("cache-control", "private, no-store");
    return c.json(
      await rotateSessionMcpCredentialsForRequest(
        deps,
        authorization,
        c.req.param("sessionId"),
        payload,
        (tx) => requireFreshAccessGrant(c, { ...deps, db: tx }, workspaceId, "sessions:control"),
      ),
    );
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/queue", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const sessionId = c.req.param("sessionId");
    const observedSequence = await requireSessionSequence(db, workspaceId, sessionId);
    const snapshot = await getSessionQueueSnapshot(db, workspaceId, sessionId);
    if (!snapshot) throw new HTTPException(404, { message: "session not found" });
    c.header(SESSION_SEQUENCE_HEADER, String(observedSequence));
    return c.json(projectQueueSnapshot(snapshot, sessionId, relatedSessionAccessFor(c)));
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/queue/:turnId/move", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const payload = await parseRequestJson(c, MoveSessionQueueItemRequest);
    try {
      const response = await moveHumanQueuePrompt(
        deps,
        {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          subjectId: grant.subjectId,
        },
        c.req.param("turnId"),
        payload,
      );
      return c.json({
        ...response,
        snapshot: projectQueueSnapshot(response.snapshot, sessionId, relatedSessionAccessFor(c)),
      });
    } catch (error) {
      return commandConflictResponse(c, error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/queue/:turnId/edit", async (c) => {
    await requireAiProcessingConsent(c, deps);
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const payload = await parseRequestJson(c, EditSessionQueueItemRequest);
    try {
      const response = await editHumanQueuePrompt(
        deps,
        {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          subjectId: grant.subjectId,
        },
        c.req.param("turnId"),
        payload,
      );
      return c.json({
        ...response,
        snapshot: projectQueueSnapshot(response.snapshot, sessionId, relatedSessionAccessFor(c)),
      });
    } catch (error) {
      return commandConflictResponse(c, error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/queue/:turnId/steer", async (c) => {
    await requireAiProcessingConsent(c, deps);
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const payload = await parseRequestJson(c, SteerSessionQueueItemRequest);
    try {
      const response = await steerHumanQueuePrompt(
        deps,
        {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          subjectId: grant.subjectId,
        },
        c.req.param("turnId"),
        payload,
      );
      return c.json({
        ...response,
        snapshot: projectQueueSnapshot(response.snapshot, sessionId, relatedSessionAccessFor(c)),
      });
    } catch (error) {
      return commandConflictResponse(c, error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/queue/:turnId/delete", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const payload = await parseRequestJson(c, DeleteSessionQueueItemRequest);
    try {
      const response = await deleteHumanQueuePrompt(
        deps,
        {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          subjectId: grant.subjectId,
        },
        c.req.param("turnId"),
        payload,
      );
      return c.json({
        ...response,
        snapshot: projectQueueSnapshot(response.snapshot, sessionId, relatedSessionAccessFor(c)),
      });
    } catch (error) {
      return commandConflictResponse(c, error);
    }
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/composer-draft", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const sessionId = c.req.param("sessionId");
    return c.json(
      await getHumanComposerDraft(deps, {
        accountId: grant.accountId,
        workspaceId,
        sessionId,
        subjectId: grant.subjectId,
      }),
    );
  });

  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/composer-draft", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    const payload = await parseRequestJson(c, SaveComposerDraftRequest);
    try {
      return c.json(
        await saveHumanComposerDraft(
          deps,
          {
            accountId: grant.accountId,
            workspaceId,
            sessionId,
            subjectId: grant.subjectId,
          },
          payload,
        ),
      );
    } catch (error) {
      return commandConflictResponse(c, error);
    }
  });
}

export function registerSandboxRecoveryRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { db } = deps;
  const { channelAServices } = helpers;
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/sandbox-recovery", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    try {
      return c.json(
        await getManagedHumanSandboxRecovery(
          deps,
          authorization,
          workspaceId,
          c.req.param("sessionId"),
        ),
      );
    } catch (error) {
      throw sessionTenancyHttpError(error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/sandbox-recovery", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const parsed = parseRequestBody(SandboxRecoveryRequest, await c.req.json().catch(() => null), {
      status: 400,
      message: "invalid checkpoint consent",
    });
    let consentCommitted = false;
    try {
      const receipt = await consentManagedHumanSandboxRecovery(
        deps,
        authorization,
        workspaceId,
        sessionId,
        parsed,
      );
      consentCommitted = true;
      const projection = await getManagedHumanSandboxRecovery(
        deps,
        authorization,
        workspaceId,
        sessionId,
      );
      if (
        ("action" in parsed && receipt.outcome === "accepted") ||
        (projection.operationId === receipt.operationId && projection.status === "consent_accepted")
      ) {
        // Establish/verify only. No failed-turn Retry, Send, tool callback or
        // command replay. The ordinary cold->warming election owns creation.
        const session = await getSession(db, workspaceId, sessionId);
        if (session) {
          try {
            await withChannelARead(
              channelAServices,
              {
                accountId: authorization.grant.accountId,
                workspaceId,
                session,
                subjectId: authorization.grant.subjectId,
                grant: authorization.grant,
              },
              async () => undefined,
            );
          } catch {
            // Consent committed. Never turn a provider failure into a false
            // rejection of consent or leak native provider bindings/messages.
          }
        }
      }
      return c.json({
        ...receipt,
        recovery: await getManagedHumanSandboxRecovery(deps, authorization, workspaceId, sessionId),
      });
    } catch (error) {
      if (consentCommitted) {
        // A later authorization/read failure cannot revoke the committed
        // receipt. Return no session state, checkpoint or provider details.
        return c.json(
          {
            code: "upstream_unavailable",
            message:
              "Recovery status could not be confirmed. Check status without resubmitting consent.",
            outcomeUnknown: true,
            retryable: false,
          },
          503,
        );
      }
      if (error instanceof SandboxRecoveryConflictError)
        return c.json({ code: error.code, message: error.message }, 409);
      if (error instanceof SessionCommandIdempotencyError) return commandConflictResponse(c, error);
      throw sessionTenancyHttpError(error);
    }
  });
}
