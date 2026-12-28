import {
  ChangePreferenceRegistryScopeRequest,
  DeactivatePreferenceRegistryRequest,
  PreferenceRegistryConflictResponse,
  PreferenceRegistryDetailResponse,
  PreferenceRegistryFullContentRequest,
  PreferenceRegistryFullContent,
  PreferenceRegistryListQuery,
  PreferenceRegistryListResponse,
  PreferenceRegistryMutationResponse,
  PreferenceRegistrySnapshot,
  RejectPreferenceRegistryProposalRequest,
  SupersedePreferenceRegistryRequest,
  type AccessGrant,
  type Permission,
  type PreferenceRegistryScope,
} from "@opengeni/contracts";
import {
  authorizationHoldsOrganizationAdministration,
  authorizationWorkspaceLimit,
  hasPermission,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requireReachWithinLimit,
  type AccessGrantAuthorization,
  type ApiRouteDeps,
  MissingPermissionRefusal,
} from "@opengeni/core";
import {
  changePreferenceRegistryScope,
  deactivatePreferenceRegistry,
  getOrCreatePreferenceRegistrySnapshot,
  getPreferenceRegistryDetail,
  getPreferenceRegistryDetailForAttempt,
  getPreferenceRegistryFullContent,
  listPreferenceRegistry,
  listPreferenceRegistryForAttempt,
  PreferenceRegistryConflictError,
  PreferenceRegistryInitiatorError,
  PreferenceRegistryInvalidOperationError,
  PreferenceRegistryNotFoundError,
  PreferenceRegistryStableKeyConflictError,
  rejectPreferenceRegistryProposal,
  supersedePreferenceRegistry,
  type PreferenceRegistryAttemptClaims,
} from "@opengeni/db";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { requirePersonForOrganizationSkill } from "../http/person-present";
import { parseRequestBody, parseRequestQuery } from "../http/request-body";

const Id = z.string().uuid();

async function parseBody<S extends z.ZodType>(context: Context, schema: S): Promise<z.infer<S>> {
  const parsed = parseRequestBody(schema, await context.req.json().catch(() => null), {
    status: 422,
    message: "Invalid preference registry request",
  });
  return parsed;
}

function exactAttemptClaims(grant: AccessGrant) {
  const metadata = grant.metadata ?? {};
  const values = {
    sessionId: metadata["sessionId"],
    turnId: metadata["turnId"],
    attemptId: metadata["attemptId"],
    executionGeneration: metadata["executionGeneration"],
  };
  const present = Object.values(values).filter((value) => value !== undefined).length;
  if (present === 0) return null;
  if (
    typeof values.sessionId !== "string" ||
    typeof values.turnId !== "string" ||
    typeof values.attemptId !== "string" ||
    typeof values.executionGeneration !== "number" ||
    !Number.isSafeInteger(values.executionGeneration) ||
    values.executionGeneration < 1 ||
    values.executionGeneration > 2_147_483_647
  ) {
    throw new HTTPException(403, { message: "Incomplete signed preference attempt authority" });
  }
  return values as {
    sessionId: string;
    turnId: string;
    attemptId: string;
    executionGeneration: number;
  };
}

function requiredAttemptClaims(grant: AccessGrant): PreferenceRegistryAttemptClaims {
  const claims = exactAttemptClaims(grant);
  if (!claims) {
    throw new HTTPException(403, {
      message: "Preference snapshot retrieval requires a signed session, turn, and attempt",
    });
  }
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    ...claims,
  };
}

function requireHumanMutation(access: AccessGrantAuthorization): void {
  const { grant } = access;
  if (isDeploymentKeyOperator(access)) return;
  if (
    !access.contextIntegrity ||
    access.authenticatedSubjectId !== grant.subjectId ||
    grant.principalKind !== "human_session" ||
    exactAttemptClaims(grant) !== null ||
    grant.serviceInitiator ||
    grant.serviceInitiatorContext ||
    grant.subjectId.startsWith("api_key:")
  ) {
    throw new HTTPException(403, {
      message: "Preference activation and scope mutation require a direct human-authorized request",
    });
  }
}

/**
 * A key-only (configured) deployment has no Opengeni sign-in: whoever holds the
 * deployment key is its operator, so a request made with the key itself counts
 * as the person. Agents never hold the key and stay refused.
 */
function isDeploymentKeyOperator(access: AccessGrantAuthorization): boolean {
  const { grant } = access;
  return (
    access.contextIntegrity &&
    access.authenticatedSubjectId === grant.subjectId &&
    grant.principalKind === "configured_key" &&
    exactAttemptClaims(grant) === null &&
    !grant.serviceInitiator &&
    !grant.serviceInitiatorContext
  );
}

