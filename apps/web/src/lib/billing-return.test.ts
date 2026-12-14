import { expect, test } from "bun:test";

import { billingReturnWorkspaceId } from "./billing-return";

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
