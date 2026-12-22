import { AZURE_LIVE_MODEL_ID } from "../azure-live";
import { billingOriginForAccessGrant } from "../access-grant-rls";
import { elevenLabsKeyAvailable, realtimeVoiceOptions } from "../realtime-websocket";
import { isNativeIosRequest, purchaseRefusalMessage } from "../http/native-purchase-presentation";
import {
  createRealtimeVoiceBilling,
  checkOwnSubscriptionPlan,
  deploymentRealtimeVoice,
  memberExecutionTargetUsable,
  realtimeVoiceRegionAllowed,
  realtimeVoiceVideoOffered,
  settingsWithInferenceResidency,
  realtimeVoiceOfferProblem,
  resolveMemberExecutionDefault,
  organizationPermissionRefusal,
} from "@opengeni/core";
import {
  creditBillingActive,
  OPENAI_LIVE_MODELS,
  openAiLiveRouteCapabilities,
  realtimeModelCapabilities,
  resolveFirstPartyDelegationVerificationSecrets,
  resolveOpenAiLiveModel,
  withDirectModelProviders,
  workspaceModelCompactionPolicy,
} from "@opengeni/config";
import {
  getWorkspaceSettings,
  workspaceOpenAiLiveConnectionFromConnections,
  listConnectionsMetadata,
  PERSONAL_WORKSPACE_EXTERNAL_SOURCE,
} from "@opengeni/db";
import {
  workspaceProviderApiKeyConnectionMetadataFromConnections,
  listWorkspaceProviderCustomModelsByKind,
  getOrganizationModelProviderCatalogForWorkspace,
  listOrganizationCompatibleEndpointsForWorkspace,
  loadWorkspaceModelCatalogInputs,
  type WorkspaceCustomModelProviderKind,
} from "@opengeni/db";
import { CLAUDE_CONNECTION_KINDS, type ClaudeConnectionCatalog } from "@opengeni/config";
import {
  markWorkspaceManagedByApiKey,
  SessionControlConflictError,
  WorkspacePauseTimerInputError,
} from "@opengeni/db";
import { updateWorkspaceSettingsWithToolDefaults } from "@opengeni/db/workspace-tool-defaults";
import {
  evaluateWorkspaceModelPolicy,
  machineCanBeWorkspaceDefault,
  MemberDefaultExecutionTarget,
  resolveRealtimeVoiceSettings,
  resolveWorkspaceRecordingSettings,
  resolveWorkspaceRealtimeDefaultModel,
  resolveWorkspaceRealtimeVoiceSettings,
  UpdateMemberDefaultExecutionTargetRequest,
  WorkspacePauseTimerRequest,
} from "@opengeni/contracts";
import {
  clearWorkspaceMemberExecutionDefault,
  forgetWorkspaceRecordingVoices,
  getWorkspaceConnectionModelRestrictions,
  setWorkspaceMemberExecutionDefault,
} from "@opengeni/db";
import { createHash } from "node:crypto";
import {
  AddWorkspaceMemberRequest,
  CreateWorkspaceRequest,
  EnsureWorkspaceRequest,
  EnsureWorkspaceResponse,
  ListWorkspaceMemberCandidatesResponse,
  ListWorkspaceMembersResponse,
  SetWorkspaceDefaultRigRequest,
  UpdateWorkspaceMemberRequest,
  CreateWorkspaceGatewayCustomModelRequest,
  CreateWorkspaceOpenRouterCustomModelRequest,
  DeleteWorkspaceGatewayCustomModelRequest,
  DeleteWorkspaceOpenRouterCustomModelRequest,
  UpdateWorkspaceModelPolicyRequest,
  WorkspaceModelPolicyResponse,
  UpdateWorkspaceRequest,
  UpdateWorkspaceSettingsRequest,
  WORKSPACE_CONTROL_ACTOR_MAX_BYTES,
  WorkspaceModelCatalogResponse,
  WorkspaceGatewayCustomModel,
  WorkspaceGatewayCustomModelsResponse,
  WorkspaceOpenRouterCustomModel,
  WorkspaceOpenRouterCustomModelsResponse,
  WorkspaceOpperCustomModelsResponse,
  CreateWorkspaceOpperCustomModelRequest,
  DeleteWorkspaceOpperCustomModelRequest,
  WorkspaceRealtimeModelCatalogResponse,
  WorkspaceInferenceControlRequest,
  Workspace,
  WorkspaceListPage,
  WorkspaceMember,
  workspaceControlUtf8Bytes,
  stableJson,
  type AccessContext,
  type Permission,
  type WorkspaceMemberCandidate,
  type WorkspaceMember as WorkspaceMemberValue,
} from "@opengeni/contracts";
import {
  loadWorkspaceCodexCatalogReadiness,
  releaseAdmissionBlocksAfterAccessChange,
} from "@opengeni/core";
import { REGION_RESTRICTED, REGION_RESTRICTED_MESSAGE } from "@opengeni/contracts";
import {
  allWorkspacePermissions,
  getBillingBalance,
  spendableCreditMicros,
  createWorkspace,
  ensureWorkspaceByExternalIdentity,
  findWorkspaceByExternalIdentity,
  getManagedUserProfilesByIds,
  getWorkspace,
  getSandbox,
  getEnrollment,
  getWorkspaceModelPolicy,
  getWorkspaceModelPolicyLayers,
  getOrganizationModelDefaults,
  selfModelPickerPreferences,
  deleteWorkspaceModelPolicy,
  grantWorkspaceAccess,
  listWorkspaceMembers,
  listWorkspaceMemberManagementCandidates,
  normalizeWorkspaceMembershipPermissions,
  listWorkspaceControlEvents,
  listSharedWorkspacesForAccount,
  listWorkspaceGatewayCustomModels,
  listWorkspaceOpenRouterCustomModels,
  createWorkspaceGatewayCustomModel,
  createWorkspaceOpenRouterCustomModel,
  deleteWorkspaceGatewayCustomModel,
  deleteWorkspaceOpenRouterCustomModel,
  replayWorkspaceGatewayCustomModelCreate,
  replayWorkspaceOpenRouterCustomModelCreate,
  listWorkspacesForSubject,
  listWorkspacePage,
  pageWorkspaceList,
  WORKSPACE_PAGE_MAX_LIMIT,
  WorkspacePageCursorError,
  type WorkspacePage,
  type WorkspacePageSource,
  nestedPostgresSqlState,
  removeWorkspaceMember,
  requireWorkspace,
  updateWorkspaceSettings,
  getRig,
  setWorkspaceDefaultRig,
  updateWorkspace,
  upsertWorkspaceMemberAsWorkspaceManager,
  upsertWorkspaceModelPolicy,
  listSubscriptionCoreCodexOperationCandidates,
  workspaceControlRequestLockTimeoutMs,
  WorkspaceGatewayCustomModelHistoryLimitError,
  WorkspaceOpenRouterCustomModelHistoryLimitError,
  WorkspaceExternalIdentityConflictError,
  WorkspaceGatewayCustomModelLimitError,
  WorkspaceOpenRouterCustomModelLimitError,
  WorkspaceOpperCustomModelLimitError,
  WorkspaceOpperCustomModelHistoryLimitError,
  listWorkspaceProviderCustomModels,
  createWorkspaceProviderCustomModel,
  deleteWorkspaceProviderCustomModel,
  replayWorkspaceProviderCustomModelCreate,
  WorkspaceLimitExceededError,
} from "@opengeni/db";
import { boundWorkspaceControlHttpPage } from "@opengeni/events";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  getManagedAuthRequestActorEpoch,
  accountScopedApiKeyWorkspaceAuthority,
  organizationWorkspaceInScope,
  hasPermission,
  managedHumanClientForAccessContext,
  requireAccessContext,
  requireApiKeyDelegationContext,
  requireExplicitPermissionDelegation,
  isDeveloperSetupApiKeyContext,
  listExternalActorWorkspaces,
  addExternalWorkspaceMemberForRequest,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requestChangesOwnWorkspaceAccess,
  requireWorkspaceMemberManagementAuthority,
  requireWorkspaceContributorGrant,
  requireWorkspaceSettingsGrant,
  requireFreshAccessGrant,
  resolveWorkspaceCatalogSettings,
  creditsDefaultSessionModel,
  loadCoreRoutedXaiCatalogReadiness,
  loadAntigravityModelIds,
  loadWorkspaceClaudeSubscriptionReadiness,
  loadCoreRoutedClaudeCatalogReadiness,
  withCoreRoutedXaiRestriction,
  resolveDefaultSessionModelForSelections,
  resolveWorkspaceModelSelection,
} from "@opengeni/core";
import { ClassifiedRefusal, requireLimit } from "@opengeni/core";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  assertWorkspaceMemberRemovable,
  assertWorkspaceMemberUpdateAllowed,
  controlHumanWorkspace,
  controlHumanWorkspaceTimer,
} from "@opengeni/core";
import { boundedLimit } from "../http/common";
import { ApiHttpError } from "../http/api-error";
import { browserSseDeliveryOptions, sseWorkspaceControlStream } from "../http/sse";
import { projectWorkspaceModelCatalog, withRegionAvailability } from "../model-catalog";
import { ownSubscriptionPlanNeeded, withOwnSubscriptionPlan } from "../own-subscription-plan";
import { deleteWorkspaceForRequest } from "../workspace-deletion";
import { workspaceControlEventVisibility } from "../workspace-control-visibility";
import {
  AI_GATEWAY_REALTIME_MODELS,
  ELEVENLABS_REALTIME_MODELS,
  CODEX_REALTIME_MODEL_ID,
  SUPERGROK_REALTIME_MODEL_ID,
  canonicalizeConfiguredModelId,
  configuredStaticUsageLimits,
  configuredGatewayUpstreamModelIds,
  configuredGatewayWorkspaceProductModelIds,
  configuredModelInputIdentities,
  configuredOpenRouterUpstreamModelIds,
  configuredOpenRouterWorkspaceProductModelIds,
  configuredOpperUpstreamModelIds,
  configuredOpperWorkspaceProductModelIds,
  WORKSPACE_OPPER_MODEL_ID_PREFIX,
  WORKSPACE_GATEWAY_MODEL_ID_PREFIX,
  WORKSPACE_OPENROUTER_MODEL_ID_PREFIX,
  sandboxImageAllowlist,
  type Settings,
} from "@opengeni/config";
import { AddExternalWorkspaceMemberRequest } from "@opengeni/contracts/external-identities";
import { accountContactEmail } from "@opengeni/contracts/passkey-only-account";
import { acceptedCustomModelDefinition } from "../custom-model-definitions";
import { parseRequestBody, parseRequestJson, readRequestJson } from "../http/request-body";
import { requireAiProcessingConsent } from "./ai-processing-consent";
import { liveStreamSignal } from "../http/server-drain";
import { workspaceXaiOperationAvailable } from "../xai-subscription-core";