export function authorizePreferenceRegistryScopeMutation(
  access: AccessGrantAuthorization,
  scope: PreferenceRegistryScope,
): void {
  // The registry is the Skills authority. Workspace Skills are shared team
  // procedures that ordinary Members (documents:manage) author, review, move
  // and retire, just as their agents already can under Agent learning.
  const workspacePermission: Permission = "documents:manage";
  const { grant } = access;
  requireHumanMutation(access);
  if (scope === "organization") {
    // Deliberately do not use hasPermission: workspace:admin must not expand to
    // organization authority for an organization-wide preference. The
    // organization's owner or admins qualify, through the account grant and
    // role carried separately from the authenticated context, matching this
    // exact workspace grant's account and subject.
    if (!authorizationHoldsOrganizationAdministration(access)) {
      throw new MissingPermissionRefusal("account:admin");
    }
    // It works in every workspace unless narrowed later.
    requireReachWithinLimit(authorizationWorkspaceLimit(access), null, "An organization Skill");
    return;
  }
  if (scope === "workspace" && !hasPermission(grant.permissions, workspacePermission)) {
    throw new MissingPermissionRefusal(workspacePermission);
  }
  // User scope is always self-only: the route derives the target from the
  // authenticated actor and never accepts a subject selector.
}

function preferenceError(context: Context, error: unknown): Response {
  if (error instanceof PreferenceRegistryConflictError) {
    return context.json(
      PreferenceRegistryConflictResponse.parse({
        code: error.code,
        message: error.message,
        currentRevisionId: error.currentRevisionId,
        scopeVersion: error.scopeVersion,
      }),
      409,
    );
  }
  if (error instanceof PreferenceRegistryNotFoundError) {
    return context.json({ code: "PREFERENCE_REGISTRY_NOT_FOUND", message: error.message }, 404);
  }
  if (error instanceof PreferenceRegistryStableKeyConflictError) {
    return context.json({ code: error.code, message: error.message }, 409);
  }
  if (error instanceof PreferenceRegistryInvalidOperationError) {
    return context.json(
      { code: "INVALID_PREFERENCE_REGISTRY_OPERATION", message: error.message },
      422,
    );
  }
  if (error instanceof PreferenceRegistryInitiatorError) {
    return context.json(
      { code: "PREFERENCE_REGISTRY_ATTEMPT_REJECTED", message: error.message },
      403,
    );
  }
  throw error;
}

function preferenceId(context: Context): string {
  const parsed = Id.safeParse(context.req.param("preferenceId"));
  if (!parsed.success) throw new HTTPException(422, { message: "Invalid preference id" });
  return parsed.data;
}

