import { expect, test } from "bun:test";
import {
  getSettings,
  managedUserEmailAdmission,
  managedUserEmailAllowed,
  managedUserEmailDomainAllowed,
} from "../src";

test("parses and normalizes an explicit email allowlist", () => {
  expect(
    getSettings({ OPENGENI_ALLOWED_USER_EMAILS: " Alice@example.com, bob@example.com " })
      .allowedUserEmails,
  ).toEqual(["alice@example.com", "bob@example.com"]);
  expect(getSettings({}).allowedUserEmails).toBeUndefined();
});
test("an explicitly empty or malformed allowlist fails closed", () => {
  for (const value of ["", " ", "*", "example.com", "alice@example.com,"]) {
    expect(() => getSettings({ OPENGENI_ALLOWED_USER_EMAILS: value })).toThrow();
  }
});
test("matches exact addresses, without domain or substring matches", () => {
  expect(managedUserEmailAllowed(undefined, "any@example.com")).toBe(true);
  expect(managedUserEmailAllowed(["alice@example.com"], "ALICE@example.com")).toBe(true);
  expect(managedUserEmailAllowed(["alice@example.com"], "alice+other@example.com")).toBe(false);
  expect(managedUserEmailAllowed(["alice@example.com"], "alice@example.com.evil.test")).toBe(false);
});

test("parses allowed domains, and a domain list restricts accounts on its own", () => {
  const settings = getSettings({
    OPENGENI_ALLOWED_USER_EMAIL_DOMAINS: " Example.com, example.org ,",
    OPENGENI_ALLOWED_USER_EMAILS: "",
  });
  expect(settings.allowedUserEmailDomains).toEqual(["example.com", "example.org"]);
  // An empty address list, so every "is the list set" check still restricts.
  expect(settings.allowedUserEmails).toEqual([]);
  expect(
    getSettings({ OPENGENI_ALLOWED_USER_EMAIL_DOMAINS: "example.com" }).allowedUserEmails,
  ).toEqual([]);
  expect(
    getSettings({
      OPENGENI_ALLOWED_USER_EMAIL_DOMAINS: "example.com",
      OPENGENI_ALLOWED_USER_EMAILS: "admin@example.net",
    }).allowedUserEmails,
  ).toEqual(["admin@example.net"]);
  expect(getSettings({}).allowedUserEmailDomains).toBeUndefined();
  expect(getSettings({}).managedAuthSignUpMicrosoftOnly).toBe(false);
});

test("refuses wildcards, addresses and empty domain lists", () => {
  for (const value of ["*.example.com", "@example.com", "a@example.com", "example", " , "]) {
    expect(() => getSettings({ OPENGENI_ALLOWED_USER_EMAIL_DOMAINS: value })).toThrow();
  }
});

test("matches a domain exactly, never a subdomain or a suffix", () => {
  expect(managedUserEmailDomainAllowed(["example.com"], " Bob@EXAMPLE.com ")).toBe(true);
  expect(managedUserEmailDomainAllowed(["example.com"], "bob@team.example.com")).toBe(false);
  expect(managedUserEmailDomainAllowed(["example.com"], "bob@notexample.com")).toBe(false);
  expect(managedUserEmailDomainAllowed(["example.com"], "bob@example.com.evil.test")).toBe(false);
  expect(managedUserEmailDomainAllowed(["example.com"], "example.com")).toBe(false);
  expect(managedUserEmailDomainAllowed(undefined, "bob@example.com")).toBe(false);
  const settings = {
    allowedUserEmails: ["admin@example.net"],
    allowedUserEmailDomains: ["example.com"],
  };
  expect(managedUserEmailAdmission(settings, "admin@example.net")).toBe("listed");
  expect(managedUserEmailAdmission(settings, "bob@example.com")).toBe("domain");
  expect(managedUserEmailAdmission(settings, "bob@example.org")).toBe(false);
  expect(managedUserEmailAdmission({}, "anyone@example.org")).toBe("open");
});

test("Microsoft-only sign-up needs Microsoft sign-in", () => {
  expect(() => getSettings({ OPENGENI_MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY: "true" })).toThrow(
    /needs Microsoft sign-in/u,
  );
  expect(
    getSettings({
      OPENGENI_ENVIRONMENT: "test",
      OPENGENI_PRODUCT_ACCESS_MODE: "managed",
      OPENGENI_PUBLIC_BASE_URL: "https://app.example.test",
      OPENGENI_BETTER_AUTH_SECRET: "better-auth-secret",
      OPENGENI_DELEGATION_SECRET: "delegation-secret",
      OPENGENI_MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY: "true",
      OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_ID: "00000000-0000-0000-0000-000000000001",
      OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_SECRET: "secret",
    }).managedAuthSignUpMicrosoftOnly,
  ).toBe(true);
});
