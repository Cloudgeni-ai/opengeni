import { configuredStaticUsageLimits, sandboxImageAllowlist } from "@opengeni/config";
import {
  type AccessContext,
  CreateWorkspaceRequest,
  EnsureWorkspaceRequest,
  EnsureWorkspaceResponse,
  MemberDefaultExecutionTarget,
  type Permission,
  SESSION_ARCHIVE_IDLE_DAYS_MAX,
  SessionArchivePreview,
  SetWorkspaceDefaultRigRequest,
  UpdateMemberDefaultExecutionTargetRequest,
  UpdateWorkspaceRequest,
  UpdateWorkspaceSettingsRequest,
  WORKSPACE_CONTROL_ACTOR_MAX_BYTES,
  Workspace,
  WorkspaceInferenceControlRequest,
  WorkspaceListPage,
  WorkspacePauseTimerRequest,
  WorkspaceSessionArchiveIdleDays,
  machineCanBeWorkspaceDefault,
  resolveWorkspaceRecordingSettings,
  workspaceControlUtf8Bytes,
} from "@opengeni/contracts";
import { AddExternalWorkspaceMemberRequest } from "@opengeni/contracts/external-identities";
import {
  type ApiRouteDeps,
  ClassifiedRefusal,
  accountScopedApiKeyWorkspaceAuthority,
  addExternalWorkspaceMemberForRequest,
  controlHumanWorkspace,
  controlHumanWorkspaceTimer,
  credentialWorkspaceLimit,
  getManagedAuthRequestActorEpoch,
  hasPermission,
  isDeveloperSetupApiKeyContext,
  listExternalActorWorkspaces,
  memberExecutionTargetUsable,
  organizationPermissionRefusal,
  organizationWorkspaceInScope,
  requireAccessContext,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requireFreshAccessGrant,
  requireLimit,
  requireWorkspaceContributorGrant,
  requireWorkspaceSettingsGrant,
  requireWorkspaceWithinLimit,
  resolveMemberExecutionDefault,
} from "@opengeni/core";
import {
  PERSONAL_WORKSPACE_EXTERNAL_SOURCE,
  SessionControlConflictError,
  WORKSPACE_PAGE_MAX_LIMIT,
  WorkspaceExternalIdentityConflictError,
  WorkspaceLimitExceededError,
  type WorkspacePage,
  WorkspacePageCursorError,
  type WorkspacePageSource,
  WorkspacePauseTimerInputError,
  WorkspaceSlugConflictError,
  allWorkspacePermissions,
  clearWorkspaceMemberExecutionDefault,
  createWorkspace,
  ensureWorkspaceByExternalIdentity,
  countSessionsIdleFor,
  findWorkspaceByExternalIdentity,
  forgetWorkspaceRecordingVoices,
  getEnrollment,
  getRig,
  getSandbox,
  grantWorkspaceAccess,
  listSharedWorkspacesForAccount,
  listWorkspaceControlEvents,
  listWorkspacePage,
  listWorkspacesForSubject,
  markWorkspaceManagedByApiKey,
  nestedPostgresSqlState,
  pageWorkspaceList,
  requireWorkspace,
  setWorkspaceDefaultRig,
  setWorkspaceMemberExecutionDefault,
  updateWorkspace,
  updateWorkspaceSettings,
  workspaceControlRequestLockTimeoutMs,
} from "@opengeni/db";
import { updateWorkspaceSettingsWithToolDefaults } from "@opengeni/db/workspace-tool-defaults";
import { boundWorkspaceControlHttpPage } from "@opengeni/events";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { ApiHttpError } from "../http/api-error";
import { boundedLimit } from "../http/common";
import { parseRequestBody, parseRequestJson, readRequestJson } from "../http/request-body";
import { liveStreamSignal } from "../http/server-drain";
import { browserSseDeliveryOptions, sseWorkspaceControlStream } from "../http/sse";
import { workspaceControlEventVisibility } from "../workspace-control-visibility";
import { deleteWorkspaceForRequest } from "../workspace-deletion";
import { requireAllowedSessionArchiveIdleDays } from "../workspace-session-archive";
import { requireAiProcessingConsent } from "./ai-processing-consent";
import { commandConflictResponse } from "./sessions/http-responses";
import { registerCustomModelRoutes } from "./workspaces/custom-models";
import { registerWorkspaceMemberRoutes } from "./workspaces/members";
import {
  registerModelCatalogRoutes,
  registerModelPolicyRoutes,
  registerRealtimeModelCatalogRoutes,
} from "./workspaces/model-catalog";
import {
  externalWorkspaceAccountId,
  workspaceUpdateRequestsAccountTransfer,
  workspaceUpdateRequestsSettings,
} from "./workspaces/requests";

