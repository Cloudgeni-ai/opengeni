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
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../../../ui/tooltip";
import { useAppContext } from "../../app-context";
import { agentErrorCode } from "../../lib/agents";
import { fittedReasoningEffort } from "../../lib/composer-agent-model";
import { t } from "../../lib/console-text";
import { modelPayerHint } from "../../lib/model-payer";
import { cn } from "../../lib/utils";
import { defaultEffortForModel, findPickerRow, labelReasoningEffort } from "../../../model-policy";
import { toast } from "../../lib/toast";
import { useWorkspaceModelCatalog } from "../../lib/use-workspace-model-catalog";
import { ModelPicker } from "../pickers";

const VERSION_CONFLICT = "This agent changed. Refresh and try again.";
export const AGENT_MODEL_EDITORS_ONLY = "Only people who can edit this agent can change this.";
export const AGENT_MODEL_UNAVAILABLE =
  "This workspace doesn't offer this model now, so the workspace default is used.";
export const AGENT_MODEL_INHERIT = "Workspace default";

export function AgentModel({
  agent,
  workspaceId,
  onSaved,
}: {
  agent: Agent;
  workspaceId: string;
  onSaved: (agent: Agent) => void;
}) {
  const { client } = useAppContext();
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
    client
      .updateAgent(workspaceId, agent.id, { expectedVersion: agent.version, ...change })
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

  const picker = (
    <ModelPicker
      rows={catalog.rows}
      model={agent.model ?? defaultSelection?.model ?? ""}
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
      }}
      className={cn(
        buttonVariants({ variant: "outline", size: "sm" }),
        "w-full max-w-full min-w-[180px] justify-start gap-2 rounded-[10px] px-2.5 pointer-coarse:h-11",
      )}
      onModelChange={(next) => {
        chosenModel.current = next;
      }}
      onEffortChange={(next) => {
        const model = chosenModel.current;
        chosenModel.current = null;
        if (model !== null) {
          if (model === agent.model) return;
          // A level that follows the default keeps following it on the new model.
          save(agent.reasoningEffort === null ? { model } : { model, reasoningEffort: next });
          return;
        }
        if (next !== effort) save({ reasoningEffort: next });
      }}
      onLatencyModeChange={() => {}}
    />
  );

  // One title: the section is "Model", with its description under it and the
  // picker beside it, never a "Model" row repeating the title.
  return (
    <DetailSection
      title="Model"
      description={description}
      actionWidth="select"
      action={
        <div data-agent-model="">
          {canEdit ? (
            picker
          ) : (
            <TooltipProvider delayDuration={300}>
              <Tooltip>
                <TooltipTrigger asChild>
                  {/* Disabled buttons get no pointer events; the span carries the reason. */}
                  <span
                    tabIndex={0}
                    className="block rounded-[10px] outline-hidden focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    {picker}
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top">{AGENT_MODEL_EDITORS_ONLY}</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}
        </div>
      }
    />
  );
}