export function registerPreferenceRegistryRoutes(app: Hono, deps: ApiRouteDeps): void {
  const base = "/v1/workspaces/:workspaceId/preferences";

  app.get(base, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "workspace:read");
    const query = parseRequestQuery(
      PreferenceRegistryListQuery,
      {
        scope: context.req.query("scope"),
        status: context.req.query("status"),
        limit: context.req.query("limit"),
      },
      { status: 422, message: "Invalid preference registry query" },
    );
    try {
      const claims = exactAttemptClaims(grant);
      const result = claims
        ? await listPreferenceRegistryForAttempt(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            ...claims,
            ...query,
          })
        : await listPreferenceRegistry(deps.db, {
            workspaceId,
            subjectId: grant.subjectId,
            ...query,
          });
      return context.json(PreferenceRegistryListResponse.parse(result));
    } catch (error) {
      return preferenceError(context, error);
    }
  });

  // Retain an explicit migration response, not a second single-text writer.
  for (const path of ["/proposals", "/:preferenceId/activate", "/:preferenceId/correct"]) {
    app.post(`${base}${path}`, async (context) => {
      await requireAccessGrant(context, deps, context.req.param("workspaceId"), "workspace:read");
      return context.json(
        {
          code: "SKILL_FILE_LIFECYCLE_REQUIRED",
          message:
            "Use the Skill content save, approve, or restore API. Skill metadata comes from SKILL.md frontmatter; this legacy endpoint makes no change.",
        },
        410,
      );
    });
  }

  app.get(`${base}/summary`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "workspace:read");
    try {
      return context.json(
        PreferenceRegistrySnapshot.parse(
          await getOrCreatePreferenceRegistrySnapshot(deps.db, requiredAttemptClaims(grant)),
        ),
      );
    } catch (error) {
      return preferenceError(context, error);
    }
  });

  app.post(`${base}/full-content`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "workspace:read");
    const request = await parseBody(context, PreferenceRegistryFullContentRequest);
    try {
      return context.json(
        PreferenceRegistryFullContent.parse(
          await getPreferenceRegistryFullContent(
            deps.db,
            requiredAttemptClaims(grant),
            request.retrievalHandle,
          ),
        ),
      );
    } catch (error) {
      return preferenceError(context, error);
    }
  });

  app.get(`${base}/:preferenceId`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "workspace:read");
    try {
      const claims = exactAttemptClaims(grant);
      const id = preferenceId(context);
      const detail = claims
        ? await getPreferenceRegistryDetailForAttempt(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            ...claims,
            preferenceId: id,
          })
        : await getPreferenceRegistryDetail(deps.db, {
            workspaceId,
            subjectId: grant.subjectId,
            preferenceId: id,
          });
      return context.json(PreferenceRegistryDetailResponse.parse(detail));
    } catch (error) {
      return preferenceError(context, error);
    }
  });

  app.post(`${base}/:preferenceId/scope`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(
      context,
      deps,
      workspaceId,
      "workspace:read",
    );
    const { grant } = access;
    const id = preferenceId(context);
    const request = await parseBody(context, ChangePreferenceRegistryScopeRequest);
    try {
      return context.json(
        PreferenceRegistryMutationResponse.parse(
          await changePreferenceRegistryScope(deps.db, {
            ...request,
            accountId: grant.accountId,
            workspaceId,
            actorSubjectId: grant.subjectId,
            principalKind: grant.principalKind,
            preferenceId: id,
            authorizeScope: (scope) => {
              authorizePreferenceRegistryScopeMutation(access, scope);
              requirePersonForOrganizationSkill(context, access.grant, scope);
            },
          }),
        ),
      );
    } catch (error) {
      return preferenceError(context, error);
    }
  });

  app.post(`${base}/:preferenceId/deactivate`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(
      context,
      deps,
      workspaceId,
      "workspace:read",
    );
    const { grant } = access;
    const id = preferenceId(context);
    const request = await parseBody(context, DeactivatePreferenceRegistryRequest);
    try {
      return context.json(
        PreferenceRegistryMutationResponse.parse(
          await deactivatePreferenceRegistry(deps.db, {
            ...request,
            accountId: grant.accountId,
            workspaceId,
            actorSubjectId: grant.subjectId,
            principalKind: grant.principalKind,
            preferenceId: id,
            authorizeScope: (scope) => {
              authorizePreferenceRegistryScopeMutation(access, scope);
              requirePersonForOrganizationSkill(context, access.grant, scope);
            },
          }),
        ),
      );
    } catch (error) {
      return preferenceError(context, error);
    }
  });

  app.post(`${base}/:preferenceId/supersede`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(
      context,
      deps,
      workspaceId,
      "workspace:read",
    );
    const { grant } = access;
    const id = preferenceId(context);
    const request = await parseBody(context, SupersedePreferenceRegistryRequest);
    try {
      return context.json(
        PreferenceRegistryMutationResponse.parse(
          await supersedePreferenceRegistry(deps.db, {
            ...request,
            accountId: grant.accountId,
            workspaceId,
            actorSubjectId: grant.subjectId,
            principalKind: grant.principalKind,
            preferenceId: id,
            authorizeScope: (scope) => {
              authorizePreferenceRegistryScopeMutation(access, scope);
              requirePersonForOrganizationSkill(context, access.grant, scope);
            },
          }),
        ),
      );
    } catch (error) {
      return preferenceError(context, error);
    }
  });

  app.post(`${base}/:preferenceId/reject`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(
      context,
      deps,
      workspaceId,
      "workspace:read",
    );
    const { grant } = access;
    const id = preferenceId(context);
    const request = await parseBody(context, RejectPreferenceRegistryProposalRequest);
    try {
      return context.json(
        PreferenceRegistryMutationResponse.parse(
          await rejectPreferenceRegistryProposal(deps.db, {
            ...request,
            accountId: grant.accountId,
            workspaceId,
            actorSubjectId: grant.subjectId,
            principalKind: grant.principalKind,
            preferenceId: id,
            authorizeScope: (scope) => authorizePreferenceRegistryScopeMutation(access, scope),
          }),
        ),
      );
    } catch (error) {
      return preferenceError(context, error);
    }
  });
}