/**
 * `limit` and `cursor` of a workspace list page. A limit above
 * WORKSPACE_PAGE_MAX_LIMIT returns a page of that many; the cursor goes on.
 */
function workspacePageRequest(
  limit: string | undefined,
  cursor: string | undefined,
): { limit?: number; cursor: string | null } {
  if (limit !== undefined && !/^[1-9]\d{0,15}$/u.test(limit))
    throw new HTTPException(400, {
      message: "limit must be a positive integer",
    });
  const size = limit === undefined ? undefined : Math.min(Number(limit), WORKSPACE_PAGE_MAX_LIMIT);
  return { ...(size === undefined ? {} : { limit: size }), cursor: cursor || null };
}

/**
 * A workspace an organization API key creates is managed by the product
 * that holds the key: Opengeni Console lists it, and its end users'
 * sessions there are reviewable by the organization's owners and admins.
 * A marker only; failing to write it never fails the creation.
 */
async function markProductManagedWorkspace(
  routeDeps: ApiRouteDeps,
  context: AccessContext,
  accountId: string,
  workspaceId: string,
): Promise<void> {
  if (!context.subjectId.startsWith("api_key:")) return;
  const apiKeyId = context.subjectId.slice("api_key:".length);
  try {
    await markWorkspaceManagedByApiKey(routeDeps.db, {
      accountId,
      workspaceId,
      apiKeyId: /^[0-9a-f-]{36}$/i.test(apiKeyId) ? apiKeyId : null,
    });
  } catch (error) {
    console.warn("[console] could not mark a key-created workspace as managed", {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The clear answer for a workspace write the database refused; other errors pass through. */
function workspaceWriteHttpError(error: unknown): unknown {
  if (error instanceof WorkspaceExternalIdentityConflictError)
    return new HTTPException(409, { message: "external workspace identity is already in use" });
  if (error instanceof WorkspaceSlugConflictError)
    return new HTTPException(409, { message: "workspace slug is already in use" });
  if (error instanceof WorkspaceLimitExceededError)
    return new HTTPException(429, { message: error.message });
  return error;
}

function registerWorkspaceCollectionRoutes(app: Hono, deps: ApiRouteDeps): void {
  app.post("/v1/workspaces/:workspaceId/external-members", async (c) => {
    // Validate at the HTTP boundary so a malformed body is a 400, not a raw
    // schema error from the application layer.
    const body = await readRequestJson(c);
    parseRequestBody(AddExternalWorkspaceMemberRequest, body);
    return c.json(
      await addExternalWorkspaceMemberForRequest(c, deps, c.req.param("workspaceId"), body),
    );
  });

  app.get("/v1/access/me", async (c) => {
    return c.json(await requireAccessContext(c, deps));
  });

  app.get("/v1/workspaces/:workspaceId/access/grant", async (c) => {
    // Inventory may be empty for an external actor. Resolve the selected
    // workspace through the canonical membership/key-ceiling boundary.
    const grant = await requireAccessGrant(c, deps, c.req.param("workspaceId"));
    c.header("cache-control", "private, no-store");
    return c.json(grant);
  });

  app.get("/v1/workspaces", async (c) => {
    const context = await requireAccessContext(c, deps);
    // `view=page`, a `limit` or a `cursor` returns one bounded page and a
    // cursor; without them the historical complete array stays for older
    // clients. Query parameters rather than a new path are deliberate: an
    // older API ignores them and answers with its array, which clients accept
    // as the whole list.
    const pageView =
      c.req.query("view") === "page" ||
      c.req.query("limit") !== undefined ||
      c.req.query("cursor") !== undefined;
    const pageRequest = pageView
      ? workspacePageRequest(c.req.query("limit"), c.req.query("cursor"))
      : null;
    const respondPage = (page: WorkspacePage) =>
      c.json(
        WorkspaceListPage.parse({
          workspaces: page.workspaces.map((workspace) => Workspace.parse(workspace)),
          nextCursor: page.nextCursor,
        }),
      );
    const pageFrom = async (source: WorkspacePageSource) => {
      try {
        return respondPage(await listWorkspacePage(deps.db, { source, ...pageRequest }));
      } catch (error) {
        if (error instanceof WorkspacePageCursorError)
          throw new HTTPException(400, { message: error.message, cause: error });
        throw error;
      }
    };
    const externalWorkspaces = await listExternalActorWorkspaces(context, deps);
    if (externalWorkspaces !== null) {
      if (pageRequest) {
        try {
          return respondPage(pageWorkspaceList(externalWorkspaces, pageRequest));
        } catch (error) {
          if (error instanceof WorkspacePageCursorError)
            throw new HTTPException(400, { message: error.message, cause: error });
          throw error;
        }
      }
      return c.json(externalWorkspaces.map((workspace) => Workspace.parse(workspace)));
    }
    const accountScopedAuthority = accountScopedApiKeyWorkspaceAuthority(context);
    if (accountScopedAuthority) {
      if (!hasPermission(accountScopedAuthority.permissions, "workspace:read"))
        return pageRequest ? respondPage({ workspaces: [], nextCursor: null }) : c.json([]);
      if (pageRequest) {
        const scope = accountScopedAuthority.workspaceScope;
        return await pageFrom({
          kind: "organization",
          accountId: accountScopedAuthority.accountId,
          workspaceIds: scope.kind === "all" ? null : scope.workspaceIds,
        });
      }
      return c.json(
        (await listSharedWorkspacesForAccount(deps.db, accountScopedAuthority.accountId))
          .filter((workspace) =>
            organizationWorkspaceInScope(accountScopedAuthority.workspaceScope, workspace.id),
          )
          .map((workspace) => Workspace.parse(workspace)),
      );
    }
    const readableWorkspaceIds = [
      ...new Set(
        context.workspaceGrants
          .filter((grant) => hasPermission(grant.permissions, "workspace:read"))
          .map((grant) => grant.workspaceId),
      ),
    ];
    if (readableWorkspaceIds.length > 0) {
      if (pageRequest) return await pageFrom({ kind: "ids", workspaceIds: readableWorkspaceIds });
      const workspaces = await Promise.all(
        readableWorkspaceIds.map((workspaceId) => requireWorkspace(deps.db, workspaceId)),
      );
      return c.json(workspaces.map((workspace) => Workspace.parse(workspace)));
    }
    if (pageRequest) return await pageFrom({ kind: "subject", subjectId: context.subjectId });
    return c.json(
      (await listWorkspacesForSubject(deps.db, context.subjectId)).map((workspace) =>
        Workspace.parse(workspace),
      ),
    );
  });

  app.put("/v1/workspaces/external", async (c) => {
    const context = await requireAccessContext(c, deps);
    const request = await parseRequestJson(c, EnsureWorkspaceRequest);
    const accountId = externalWorkspaceAccountId(context, request.accountId);
    const payload = { ...request, accountId };
    requireAccountPermission(context, accountId, "workspace:create");
    refusePersonalWorkspaceIdentity(payload.externalSource);
    try {
      const existing = await findWorkspaceByExternalIdentity(deps.db, {
        accountId: payload.accountId,
        externalSource: payload.externalSource,
        externalId: payload.externalId,
      });
      if (existing) {
        if (existing.accountId !== payload.accountId || existing.kind !== "shared") {
          throw new WorkspaceExternalIdentityConflictError();
        }
        requireExistingWorkspaceInScope(context, existing.id);
        return c.json(
          EnsureWorkspaceResponse.parse({
            workspace: existing,
            created: false,
          }),
        );
      }
      await requireLimit(deps, {
        accountId: payload.accountId,
        action: "workspace:create",
        quantity: 1,
      });
      const result = await ensureWorkspaceByExternalIdentity(deps.db, {
        accountId: payload.accountId,
        externalSource: payload.externalSource,
        externalId: payload.externalId,
        name: payload.name,
        slug: payload.slug ?? null,
        ...(payload.agentInstructions !== undefined
          ? {
              agentInstructions: normalizeAgentInstructions(payload.agentInstructions),
            }
          : {}),
        maxWorkspacesPerAccount: workspaceLimit(deps),
      });
      const response = EnsureWorkspaceResponse.parse(result);
      if (result.created) {
        await markProductManagedWorkspace(deps, context, payload.accountId, result.workspace.id);
      } else {
        requireExistingWorkspaceInScope(context, result.workspace.id);
      }
      return result.created ? c.json(response, 201) : c.json(response);
    } catch (error) {
      throw workspaceWriteHttpError(error);
    }
  });

  app.post("/v1/workspaces", async (c) => {
    const context = await requireAccessContext(c, deps);
    const payload = await parseRequestJson(c, CreateWorkspaceRequest);
    const accountId = payload.accountId ?? context.defaultAccountId;
    if (!accountId) {
      throw new HTTPException(409, {
        message: "account selection is required",
      });
    }
    requireAccountPermission(context, accountId, "workspace:create");
    refusePersonalWorkspaceIdentity(payload.externalSource);
    await requireLimit(deps, {
      accountId,
      action: "workspace:create",
      quantity: 1,
    });
    try {
      const workspace = await createWorkspace(deps.db, {
        accountId,
        name: payload.name.trim(),
        slug: payload.slug?.trim() || null,
        externalSource: payload.externalSource ?? null,
        externalId: payload.externalId ?? null,
        ...(payload.agentInstructions !== undefined
          ? {
              agentInstructions: normalizeAgentInstructions(payload.agentInstructions),
            }
          : {}),
        maxWorkspacesPerAccount: workspaceLimit(deps),
      });
      await markProductManagedWorkspace(deps, context, accountId, workspace.id);
      // Setup keys already have canonical same-organization workspace access.
      // Do not widen that ceiling with an all-permissions creator membership.
      if (
        !isDeveloperSetupApiKeyContext(context) &&
        accountScopedApiKeyWorkspaceAuthority(context)?.permissionMode !== "explicit"
      ) {
        await grantWorkspaceAccess(deps.db, {
          accountId,
          workspaceId: workspace.id,
          subjectId: context.subjectId,
          role: "owner",
          permissions: allWorkspacePermissions,
          ...(context.subjectLabel ? { subjectLabel: context.subjectLabel } : {}),
        });
      }
      return c.json(Workspace.parse(workspace), 201);
    } catch (error) {
      throw workspaceWriteHttpError(error);
    }
  });

  app.get("/v1/workspaces/:workspaceId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    return c.json(Workspace.parse(await requireWorkspace(deps.db, workspaceId)));
  });

  app.patch("/v1/workspaces/:workspaceId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    // Each field has its own rule, checked below once the body says which
    // fields change: anyone who works here renames a shared workspace and
    // edits its instructions; the verified owner renames their Personal
    // workspace; only an admin changes its slug.
    const grant = await requireWorkspaceContributorGrant(c, deps, workspaceId);
    const body = await readRequestJson(c);
    if (workspaceUpdateRequestsSettings(body)) {
      throw new ApiHttpError(400, {
        code: "validation_failed",
        message:
          "Invalid request body: settings: workspace settings are not accepted here; send them to PATCH /v1/workspaces/:workspaceId/settings (SDK: updateWorkspaceSettings).",
        retryable: false,
        details: {
          code: "invalid_request_body",
          issues: [
            {
              path: "settings",
              message: "Use PATCH /v1/workspaces/:workspaceId/settings",
            },
          ],
          omittedIssueCount: 0,
        },
      });
    }
    if (workspaceUpdateRequestsAccountTransfer(body)) {
      throw new ApiHttpError(409, {
        code: "conflict",
        message:
          "A workspace is permanently owned by one organization; use workspace grants for same-organization access handoff.",
        retryable: false,
        outcomeUnknown: false,
        details: { code: "workspace_transfer_unsupported" },
      });
    }
    const payload = parseRequestBody(UpdateWorkspaceRequest, body);
    if (payload.slug !== undefined) {
      await requireAccessGrant(c, deps, workspaceId, "workspace:admin");
    }
    if (
      payload.name !== undefined &&
      !hasPermission(grant.permissions, "workspace:admin", grant.permissionMode) &&
      (await requireWorkspace(deps.db, workspaceId)).kind !== "shared"
    ) {
      // A Personal workspace is renamed by whoever changes its settings: its
      // verified owner, acting as themselves.
      await requireWorkspaceSettingsGrant(c, deps, workspaceId);
    }
    const workspace = await updateWorkspace(deps.db, workspaceId, {
      ...(payload.name !== undefined ? { name: payload.name.trim() } : {}),
      ...(payload.slug !== undefined ? { slug: payload.slug?.trim() || null } : {}),
      ...(payload.agentInstructions !== undefined
        ? {
            agentInstructions: normalizeAgentInstructions(payload.agentInstructions),
          }
        : {}),
    }).catch((error: unknown) => {
      throw workspaceWriteHttpError(error);
    });
    return c.json(Workspace.parse(workspace));
  });
}

function registerWorkspaceSettingsRoutes(app: Hono, deps: ApiRouteDeps): void {
  // Read is via GET /v1/workspaces/:workspaceId (Workspace.settings). This PATCH
  // deep-merges (top-level) a settings patch, preserving unknown/future keys.
  app.patch("/v1/workspaces/:workspaceId/settings", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireWorkspaceSettingsGrant(c, deps, workspaceId);
    const parsed = parseRequestBody(UpdateWorkspaceSettingsRequest, await c.req.json(), {
      status: 400,
      message: "invalid workspace settings patch",
    });
    requireAllowedSessionArchiveIdleDays(deps.settings, parsed);
    const requestedImage = parsed.defaultSandboxImage;
    if (requestedImage && !sandboxImageAllowlist(deps.settings).includes(requestedImage)) {
      throw new HTTPException(422, {
        message:
          "defaultSandboxImage must be one of the images in this deployment's OPENGENI_SANDBOX_IMAGE_ALLOWLIST",
      });
    }
    const executionTarget = parsed.defaultExecutionTarget;
    if (executionTarget?.kind === "machine") {
      const workspace = await requireWorkspace(deps.db, workspaceId);
      const machine = await getSandbox(deps.db, grant, executionTarget.targetSandboxId);
      const enrollment = machine?.enrollmentId
        ? await getEnrollment(deps.db, grant, machine.enrollmentId)
        : null;
      if (
        !deps.settings.sandboxOwnershipEnabled ||
        !deps.settings.sandboxSelfhostedEnabled ||
        !machine ||
        machine.kind !== "selfhosted" ||
        !machineCanBeWorkspaceDefault(machine, workspace) ||
        !enrollment ||
        enrollment.status !== "active"
      ) {
        throw new HTTPException(422, {
          message:
            workspace.kind === "personal"
              ? "Choose an available Connected Machine for the workspace default."
              : "Choose an available shared Connected Machine for the workspace default.",
        });
      }
    } else if (
      executionTarget?.kind === "managed" &&
      ["selfhosted", "none"].includes(deps.settings.sandboxBackend)
    ) {
      throw new HTTPException(422, {
        message: "This deployment does not provide a managed sandbox.",
      });
    }
    // Request-scoped: bound the exclusive control-prefix wait so a busy
    // workspace yields the retryable 503 instead of parking this request.
    try {
      const workspace = await updateWorkspaceSettingsWithToolDefaults(
        deps.db,
        workspaceId,
        parsed,
        { requireWorkspace, updateWorkspaceSettings },
        {
          controlLockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
        },
      );
      // Meetings that stop recognizing voices forget every remembered voice.
      if (
        parsed.recordings !== undefined &&
        resolveWorkspaceRecordingSettings(workspace.settings).voiceprints !== true
      ) {
        await forgetWorkspaceRecordingVoices(deps.db, { workspaceId, subjectId: grant.subjectId });
      }
      return c.json(Workspace.parse(workspace));
    } catch (error) {
      if (nestedPostgresSqlState(error) === "0A000") {
        throw new HTTPException(409, {
          message:
            "Memory settings moved to Settings > Agent learning. Refresh the app to change them.",
        });
      }
      throw error;
    }
  });

  // How many chats a shorter idle time would archive soon, for the settings
  // page to say before it is saved. Only for people who may change it.
  app.get("/v1/workspaces/:workspaceId/session-archive-preview", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireWorkspaceSettingsGrant(c, deps, workspaceId);
    const requested = WorkspaceSessionArchiveIdleDays.safeParse(Number(c.req.query("idleDays")));
    if (!requested.success) {
      throw new HTTPException(400, {
        message: `idleDays must be a whole number of days from 1 to ${SESSION_ARCHIVE_IDLE_DAYS_MAX}`,
      });
    }
    const idleDays = requested.data;
    const counted = await countSessionsIdleFor(
      deps.db,
      { accountId: grant.accountId, workspaceId },
      idleDays * 24 * 60 * 60,
    );
    return c.json(SessionArchivePreview.parse({ idleDays, ...counted }));
  });

  // "Your default machine": the caller's own placement for the new chats they
  // start here, ahead of the workspace default. Personal: nobody else reads it.
  app.get("/v1/workspaces/:workspaceId/my-default-execution-target", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:create");
    const resolved = await resolveMemberExecutionDefault(deps.db, deps.settings, {
      accountId: grant.accountId,
      workspaceId,
      subjectId: grant.subjectId,
    });
    return c.json(MemberDefaultExecutionTarget.parse(resolved));
  });

  app.put("/v1/workspaces/:workspaceId/my-default-execution-target", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:create");
    const parsed = parseRequestBody(UpdateMemberDefaultExecutionTargetRequest, await c.req.json(), {
      status: 400,
      message: "invalid default machine",
    });
    const access = { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId };
    if (parsed.target === null) {
      await clearWorkspaceMemberExecutionDefault(deps.db, access);
      return c.json(MemberDefaultExecutionTarget.parse({ target: null, usable: false }));
    }
    if (!(await memberExecutionTargetUsable(deps.db, deps.settings, access, parsed.target))) {
      throw new HTTPException(422, {
        message:
          parsed.target.kind === "managed"
            ? "This deployment does not provide a managed sandbox."
            : "Choose an available Connected Machine you can use.",
      });
    }
    await setWorkspaceMemberExecutionDefault(deps.db, { ...access, target: parsed.target });
    return c.json(MemberDefaultExecutionTarget.parse({ target: parsed.target, usable: true }));
  });
}

