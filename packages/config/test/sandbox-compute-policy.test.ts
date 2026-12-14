import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SANDBOX_FLEET_LIMITS,
  getSettings,
  sandboxComputePolicy,
  sandboxPlanLimits,
  unownedSandboxCreateIssue,
} from "../src/index";

describe("sandbox compute policy", () => {
  test("is built complete from the deployment's settings", () => {
    const settings = getSettings({
      OPENGENI_SUBSCRIPTION_PLANS_ENABLED: "true",
      OPENGENI_SANDBOX_OWNERSHIP_ENABLED: "true",
      OPENGENI_SANDBOX_FLEET_LIMITS_JSON: JSON.stringify({ unpaidRunningBoxes: 7 }),
    });
    expect(sandboxComputePolicy(settings)).toEqual({
      planLimits: sandboxPlanLimits(settings),
      subscriptionPlansEnabled: true,
      fleetLimits: { ...DEFAULT_SANDBOX_FLEET_LIMITS, unpaidRunningBoxes: 7 },
    });
    const plain = getSettings({});
    expect(sandboxComputePolicy(plain)).toEqual({
      planLimits: sandboxPlanLimits(plain),
      subscriptionPlansEnabled: false,
      fleetLimits: DEFAULT_SANDBOX_FLEET_LIMITS,
    });
    expect(sandboxComputePolicy(plain).largeBoxFactor).toBeUndefined();
    // Where the large size is offered, a large box counts as its factor in
    // the running-box limits.
    const large = getSettings({
      OPENGENI_COMPUTE_MEMORY_MIB: "8192",
      OPENGENI_COMPUTE_LARGE_MEMORY_MIB: "16384",
    });
    expect(sandboxComputePolicy(large).largeBoxFactor).toBe(2);
  });

  test("configured compute bounds refuse sandbox creation outside a lease", () => {
    const base = {
      sandboxOwnershipEnabled: false,
      sandboxBackend: "docker" as const,
      subscriptionPlansEnabled: false,
      sandboxPlanLimitsJson: "",
      sandboxFleetLimitsJson: "",
    };
    // No bound configured: every organization is on the unbounded `none` tier.
    expect(unownedSandboxCreateIssue(base)).toBeNull();
    for (const configured of [
      { subscriptionPlansEnabled: true },
      { sandboxPlanLimitsJson: '{"none":{"runningBoxesPerOrganization":1}}' },
      { sandboxFleetLimitsJson: '{"unpaidRunningBoxes":3}' },
    ]) {
      expect(unownedSandboxCreateIssue({ ...base, ...configured })).toContain(
        "OPENGENI_SANDBOX_OWNERSHIP_ENABLED must be true",
      );
      // Lease admission applies the bounds; a deployment without boxes has none.
      expect(
        unownedSandboxCreateIssue({ ...base, ...configured, sandboxOwnershipEnabled: true }),
      ).toBeNull();
      expect(
        unownedSandboxCreateIssue({ ...base, ...configured, sandboxBackend: "none" }),
      ).toBeNull();
    }
  });

  test("startup refuses compute bounds without sandbox ownership", () => {
    expect(() =>
      getSettings({
        OPENGENI_SANDBOX_BACKEND: "docker",
        OPENGENI_SUBSCRIPTION_PLANS_ENABLED: "true",
      }),
    ).toThrow("OPENGENI_SANDBOX_OWNERSHIP_ENABLED must be true");
    expect(
      getSettings({
        OPENGENI_SANDBOX_BACKEND: "docker",
        OPENGENI_SUBSCRIPTION_PLANS_ENABLED: "true",
        OPENGENI_SANDBOX_OWNERSHIP_ENABLED: "true",
      }).sandboxOwnershipEnabled,
    ).toBe(true);
  });
});
