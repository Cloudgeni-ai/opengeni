/**
 * "Model" in an agent's Settings: the model and the reasoning level its chats
 * and automations run on unless one chooses another. It is the composer's
 * model picker, with "Workspace default" first. Without a model of its own the
 * agent follows the workspace default, as agents always did, and it can still
 * reason at its own level on that model.
 */
import { useRef, useState } from "react";
import type { Agent, ReasoningEffort, UpdateAgentRequest } from "@opengeni/sdk";

import { userErrorText } from "../../../ui/api-error";
import { buttonVariants } from "../../../ui/button";
import { DetailSection } from "../../../ui/detail-sheet";
import { agentErrorCode } from "../../lib/agents";
import { fittedReasoningEffort } from "../../lib/composer-agent-model";
import { t } from "../../lib/console-text";
import { modelPayerHint } from "../../lib/model-payer";
import { cn } from "../../lib/utils";
import { defaultEffortForModel, findPickerRow, labelReasoningEffort } from "../../../model-policy";
import { useAgentSave } from "./agent-save-queue";
import { toast } from "../../lib/toast";
import { useWorkspaceModelCatalog } from "../../lib/use-workspace-model-catalog";
import { ModelPicker } from "../pickers";

const VERSION_CONFLICT = "This agent changed. Refresh and try again.";
export const AGENT_MODEL_EDITORS_ONLY = "Only people who can edit this agent can change this.";
export const AGENT_MODEL_UNAVAILABLE =
  "This workspace doesn't offer this model now, so the workspace default is used.";
export const AGENT_MODEL_INHERIT = "Workspace default";

export type AgentModelChange = { model?: string; reasoningEffort?: ReasoningEffort | null };

/**
 * What a choice in the agent's model picker saves, or null for no change.
 * `chosen` is the model row clicked, if any, and `next` the level reported
 * with it. Shared by agent Settings and the console agent editor.
 */
export function agentModelChange(
  rows: Parameters<typeof findPickerRow>[0],
  saved: { model: string | null; reasoningEffort: ReasoningEffort | null },
  chosen: string | null,
  next: ReasoningEffort,
): AgentModelChange | null {
  if (chosen === null) {
    // Against the saved level, so pinning the level the default uses
    // (or the shown one when the saved level isn't offered) still saves.
    return next === saved.reasoningEffort ? null : { reasoningEffort: next };
  }
  // A click on the current model's own row changes nothing.
  if (chosen === saved.model) return null;
  // A level that follows the default keeps following it on the new model.
  if (saved.reasoningEffort === null) return { model: chosen };
  // A model without levels saves none: the picker only shows a placeholder
  // there, which the server would refuse.
  const efforts = findPickerRow(rows, chosen)?.catalog.capabilities?.reasoning.efforts;
  return { model: chosen, reasoningEffort: efforts && efforts.length > 0 ? next : null };
}

export function AgentModel({
  agent,
  workspaceId,
  onSaved,
}: {
  agent: Agent;
  workspaceId: string;
  onSaved: (agent: Agent) => void;
}) {
  const saveAgent = useAgentSave(agent, workspaceId);
  const catalog = useWorkspaceModelCatalog(workspaceId);
  const [pending, setPending] = useState(false);
  // The picker reports a model choice and then its fitted level; both are one save.
  const chosenModel = useRef<string | null>(null);
  const canEdit = agent.viewer.canEdit;
  const row = agent.model ? findPickerRow(catalog.rows, agent.model) : null;
  const dropped = agent.model !== null && !catalog.loading && !catalog.error && row === null;
  // The model its work runs on: its own, or the workspace default.
  const defaultSelection = catalog.defaultSelection;
  const defaultRow = defaultSelection ? findPickerRow(catalog.rows, defaultSelection.model) : null;
  const levelRow = row ?? defaultRow;
  const followed = row
    ? defaultEffortForModel(row.catalog)
    : (defaultSelection?.reasoningEffort ?? null);
  const fitted =
    levelRow && agent.reasoningEffort && followed
      ? fittedReasoningEffort(levelRow, agent.reasoningEffort, followed)
      : agent.reasoningEffort;
  const effort: ReasoningEffort = fitted ?? followed ?? "medium";

  const save = (change: Pick<UpdateAgentRequest, "model" | "reasoningEffort">) => {
    setPending(true);
    saveAgent(change)
      .then(
        (saved) => onSaved(saved),
        (error: unknown) =>
          toast.error("Couldn't change its model", {
            description:
              agentErrorCode(error) === "agent_version_conflict"
                ? VERSION_CONFLICT
                : userErrorText(error),
          }),
      )
      .finally(() => setPending(false));
  };

  const description = dropped
    ? AGENT_MODEL_UNAVAILABLE
    : levelRow && fitted && agent.reasoningEffort && fitted !== agent.reasoningEffort
      ? `${levelRow.label} doesn't offer ${labelReasoningEffort(t, agent.reasoningEffort)}, so it uses ${labelReasoningEffort(t, fitted)}.`
      : "For its chats and automations, unless one chooses another.";
  // Said in the description, not a tooltip, so phones show it too.
  const shown = canEdit ? description : `${description} ${AGENT_MODEL_EDITORS_ONLY}`;

  const picker = (
    <ModelPicker
      rows={catalog.rows}
      model={agent.model ?? defaultSelection?.model ?? ""}
      // A choice saves at once, so the current model is the saved one.
      keepVisible={[]}
      effort={effort}
      latencyMode="standard"
      allowLatencyMode={false}
      loading={catalog.loading}
      error={catalog.error}
      disabled={!canEdit || pending}
      messages={{ label: "Model" }}
      triggerStyle="field"
      // Following the default, the trigger says so; the menu names its model.
      triggerMeta={agent.model !== null && row ? modelPayerHint(row) : null}
      inheritOption={{
        label: AGENT_MODEL_INHERIT,
        model: defaultSelection?.model ?? null,
        selected: agent.model === null,
        // Back to the workspace default: its model and its reasoning level.
        onSelect: () => {
          if (agent.model !== null || agent.reasoningEffort !== null)
            save({ model: null, reasoningEffort: null });
        },
        // The level alone back to the default's, keeping the model.
        effort: {
          label: "Default",
          selected: agent.reasoningEffort === null,
          onSelect: () => {
            if (agent.reasoningEffort !== null) save({ reasoningEffort: null });
          },
        },
      }}
      className={cn(
        buttonVariants({ variant: "outline", size: "sm" }),
        "w-full max-w-full min-w-[180px] justify-start gap-2 rounded-[10px] px-2.5 pointer-coarse:h-11",
      )}
      onModelChange={(next) => {
        chosenModel.current = next;
      }}
      onEffortChange={(next) => {
        const chosen = chosenModel.current;
        chosenModel.current = null;
        const change = agentModelChange(catalog.rows, agent, chosen, next);
        if (change) save(change);
      }}
      onLatencyModeChange={() => {}}
    />
  );

  // One title: the section is "Model", with its description under it and the
  // picker beside it, never a "Model" row repeating the title.
  return (
    <DetailSection
      title="Model"
      description={shown}
      actionWidth="select"
      action={<div data-agent-model="">{picker}</div>}
    />
  );
}
