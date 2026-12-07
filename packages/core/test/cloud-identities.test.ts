import { afterEach, describe, expect, test } from "bun:test";
import { awsStsRegion } from "../src/domain/cloud-identities";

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
