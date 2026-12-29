import {
  ForkSessionRequest,
  RemoveSessionResourcesRequest,
  SessionVisibility,
  SetSessionModelSettingsRequest,
  type SetSessionModelSettingsResponse,
  UpdateSessionAgentRequest,
  UpdateSessionSkillsRequest,
  UpdateSessionVisibilityRequest,
} from "@opengeni/contracts";
import {
  forkManagedHumanSession,
  previewManagedHumanSessionVisibilityChange,
  removeSessionResources,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  setSessionModel,
  updateManagedHumanSessionVisibility,
  updateSessionAgent,
  updateSessionSkills,
} from "@opengeni/core";
import {
  SessionCommandIdempotencyError,
  SessionModelSettingsMismatchError,
  SessionToolPolicyVersionConflictError,
} from "@opengeni/db";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { ApiHttpError } from "../../http/api-error";
import { parseRequestBody } from "../../http/request-body";
import { sessionTenancyHttpError } from "./http-responses";
import { compactSessionResponse, withEffectivePolicy, zodErrorFields } from "./projection";
import type { SessionRouteDeps } from "./route-context";

export function registerSessionConfigurationRoutes(app: Hono, deps: SessionRouteDeps): void {
  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/model-settings", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const parsed = SetSessionModelSettingsRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      throw new ApiHttpError(400, {
        code: "validation_failed",
        message: "Invalid session model settings request.",
        retryable: false,
        details: { fields: zodErrorFields(parsed.error) },
      });
    }
    try {
      const result = await setSessionModel(deps, grant, sessionId, parsed.data, "http");
      return c.json<SetSessionModelSettingsResponse>({
        sessionId,
        model: result.model,
        reasoningEffort: result.reasoningEffort,
        latencyMode: result.latencyMode,
        effectiveFrom: result.effectiveFrom,
        releasedCapacityWaitTurnId: result.releasedCapacityWaitTurnId,
      });
    } catch (error) {
      if (error instanceof SessionModelSettingsMismatchError) {
        throw new ApiHttpError(409, {
          code: "conflict",
          message: error.message,
          retryable: false,
          details: { reason: "model_settings_mismatch", current: error.current },
        });
      }
      if (error instanceof SessionCommandIdempotencyError) {
        throw new ApiHttpError(409, {
          code: "idempotency_conflict",
          message: error.message,
          retryable: false,
        });
      }
      if (error instanceof HTTPException && error.status === 422) {
        throw new ApiHttpError(400, {
          code: "validation_failed",
          message: error.message,
          retryable: false,
        });
      }
      throw error;
    }
  });

  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/visibility", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const parsed = UpdateSessionVisibilityRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      throw new ApiHttpError(422, {
        code: "validation_failed",
        message: "Invalid session visibility request.",
        retryable: false,
        details: { fields: zodErrorFields(parsed.error) },
      });
    }
    try {
      return c.json(
        await updateManagedHumanSessionVisibility(
          deps,
          authorization,
          workspaceId,
          sessionId,
          parsed.data,
          "http",
        ),
      );
    } catch (error) {
      throw sessionTenancyHttpError(error);
    }
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/visibility/preview", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const target = SessionVisibility.safeParse(c.req.query("visibility"));
    if (!target.success) {
      throw new ApiHttpError(422, {
        code: "validation_failed",
        message: "Invalid session visibility preview request.",
        retryable: false,
        details: { fields: zodErrorFields(target.error) },
      });
    }
    try {
      return c.json(
        await previewManagedHumanSessionVisibilityChange(
          deps,
          authorization,
          workspaceId,
          sessionId,
          target.data,
          "http",
        ),
      );
    } catch (error) {
      throw sessionTenancyHttpError(error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/forks", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const parsed = ForkSessionRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      throw new ApiHttpError(422, {
        code: "validation_failed",
        message: "Invalid session fork request.",
        retryable: false,
        details: { fields: zodErrorFields(parsed.error) },
      });
    }
    try {
      const response = await forkManagedHumanSession(
        deps,
        authorization,
        workspaceId,
        sessionId,
        parsed.data,
        "http",
      );
      return c.json(response, response.replay ? 200 : 201);
    } catch (error) {
      throw sessionTenancyHttpError(error);
    }
  });
}

export function registerSessionAgentRoutes(app: Hono, deps: SessionRouteDeps): void {
  // Replace the session's agent configuration (capabilities, identity,
  // instructions alias, renderer). Shares the tool-policy version CAS and
  // applies from the next attempt.
  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/agent", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    const payload = parseRequestBody(
      UpdateSessionAgentRequest,
      await c.req.json().catch(() => null),
    );
    try {
      const session = await updateSessionAgent(deps, grant, sessionId, payload);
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

  // Replace the Skills the session carries itself. Shares the tool-policy
  // version CAS and applies from the next attempt.
  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/skills", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    const payload = parseRequestBody(
      UpdateSessionSkillsRequest,
      await c.req.json().catch(() => null),
    );
    try {
      const session = await updateSessionSkills(deps, grant, sessionId, payload);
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

  // Remove attached repositories from the session and its child sessions.
  // Access ends on the next Git or GitHub call; the next turn removes the
  // repository folders from the sandbox.
  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/resources/remove", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    const payload = parseRequestBody(
      RemoveSessionResourcesRequest,
      await c.req.json().catch(() => null),
    );
    const session = await removeSessionResources(deps, grant, sessionId, payload);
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
}
