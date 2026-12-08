import { describe, expect, test } from "bun:test";
import { assumeAwsRole, awsStsEndpoint, AwsStsError } from "../src/aws-sts";

const identity = async () => ({ accessKeyId: "AKIDWORKER", secretAccessKey: "worker-secret" });

function sts(status: number, xml: string) {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fetch = (async (url: URL, init?: RequestInit) => {
    calls.push({
      url: String(url),
      headers: init!.headers as Record<string, string>,
      body: String(init!.body),
    });
    return new Response(xml, { status });
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

const OK = `<AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>ASIAROLE</AccessKeyId><SecretAccessKey>role-secret</SecretAccessKey><SessionToken>role-token</SessionToken><Expiration>2099-01-01T01:00:00Z</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`;

describe("assumeAwsRole", () => {
  test("signs AssumeRole with the external ID, duration and session name", async () => {
    const { calls, fetch } = sts(200, OK);
    const credentials = await assumeAwsRole({
      region: "eu-north-1",
      roleArn: "arn:aws:iam::111122223333:role/opengeni-agent",
      roleSessionName: "og-abc-session",
      externalId: "opengeni-0123",
      durationSeconds: 900,
      credentials: identity,
      fetch,
    });
    expect(credentials).toEqual({
      accessKeyId: "ASIAROLE",
      secretAccessKey: "role-secret",
      sessionToken: "role-token",
      expiration: new Date("2099-01-01T01:00:00Z"),
    });
    expect(calls[0]!.url).toBe("https://sts.eu-north-1.amazonaws.com/");
    expect(calls[0]!.headers.authorization).toContain("Credential=AKIDWORKER/");
    expect(calls[0]!.headers.authorization).toContain("/eu-north-1/sts/aws4_request");
    const body = new URLSearchParams(calls[0]!.body);
    expect(Object.fromEntries(body)).toEqual({
      Action: "AssumeRole",
      Version: "2011-06-15",
      RoleArn: "arn:aws:iam::111122223333:role/opengeni-agent",
      RoleSessionName: "og-abc-session",
      DurationSeconds: "900",
      ExternalId: "opengeni-0123",
    });
  });

  test("uses the China partition domain and an explicit endpoint", async () => {
    expect(String(awsStsEndpoint("cn-north-1"))).toBe("https://sts.cn-north-1.amazonaws.com.cn/");
    expect(String(awsStsEndpoint("us-gov-west-1"))).toBe(
      "https://sts.us-gov-west-1.amazonaws.com/",
    );
    // A region is never allowed to steer the signed request to another host.
    for (const region of ["x@attacker.example/", "eu-north-1.evil", "10.0.0.5:8443", ""]) {
      expect(() => awsStsEndpoint(region)).toThrow("not an AWS region name");
    }
    const { calls, fetch } = sts(200, OK);
    await assumeAwsRole({
      region: "eu-north-1",
      roleArn: "arn:aws:iam::1:role/r",
      roleSessionName: "s",
      credentials: identity,
      fetch,
      endpoint: new URL("http://127.0.0.1:4566/"),
    });
    expect(calls[0]!.url).toBe("http://127.0.0.1:4566/");
    expect(new URLSearchParams(calls[0]!.body).has("ExternalId")).toBe(false);
  });

  test("an STS error carries its code and decoded message", async () => {
    const { fetch } = sts(
      403,
      `<ErrorResponse><Error><Type>Sender</Type><Code>AccessDenied</Code><Message>User: arn:aws:sts::1:assumed-role/w/i is not authorized to perform: sts:AssumeRole on resource: arn:aws:iam::2:role/r &amp; more</Message></Error></ErrorResponse>`,
    );
    const error = await assumeAwsRole({
      region: "eu-north-1",
      roleArn: "arn:aws:iam::2:role/r",
      roleSessionName: "s",
      credentials: identity,
      fetch,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AwsStsError);
    expect((error as AwsStsError).kind).toBe("refused");
    expect((error as AwsStsError).details).toEqual({
      code: "AccessDenied",
      stsMessage:
        "User: arn:aws:sts::1:assumed-role/w/i is not authorized to perform: sts:AssumeRole on resource: arn:aws:iam::2:role/r & more",
      status: 403,
    });
  });

  test("a missing signing identity and an unreachable STS are told apart", async () => {
    const noIdentity = await assumeAwsRole({
      region: "eu-north-1",
      roleArn: "arn:aws:iam::2:role/r",
      roleSessionName: "s",
      credentials: async () => {
        throw Object.assign(new Error("Could not load credentials"), {
          name: "CredentialsProviderError",
        });
      },
      fetch: sts(200, OK).fetch,
    }).catch((caught: unknown) => caught as AwsStsError);
    expect(noIdentity.kind).toBe("identity");
    expect((noIdentity.cause as Error).name).toBe("CredentialsProviderError");

    const offline = await assumeAwsRole({
      region: "eu-north-1",
      roleArn: "arn:aws:iam::2:role/r",
      roleSessionName: "s",
      credentials: identity,
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof globalThis.fetch,
    }).catch((caught: unknown) => caught as AwsStsError);
    expect(offline.kind).toBe("network");
  });
});
