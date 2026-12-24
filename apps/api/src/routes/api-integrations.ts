import { integrationAvailable, requireIntegrationAvailable } from "../integrations/teams-rollout";
import {
  CORE_INTEGRATION_DEFINITIONS,
  INTEGRATION_DEFINITION_PRESENTATIONS,
  createPinnedIntegrationTransport,
  integrationFacetDefinitions,
  type IntegrationCredentialResolver,
} from "@opengeni/capabilities";
import {
  ApiIntegrationPreview,
  OrganizationIntegrationDeniedError,
  ListIntegrationDefinitionsResponse,
  ApiIntegrationUninstallPreview,
  InstallApiIntegrationRequest,
  InstalledApiIntegration,
  IntegrationInstanceKey,
  ListApiIntegrationsResponse,
  OrganizationApiIntegrationHere,
  PreviewApiIntegrationRequest,
  SetOrganizationApiIntegrationHereRequest,
  UninstallApiIntegrationRequest,
  UninstallApiIntegrationResult,
  type AccessGrant,
} from "@opengeni/contracts";
import {
  canRemoveIntegration,
  hasIntegrationAdminPermission,
  MissingPermissionRefusal,
  requireAccessGrant,
  requireIntegrationSetupAuthorization,
  requireMemberIntegrationSetupAllowed,
  integrationSourceForOrganizationPolicy,
  listApiIntegrationsWithPersonalExtension,
  setOrganizationApiIntegrationHere,
  type ApiRouteDeps,
} from "@opengeni/core";
import { withOrganizationIntegrationPolicyFence } from "@opengeni/db/organization-integration-policy";
import {
  ApiIntegrationConnectionReferenceError,
  ApiIntegrationInstallationVersionConflictError,
  buildConnectionTokenResolver,
  connectionScopeKey,
  getApiIntegrationUninstallPreview,
  getConnectionMetadata,
  getApiIntegrationReconciliationSnapshot,
  installApiIntegration,
  IntegrationChangeRequiresAdminError,
  IntegrationFacetBindingOwnershipConflictError,
  IntegrationFacetBindingVersionConflictError,
  IntegrationFacetBindingVersionRequiredError,
  apiIntegrationConnected,
  listOrganizationApiIntegrationsTurnedOffHere,
  ORGANIZATION_API_INTEGRATION_INSTANCE_KEY,
  uninstallApiIntegration,
  type ConnectionMetadataWithVerification,
} from "@opengeni/db";
import type { FetchLike } from "@opengeni/network";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
  resolveApiIntegrationPreview,
  type ApiIntegrationConnectionDescriptor,
  type ResolvedApiIntegrationPreview,
} from "../integrations/api-integrations";
import { ApiHttpError } from "../http/api-error";
import { parsePathParam } from "../http/path-identifier";
import { parseRequestJson } from "../http/request-body";

export type ApiIntegrationRouteOverrides = Readonly<{ fetchImpl?: FetchLike }>;

export function apiIntegrationRequiresConnection(authScheme: Record<string, unknown>): boolean {
  const authKind = authScheme.kind;
  return typeof authKind === "string" && authKind !== "none";
}

const InstanceKeyParam = z.string().transform(decodeURIComponent).pipe(IntegrationInstanceKey);

/** The organization's setup runs under this instance name; no workspace installation takes it. */
function refuseOrganizationInstance(instanceKey: string | undefined): void {
  if (instanceKey?.trim().toLowerCase() === ORGANIZATION_API_INTEGRATION_INSTANCE_KEY)
    throw new HTTPException(409, {
      message:
        "Your organization manages this integration in its settings. A workspace manager can turn it off here instead.",
    });
}

/** Shared native/embedded install validation. The caller must still authorize
 * capabilities:manage and commit under its own live-authority boundary. */
