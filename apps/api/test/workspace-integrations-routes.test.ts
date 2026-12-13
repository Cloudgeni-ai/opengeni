import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { signDelegatedAccessToken } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  appendSessionEvents,
  bootstrapWorkspace,
  createConnection,
  createDb,
  createOrganizationWebhook,
  createSession,
  deleteOrganizationCredentialProvider,
  encryptEnvironmentValue,
  generateOrganizationIdentityKey,
  OrganizationIntegrationWorkspaceError,
  resolveWorkspaceCredentialProvider,
  updateOrganizationWebhook,
  upsertOrganizationCredentialProvider,
  upsertWorkspaceAwsRole,
  WorkspaceAwsRoleFederationChangedError,
  type DbClient,
} from "@opengeni/db";
import {
  verifyCredentialProviderRequest,
  verifyWebhookEvent,
} from "../../../packages/sdk/src/workspace-integrations";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { ApiHttpError } from "../src/http/api-error";
import { registerWorkspaceIntegrationRoutes } from "../src/routes/workspace-integrations";
import { drainWorkspaceWebhookDeliveries } from "../src/workspace-webhook-dispatch";

setDefaultTimeout(60_000);

let shared: SharedTestDatabase | null = null;
let client: DbClient;
let app: Hono;
let productionApp: Hono;
let awsRoleApp: Hono;
let workspaceId: string;
let accountId: string;
let sessionId: string;
const subjectId = "user:integration-admin";
const CLIENT_ID = "22222222-3333-4444-5555-666666666666";
const delegationSecret = "workspace-integration-route-test-secret";
const settings = testSettings({
  delegationSecret,
  environmentsEncryptionKey: randomBytes(32).toString("base64"),
  sandboxImageAllowlist: "ghcr.io/acme/sandbox@sha256:abc, ghcr.io/acme/other:1",
});

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("workspace-integration-routes");
  if (!shared) throw new Error("Real PostgreSQL is required for workspace integration routes");
  client = createDb(shared.appUrl);
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Integrations",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Integrations",
    subjectId,
  });
  ({ workspaceId, accountId } = access.workspaceGrants[0]!);
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "Webhook target",
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  sessionId = session.id;
  app = new Hono();
  // The production error envelope's shape for `ApiHttpError` (app.ts), so
  // a refusal's `details.code` reaches the test as it reaches clients.
  app.onError((error, c) => {
    if (error instanceof ApiHttpError) {
      return c.json(
        {
          error: {
            status: error.status,
            code: error.code,
            message: error.message,
            ...(error.details ? { details: error.details } : {}),
          },
        },
        error.status,
      );
    }
    if (error instanceof HTTPException) return error.getResponse();
    // Hono's default for anything else.
    console.error(error);
    return c.text("Internal Server Error", 500);
  });
  registerWorkspaceIntegrationRoutes(app, { db: client.db, settings } as ApiRouteDeps);
  awsRoleApp = new Hono();
  registerWorkspaceIntegrationRoutes(awsRoleApp, {
    db: client.db,
    settings: { ...settings, awsRoleCredentialsEnabled: true },
  } as ApiRouteDeps);
  productionApp = new Hono();
  registerWorkspaceIntegrationRoutes(productionApp, {
    db: client.db,
    settings: { ...settings, environment: "production" },
  } as ApiRouteDeps);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

