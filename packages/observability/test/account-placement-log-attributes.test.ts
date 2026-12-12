import { expect, test } from "bun:test";
import { createObservability } from "../src";

test("structured logs keep managed account placement attributes within their grammars", () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    const observability = createObservability(
      { observabilityStructuredLogs: true, serviceName: "opengeni", environment: "test" } as never,
      { component: "api" },
    );
    observability.info("Managed account created", {
      managedAuthUserId: "16e65c08-20f7-4fd8-b74e-497b38cf0eed",
      placementOrganizationId: "0b1c2d3e-4f50-4617-8899-aabbccddeeff",
      placementVia: "default_organization",
    });
    observability.info("Managed account created", {
      managedAuthUserId: "16e65c08-20f7-4fd8-b74e-497b38cf0eed",
      placementOrganizationId: "none",
      placementVia: "onboarding",
    });
    // Anything outside the grammars is dropped, never published.
    observability.info("Managed account created", {
      managedAuthUserId: "person@example.com",
      placementOrganizationId: "Staff organization",
      placementVia: "person@example.com",
    });
  } finally {
    console.log = original;
  }
  const [joined, onboarding, rejected] = lines.map(
    (line) => JSON.parse(line) as Record<string, unknown>,
  );
  expect(joined).toMatchObject({
    managedAuthUserId: "16e65c08-20f7-4fd8-b74e-497b38cf0eed",
    placementOrganizationId: "0b1c2d3e-4f50-4617-8899-aabbccddeeff",
    placementVia: "default_organization",
  });
  expect(onboarding).toMatchObject({ placementOrganizationId: "none", placementVia: "onboarding" });
  expect(rejected).not.toHaveProperty("managedAuthUserId");
  expect(rejected).not.toHaveProperty("placementOrganizationId");
  expect(rejected).not.toHaveProperty("placementVia");
  expect(JSON.stringify(lines)).not.toContain("person@example.com");
});