export function validatedIntegrationInstallInput(
  grant: Pick<AccessGrant, "accountId" | "subjectId" | "permissions" | "permissionMode">,
  workspaceId: string,
  payload: InstallApiIntegrationRequest,
  resolved: ResolvedApiIntegrationPreview,
): Parameters<typeof installApiIntegration>[1] {
  refuseOrganizationInstance(payload.instanceKey);
  if (
    resolved.preview.revisionId !== payload.expectedRevisionId ||
    resolved.preview.contentSha256 !== payload.expectedContentSha256
  ) {
    throw new HTTPException(409, {
      message:
        "The Integration source changed after preview. Review the new tools and permissions before installing.",
    });
  }
  if (resolved.preview.auth.kind !== "none" && !payload.connectionId)
    throw new HTTPException(422, {
      message: "Connect an account before installing this Integration.",
    });
  if (
    payload.ownership &&
    resolved.preview.connectionOwnership &&
    payload.ownership !== resolved.preview.connectionOwnership
  )
    throw new HTTPException(422, {
      message: "The selected Connection ownership does not match this install request.",
    });
  if (payload.ownership === "personal" && !resolved.preview.connectionOwnership)
    throw new HTTPException(422, {
      message: "Choose a Personal Connection before installing for yourself.",
    });
  // Members install and update integrations; which tools run without asking
  // is approval policy and stays with integration admins. Omitting the list
  // keeps the current choice (never widening it), so members simply omit it.
  if (payload.autoApprovedTools !== undefined && !hasIntegrationAdminPermission(grant))
    throw new MissingPermissionRefusal("capabilities:manage", {
      message: "Only an admin can choose which tools run without asking.",
    });
  if (payload.autoApprovedTools?.length) {
    const selected = new Set(payload.allowedTools ?? resolved.preview.tools.map((tool) => tool.id));
    const outside = payload.autoApprovedTools.find((tool) => !selected.has(tool));
    if (outside)
      throw new HTTPException(422, {
        message: `autoApprovedTools must name selected Integration tools: ${outside.slice(0, 200)}`,
      });
  }
  return {
    accountId: grant.accountId,
    workspaceId,
    subjectId: grant.subjectId,
    capabilityId: resolved.preview.capabilityId,
    pluginKey: resolved.preview.pluginKey,
    serverId: resolved.preview.serverId,
    name: resolved.preview.name,
    description: resolved.preview.description,
    category: "integrations",
    tags: [resolved.preview.protocol, resolved.preview.provider ?? "custom"],
    definitionId: resolved.preview.definitionId,
    definitionProvenance: resolved.preview.definitionProvenance,
    ...(resolved.provider ? { provider: resolved.provider } : {}),
    providerDomain: resolved.preview.providerDomain,
    protocol: resolved.preview.protocol,
    baseUrl: resolved.preview.baseUrl,
    sourceUrl: resolved.preview.sourceUrl,
    authScheme: resolved.authScheme,
    ...(payload.connectionId ? { connectionId: payload.connectionId } : {}),
    ...(payload.instanceKey ? { instanceKey: payload.instanceKey } : {}),
    ...(payload.displayName ? { displayName: payload.displayName } : {}),
    ...(payload.expectedInstanceVersion !== undefined
      ? { expectedInstanceVersion: payload.expectedInstanceVersion }
      : {}),
    requiredScopes: resolved.requiredScopes,
    ownership: resolved.preview.connectionOwnership === "personal" ? "subject" : "workspace",
    ...(payload.allowedTools
      ? { allowedTools: validatedAllowedToolIds(payload.allowedTools, resolved.revision.tools) }
      : {}),
    ...(payload.autoApprovedTools ? { autoApprovedTools: payload.autoApprovedTools } : {}),
    facetDefinitions: integrationFacetDefinitions(resolved.preview.definitionId),
    revision: resolved.revision,
  };
}

const MAX_REPORTED_TOOL_IDS = 50;

/**
 * `allowedTools` names tools by their preview `id`, the stable identity the
 * install persists. Reject anything else as a client error that lists the
 * valid ids; a caller that sent a preview `operationKey` is told which id it
 * maps to rather than having it silently reinterpreted.
 */
