import { retryWhileMissing } from "@opengeni/storage";
import { allowedFirstPartyMcpToolsForSession } from "@opengeni/config";
import {
  type FirstPartyMcpToolName,
  AgentLearningContext,
  AgentLearningOverridePatch,
  KnowledgeEntryListRequest,
  KnowledgeSavePreparationRequest,
  KnowledgeReviewBatchListRequest,
  KnowledgeEntryBatchReviewRequest,
  AgentInstructionReviewRequest,
  KnowledgeEntryReviewRequest,
  KnowledgeEntryRestoreRequest,
  KnowledgeEntrySaveRequest,
  KnowledgeEntryReachRecord,
  KnowledgeOriginalFileDownload,
  UpdateKnowledgeEntryReachRequest,
} from "@opengeni/contracts";
import {
  changeKnowledgeEntryReach,
  KnowledgeFileRefusedError,
  KnowledgeFileRetryableError,
  prepareKnowledgeFile,
  prepareKnowledgeSave,
  searchKnowledgeEntries,
  KnowledgeVectorCreditsDisabledError,
  KnowledgeVectorFundingError,
  KnowledgeVectorQueryRejectedError,
  authorizationWorkspaceLimit,
  hasPermission,
  knowledgeContextForAccess,
  requireAccessGrantAuthorization,
  requireReachWithinLimit,
  requireSessionAuthorization,
  requireWorkspaceContributorGrant,
  requireWorkspaceSettingsGrant,
  type AccessGrantAuthorization,
  type ApiRouteDeps,
} from "@opengeni/core";
import {
  getKnowledgeOriginalFile,
  recordAuditEvent,
  archiveKnowledgeEntry,
  getAgentLearningSettings,
  getKnowledgeEntry,
  getKnowledgeEntryReach,
  listAgentLearningOverrides,
  listKnowledgeEntryHistory,
  listKnowledgeReviewBatches,
  nestedPostgresSqlState,
  restoreKnowledgeEntry,
  reviewKnowledgeEntry,
  saveAgentLearningSettings,
  saveKnowledgeEntry,
  reviewKnowledgeEntries,
  reviewAgentInstruction,
  listAgentInstructionReviews,
  KnowledgeEntryIdRequiredError,
  KnowledgeEntryIdTakenError,
} from "@opengeni/db";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { withAccessGrantSessionRlsContext } from "../access-grant-rls";
import { ApiHttpError } from "../http/api-error";
import { observeKnowledgeRead, observeKnowledgeSearch } from "../knowledge-observability";
import { userContentSignedGetUrlOptions } from "../http/user-content";
import { parseRequestJson, parseRequestQuery, requestValidationError } from "../http/request-body";

const ReadSettings = z
  .object({
    scope: z.enum(["workspace", "personal", "context"]).default("workspace"),
    source: AgentLearningContext.optional(),
  })
  .strict();
