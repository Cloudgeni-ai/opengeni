import { afterEach, describe, expect, test } from "bun:test";
import { WorkspaceIdentityUnavailableError } from "@opengeni/db";
import { AwsStsError, CloudIdentityExchangeError } from "@opengeni/runtime";
import {
  AwsRegionError,
  awsStsRegion,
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