export function validatedAllowedToolIds(
  allowedTools: readonly string[],
  tools: readonly { id: string; operationKey: string }[],
): string[] {
  const ids = new Set(tools.map((tool) => tool.id));
  const unknown = [
    ...new Set(allowedTools.map((tool) => tool.trim()).filter((tool) => !ids.has(tool))),
  ];
  if (unknown.length === 0) return [...allowedTools];
  const operationKeyMatches = unknown.flatMap((value) => {
    const tool = tools.find((candidate) => candidate.operationKey === value);
    return tool ? [{ operationKey: value, id: tool.id }] : [];
  });
  const validToolIds = tools.map((tool) => tool.id);
  const shownUnknown = unknown.slice(0, 10);
  const hint =
    operationKeyMatches.length > 0
      ? ` allowedTools takes tool ids, not operationKeys: ${operationKeyMatches
          .slice(0, 5)
          .map((match) => `${match.operationKey} -> ${match.id}`)
          .join(", ")}.`
      : "";
  throw new ApiHttpError(422, {
    code: "validation_failed",
    message: `allowedTools contains unknown tool ids: ${shownUnknown.join(", ")}${
      unknown.length > shownUnknown.length
        ? `, and ${unknown.length - shownUnknown.length} more`
        : ""
    }. Use the \`id\` of each tool in the Integration preview.${hint}`,
    retryable: false,
    details: {
      code: "unknown_integration_tools",
      unknownTools: shownUnknown,
      operationKeyMatches: operationKeyMatches.slice(0, MAX_REPORTED_TOOL_IDS),
      validToolIds: validToolIds.slice(0, MAX_REPORTED_TOOL_IDS),
      validToolIdCount: validToolIds.length,
    },
  });
}

