/**
 * A new chat started with an agent that has its own model or reasoning level
 * uses them until the person chooses another, as the server does for a chat
 * that names no model. Going back to Opengeni, or to an agent without either,
 * returns to the workspace default.
 */
import type { DefaultModelSelection, ReasoningEffort } from "@opengeni/sdk";

import {
  defaultEffortForModel,
  effortOptionsForModel,
  findPickerRow,
  type PickerModelRow,
} from "./model-policy";

/** Every reasoning level, lowest first. */
export const EFFORT_ORDER: readonly ReasoningEffort[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** An agent's own model and reasoning level; each is null when it follows the default. */
export type AgentModelChoice = { model: string | null; reasoningEffort: ReasoningEffort | null };

/**
 * A reasoning level on a model, as the server fits it: the level itself when
 * the model offers it, else the highest it offers below it, else `fallback`.
 */
export function fittedReasoningEffort(
  row: PickerModelRow,
  wanted: ReasoningEffort,
  fallback: ReasoningEffort,
): ReasoningEffort {
  const options = effortOptionsForModel(row.catalog);
  if (options.includes(wanted)) return wanted;
  const ceiling = EFFORT_ORDER.indexOf(wanted);
  return options.filter((option) => EFFORT_ORDER.indexOf(option) <= ceiling).at(-1) ?? fallback;
}

/**
 * What work that names no model runs on: its agent's own model when this
 * workspace can select it, otherwise the workspace default, with the agent's
 * own reasoning level (fitted to that model) when it has one. The server
 * decides the same way when the work starts.
 */
export function followedModelSelection(input: {
  agent: AgentModelChoice | null | undefined;
  rows: readonly PickerModelRow[];
  defaultSelection: Pick<DefaultModelSelection, "model" | "reasoningEffort"> | null;
}): { model: string; reasoningEffort: ReasoningEffort } | null {
  const rows = [...input.rows];
  const wanted = input.agent?.reasoningEffort ?? null;
  const own = input.agent?.model ? findPickerRow(rows, input.agent.model) : null;
  if (own?.selectable) {
    const fallback = defaultEffortForModel(own.catalog);
    return {
      model: own.id,
      reasoningEffort: wanted ? fittedReasoningEffort(own, wanted, fallback) : fallback,
    };
  }
  if (!input.defaultSelection || !wanted) return input.defaultSelection;
  const row = findPickerRow(rows, input.defaultSelection.model);
  if (!row) return input.defaultSelection;
  return {
    model: row.id,
    reasoningEffort: fittedReasoningEffort(row, wanted, input.defaultSelection.reasoningEffort),
  };
}

export type ComposerAgentModelStep = {
  /** The model and reasoning level to show now; null leaves the composer as it is. */
  set: { row: PickerModelRow; effort: ReasoningEffort } | null;
  /** Whether this composer is showing an agent's model or reasoning level. */
  applied: boolean;
};

export function composerAgentModelStep(input: {
  /** The chosen agent's own model and reasoning level; null for Opengeni. */
  agent: AgentModelChoice | null;
  /** The agent is still loading: what it wants isn't known yet. */
  agentLoading: boolean;
  /** True once the person chose the composer's model themselves. */
  modelProvided: boolean | undefined;
  rows: readonly PickerModelRow[];
  current: { model: string; effort: ReasoningEffort };
  defaultSelection: DefaultModelSelection | null;
  /** `applied` from the step before. */
  applied: boolean;
}): ComposerAgentModelStep {
  // The person's own choice stays, whatever the agent prefers.
  if (input.modelProvided === true) return { set: null, applied: false };
  if (input.agentLoading) return { set: null, applied: input.applied };
  const has = Boolean(input.agent?.model || input.agent?.reasoningEffort);
  // Nothing of the agent's to show, and this composer never left the default.
  if (!has && !input.applied) return { set: null, applied: false };
  const target = followedModelSelection({
    agent: has ? input.agent : null,
    rows: input.rows,
    defaultSelection: input.defaultSelection,
  });
  const row = target ? findPickerRow([...input.rows], target.model) : null;
  if (!target || !row?.selectable) return { set: null, applied: false };
  // The agent's settings changed nothing here (a model this person can't
  // run and no reasoning level): there is nothing to undo later.
  const fromAgent =
    has &&
    (target.model !== input.defaultSelection?.model ||
      target.reasoningEffort !== input.defaultSelection?.reasoningEffort);
  if (!fromAgent && !input.applied) return { set: null, applied: false };
  const same =
    input.current.model === target.model && input.current.effort === target.reasoningEffort;
  return { set: same ? null : { row, effort: target.reasoningEffort }, applied: fromAgent };
}
