import { describe, expect, test } from "bun:test";

import { runtimePages } from "./settings-rail";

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
