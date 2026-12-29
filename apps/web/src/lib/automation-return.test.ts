import { expect, test } from "bun:test";
import { automationListReturn, automationPageReturn } from "./automation-return";

const origin = { from: "/workspaces/acme/state?view=external", fromLabel: "External knowledge" };

test("nested automation pages preserve the list origin independently of the duplication source", () => {
  const detail = automationPageReturn(origin);
  const duplicate = {
    ...automationPageReturn(detail),
    from: "11111111-1111-4111-8111-111111111111",
  };
  expect(automationPageReturn(duplicate)).toEqual(detail);
  expect(automationListReturn(duplicate)).toEqual(origin);
  expect(automationPageReturn({ from: duplicate.from })).toEqual({});
});

test("missing or unsafe automation origins produce no return link", () => {
  for (const search of [
    {},
    { capabilitiesFrom: origin.from },
    { capabilitiesFrom: "//example.org", capabilitiesFromLabel: "External knowledge" },
  ]) {
    expect(automationListReturn(search)).toEqual({});
    expect(automationPageReturn(search)).toEqual({});
  }
});