export function registerApiIntegrationRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  overrides: ApiIntegrationRouteOverrides = {},
): void {
  const transport = createPinnedIntegrationTransport({
    network: deps.settings,
    ...((overrides.fetchImpl ?? deps.apiIntegrationSourceFetch)
      ? { fetchImpl: overrides.fetchImpl ?? deps.apiIntegrationSourceFetch! }
      : {}),
  });

  app.get("/v1/workspaces/:workspaceId/integrations/definitions", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    return c.json(
      ListIntegrationDefinitionsResponse.parse({
        definitions: CORE_INTEGRATION_DEFINITIONS.filter((definition) =>
          integrationAvailable(deps.settings, workspaceId, definition.id),
        ).map((definition) => ({
          id: definition.id,
          name: definition.name,
          summary: definition.summary,
          protocol: definition.protocol,
          provider: { ...definition.provider },
          authentication: {
            kind: definition.authentication.kind,
            scopes: [...definition.authentication.scopes],
          },
          ...(INTEGRATION_DEFINITION_PRESENTATIONS[definition.id]
            ? { presentation: INTEGRATION_DEFINITION_PRESENTATIONS[definition.id] }
            : {}),
          facets: definition.facets.map((facet) => ({
            facetKey: facet.facetKey,
            kind: facet.kind,
            configSchema: { ...facet.configSchema },
            capabilities: { ...facet.capabilities },
          })),
        })),
      }),
    );
  });

  app.get("/v1/workspaces/:workspaceId/integrations", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    // A Personal workspace also lists the instances its owner's "Only me"
    // connections carry in from the organization's other workspaces.
    const served = await listApiIntegrationsWithPersonalExtension(deps.db, {
      workspaceId,
      subjectId: grant.subjectId,
      accountId: grant.accountId,
      deploymentMcpServerIds: deps.settings.mcpServers.map((server) => server.id),
    });
    // The organization's API integrations this workspace turned off are
    // listed as off here, so a workspace manager can turn them back on. One
    // the reader runs an own instance of is that instance instead.
    const servedCapabilityIds = new Set(served.map((integration) => integration.capabilityId));
    const turnedOff = (await listOrganizationApiIntegrationsTurnedOffHere(deps.db, workspaceId))
      .filter((integration) => !servedCapabilityIds.has(integration.capabilityId))
      .map((integration) => ({ ...integration, turnedOffHere: true }));
    const integrations: ((typeof served)[number] & { turnedOffHere?: boolean })[] = [
      ...served,
      ...turnedOff,
    ];
    return c.json(
      ListApiIntegrationsResponse.parse({
        integrations: integrations.map((integration) => {
          return {
            capabilityId: integration.capabilityId,
            pluginKey: integration.pluginKey,
            installationVersion: integration.installationVersion,
            instanceId: integration.instanceId,
            instanceKey: integration.instanceKey,
            displayName: integration.displayName,
            instanceVersion: integration.instanceVersion,
            serverId: integration.serverId,
            name: integration.name,
            description: integration.description,
            protocol: integration.protocol,
            definitionId: integration.definitionId,
            definitionProvenance: integration.definitionProvenance,
            providerDomain: integration.providerDomain,
            baseUrl: integration.baseUrl,
            sourceUrl: integration.sourceUrl,
            // Keep the existing reference for explicit account repair. An
            // implicit Connect should not select a revoked account for repair.
            connected: apiIntegrationConnected(integration),
            requiresConnection: apiIntegrationRequiresConnection(integration.authScheme),
            connectionId: integration.connectionRef?.connectionId ?? null,
            ...(integration.connectionStatus === "revoked" ? { connectionRevoked: true } : {}),
            connectionLastUsedAt: integration.connectionLastUsedAt,
            ownership:
              integration.connectionRef?.subjectScope === "subject"
                ? "personal"
                : integration.connectionRef
                  ? "workspace"
                  : "none",
            allowedTools: integration.allowedTools,
            toolCount: integration.allowedTools.length,
            approvalRequiredToolCount:
              integration.requireApproval === true
                ? integration.allowedTools.length
                : integration.requireApproval.length,
            revisionId: integration.revision.id,
            contentSha256: integration.revision.contentSha256,
            ...(integration.personalExtension
              ? {
                  personalExtension: {
                    originWorkspaceId: integration.personalExtension.originWorkspaceId,
                    originWorkspaceName: integration.personalExtension.originWorkspaceName,
                  },
                }
              : {}),
            ...(integration.organizationConnector
              ? {
                  organizationConnector: {
                    connectorId: integration.organizationConnector.id,
                    login: integration.organizationConnector.login,
                    auth: integration.organizationConnector.auth,
                    enabledHere: !integration.turnedOffHere,
                  },
                }
              : {}),
            // An instance carried in from another workspace is removed there,
            // and one the organization serves here in the organization's settings.
            canRemove:
              !integration.personalExtension &&
              !integration.organizationConnector &&
              canRemoveIntegration(grant, integration.instanceCreatedBySubjectId),
          };
        }),
      }),
    );
  });

  app.post("/v1/workspaces/:workspaceId/integrations/preview", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    const payload = await parseRequestJson(c, PreviewApiIntegrationRequest);
    const resolved = await resolveForRoute({
      deps,
      transport,
      accountId: grant.accountId,
      workspaceId,
      subjectId: grant.subjectId,
      payload,
    });
    const credentialWarnings = await connectionCredentialPlacementWarnings(
      deps,
      workspaceId,
      grant.subjectId,
      resolved.preview,
    );
    const scopeWarnings = await connectionScopeWarnings(
      deps,
      workspaceId,
      grant.subjectId,
      resolved.preview,
      resolved.requiredScopes,
    );
    return c.json(
      ApiIntegrationPreview.parse({
        ...resolved.preview,
        warnings: [...resolved.preview.warnings, ...scopeWarnings, ...credentialWarnings].slice(
          0,
          32,
        ),
      }),
    );
  });

  app.post("/v1/workspaces/:workspaceId/integrations/install", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const { grant } = await requireIntegrationSetupAuthorization(c, deps, workspaceId);
    const payload = await parseRequestJson(c, InstallApiIntegrationRequest);
    if (!hasIntegrationAdminPermission(grant))
      await requireMemberIntegrationSetupAllowed(deps.db, {
        accountId: grant.accountId,
        workspaceId,
      });
    const resolved = await resolveForRoute({
      deps,
      transport,
      accountId: grant.accountId,
      workspaceId,
      subjectId: grant.subjectId,
      payload,
    });
    const installation = {
      ...validatedIntegrationInstallInput(grant, workspaceId, payload, resolved),
      // Members only add: an instance already set up stays with admins.
      ...(hasIntegrationAdminPermission(grant) ? {} : { memberCreate: true }),
    };
    try {
      return c.json(
        InstalledApiIntegration.parse(await installApiIntegration(deps.db, installation)),
        payload.expectedInstanceVersion === undefined ? 201 : 200,
      );
    } catch (error) {
      if (error instanceof IntegrationChangeRequiresAdminError)
        throw new MissingPermissionRefusal("capabilities:manage", { message: error.message });
      if (error instanceof ApiIntegrationConnectionReferenceError) {
        throw new HTTPException(error.reason === "not_found" ? 404 : 422, {
          message: error.reason === "not_found" ? "connection not found" : error.message,
        });
      }
      if (
        error instanceof IntegrationFacetBindingVersionConflictError ||
        error instanceof IntegrationFacetBindingVersionRequiredError ||
        error instanceof IntegrationFacetBindingOwnershipConflictError
      ) {
        throw new HTTPException(409, {
          message:
            "The Integration instance changed or is shared by another owner. Refresh its details before updating it.",
        });
      }
      throw error;
    }
  });

  // An organization's API integration is managed in the organization's
  // settings; a workspace manager only turns it off here, or back on.
  app.put("/v1/workspaces/:workspaceId/integrations/:capabilityId/organization", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "capabilities:manage");
    const payload = await parseRequestJson(c, SetOrganizationApiIntegrationHereRequest);
    return c.json(
      OrganizationApiIntegrationHere.parse(
        await setOrganizationApiIntegrationHere({
          db: deps.db,
          accountId: grant.accountId,
          workspaceId,
          capabilityId: decodeURIComponent(c.req.param("capabilityId")),
          enabledHere: payload.enabledHere,
        }),
      ),
    );
  });

  app.get(
    "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/uninstall-preview",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");
      const instanceKey = parsePathParam(c, "instanceKey", InstanceKeyParam);
      refuseOrganizationInstance(instanceKey);
      return c.json(
        ApiIntegrationUninstallPreview.parse(
          await getApiIntegrationUninstallPreview(
            deps.db,
            workspaceId,
            grant.subjectId,
            decodeURIComponent(c.req.param("capabilityId")),
            instanceKey,
          ),
        ),
      );
    },
  );

  app.delete(
    "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const { grant } = await requireIntegrationSetupAuthorization(c, deps, workspaceId);
      const capabilityId = decodeURIComponent(c.req.param("capabilityId"));
      const instanceKey = parsePathParam(c, "instanceKey", InstanceKeyParam);
      refuseOrganizationInstance(instanceKey);
      const payload = await parseRequestJson(c, UninstallApiIntegrationRequest);
      try {
        return c.json(
          UninstallApiIntegrationResult.parse(
            await uninstallApiIntegration(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              subjectId: grant.subjectId,
              capabilityId,
              instanceKey,
              expectedInstallationVersion: payload.expectedInstallationVersion,
              expectedInstanceVersion: payload.expectedInstanceVersion,
              // Members remove only accounts they added (decided in the transaction).
              ...(hasIntegrationAdminPermission(grant) ? {} : { memberRemoval: true }),
            }),
          ),
        );
      } catch (error) {
        if (error instanceof IntegrationChangeRequiresAdminError)
          throw new MissingPermissionRefusal("capabilities:manage", { message: error.message });
        if (
          error instanceof ApiIntegrationInstallationVersionConflictError ||
          error instanceof IntegrationFacetBindingVersionConflictError
        ) {
          throw new HTTPException(409, {
            message:
              "The Integration instance changed after preview. Review uninstall impact again.",
          });
        }
        throw error;
      }
    },
  );
}

