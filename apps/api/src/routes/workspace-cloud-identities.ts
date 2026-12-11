import {
  DeleteWorkspaceCloudIdentityRequest,
  GetWorkspaceCloudIdentitiesResponse,
  PutWorkspaceCloudIdentityAwsRequest,
  PutWorkspaceCloudIdentityAzureRequest,
  PutWorkspaceCloudIdentityGcpRequest,
  PutWorkspaceCloudIdentityRequest,
  VerifyWorkspaceCloudIdentityResponse,
  type AccessGrant,
} from "@opengeni/contracts";
import { WORKSPACE_CLOUD_IDENTITY_CHANGED_CODE } from "@opengeni/contracts/workspace-integration-wire";
import {
  AwsRoleNotUsableError,
  awsRoleFailureMessage,
  awsStsRegion,
  awsWorkspaceCredentials,
  azureIdentitySettings,
  azureSubscriptionReadable,
  azureWorkspaceAccessToken,
  AZURE_MANAGEMENT_SCOPE,
  cloudIdentityAudience,
  cloudIdentityFailureMessage,
  gcpIdentitySettings,
  gcpWorkspaceAccessToken,
  identityIssuerServedLive,
  publishOrganizationIdentityIssuerAndRecord,
  publishOrganizationIdentityIssuerQuietly,
  workspaceCloudIdentityTrust,
  type ApiRouteDeps,
} from "@opengeni/core";
import {
  deleteWorkspaceAwsRole,
  deleteWorkspaceCloudIdentity,
  ensureOrganizationIdentityIssuerKey,
  generateOrganizationIdentityKey,
  getOrganizationIdentityIssuerKey,
  getWorkspaceAwsRole,
  identityIssuerBaseUrl,
  listConnectionsMetadata,
  listWorkspaceCloudIdentities,
  nestedPostgresSqlState,
  organizationIdentityJwksUrl,
  upsertWorkspaceAwsRole,
  upsertWorkspaceCloudIdentity,
  WorkspaceAwsRoleFederationChangedError,
  WorkspaceCloudIdentityChangedError,
} from "@opengeni/db";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import { ApiHttpError } from "../http/api-error";
import {
  authorizeOrganizationAdministrator,
  authorizeOrganizationIntegrationAdministration,
} from "./organization-integration-policy";
import { awsRoleProjection, integrationBody, newAwsExternalId } from "./workspace-integrations";

const CLOUDS = new Set(["aws", "azure", "gcp"]);
const CLOUD_STORES = {
  aws: { kind: "awssecretsmanager", label: "AWS Secrets Manager", identity: "AWS" },
  azure: { kind: "azurekeyvault", label: "Azure Key Vault", identity: "Azure" },
  gcp: { kind: "gcpsecretmanager", label: "Google Secret Manager", identity: "GCP" },
} as const;

/** The body checked against the shape for the cloud in the path. */
function cloudBody<T extends z.ZodTypeAny>(schema: T, body: unknown): z.output<T> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new HTTPException(400, {
      message: parsed.error.issues[0]?.message ?? "Invalid request",
    });
  }
  return parsed.data;
}

/** A write with `expectedUpdatedAt` found another version, or none (or one, for null). */
function changedMeanwhile(what: string): ApiHttpError {
  return new ApiHttpError(409, {
    code: "conflict",
    message: `The workspace's ${what} changed meanwhile. Read it again.`,
    retryable: false,
    outcomeUnknown: false,
    details: { code: WORKSPACE_CLOUD_IDENTITY_CHANGED_CODE },
  });
}

/** `expectedUpdatedAt` as the database takes it: null creates only. */
function expectedVersion(expected: string | null | undefined): { expectedUpdatedAt?: Date | null } {
  if (expected === undefined) return {};
  return { expectedUpdatedAt: expected === null ? null : new Date(expected) };
}

/**
 * An organization's cloud secret store reads with its home workspace's
 * identity, so changing that identity changes what every linked workspace
 * reads: it takes an organization admin.
 */
