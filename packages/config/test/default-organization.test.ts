import { expect, test } from "bun:test";
import { getSettings } from "../src";

// OPENGENI_DEFAULT_ORGANIZATION_ID (docs/deployment.md, "One organization for
// everyone who signs in").
const managed = {
  OPENGENI_ENVIRONMENT: "test",
  OPENGENI_PRODUCT_ACCESS_MODE: "managed",
  OPENGENI_PUBLIC_BASE_URL: "https://app.example.test",
  OPENGENI_BETTER_AUTH_SECRET: "better-auth-secret",
  OPENGENI_DELEGATION_SECRET: "delegation-secret",
};
const organizationId = "0b1c2d3e-4f50-4617-8899-aabbccddeeff";

test("unset leaves both settings undefined", () => {
  const settings = getSettings(managed);
  expect(settings.defaultOrganizationId).toBeUndefined();
  expect(settings.defaultOrganizationEmailDomains).toBeUndefined();
  expect(
    getSettings({ ...managed, OPENGENI_DEFAULT_ORGANIZATION_ID: "" }).defaultOrganizationId,
  ).toBeUndefined();
});

test("parses and normalizes the organization id and domain list", () => {
  const settings = getSettings({
    ...managed,
    OPENGENI_DEFAULT_ORGANIZATION_ID: ` ${organizationId.toUpperCase()} `,
    OPENGENI_DEFAULT_ORGANIZATION_EMAIL_DOMAINS: " Example.COM, staff.example.org ",
  });
  expect(settings.defaultOrganizationId).toBe(organizationId);
  expect(settings.defaultOrganizationEmailDomains).toEqual(["example.com", "staff.example.org"]);
});

test("a malformed value fails at startup", () => {
  for (const value of ["staff", "org_123", `${organizationId}x`]) {
    expect(() => getSettings({ ...managed, OPENGENI_DEFAULT_ORGANIZATION_ID: value })).toThrow(
      /OPENGENI_DEFAULT_ORGANIZATION_ID must be an organization id/,
    );
  }
  for (const value of ["", " ", "*", "@example.com", "example", "example.com,", "a b.com"]) {
    expect(() =>
      getSettings({
        ...managed,
        OPENGENI_DEFAULT_ORGANIZATION_ID: organizationId,
        OPENGENI_DEFAULT_ORGANIZATION_EMAIL_DOMAINS: value,
      }),
    ).toThrow();
  }
});

test("domains need an organization, and the organization needs managed mode", () => {
  expect(() =>
    getSettings({ ...managed, OPENGENI_DEFAULT_ORGANIZATION_EMAIL_DOMAINS: "example.com" }),
  ).toThrow(
    /OPENGENI_DEFAULT_ORGANIZATION_EMAIL_DOMAINS requires OPENGENI_DEFAULT_ORGANIZATION_ID/,
  );
  expect(() =>
    getSettings({
      OPENGENI_ENVIRONMENT: "test",
      OPENGENI_PRODUCT_ACCESS_MODE: "configured",
      OPENGENI_DEFAULT_ORGANIZATION_ID: organizationId,
    }),
  ).toThrow(/OPENGENI_DEFAULT_ORGANIZATION_ID requires OPENGENI_PRODUCT_ACCESS_MODE=managed/);
});