export function canonicalWorkspacePolicyModelIds(
  settings: Settings,
  modelIds: string[] | null | undefined,
): string[] | null {
  if (modelIds === null || modelIds === undefined) {
    return null;
  }
  return [...new Set(modelIds.map((modelId) => canonicalizeConfiguredModelId(settings, modelId)))];
}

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

type WorkspaceMemberProjectionInput = Omit<WorkspaceMemberValue, "permissions"> & {
  permissions: unknown;
};

/**
 * Keep the roster readable across stored-permission contract changes. Unknown
 * values are never re-authorized: they are omitted from the public projection,
 * while every currently recognized permission is preserved in stored order.
 */
export function workspaceMembersResponse(members: readonly WorkspaceMemberProjectionInput[]) {
  return ListWorkspaceMembersResponse.parse({
    members: members.map((member) => ({
      ...member,
      permissions: normalizeWorkspaceMembershipPermissions(member.permissions),
    })),
  });
}

export function workspaceUpdateRequestsSettings(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.prototype.hasOwnProperty.call(value, "settings")
  );
}

export function workspaceUpdateRequestsAccountTransfer(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.prototype.hasOwnProperty.call(value, "accountId")
  );
}

/**
 * Owning organization for `PUT /v1/workspaces/external`. An organization API
 * key can only ever create workspaces in its own organization, so an omitted
 * `accountId` resolves to that organization. Every other caller - notably a
 * human who may belong to several organizations - must name it explicitly;
 * guessing a default there could create the workspace in the wrong tenant.
 */
