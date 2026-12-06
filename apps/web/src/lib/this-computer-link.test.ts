import { describe, expect, test } from "bun:test";

import { thisComputerSearchForOldLink } from "./this-computer-link";

describe("old Computer use links", () => {
  test("#dictation opens This computer's Dictation page", () => {
    expect(thisComputerSearchForOldLink("dictation")).toEqual({ view: "dictation" });
    expect(thisComputerSearchForOldLink("#dictation")).toEqual({ view: "dictation" });
  });

  test("anything else opens This computer itself", () => {
    expect(thisComputerSearchForOldLink("")).toEqual({});
    expect(thisComputerSearchForOldLink("voice")).toEqual({});
  });
});