const WriteSettings = ReadSettings.extend({
  scope: z.enum(["workspace", "personal"]).default("workspace"),
  operationId: z.uuid(),
  expectedVersion: z.number().int().nonnegative(),
  settings: AgentLearningOverridePatch,
});
const Id = z.uuid();
/** How every Knowledge route answers invalid input: 422, naming the fields. */
const KNOWLEDGE_REQUEST = { status: 422, message: "Invalid Knowledge request" } as const;
function knowledgeHttpError(error: unknown): never {
  if (error instanceof HTTPException) throw error;
  if (error instanceof KnowledgeVectorFundingError)
    throw new ApiHttpError(402, {
      code: "payment_required",
      message: error.message,
      details: { code: error.code, keywordAvailable: true },
    });
  if (error instanceof KnowledgeVectorCreditsDisabledError)
    throw new ApiHttpError(403, {
      code: "forbidden",
      message: error.message,
      details: { code: error.code, keywordAvailable: true },
    });
  if (error instanceof KnowledgeVectorQueryRejectedError)
    throw new ApiHttpError(error.code === "quota" ? 429 : 422, {
      code: error.code === "quota" ? "limit_exceeded" : "validation_failed",
      message: error.message,
      details: { code: error.code, keywordAvailable: true },
    });
  if (error instanceof KnowledgeEntryIdTakenError)
    throw new ApiHttpError(409, {
      code: "conflict",
      message: error.message,
      details: { code: error.code },
    });
  if (error instanceof KnowledgeEntryIdRequiredError)
    throw new ApiHttpError(422, {
      code: "validation_failed",
      message: error.message,
      details: { code: error.code },
    });
  if (error instanceof KnowledgeFileRefusedError)
    throw new ApiHttpError(422, {
      code: "validation_failed",
      message: error.message,
      details: { code: error.code },
    });
  if (error instanceof KnowledgeFileRetryableError)
    throw new ApiHttpError(503, {
      code: "upstream_unavailable",
      message: error.message,
      retryable: true,
      outcomeUnknown: false,
      details: { code: error.code },
    });
  if (error instanceof z.ZodError) throw requestValidationError(error, "body", KNOWLEDGE_REQUEST);
  const state = nestedPostgresSqlState(error);
  if (state === "40001" || state === "23505")
    throw new HTTPException(409, { message: "This item changed. Refresh it and try again." });
  if (state === "42501")
    throw new HTTPException(403, {
      message: "This Knowledge operation is not available with your access or learning settings.",
    });
  if (state === "22023" || state === "23514")
    throw new HTTPException(422, { message: "Invalid Knowledge operation or reference." });
  throw error;
}

