import { describe, expect, test } from "bun:test";
import type { RunCredentialsRequest, RunCredentialsResolution } from "@opengeni/contracts";
import {
  CLOUD_IDENTITY_WORKSPACE_TAG,
  cloudIdentityRunCredentials,
  mergeRunCredentialResolutions,
  normalizeRunCredentialsResolution,
  withCloudIdentity,
  type AwsAssumeRoleIdentity,
} from "../src/sandbox";

const ROLE = "arn:aws:iam::123456789012:role/opengeni-agents";
const scope = {
  accountId: "00000000-0000-4000-8000-000000000001",
  workspaceId: "00000000-0000-4000-8000-000000000002",
  sessionId: "00000000-0000-4000-8000-000000000003",
};

function request(purpose: "provision" | "renewal" = "provision"): RunCredentialsRequest {
  return { ...scope, purpose, forceRefresh: false } as RunCredentialsRequest;
}

const identity: AwsAssumeRoleIdentity = {
  provider: "aws",
  roleArn: ROLE,
  externalId: "og-ext-7f3a9c",
  region: "eu-west-1",
};

const worker = async () => ({
  accessKeyId: "AKIDWORKER",
  secretAccessKey: "worker-secret",
  sessionToken: "worker-session",
});

const ASSUMED = `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <AssumeRoleResult><Credentials>
    <AccessKeyId>ASIAROLE</AccessKeyId>
    <SecretAccessKey>role/secret+key</SecretAccessKey>
    <SessionToken>role-session-token</SessionToken>
    <Expiration>2026-12-07T13:00:00Z</Expiration>
  </Credentials></AssumeRoleResult>
</AssumeRoleResponse>`;

const DENIED = `<ErrorResponse><Error><Type>Sender</Type><Code>AccessDenied</Code>
  <Message>User: arn:aws:sts::999999999999:assumed-role/worker is not authorized to perform: sts:AssumeRole on resource: ${ROLE}</Message>
</Error></ErrorResponse>`;

