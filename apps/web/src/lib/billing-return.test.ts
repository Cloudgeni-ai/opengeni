import { expect, test } from "bun:test";

import { billingReturnDestination, billingReturnWorkspaceId } from "./billing-return";
import { consoleHostRedirectPath, parseConsoleSearch } from "./console-route";

const workspaces = [
  { id: "a-1", accountId: "org-a" },
  { id: "b-1", accountId: "org-b" },
  { id: "b-2", accountId: "org-b" },
];

test("a return that names an organization opens that organization's Billing", () => {
  const base = { workspaces, grantedWorkspaceId: undefined };
  // The default workspace belongs to another organization.
  expect(billingReturnWorkspaceId({ ...base, defaultWorkspaceId: "a-1", accountId: "org-b" })).toBe(
    "b-1",
  );
  // The default workspace is kept when it belongs to the named organization.
  expect(billingReturnWorkspaceId({ ...base, defaultWorkspaceId: "b-2", accountId: "org-b" })).toBe(
    "b-2",
  );
});

test("a return that names no organization, or one out of reach, opens the default", () => {
  const base = { workspaces, grantedWorkspaceId: "granted" };
  expect(
    billingReturnWorkspaceId({ ...base, defaultWorkspaceId: "a-1", accountId: undefined }),
  ).toBe("a-1");
  expect(billingReturnWorkspaceId({ ...base, defaultWorkspaceId: "a-1", accountId: "org-c" })).toBe(
    "a-1",
  );
  expect(
    billingReturnWorkspaceId({ ...base, defaultWorkspaceId: null, accountId: undefined }),
  ).toBe("a-1");
  expect(
    billingReturnWorkspaceId({
      defaultWorkspaceId: null,
      workspaces: [],
      grantedWorkspaceId: "granted",
      accountId: "org-b",
    }),
  ).toBe("granted");
});

test("on a Console host a return that names its organization opens that organization's Usage", () => {
  const orgA = "11111111-1111-4111-8111-111111111111";
  const orgB = "22222222-2222-4222-8222-222222222222";
  const owned = [
    { id: "a-1", accountId: orgA },
    { id: "b-1", accountId: orgB },
  ];
  const base = { workspaces: owned, defaultWorkspaceId: "a-1", grantedWorkspaceId: undefined };
  const destination = billingReturnDestination({ ...base, consoleHost: true, accountId: orgB });
  expect(destination).toEqual({ page: "console-usage", org: orgB });
  // The host leaves that page alone, and Console reads the organization from it.
  expect(
    consoleHostRedirectPath(
      "console.opengeni.ai",
      "/console/usage",
      `?org=${orgB}&checkout=success`,
    ),
  ).toBeNull();
  expect(parseConsoleSearch({ org: orgB })).toEqual({ org: orgB });
  // The workspace's Billing page would lose it on this host.
  expect(
    consoleHostRedirectPath(
      "console.opengeni.ai",
      "/workspaces/b-1/organization",
      "?section=billing",
    ),
  ).toBe("/console/usage");

  // A return that names none, or one out of reach, keeps the workspace's Billing.
  expect(billingReturnDestination({ ...base, consoleHost: true, accountId: undefined })).toEqual({
    page: "billing",
    workspaceId: "a-1",
  });
  expect(
    billingReturnDestination({
      ...base,
      consoleHost: true,
      accountId: "33333333-3333-4333-8333-333333333333",
    }),
  ).toEqual({ page: "billing", workspaceId: "a-1" });
  // The app host opens the named organization's Billing through its workspace.
  expect(billingReturnDestination({ ...base, consoleHost: false, accountId: orgB })).toEqual({
    page: "billing",
    workspaceId: "b-1",
  });
  expect(
    billingReturnDestination({
      consoleHost: false,
      workspaces: [],
      defaultWorkspaceId: null,
      grantedWorkspaceId: undefined,
      accountId: orgB,
    }),
  ).toBeNull();
});
