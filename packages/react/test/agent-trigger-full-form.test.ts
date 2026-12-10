import { expect, test } from "bun:test";

import { agentTriggerFullFormState } from "../src/app/components/agents/agent-trigger-dialog";

test("Open full form keeps Runs as: The workspace, and only that choice", () => {
  expect(agentTriggerFullFormState({ runAs: "workspace" })).toEqual({
    state: {
      agentTriggerStart: {
        note: undefined,
        chat: undefined,
        repositories: undefined,
        runAs: "workspace",
      },
    },
  });
  // You is the form's default, so nothing is carried for it.
  expect(agentTriggerFullFormState({ runAs: "creator" })).toEqual({});
  expect(agentTriggerFullFormState({ note: "Hi", runAs: "creator" })).toEqual({
    state: {
      agentTriggerStart: {
        note: "Hi",
        chat: undefined,
        repositories: undefined,
        runAs: undefined,
      },
    },
  });
});