export async function requireCloudStoreHomeAdmin(
  c: Context,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  workspaceId: string,
  cloud: "aws" | "azure" | "gcp",
): Promise<void> {
  const store = CLOUD_STORES[cloud];
  const rows = await listConnectionsMetadata(deps.db, workspaceId, grant.subjectId);
  // Read loosely, so a connection whose details fail to parse still counts.
  const homesOrganizationStore = rows.some((row) => {
    const provider = row.metadata?.vaultProvider as { ownership?: unknown } | undefined;
    return (
      row.status !== "revoked" &&
      row.subjectId === null &&
      row.providerDomain === `vault:${store.kind}` &&
      provider?.ownership === "organization"
    );
  });
  if (!homesOrganizationStore) return;
  try {
    await authorizeOrganizationAdministrator(c, deps, grant.accountId);
  } catch (error) {
    if (error instanceof HTTPException && (error.status === 401 || error.status === 403)) {
      throw new HTTPException(403, {
        message: `An organization ${store.label} connection reads with this workspace's ${store.identity} identity, so an organization owner or admin changes it.`,
      });
    }
    throw error;
  }
}

/**
 * Workspace cloud identities (docs/credentials.md#cloud-identities): one
 * read for all three clouds, and a save, removal and live check per cloud.
 * Workspace admins only, never agents: an agent may not choose its own
 * cloud identity.
 */
export function registerWorkspaceCloudIdentityRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  requireIntegrationAdmin: (c: Context, workspaceId: string) => Promise<AccessGrant>,
): void {
  const base = "/v1/workspaces/:workspaceId/cloud-identities";
  const cloudParam = (c: Context): "aws" | "azure" | "gcp" => {
    const cloud = c.req.param("cloud") ?? "";
    if (!CLOUDS.has(cloud)) {
      throw new HTTPException(404, { message: "Use aws, azure or gcp" });
    }
    return cloud as "aws" | "azure" | "gcp";
  };

  const view = async (scope: { accountId: string; workspaceId: string }) => {
    const [role, identities, key] = await Promise.all([
      getWorkspaceAwsRole(deps.db, scope),
      listWorkspaceCloudIdentities(deps.db, scope),
      getOrganizationIdentityIssuerKey(deps.db, scope.accountId),
    ]);
    const trust = workspaceCloudIdentityTrust(deps.settings, scope);
    const issuerBase = identityIssuerBaseUrl(deps.settings);
    const azure = identities.find((row) => row.cloud === "azure");
    const gcp = identities.find((row) => row.cloud === "gcp");
    return GetWorkspaceCloudIdentitiesResponse.parse({
      issuer: trust.issuer,
      jwksUri: issuerBase ? organizationIdentityJwksUrl(issuerBase, scope.accountId) : null,
      subject: trust.subject,
      issuerReady: key !== null,
      awsExternalIdEnabled: deps.settings.awsRoleCredentialsEnabled === true,
      aws: role
        ? {
            ...awsRoleProjection(role),
            federation: role.federation,
            audience: cloudIdentityAudience("aws"),
          }
        : null,
      azure: azure
        ? {
            ...azureIdentitySettings(azure),
            enabled: azure.enabled,
            audience: cloudIdentityAudience("azure"),
            createdAt: azure.createdAt.toISOString(),
            updatedAt: azure.updatedAt.toISOString(),
          }
        : null,
      gcp: gcp
        ? {
            ...gcpIdentitySettings(gcp),
            enabled: gcp.enabled,
            audience: cloudIdentityAudience("gcp", gcpIdentitySettings(gcp)),
            createdAt: gcp.createdAt.toISOString(),
            updatedAt: gcp.updatedAt.toISOString(),
          }
        : null,
    });
  };

  /**
   * Opengeni's token needs the organization's signing key and a public URL.
   * The first save creates the key, which takes an organization admin.
   */
  const requireIssuer = async (c: Context, accountId: string): Promise<void> => {
    if (!identityIssuerBaseUrl(deps.settings)) {
      throw new HTTPException(409, {
        message:
          "This deployment has no public URL (OPENGENI_PUBLIC_BASE_URL, or OPENGENI_IDENTITY_ISSUER_URL on a private install), so clouds cannot verify Opengeni's tokens. The operator sets it.",
      });
    }
    let key = await getOrganizationIdentityIssuerKey(deps.db, accountId);
    if (!key) {
      const authorize = () =>
        authorizeOrganizationIntegrationAdministration(c, deps, accountId, true);
      try {
        key = await ensureOrganizationIdentityIssuerKey(
          deps.db,
          { accountId },
          () => generateOrganizationIdentityKey(deps.settings),
          authorize,
          { nextPublished: identityIssuerServedLive(deps.settings) },
        );
      } catch (error) {
        if (
          (error instanceof HTTPException && (error.status === 401 || error.status === 403)) ||
          nestedPostgresSqlState(error) === "42501"
        ) {
          throw new HTTPException(409, {
            message:
              "The organization has no identity issuer key yet. An organization owner or admin saves the first cloud identity, which creates it.",
          });
        }
        throw error;
      }
      // The organization admin who created the key also records that its
      // next key reached a private install's static location.
      try {
        const publication = await publishOrganizationIdentityIssuerAndRecord(
          deps.db,
          deps.settings,
          key,
          authorize,
        );
        if (publication.message) {
          console.warn("[identity-issuer] issuer documents not published", {
            accountId,
            message: publication.message,
          });
        }
      } catch (error) {
        console.warn("[identity-issuer] issuer documents not published", {
          accountId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
    // A private install's clouds read the issuer from the static location;
    // each save publishes it again, so a new bucket fills on the next save
    // (an organization admin's, when the copy had lost the next key).
    // Read again just before writing, so a rotation that committed meanwhile
    // is not overwritten with older keys.
    await publishOrganizationIdentityIssuerQuietly(
      deps.db,
      deps.settings,
      (await getOrganizationIdentityIssuerKey(deps.db, accountId)) ?? key,
      () => authorizeOrganizationAdministrator(c, deps, accountId),
    );
  };

  app.get(base, async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireIntegrationAdmin(c, workspaceId);
    c.header("cache-control", "private, no-store");
    return c.json(await view({ accountId: grant.accountId, workspaceId }));
  });

  app.put(`${base}/:cloud`, async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const cloud = cloudParam(c);
    const grant = await requireIntegrationAdmin(c, workspaceId);
    const scope = { accountId: grant.accountId, workspaceId };
    const body = await integrationBody(c, PutWorkspaceCloudIdentityRequest);
    if (cloud === "aws") {
      const request = cloudBody(PutWorkspaceCloudIdentityAwsRequest, body);
      await requireCloudStoreHomeAdmin(c, deps, grant, workspaceId, cloud);
      const current = await getWorkspaceAwsRole(deps.db, scope);
      const federation = request.federation ?? current?.federation ?? "external_id";
      if (federation === "external_id" && deps.settings.awsRoleCredentialsEnabled !== true) {
        throw new HTTPException(409, {
          message:
            'AWS roles with an external ID are turned off on this deployment. Use "federation": "web_identity", or the operator turns them on with OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED=true.',
        });
      }
      if (federation === "web_identity") await requireIssuer(c, grant.accountId);
      await upsertWorkspaceAwsRole(deps.db, {
        ...scope,
        roleArn: request.roleArn,
        externalId: newAwsExternalId(),
        region: request.region ?? null,
        // Omitted keeps what is saved, in the same write: a form opened
        // before someone paused the identity does not resume it.
        durationSeconds: request.durationSeconds,
        enabled: request.enabled,
        federation,
        // An omitted federation keeps the mode read above, only if it holds.
        ...(request.federation ? {} : { onlyIfFederation: federation }),
        ...expectedVersion(request.expectedUpdatedAt),
        createdBySubjectId: grant.subjectId,
      }).catch((error: unknown) => {
        if (error instanceof WorkspaceCloudIdentityChangedError) throw changedMeanwhile("AWS role");
        if (error instanceof WorkspaceAwsRoleFederationChangedError) {
          throw new HTTPException(409, {
            message:
              'The workspace\'s AWS role changed meanwhile. Read it again, or say "federation" explicitly.',
          });
        }
        throw error;
      });
    } else {
      const request =
        cloud === "azure"
          ? cloudBody(PutWorkspaceCloudIdentityAzureRequest, body)
          : cloudBody(PutWorkspaceCloudIdentityGcpRequest, body);
      await requireCloudStoreHomeAdmin(c, deps, grant, workspaceId, cloud);
      await requireIssuer(c, grant.accountId);
      const { enabled, expectedUpdatedAt, ...settings } = request;
      await upsertWorkspaceCloudIdentity(deps.db, {
        ...scope,
        cloud,
        settings: Object.fromEntries(
          Object.entries(settings).map(([name, value]) => [name, value ?? null]),
        ),
        enabled,
        ...expectedVersion(expectedUpdatedAt),
        createdBySubjectId: grant.subjectId,
      }).catch((error: unknown) => {
        if (error instanceof WorkspaceCloudIdentityChangedError) {
          throw changedMeanwhile(`${cloud === "azure" ? "Azure" : "GCP"} identity`);
        }
        throw error;
      });
    }
    c.header("cache-control", "private, no-store");
    return c.json(await view(scope));
  });

  app.delete(`${base}/:cloud`, async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const cloud = cloudParam(c);
    const grant = await requireIntegrationAdmin(c, workspaceId);
    const scope = { accountId: grant.accountId, workspaceId };
    await requireCloudStoreHomeAdmin(c, deps, grant, workspaceId, cloud);
    // No body (older clients) removes whatever is saved; a body that can't
    // be read is refused, never taken for none.
    const raw = (
      await c.req.text().catch(() => {
        throw new HTTPException(400, {
          message: "Could not read the cloud identity removal request.",
        });
      })
    ).trim();
    let input: unknown = null;
    try {
      input = raw ? JSON.parse(raw) : {};
    } catch {
      input = null;
    }
    const request = cloudBody(DeleteWorkspaceCloudIdentityRequest, input);
    const expected = request.expectedUpdatedAt ? new Date(request.expectedUpdatedAt) : undefined;
    try {
      if (cloud === "aws") await deleteWorkspaceAwsRole(deps.db, scope, expected);
      else await deleteWorkspaceCloudIdentity(deps.db, scope, cloud, expected);
    } catch (error) {
      if (error instanceof WorkspaceCloudIdentityChangedError) {
        throw changedMeanwhile(
          cloud === "aws" ? "AWS role" : `${cloud === "azure" ? "Azure" : "GCP"} identity`,
        );
      }
      throw error;
    }
    return c.body(null, 204);
  });

  // One exchange with the cloud, the way agent commands make it, so an admin
  // sees a misconfigured trust right away.
  app.post(`${base}/:cloud/verify`, async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const cloud = cloudParam(c);
    const grant = await requireIntegrationAdmin(c, workspaceId);
    const scope = { accountId: grant.accountId, workspaceId };
    const trust = workspaceCloudIdentityTrust(deps.settings, scope);
    // `message` stands on its own for API callers; `brief` leaves out the
    // identity and trust values the settings page shows beside it.
    const result = (ok: boolean, message: string | null, brief: string | null = message) => {
      c.header("cache-control", "private, no-store");
      return c.json(VerifyWorkspaceCloudIdentityResponse.parse({ ok, message, brief }));
    };
    if (cloud === "aws") {
      const role = await getWorkspaceAwsRole(deps.db, scope);
      if (!role) throw new HTTPException(404, { message: "The workspace has no AWS role" });
      try {
        await awsWorkspaceCredentials(deps.db, deps.settings, scope, role, {
          roleSessionName: `ogws-${workspaceId.slice(0, 8)}-verify`,
        });
        return result(true, null);
      } catch (error) {
        const region = awsStsRegion(role);
        const identity = {
          ...(trust.issuer ? { issuer: trust.issuer } : {}),
          subject: trust.subject,
        };
        return error instanceof AwsRoleNotUsableError
          ? result(
              false,
              `Opengeni could not assume the workspace's AWS role ${role.roleArn}: ${error.message}.`,
              `Couldn't assume the role: ${error.message}.`,
            )
          : result(
              false,
              awsRoleFailureMessage(role, region, error, identity),
              awsRoleFailureMessage(role, region, error, identity, { valuesShown: true }),
            );
      }
    }
    const [row] = await listWorkspaceCloudIdentities(deps.db, scope, { cloud });
    if (!row) {
      throw new HTTPException(404, {
        message: `The workspace has no ${cloud === "azure" ? "Azure" : "GCP"} identity`,
      });
    }
    try {
      if (cloud === "azure") {
        const azure = azureIdentitySettings(row);
        const token = await azureWorkspaceAccessToken(
          deps.db,
          deps.settings,
          scope,
          azure,
          AZURE_MANAGEMENT_SCOPE,
        );
        // Agent commands use the subscription too (`az account set`).
        if (azure.subscriptionId) {
          await azureSubscriptionReadable({
            accessToken: token.accessToken,
            subscriptionId: azure.subscriptionId,
          });
        }
      } else {
        await gcpWorkspaceAccessToken(deps.db, deps.settings, scope, gcpIdentitySettings(row));
      }
      return result(true, null);
    } catch (error) {
      const context = {
        ...trust,
        ...(cloud === "azure"
          ? { azure: azureIdentitySettings(row) }
          : { gcp: gcpIdentitySettings(row) }),
      };
      return result(
        false,
        cloudIdentityFailureMessage(cloud, error, context),
        cloudIdentityFailureMessage(cloud, error, context, { valuesShown: true }),
      );
    }
  });
}
