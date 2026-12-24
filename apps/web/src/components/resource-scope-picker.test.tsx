import { expect, test } from "bun:test";

import { resourceScopeLabel } from "./resource-scope-picker";

test("resource scopes use one set of labels", () => {
  expect(resourceScopeLabel("organization")).toBe("Organization");
  expect(resourceScopeLabel("workspace")).toBe("Workspace");
  expect(resourceScopeLabel("user")).toBe("Only me");
});