export function externalWorkspaceAccountId(
  context: AccessContext,
  requested: string | undefined,
): string {
  if (requested !== undefined) return requested;
  const organizationKey = accountScopedApiKeyWorkspaceAuthority(context);
  if (organizationKey) return organizationKey.accountId;
  throw new ApiHttpError(400, {
    code: "validation_failed",
    message:
      "Invalid request body: accountId: required - pass the id of the organization that will own the workspace (only an organization API key may omit it).",
    retryable: false,
    details: {
      code: "invalid_request_body",
      issues: [{ path: "accountId", message: "Required" }],
      omittedIssueCount: 0,
    },
  });
}

/**
 * Codex Live readiness: any shared core connection that could serve a
 * realtime operation here.
 */
async function workspaceCodexRealtimeReady(
  routeDeps: ApiRouteDeps,
  grant: { accountId: string; subjectId: string },
  workspaceId: string,
): Promise<boolean> {
  if (!routeDeps.settings.codexSubscriptionEnabled) return false;
  const candidates = await listSubscriptionCoreCodexOperationCandidates(routeDeps.db, {
    kind: "workspace",
    accountId: grant.accountId,
    workspaceId,
    subjectId: grant.subjectId,
  });
  return candidates.length > 0;
}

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
        const authority = accountScopedApiKeyWorkspaceAuthority(context);
        if (authority && !organizationWorkspaceInScope(authority.workspaceScope, existing.id))
          throw new ClassifiedRefusal(
            403,
            "workspace is outside organization key scope",
            "organization_key_workspace_out_of_scope",
          );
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
      }
      const authority = accountScopedApiKeyWorkspaceAuthority(context);
      if (
        !result.created &&
        authority &&
        !organizationWorkspaceInScope(authority.workspaceScope, result.workspace.id)
      )
        throw new ClassifiedRefusal(
          403,
          "workspace is outside organization key scope",
          "organization_key_workspace_out_of_scope",
        );
      return result.created ? c.json(response, 201) : c.json(response);
    } catch (error) {
      if (error instanceof WorkspaceExternalIdentityConflictError) {
        throw new HTTPException(409, {
          message: "external workspace identity is already in use",
        });
      }
      if (error instanceof WorkspaceLimitExceededError) {
        throw new HTTPException(429, { message: error.message });
      }
      throw error;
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
      if (error instanceof WorkspaceLimitExceededError) {
        throw new HTTPException(429, { message: error.message });
      }
      throw error;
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

function registerModelCatalogRoutes(app: Hono, deps: ApiRouteDeps): void {
  // Per-workspace model/provider availability policy (the HARD blocker over
  // which providers/models may serve a turn at all). Absent row reads as
  // unrestricted {null, null}. No Azure AD credential resolver is wired here,
  // so bearer/federated definitions intentionally fail closed as not ready.
  app.get("/v1/workspaces/:workspaceId/model-catalog", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    const resolvedCatalog = await deps.resolveCatalogSettings();
    const providerKinds: WorkspaceCustomModelProviderKind[] = [
      "vercel_gateway",
      "openrouter",
      "opper",
      ...CLAUDE_CONNECTION_KINDS.filter(
        (kind) =>
          kind !== "claude_subscription" || resolvedCatalog.settings.claudeSubscriptionEnabled,
      ),
    ];
    // Claude by its provider route: the shared core's projection (readiness
    // and both Claude model restrictions) once it has cut over, else legacy.
    const claudeCore = loadCoreRoutedClaudeCatalogReadiness(deps.db, resolvedCatalog.settings, {
      accountId: grant.accountId,
      workspaceId,
      subjectId: grant.subjectId,
    });
    // Reuse the core's one-invocation public metadata scope. Subscription
    // readiness and live provider discovery remain separate, fresh reads.
    const catalogInputs =
      typeof deps.db.transaction === "function" &&
      typeof (deps.db as typeof deps.db & { rollback?: unknown }).rollback !== "function"
        ? loadWorkspaceModelCatalogInputs(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            providerKinds,
            organizationProviderKinds: [...providerKinds, "openai", "azure_openai"],
          })
        : undefined;
    // Whether this organization's plan includes its own subscriptions, and if
    // not, the plan that does. A failed read marks nothing: admission still
    // refuses with Upgrade, so a hint is never worth failing the catalog.
    const ownSubscriptionPlan = ownSubscriptionPlanNeeded(
      deps.db,
      resolvedCatalog.settings,
      grant.accountId,
    ).catch(() => null);
    // The person's own picker choice; their organization's default applies
    // without one. Visibility only, so a failed read never fails the catalog.
    const human = managedHumanClientForAccessContext(await requireAccessContext(c, deps));
    const ownNewestModelVersionsOnly = human
      ? selfModelPickerPreferences(deps.db, human.authUserId)
          .then((preferences) => preferences.newestModelVersionsOnly)
          .catch(() => null)
      : Promise.resolve(null);
    const workspaceConnectionsRead = catalogInputs?.then((inputs) => inputs.workspaceConnections);
    // The original promise remains in the catalog batch. On failure the
    // restrictions keep their standalone read rather than mask its error.
    const restrictionMetadata = workspaceConnectionsRead?.catch(() => undefined);
    const [
      currentConnectionModelRestrictions,
      policy,
      codexCatalog,
      xaiCatalog,
      antigravityModelIds,
      claudePool,
      workspaceConnections,
      workspaceCustomModels,
      organizationProviders,
      workspace,
      organizationDefaults,
      creditBalance,
      organizationCompatibleEndpoints,
    ] = await Promise.all([
      claudeCore.then((core) =>
        getWorkspaceConnectionModelRestrictions(
          deps.db,
          workspaceId,
          grant.subjectId,
          undefined,
          core?.restrictions,
          restrictionMetadata,
        ),
      ),
      getWorkspaceModelPolicy(deps.db, workspaceId),
      // By the organization's Codex cutover row: legacy without one, the
      // shared core for the caller when enabled, not ready while disabled.
      loadWorkspaceCodexCatalogReadiness(
        deps.db,
        resolvedCatalog.settings,
        { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId },
        { activeSettings: deps.settings },
      ),
      // SuperGrok runs only on the shared core: its projection, or not
      // ready on any other route.
      loadCoreRoutedXaiCatalogReadiness(deps.db, deps.settings, {
        accountId: grant.accountId,
        workspaceId,
        subjectId: grant.subjectId,
      }).then(async (core) => ({
        core,
        active: core?.ready ?? false,
      })),
      loadAntigravityModelIds(deps.db, deps.settings, {
        accountId: grant.accountId,
        workspaceId,
        subjectId: grant.subjectId,
      }),
      // The route read above decides for both Claude readers (read once).
      claudeCore.then(
        async (core) =>
          await loadWorkspaceClaudeSubscriptionReadiness(
            deps.db,
            resolvedCatalog.settings,
            { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId },
            core,
          ),
      ),
      workspaceConnectionsRead ?? listConnectionsMetadata(deps.db, workspaceId, null),
      catalogInputs?.then((inputs) => inputs.workspaceCustomModels) ??
        listWorkspaceProviderCustomModelsByKind(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          providerKinds,
        }),
      catalogInputs?.then((inputs) => inputs.organizationProviders) ??
        getOrganizationModelProviderCatalogForWorkspace(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          // Organization Azure OpenAI has no workspace custom-model rail.
          providerKinds: [...providerKinds, "openai", "azure_openai"],
        }),
      getWorkspace(deps.db, workspaceId),
      getOrganizationModelDefaults(deps.db, grant.accountId),
      deps.settings.billingMode === "stripe"
        ? getBillingBalance(deps.db, grant.accountId)
        : Promise.resolve(undefined),
      // The organization's own OpenAI-compatible endpoints this workspace can use.
      catalogInputs?.then((inputs) => inputs.organizationCompatibleEndpoints) ??
        listOrganizationCompatibleEndpointsForWorkspace(deps.db, {
          accountId: grant.accountId,
          workspaceId,
        }),
    ]);
    const xaiSubscriptionActive = xaiCatalog.active;
    const connectionModelRestrictions = xaiCatalog.core
      ? withCoreRoutedXaiRestriction(currentConnectionModelRestrictions, xaiCatalog.core)
      : currentConnectionModelRestrictions;
    const claudeConnections: ClaudeConnectionCatalog = {};
    const workspaceClaudeConnections: ClaudeConnectionCatalog = {};
    const workspaceConnectionActive = (kind: WorkspaceCustomModelProviderKind) =>
      workspaceProviderApiKeyConnectionMetadataFromConnections(workspaceConnections, kind) !== null;
    for (const kind of CLAUDE_CONNECTION_KINDS) {
      if (kind === "claude_subscription" && !resolvedCatalog.settings.claudeSubscriptionEnabled)
        continue;
      claudeConnections[kind] = {
        active:
          kind === "claude_subscription"
            ? claudePool.organization
            : organizationProviders[kind].active,
        models: organizationProviders[kind].models,
      };
      workspaceClaudeConnections[kind] = {
        active:
          kind === "claude_subscription" ? claudePool.workspace : workspaceConnectionActive(kind),
        models: workspaceCustomModels[kind],
      };
    }
    const workspaceCatalogSettings = withDirectModelProviders(
      resolvedCatalog.settings,
      workspaceConnections,
    );
    const selections = resolveWorkspaceModelSelection({
      claudeConnections,
      workspaceClaudeConnections,
      connectionModelRestrictions,
      settings: workspaceCatalogSettings,
      policy,
      observations: codexCatalog.observations,
      codexSubscriptionActive: codexCatalog.active,
      xaiSubscriptionActive,
      antigravityModelIds,
      workspaceGatewayConnectionActive: workspaceConnectionActive("vercel_gateway"),
      workspaceGatewayCustomModels: workspaceCustomModels.vercel_gateway,
      workspaceOpenRouterConnectionActive: workspaceConnectionActive("openrouter"),
      workspaceOpenRouterCustomModels: workspaceCustomModels.openrouter,
      organizationGatewayConnectionActive: organizationProviders.vercel_gateway.active,
      organizationOpenRouterConnectionActive: organizationProviders.openrouter.active,
      organizationGatewayCustomModels: organizationProviders.vercel_gateway.models,
      organizationOpenRouterCustomModels: organizationProviders.openrouter.models,
      workspaceOpperConnectionActive: workspaceConnectionActive("opper"),
      workspaceOpperCustomModels: workspaceCustomModels.opper,
      organizationOpperConnectionActive: organizationProviders.opper.active,
      organizationOpperCustomModels: organizationProviders.opper.models,
      organizationDirect: {
        openai: {
          active: organizationProviders.openai?.active === true,
          models: organizationProviders.openai?.models ?? [],
        },
        azure_openai: {
          active: organizationProviders.azure_openai?.active === true,
          endpoint: organizationProviders.azure_openai?.endpoint ?? null,
          models: organizationProviders.azure_openai?.models ?? [],
        },
      },
      organizationCompatibleEndpoints,
    });
    // The same precedence the server applies when a new chat, API create, or
    // scheduled occurrence names no model; published so pickers show it.
    const workspaceSettings = workspace?.settings ?? {};
    const defaultSelection = await resolveDefaultSessionModelForSelections(deps.db, {
      settings: workspaceCatalogSettings,
      accountId: grant.accountId,
      workspaceSettings,
      selections,
      organizationDefaults,
      ...(creditBalance ? { creditBalance } : {}),
    });
    const { requiredModelGeography } = await settingsWithInferenceResidency(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      settings: workspaceCatalogSettings,
    });
    const catalog = projectWorkspaceModelCatalog(
      withRegionAvailability(selections, requiredModelGeography),
      {
        defaultSelection,
        creditsSelection: creditsDefaultSessionModel({
          settings: workspaceCatalogSettings,
          selections,
          workspaceSettings,
          organizationDefaults,
        }),
      },
    );
    // The organization's allowlist is a ceiling the workspace's own list can
    // only narrow; say per model where it rules one out (Allowed models).
    if (
      organizationDefaults.allowedProviders !== null ||
      organizationDefaults.allowedModels !== null
    ) {
      const providerByModel = new Map(
        selections.map((selection) => [selection.model.id, selection.model.providerId]),
      );
      for (const model of catalog.models) {
        model.organizationAllowed = evaluateWorkspaceModelPolicy(
          {
            allowedProviders: organizationDefaults.allowedProviders,
            allowedModels: organizationDefaults.allowedModels,
            includeNewerModels: organizationDefaults.includeNewerModels === true,
            allowCreditModels: true,
          },
          {
            providerId: providerByModel.get(model.id) ?? model.provider,
            modelId: model.id,
            chargesCredits: false,
            predecessorModelIds: model.newerVersionOf ?? [],
          },
        ).allowed;
      }
    }
    for (const model of catalog.models) {
      model.compactionPolicy = workspaceModelCompactionPolicy(
        workspaceCatalogSettings,
        {
          id: model.id,
          contextWindowTokens:
            model.executionLimits?.contextWindowTokens ?? model.contextWindowTokens,
          effectiveContextWindowTokens:
            model.executionLimits?.effectiveContextWindowTokens ?? undefined,
          autoCompactTokenLimit: model.executionLimits?.autoCompactTokenLimit ?? undefined,
        },
        workspaceSettings,
        organizationDefaults,
      );
    }
    if (creditBalance) {
      for (const model of catalog.models) {
        if (model.cost !== "credits") continue;
        model.creditFunding = creditBalance.promotionalCredits?.some(
          (credit) => credit.remainingMicros > 0 && credit.eligibleModelIds.includes(model.id),
        )
          ? "promotional"
          : spendableCreditMicros(creditBalance, model.id) > 0
            ? "general"
            : "unavailable";
      }
    }
    c.header("cache-control", "private, no-store");
    return c.json(
      WorkspaceModelCatalogResponse.parse({
        ...withOwnSubscriptionPlan(catalog, selections, await ownSubscriptionPlan),
        newestModelVersionsOnly:
          (await ownNewestModelVersionsOnly) ??
          organizationDefaults.newestModelVersionsOnly === true,
      }),
    );
  });
}