async function call(
  method: string,
  path: string,
  body?: unknown,
  options: { kind?: "human_session" | "agent_attempt"; admin?: boolean; target?: Hono } = {},
  as: { workspaceId: string; subjectId: string } = { workspaceId, subjectId },
) {
  const bearer = await signDelegatedAccessToken(delegationSecret, {
    accountId,
    workspaceId: as.workspaceId,
    subjectId: as.subjectId,
    principalKind: options.kind ?? "human_session",
    permissions:
      options.admin === false ? ["workspace:read"] : ["workspace:read", "workspace:admin"],
    ...(options.kind === "agent_attempt"
      ? {
          sessionId,
          turnId: crypto.randomUUID(),
          attemptId: crypto.randomUUID(),
          executionGeneration: 1,
        }
      : {}),
    exp: Math.floor(Date.now() / 1000) + 300,
  });
  return await (options.target ?? app).request(`/v1/workspaces/${as.workspaceId}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${bearer}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("workspace integration routes", () => {
  test("concurrent first provider PUT returns a secret only on the single create", async () => {
    await call("DELETE", "/credential-provider");
    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        call("PUT", "/credential-provider", {
          url: `https://product.example/credentials/${index}`,
        }),
      ),
    );
    expect(responses.filter((response) => response.status === 201)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 200)).toHaveLength(7);
    const bodies = await Promise.all(responses.map((response) => response.json()));
    expect(bodies.filter((body) => body.secret !== undefined)).toHaveLength(1);
    await call("DELETE", "/credential-provider");
  });
  test("credential provider secret is shown once and survives updates", async () => {
    expect(await (await call("GET", "/credential-provider")).json()).toEqual({ provider: null });
    const created = await call("PUT", "/credential-provider", {
      url: "http://127.0.0.1:9/credentials",
      timeoutMs: 4000,
    });
    expect(created.status).toBe(201);
    const createdBody = await created.json();
    expect(createdBody.secret).toMatch(/^ogcp_[A-Za-z0-9_-]{43}$/);
    expect(createdBody.provider).toMatchObject({ enabled: true, timeoutMs: 4000 });
    const updated = await call("PUT", "/credential-provider", {
      url: "http://127.0.0.1:9/v2",
      enabled: false,
    });
    expect(updated.status).toBe(200);
    const updatedBody = await updated.json();
    expect(updatedBody.secret).toBeUndefined();
    expect(updatedBody.provider).toMatchObject({
      url: "http://127.0.0.1:9/v2",
      enabled: false,
      timeoutMs: 10_000,
    });
    const rotated = await call("POST", "/credential-provider/rotate-secret");
    expect(rotated.status).toBe(200);
    const rotatedBody = await rotated.json();
    expect(rotatedBody.secret).not.toBe(createdBody.secret);
    expect(rotatedBody.provider).toMatchObject({
      url: updatedBody.provider.url,
      enabled: false,
      timeoutMs: 10_000,
      createdAt: updatedBody.provider.createdAt,
      workspaceId,
    });
    expect((await (await call("GET", "/credential-provider")).json()).secret).toBeUndefined();
    expect((await call("DELETE", "/credential-provider")).status).toBe(204);
    expect((await call("POST", "/credential-provider/rotate-secret")).status).toBe(404);
    expect(await (await call("GET", "/credential-provider")).json()).toEqual({ provider: null });
  });

  test("agents and non-admins cannot manage integrations; production requires https", async () => {
    expect((await call("GET", "/webhooks", undefined, { kind: "agent_attempt" })).status).toBe(403);
    expect(
      (
        await call(
          "PUT",
          "/credential-provider",
          { url: "https://x.example/c" },
          { kind: "agent_attempt" },
        )
      ).status,
    ).toBe(403);
    expect((await call("GET", "/webhooks", undefined, { admin: false })).status).toBe(403);
    const insecure = await call(
      "POST",
      "/webhooks",
      { url: "http://receiver.example/hook", eventTypes: ["turn.completed"] },
      { target: productionApp },
    );
    expect(insecure.status).toBe(422);
    expect(
      (await call("POST", "/webhooks", { url: "ftp://x.example", eventTypes: ["turn.completed"] }))
        .status,
    ).toBe(400);
    expect(
      (await call("POST", "/webhooks", { url: "https://x.example", eventTypes: ["user.message"] }))
        .status,
    ).toBe(400);
  });

  test("AWS role: admins set it, Opengeni picks a lasting external ID, agents cannot", async () => {
    const target = { target: awsRoleApp };
    await call("DELETE", "/aws-role", undefined, target);
    expect(await (await call("GET", "/aws-role", undefined, target)).json()).toEqual({
      awsRole: null,
      deploymentEnabled: true,
    });
    const roleArn = "arn:aws:iam::111122223333:role/opengeni-agent";
    const created = await call(
      "PUT",
      "/aws-role",
      { roleArn, region: "eu-north-1", durationSeconds: 3600 },
      target,
    );
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("private, no-store");
    const { awsRole } = (await created.json()) as {
      awsRole: { externalId: string; roleArn: string; region: string; enabled: boolean };
    };
    expect(awsRole).toMatchObject({ roleArn, region: "eu-north-1", enabled: true, workspaceId });
    expect(awsRole.externalId).toMatch(/^opengeni-[0-9a-f]{32}$/);

    // Changing the role keeps the external ID the trust policy already names.
    const updated = await call(
      "PUT",
      "/aws-role",
      { roleArn: `${roleArn}-2`, enabled: false },
      target,
    );
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as { awsRole: unknown }).awsRole).toMatchObject({
      roleArn: `${roleArn}-2`,
      externalId: awsRole.externalId,
      region: null,
      durationSeconds: null,
      enabled: false,
    });
    // A tenant can never choose the external ID.
    expect(
      (await call("PUT", "/aws-role", { roleArn, externalId: "victim-id" }, target)).status,
    ).toBe(400);
    expect((await call("PUT", "/aws-role", { roleArn, durationSeconds: 60 }, target)).status).toBe(
      400,
    );
    // Only IAM role ARNs and region names: a region becomes the STS hostname.
    expect(
      (await call("PUT", "/aws-role", { roleArn, region: "x@attacker.example/" }, target)).status,
    ).toBe(400);
    // Region-shaped but longer than the database allows: a 400, not a 500.
    expect(
      (await call("PUT", "/aws-role", { roleArn, region: `eu-${"north-".repeat(11)}1` }, target))
        .status,
    ).toBe(400);
    expect(
      (await call("PUT", "/aws-role", { roleArn: "arn:aws:iam::1:user/me" }, target)).status,
    ).toBe(400);

    expect(
      (await call("PUT", "/aws-role", { roleArn }, { ...target, kind: "agent_attempt" })).status,
    ).toBe(403);
    expect((await call("GET", "/aws-role", undefined, { ...target, admin: false })).status).toBe(
      403,
    );
    // A deployment that did not opt in refuses to store a role, with the fix.
    const off = await call("PUT", "/aws-role", { roleArn });
    expect(off.status).toBe(409);
    expect(await off.text()).toContain("OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED=true");
    expect(
      ((await (await call("GET", "/aws-role")).json()) as { deploymentEnabled: boolean })
        .deploymentEnabled,
    ).toBe(false);

    // Removing and adding again issues a new external ID (rotation).
    expect((await call("DELETE", "/aws-role", undefined, target)).status).toBe(204);
    const recreated = (await (await call("PUT", "/aws-role", { roleArn }, target)).json()) as {
      awsRole: { externalId: string };
    };
    expect(recreated.awsRole.externalId).not.toBe(awsRole.externalId);

    // A web-identity role is changed only through its cloud identity: the
    // external-ID route would silently keep web identity.
    await upsertWorkspaceAwsRole(client.db, {
      accountId,
      workspaceId,
      roleArn,
      externalId: recreated.awsRole.externalId,
      region: "eu-north-1",
      durationSeconds: null,
      enabled: true,
      federation: "web_identity",
      createdBySubjectId: subjectId,
    });
    const legacy = await call("PUT", "/aws-role", { roleArn, region: "eu-west-1" }, target);
    expect(legacy.status).toBe(409);
    expect(await legacy.text()).toContain("/cloud-identities/aws");
    // The check is part of the write: a mode that changed after a caller read
    // it is never written over.
    const role = {
      accountId,
      workspaceId,
      roleArn,
      externalId: recreated.awsRole.externalId,
      region: null,
      durationSeconds: null,
      enabled: true,
      createdBySubjectId: subjectId,
    };
    await expect(
      upsertWorkspaceAwsRole(client.db, { ...role, onlyIfFederation: "external_id" }),
    ).rejects.toBeInstanceOf(WorkspaceAwsRoleFederationChangedError);
    expect(
      (await upsertWorkspaceAwsRole(client.db, { ...role, onlyIfFederation: "web_identity" })).row
        .federation,
    ).toBe("web_identity");
    await call("DELETE", "/aws-role", undefined, target);
  });

  test("cloud identities: admins save Azure, GCP and web-identity AWS; agents cannot", async () => {
    const empty = (await (await call("GET", "/cloud-identities")).json()) as Record<
      string,
      unknown
    >;
    expect(empty).toMatchObject({
      issuer: `http://127.0.0.1:3000/v1/organizations/${accountId}/identity`,
      jwksUri: `http://127.0.0.1:3000/v1/organizations/${accountId}/identity/jwks.json`,
      subject: `workspace:${workspaceId}`,
      awsExternalIdEnabled: false,
      aws: null,
      azure: null,
      gcp: null,
    });

    const tenantId = "11111111-2222-3333-4444-555555555555";
    // The first save creates the organization's signing key, which takes an
    // organization admin; a workspace admin's token alone gets the fix.
    const noKey = await call("PUT", "/cloud-identities/azure", { tenantId, clientId: CLIENT_ID });
    expect(noKey.status).toBe(409);
    expect(await noKey.text()).toContain("organization owner or admin");
    const key = generateOrganizationIdentityKey(settings);
    await shared!.admin`insert into organization_identity_issuers
      (account_id, key_id, algorithm, public_jwk, private_key_encrypted, created_by_subject_id)
      values (${accountId}::uuid, ${key.keyId}, ${key.algorithm},
        ${shared!.admin.json(key.publicJwk as never)}, ${key.privateKeyEncrypted}, ${subjectId})`;
    const azure = await call("PUT", "/cloud-identities/azure", { tenantId, clientId: CLIENT_ID });
    expect(azure.status).toBe(200);
    expect(azure.headers.get("cache-control")).toBe("private, no-store");
    const saved = (await azure.json()) as Record<string, any>;
    expect(saved.issuerReady).toBe(true);
    expect(saved.azure).toMatchObject({
      tenantId,
      clientId: CLIENT_ID,
      subscriptionId: null,
      enabled: true,
      audience: "api://AzureADTokenExchange",
    });

    const provider =
      "projects/123456789/locations/global/workloadIdentityPools/opengeni/providers/workspaces";
    const gcp = (await (
      await call("PUT", "/cloud-identities/gcp", {
        workloadIdentityProvider: provider,
        serviceAccountEmail: "opengeni-agent@proj.iam.gserviceaccount.com",
      })
    ).json()) as Record<string, any>;
    expect(gcp.gcp).toMatchObject({
      workloadIdentityProvider: provider,
      audience: `//iam.googleapis.com/${provider}`,
    });
    expect(gcp.azure.clientId).toBe(CLIENT_ID);

    // Web identity needs no deployment opt-in; the external ID still does.
    const roleArn = "arn:aws:iam::111122223333:role/opengeni-agent";
    const externalId = await call("PUT", "/cloud-identities/aws", { roleArn });
    expect(externalId.status).toBe(409);
    expect(await externalId.text()).toContain('"federation": "web_identity"');
    const aws = (await (
      await call("PUT", "/cloud-identities/aws", { roleArn, federation: "web_identity" })
    ).json()) as Record<string, any>;
    expect(aws.aws).toMatchObject({
      roleArn,
      federation: "web_identity",
      audience: "sts.amazonaws.com",
    });
    // The AWS role route keeps answering as before.
    expect(
      ((await (await call("GET", "/aws-role")).json()) as { awsRole: { roleArn: string } }).awsRole
        .roleArn,
    ).toBe(roleArn);

    // A save that leaves out `enabled` (or an AWS role's lifetime) keeps what
    // is saved: a form opened before someone paused it does not resume it.
    await call("PUT", "/cloud-identities/azure", { tenantId, clientId: CLIENT_ID, enabled: false });
    const edited = (await (
      await call("PUT", "/cloud-identities/azure", {
        tenantId,
        clientId: CLIENT_ID,
        subscriptionId: "22222222-2222-4222-8222-222222222222",
      })
    ).json()) as Record<string, any>;
    expect(edited.azure).toMatchObject({ enabled: false });
    await call("PUT", "/cloud-identities/aws", {
      roleArn,
      federation: "web_identity",
      durationSeconds: 7200,
      enabled: false,
    });
    const awsEdited = (await (
      await call("PUT", "/cloud-identities/aws", {
        roleArn,
        region: "eu-north-1",
        federation: "web_identity",
      })
    ).json()) as Record<string, any>;
    expect(awsEdited.aws).toMatchObject({ durationSeconds: 7200, enabled: false });
    const resumed = (await (
      await call("PUT", "/cloud-identities/azure", { tenantId, clientId: CLIENT_ID, enabled: true })
    ).json()) as Record<string, any>;
    expect(resumed.azure).toMatchObject({ enabled: true });

    // With expectedUpdatedAt a write applies only to that version, and never
    // creates an identity: Resume cannot undo another admin's change.
    const stale = edited.azure.updatedAt as string;
    const conflict = await call("PUT", "/cloud-identities/azure", {
      tenantId,
      clientId: CLIENT_ID,
      enabled: false,
      expectedUpdatedAt: stale,
    });
    expect(conflict.status).toBe(409);
    // A machine-readable reason, apart from other 409s (the issuer key).
    expect(
      ((await conflict.json()) as { error: { details?: { code?: string } } }).error.details?.code,
    ).toBe("cloud_identity_changed");
    const unchanged = (await (await call("GET", "/cloud-identities")).json()) as Record<
      string,
      any
    >;
    expect(unchanged.azure).toMatchObject({ enabled: true });
    const current = unchanged.azure.updatedAt as string;
    const paused = await call("PUT", "/cloud-identities/azure", {
      tenantId,
      clientId: CLIENT_ID,
      enabled: false,
      expectedUpdatedAt: current,
    });
    expect(paused.status).toBe(200);
    expect(((await paused.json()) as Record<string, any>).azure).toMatchObject({ enabled: false });
    const awsNow = (await (await call("GET", "/cloud-identities")).json()) as Record<string, any>;
    expect(
      (
        await call("PUT", "/cloud-identities/aws", {
          roleArn,
          federation: "web_identity",
          enabled: true,
          expectedUpdatedAt: awsNow.aws.updatedAt,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call("PUT", "/cloud-identities/gcp", {
          workloadIdentityProvider: provider,
          expectedUpdatedAt: current,
        })
      ).status,
    ).toBe(409);

    // Values that would change a URL or are not identifiers are refused.
    for (const [cloud, body] of [
      ["azure", { tenantId: "evil.example/../x", clientId: CLIENT_ID }],
      ["gcp", { workloadIdentityProvider: "projects/x/../../evil" }],
      ["gcp", { workloadIdentityProvider: provider, serviceAccountEmail: "not-an-email" }],
    ] as const) {
      expect((await call("PUT", `/cloud-identities/${cloud}`, body)).status).toBe(400);
    }
    expect((await call("PUT", "/cloud-identities/oracle", { x: 1 })).status).toBe(404);
    expect(
      (
        await call(
          "PUT",
          "/cloud-identities/azure",
          { tenantId, clientId: "11111111-0000-0000-0000-000000000000" },
          { kind: "agent_attempt" },
        )
      ).status,
    ).toBe(403);
    expect((await call("GET", "/cloud-identities", undefined, { admin: false })).status).toBe(403);
    expect(
      (await call("POST", "/cloud-identities/azure/verify", undefined, { kind: "agent_attempt" }))
        .status,
    ).toBe(403);

    // A removal with expectedUpdatedAt removes only that version: a stale
    // page never removes the identity that replaced it.
    const beforeRemove = (await (await call("GET", "/cloud-identities")).json()) as Record<
      string,
      any
    >;
    for (const cloud of ["aws", "azure"] as const) {
      expect(
        (await call("DELETE", `/cloud-identities/${cloud}`, { expectedUpdatedAt: stale })).status,
      ).toBe(409);
    }
    expect((await call("DELETE", "/cloud-identities/azure", { unknown: true })).status).toBe(400);
    const stillThere = (await (await call("GET", "/cloud-identities")).json()) as Record<
      string,
      any
    >;
    expect(stillThere.azure).not.toBeNull();
    expect(stillThere.aws).not.toBeNull();
    expect(
      (
        await call("DELETE", "/cloud-identities/azure", {
          expectedUpdatedAt: beforeRemove.azure.updatedAt,
        })
      ).status,
    ).toBe(204);
    // Once removed, the same version can't be removed again.
    expect(
      (
        await call("DELETE", "/cloud-identities/azure", {
          expectedUpdatedAt: beforeRemove.azure.updatedAt,
        })
      ).status,
    ).toBe(409);

    // expectedUpdatedAt null creates only: a setup form never replaces an
    // identity another admin set up meanwhile.
    expect(
      (
        await call("PUT", "/cloud-identities/aws", {
          roleArn: "arn:aws:iam::111122223333:role/other",
          federation: "web_identity",
          expectedUpdatedAt: null,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call("PUT", "/cloud-identities/gcp", {
          workloadIdentityProvider: provider,
          expectedUpdatedAt: null,
        })
      ).status,
    ).toBe(409);
    const notReplaced = (await (await call("GET", "/cloud-identities")).json()) as Record<
      string,
      any
    >;
    expect(notReplaced.aws.roleArn).toBe(roleArn);

    for (const cloud of ["aws", "azure", "gcp"]) {
      expect((await call("DELETE", `/cloud-identities/${cloud}`)).status).toBe(204);
    }
    const created = await call("PUT", "/cloud-identities/gcp", {
      workloadIdentityProvider: provider,
      expectedUpdatedAt: null,
    });
    expect(created.status).toBe(200);
    expect(((await created.json()) as Record<string, any>).gcp).toMatchObject({
      workloadIdentityProvider: provider,
    });
    expect((await call("DELETE", "/cloud-identities/gcp")).status).toBe(204);
    expect((await call("POST", "/cloud-identities/gcp/verify")).status).toBe(404);
    expect(await (await call("GET", "/cloud-identities")).json()).toMatchObject({
      aws: null,
      azure: null,
      gcp: null,
    });
  });

  test("cloud identities need the deployment's public URL", async () => {
    const noUrl = new Hono();
    registerWorkspaceIntegrationRoutes(noUrl, {
      db: client.db,
      settings: { ...settings, publicBaseUrl: undefined },
    } as unknown as ApiRouteDeps);
    const response = await call(
      "PUT",
      "/cloud-identities/azure",
      { tenantId: "contoso.onmicrosoft.com", clientId: CLIENT_ID },
      { target: noUrl },
    );
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("OPENGENI_PUBLIC_BASE_URL");
  });

  test("an organization's cloud store pins its home workspace identity to organization admins", async () => {
    const tenantId = "11111111-2222-3333-4444-555555555555";
    const key = generateOrganizationIdentityKey(settings);
    await shared!.admin`insert into organization_identity_issuers
      (account_id, key_id, algorithm, public_jwk, private_key_encrypted, created_by_subject_id)
      values (${accountId}::uuid, ${key.keyId}, ${key.algorithm},
        ${shared!.admin.json(key.publicJwk as never)}, ${key.privateKeyEncrypted}, ${subjectId})
      on conflict do nothing`;
    // A workspace store leaves the identity to workspace admins.
    const connection = async (ownership: "workspace" | "organization") =>
      await createConnection(client.db, {
        accountId,
        workspaceId,
        subjectId: null,
        providerDomain: "vault:azurekeyvault",
        kind: "api_key",
        credentialEncrypted: encryptEnvironmentValue(
          Buffer.from(settings.environmentsEncryptionKey!, "base64"),
          JSON.stringify({ provider: "azurekeyvault", vaults: ["contoso-kv"] }),
        ),
        grantedScopes: [],
        expiresAt: null,
        metadata: {
          credentialRole: "external_vault_provider",
          vaultProvider: {
            provider: "azurekeyvault",
            version: 1,
            verificationStatus: "ready",
            ownership,
          },
        },
        createdBySubjectId: subjectId,
      });
    const workspaceStore = await connection("workspace");
    const body = { tenantId, clientId: CLIENT_ID };
    expect((await call("PUT", "/cloud-identities/azure", body)).status).toBe(200);
    await shared!.admin`delete from connections where id = ${workspaceStore.id}::uuid`;

    const organizationStore = await connection("organization");
    const refused = await call("PUT", "/cloud-identities/azure", body);
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain(
      "An organization Azure Key Vault connection reads with this workspace's Azure identity",
    );
    expect((await call("DELETE", "/cloud-identities/azure")).status).toBe(403);
    // Other clouds are not pinned by an Azure store.
    expect((await call("DELETE", "/cloud-identities/gcp")).status).toBe(204);
    await shared!.admin`delete from connections where id = ${organizationStore.id}::uuid`;
    expect((await call("DELETE", "/cloud-identities/azure")).status).toBe(204);
  });

  test("a cloud identity body names the shape of the cloud in the path", async () => {
    const response = await call("PUT", "/cloud-identities/azure", {
      tenantId: "contoso.onmicrosoft.com",
      clientId: "not-a-guid",
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Use the application (client) ID");
    const crossed = await call("PUT", "/cloud-identities/azure", {
      roleArn: "arn:aws:iam::111122223333:role/opengeni-agent",
    });
    expect(crossed.status).toBe(400);
  });

  test("more than one identity per cloud: named, one default, legacy routes act on the default", async () => {
    const tenantId = "11111111-2222-3333-4444-555555555555";
    const ADMIN_CLIENT = "33333333-4444-5555-6666-777777777777";
    const key = generateOrganizationIdentityKey(settings);
    await shared!.admin`insert into organization_identity_issuers
      (account_id, key_id, algorithm, public_jwk, private_key_encrypted, created_by_subject_id)
      values (${accountId}::uuid, ${key.keyId}, ${key.algorithm},
        ${shared!.admin.json(key.publicJwk as never)}, ${key.privateKeyEncrypted}, ${subjectId})
      on conflict do nothing`;
    await call("DELETE", "/cloud-identities/azure");
    // The existing single identity, saved the way it always was.
    const unnamed = await call("PUT", "/cloud-identities/azure", { tenantId, clientId: CLIENT_ID });
    expect(unnamed.status).toBe(200);
    // Unnamed: it shows as the cloud's name, and says it has none.
    expect(
      ((await unnamed.json()) as Record<string, any>).identities.find(
        (identity: any) => identity.cloud === "azure",
      ),
    ).toMatchObject({ name: "Azure", named: false });
    // A first setup can name it; only while the cloud has none (409 after).
    const named = (await (
      await call("PUT", "/cloud-identities/azure", {
        tenantId,
        clientId: CLIENT_ID,
        name: "Azure read-only",
      })
    ).json()) as Record<string, any>;
    expect(named.identities.find((identity: any) => identity.cloud === "azure").name).toBe(
      "Azure read-only",
    );
    expect(named.identities.find((identity: any) => identity.cloud === "azure").named).toBe(true);
    expect(
      (
        await call("PUT", "/cloud-identities/azure", {
          tenantId,
          clientId: ADMIN_CLIENT,
          expectedUpdatedAt: null,
        })
      ).status,
    ).toBe(409);

    // While the one-identity-per-cloud index remains (until the next
    // release), a second identity is refused with a clear reason.
    const early = await call("POST", "/cloud-identities/azure", {
      name: "Azure admin",
      tenantId,
      clientId: ADMIN_CLIENT,
    });
    expect(early.status).toBe(409);
    expect(await early.text()).toContain("after the next Opengeni update");
    await shared!.admin`drop index if exists workspace_cloud_identities_workspace_cloud_uq`;

    expect(
      (
        await call(
          "POST",
          "/cloud-identities/azure",
          { name: "Azure admin", tenantId, clientId: ADMIN_CLIENT },
          { kind: "agent_attempt" },
        )
      ).status,
    ).toBe(403);
    const created = await call("POST", "/cloud-identities/azure", {
      name: "Azure admin",
      tenantId,
      clientId: ADMIN_CLIENT,
    });
    expect(created.status).toBe(201);
    const afterCreate = (await created.json()) as Record<string, any>;
    const adminId = afterCreate.identityId as string;
    // Legacy callers keep reading the default; the list has both, default first.
    expect(afterCreate.azure.clientId).toBe(CLIENT_ID);
    const azureIdentities = afterCreate.identities.filter(
      (identity: { cloud: string }) => identity.cloud === "azure",
    );
    expect(azureIdentities.map((identity: any) => [identity.clientId, identity.default])).toEqual([
      [CLIENT_ID, true],
      [ADMIN_CLIENT, false],
    ]);
    expect(azureIdentities[1].name).toBe("Azure admin");
    const defaultId = azureIdentities[0].id as string;
    // Two identities of a cloud never show as the same name.
    const sameName = await call("POST", "/cloud-identities/azure", {
      name: "azure admin",
      tenantId,
      clientId: ADMIN_CLIENT,
    });
    expect(sameName.status).toBe(409);
    // A first setup adds the identity only while the cloud has none.
    const notFirst = await call("POST", "/cloud-identities/azure", {
      name: "Azure other",
      tenantId,
      clientId: ADMIN_CLIENT,
      expectedUpdatedAt: null,
    });
    expect(notFirst.status).toBe(409);
    expect(
      ((await notFirst.json()) as { error: { details?: { code?: string } } }).error.details?.code,
    ).toBe("cloud_identity_changed");
    await call("DELETE", "/cloud-identities/gcp");
    const firstGcp = await call("POST", "/cloud-identities/gcp", {
      workloadIdentityProvider:
        "projects/123456789012/locations/global/workloadIdentityPools/opengeni/providers/opengeni",
      expectedUpdatedAt: null,
    });
    expect(firstGcp.status).toBe(201);
    const firstGcpBody = (await firstGcp.json()) as Record<string, any>;
    expect(
      firstGcpBody.identities.find((identity: any) => identity.id === firstGcpBody.identityId),
    ).toMatchObject({ cloud: "gcp", default: true });
    expect((await call("DELETE", "/cloud-identities/gcp")).status).toBe(204);
    // No identity takes the label of Can use's default choice.
    const reserved = await call("POST", "/cloud-identities/azure", {
      name: "Workspace  default",
      tenantId,
      clientId: ADMIN_CLIENT,
    });
    expect(reserved.status).toBe(400);
    expect(await reserved.text()).toContain("is taken by the default choice");
    expect(await sameName.text()).toContain("Another Azure identity is already called azure admin");

    // The legacy save still changes the default only.
    const legacy = (await (
      await call("PUT", "/cloud-identities/azure", {
        tenantId,
        clientId: CLIENT_ID,
        subscriptionId: "44444444-5555-6666-7777-888888888888",
      })
    ).json()) as Record<string, any>;
    expect(legacy.azure.subscriptionId).toBe("44444444-5555-6666-7777-888888888888");
    expect(
      legacy.identities.find((identity: any) => identity.id === adminId).subscriptionId,
    ).toBeNull();

    // Rename and make the second the default.
    const changed = await call("PUT", `/cloud-identities/azure/${adminId}`, {
      name: "Azure admin (prod)",
      default: true,
    });
    expect(changed.status).toBe(200);
    const afterChange = (await changed.json()) as Record<string, any>;
    expect(afterChange.azure.clientId).toBe(ADMIN_CLIENT);
    expect(afterChange.azure.tenantId).toBe(tenantId);
    expect(afterChange.identities.find((identity: any) => identity.id === adminId).name).toBe(
      "Azure admin (prod)",
    );

    // The default can't go while the cloud has another identity.
    const refused = await call("DELETE", `/cloud-identities/azure/${adminId}`);
    expect(refused.status).toBe(409);
    expect((await call("DELETE", `/cloud-identities/azure/${crypto.randomUUID()}`)).status).toBe(
      204,
    );
    expect(
      (await call("PUT", `/cloud-identities/azure/${crypto.randomUUID()}`, { name: "x" })).status,
    ).toBe(404);
    expect((await call("PUT", `/cloud-identities/azure/not-a-uuid`, { name: "x" })).status).toBe(
      404,
    );
    expect((await call("DELETE", `/cloud-identities/azure/${defaultId}`)).status).toBe(204);
    // A versioned save of an identity someone just removed changed meanwhile.
    const gone = await call("PUT", `/cloud-identities/azure/${defaultId}`, {
      name: "x",
      expectedUpdatedAt: new Date().toISOString(),
    });
    expect(gone.status).toBe(409);
    expect(
      ((await gone.json()) as { error: { details?: { code?: string } } }).error.details?.code,
    ).toBe("cloud_identity_changed");
    const left = (await (await call("GET", "/cloud-identities")).json()) as Record<string, any>;
    expect(left.azure.clientId).toBe(ADMIN_CLIENT);
    expect(left.identities.filter((identity: any) => identity.cloud === "azure")).toHaveLength(1);
    expect((await call("DELETE", "/cloud-identities/azure")).status).toBe(204);
  });

  test("lists only allowlisted sandbox images", async () => {
    const response = await call("GET", "/sandbox-images", undefined, { admin: false });
    expect(await response.json()).toEqual({
      images: ["ghcr.io/acme/sandbox@sha256:abc", "ghcr.io/acme/other:1"],
      selected: null,
    });
  });

  test("delivers a signed thin event and retries a failing endpoint", async () => {
    const received: Array<{ body: string; headers: Headers }> = [];
    let failNext = true;
    const receiver = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const body = await request.text();
        const path = new URL(request.url).pathname;
        if (path === "/flaky" && failNext) {
          failNext = false;
          return new Response("try later", { status: 503 });
        }
        received.push({ body, headers: request.headers });
        return new Response(null, { status: 204 });
      },
    });
    try {
      const base = `http://127.0.0.1:${receiver.port}`;
      const created = await call("POST", "/webhooks", {
        url: `${base}/ok`,
        eventTypes: ["session.status.changed"],
        description: "status updates",
      });
      expect(created.status).toBe(201);
      const { webhook, secret } = await created.json();
      expect(secret).toMatch(/^whsec_/);
      const flakyResponse = await call("POST", "/webhooks", {
        url: `${base}/flaky`,
        eventTypes: ["session.status.changed"],
      });
      const flaky = (await flakyResponse.json()).webhook;
      const listed = await (await call("GET", "/webhooks")).json();
      const fetched = await call("GET", `/webhooks/${webhook.id}`);
      expect(fetched.status).toBe(200);
      expect((await fetched.json()).id).toBe(webhook.id);
      expect(fetched.headers.get("cache-control")).toBe("private, no-store");
      expect((await call("GET", `/webhooks/${crypto.randomUUID()}`)).status).toBe(404);
      expect(listed.webhooks.map((entry: { id: string }) => entry.id)).toEqual([
        webhook.id,
        flaky.id,
      ]);
      expect(JSON.stringify(listed)).not.toContain("whsec_");
      const rotated = await call("POST", `/webhooks/${webhook.id}/rotate-secret`);
      expect(rotated.status).toBe(200);
      const newSecret = (await rotated.json()).secret;
      expect(newSecret).not.toBe(secret);

      const [event] = await appendSessionEvents(client.db, workspaceId, sessionId, [
        { type: "session.status.changed", payload: { status: "idle", reason: "done" } },
      ]);
      const result = await drainWorkspaceWebhookDeliveries({ db: client.db, settings });
      expect(result.claimed).toBeGreaterThanOrEqual(2);

      const delivered = received.find(
        (entry) => entry.headers.get("opengeni-event-id") === event!.id,
      );
      expect(delivered).toBeDefined();
      const verified = await verifyWebhookEvent({
        body: delivered!.body,
        headers: delivered!.headers,
        secret: newSecret,
      });
      expect(verified.event).toMatchObject({
        id: event!.id,
        type: "session.status.changed",
        lane: "workspace",
        workspaceId,
        sessionId,
        data: { status: "idle", reason: "done" },
      });
      await expect(
        verifyWebhookEvent({
          body: delivered!.body,
          headers: delivered!.headers,
          secret,
        }),
      ).rejects.toThrow("signature verification failed");

      const okDeliveries = await (await call("GET", `/webhooks/${webhook.id}/deliveries`)).json();
      expect(okDeliveries.deliveries[0]).toMatchObject({ status: "delivered", lastStatus: 204 });
      const flakyDeliveries = await (await call("GET", `/webhooks/${flaky.id}/deliveries`)).json();
      expect(flakyDeliveries.deliveries[0]).toMatchObject({
        status: "pending",
        attempts: 1,
        lastStatus: 503,
        lastError: "HTTP 503",
      });
      await shared!.admin`update workspace_webhook_deliveries set next_attempt_at = now()
        where webhook_id = ${flaky.id}`;
      await drainWorkspaceWebhookDeliveries({ db: client.db, settings });
      const retried = await (await call("GET", `/webhooks/${flaky.id}/deliveries`)).json();
      expect(retried.deliveries[0]).toMatchObject({ status: "delivered", attempts: 2 });

      const redelivered = await call(
        "POST",
        `/webhooks/${flaky.id}/deliveries/${retried.deliveries[0].id}/redeliver`,
      );
      expect(await redelivered.json()).toMatchObject({ status: "pending", attempts: 0 });

      const patched = await call("PATCH", `/webhooks/${flaky.id}`, { enabled: false });
      expect(await patched.json()).toMatchObject({ enabled: false });
      expect((await call("DELETE", `/webhooks/${flaky.id}`)).status).toBe(204);
      expect((await call("DELETE", `/webhooks/${flaky.id}`)).status).toBe(404);
    } finally {
      receiver.stop(true);
    }
  });

  test("Send test event and Test connection reach the endpoint now and never echo credentials", async () => {
    const received: Array<{ path: string; body: string; headers: Headers }> = [];
    const receiver = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const body = await request.text();
        const path = new URL(request.url).pathname;
        received.push({ path, body, headers: request.headers });
        if (path === "/refuses") return new Response("bad signature", { status: 401 });
        if (path === "/credentials") {
          return Response.json({
            status: "ok",
            environment: { SECRET_TOKEN: "value-that-must-not-leak" },
            git: [{ host: "GitHub.com", password: "ghs_must_not_leak" }],
          });
        }
        return new Response(null, { status: 204 });
      },
    });
    try {
      const base = `http://127.0.0.1:${receiver.port}`;
      const created = await (
        await call("POST", "/webhooks", { url: `${base}/hook`, eventTypes: ["turn.completed"] })
      ).json();
      const tested = await call("POST", `/webhooks/${created.webhook.id}/test`);
      expect(tested.status).toBe(200);
      expect(tested.headers.get("cache-control")).toBe("private, no-store");
      const { result } = await tested.json();
      expect(result).toMatchObject({ ok: true, status: 204, error: null, credentials: null });
      const delivered = received.find((entry) => entry.path === "/hook")!;
      const verified = await verifyWebhookEvent({
        body: delivered.body,
        headers: delivered.headers,
        secret: created.secret,
      });
      expect(verified.event).toMatchObject({
        type: "webhook.test",
        workspaceId,
        sessionId: null,
        data: { webhookId: created.webhook.id },
      });
      expect(delivered.headers.get("opengeni-event-id")).toBe(verified.event.id);
      expect(result.request).toBe(delivered.body);
      // Nothing is queued: a test is not a delivery.
      const deliveries = await (
        await call("GET", `/webhooks/${created.webhook.id}/deliveries`)
      ).json();
      expect(deliveries.deliveries).toEqual([]);

      const refusing = await (
        await call("POST", "/webhooks", { url: `${base}/refuses`, eventTypes: ["turn.failed"] })
      ).json();
      const refused = (await (await call("POST", `/webhooks/${refusing.webhook.id}/test`)).json())
        .result;
      expect(refused).toMatchObject({ ok: false, status: 401, responseBody: "bad signature" });
      expect(refused.error).toContain("signing secret");

      await call("DELETE", "/credential-provider");
      const provider = await (
        await call("PUT", "/credential-provider", { url: `${base}/credentials` })
      ).json();
      const providerTest = await call("POST", "/credential-provider/test");
      expect(providerTest.status).toBe(200);
      const providerText = await providerTest.text();
      expect(providerText).not.toContain("value-that-must-not-leak");
      expect(providerText).not.toContain("ghs_must_not_leak");
      const providerResult = JSON.parse(providerText);
      expect(providerResult).toMatchObject({
        lane: "workspace",
        url: `${base}/credentials`,
        result: {
          ok: true,
          status: 200,
          responseBody: null,
          credentials: {
            status: "ok",
            environment: ["SECRET_TOKEN"],
            git: ["github.com"],
            files: [],
            mcp: [],
          },
        },
      });
      const sent = received.find((entry) => entry.path === "/credentials")!;
      const request = await verifyCredentialProviderRequest({
        body: sent.body,
        headers: sent.headers,
        secret: provider.secret,
      });
      expect(request).toMatchObject({
        type: "credentials.request",
        purpose: "test",
        workspaceId,
        accountId,
        sessionId: "00000000-0000-0000-0000-000000000000",
        turnId: "00000000-0000-0000-0000-000000000000",
        initiatingHumanSubjectId: subjectId,
      });

      // A paused provider is still testable, so it can be checked before resuming.
      await call("PUT", "/credential-provider", { url: `${base}/credentials`, enabled: false });
      expect((await (await call("POST", "/credential-provider/test")).json()).result.ok).toBe(true);

      await call("PUT", "/credential-provider", { url: "http://127.0.0.1:1/credentials" });
      const unreachable = (await (await call("POST", "/credential-provider/test")).json()).result;
      expect(unreachable).toMatchObject({ ok: false, status: null });
      expect(unreachable.error).toContain("refused");

      for (const path of ["/credential-provider/test", `/webhooks/${created.webhook.id}/test`]) {
        expect((await call("POST", path, undefined, { kind: "agent_attempt" })).status).toBe(403);
        expect((await call("POST", path, undefined, { admin: false })).status).toBe(403);
      }
      await call("DELETE", "/credential-provider");
      expect((await call("POST", "/credential-provider/test")).status).toBe(404);
      await call("DELETE", `/webhooks/${created.webhook.id}`);
      await call("DELETE", `/webhooks/${refusing.webhook.id}`);
    } finally {
      receiver.stop(true);
    }
  });

  test("shows the organization registrations that reach this workspace, never secrets", async () => {
    const key = Buffer.from(settings.environmentsEncryptionKey!, "base64");
    expect((await (await call("GET", "/inherited-integrations")).json()).credentialProvider).toBe(
      null,
    );
    await upsertOrganizationCredentialProvider(client.db, {
      accountId,
      url: "https://org.example/credentials",
      enabled: true,
      timeoutMs: 5000,
      workspaceFilter: { externalSource: "test" },
      createdBySubjectId: subjectId,
      secretEncrypted: encryptEnvironmentValue(key, "ogcp_org_secret"),
    });
    const matching = await createOrganizationWebhook(client.db, {
      accountId,
      url: "https://org.example/events",
      secretEncrypted: encryptEnvironmentValue(key, "whsec_org_secret"),
      eventTypes: ["turn.completed"],
      enabled: true,
      description: null,
      workspaceFilter: null,
      createdBySubjectId: subjectId,
    });
    await createOrganizationWebhook(client.db, {
      accountId,
      url: "https://other.example/events",
      secretEncrypted: encryptEnvironmentValue(key, "whsec_other_secret"),
      eventTypes: ["turn.completed"],
      enabled: true,
      description: null,
      workspaceFilter: { externalSource: "another-product" },
      createdBySubjectId: subjectId,
    });
    try {
      const response = await call("GET", "/inherited-integrations");
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain("_secret");
      expect(JSON.parse(text)).toEqual({
        credentialProvider: {
          url: "https://org.example/credentials",
          timeoutMs: 5000,
          updatedAt: expect.any(String),
        },
        webhooks: [
          {
            id: matching.id,
            url: "https://org.example/events",
            eventTypes: ["turn.completed"],
            description: null,
          },
        ],
      });
      expect(
        (await call("GET", "/inherited-integrations", undefined, { kind: "agent_attempt" })).status,
      ).toBe(403);
    } finally {
      await deleteOrganizationCredentialProvider(client.db, { accountId });
      await shared!.admin`delete from organization_webhooks where account_id = ${accountId}`;
    }
  });

  test("the organization provider reaches Personal workspaces only with its Personal switch", async () => {
    const key = Buffer.from(settings.environmentsEncryptionKey!, "base64");
    const memberSubjectId = `user:personal-${crypto.randomUUID()}`;
    const personalWorkspaceId = crypto.randomUUID();
    await shared!.admin`
      insert into workspaces (id, account_id, name)
      values (${personalWorkspaceId}, ${accountId}, 'Personal')`;
    await shared!.admin`
      insert into workspace_inference_controls (workspace_id, account_id)
      values (${personalWorkspaceId}, ${accountId})`;
    await shared!.admin`
      insert into organization_memberships (
        account_id, subject_id, role, status, personal_workspace_id, authorization_revision
      ) values (${accountId}, ${memberSubjectId}, 'member', 'active', ${personalWorkspaceId}, 1)`;
    const personal = { accountId, workspaceId: personalWorkspaceId };
    const owner = { workspaceId: personalWorkspaceId, subjectId: memberSubjectId };
    const configure = async (allowPersonalWorkspaces: boolean | undefined) =>
      await upsertOrganizationCredentialProvider(client.db, {
        accountId,
        url: "https://org.example/credentials",
        enabled: true,
        timeoutMs: 5000,
        // The filter picks shared workspaces only; it never excludes Personal ones.
        workspaceFilter: { externalSource: "test" },
        ...(allowPersonalWorkspaces === undefined ? {} : { allowPersonalWorkspaces }),
        createdBySubjectId: subjectId,
        secretEncrypted: encryptEnvironmentValue(key, "ogcp_org_secret"),
      });
    await createOrganizationWebhook(client.db, {
      accountId,
      url: "https://org.example/events",
      secretEncrypted: encryptEnvironmentValue(key, "whsec_org_secret"),
      eventTypes: ["turn.completed"],
      enabled: true,
      description: null,
      workspaceFilter: null,
      createdBySubjectId: subjectId,
    });
    try {
      expect((await configure(undefined)).allowPersonalWorkspaces).toBe(false);
      expect(await resolveWorkspaceCredentialProvider(client.db, personal)).toBeNull();
      expect(
        await (await call("GET", "/inherited-integrations", undefined, {}, owner)).json(),
      ).toEqual({ credentialProvider: null, webhooks: [] });

      await configure(true);
      expect(await resolveWorkspaceCredentialProvider(client.db, personal)).toMatchObject({
        accountId,
        url: "https://org.example/credentials",
      });
      expect(
        await resolveWorkspaceCredentialProvider(client.db, { accountId, workspaceId }),
      ).toMatchObject({ accountId, url: "https://org.example/credentials" });
      // The provider shows in the Personal workspace; organization webhooks never do.
      expect(
        await (await call("GET", "/inherited-integrations", undefined, {}, owner)).json(),
      ).toEqual({
        credentialProvider: {
          url: "https://org.example/credentials",
          timeoutMs: 5000,
          updatedAt: expect.any(String),
        },
        webhooks: [],
      });

      // The member's own provider still wins in their Personal workspace.
      const own = await call(
        "PUT",
        "/credential-provider",
        { url: "https://own.example/credentials" },
        {},
        owner,
      );
      expect(own.status).toBe(201);
      expect(await resolveWorkspaceCredentialProvider(client.db, personal)).toMatchObject({
        workspaceId: personalWorkspaceId,
        url: "https://own.example/credentials",
      });
      await call("DELETE", "/credential-provider", undefined, {}, owner);

      // A write that leaves the switch out turns it off again.
      await configure(undefined);
      expect(await resolveWorkspaceCredentialProvider(client.db, personal)).toBeNull();
    } finally {
      await deleteOrganizationCredentialProvider(client.db, { accountId });
      await shared!.admin`delete from organization_webhooks where account_id = ${accountId}`;
    }
  });

  test("the organization provider and webhooks work only in the shared workspaces it picks", async () => {
    const key = Buffer.from(settings.environmentsEncryptionKey!, "base64");
    const otherWorkspaceId = crypto.randomUUID();
    await shared!.admin`
      insert into workspaces (id, account_id, name)
      values (${otherWorkspaceId}, ${accountId}, 'Other team')`;
    await shared!.admin`
      insert into workspace_inference_controls (workspace_id, account_id)
      values (${otherWorkspaceId}, ${accountId})`;
    const here = { accountId, workspaceId };
    const other = { accountId, workspaceId: otherWorkspaceId };
    const configure = async (allowedWorkspaceIds: string[] | null | undefined) =>
      await upsertOrganizationCredentialProvider(client.db, {
        accountId,
        url: "https://org.example/credentials",
        enabled: true,
        timeoutMs: 5000,
        workspaceFilter: null,
        ...(allowedWorkspaceIds === undefined ? {} : { allowedWorkspaceIds }),
        createdBySubjectId: subjectId,
        secretEncrypted: encryptEnvironmentValue(key, "ogcp_org_secret"),
      });
    const deliveriesFor = async (eventId: string) =>
      await shared!.admin<{ webhook_id: string }[]>`
        select webhook_id from organization_webhook_deliveries where event_id = ${eventId}`;
    try {
      expect((await configure([otherWorkspaceId])).allowedWorkspaceIds).toEqual([otherWorkspaceId]);
      expect(await resolveWorkspaceCredentialProvider(client.db, here)).toBeNull();
      expect(await resolveWorkspaceCredentialProvider(client.db, other)).toMatchObject({
        url: "https://org.example/credentials",
      });
      expect((await (await call("GET", "/inherited-integrations")).json()).credentialProvider).toBe(
        null,
      );

      // A write that leaves the list out keeps it, so an older client never widens it.
      expect((await configure(undefined)).allowedWorkspaceIds).toEqual([otherWorkspaceId]);
      expect(await resolveWorkspaceCredentialProvider(client.db, here)).toBeNull();
      // null is every shared workspace again.
      expect((await configure(null)).allowedWorkspaceIds).toBeNull();
      expect(await resolveWorkspaceCredentialProvider(client.db, here)).toMatchObject({
        url: "https://org.example/credentials",
      });

      // Only the organization's shared workspaces can be picked, deduplicated and sorted.
      await expect(configure([crypto.randomUUID()])).rejects.toBeInstanceOf(
        OrganizationIntegrationWorkspaceError,
      );
      const both = [workspaceId, otherWorkspaceId].sort();
      expect(
        (await configure([otherWorkspaceId, workspaceId, otherWorkspaceId])).allowedWorkspaceIds,
      ).toEqual(both);

      const webhook = await createOrganizationWebhook(client.db, {
        accountId,
        url: "https://org.example/events",
        secretEncrypted: encryptEnvironmentValue(key, "whsec_org_secret"),
        eventTypes: ["session.status.changed"],
        enabled: true,
        description: null,
        workspaceFilter: null,
        allowedWorkspaceIds: [otherWorkspaceId],
        createdBySubjectId: subjectId,
      });
      expect(webhook.allowedWorkspaceIds).toEqual([otherWorkspaceId]);
      expect((await (await call("GET", "/inherited-integrations")).json()).webhooks).toEqual([]);
      const [skipped] = await appendSessionEvents(client.db, workspaceId, sessionId, [
        { type: "session.status.changed", payload: { status: "idle", reason: "done" } },
      ]);
      expect(await deliveriesFor(skipped!.id)).toEqual([]);

      await updateOrganizationWebhook(client.db, {
        accountId,
        webhookId: webhook.id,
        allowedWorkspaceIds: [workspaceId],
      });
      expect(
        (await (await call("GET", "/inherited-integrations")).json()).webhooks.map(
          (entry: { id: string }) => entry.id,
        ),
      ).toEqual([webhook.id]);
      const [sent] = await appendSessionEvents(client.db, workspaceId, sessionId, [
        { type: "session.status.changed", payload: { status: "running", reason: "again" } },
      ]);
      expect(await deliveriesFor(sent!.id)).toEqual([{ webhook_id: webhook.id }]);
      // Updating something else keeps the list.
      expect(
        (await updateOrganizationWebhook(client.db, {
          accountId,
          webhookId: webhook.id,
          description: "Events",
        }))!.allowedWorkspaceIds,
      ).toEqual([workspaceId]);
    } finally {
      await deleteOrganizationCredentialProvider(client.db, { accountId });
      await shared!
        .admin`delete from organization_webhook_deliveries where account_id = ${accountId}`;
      await shared!.admin`delete from organization_webhooks where account_id = ${accountId}`;
    }
  });
});
