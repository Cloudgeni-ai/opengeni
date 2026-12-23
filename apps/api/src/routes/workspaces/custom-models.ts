import {
  WORKSPACE_GATEWAY_MODEL_ID_PREFIX,
  WORKSPACE_OPENROUTER_MODEL_ID_PREFIX,
  WORKSPACE_OPPER_MODEL_ID_PREFIX,
  configuredGatewayUpstreamModelIds,
  configuredGatewayWorkspaceProductModelIds,
  configuredModelInputIdentities,
  configuredOpenRouterUpstreamModelIds,
  configuredOpenRouterWorkspaceProductModelIds,
  configuredOpperUpstreamModelIds,
  configuredOpperWorkspaceProductModelIds,
} from "@opengeni/config";
import {
  CreateWorkspaceGatewayCustomModelRequest,
  CreateWorkspaceOpenRouterCustomModelRequest,
  CreateWorkspaceOpperCustomModelRequest,
  DeleteWorkspaceGatewayCustomModelRequest,
  DeleteWorkspaceOpenRouterCustomModelRequest,
  DeleteWorkspaceOpperCustomModelRequest,
  WorkspaceGatewayCustomModel,
  WorkspaceGatewayCustomModelsResponse,
  WorkspaceOpenRouterCustomModel,
  WorkspaceOpenRouterCustomModelsResponse,
  WorkspaceOpperCustomModelsResponse,
} from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  requireAccessGrant,
  requireWorkspaceContributorGrant,
} from "@opengeni/core";
import {
  WorkspaceGatewayCustomModelHistoryLimitError,
  WorkspaceGatewayCustomModelLimitError,
  WorkspaceOpenRouterCustomModelHistoryLimitError,
  WorkspaceOpenRouterCustomModelLimitError,
  WorkspaceOpperCustomModelHistoryLimitError,
  WorkspaceOpperCustomModelLimitError,
  createWorkspaceGatewayCustomModel,
  createWorkspaceOpenRouterCustomModel,
  createWorkspaceProviderCustomModel,
  deleteWorkspaceGatewayCustomModel,
  deleteWorkspaceOpenRouterCustomModel,
  deleteWorkspaceProviderCustomModel,
  listWorkspaceGatewayCustomModels,
  listWorkspaceOpenRouterCustomModels,
  listWorkspaceProviderCustomModels,
  nestedPostgresSqlState,
  replayWorkspaceGatewayCustomModelCreate,
  replayWorkspaceOpenRouterCustomModelCreate,
  replayWorkspaceProviderCustomModelCreate,
} from "@opengeni/db";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { createHash } from "node:crypto";
import { acceptedCustomModelDefinition } from "../../custom-model-definitions";
import { parseRequestBody } from "../../http/request-body";
import { stableJson } from "@opengeni/contracts/values";

function projectWorkspaceGatewayCustomModel(model: {
  id: string;
  upstreamModelId: string;
  label: string | null;
  definition?: Record<string, unknown> | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}) {
  return WorkspaceGatewayCustomModel.parse({
    id: model.id,
    upstreamModelId: model.upstreamModelId,
    label: model.label,
    // Only a model with its own definition shows one.
    ...(model.definition ? { definition: model.definition } : {}),
    version: model.version,
    createdAt: model.createdAt.toISOString(),
    updatedAt: model.updatedAt.toISOString(),
  });
}

function projectWorkspaceOpenRouterCustomModel(model: {
  id: string;
  upstreamModelId: string;
  label: string | null;
  definition?: Record<string, unknown> | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}) {
  return WorkspaceOpenRouterCustomModel.parse({
    id: model.id,
    upstreamModelId: model.upstreamModelId,
    label: model.label,
    // Only a model with its own definition shows one.
    ...(model.definition ? { definition: model.definition } : {}),
    version: model.version,
    createdAt: model.createdAt.toISOString(),
    updatedAt: model.updatedAt.toISOString(),
  });
}

function workspaceCustomModelRequestHash(value: unknown): string {
  return createHash("sha256").update(stableJson(value), "utf8").digest("hex");
}