function registerWorkspaceControlRoutes(app: Hono, deps: ApiRouteDeps): void {
  app.post("/v1/workspaces/:workspaceId/pause-timer", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireWorkspaceSettingsGrant(c, deps, workspaceId);
    if (workspaceControlUtf8Bytes(grant.subjectId) > WORKSPACE_CONTROL_ACTOR_MAX_BYTES) {
      throw new HTTPException(400, { message: "workspace-control actor is too large" });
    }
    const parsed = parseRequestBody(
      WorkspacePauseTimerRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "Invalid pause timer" },
    );
    try {
      await controlHumanWorkspaceTimer(
        {
          db: deps.db,
          bus: deps.bus,
          workflowClient: deps.workflowClient,
          ...(deps.schedulePromptPostCommit
            ? { schedulePromptPostCommit: deps.schedulePromptPostCommit }
            : {}),
        },
        { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId },
        parsed,
      );
    } catch (error) {
      if (error instanceof SessionControlConflictError)
        throw new HTTPException(409, {
          message: "Workspace changed. Reopen the timer and try again.",
        });
      if (error instanceof WorkspacePauseTimerInputError)
        throw new HTTPException(400, { message: error.message });
      throw error;
    }
    return c.json({ ok: true });
  });

  app.post("/v1/workspaces/:workspaceId/inference-control", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireWorkspaceSettingsGrant(c, deps, workspaceId);
    if (workspaceControlUtf8Bytes(grant.subjectId) > WORKSPACE_CONTROL_ACTOR_MAX_BYTES) {
      throw new HTTPException(400, {
        message: "workspace-control actor is too large",
      });
    }
    const parsed = parseRequestBody(
      WorkspaceInferenceControlRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "invalid workspace inference-control request" },
    );
    if (parsed.action === "resume") await requireAiProcessingConsent(c, deps);
    try {
      return c.json(
        await controlHumanWorkspace(
          {
            db: deps.db,
            bus: deps.bus,
            workflowClient: deps.workflowClient,
            ...(deps.schedulePromptPostCommit
              ? { schedulePromptPostCommit: deps.schedulePromptPostCommit }
              : {}),
          },
          { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId },
          parsed,
        ),
      );
    } catch (error) {
      return commandConflictResponse(c, error);
    }
  });

  app.get("/v1/workspaces/:workspaceId/control-events", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "workspace:read",
    );
    const after = controlEventSequence(c.req.query("after"));
    const limit = boundedLimit(c.req.query("limit"));
    const fetched = await listWorkspaceControlEvents(deps.db, workspaceId, after, limit + 1);
    const countHasMore = fetched.length > limit;
    const scanned = fetched.slice(0, limit);
    const visible = await workspaceControlEventVisibility(
      deps,
      workspaceId,
      authorization,
    )(scanned);
    const page = boundWorkspaceControlHttpPage(visible);
    const truncated = countHasMore || page.truncated;
    // Events this reader cannot see still advance its cursor, so a page made
    // only of another person's private-chat events never stalls paging.
    const nextSequence = page.truncated ? page.nextSequence : (scanned.at(-1)?.sequence ?? null);
    c.header("X-OpenGeni-Page-Bytes", String(page.bytes));
    c.header("X-OpenGeni-Page-Truncated", String(truncated));
    if (nextSequence !== null) {
      c.header("X-OpenGeni-Next-After", String(nextSequence));
    }
    return c.json(page.events);
  });

  app.get("/v1/workspaces/:workspaceId/control-events/stream", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "workspace:read",
    );
    const after = controlEventSequence(c.req.query("after"));
    return await sseWorkspaceControlStream(
      deps.db,
      deps.bus,
      workspaceId,
      after,
      liveStreamSignal(c),
      {
        ...browserSseDeliveryOptions(c.req.query("transport")),
        observability: deps.observability,
        actorEpoch: getManagedAuthRequestActorEpoch(c.req.raw) ?? undefined,
        visibleControlEvents: workspaceControlEventVisibility(deps, workspaceId, authorization),
        reauthorize: async () => {
          await requireFreshAccessGrant(c, deps, workspaceId, "workspace:read");
        },
      },
    );
  });
}