export async function resolveForRoute(input: {
  deps: ApiRouteDeps;
  transport: ReturnType<typeof createPinnedIntegrationTransport>;
  accountId: string;
  workspaceId: string;
  subjectId: string;
  payload: PreviewApiIntegrationRequest | InstallApiIntegrationRequest;
}): ReturnType<typeof resolveApiIntegrationPreview> {
  const payload = structuredClone(input.payload);
  if (payload.source.kind === "definition") {
    requireIntegrationAvailable(
      input.deps.settings,
      input.workspaceId,
      payload.source.definitionId,
    );
  }
  const preparation = await withOrganizationIntegrationPolicyFence(
    input.deps.db,
    input,
    async (tx, policy) => {
      try {
        return { source: integrationSourceForOrganizationPolicy(policy, payload.source) };
      } catch (error) {
        if (!(error instanceof OrganizationIntegrationDeniedError)) throw error;
        const install = InstallApiIntegrationRequest.safeParse(payload);
        if (install.success) {
          const resolved = await storedReconciliationPreview(
            { ...input, deps: { ...input.deps, db: tx } },
            install.data,
          );
          if (resolved) return { resolved };
        }
        throw error;
      }
    },
  );
  if (preparation.resolved) return preparation.resolved;
  const source = preparation.source!;
  try {
    const connection = payload.connectionId
      ? await requireVisibleConnection(
          input.deps,
          input.workspaceId,
          input.subjectId,
          payload.connectionId,
        )
      : null;
    return await resolveApiIntegrationPreview({
      source,
      connection: connectionDescriptor(connection),
      transport: input.transport,
      ...(input.deps.apiIntegrationDefinitionLookup
        ? { definitionLookup: input.deps.apiIntegrationDefinitionLookup }
        : {}),
      authority: {
        accountId: connection?.accountId ?? "preview",
        workspaceId: input.workspaceId,
        initiatingSubjectId: input.subjectId,
        ...(connection ? { connectionRef: connection.id } : {}),
      },
      ...(connection
        ? {
            credentialResolver: previewCredentialResolver(
              input.deps,
              input.workspaceId,
              input.subjectId,
              connection,
            ),
          }
        : {}),
    });
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    throw new HTTPException(422, {
      message:
        error instanceof Error
          ? error.message
          : "The Integration source could not be detected safely",
    });
  }
}