export function registerCustomModelRoutes(app: Hono, deps: ApiRouteDeps): void {
  app.get("/v1/workspaces/:workspaceId/gateway-custom-models", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    const models = await listWorkspaceGatewayCustomModels(deps.db, {
      accountId: grant.accountId,
      workspaceId,
    });
    c.header("cache-control", "private, no-store");
    return c.json(
      WorkspaceGatewayCustomModelsResponse.parse({
        models: models.map(projectWorkspaceGatewayCustomModel),
      }),
    );
  });

  app.post("/v1/workspaces/:workspaceId/gateway-custom-models", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireWorkspaceContributorGrant(c, deps, workspaceId);
    const parsed = parseRequestBody(
      CreateWorkspaceGatewayCustomModelRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "invalid Gateway custom model" },
    );
    const requestHash = workspaceCustomModelRequestHash({
      action: "create",
      upstreamModelId: parsed.upstreamModelId,
      label: parsed.label ?? null,
      // Present only with a definition, so every other request keeps its hash.
      ...(parsed.definition === undefined ? {} : { definition: parsed.definition }),
    });
    const replay = await replayWorkspaceGatewayCustomModelCreate(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      operationId: parsed.operationId,
      requestHash,
    });
    if (replay.outcome === "conflict") {
      throw new HTTPException(409, {
        message: "Gateway custom model operation conflicts with current state",
      });
    }
    if (replay.outcome === "success") {
      return c.json(projectWorkspaceGatewayCustomModel(replay.model), 201);
    }
    const catalog = await deps.resolveCatalogSettings();
    const definition =
      parsed.definition === undefined
        ? undefined
        : acceptedCustomModelDefinition(
            catalog.settings,
            {
              scope: "workspace",
              providerKind: "vercel_gateway",
              upstreamModelId: parsed.upstreamModelId,
            },
            parsed.definition,
          );
    if (configuredGatewayUpstreamModelIds(catalog.settings).includes(parsed.upstreamModelId)) {
      throw new HTTPException(422, {
        message: "Gateway model is already included in the deployment catalog",
      });
    }
    const customProductId = `${WORKSPACE_GATEWAY_MODEL_ID_PREFIX}${parsed.upstreamModelId}`;
    const deploymentProductIds = new Set([
      ...configuredModelInputIdentities(catalog.settings),
      ...configuredGatewayWorkspaceProductModelIds(catalog.settings),
    ]);
    if (deploymentProductIds.has(customProductId)) {
      throw new HTTPException(422, {
        message: "Gateway model product id conflicts with the deployment catalog",
      });
    }
    try {
      const model = await createWorkspaceGatewayCustomModel(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        upstreamModelId: parsed.upstreamModelId,
        label: parsed.label ?? null,
        ...(definition ? { definition } : {}),
        operationId: parsed.operationId,
        requestHash,
        createdBySubjectId: grant.subjectId,
      });
      if (!model || model.retiredAt) {
        throw new HTTPException(409, {
          message: "Gateway custom model operation conflicts with current state",
        });
      }
      return c.json(projectWorkspaceGatewayCustomModel(model), 201);
    } catch (error) {
      if (
        error instanceof WorkspaceGatewayCustomModelLimitError ||
        error instanceof WorkspaceGatewayCustomModelHistoryLimitError
      ) {
        throw new HTTPException(422, { message: error.message });
      }
      if (nestedPostgresSqlState(error) === "23505") {
        throw new HTTPException(422, {
          message: "Gateway custom model already exists",
        });
      }
      throw error;
    }
  });

  app.delete("/v1/workspaces/:workspaceId/gateway-custom-models/:customModelId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireWorkspaceContributorGrant(c, deps, workspaceId);
    const customModelId = c.req.param("customModelId");
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        customModelId,
      )
    ) {
      throw new HTTPException(422, {
        message: "invalid Gateway custom model id",
      });
    }
    const parsed = parseRequestBody(
      DeleteWorkspaceGatewayCustomModelRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "invalid Gateway custom model deletion" },
    );
    const removed = await deleteWorkspaceGatewayCustomModel(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      customModelId,
      expectedVersion: parsed.expectedVersion,
      operationId: parsed.operationId,
      requestHash: workspaceCustomModelRequestHash({
        action: "delete",
        customModelId,
        expectedVersion: parsed.expectedVersion,
      }),
    });
    if (removed.outcome === "not_found") {
      throw new HTTPException(404, {
        message: "Gateway custom model not found",
      });
    }
    if (removed.outcome === "conflict") {
      throw new HTTPException(409, {
        message: "Gateway custom model changed; reload and retry",
      });
    }
    return c.body(null, 204);
  });

  app.get("/v1/workspaces/:workspaceId/openrouter-custom-models", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    const models = await listWorkspaceOpenRouterCustomModels(deps.db, {
      accountId: grant.accountId,
      workspaceId,
    });
    c.header("cache-control", "private, no-store");
    return c.json(
      WorkspaceOpenRouterCustomModelsResponse.parse({
        models: models.map(projectWorkspaceOpenRouterCustomModel),
      }),
    );
  });

  app.post("/v1/workspaces/:workspaceId/openrouter-custom-models", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireWorkspaceContributorGrant(c, deps, workspaceId);
    const parsed = parseRequestBody(
      CreateWorkspaceOpenRouterCustomModelRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "invalid OpenRouter custom model" },
    );
    const requestHash = workspaceCustomModelRequestHash({
      action: "create",
      upstreamModelId: parsed.upstreamModelId,
      label: parsed.label ?? null,
      // Present only with a definition, so every other request keeps its hash.
      ...(parsed.definition === undefined ? {} : { definition: parsed.definition }),
    });
    const replay = await replayWorkspaceOpenRouterCustomModelCreate(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      operationId: parsed.operationId,
      requestHash,
    });
    if (replay.outcome === "conflict") {
      throw new HTTPException(409, {
        message: "OpenRouter custom model operation conflicts with current state",
      });
    }
    if (replay.outcome === "success") {
      return c.json(projectWorkspaceOpenRouterCustomModel(replay.model), 201);
    }
    const catalog = await deps.resolveCatalogSettings();
    const definition =
      parsed.definition === undefined
        ? undefined
        : acceptedCustomModelDefinition(
            catalog.settings,
            {
              scope: "workspace",
              providerKind: "openrouter",
              upstreamModelId: parsed.upstreamModelId,
            },
            parsed.definition,
          );
    if (configuredOpenRouterUpstreamModelIds(catalog.settings).includes(parsed.upstreamModelId)) {
      throw new HTTPException(422, {
        message: "OpenRouter model is already included in the deployment catalog",
      });
    }
    const customProductId = `${WORKSPACE_OPENROUTER_MODEL_ID_PREFIX}${parsed.upstreamModelId}`;
    const deploymentProductIds = new Set([
      ...configuredModelInputIdentities(catalog.settings),
      ...configuredOpenRouterWorkspaceProductModelIds(catalog.settings),
    ]);
    if (deploymentProductIds.has(customProductId)) {
      throw new HTTPException(422, {
        message: "OpenRouter model product id conflicts with the deployment catalog",
      });
    }
    try {
      const model = await createWorkspaceOpenRouterCustomModel(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        upstreamModelId: parsed.upstreamModelId,
        label: parsed.label ?? null,
        ...(definition ? { definition } : {}),
        operationId: parsed.operationId,
        requestHash,
        createdBySubjectId: grant.subjectId,
      });
      if (!model || model.retiredAt) {
        throw new HTTPException(409, {
          message: "OpenRouter custom model operation conflicts with current state",
        });
      }
      return c.json(projectWorkspaceOpenRouterCustomModel(model), 201);
    } catch (error) {
      if (
        error instanceof WorkspaceOpenRouterCustomModelLimitError ||
        error instanceof WorkspaceOpenRouterCustomModelHistoryLimitError
      ) {
        throw new HTTPException(422, { message: error.message });
      }
      if (nestedPostgresSqlState(error) === "23505") {
        throw new HTTPException(422, {
          message: "OpenRouter custom model already exists",
        });
      }
      throw error;
    }
  });

  app.delete("/v1/workspaces/:workspaceId/openrouter-custom-models/:customModelId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireWorkspaceContributorGrant(c, deps, workspaceId);
    const customModelId = c.req.param("customModelId");
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        customModelId,
      )
    ) {
      throw new HTTPException(422, {
        message: "invalid OpenRouter custom model id",
      });
    }
    const parsed = parseRequestBody(
      DeleteWorkspaceOpenRouterCustomModelRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "invalid OpenRouter custom model deletion" },
    );
    const removed = await deleteWorkspaceOpenRouterCustomModel(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      customModelId,
      expectedVersion: parsed.expectedVersion,
      operationId: parsed.operationId,
      requestHash: workspaceCustomModelRequestHash({
        action: "delete",
        customModelId,
        expectedVersion: parsed.expectedVersion,
      }),
    });
    if (removed.outcome === "not_found") {
      throw new HTTPException(404, {
        message: "OpenRouter custom model not found",
      });
    }
    if (removed.outcome === "conflict") {
      throw new HTTPException(409, {
        message: "OpenRouter custom model changed; reload and retry",
      });
    }
    return c.body(null, 204);
  });

  app.get("/v1/workspaces/:workspaceId/opper-custom-models", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    const models = await listWorkspaceProviderCustomModels(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      providerKind: "opper",
    });
    c.header("cache-control", "private, no-store");
    return c.json(
      WorkspaceOpperCustomModelsResponse.parse({
        models: models.map(projectWorkspaceOpenRouterCustomModel),
      }),
    );
  });

  app.post("/v1/workspaces/:workspaceId/opper-custom-models", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireWorkspaceContributorGrant(c, deps, workspaceId);
    const parsed = parseRequestBody(
      CreateWorkspaceOpperCustomModelRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "invalid Opper custom model" },
    );
    const requestHash = workspaceCustomModelRequestHash({
      action: "create",
      upstreamModelId: parsed.upstreamModelId,
      label: parsed.label ?? null,
      // Present only with a definition, so every other request keeps its hash.
      ...(parsed.definition === undefined ? {} : { definition: parsed.definition }),
    });
    const replay = await replayWorkspaceProviderCustomModelCreate(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      providerKind: "opper",
      operationId: parsed.operationId,
      requestHash,
    });
    if (replay.outcome === "conflict") {
      throw new HTTPException(409, {
        message: "Opper custom model operation conflicts with current state",
      });
    }
    if (replay.outcome === "success") {
      return c.json(projectWorkspaceOpenRouterCustomModel(replay.model), 201);
    }
    const catalog = await deps.resolveCatalogSettings();
    const definition =
      parsed.definition === undefined
        ? undefined
        : acceptedCustomModelDefinition(
            catalog.settings,
            {
              scope: "workspace",
              providerKind: "opper",
              upstreamModelId: parsed.upstreamModelId,
            },
            parsed.definition,
          );
    if (configuredOpperUpstreamModelIds(catalog.settings).includes(parsed.upstreamModelId)) {
      throw new HTTPException(422, {
        message: "Opper model is already included in the deployment catalog",
      });
    }
    const customProductId = `${WORKSPACE_OPPER_MODEL_ID_PREFIX}${parsed.upstreamModelId}`;
    const deploymentProductIds = new Set([
      ...configuredModelInputIdentities(catalog.settings),
      ...configuredOpperWorkspaceProductModelIds(catalog.settings),
    ]);
    if (deploymentProductIds.has(customProductId)) {
      throw new HTTPException(422, {
        message: "Opper model product id conflicts with the deployment catalog",
      });
    }
    try {
      const model = await createWorkspaceProviderCustomModel(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        providerKind: "opper",
        upstreamModelId: parsed.upstreamModelId,
        label: parsed.label ?? null,
        ...(definition ? { definition } : {}),
        operationId: parsed.operationId,
        requestHash,
        createdBySubjectId: grant.subjectId,
      });
      if (!model || model.retiredAt) {
        throw new HTTPException(409, {
          message: "Opper custom model operation conflicts with current state",
        });
      }
      return c.json(projectWorkspaceOpenRouterCustomModel(model), 201);
    } catch (error) {
      if (
        error instanceof WorkspaceOpperCustomModelLimitError ||
        error instanceof WorkspaceOpperCustomModelHistoryLimitError
      ) {
        throw new HTTPException(422, { message: error.message });
      }
      if (nestedPostgresSqlState(error) === "23505") {
        throw new HTTPException(422, {
          message: "Opper custom model already exists",
        });
      }
      throw error;
    }
  });

  app.delete("/v1/workspaces/:workspaceId/opper-custom-models/:customModelId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireWorkspaceContributorGrant(c, deps, workspaceId);
    const customModelId = c.req.param("customModelId");
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        customModelId,
      )
    ) {
      throw new HTTPException(422, {
        message: "invalid Opper custom model id",
      });
    }
    const parsed = parseRequestBody(
      DeleteWorkspaceOpperCustomModelRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "invalid Opper custom model deletion" },
    );
    const removed = await deleteWorkspaceProviderCustomModel(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      providerKind: "opper",
      customModelId,
      expectedVersion: parsed.expectedVersion,
      operationId: parsed.operationId,
      requestHash: workspaceCustomModelRequestHash({
        action: "delete",
        customModelId,
        expectedVersion: parsed.expectedVersion,
      }),
    });
    if (removed.outcome === "not_found") {
      throw new HTTPException(404, {
        message: "Opper custom model not found",
      });
    }
    if (removed.outcome === "conflict") {
      throw new HTTPException(409, {
        message: "Opper custom model changed; reload and retry",
      });
    }
    return c.body(null, 204);
  });
}