function registerDefaultRigRoutes(app: Hono, deps: ApiRouteDeps): void {
  app.put("/v1/workspaces/:workspaceId/default-rig", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "rigs:manage");
    // Members may create and edit Sandbox Environments; which one every new
    // session starts in is a workspace setting. A person-less API key keeps
    // the rigs:manage it was explicitly given by an administrator.
    if (grant.principalKind !== "api_key")
      await requireWorkspaceSettingsGrant(c, deps, workspaceId);
    const payload = await parseRequestJson(c, SetWorkspaceDefaultRigRequest);
    if (payload.rigId) {
      const rig = await getRig(deps.db, grant, payload.rigId);
      if (!rig) {
        throw new HTTPException(422, {
          message: `unknown rigId: ${payload.rigId}`,
        });
      }
    }
    const workspace = await setWorkspaceDefaultRig(deps.db, workspaceId, payload.rigId);
    return c.json(Workspace.parse(workspace));
  });

  app.delete("/v1/workspaces/:workspaceId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:admin");
    await deleteWorkspaceForRequest(deps, {
      accountId: grant.accountId,
      workspaceId,
    });
    return c.body(null, 204);
  });
}

export function registerWorkspaceRoutes(app: Hono, deps: ApiRouteDeps): void {
  registerWorkspaceCollectionRoutes(app, deps);
  registerWorkspaceSettingsRoutes(app, deps);
  registerModelCatalogRoutes(app, deps);
  registerCustomModelRoutes(app, deps);
  registerRealtimeModelCatalogRoutes(app, deps);
  registerModelPolicyRoutes(app, deps);
  registerWorkspaceControlRoutes(app, deps);
  registerDefaultRigRoutes(app, deps);
  registerWorkspaceMemberRoutes(app, deps);
}

