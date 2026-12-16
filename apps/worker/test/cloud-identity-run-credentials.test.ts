import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { RunCredentialsRequest } from "@opengeni/contracts";
import { workspaceCloudSecretStoreSender } from "@opengeni/core";
import {
  bootstrapWorkspace,
  createDb,
  deleteWorkspaceAwsRole,
  deleteWorkspaceCloudIdentity,
  generateOrganizationIdentityKey,
  updateWorkspaceCloudIdentity,
  upsertWorkspaceAwsRole,
  upsertWorkspaceCloudIdentity,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { VaultProviderError } from "@opengeni/vaults";
import { workspaceAwsRoleResolver } from "../src/activities/aws-role-run-credentials";
import {
  workspaceCloudIdentityResolvers,
  cloudIdentityBinding,
} from "../src/activities/cloud-identity-run-credentials";

setDefaultTimeout(60_000);

const PROVIDER =
  "projects/123456789/locations/global/workloadIdentityPools/opengeni/providers/workspaces";
const TENANT = "11111111-2222-3333-4444-555555555555";
const settings = testSettings({
  publicBaseUrl: "https://opengeni.example",
  environmentsEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
});

let shared: SharedTestDatabase | null = null;
let client: DbClient;
let workspaceA: { accountId: string; workspaceId: string };
let workspaceB: { accountId: string; workspaceId: string };

async function workspace(name: string) {
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: name,
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: name,
    subjectId: "user:owner",
  });
  const grant = access.workspaceGrants[0]!;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  const key = generateOrganizationIdentityKey(settings);
  await shared!.admin`insert into organization_identity_issuers
    (account_id, key_id, algorithm, public_jwk, private_key_encrypted, created_by_subject_id)
    values (${scope.accountId}::uuid, ${key.keyId}, ${key.algorithm},
      ${shared!.admin.json(key.publicJwk as never)}, ${key.privateKeyEncrypted}, 'user:owner')`;
  return scope;
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("cloud-identity-run-credentials");
  if (!shared) throw new Error("Real PostgreSQL is required");
  client = createDb(shared.appUrl);
  workspaceA = await workspace("Cloud A");
  workspaceB = await workspace("Cloud B");
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

function claims(jwt: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
}

type Seen = { url: string; body: string; headers: Record<string, string> };

