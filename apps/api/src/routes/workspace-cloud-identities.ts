import {
  GetWorkspaceCloudIdentitiesResponse,
  PutWorkspaceCloudIdentityAwsRequest,
  PutWorkspaceCloudIdentityAzureRequest,
  PutWorkspaceCloudIdentityGcpRequest,
  VerifyWorkspaceCloudIdentityResponse,
  type AccessGrant,
} from "@opengeni/contracts";
import {
  AwsRoleNotUsableError,
  awsRoleFailureMessage,
  awsWorkspaceCredentials,
  azureIdentitySettings,
  azureWorkspaceAccessToken,
  cloudIdentityAudience,
  cloudIdentityFailureMessage,
  gcpIdentitySettings,
  gcpWorkspaceAccessToken,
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
  listWorkspaceCloudIdentities,
  nestedPostgresSqlState,
  organizationIdentityJwksUrl,
  upsertWorkspaceAwsRole,
  upsertWorkspaceCloudIdentity,
} from "@opengeni/db";
import { AZURE_MANAGEMENT_SCOPE } from "@opengeni/runtime";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { authorizeOrganizationIntegrationAdministration } from "./organization-integration-policy";
import { awsRoleProjection, integrationBody, newAwsExternalId } from "./workspace-integrations";

const CLOUDS = new Set(["aws", "azure", "gcp"]);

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
      try {
        key = await ensureOrganizationIdentityIssuerKey(
          deps.db,
          { accountId },
          () => generateOrganizationIdentityKey(deps.settings),
          () => authorizeOrganizationIntegrationAdministration(c, deps, accountId, true),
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
    }
    // A private install's clouds read the issuer from the static location;
    // each save publishes it again, so a new bucket fills on the next save.
    await publishOrganizationIdentityIssuerQuietly(deps.settings, key);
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
    if (cloud === "aws") {
      const request = await integrationBody(c, PutWorkspaceCloudIdentityAwsRequest);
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
        durationSeconds: request.durationSeconds ?? null,
        enabled: request.enabled ?? true,
        federation,
        createdBySubjectId: grant.subjectId,
      });
    } else {
      const request =
        cloud === "azure"
          ? await integrationBody(c, PutWorkspaceCloudIdentityAzureRequest)
          : await integrationBody(c, PutWorkspaceCloudIdentityGcpRequest);
      await requireIssuer(c, grant.accountId);
      const { enabled, ...settings } = request;
      await upsertWorkspaceCloudIdentity(deps.db, {
        ...scope,
        cloud,
        settings: Object.fromEntries(
          Object.entries(settings).map(([name, value]) => [name, value ?? null]),
        ),
        enabled: enabled ?? true,
        createdBySubjectId: grant.subjectId,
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
    if (cloud === "aws") await deleteWorkspaceAwsRole(deps.db, scope);
    else await deleteWorkspaceCloudIdentity(deps.db, scope, cloud);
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
    const result = (ok: boolean, message: string | null) => {
      c.header("cache-control", "private, no-store");
      return c.json(VerifyWorkspaceCloudIdentityResponse.parse({ ok, message }));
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
        const region =
          role.region ?? (process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || undefined);
        return result(
          false,
          error instanceof AwsRoleNotUsableError
            ? `Opengeni could not assume the workspace's AWS role ${role.roleArn}: ${error.message}.`
            : awsRoleFailureMessage(role, region, error, {
                ...(trust.issuer ? { issuer: trust.issuer } : {}),
                subject: trust.subject,
              }),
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
        await azureWorkspaceAccessToken(
          deps.db,
          deps.settings,
          scope,
          azureIdentitySettings(row),
          AZURE_MANAGEMENT_SCOPE,
        );
      } else {
        await gcpWorkspaceAccessToken(deps.db, deps.settings, scope, gcpIdentitySettings(row));
      }
      return result(true, null);
    } catch (error) {
      return result(
        false,
        cloudIdentityFailureMessage(cloud, error, {
          ...trust,
          ...(cloud === "azure"
            ? { azure: azureIdentitySettings(row) }
            : { gcp: gcpIdentitySettings(row) }),
        }),
      );
    }
  });
}