async function storedReconciliationPreview(
  input: { deps: ApiRouteDeps; accountId: string; workspaceId: string; subjectId: string },
  payload: InstallApiIntegrationRequest,
): Promise<ResolvedApiIntegrationPreview | null> {
  const snapshot = await getApiIntegrationReconciliationSnapshot(input.deps.db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
    source: payload.source,
    expectedRevisionId: payload.expectedRevisionId,
    expectedContentSha256: payload.expectedContentSha256,
    ...(payload.connectionId !== undefined ? { connectionId: payload.connectionId } : {}),
    ...(payload.instanceKey !== undefined ? { instanceKey: payload.instanceKey } : {}),
    ...(payload.allowedTools !== undefined ? { allowedTools: payload.allowedTools } : {}),
  });
  if (!snapshot) return null;
  const { runtime, baseServerId, name, provider, requiredScopes } = snapshot;
  const connection = payload.connectionId
    ? await requireVisibleConnection(
        input.deps,
        input.workspaceId,
        input.subjectId,
        payload.connectionId,
      )
    : null;
  const scheme = runtime.authScheme;
  const auth = !apiIntegrationRequiresConnection(scheme)
    ? { kind: "none" }
    : scheme.kind === "oauth2"
      ? { kind: "oauth2", providerDomain: runtime.providerDomain, scopes: requiredScopes }
      : scheme.kind === "api_key"
        ? {
            kind: "api_key",
            providerDomain: runtime.providerDomain,
            carrier: scheme.carrier,
            name: scheme.name,
          }
        : scheme.kind === "http"
          ? { kind: "http", providerDomain: runtime.providerDomain, scheme: scheme.scheme }
          : null;
  if (!auth) return null;
  return {
    preview: ApiIntegrationPreview.parse({
      source: payload.source,
      definitionId: runtime.definitionId,
      definitionProvenance: runtime.definitionProvenance,
      protocol: runtime.protocol,
      capabilityId: runtime.capabilityId,
      pluginKey: runtime.pluginKey,
      serverId: baseServerId,
      name,
      description: runtime.description,
      provider,
      providerDomain: runtime.providerDomain,
      baseUrl: runtime.baseUrl,
      sourceUrl: runtime.sourceUrl,
      revisionId: runtime.revision.id,
      contentSha256: runtime.revision.contentSha256,
      auth,
      connectionId: connection?.id ?? null,
      connectionOwnership: connection ? (connection.subjectId ? "personal" : "workspace") : null,
      tools: runtime.revision.tools.map((tool) => ({
        id: tool.id,
        operationKey: tool.operationKey,
        name: tool.name,
        description: tool.description,
        safety: tool.safety,
        approvalMode: tool.approvalMode,
        deprecated: tool.deprecated,
      })),
      warnings: [],
    }),
    revision: runtime.revision,
    provider,
    requiredScopes,
    authScheme: runtime.authScheme,
  };
}

