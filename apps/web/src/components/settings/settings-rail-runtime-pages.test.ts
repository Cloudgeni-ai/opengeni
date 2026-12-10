import { describe, expect, test } from "bun:test";

import { organizationPagesFoundOnlyBySearch, runtimePages } from "./settings-rail";

describe("the runtime pages", () => {
  test("include This computer only inside a desktop app that offers it", () => {
    expect(runtimePages(false).map((page) => page.label)).toEqual([
      "Secrets",
      "Machines",
      "Sandbox environments",
    ]);
    expect(runtimePages(true).map((page) => page.label)).toEqual([
      "Secrets",
      "Machines",
      "Sandbox environments",
      "This computer",
    ]);
  });
});

describe("organization pages found only by search", () => {
  test("are the simplified interface's unlisted pages the person may open", () => {
    const visible = new Set(["general", "people", "models", "integrations", "security"]);
    expect(organizationPagesFoundOnlyBySearch(true, visible, false).map((item) => item.id)).toEqual(
      ["models", "integrations", "security"],
    );
    // Security & data is in the rail when it holds single sign-on.
    expect(organizationPagesFoundOnlyBySearch(true, visible, true).map((item) => item.id)).toEqual([
      "models",
      "integrations",
    ]);
    // A member who can't open Models doesn't find it.
    expect(organizationPagesFoundOnlyBySearch(true, new Set(["general"]), false)).toEqual([]);
    expect(organizationPagesFoundOnlyBySearch(false, visible, false)).toEqual([]);
  });
});
