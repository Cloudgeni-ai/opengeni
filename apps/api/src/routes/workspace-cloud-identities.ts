import {
  CreateWorkspaceCloudIdentityAwsRequest,
  CreateWorkspaceCloudIdentityAzureRequest,
  CreateWorkspaceCloudIdentityGcpRequest,
  CreateWorkspaceCloudIdentityRequest,
  CreateWorkspaceCloudIdentityResponse,
  DeleteWorkspaceCloudIdentityRequest,
  GetWorkspaceCloudIdentitiesResponse,
  PutWorkspaceCloudIdentityAwsRequest,
  PutWorkspaceCloudIdentityAzureRequest,
  PutWorkspaceCloudIdentityGcpRequest,
  PutWorkspaceCloudIdentityRequest,
  UpdateWorkspaceCloudIdentityAwsRequest,
  UpdateWorkspaceCloudIdentityAzureRequest,
  UpdateWorkspaceCloudIdentityGcpRequest,
  UpdateWorkspaceCloudIdentityRequest,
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
  createWorkspaceAwsRole,
  createWorkspaceCloudIdentity,
  deleteWorkspaceAwsRole,
  deleteWorkspaceCloudIdentity,
  ensureOrganizationIdentityIssuerKey,
  generateOrganizationIdentityKey,
  getOrganizationIdentityIssuerKey,
  getWorkspaceAwsRole,
  getWorkspaceCloudIdentity,
  identityIssuerBaseUrl,
  listConnectionsMetadata,
  listWorkspaceAwsRoles,
  listWorkspaceCloudIdentities,
  nestedPostgresMessage,
  nestedPostgresSqlState,
  organizationIdentityJwksUrl,
  updateWorkspaceAwsRole,
  updateWorkspaceCloudIdentity,
  upsertWorkspaceAwsRole,
  upsertWorkspaceCloudIdentity,
  WorkspaceAwsRoleFederationChangedError,
  WorkspaceCloudIdentityChangedError,
  WorkspaceCloudIdentityDefaultInUseError,
  WorkspaceCloudIdentityNameTakenError,
  type WorkspaceAwsRoleRow,
  type WorkspaceCloudIdentityRow,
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

const CLOUD_NAMES = { aws: "AWS", azure: "Azure", gcp: "Google Cloud" } as const;
const IDENTITY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
// The one-row-per-cloud unique indexes the previous release upserts against;
// a later release drops them.
const ONE_PER_CLOUD_INDEXES = [
  "workspace_cloud_identities_workspace_cloud_uq",
  "workspace_aws_roles_workspace_uq",
];

/** What the API calls each cloud's identity in messages. */
function identityLabel(cloud: "aws" | "azure" | "gcp"): string {
  return cloud === "aws" ? "AWS role" : `${cloud === "azure" ? "Azure" : "GCP"} identity`;
}

/**
 * The API error for a refused cloud identity write, or the error itself.
 * Removing a default that other identities still rely on, a version that
 * changed meanwhile, and (until a later release drops the one-per-cloud
 * index) a second identity of one cloud are all 409s.
 */
export function cloudIdentityWriteError(error: unknown, cloud: "aws" | "azure" | "gcp"): unknown {
  if (error instanceof WorkspaceCloudIdentityChangedError) {
    return changedMeanwhile(identityLabel(cloud));
  }
  if (error instanceof WorkspaceCloudIdentityNameTakenError) {
    return new HTTPException(409, {
      message: `Another ${CLOUD_NAMES[cloud]} identity is already called ${error.shownName}. Use another name.`,
    });
  }
  if (error instanceof WorkspaceCloudIdentityDefaultInUseError) {
    return new HTTPException(409, {
      message: `This is the workspace's default ${CLOUD_NAMES[cloud]} identity. Make another one the default first.`,
    });
  }
  if (nestedPostgresSqlState(error) === "23505") {
    const message = nestedPostgresMessage(error) ?? "";
    return ONE_PER_CLOUD_INDEXES.some((index) => message.includes(index))
      ? new HTTPException(409, {
          message: `More than one ${CLOUD_NAMES[cloud]} identity per workspace is available after the next Opengeni update.`,
        })
      : changedMeanwhile(identityLabel(cloud));
  }
  return error;
}

/** An identity's name as shown: the cloud's own name when it has none. */
function identityName(cloud: "aws" | "azure" | "gcp", name: string | null): string {
  return name?.trim() || CLOUD_NAMES[cloud];
}

/** The optional `{expectedUpdatedAt}` body of a removal; none for older clients. */
async function removalVersion(c: Context): Promise<Date | undefined> {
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
  return request.expectedUpdatedAt ? new Date(request.expectedUpdatedAt) : undefined;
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

  const identityParam = (c: Context): string => {
    const identityId = c.req.param("identityId") ?? "";
    if (!IDENTITY_ID.test(identityId)) {
      throw new HTTPException(404, { message: "No such cloud identity" });
    }
    return identityId.toLowerCase();
  };

  const awsView = (role: WorkspaceAwsRoleRow) => ({
    ...awsRoleProjection(role),
    federation: role.federation,
    audience: cloudIdentityAudience("aws"),
  });
  const azureView = (row: WorkspaceCloudIdentityRow) => ({
    ...azureIdentitySettings(row),
    enabled: row.enabled,
    audience: cloudIdentityAudience("azure"),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
  const gcpView = (row: WorkspaceCloudIdentityRow) => ({
    ...gcpIdentitySettings(row),
    enabled: row.enabled,
    audience: cloudIdentityAudience("gcp", gcpIdentitySettings(row)),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });

  const view = async (scope: { accountId: string; workspaceId: string }) => {
    const [roles, identities, key] = await Promise.all([
      listWorkspaceAwsRoles(deps.db, scope),
      listWorkspaceCloudIdentities(deps.db, scope),
      getOrganizationIdentityIssuerKey(deps.db, scope.accountId),
    ]);
    const trust = workspaceCloudIdentityTrust(deps.settings, scope);
    const issuerBase = identityIssuerBaseUrl(deps.settings);
    const role = roles.find((row) => row.isDefault);
    const azure = identities.find((row) => row.cloud === "azure" && row.isDefault);
    const gcp = identities.find((row) => row.cloud === "gcp" && row.isDefault);
    const entry = (
      cloud: "aws" | "azure" | "gcp",
      row: { id: string; name: string | null; isDefault: boolean },
    ) => ({
      id: row.id,
      cloud,
      name: identityName(cloud, row.name),
      named: Boolean(row.name?.trim()),
      default: row.isDefault,
    });
    return GetWorkspaceCloudIdentitiesResponse.parse({
      issuer: trust.issuer,
      jwksUri: issuerBase ? organizationIdentityJwksUrl(issuerBase, scope.accountId) : null,
      subject: trust.subject,
      issuerReady: key !== null,
      awsExternalIdEnabled: deps.settings.awsRoleCredentialsEnabled === true,
      aws: role ? awsView(role) : null,
      azure: azure ? azureView(azure) : null,
      gcp: gcp ? gcpView(gcp) : null,
      identities: [
        ...roles.map((row) => ({ ...awsView(row), ...entry("aws", row) })),
        ...identities
          .filter((row) => row.cloud === "azure")
          .map((row) => ({ ...azureView(row), ...entry("azure", row) })),
        ...identities
          .filter((row) => row.cloud === "gcp")
          .map((row) => ({ ...gcpView(row), ...entry("gcp", row) })),
      ],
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
        name: request.name,
        // An omitted federation keeps the mode read above, only if it holds.
        ...(request.federation ? {} : { onlyIfFederation: federation }),
        ...expectedVersion(request.expectedUpdatedAt),
        createdBySubjectId: grant.subjectId,
      }).catch((error: unknown) => {
        if (error instanceof WorkspaceAwsRoleFederationChangedError) {
          throw new HTTPException(409, {
            message:
              'The workspace\'s AWS role changed meanwhile. Read it again, or say "federation" explicitly.',
          });
        }
        throw cloudIdentityWriteError(error, "aws");
      });
    } else {
      const request =
        cloud === "azure"
          ? cloudBody(PutWorkspaceCloudIdentityAzureRequest, body)
          : cloudBody(PutWorkspaceCloudIdentityGcpRequest, body);
      await requireCloudStoreHomeAdmin(c, deps, grant, workspaceId, cloud);
      await requireIssuer(c, grant.accountId);
      const { enabled, name, expectedUpdatedAt, ...settings } = request;
      await upsertWorkspaceCloudIdentity(deps.db, {
        ...scope,
        cloud,
        settings: Object.fromEntries(
          Object.entries(settings).map(([field, value]) => [field, value ?? null]),
        ),
        enabled,
        name,
        ...expectedVersion(expectedUpdatedAt),
        createdBySubjectId: grant.subjectId,
      }).catch((error: unknown) => {
        throw cloudIdentityWriteError(error, cloud);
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
    const expected = await removalVersion(c);
    try {
      if (cloud === "aws") await deleteWorkspaceAwsRole(deps.db, scope, expected);
      else await deleteWorkspaceCloudIdentity(deps.db, scope, cloud, expected);
    } catch (error) {
      throw cloudIdentityWriteError(error, cloud);
    }
    return c.body(null, 204);
  });

  // One exchange with the cloud, the way agent commands make it, so an admin
  // sees a misconfigured trust right away. Without `identityId`, the cloud's
  // default identity.
  const verify = async (c: Context, workspaceId: string, identityId: string | null) => {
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
      const role = await getWorkspaceAwsRole(deps.db, scope, { identityId });
      if (!role) throw new HTTPException(404, { message: "The workspace has no such AWS role" });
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
    const row = await getWorkspaceCloudIdentity(deps.db, scope, cloud, { identityId });
    if (!row) {
      throw new HTTPException(404, {
        message: `The workspace has no such ${cloud === "azure" ? "Azure" : "GCP"} identity`,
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
  };
  app.post(`${base}/:cloud/verify`, (c) => verify(c, c.req.param("workspaceId"), null));
  app.post(`${base}/:cloud/:identityId/verify`, (c) =>
    verify(c, c.req.param("workspaceId"), identityParam(c)),
  );

  // Another identity of a cloud. The cloud's first is its default.
  app.post(`${base}/:cloud`, async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const cloud = cloudParam(c);
    const grant = await requireIntegrationAdmin(c, workspaceId);
    const scope = { accountId: grant.accountId, workspaceId };
    const body = await integrationBody(c, CreateWorkspaceCloudIdentityRequest);
    let created: { id: string };
    if (cloud === "aws") {
      const request = cloudBody(CreateWorkspaceCloudIdentityAwsRequest, body);
      await requireCloudStoreHomeAdmin(c, deps, grant, workspaceId, cloud);
      // New roles use Opengeni's token unless asked otherwise: it needs no
      // deployment opt-in.
      const federation = request.federation ?? "web_identity";
      if (federation === "external_id" && deps.settings.awsRoleCredentialsEnabled !== true) {
        throw new HTTPException(409, {
          message:
            'AWS roles with an external ID are turned off on this deployment. Use "federation": "web_identity", or the operator turns them on with OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED=true.',
        });
      }
      if (federation === "web_identity") await requireIssuer(c, grant.accountId);
      created = await createWorkspaceAwsRole(deps.db, {
        ...scope,
        name: request.name,
        roleArn: request.roleArn,
        externalId: newAwsExternalId(),
        region: request.region ?? null,
        durationSeconds: request.durationSeconds ?? null,
        enabled: request.enabled,
        federation,
        makeDefault: request.default,
        onlyIfFirst: request.expectedUpdatedAt === null,
        createdBySubjectId: grant.subjectId,
      }).catch((error: unknown) => {
        throw cloudIdentityWriteError(error, cloud);
      });
    } else {
      const request =
        cloud === "azure"
          ? cloudBody(CreateWorkspaceCloudIdentityAzureRequest, body)
          : cloudBody(CreateWorkspaceCloudIdentityGcpRequest, body);
      await requireCloudStoreHomeAdmin(c, deps, grant, workspaceId, cloud);
      await requireIssuer(c, grant.accountId);
      const {
        enabled,
        name,
        default: makeDefault,
        expectedUpdatedAt: firstOnly,
        ...settings
      } = request;
      created = await createWorkspaceCloudIdentity(deps.db, {
        ...scope,
        cloud,
        name,
        settings: Object.fromEntries(
          Object.entries(settings).map(([field, value]) => [field, value ?? null]),
        ),
        enabled,
        makeDefault,
        onlyIfFirst: firstOnly === null,
        createdBySubjectId: grant.subjectId,
      }).catch((error: unknown) => {
        throw cloudIdentityWriteError(error, cloud);
      });
    }
    c.header("cache-control", "private, no-store");
    return c.json(
      CreateWorkspaceCloudIdentityResponse.parse({
        ...(await view(scope)),
        identityId: created.id,
      }),
      201,
    );
  });

  // Change one identity: what the body names; `default: true` makes it the
  // cloud's default.
  app.put(`${base}/:cloud/:identityId`, async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const cloud = cloudParam(c);
    const identityId = identityParam(c);
    const grant = await requireIntegrationAdmin(c, workspaceId);
    const scope = { accountId: grant.accountId, workspaceId };
    const body = await integrationBody(c, UpdateWorkspaceCloudIdentityRequest);
    const expectedUpdatedAt = (value: string | undefined) =>
      value ? { expectedUpdatedAt: new Date(value) } : {};
    if (cloud === "aws") {
      const request = cloudBody(UpdateWorkspaceCloudIdentityAwsRequest, body);
      await requireCloudStoreHomeAdmin(c, deps, grant, workspaceId, cloud);
      const current = await getWorkspaceAwsRole(deps.db, scope, { identityId });
      if (!current) {
        // A versioned write to a role someone removed changed meanwhile.
        if (request.expectedUpdatedAt) throw changedMeanwhile(identityLabel(cloud));
        throw new HTTPException(404, { message: "The workspace has no such AWS role" });
      }
      const federation = request.federation ?? current.federation;
      // With external-ID roles turned off, a role may keep that mode only
      // while it still has it when written.
      const keepsDisabledExternalId =
        request.federation === "external_id" && deps.settings.awsRoleCredentialsEnabled !== true;
      if (keepsDisabledExternalId && current.federation !== "external_id") {
        throw new HTTPException(409, {
          message:
            'AWS roles with an external ID are turned off on this deployment. Use "federation": "web_identity", or the operator turns them on with OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED=true.',
        });
      }
      if (federation === "web_identity") await requireIssuer(c, grant.accountId);
      await updateWorkspaceAwsRole(deps.db, {
        ...scope,
        identityId,
        name: request.name,
        roleArn: request.roleArn,
        region: request.region,
        durationSeconds: request.durationSeconds,
        enabled: request.enabled,
        federation: request.federation,
        makeDefault: request.default,
        ...expectedUpdatedAt(request.expectedUpdatedAt),
        ...(keepsDisabledExternalId ? { onlyIfFederation: "external_id" as const } : {}),
      }).catch((error: unknown) => {
        throw cloudIdentityWriteError(error, cloud);
      });
    } else {
      const request =
        cloud === "azure"
          ? cloudBody(UpdateWorkspaceCloudIdentityAzureRequest, body)
          : cloudBody(UpdateWorkspaceCloudIdentityGcpRequest, body);
      await requireCloudStoreHomeAdmin(c, deps, grant, workspaceId, cloud);
      const current = await getWorkspaceCloudIdentity(deps.db, scope, cloud, { identityId });
      if (!current) {
        // A versioned write to an identity someone removed changed meanwhile.
        if (request.expectedUpdatedAt) throw changedMeanwhile(identityLabel(cloud));
        throw new HTTPException(404, {
          message: `The workspace has no such ${identityLabel(cloud)}`,
        });
      }
      const {
        enabled,
        name,
        default: makeDefault,
        expectedUpdatedAt: expected,
        ...fields
      } = request;
      const changes = Object.entries(fields).filter(([, value]) => value !== undefined);
      if (changes.length > 0) await requireIssuer(c, grant.accountId);
      await updateWorkspaceCloudIdentity(deps.db, {
        ...scope,
        cloud,
        identityId,
        ...(changes.length > 0
          ? {
              settingsPatch: Object.fromEntries(
                changes.map(([field, value]) => [field, value ?? null]),
              ),
            }
          : {}),
        name,
        enabled,
        makeDefault,
        ...expectedUpdatedAt(expected),
      }).catch((error: unknown) => {
        throw cloudIdentityWriteError(error, cloud);
      });
    }
    c.header("cache-control", "private, no-store");
    return c.json(await view(scope));
  });

  app.delete(`${base}/:cloud/:identityId`, async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const cloud = cloudParam(c);
    const identityId = identityParam(c);
    const grant = await requireIntegrationAdmin(c, workspaceId);
    const scope = { accountId: grant.accountId, workspaceId };
    await requireCloudStoreHomeAdmin(c, deps, grant, workspaceId, cloud);
    const expected = await removalVersion(c);
    try {
      if (cloud === "aws") await deleteWorkspaceAwsRole(deps.db, scope, expected, { identityId });
      else await deleteWorkspaceCloudIdentity(deps.db, scope, cloud, expected, { identityId });
    } catch (error) {
      throw cloudIdentityWriteError(error, cloud);
    }
    return c.body(null, 204);
  });
}
