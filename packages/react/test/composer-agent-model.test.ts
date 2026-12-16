import { expect, test } from "bun:test";

import {
  composerAgentModelStep,
  fittedReasoningEffort,
  followedModelSelection,
} from "../src/app/lib/composer-agent-model";
import type { PickerModelRow } from "../src/app/lib/model-policy";

function row(id: string, efforts: string[], selectable = true): PickerModelRow {
  return {
    id,
    label: id,
    billingClass: "codex_subscription",
    billingClassLabel: "ChatGPT",
    selectable,
    unavailableReason: selectable ? null : "Connect it first",
    provider: "codex",
    providerLabel: "codex",
    catalog: {
      id,
      capabilities: { reasoning: { efforts, defaultEffort: efforts[0], runnable: true } },
    },
  } as unknown as PickerModelRow;
}

const rows = [
  row("sol", ["medium", "high"]),
  row("luna", ["low", "medium", "high"]),
  row("off", ["low"], false),
];
const defaultSelection = { model: "luna", reasoningEffort: "low", source: "workspace" } as const;
const base = {
  agentLoading: false,
  modelProvided: false as boolean | undefined,
  rows,
  current: { model: "luna", effort: "low" as const },
  defaultSelection,
  applied: false,
};

test("an agent's own model replaces the default, with its reasoning level or the model's own", () => {
  const withLevel = composerAgentModelStep({
    ...base,
    agent: { model: "sol", reasoningEffort: "high" },
  });
  expect(withLevel.set?.row.id).toBe("sol");
  expect(withLevel.set?.effort).toBe("high");
  expect(withLevel.applied).toBe(true);
  // A level above what the model offers comes down to its highest; none uses its default.
  expect(
    composerAgentModelStep({ ...base, agent: { model: "sol", reasoningEffort: "max" } }).set
      ?.effort,
  ).toBe("high");
  expect(
    composerAgentModelStep({ ...base, agent: { model: "sol", reasoningEffort: null } }).set?.effort,
  ).toBe("medium");
});

test("an agent's reasoning level alone applies to the workspace default model", () => {
  const step = composerAgentModelStep({
    ...base,
    agent: { model: null, reasoningEffort: "high" },
  });
  expect(step.set?.row.id).toBe("luna");
  expect(step.set?.effort).toBe("high");
  expect(step.applied).toBe(true);
  // Leaving the agent brings the workspace default's own level back.
  const back = composerAgentModelStep({
    ...base,
    agent: null,
    current: { model: "luna", effort: "high" },
    applied: true,
  });
  expect(back.set?.effort).toBe("low");
  expect(back.applied).toBe(false);
  // A level that fits to the default's own changes nothing, so there is nothing to undo.
  expect(
    composerAgentModelStep({ ...base, agent: { model: null, reasoningEffort: "low" } }),
  ).toEqual({ set: null, applied: false });
});

test("nothing changes once the composer already shows the agent's model", () => {
  const step = composerAgentModelStep({
    ...base,
    agent: { model: "sol", reasoningEffort: "high" },
    current: { model: "sol", effort: "high" },
    applied: true,
  });
  expect(step).toEqual({ set: null, applied: true });
});

test("the person's own choice stays, whatever the agent prefers", () => {
  const step = composerAgentModelStep({
    ...base,
    modelProvided: true,
    agent: { model: "sol", reasoningEffort: "high" },
  });
  expect(step).toEqual({ set: null, applied: false });
});

test("leaving the agent returns to the workspace default, only if this composer left it", () => {
  const back = composerAgentModelStep({
    ...base,
    agent: null,
    current: { model: "sol", effort: "high" },
    applied: true,
  });
  expect(back.set?.row.id).toBe("luna");
  expect(back.set?.effort).toBe("low");
  expect(back.applied).toBe(false);
  // Never applied: whatever the composer shows is left alone.
  expect(
    composerAgentModelStep({ ...base, agent: null, current: { model: "sol", effort: "high" } }),
  ).toEqual({ set: null, applied: false });
});

test("a model this person can't run, or an agent still loading, changes nothing", () => {
  expect(
    composerAgentModelStep({ ...base, agent: { model: "off", reasoningEffort: null } }),
  ).toEqual({ set: null, applied: false });
  expect(
    composerAgentModelStep({ ...base, agent: { model: "missing", reasoningEffort: null } }),
  ).toEqual({ set: null, applied: false });
  expect(
    composerAgentModelStep({
      ...base,
      agentLoading: true,
      agent: null,
      current: { model: "sol", effort: "high" },
      applied: true,
    }),
  ).toEqual({ set: null, applied: true });
});

test("work that names no model follows its agent's model, else the workspace default", () => {
  const followed = (agent: Parameters<typeof followedModelSelection>[0]["agent"]) =>
    followedModelSelection({ agent, rows, defaultSelection });
  expect(followed({ model: "sol", reasoningEffort: "high" })).toEqual({
    model: "sol",
    reasoningEffort: "high",
  });
  expect(followed({ model: "sol", reasoningEffort: null })?.reasoningEffort).toBe("medium");
  // No agent, an agent without a model, or one this workspace can't select.
  expect(followed(null)).toBe(defaultSelection);
  expect(followed({ model: null, reasoningEffort: null })).toBe(defaultSelection);
  expect(followed({ model: "off", reasoningEffort: null })).toBe(defaultSelection);
  expect(followed({ model: "missing", reasoningEffort: null })).toBe(defaultSelection);
  // Its reasoning level goes with whichever model the work runs on.
  expect(followed({ model: null, reasoningEffort: "medium" })).toEqual({
    model: "luna",
    reasoningEffort: "medium",
  });
  expect(followed({ model: "off", reasoningEffort: "max" })).toEqual({
    model: "luna",
    reasoningEffort: "high",
  });
  // A level below everything the default model offers keeps the workspace's
  // level, as the server does, never the model's own default.
  expect(
    followedModelSelection({
      agent: { model: null, reasoningEffort: "low" },
      rows,
      // Sol's own default is medium; the workspace chose high for it.
      defaultSelection: { model: "sol", reasoningEffort: "high" },
    }),
  ).toEqual({ model: "sol", reasoningEffort: "high" });
});

test("a level is fitted to the model: itself, else the highest below it, else the fallback", () => {
  const sol = rows[0]!;
  expect(fittedReasoningEffort(sol, "high", "medium")).toBe("high");
  expect(fittedReasoningEffort(sol, "max", "medium")).toBe("high");
  expect(fittedReasoningEffort(sol, "low", "medium")).toBe("medium");
});