/**
 * Advisory preview check that the selected credential Connection delivers
 * its secret where the API description says the provider reads it. Compares
 * carrier and name only; never returns or logs a credential value. Install is
 * unchanged: descriptions are often imprecise, so a mismatch warns instead of
 * refusing a Connection the provider may actually accept.
 */
/**
 * Install refuses a sign-in that lacks a scope the API requires. Say so on the
 * preview too, before the person picks tools: the usual cause is a custom
 * API sign-in app whose scopes leave one out, which only an admin can change.
 * Same comparison as the install check in `@opengeni/db`.
 */
export async function connectionScopeWarnings(
  deps: ApiRouteDeps,
  workspaceId: string,
  subjectId: string,
  preview: ApiIntegrationPreview,
  requiredScopes: readonly string[],
): Promise<string[]> {
  // Only an OpenAPI description declares its scopes apart from the Connection;
  // a GraphQL preview copies them from the Connection's own grant.
  if (
    preview.protocol !== "openapi" ||
    !preview.connectionId ||
    preview.auth.kind !== "oauth2" ||
    requiredScopes.length === 0
  ) {
    return [];
  }
  const connection = await getConnectionMetadata(
    deps.db,
    workspaceId,
    preview.connectionId,
    subjectId,
  );
  if (!connection || connection.kind !== "oauth2") return [];
  const granted = new Set(
    connection.grantedScopes.map((scope) => connectionScopeKey(connection.providerDomain, scope)),
  );
  const missing = requiredScopes.filter(
    (scope) => !granted.has(connectionScopeKey(connection.providerDomain, scope)),
  );
  if (missing.length === 0) return [];
  return [missingScopeWarning(missing)];
}

const MAX_PREVIEW_WARNING_LENGTH = 500;

/**
 * The instructions always fit whole. Scope names are shown in full while they
 * fit, and the rest are counted. Only a name too long to fit even alone is
 * shortened, from the front: scopes such as `api://<app>/Orders.Read` and
 * `api://<app>/Orders.Write` differ at the end.
 */
export function missingScopeWarning(missing: readonly string[]): string {
  const prefix = "The signed-in account was not granted ";
  const suffix =
    ", which this API requires, so it can't be installed with this account. Sign in again and allow them; if the sign-in never asks for them, an admin needs to add them to the sign-in app.";
  const budget = MAX_PREVIEW_WARNING_LENGTH - prefix.length - suffix.length;
  const more = (omitted: number) => (omitted > 0 ? ` and ${omitted} more` : "");
  const names = missing.map((scope) => `"${scope}"`);
  for (let shown = names.length; shown >= 1; shown -= 1) {
    const list = names.slice(0, shown).join(", ") + more(names.length - shown);
    if (list.length <= budget) return `${prefix}${list}${suffix}`;
  }
  const tail = more(missing.length - 1);
  const room = budget - tail.length - '"…"'.length;
  return `${prefix}"…${missing[0]!.slice(-room)}"${tail}${suffix}`;
}

