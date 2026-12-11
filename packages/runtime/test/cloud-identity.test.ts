import { describe, expect, test } from "bun:test";
import { assumeAwsRole, signAwsRequest } from "../src/aws-sts";
import {
  AZURE_KEY_VAULT_SCOPE,
  azureFederatedAccessToken,
  azureSubscriptionReadable,
  CloudIdentityExchangeError,
  gcpFederatedAccessToken,
  gcpWorkloadIdentityAudience,
  isAzureTenant,
} from "../src/cloud-identity";

type Call = { url: string; headers: Record<string, string>; body: string };

function endpoint(...responses: { status: number; body: unknown }[]) {
  const calls: Call[] = [];
  const fetch = (async (url: URL | string, init?: RequestInit) => {
    calls.push({
      url: String(url),
      headers: init!.headers as Record<string, string>,
      body: String(init!.body),
    });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)]!;
    return new Response(typeof next.body === "string" ? next.body : JSON.stringify(next.body), {
      status: next.status,
    });
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

const NOW = Date.parse("2030-01-01T00:00:00Z");
const PROVIDER =
  "projects/123456789/locations/global/workloadIdentityPools/opengeni/providers/workspaces";

async function refusal(promise: Promise<unknown>): Promise<CloudIdentityExchangeError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(CloudIdentityExchangeError);
    return error as CloudIdentityExchangeError;
  }
  throw new Error("expected a refusal");
}

describe("azureSubscriptionReadable", () => {
  const subscriptionId = "22222222-2222-4222-8222-222222222222";

  test("reads the subscription with the access token", async () => {
    const { calls, fetch } = endpoint({ status: 200, body: { subscriptionId } });
    await azureSubscriptionReadable({ accessToken: "arm-token", subscriptionId }, { fetch });
    expect(calls[0]!.url).toBe(
      `https://management.azure.com/subscriptions/${subscriptionId}?api-version=2022-12-01`,
    );
    expect(calls[0]!.headers.authorization).toBe("Bearer arm-token");
  });

  test("a subscription the identity can't read is refused at the subscription step", async () => {
    const { fetch } = endpoint({
      status: 404,
      body: {
        error: {
          code: "SubscriptionNotFound",
          message: `The subscription '${subscriptionId}' could not be found.`,
        },
      },
    });
    const error = await refusal(
      azureSubscriptionReadable({ accessToken: "arm-token", subscriptionId }, { fetch }),
    );
    expect(error.details).toMatchObject({
      status: 404,
      step: "subscription",
      code: "SubscriptionNotFound",
    });
    expect(error.details.detail).toContain("could not be found");
  });
});

describe("azureFederatedAccessToken", () => {
  test("sends the Opengeni token as the client assertion for the scope", async () => {
    const { calls, fetch } = endpoint({
      status: 200,
      body: { access_token: "azure-access", expires_in: 3599 },
    });
    const token = await azureFederatedAccessToken(
      {
        tenantId: "11111111-2222-3333-4444-555555555555",
        clientId: "app-client",
        assertion: "opengeni.jwt",
        scope: AZURE_KEY_VAULT_SCOPE,
      },
      { fetch, now: () => NOW },
    );
    expect(token).toEqual({ accessToken: "azure-access", expiresAt: new Date(NOW + 3599_000) });
    expect(calls[0]!.url).toBe(
      "https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/oauth2/v2.0/token",
    );
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.body))).toEqual({
      grant_type: "client_credentials",
      client_id: "app-client",
      scope: "https://vault.azure.net/.default",
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: "opengeni.jwt",
    });
  });

  test("names the AADSTS code and drops the trace noise", async () => {
    const { fetch } = endpoint({
      status: 400,
      body: {
        error: "invalid_client",
        error_description:
          "AADSTS700213: No matching federated identity record found for presented assertion subject 'workspace:abc'. Trace ID: 1 Correlation ID: 2 Timestamp: 3",
      },
    });
    const error = await refusal(
      azureFederatedAccessToken(
        { tenantId: "contoso.onmicrosoft.com", clientId: "c", assertion: "a", scope: "s" },
        { fetch },
      ),
    );
    expect(error.kind).toBe("refused");
    expect(error.details.code).toBe("AADSTS700213");
    expect(error.details.detail).toContain("No matching federated identity record");
    expect(error.details.detail).not.toContain("Trace ID");
  });

  test("refuses a tenant that would change the URL before any request", async () => {
    const { calls, fetch } = endpoint({ status: 200, body: {} });
    const error = await refusal(
      azureFederatedAccessToken(
        { tenantId: "evil.example/../x", clientId: "c", assertion: "a", scope: "s" },
        { fetch },
      ),
    );
    expect(error.details.code).toBe("invalid_tenant");
    expect(calls).toHaveLength(0);
    expect(isAzureTenant("contoso.onmicrosoft.com")).toBe(true);
    expect(isAzureTenant("not a tenant")).toBe(false);
  });

  test("a network failure is a network error, not a refusal", async () => {
    const fetch = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof globalThis.fetch;
    const error = await refusal(
      azureFederatedAccessToken(
        { tenantId: "contoso.onmicrosoft.com", clientId: "c", assertion: "a", scope: "s" },
        { fetch },
      ),
    );
    expect(error.kind).toBe("network");
  });
});