/** Mocked Entra / Google token endpoints that enforce the federated trust. */
function clouds(trust: { subject: string; deny?: () => boolean }) {
  const seen: Seen[] = [];
  let issued = 0;
  const fetch = (async (url: URL | string, init?: RequestInit) => {
    const body = String(init!.body);
    seen.push({ url: String(url), body, headers: init!.headers as Record<string, string> });
    if (String(url).startsWith("https://login.microsoftonline.com/")) {
      const assertion = new URLSearchParams(body).get("client_assertion")!;
      const token = claims(assertion);
      if (
        trust.deny?.() ||
        token.sub !== trust.subject ||
        token.aud !== "api://AzureADTokenExchange"
      ) {
        return Response.json(
          {
            error: "invalid_client",
            error_description: `AADSTS700213: No matching federated identity record found for presented assertion subject '${String(token.sub)}'. Trace ID: x`,
          },
          { status: 400 },
        );
      }
      issued += 1;
      return Response.json({ access_token: `azure-${issued}`, expires_in: 3600 });
    }
    if (String(url) === "https://sts.googleapis.com/v1/token") {
      const request = JSON.parse(body) as Record<string, string>;
      const token = claims(request.subjectToken!);
      if (trust.deny?.() || token.sub !== trust.subject || token.aud !== request.audience) {
        return Response.json(
          { error: "invalid_grant", error_description: "The audience in ID Token does not match." },
          { status: 400 },
        );
      }
      return Response.json({ access_token: "federated", expires_in: 3600 });
    }
    if (String(url).startsWith("https://iamcredentials.googleapis.com/")) {
      issued += 1;
      return Response.json({
        accessToken: `gcp-${issued}`,
        expireTime: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    return new Response("unexpected", { status: 500 });
  }) as unknown as typeof globalThis.fetch;
  return { seen, fetch };
}

const request = (
  scope: { accountId: string; workspaceId: string },
  purpose: "provision" | "renewal" = "provision",
) =>
  ({
    ...scope,
    sessionId: crypto.randomUUID(),
    purpose,
    forceRefresh: purpose === "renewal",
  }) as unknown as RunCredentialsRequest;

describe("workspace Azure identity", () => {
  test("a discovery read that never gets a connection doesn't hold the turn", async () => {
    // A saturated pool: the transaction never starts.
    const saturated = {
      transaction: () => new Promise(() => undefined),
    } as unknown as typeof client.db;
    const started = Date.now();
    expect(
      await workspaceCloudIdentityResolvers(saturated, settings, workspaceA, { readTimeoutMs: 50 }),
    ).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("delivers a federated token file and the variables Azure tools read", async () => {
    const identity = await upsertWorkspaceCloudIdentity(client.db, {
      ...workspaceA,
      cloud: "azure",
      settings: { tenantId: TENANT, clientId: "app-a", subscriptionId: "sub-a" },
      enabled: true,
      createdBySubjectId: "user:owner",
    });
    const { seen, fetch } = clouds({ subject: `workspace:${workspaceA.workspaceId}` });
    const [found] = await workspaceCloudIdentityResolvers(client.db, settings, workspaceA, {
      fetch,
    });
    expect(found?.cloud).toBe("azure");
    const result = await found!.resolver(request(workspaceA));
    if (result.status !== "ok") throw new Error(`expected a token: ${JSON.stringify(result)}`);
    expect(result.environment).toMatchObject({
      AZURE_TENANT_ID: TENANT,
      AZURE_CLIENT_ID: "app-a",
      ARM_USE_OIDC: "true",
      AZURE_SUBSCRIPTION_ID: "sub-a",
    });
    expect(result.fileEnvironment).toEqual({
      AZURE_FEDERATED_TOKEN_FILE: `azure/${cloudIdentityBinding("azure", identity)}/federated-token.jwt`,
      ARM_OIDC_TOKEN_FILE_PATH: `azure/${cloudIdentityBinding("azure", identity)}/federated-token.jwt`,
    });
    const token = claims(result.files![0]!.content);
    expect(token).toMatchObject({
      iss: `https://opengeni.example/v1/organizations/${workspaceA.accountId}/identity`,
      sub: `workspace:${workspaceA.workspaceId}`,
      aud: "api://AzureADTokenExchange",
      workspace_id: workspaceA.workspaceId,
    });
    // The worker proved the trust once with the same assertion.
    expect(new URLSearchParams(seen[0]!.body).get("client_assertion")).toBe(
      result.files![0]!.content,
    );
    expect(seen[0]!.url).toContain(`/${TENANT}/oauth2/v2.0/token`);
    // When the token expires, next to it, so a rewrite of it keeps its expiry.
    expect(result.files![1]).toEqual({
      path: `azure/${cloudIdentityBinding("azure", identity)}/expires-at`,
      content: String(token.exp),
      mode: "0400",
      renewable: true,
    });
  });

  test("a missing federated credential is a notice that says exactly what to add", async () => {
    const { fetch } = clouds({ subject: "workspace:someone-else" });
    const [found] = await workspaceCloudIdentityResolvers(client.db, settings, workspaceA, {
      fetch,
    });
    const result = await found!.resolver(request(workspaceA));
    expect(result.status).toBe("auth_needed");
    const notice = JSON.stringify(result);
    expect(notice).toContain("AADSTS700213");
    expect(notice).toContain(`subject \\"workspace:${workspaceA.workspaceId}\\"`);
    expect(notice).toContain("api://AzureADTokenExchange");
    expect(notice).not.toContain("Trace ID");
    expect(notice).not.toMatch(/eyJ[\w-]+\.[\w-]+\./u);
  });

  test("workspace B neither sees workspace A's identity nor can present A's subject", async () => {
    expect(await workspaceCloudIdentityResolvers(client.db, settings, workspaceB)).toEqual([]);
    await upsertWorkspaceCloudIdentity(client.db, {
      ...workspaceB,
      cloud: "azure",
      // Pointed at workspace A's app registration, whose trust names A's subject.
      settings: { tenantId: TENANT, clientId: "app-a" },
      enabled: true,
      createdBySubjectId: "user:owner",
    });
    try {
      const { fetch } = clouds({ subject: `workspace:${workspaceA.workspaceId}` });
      const [found] = await workspaceCloudIdentityResolvers(client.db, settings, workspaceB, {
        fetch,
      });
      const result = await found!.resolver(request(workspaceB));
      expect(result.status).toBe("auth_needed");
      expect(JSON.stringify(result)).toContain(`workspace:${workspaceB.workspaceId}`);
    } finally {
      await deleteWorkspaceCloudIdentity(client.db, workspaceB, "azure");
    }
  });

  test("renewal re-issues only when due, and a refusal keeps the token until it nears expiry", async () => {
    let clock = Date.now();
    let deny = false;
    const { seen, fetch } = clouds({
      subject: `workspace:${workspaceA.workspaceId}`,
      deny: () => deny,
    });
    const [found] = await workspaceCloudIdentityResolvers(client.db, settings, workspaceA, {
      fetch,
      now: () => clock,
    });
    const first = await found!.resolver(request(workspaceA));
    if (first.status !== "ok") throw new Error("expected a token");
    const calls = seen.length;
    clock += 60_000;
    const early = await found!.resolver(request(workspaceA, "renewal"), { scheduled: true });
    expect(early.status).toBe("ok");
    expect(seen).toHaveLength(calls);
    clock = Date.parse(first.renewAt!);
    deny = true;
    const kept = await found!.resolver(request(workspaceA, "renewal"), { scheduled: true });
    if (kept.status !== "ok") throw new Error("expected the kept token");
    expect(kept.files![0]!.content).toBe(first.files![0]!.content);
    deny = false;
    clock = Date.parse(kept.renewAt!);
    const renewed = await found!.resolver(request(workspaceA, "renewal"), { scheduled: true });
    if (renewed.status !== "ok") throw new Error("expected a new token");
    expect(renewed.files![0]!.content).not.toBe(first.files![0]!.content);
  });

  test("the recorded binding follows the material served, never an exchange that answered too late", async () => {
    const scope = await workspace("Cloud late");
    const identity = await upsertWorkspaceCloudIdentity(client.db, {
      ...scope,
      cloud: "azure",
      settings: { tenantId: TENANT, clientId: "app-a" },
      enabled: true,
      createdBySubjectId: "user:owner",
    });
    const { fetch: answer } = clouds({ subject: `workspace:${scope.workspaceId}` });
    let slow = false;
    let lateAnswered = false;
    const fetch = (async (url: URL | string, init?: RequestInit) => {
      if (!slow) return await answer(url, init);
      await new Promise((resolve) => setTimeout(resolve, 600));
      const response = await answer(url, init);
      lateAnswered = true;
      return response;
    }) as unknown as typeof globalThis.fetch;
    const [found] = await workspaceCloudIdentityResolvers(client.db, settings, scope, {
      fetch,
      attemptTimeoutMs: 200,
    });
    expect((await found!.resolver(request(scope))).status).toBe("ok");
    const first = found!.binding();
    const edited = await updateWorkspaceCloudIdentity(client.db, {
      ...scope,
      cloud: "azure",
      identityId: identity.id,
      settingsPatch: { clientId: "app-b" },
    });
    slow = true;
    expect((await found!.resolver(request(scope, "renewal"))).status).not.toBe("ok");
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(lateAnswered).toBe(true);
    // The late exchange's files were never served: the binding stays.
    expect(found!.binding()).toBe(first);
    slow = false;
    const served = await found!.resolver(request(scope, "renewal"));
    expect(served.status).toBe("ok");
    expect("binding" in served).toBe(false);
    expect(found!.binding()).toBe(cloudIdentityBinding("azure", edited));
    expect(found!.binding()).not.toBe(first);
  });

  test("a disabled identity adds nothing", async () => {
    await upsertWorkspaceCloudIdentity(client.db, {
      ...workspaceA,
      cloud: "azure",
      settings: { tenantId: TENANT, clientId: "app-a" },
      enabled: false,
      createdBySubjectId: "user:owner",
    });
    expect(await workspaceCloudIdentityResolvers(client.db, settings, workspaceA)).toEqual([]);
    await deleteWorkspaceCloudIdentity(client.db, workspaceA, "azure");
  });
});

describe("workspace GCP identity", () => {
  test("delivers an external_account configuration that reads the token file", async () => {
    const identity = await upsertWorkspaceCloudIdentity(client.db, {
      ...workspaceA,
      cloud: "gcp",
      settings: {
        workloadIdentityProvider: PROVIDER,
        serviceAccountEmail: "agent@proj-a.iam.gserviceaccount.com",
        projectId: "proj-a",
      },
      enabled: true,
      createdBySubjectId: "user:owner",
    });
    const { seen, fetch } = clouds({ subject: `workspace:${workspaceA.workspaceId}` });
    const [found] = await workspaceCloudIdentityResolvers(client.db, settings, workspaceA, {
      fetch,
    });
    const result = await found!.resolver(request(workspaceA));
    if (result.status !== "ok") throw new Error(`expected a token: ${JSON.stringify(result)}`);
    expect(result.environment).toEqual({
      GOOGLE_CLOUD_PROJECT: "proj-a",
      CLOUDSDK_CORE_PROJECT: "proj-a",
    });
    expect(result.fileEnvironment).toEqual({
      GOOGLE_APPLICATION_CREDENTIALS: `gcp/${cloudIdentityBinding("gcp", identity)}/credentials.json`,
      CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: `gcp/${cloudIdentityBinding("gcp", identity)}/credentials.json`,
    });
    // Each identity has its own files, so another identity never replaces them.
    const files = Object.fromEntries(result.files!.map((file) => [file.path, file.content]));
    expect(
      claims(files[`gcp/${cloudIdentityBinding("gcp", identity)}/subject-token.jwt`]!),
    ).toMatchObject({
      sub: `workspace:${workspaceA.workspaceId}`,
      aud: `//iam.googleapis.com/${PROVIDER}`,
    });
    const configuration = JSON.parse(
      files[`gcp/${cloudIdentityBinding("gcp", identity)}/credentials.json`]!,
    ) as Record<string, unknown>;
    expect(configuration).toMatchObject({
      type: "external_account",
      audience: `//iam.googleapis.com/${PROVIDER}`,
      token_url: "https://sts.googleapis.com/v1/token",
      credential_source: {
        file: `\${OPENGENI_RUN_CREDENTIAL_FILES}/gcp/${cloudIdentityBinding("gcp", identity)}/subject-token.jwt`,
      },
      service_account_impersonation_url:
        "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/agent%40proj-a.iam.gserviceaccount.com:generateAccessToken",
    });
    expect(seen.map((call) => new URL(call.url).hostname)).toEqual([
      "sts.googleapis.com",
      "iamcredentials.googleapis.com",
    ]);
  });

  test("a refused exchange names the provider settings to check", async () => {
    const { fetch } = clouds({ subject: "workspace:someone-else" });
    const [found] = await workspaceCloudIdentityResolvers(client.db, settings, workspaceA, {
      fetch,
    });
    const result = await found!.resolver(request(workspaceA));
    expect(result.status).toBe("auth_needed");
    const notice = JSON.stringify(result);
    expect(notice).toContain("invalid_grant");
    expect(notice).toContain("google.subject=assertion.sub");
    await deleteWorkspaceCloudIdentity(client.db, workspaceA, "gcp");
  });
});

describe("workspace AWS role with web identity federation", () => {
  test("AssumeRoleWithWebIdentity with the workspace token, without the external ID opt-in", async () => {
    const saved = process.env.AWS_ENDPOINT_URL_STS;
    const bodies: URLSearchParams[] = [];
    const sts = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (incoming) => {
        const body = new URLSearchParams(await incoming.text());
        bodies.push(body);
        const token = claims(body.get("WebIdentityToken") ?? "x.e30.x");
        if (incoming.headers.get("authorization") || token.aud !== "sts.amazonaws.com") {
          return new Response(
            "<ErrorResponse><Error><Code>InvalidIdentityToken</Code><Message>Incorrect token audience</Message></Error></ErrorResponse>",
            { status: 400 },
          );
        }
        return new Response(
          `<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials><AccessKeyId>ASIAWEB</AccessKeyId><SecretAccessKey>s</SecretAccessKey><SessionToken>t</SessionToken><Expiration>${new Date(Date.now() + 900_000).toISOString()}</Expiration></Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`,
        );
      },
    });
    process.env.AWS_ENDPOINT_URL_STS = `http://127.0.0.1:${sts.port}/`;
    try {
      await upsertWorkspaceAwsRole(client.db, {
        ...workspaceA,
        roleArn: "arn:aws:iam::111122223333:role/opengeni-agent",
        externalId: "opengeni-0123456789abcdef0123456789abcdef",
        region: "eu-north-1",
        durationSeconds: 900,
        enabled: true,
        federation: "web_identity",
        createdBySubjectId: "user:owner",
      });
      // The deployment never opted in to external-ID roles.
      const resolver = await workspaceAwsRoleResolver(
        client.db,
        { ...settings, awsRoleCredentialsEnabled: false },
        workspaceA,
      );
      const result = await resolver!(request(workspaceA));
      if (result.status !== "ok") throw new Error(`expected keys: ${JSON.stringify(result)}`);
      expect(result.environment.AWS_ACCESS_KEY_ID).toBe("ASIAWEB");
      expect(bodies[0]!.get("Action")).toBe("AssumeRoleWithWebIdentity");
      expect(bodies[0]!.has("ExternalId")).toBe(false);
      expect(claims(bodies[0]!.get("WebIdentityToken")!).sub).toBe(
        `workspace:${workspaceA.workspaceId}`,
      );
      // An external-ID role on that deployment stays off.
      await upsertWorkspaceAwsRole(client.db, {
        ...workspaceA,
        roleArn: "arn:aws:iam::111122223333:role/opengeni-agent",
        externalId: "opengeni-0123456789abcdef0123456789abcdef",
        region: "eu-north-1",
        durationSeconds: 900,
        enabled: true,
        federation: "external_id",
        createdBySubjectId: "user:owner",
      });
      expect(
        await workspaceAwsRoleResolver(
          client.db,
          { ...settings, awsRoleCredentialsEnabled: false },
          workspaceA,
        ),
      ).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.AWS_ENDPOINT_URL_STS;
      else process.env.AWS_ENDPOINT_URL_STS = saved;
      sts.stop(true);
      await deleteWorkspaceAwsRole(client.db, workspaceA);
    }
  });
});

describe("cloud secret stores through the workspace identity", () => {
  const send = (fetch: typeof globalThis.fetch) =>
    workspaceCloudSecretStoreSender(client.db, settings, workspaceB, "azurekeyvault", { fetch })({
      method: "GET",
      url: new URL("https://contoso-kv.vault.azure.net/secrets?api-version=7.4"),
      headers: {},
    });
  const code = async (fetch: typeof globalThis.fetch) => {
    try {
      await send(fetch);
    } catch (error) {
      if (error instanceof VaultProviderError) return error.code;
      throw error;
    }
    throw new Error("expected a refusal");
  };

  test("an unreachable Entra ID is temporary; refused trust needs an admin", async () => {
    await upsertWorkspaceCloudIdentity(client.db, {
      ...workspaceB,
      cloud: "azure",
      settings: { tenantId: TENANT, clientId: "app-outage" },
      enabled: true,
      createdBySubjectId: "user:owner",
    });
    try {
      const unreachable = (async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof globalThis.fetch;
      expect(await code(unreachable)).toBe("provider_unavailable");
      const overloaded = (async () =>
        new Response("busy", { status: 503 })) as unknown as typeof globalThis.fetch;
      expect(await code(overloaded)).toBe("provider_unavailable");
      // The trust names workspace A, so Entra refuses workspace B's token.
      const { fetch } = clouds({ subject: `workspace:${workspaceA.workspaceId}` });
      expect(await code(fetch)).toBe("provider_auth_invalid");
    } finally {
      await deleteWorkspaceCloudIdentity(client.db, workspaceB, "azure");
    }
  });
});