function registerCustomModelRoutes(app: Hono, deps: ApiRouteDeps): void {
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

function registerRealtimeModelCatalogRoutes(app: Hono, deps: ApiRouteDeps): void {
  app.get("/v1/workspaces/:workspaceId/realtime-model-catalog", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    // One metadata read answers every workspace-key check below.
    const workspaceConnectionsRead = listConnectionsMetadata(deps.db, workspaceId, null);
    const [
      codexConnected,
      supergrokConnected,
      workspaceConnections,
      elevenLabsConnected,
      workspaceSettings,
      organizationDefaults,
      residencySettings,
      subscriptionAdmission,
      ios,
    ] = await Promise.all([
      workspaceCodexRealtimeReady(deps, grant, workspaceId),
      workspaceXaiOperationAvailable(deps.db, deps.settings, {
        accountId: grant.accountId,
        workspaceId,
        subjectId: grant.subjectId,
      }),
      workspaceConnectionsRead,
      elevenLabsKeyAvailable(
        deps.db,
        { accountId: grant.accountId, workspaceId },
        workspaceConnectionsRead,
      ),
      getWorkspaceSettings(deps.db, workspaceId),
      getOrganizationModelDefaults(deps.db, grant.accountId),
      settingsWithInferenceResidency(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        settings: deps.settings,
      }),
      billingOriginForAccessGrant(deps, grant).then((origin) =>
        checkOwnSubscriptionPlan(deps, grant.accountId, origin),
      ),
      isNativeIosRequest(c, deps),
    ]);
    const workspaceGatewayConnected =
      workspaceProviderApiKeyConnectionMetadataFromConnections(
        workspaceConnections,
        "vercel_gateway",
      ) !== null;
    const workspaceOpenAiLive = workspaceOpenAiLiveConnectionFromConnections(workspaceConnections);
    const availability = (
      credentialReady: boolean,
      credentialReason: string,
    ): { available: boolean; unavailableReason: string | null } => {
      return credentialReady
        ? { available: true, unavailableReason: null }
        : { available: false, unavailableReason: credentialReason };
    };
    const gatewayModels = Object.values(AI_GATEWAY_REALTIME_MODELS);
    const openAiLiveModels = Object.values(OPENAI_LIVE_MODELS);
    // Deployment-funded voice is listed only when this deployment can offer
    // it (configured, and priced while credits are enforced). Hosted GPT-Live
    // (on the OpenAI API or Azure) replaces the managed Gateway choices when
    // configured.
    const hostedGptLive = (id: string) =>
      id === AZURE_LIVE_MODEL_ID || resolveOpenAiLiveModel(id)?.funding === "deployment";
    const managedCandidates = [
      ...openAiLiveModels.map((model) => ({
        id: model.managedModelId,
        label: model.label,
        description: model.description,
      })),
      {
        id: AZURE_LIVE_MODEL_ID,
        label: "GPT Live 1",
        description: "Realtime voice with session delegation",
      },
      ...gatewayModels.map((model) => ({
        id: model.managedModelId,
        label: model.label,
        description: model.description,
      })),
    ]
      .filter((model) => {
        const voice = deploymentRealtimeVoice(deps.settings, model.id);
        return voice !== null && realtimeVoiceOfferProblem(deps.settings, voice) === null;
      })
      .filter((model, _index, offered) =>
        offered.some((candidate) => hostedGptLive(candidate.id)) ? hostedGptLive(model.id) : true,
      );
    const realtimeVoiceBilling = createRealtimeVoiceBilling({
      db: deps.db,
      settings: deps.settings,
    });
    const [creditStanding, creditsDisabled] =
      managedCandidates.length > 0
        ? await Promise.all([
            realtimeVoiceBilling.creditStanding(grant.accountId),
            realtimeVoiceBilling.creditsDisabled(workspaceId),
          ])
        : (["none", false] as const);
    const hasCredits = creditStanding === "spendable";
    const offeredModels = [
      ...managedCandidates.map((model, index) => ({
        ...model,
        provider: "OpenGeni" as const,
        ...(creditsDisabled
          ? {
              available: false,
              unavailableReason: "Credits are turned off in this workspace",
              unavailableCode: "credits_disabled",
            }
          : hasCredits
            ? { available: true, unavailableReason: null, unavailableCode: null }
            : {
                available: false,
                unavailableReason: ios
                  ? "Live voice isn't available for this organization."
                  : creditStanding === "promotional_only"
                    ? "Promotional credits don't cover live voice. Add credits to use it."
                    : "Add credits to use live voice",
                unavailableCode: "insufficient_credits",
              }),
        recommended: index === 0,
      })),
      {
        id: CODEX_REALTIME_MODEL_ID,
        label: "Codex Live",
        provider: "Connected Codex" as const,
        description: "Deep session integration",
        ...availability(codexConnected, "Connect Codex to use this voice model"),
        ...(!subscriptionAdmission.allowed
          ? {
              available: false,
              unavailableReason: purchaseRefusalMessage(
                subscriptionAdmission.code,
                subscriptionAdmission.message,
                "live voice",
                ios,
              ),
              unavailableCode: subscriptionAdmission.code,
            }
          : {}),
        recommended: false,
      },
      {
        id: SUPERGROK_REALTIME_MODEL_ID,
        label: "Grok Voice Think Fast 2.0",
        provider: "Connected SuperGrok" as const,
        description: "Direct SuperGrok speech-to-speech",
        ...availability(supergrokConnected, "Connect SuperGrok to use this voice model"),
        ...(!subscriptionAdmission.allowed
          ? {
              available: false,
              unavailableReason: purchaseRefusalMessage(
                subscriptionAdmission.code,
                subscriptionAdmission.message,
                "live voice",
                ios,
              ),
              unavailableCode: subscriptionAdmission.code,
            }
          : {}),
        recommended: false,
      },
      ...Object.values(ELEVENLABS_REALTIME_MODELS).map((model) => ({
        id: model.modelId,
        label: model.label,
        provider: "Your ElevenLabs" as const,
        description: model.description,
        ...availability(elevenLabsConnected, "Connect an ElevenLabs key"),
        recommended: false,
      })),
      ...gatewayModels.map((model) => ({
        id: model.workspaceModelId,
        label: model.label,
        provider: "Your Gateway" as const,
        description: model.description,
        ...availability(workspaceGatewayConnected, "Connect a workspace AI Gateway key"),
        recommended: false,
      })),
      ...openAiLiveModels.map((model) => ({
        id: model.workspaceModelId,
        label: model.label,
        provider: "Your OpenAI" as const,
        description: model.description,
        ...availability(workspaceOpenAiLive !== null, "Connect an OpenAI live voice key"),
        recommended: false,
      })),
    ];
    // EU-only: a model whose route has no EU residency record is listed as
    // region_restricted, and nothing else is offered in its place.
    const models = offeredModels.map((model) =>
      realtimeVoiceRegionAllowed(residencySettings, model.id, {
        workspaceOpenAiLiveRegion: workspaceOpenAiLive?.region,
      })
        ? model
        : {
            ...model,
            available: false,
            unavailableReason: REGION_RESTRICTED_MESSAGE,
            unavailableCode: REGION_RESTRICTED,
            recommended: false,
          },
    );
    // Each model lists the voice settings its provider offers, with the
    // workspace's saved values for it and the organization's default, and
    // which model each of them chose to start voice conversations with.
    // Instant Connect and the pre-negotiated events channel, where the
    // model's route has them on the region it calls. Instant Connect also
    // needs the server's ticket-sealing secret.
    const ticketsSealable =
      resolveFirstPartyDelegationVerificationSecrets(deps.settings).length > 0;
    const realtimeConnectionFeatures = (modelId: string) => {
      const openAiLive = resolveOpenAiLiveModel(modelId);
      if (!openAiLive) return {};
      const region =
        openAiLive.funding === "deployment"
          ? deps.settings.openaiLiveRegion
          : (workspaceOpenAiLive?.region ?? "us");
      const route = openAiLiveRouteCapabilities(realtimeModelCapabilities(modelId), region);
      return {
        instantConnect: route.instantConnect && ticketsSealable,
        preNegotiatedDataChannel: route.preNegotiatedDataChannel,
      };
    };
    const workspaceDefaultModel = resolveWorkspaceRealtimeDefaultModel(workspaceSettings);
    const organizationDefaultModel = organizationDefaults.realtimeDefaultModel;
    const withVoiceSettings = models.map((model) => {
      const saved = resolveWorkspaceRealtimeVoiceSettings(workspaceSettings, model.id);
      const inherited = resolveRealtimeVoiceSettings(null, organizationDefaults, model.id);
      const capabilities = realtimeModelCapabilities(model.id);
      const connection = realtimeConnectionFeatures(model.id);
      return {
        ...model,
        incomingPreparation: model.id === "gpt-live-1-boulder-alpha",
        ...realtimeVoiceOptions(model.id),
        capabilities: {
          videoInput: realtimeVoiceVideoOffered(deps.settings, model.id),
          standby: capabilities.standby && deps.settings.openaiLiveStandbyIdleSeconds !== undefined,
          ...connection,
        },
        ...(saved ? { workspaceVoiceSettings: saved } : {}),
        ...(inherited ? { organizationVoiceSettings: inherited } : {}),
        ...(model.id === workspaceDefaultModel ? { workspaceDefault: true } : {}),
        ...(model.id === organizationDefaultModel ? { organizationDefault: true } : {}),
      };
    });
    c.header("cache-control", "private, no-store");
    return c.json(WorkspaceRealtimeModelCatalogResponse.parse({ models: withVoiceSettings }));
  });
}

