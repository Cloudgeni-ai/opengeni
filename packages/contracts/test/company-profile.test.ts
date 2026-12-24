import { describe, expect, test } from "bun:test";
import {
  CompanyProfileContent,
  CompanyProfileAgentPolicy,
  UpdateCompanyProfileAgentPolicyRequest,
} from "../src";
import { normalizeStableKey } from "../src/values";

describe("company-profile contracts", () => {
  test("normalizes stable keys and rejects duplicate or empty profiles", () => {
    expect(normalizeStableKey("  North Star  Platform ")).toBe("north-star-platform");
    const profile = CompanyProfileContent.parse({
      identity: "CloudGeni builds Opengeni.",
      mission: "Make durable autonomous work dependable.",
      products: [{ key: " Opengeni ", content: "An autonomous-work platform." }],
      customers: [],
      goals: [{ key: " Reliable   Runs ", content: "Agents complete long-running work safely." }],
      constraints: [],
    });
    expect(profile.products[0]?.key).toBe("opengeni");
    expect(profile.goals[0]?.key).toBe("reliable-runs");

    expect(
      CompanyProfileContent.safeParse({
        identity: null,
        mission: null,
        products: [],
        customers: [],
        goals: [],
        constraints: [],
      }).success,
    ).toBe(false);
    expect(
      CompanyProfileContent.safeParse({
        identity: "Company",
        mission: null,
        products: [
          { key: "same", content: "A" },
          { key: "same", content: "B" },
        ],
        customers: [],
        goals: [],
        constraints: [],
      }).success,
    ).toBe(false);
  });

  test("keeps organization agent autonomy explicit", () => {
    expect(
      CompanyProfileAgentPolicy.parse({
        organizationId: "00000000-0000-4000-8000-000000000001",
        mode: "automatic",
        version: 2,
        updatedAt: "2026-08-29T12:00:00.000Z",
      }),
    ).toMatchObject({ mode: "automatic", version: 2 });
    expect(
      UpdateCompanyProfileAgentPolicyRequest.safeParse({
        mode: "automatic",
        expectedVersion: 1,
        operationId: "00000000-0000-4000-8000-000000000002",
        workspaceMode: "automatic",
      }).success,
    ).toBe(false);
  });
});
