import { expect, test } from "bun:test";
import { getSettings } from "../src";

test("the apply_patch package is on by default and can be switched off", () => {
  expect(getSettings({ OPENGENI_ENV: "test" }).experimentApplyPatchThen).toBe(true);
  expect(
    getSettings({ OPENGENI_ENV: "test", OPENGENI_EXPERIMENT_APPLY_PATCH_THEN: "false" })
      .experimentApplyPatchThen,
  ).toBe(false);
});