describe("gcpFederatedAccessToken", () => {
  test("exchanges at STS with the provider audience, then impersonates", async () => {
    const { calls, fetch } = endpoint(
      { status: 200, body: { access_token: "federated", expires_in: 3600 } },
      { status: 200, body: { accessToken: "sa-access", expireTime: "2030-01-01T01:00:00Z" } },
    );
    const token = await gcpFederatedAccessToken(
      {
        workloadIdentityProvider: PROVIDER,
        subjectToken: "opengeni.jwt",
        serviceAccountEmail: "agent@project.iam.gserviceaccount.com",
      },
      { fetch, now: () => NOW },
    );
    expect(token).toEqual({
      accessToken: "sa-access",
      expiresAt: new Date("2030-01-01T01:00:00Z"),
    });
    expect(calls[0]!.url).toBe("https://sts.googleapis.com/v1/token");
    expect(JSON.parse(calls[0]!.body)).toMatchObject({
      audience: gcpWorkloadIdentityAudience(PROVIDER),
      subjectToken: "opengeni.jwt",
      subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
    });
    expect(calls[1]!.url).toBe(
      "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/agent%40project.iam.gserviceaccount.com:generateAccessToken",
    );
    expect(calls[1]!.headers.authorization).toBe("Bearer federated");
  });

  test("without a service account the federated token is the access token", async () => {
    const { calls, fetch } = endpoint({
      status: 200,
      body: { access_token: "federated", expires_in: 1800 },
    });
    const token = await gcpFederatedAccessToken(
      { workloadIdentityProvider: PROVIDER, subjectToken: "t" },
      { fetch, now: () => NOW },
    );
    expect(token).toEqual({ accessToken: "federated", expiresAt: new Date(NOW + 1800_000) });
    expect(calls).toHaveLength(1);
  });

  test("names the failing step and the GCP status", async () => {
    const sts = endpoint({
      status: 400,
      body: {
        error: "invalid_grant",
        error_description: "The audience in ID Token does not match.",
      },
    });
    const stsError = await refusal(
      gcpFederatedAccessToken({ workloadIdentityProvider: PROVIDER, subjectToken: "t" }, sts),
    );
    expect(stsError.details).toMatchObject({ step: "sts", code: "invalid_grant", status: 400 });

    const impersonation = endpoint(
      { status: 200, body: { access_token: "federated" } },
      {
        status: 403,
        body: {
          error: {
            status: "PERMISSION_DENIED",
            message: "Permission 'iam.serviceAccounts.getAccessToken' denied",
          },
        },
      },
    );
    const impersonationError = await refusal(
      gcpFederatedAccessToken(
        { workloadIdentityProvider: PROVIDER, subjectToken: "t", serviceAccountEmail: "a@b.c" },
        impersonation,
      ),
    );
    expect(impersonationError.details).toMatchObject({
      step: "impersonation",
      code: "PERMISSION_DENIED",
      status: 403,
    });
  });
});

describe("AWS web identity", () => {
  test("AssumeRoleWithWebIdentity is unsigned and carries the token", async () => {
    const { calls, fetch } = endpoint({
      status: 200,
      body: `<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials><AccessKeyId>ASIAWEB</AccessKeyId><SecretAccessKey>s</SecretAccessKey><SessionToken>t</SessionToken><Expiration>2099-01-01T01:00:00Z</Expiration></Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`,
    });
    const credentials = await assumeAwsRole({
      region: "us-east-1",
      roleArn: "arn:aws:iam::111122223333:role/opengeni-agent",
      roleSessionName: "og-ws",
      webIdentityToken: "opengeni.jwt",
      fetch,
    });
    expect(credentials.accessKeyId).toBe("ASIAWEB");
    expect(calls[0]!.headers.authorization).toBeUndefined();
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.body))).toMatchObject({
      Action: "AssumeRoleWithWebIdentity",
      WebIdentityToken: "opengeni.jwt",
    });
    expect(new URLSearchParams(calls[0]!.body).has("ExternalId")).toBe(false);
  });

  test("signAwsRequest signs a JSON service call with the session token", async () => {
    const headers = await signAwsRequest({
      credentials: { accessKeyId: "ASIA", secretAccessKey: "s", sessionToken: "tok" },
      region: "eu-west-1",
      service: "secretsmanager",
      url: "https://secretsmanager.eu-west-1.amazonaws.com/",
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": "secretsmanager.GetSecretValue",
      },
      body: "{}",
    });
    expect(headers.authorization).toContain("Credential=ASIA/");
    expect(headers.authorization).toContain("/eu-west-1/secretsmanager/aws4_request");
    expect(headers["x-amz-security-token"]).toBe("tok");
  });
});