export function registerKnowledgeRoutes(app: Hono, deps: ApiRouteDeps) {
  const base = "/v1/workspaces/:workspaceId/knowledge/entries";
  async function run<T>(
    c: Context,
    write: boolean,
    fn: (
      context: Awaited<ReturnType<typeof knowledgeContextForAccess>>,
      access: AccessGrantAuthorization,
    ) => Promise<T>,
    readPermission: "documents:search" | "workspace:read" = "documents:search",
  ) {
    try {
      const access = await requireAccessGrantAuthorization(
        c,
        deps,
        c.req.param("workspaceId")!,
        write
          ? "documents:manage"
          : readPermission === "workspace:read"
            ? undefined
            : readPermission,
      );
      // Preserve existing document-reader access to the settings read while
      // admitting workspace readers to that one endpoint as well.
      const permission = write
        ? "documents:manage"
        : readPermission === "workspace:read" &&
            hasPermission(access.grant.permissions, "documents:search")
          ? "documents:search"
          : readPermission;
      return await withAccessGrantSessionRlsContext(deps, access.grant, async () => {
        const context = await knowledgeContextForAccess(deps, access, permission);
        c.header("cache-control", "private, no-store");
        return fn(context, access);
      });
    } catch (error) {
      knowledgeHttpError(error);
    }
  }
  app.post("/v1/workspaces/:workspaceId/knowledge/files/:fileId/prepare", (c) =>
    run(c, false, async (context) => {
      const access = await requireAccessGrantAuthorization(
        c,
        deps,
        context.workspaceId,
        "files:read",
      );
      const selected = access.grant.metadata?.firstPartyMcpTools as
        | FirstPartyMcpToolName[]
        | undefined;
      if (
        context.actor.kind !== "agent" ||
        !selected ||
        !allowedFirstPartyMcpToolsForSession(deps.settings, selected).includes(
          "knowledge_retain_file",
        )
      )
        throw new HTTPException(403, {
          message: "Source preparation is unavailable for this task",
        });
      const body = await c.req.text();
      let input: unknown = {};
      try {
        input = body ? JSON.parse(body) : {};
      } catch {
        throw new HTTPException(400, { message: "Invalid source preparation JSON" });
      }
      const { purpose } = z
        .object({ purpose: z.enum(["evidence", "reference"]).default("evidence") })
        .strict()
        .parse(input);
      return c.json(
        await prepareKnowledgeFile(deps, context, Id.parse(c.req.param("fileId")), purpose),
      );
    }),
  );
  app.post(`${base}/:entryId/file/download-url`, (c) =>
    run(c, false, async (context) => {
      const access = await requireAccessGrantAuthorization(
        c,
        deps,
        context.workspaceId,
        "files:read",
      );
      const { revisionId } = await parseRequestJson(
        c,
        z.object({ revisionId: z.uuid().optional() }).strict(),
      );
      const entryId = Id.parse(c.req.param("entryId"));
      const file = await getKnowledgeOriginalFile(deps.db, context, entryId, revisionId);
      if (!file) throw new HTTPException(404, { message: "Original file unavailable" });
      if (!deps.objectStorage)
        throw new HTTPException(503, { message: "File storage is unavailable" });
      if (
        !(await retryWhileMissing(async () =>
          (await deps.objectStorage!.fileExists(file)) ? true : null,
        ))
      )
        throw new HTTPException(410, { message: "Original file bytes are unavailable" });
      const signed = await deps.objectStorage.createGetUrl({
        key: file.objectKey,
        ...userContentSignedGetUrlOptions(file.contentType, file.filename),
      });
      await recordAuditEvent(deps.db, {
        accountId: context.accountId,
        workspaceId: context.workspaceId,
        subjectId: access.grant.subjectId,
        action: "file.signed_url.issued",
        targetType: "knowledge_entry",
        targetId: entryId,
        metadata: { fileId: file.id, kind: "download", expiresAt: signed.expiresAt.toISOString() },
      });
      return c.json(
        KnowledgeOriginalFileDownload.parse({
          url: signed.url,
          expiresAt: signed.expiresAt.toISOString(),
          fileId: file.id,
          filename: file.filename,
          contentType: file.contentType,
          sizeBytes: file.sizeBytes,
        }),
      );
    }),
  );
  app.post(`${base}/prepare-save`, (c) =>
    run(c, false, async (context) => {
      if (context.actor.kind === "agent") {
        const access = await requireAccessGrantAuthorization(
          c,
          deps,
          context.workspaceId,
          "documents:search",
        );
        const selected = access.grant.metadata?.firstPartyMcpTools as
          | FirstPartyMcpToolName[]
          | undefined;
        if (
          !selected ||
          !allowedFirstPartyMcpToolsForSession(deps.settings, selected).includes(
            "knowledge_prepare_save",
          )
        )
          throw new HTTPException(403, {
            message: "Knowledge preparation is unavailable for this task",
          });
      }
      return c.json(
        await prepareKnowledgeSave(
          deps.db,
          context,
          await parseRequestJson(c, KnowledgeSavePreparationRequest),
          () => deps.getDocumentServices().embedder,
          undefined,
          deps.settings,
        ),
      );
    }),
  );
  app.post(`${base}/search`, (c) =>
    run(c, false, async (context) => {
      const request = await parseRequestJson(c, KnowledgeEntryListRequest);
      return c.json(
        await observeKnowledgeSearch(deps.observability, "http", request, () =>
          searchKnowledgeEntries(
            deps.db,
            context,
            request,
            () => deps.getDocumentServices().embedder,
            deps.settings,
          ),
        ),
      );
    }),
  );
  app.get("/v1/workspaces/:workspaceId/knowledge/review-groups", (c) =>
    run(c, true, async (context) => {
      const query = c.req.query();
      return c.json(
        await listKnowledgeReviewBatches(
          deps.db,
          context,
          parseRequestQuery(
            KnowledgeReviewBatchListRequest,
            { ...query, ...(query.limit ? { limit: Number(query.limit) } : {}) },
            KNOWLEDGE_REQUEST,
          ),
        ),
      );
    }),
  );
  app.post(`${base}/review`, (c) =>
    run(c, true, async (context) =>
      c.json(
        await reviewKnowledgeEntries(
          deps.db,
          context,
          await parseRequestJson(c, KnowledgeEntryBatchReviewRequest),
        ),
      ),
    ),
  );
  app.get(base, (c) =>
    run(c, false, async (context) => {
      const query = c.req.query();
      const request = parseRequestQuery(
        KnowledgeEntryListRequest,
        { ...query, ...(query.limit ? { limit: Number(query.limit) } : {}) },
        KNOWLEDGE_REQUEST,
      );
      return c.json(
        await observeKnowledgeSearch(deps.observability, "http", request, () =>
          searchKnowledgeEntries(
            deps.db,
            context,
            request,
            () => deps.getDocumentServices().embedder,
            deps.settings,
          ),
        ),
      );
    }),
  );
  app.post(base, (c) =>
    run(c, true, async (context, access) => {
      const request = await parseRequestJson(c, KnowledgeEntrySaveRequest);
      if (request.scope === "organization")
        requireReachWithinLimit(
          authorizationWorkspaceLimit(access),
          null,
          "Organization Knowledge",
        );
      const result = await saveKnowledgeEntry(deps.db, context, request);
      return c.json(result, result.replayed ? 200 : 201);
    }),
  );
  app.get(`${base}/:entryId/history`, (c) =>
    run(c, false, async (context) =>
      c.json(
        await listKnowledgeEntryHistory(
          deps.db,
          context,
          Id.parse(c.req.param("entryId")),
          c.req.query("beforeRevision")
            ? z.coerce.number().int().positive().parse(c.req.query("beforeRevision"))
            : undefined,
        ),
      ),
    ),
  );
  app.get(`${base}/:entryId`, (c) =>
    run(c, false, async (context) => {
      const options = parseRequestQuery(
        z
          .object({
            revisionId: Id.optional(),
            view: z.enum(["published", "needs_review", "archived", "rejected"]).optional(),
          })
          .strict(),
        c.req.query(),
        KNOWLEDGE_REQUEST,
      );
      const entry = await getKnowledgeEntry(
        deps.db,
        context,
        Id.parse(c.req.param("entryId")),
        options,
      );
      observeKnowledgeRead(deps.observability, "http", entry !== null);
      if (!entry) throw new HTTPException(404, { message: "Knowledge entry not found" });
      return c.json(entry);
    }),
  );
  app.post(`${base}/:entryId/review`, (c) =>
    run(c, true, async (context) => {
      const request = KnowledgeEntryReviewRequest.parse({
        ...(await c.req.json()),
        entryId: c.req.param("entryId"),
      });
      return c.json(await reviewKnowledgeEntry(deps.db, context, request));
    }),
  );
  app.post(`${base}/:entryId/restore`, (c) =>
    run(c, true, async (context) => {
      const request = KnowledgeEntryRestoreRequest.parse({
        ...(await c.req.json()),
        entryId: c.req.param("entryId"),
      });
      return c.json(await restoreKnowledgeEntry(deps.db, context, request));
    }),
  );
  app.post(`${base}/:entryId/archive`, (c) =>
    run(c, true, async (context) => {
      const request = await parseRequestJson(
        c,
        z.object({ operationId: Id, expectedVersion: z.number().int().positive() }).strict(),
      );
      return c.json(
        await archiveKnowledgeEntry(deps.db, context, {
          ...request,
          entryId: Id.parse(c.req.param("entryId")),
        }),
      );
    }),
  );
  // Where an organization or personal entry works besides the workspace it
  // was added in. Readable by anyone who can open the entry here; changed by
  // whoever may write its scope (the owner, for a personal entry).
  app.get(`${base}/:entryId/reach`, (c) =>
    run(c, false, async (context) => {
      if (context.actor.kind === "agent")
        throw new HTTPException(403, { message: "Only people choose where Knowledge works." });
      const reach = await getKnowledgeEntryReach(
        deps.db,
        context,
        Id.parse(c.req.param("entryId")),
      );
      if (!reach) throw new HTTPException(404, { message: "Knowledge entry not found" });
      return c.json(KnowledgeEntryReachRecord.parse(reach));
    }),
  );
  app.put(`${base}/:entryId/reach`, (c) =>
    run(c, true, async (context) => {
      if (context.actor.kind === "agent")
        throw new HTTPException(403, { message: "Only people choose where Knowledge works." });
      const request = await parseRequestJson(
        c,
        UpdateKnowledgeEntryReachRequest,
        KNOWLEDGE_REQUEST,
      );
      return c.json(
        KnowledgeEntryReachRecord.parse(
          await changeKnowledgeEntryReach(deps, context, Id.parse(c.req.param("entryId")), request),
        ),
      );
    }),
  );

  const learning = "/v1/workspaces/:workspaceId/agent-learning";
  async function instructionReviewContext(
    c: Context,
    context: Awaited<ReturnType<typeof knowledgeContextForAccess>>,
  ) {
    if (context.actor.kind !== "human")
      throw new HTTPException(403, {
        message: "Instruction review requires an authenticated person",
      });
    // Whoever may edit the workspace's instructions reviews the agent's
    // proposed changes to them; the learning settings stay with admins.
    await requireWorkspaceContributorGrant(c, deps, context.workspaceId);
    context.actor.settingsScopes = ["workspace"];
    return context;
  }
  app.get(`${learning}/instructions/reviews`, (c) =>
    run(c, false, async (context) =>
      c.json(
        await listAgentInstructionReviews(
          deps.db,
          await instructionReviewContext(c, context),
          c.req.query("cursor"),
        ),
      ),
    ),
  );
  app.post(`${learning}/instructions/review`, (c) =>
    run(c, false, async (context) =>
      c.json(
        await reviewAgentInstruction(
          deps.db,
          await instructionReviewContext(c, context),
          await parseRequestJson(c, AgentInstructionReviewRequest),
        ),
      ),
    ),
  );
  app.post(`${learning}/read`, (c) =>
    // Members can inspect the settings relevant to their admitted workspace or
    // owner context without gaining Knowledge search or settings-write access.
    // The database still requires a human and checks each source's owner layer.
    run(
      c,
      false,
      async (context) => {
        const request = await parseRequestJson(c, ReadSettings);
        return c.json(
          await getAgentLearningSettings(deps.db, context, request.scope, request.source),
        );
      },
      "workspace:read",
    ),
  );
  app.get(`${learning}/overrides`, (c) =>
    run(c, false, async (context) => {
      const scope = z
        .enum(["workspace", "personal"])
        .default("workspace")
        .parse(c.req.query("scope"));
      return c.json(await listAgentLearningOverrides(deps.db, context, scope));
    }),
  );
  app.post(learning, (c) =>
    run(c, false, async (context) => {
      const request = await parseRequestJson(c, WriteSettings);
      if (context.actor.kind !== "human")
        throw new HTTPException(403, { message: "Agents cannot change learning settings" });
      const access = await requireAccessGrantAuthorization(c, deps, context.workspaceId);
      if (request.source?.kind === "chat") {
        if (!hasPermission(access.grant.permissions, "sessions:control"))
          throw new HTTPException(403, { message: "Chat settings require session control" });
        await requireSessionAuthorization(deps, access.grant, {
          sessionId: request.source.id,
          operation: "session.context.write",
          surface: "http",
        });
        context.actor.settingsScopes = [request.scope];
      } else if (request.source?.kind === "scheduled_task") {
        if (!hasPermission(access.grant.permissions, "scheduled_tasks:manage"))
          throw new HTTPException(403, {
            message: "Scheduled task settings require task management",
          });
        context.actor.settingsScopes = [request.scope];
      } else if (request.scope === "workspace") {
        await requireWorkspaceSettingsGrant(c, deps, context.workspaceId);
        context.actor.settingsScopes = ["workspace"];
      }
      return c.json(await saveAgentLearningSettings(deps.db, context, request));
    }),
  );
}