async function connectionCredentialPlacementWarnings(
  deps: ApiRouteDeps,
  workspaceId: string,
  subjectId: string,
  preview: ApiIntegrationPreview,
): Promise<string[]> {
  if (!preview.connectionId || (preview.auth.kind !== "api_key" && preview.auth.kind !== "http")) {
    return [];
  }
  const connection = await getConnectionMetadata(
    deps.db,
    workspaceId,
    preview.connectionId,
    subjectId,
  );
  if (!connection || connection.kind === "oauth2") return [];
  let result: Awaited<ReturnType<ReturnType<typeof buildConnectionTokenResolver>>>;
  try {
    result = await buildConnectionTokenResolver(
      deps.db,
      deps.settings,
    )({
      workspaceId,
      ...(connection.subjectId ? { subjectId } : {}),
      serverId: `preview_${connection.id}`,
      connectionRef: {
        connectionId: connection.id,
        providerDomain: connection.providerDomain,
        kind: connection.kind,
        subjectScope: connection.subjectId ? "subject" : "workspace",
      },
      destinationUrl: preview.baseUrl,
      credentialTarget: "http_api",
    });
  } catch {
    return [];
  }
  if (result.status === "auth_needed") return [];
  const expected =
    preview.auth.kind === "api_key"
      ? { carrier: preview.auth.carrier, name: preview.auth.name }
      : { carrier: "header" as const, name: "Authorization" };
  const placements =
    result.placements ??
    Object.keys(result.headers).map((name) => ({ carrier: "header" as const, name }));
  const matches = placements.some(
    (placement) =>
      placement.carrier === expected.carrier &&
      (placement.carrier === "header"
        ? placement.name.toLowerCase() === expected.name.toLowerCase()
        : placement.name === expected.name),
  );
  if (matches) return [];
  const actual = placements
    .slice(0, 3)
    .map((placement) => `${placement.carrier} "${placement.name.slice(0, 64)}"`)
    .join(", ");
  return [
    `The API description expects the credential in ${expected.carrier} "${expected.name.slice(0, 64)}", but the selected Connection sends it in ${actual}. Calls may be rejected as unauthenticated.`,
  ];
}

async function requireVisibleConnection(
  deps: ApiRouteDeps,
  workspaceId: string,
  subjectId: string,
  connectionId: string,
): Promise<ConnectionMetadataWithVerification> {
  const connection = await getConnectionMetadata(deps.db, workspaceId, connectionId, subjectId);
  if (!connection) throw new HTTPException(404, { message: "connection not found" });
  if (connection.status !== "active") {
    throw new HTTPException(422, { message: "connection is not active" });
  }
  return connection;
}

export function connectionDescriptor(
  connection: ConnectionMetadataWithVerification | null,
): ApiIntegrationConnectionDescriptor | null {
  return connection
    ? {
        id: connection.id,
        kind: connection.kind,
        providerDomain: connection.providerDomain,
        scopes: [...connection.grantedScopes],
        ownership: connection.subjectId ? "personal" : "workspace",
      }
    : null;
}

function previewCredentialResolver(
  deps: ApiRouteDeps,
  workspaceId: string,
  subjectId: string,
  connection: ConnectionMetadataWithVerification,
): IntegrationCredentialResolver {
  const resolve = buildConnectionTokenResolver(deps.db, deps.settings);
  return {
    resolve: async (request) => {
      const result = await resolve({
        workspaceId,
        ...(connection.subjectId ? { subjectId } : {}),
        serverId: `preview_${connection.id}`,
        toolName: request.operationKey,
        connectionRef: {
          connectionId: connection.id,
          providerDomain: connection.providerDomain,
          kind: connection.kind,
          ...(connection.grantedScopes.length > 0 ? { scopes: [...connection.grantedScopes] } : {}),
          subjectScope: connection.subjectId ? "subject" : "workspace",
        },
        destinationUrl: request.destinationUrl,
        credentialTarget: "http_api",
        forceRefresh: request.forceRefresh === true,
      });
      if (result.status === "auth_needed") return null;
      const destination = new URL(request.destinationUrl);
      return {
        audience: { origin: destination.origin, pathPrefix: "/" },
        placements:
          result.placements ??
          Object.entries(result.headers).map(([name, value]) => ({
            carrier: "header" as const,
            name,
            value,
          })),
        ...(result.expiresAt ? { expiresAt: result.expiresAt.toISOString() } : {}),
      };
    },
  };
}