function registerModelPolicyRoutes(app: Hono, deps: ApiRouteDeps): void {
  // The policy the workspace runs with and where it comes from: its own
  // saved policy, else its organization's default, else no restriction.
  app.get("/v1/workspaces/:workspaceId/model-policy", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    return c.json(await workspaceModelPolicyResponse(deps, workspaceId));
  });

  // Remove the workspace's own policy so it follows the organization default.
  app.delete("/v1/workspaces/:workspaceId/model-policy", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireWorkspaceSettingsGrant(c, deps, workspaceId);
    await deleteWorkspaceModelPolicy(deps.db, { accountId: grant.accountId, workspaceId });
    return c.json(await workspaceModelPolicyResponse(deps, workspaceId));
  });

  // Full replace (PUT, not merge): null/omitted = unrestricted for that
  // dimension; an empty array is a valid explicit total block. The credit
  // switch is a workspace setting and never changes here. Settings access
  // admits workspace administrators and the verified Personal owner, without
  // widening membership or API-key delegation authority.
  app.put("/v1/workspaces/:workspaceId/model-policy", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireWorkspaceSettingsGrant(c, deps, workspaceId);
    const payload = await parseRequestJson(c, UpdateWorkspaceModelPolicyRequest);
    const catalog = await resolveWorkspaceCatalogSettings(deps.db, deps.settings, {
      accountId: grant.accountId,
      workspaceId,
    });
    const allowedModels = canonicalWorkspacePolicyModelIds(catalog.settings, payload.allowedModels);
    await upsertWorkspaceModelPolicy(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      allowedProviders: payload.allowedProviders ?? null,
      allowedModels,
      // Allowing every model clears the choice, so a later list saved by a
      // client that predates it starts exact. Otherwise an omitted choice
      // keeps the saved one: such a client never turns it off.
      includeNewerModels: allowedModels === null ? false : payload.includeNewerModels,
    });
    return c.json(await workspaceModelPolicyResponse(deps, workspaceId));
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
  });

  app.get("/v1/workspaces/:workspaceId/control-events", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "workspace:read",
    );
    const after = Math.max(0, Number.parseInt(c.req.query("after") ?? "0", 10) || 0);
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
    const after = Math.max(0, Number.parseInt(c.req.query("after") ?? "0", 10) || 0);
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