/** A fake STS that records what it was sent. */
function sts(status: number, xml: string) {
  const calls: { url: string; headers: Headers; body: URLSearchParams }[] = [];
  const fetch = (async (url: string | URL, init?: RequestInit) => {
    calls.push({
      url: String(url),
      headers: new Headers(init?.headers),
      body: new URLSearchParams(String(init?.body)),
    });
    return new Response(xml, { status });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

describe("AWS assume-role run credentials", () => {
  test("assumes the role with the worker's identity, external ID and workspace tag", async () => {
    const fake = sts(200, ASSUMED);
    const source = cloudIdentityRunCredentials(identity, {
      awsCredentials: worker,
      fetch: fake.fetch,
    });
    const resolution = await source(request());

    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0]!;
    expect(call.url).toBe("https://sts.eu-west-1.amazonaws.com/");
    expect(call.headers.get("authorization")).toStartWith(
      "AWS4-HMAC-SHA256 Credential=AKIDWORKER/",
    );
    expect(call.headers.get("x-amz-security-token")).toBe("worker-session");
    expect(Object.fromEntries(call.body)).toEqual({
      Action: "AssumeRole",
      Version: "2011-06-15",
      RoleArn: ROLE,
      RoleSessionName: `og-${scope.sessionId}`,
      DurationSeconds: "3600",
      ExternalId: "og-ext-7f3a9c",
      "Tags.member.1.Key": CLOUD_IDENTITY_WORKSPACE_TAG,
      "Tags.member.1.Value": scope.workspaceId,
    });

    expect(resolution).toEqual({
      status: "ok",
      ...scope,
      environment: {
        AWS_ACCESS_KEY_ID: "ASIAROLE",
        AWS_SECRET_ACCESS_KEY: "role/secret+key",
        AWS_SESSION_TOKEN: "role-session-token",
        AWS_CREDENTIAL_EXPIRATION: "2026-12-07T13:00:00.000Z",
        AWS_REGION: "eu-west-1",
        AWS_DEFAULT_REGION: "eu-west-1",
      },
      expiresAt: "2026-12-07T13:00:00.000Z",
    });
    // The run-credential lifecycle accepts it as is, and renews before it expires.
    const material = normalizeRunCredentialsResolution(resolution, scope, new Date(0));
    expect(material?.expiresAt?.toISOString()).toBe("2026-12-07T13:00:00.000Z");
  });

  test("takes the session name and duration given, within STS's bounds", async () => {
    for (const [given, sent] of [
      [60, "900"],
      [7_200, "7200"],
      [100_000, "43200"],
    ] as const) {
      const fake = sts(200, ASSUMED);
      const resolution = await cloudIdentityRunCredentials(
        {
          provider: "aws",
          roleArn: ROLE,
          externalId: "x",
          sessionName: "ci",
          durationSeconds: given,
        },
        { awsCredentials: worker, fetch: fake.fetch, workerRegion: "ap-southeast-2" },
      )(request());
      const call = fake.calls[0]!;
      // No region configured: STS in the worker's own region.
      expect(call.url).toBe("https://sts.ap-southeast-2.amazonaws.com/");
      expect(call.body.get("DurationSeconds")).toBe(sent);
      expect(call.body.get("RoleSessionName")).toBe("ci");
      // And the sandbox's own AWS_REGION is left alone.
      expect(resolution.status === "ok" && "AWS_REGION" in resolution.environment).toBe(false);
    }
  });

  test("without any region it says so and asks STS nothing", async () => {
    const fake = sts(200, ASSUMED);
    const resolution = await cloudIdentityRunCredentials(
      { provider: "aws", roleArn: ROLE, externalId: "x" },
      { awsCredentials: worker, fetch: fake.fetch, workerRegion: null },
    )(request());
    expect(resolution.status === "auth_needed" && resolution.authNeeded[0]!.message).toContain(
      "no region",
    );
    expect(fake.calls).toHaveLength(0);
  });

  test("a refused first provision is a notice without the account id; a renewal throws", async () => {
    const fake = sts(403, DENIED);
    const source = cloudIdentityRunCredentials(identity, {
      awsCredentials: worker,
      fetch: fake.fetch,
    });
    const resolution = await source(request());
    expect(resolution.status).toBe("auth_needed");
    const notice = resolution.status === "auth_needed" ? resolution.authNeeded[0]! : null;
    expect(notice?.reason).toBe("refresh_failed");
    expect(notice?.providerDomain).toBe("aws.amazon.com");
    expect(notice?.message).toContain("AccessDenied");
    expect(notice?.message).not.toContain("123456789012");
    expect(normalizeRunCredentialsResolution(resolution, scope)?.authNeeded).toHaveLength(1);

    await expect(source(request("renewal"))).rejects.toThrow("AccessDenied");
  });

  test("an unreachable STS or a missing worker identity is a notice too", async () => {
    const unreachable = await cloudIdentityRunCredentials(identity, {
      awsCredentials: worker,
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof globalThis.fetch,
    })(request());
    expect(unreachable.status === "auth_needed" && unreachable.authNeeded[0]!.message).toContain(
      "could not reach STS in eu-west-1",
    );

    const fake = sts(200, ASSUMED);
    const noIdentity = await cloudIdentityRunCredentials(identity, {
      awsCredentials: async () => {
        throw new Error("Could not load credentials from any providers");
      },
      fetch: fake.fetch,
    })(request());
    expect(noIdentity.status === "auth_needed" && noIdentity.authNeeded[0]!.message).toContain(
      "could not get the worker's AWS identity",
    );
    expect(fake.calls).toHaveLength(0);
  });
});

describe("cloud identity beside other run credentials", () => {
  const cloud = async (): Promise<RunCredentialsResolution> => ({
    status: "ok",
    ...scope,
    environment: { AWS_ACCESS_KEY_ID: "ASIAROLE", AWS_REGION: "eu-west-1" },
    expiresAt: "2026-12-07T13:00:00.000Z",
  });

  test("the host's credentials win a shared name; the earliest expiry holds", async () => {
    const host = async (): Promise<RunCredentialsResolution> => ({
      status: "ok",
      ...scope,
      environment: { GH_TOKEN: "host-token", AWS_REGION: "us-west-2" },
      files: [{ path: "kube/config", content: "apiVersion: v1" }],
      fileEnvironment: { KUBECONFIG: "kube/config" },
      expiresAt: "2026-12-07T12:30:00Z",
    });
    const merged = await withCloudIdentity(host, cloud)(request());
    expect(merged).toEqual({
      status: "ok",
      ...scope,
      environment: {
        AWS_ACCESS_KEY_ID: "ASIAROLE",
        AWS_REGION: "us-west-2",
        GH_TOKEN: "host-token",
      },
      files: [{ path: "kube/config", content: "apiVersion: v1" }],
      fileEnvironment: { KUBECONFIG: "kube/config" },
      expiresAt: "2026-12-07T12:30:00.000Z",
    });
  });

  test("a host notice or opt-out keeps the cloud credentials", async () => {
    const notice = { reason: "expired" as const, providerDomain: "github.com" };
    const needed = await withCloudIdentity(
      async () => ({ status: "auth_needed", ...scope, authNeeded: [notice] }),
      cloud,
    )(request());
    expect(needed.status).toBe("ok");
    expect(needed.status === "ok" && needed.authNeeded).toEqual([notice]);
    expect(needed.status === "ok" && needed.environment.AWS_ACCESS_KEY_ID).toBe("ASIAROLE");

    const optedOut = await withCloudIdentity(
      async () => ({ status: "not_applicable", ...scope }),
      cloud,
    )(request());
    expect(optedOut).toEqual(await cloud());
    expect(await withCloudIdentity(undefined, cloud)(request())).toEqual(await cloud());
  });

  test("two notices stay a notice", () => {
    const a = { reason: "expired" as const, providerDomain: "github.com" };
    const b = { reason: "refresh_failed" as const, providerDomain: "aws.amazon.com" };
    expect(
      mergeRunCredentialResolutions(
        { status: "auth_needed", ...scope, authNeeded: [b] },
        { status: "auth_needed", ...scope, authNeeded: [a] },
      ),
    ).toEqual({ status: "auth_needed", ...scope, authNeeded: [b, a] });
  });

  test("a failing cloud renewal is retried while its keys work, then never holds up the host", async () => {
    let clock = Date.parse("2026-12-07T12:00:00Z");
    let cloudFails = false;
    const cloudSource = async (): Promise<RunCredentialsResolution> => {
      if (cloudFails) throw new Error("AWS role: could not assume <account> (AccessDenied)");
      return cloud();
    };
    const host = async (): Promise<RunCredentialsResolution> => ({
      status: "ok",
      ...scope,
      environment: { GH_TOKEN: "host-token" },
    });
    const source = withCloudIdentity(host, cloudSource, () => clock);
    await source(request());

    cloudFails = true;
    // Its keys (until 13:00) still work: retry, keeping the last material.
    await expect(source(request("renewal"))).rejects.toThrow("AccessDenied");

    clock = Date.parse("2026-12-07T13:00:01Z");
    expect(await source(request("renewal"))).toEqual({
      status: "ok",
      ...scope,
      environment: { GH_TOKEN: "host-token" },
      expiresAt: null,
      authNeeded: [
        {
          reason: "refresh_failed",
          message: "AWS role: could not assume <account> (AccessDenied)",
        },
      ],
    });
  });
});
