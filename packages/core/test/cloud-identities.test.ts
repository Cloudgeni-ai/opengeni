import { afterEach, describe, expect, test } from "bun:test";
import { WorkspaceIdentityUnavailableError } from "@opengeni/db";
import { AwsStsError, CloudIdentityExchangeError } from "@opengeni/runtime";
import {
  AwsRegionError,
  awsStsRegion,
  awsRoleFailureMessage,
  cloudIdentityFailureMessage,
  cloudIdentityFailureIsTransient,
} from "../src/domain/cloud-identities";

const saved = {
  AWS_REGION: process.env.AWS_REGION,
  AWS_DEFAULT_REGION: process.env.AWS_DEFAULT_REGION,
};

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("cloudIdentityFailureIsTransient", () => {
  test("outages and platform blips pass; refused trust and setup problems need an admin", () => {
    const transient = [
      new CloudIdentityExchangeError("azure", "network"),
      new CloudIdentityExchangeError("gcp", "refused", { status: 503 }),
      new AwsStsError("slow", "refused", { code: "Throttling", status: 400 }),
      new AwsStsError("down", "network"),
      Object.assign(new Error("deadline"), { name: "TimeoutError" }),
      new Error("connection terminated unexpectedly"),
    ];
    const needsAdmin = [
      new CloudIdentityExchangeError("azure", "refused", { status: 400, code: "AADSTS700213" }),
      new AwsStsError("denied", "refused", { code: "AccessDenied", status: 403 }),
      new AwsStsError("no identity", "identity"),
      new AwsRegionError(undefined),
      new WorkspaceIdentityUnavailableError("no issuer key"),
    ];
    for (const error of transient) expect(cloudIdentityFailureIsTransient(error)).toBe(true);
    for (const error of needsAdmin) expect(cloudIdentityFailureIsTransient(error)).toBe(false);
  });
});

describe("awsStsRegion", () => {
  test("a web identity role off AWS uses its partition's main region", () => {
    delete process.env.AWS_REGION;
    delete process.env.AWS_DEFAULT_REGION;
    const role = (roleArn: string) => ({
      roleArn,
      region: null,
      federation: "web_identity" as const,
    });
    expect(awsStsRegion(role("arn:aws:iam::123456789012:role/agents"))).toBe("us-east-1");
    expect(awsStsRegion(role("arn:aws-cn:iam::123456789012:role/agents"))).toBe("cn-north-1");
    expect(awsStsRegion(role("arn:aws-us-gov:iam::123456789012:role/agents"))).toBe(
      "us-gov-west-1",
    );
    // An external-ID role signs with this process's identity: no guess.
    expect(
      awsStsRegion({
        roleArn: "arn:aws:iam::123456789012:role/agents",
        region: null,
        federation: "external_id",
      }),
    ).toBeUndefined();
    expect(
      awsStsRegion({ ...role("arn:aws:iam::123456789012:role/agents"), region: "eu-north-1" }),
    ).toBe("eu-north-1");
  });
});

describe("failure messages for a page that shows the trust values", () => {
  const issuer = "https://app.opengeni.example/v1/organizations/acme/identity";
  const subject = "workspace:22222222-2222-4222-8222-222222222222";
  const context = {
    issuer,
    subject,
    azure: {
      tenantId: "11111111-1111-4111-8111-111111111111",
      clientId: "33333333-3333-4333-8333-333333333333",
      subscriptionId: null,
    },
  };
  const refused = new CloudIdentityExchangeError("azure", "refused", {
    status: 400,
    code: "AADSTS700213",
    detail: "No matching federated identity record found",
  });

  test("give the cloud's reason and the fix without repeating the values", () => {
    const short = cloudIdentityFailureMessage("azure", refused, context, { valuesShown: true });
    expect(short).toBe(
      "Couldn't sign in to Azure (AADSTS700213). Azure says: No matching federated identity record found. Add a federated credential with the issuer, subject and audience above to the app registration or managed identity.",
    );
    const role = {
      roleArn: "arn:aws:iam::004896737221:role/agents",
      externalId: "external",
      federation: "web_identity" as const,
    };
    const denied = new AwsStsError("denied", "refused", {
      code: "AccessDenied",
      status: 403,
      stsMessage: "Not authorized to perform sts:AssumeRoleWithWebIdentity",
    });
    const aws = awsRoleFailureMessage(
      role,
      "eu-north-1",
      denied,
      { issuer, subject },
      {
        valuesShown: true,
      },
    );
    expect(aws).toStartWith("Couldn't assume the role (AccessDenied).");
    expect(aws).toContain("the issuer, audience and subject above");
    for (const message of [short, aws]) {
      expect(message).not.toContain(issuer);
      expect(message).not.toContain(subject);
    }
  });

  test("a subscription the identity can't use says so, not that sign-in failed", () => {
    const azure = { ...context.azure, subscriptionId: "44444444-4444-4444-8444-444444444444" };
    const error = new CloudIdentityExchangeError("azure", "refused", {
      status: 404,
      step: "subscription",
      code: "SubscriptionNotFound",
    });
    expect(
      cloudIdentityFailureMessage("azure", error, { ...context, azure }, { valuesShown: true }),
    ).toBe(
      "Azure accepted the token, but the identity can't use the subscription (SubscriptionNotFound). Check the subscription ID, and give the identity a role on that subscription (Reader or more).",
    );
    expect(cloudIdentityFailureMessage("azure", error, { ...context, azure })).toContain(
      "cannot use subscription 44444444-4444-4444-8444-444444444444",
    );
  });

  test("keep the full detail for agents and API callers", () => {
    const full = cloudIdentityFailureMessage("azure", refused, context);
    expect(full).toContain(issuer);
    expect(full).toContain(subject);
    expect(full).toContain("client 33333333-3333-4333-8333-333333333333");
  });
});