function registerWorkspaceMemberRoutes(app: Hono, deps: ApiRouteDeps): void {
  // --- Members ("People with access") ---------------------------------------

  app.get("/v1/workspaces/:workspaceId/members", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireWorkspaceMemberManagementAuthority(c, deps, workspaceId, "workspace:read");
    const members = await listWorkspacePeople(deps, workspaceId);
    return c.json(workspaceMembersResponse(members));
  });

  app.get("/v1/workspaces/:workspaceId/member-candidates", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const { grant } = await requireWorkspaceMemberManagementAuthority(
      c,
      deps,
      workspaceId,
      "members:manage",
    );
    try {
      return c.json(
        ListWorkspaceMemberCandidatesResponse.parse({
          members: await listWorkspaceMemberManagementCandidates(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            actorSubjectId: grant.subjectId,
          }),
        }),
      );
    } catch (error) {
      rethrowWorkspaceMemberCandidateError(error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/members", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const { grant } = await requireWorkspaceMemberManagementAuthority(
      c,
      deps,
      workspaceId,
      "members:manage",
    );
    const payload = await parseRequestJson(c, AddWorkspaceMemberRequest);
    requireApiKeyDelegationContext(await requireAccessContext(c, deps), payload.permissions);
    requireExplicitPermissionDelegation(grant, payload.permissions);
    let candidates: WorkspaceMemberCandidate[];
    try {
      candidates = await listWorkspaceMemberManagementCandidates(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        actorSubjectId: grant.subjectId,
      });
    } catch (error) {
      rethrowWorkspaceMemberCandidateError(error);
    }
    const candidate = candidates.find(
      (entry) => entry.organizationMembershipId === payload.organizationMembershipId,
    );
    if (!candidate) {
      throw new HTTPException(404, {
        message: "this organization member is not available to add",
      });
    }
    const subjectId = candidate.subjectId;
    const existing = await listWorkspaceMembers(deps.db, workspaceId);
    if (existing.some((member) => member.subjectId === subjectId)) {
      throw new HTTPException(409, {
        message: "this person already has access to the workspace",
      });
    }
    try {
      await upsertWorkspaceMemberAsWorkspaceManager(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        actorSubjectId: grant.subjectId,
        targetSubjectId: subjectId,
        mode: "add",
        subjectLabel: candidate.name?.trim() || accountContactEmail(candidate.email) || subjectId,
        role: payload.role ?? "member",
        permissions: payload.permissions,
      });
    } catch (error) {
      rethrowWorkspaceMemberCandidateError(error);
    }
    // Restored access lets that person's saved messages start by themselves.
    await releaseAdmissionBlocksAfterAccessChange(
      {
        db: deps.db,
        requestSessionWorkflowWakeDispatch: () =>
          deps.workflowClient.requestSessionWorkflowWakeDispatch(),
      },
      { accountId: grant.accountId, workspaceId, change: "membership" },
    );
    const members = await listWorkspacePeople(deps, workspaceId);
    const member = members.find((addedMember) => addedMember.subjectId === subjectId);
    if (!member) {
      throw new HTTPException(500, { message: "failed to add member" });
    }
    return c.json(WorkspaceMember.parse(member), 201);
  });

  app.patch("/v1/workspaces/:workspaceId/members/:subjectId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const { grant } = await requireWorkspaceMemberManagementAuthority(
      c,
      deps,
      workspaceId,
      "members:manage",
    );
    const subjectId = decodeURIComponent(c.req.param("subjectId"));
    const payload = await parseRequestJson(c, UpdateWorkspaceMemberRequest);
    requireApiKeyDelegationContext(await requireAccessContext(c, deps), payload.permissions);
    requireExplicitPermissionDelegation(grant, payload.permissions);
    const existing = await listWorkspacePeople(deps, workspaceId);
    const current = existing.find((member) => member.subjectId === subjectId);
    if (!current) {
      throw new HTTPException(404, { message: "member not found" });
    }
    // An organization owner or admin changes their own grant like anyone
    // else's: their organization role keeps them in control.
    const changesOwnAccess =
      subjectId === grant.subjectId &&
      (await requestChangesOwnWorkspaceAccess(c, deps, workspaceId));
    assertWorkspaceMemberUpdateAllowed({
      members: existing,
      subjectId,
      callerSubjectId: grant.subjectId,
      nextPermissions: payload.permissions,
      callerChangesOwnAccess: changesOwnAccess,
    });
    try {
      await upsertWorkspaceMemberAsWorkspaceManager(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        actorSubjectId: grant.subjectId,
        targetSubjectId: subjectId,
        mode: "update",
        ...(changesOwnAccess ? { selfAsOrganizationAdministrator: true } : {}),
        ...(current.subjectLabel ? { subjectLabel: current.subjectLabel } : {}),
        role: payload.role ?? current.role,
        permissions: payload.permissions,
      });
    } catch (error) {
      rethrowWorkspaceMemberCandidateError(error);
    }
    // Restored access lets that person's saved messages start by themselves.
    await releaseAdmissionBlocksAfterAccessChange(
      {
        db: deps.db,
        requestSessionWorkflowWakeDispatch: () =>
          deps.workflowClient.requestSessionWorkflowWakeDispatch(),
      },
      { accountId: grant.accountId, workspaceId, change: "membership" },
    );
    const members = await listWorkspacePeople(deps, workspaceId);
    const member = members.find((candidate) => candidate.subjectId === subjectId);
    if (!member) {
      throw new HTTPException(500, { message: "failed to update member" });
    }
    return c.json(WorkspaceMember.parse(member));
  });

  app.delete("/v1/workspaces/:workspaceId/members/:subjectId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const { grant, organizationAdministrator } = await requireWorkspaceMemberManagementAuthority(
      c,
      deps,
      workspaceId,
      "members:manage",
    );
    const subjectId = decodeURIComponent(c.req.param("subjectId"));
    const members = await listWorkspaceMembers(deps.db, workspaceId);
    // Never remove yourself, and never remove the last administering member.
    // The fenced removal command re-enforces both guards fail-closed.
    assertWorkspaceMemberRemovable({
      members,
      subjectId,
      callerSubjectId: grant.subjectId,
    });
    await removeWorkspaceMember(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      actorSubjectId: grant.subjectId,
      targetSubjectId: subjectId,
      // An organization owner/admin acting without their own workspace grant
      // proves that authority through the organization capability instead.
      ...(organizationAdministrator
        ? { requireOrganizationSharedWorkspaceAdministration: true }
        : {}),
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

async function workspaceModelPolicyResponse(
  deps: ApiRouteDeps,
  workspaceId: string,
): Promise<WorkspaceModelPolicyResponse> {
  const layers = await getWorkspaceModelPolicyLayers(deps.db, workspaceId);
  // The workspace's own list as saved (the form edits it); a model runs only
  // when both it and `organization` allow it.
  const effective = layers.workspace ?? layers.organization;
  return WorkspaceModelPolicyResponse.parse({
    allowedProviders: effective?.allowedProviders ?? null,
    allowedModels: effective?.allowedModels ?? null,
    includeNewerModels: effective?.includeNewerModels === true,
    source: layers.workspace ? "workspace" : layers.organization ? "organization" : "none",
    organization: layers.organization,
    allowCreditModels: layers.allowCreditModels,
    creditBilling: creditBillingActive(deps.settings),
  });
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

async function listWorkspacePeople(
  deps: ApiRouteDeps,
  workspaceId: string,
): Promise<WorkspaceMemberValue[]> {
  const members = await listWorkspaceMembers(deps.db, workspaceId);
  const userIds = members.flatMap((member) =>
    member.subjectId.startsWith("user:") ? [member.subjectId.slice("user:".length)] : [],
  );
  const profiles = await getManagedUserProfilesByIds(deps.db, userIds);
  const profileBySubject = new Map(
    profiles.map((profile) => [`user:${profile.id}`, profile.name?.trim() || profile.email]),
  );
  return members.map((member) => ({
    ...member,
    subjectLabel: profileBySubject.get(member.subjectId) ?? member.subjectLabel,
  }));
}

function rethrowWorkspaceMemberCandidateError(error: unknown): never {
  const managementCode =
    error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (managementCode === "WORKSPACE_MEMBER_ALREADY_EXISTS") {
    throw new HTTPException(409, {
      message: "this person already has access to the workspace",
    });
  }
  if (managementCode === "WORKSPACE_MEMBER_NOT_FOUND") {
    throw new HTTPException(404, { message: "member not found" });
  }
  if (managementCode === "WORKSPACE_MEMBER_SELF_UPDATE") {
    throw new HTTPException(409, {
      message: "you cannot change your own workspace access",
    });
  }
  if (managementCode === "WORKSPACE_MEMBER_LAST_ADMIN") {
    throw new HTTPException(409, {
      message: "the workspace must keep at least one administrator",
    });
  }
  const sqlState = nestedPostgresSqlState(error);
  if (sqlState === "P0002") {
    throw new HTTPException(404, { message: "workspace not found" });
  }
  if (sqlState === "42501") {
    throw new HTTPException(403, {
      message: "workspace member management is not allowed",
    });
  }
  if (sqlState === "54000") {
    throw new HTTPException(409, {
      message: "this organization has too many members to show here",
    });
  }
  throw error;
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