function workspaceLimit(deps: ApiRouteDeps): number | null {
  if (deps.settings.usageLimitsMode !== "static" && deps.settings.usageLimitsMode !== "managed") {
    return null;
  }
  return configuredStaticUsageLimits(deps.settings).maxWorkspacesPerAccount ?? null;
}

/**
 * Only Opengeni creates a Personal workspace, with its owner's membership. A
 * workspace created here with that identity would claim someone's Personal
 * workspace before they join.
 */
function refusePersonalWorkspaceIdentity(externalSource: string | null | undefined): void {
  if (externalSource?.trim() === PERSONAL_WORKSPACE_EXTERNAL_SOURCE) {
    throw new HTTPException(422, {
      message: "This external source is reserved for Personal workspaces.",
    });
  }
}

/** An external ID finds any workspace in the organization; a limited credential gets only its own. */
function requireExistingWorkspaceInScope(context: AccessContext, workspaceId: string): void {
  const key = accountScopedApiKeyWorkspaceAuthority(context);
  if (key && !organizationWorkspaceInScope(key.workspaceScope, workspaceId))
    throw new ClassifiedRefusal(
      403,
      "workspace is outside organization key scope",
      "organization_key_workspace_out_of_scope",
    );
  requireWorkspaceWithinLimit(credentialWorkspaceLimit(context), workspaceId);
}

// A persona override that is null or trims to empty collapses to null (use the
// deployment default). Otherwise the template is stored verbatim so the runtime
// can substitute the non-bypassable CORE at its {{core}} marker.
function normalizeAgentInstructions(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function requireAccountPermission(
  context: AccessContext,
  accountId: string,
  permission: Permission,
): void {
  const grant = context.accountGrants.find((candidate) => candidate.accountId === accountId);
  if (
    !grant ||
    (!grant.permissions.includes(permission) && !grant.permissions.includes("account:admin"))
  ) {
    throw organizationPermissionRefusal(context, permission);
  }
}

/** A cursor past the largest sequence reads an empty page. */
function controlEventSequence(raw: string | undefined): number {
  const sequence = Number.parseInt(raw ?? "0", 10) || 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, sequence));
}
