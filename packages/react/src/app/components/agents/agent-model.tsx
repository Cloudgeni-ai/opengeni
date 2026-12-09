/**
 * "Model" in an agent's Settings: the model and the reasoning level its chats
 * and triggers run on unless one chooses another. Each is its own setting, so
 * an agent can keep the workspace default model and still reason harder.
 * Without either it follows the workspace default, as agents always did.
 */
import { useState } from "react";
import type { Agent, ReasoningEffort, UpdateAgentRequest } from "@opengeni/sdk";

import { userErrorText } from "../../../ui/api-error";
import { DetailSection } from "../../../ui/detail-sheet";
import type { SelectOption } from "../../../ui/select-menu";
import { SettingRow } from "../../../ui/setting-row";
import { useAppContext } from "../../app-context";
import { agentErrorCode } from "../../lib/agents";
import { EFFORT_ORDER, fittedReasoningEffort } from "../../lib/composer-agent-model";
import { t } from "../../lib/console-text";
import { modelPayerHint } from "../../lib/model-payer";
import {
  defaultEffortForModel,
  effortOptionsForModel,
  findPickerRow,
  labelReasoningEffort,
  modelOffersEffortChoice,
  type PickerModelRow,
} from "../../../model-policy";
import { toast } from "../../lib/toast";
import { useWorkspaceModelCatalog } from "../../lib/use-workspace-model-catalog";
import { RowSelect } from "../settings/row-select";

/** The select's value for "no model of its own". */
export const AGENT_MODEL_DEFAULT = "default";

const VERSION_CONFLICT = "This agent changed. Refresh and try again.";
export const AGENT_MODEL_EDITORS_ONLY = "Only people who can edit this agent can change this.";
export const AGENT_MODEL_UNAVAILABLE =
  "This workspace doesn't offer this model now, so the workspace default is used.";

/** "GPT-6 Sol", or the id of a model the workspace no longer lists. */
export function agentModelLabel(rows: readonly PickerModelRow[], model: string): string {
  return findPickerRow([...rows], model)?.label ?? model;
}

/**
 * What the agent page says under Model: its own model's name or the workspace
 * default, then its own reasoning level when it has one.
 */
export function agentModelSummary(
  agent: Pick<Agent, "model" | "reasoningEffort">,
  rows: readonly PickerModelRow[],
): string {
  const model = agent.model ? agentModelLabel(rows, agent.model) : "Workspace default";
  return agent.reasoningEffort
    ? `${model} · ${labelReasoningEffort(t, agent.reasoningEffort)}`
    : model;
}

/**
 * The reasoning levels to choose from: the ones the model its work runs on
 * offers, and the agent's saved level even when that model doesn't offer it.
 */
export function agentReasoningLevels(
  row: PickerModelRow | null,
  saved: ReasoningEffort | null,
): ReasoningEffort[] {
  const offered =
    row && modelOffersEffortChoice(row.catalog) ? effortOptionsForModel(row.catalog) : [];
  if (!saved || offered.includes(saved)) return offered;
  return EFFORT_ORDER.filter((effort) => effort === saved || offered.includes(effort));
}

/** The models to choose from: the workspace default first, then the catalog. */
export function agentModelOptions(input: {
  rows: readonly PickerModelRow[];
  defaultModel: string | null;
  /** The agent's saved model, kept in the list even when the catalog dropped it. */
  saved: string | null;
}): SelectOption[] {
  const defaultRow = input.defaultModel ? findPickerRow([...input.rows], input.defaultModel) : null;
  const options: SelectOption[] = [
    {
      value: AGENT_MODEL_DEFAULT,
      label: "Workspace default",
      ...(defaultRow ? { meta: defaultRow.label } : {}),
    },
    ...input.rows.map((row) => ({
      value: row.id,
      label: row.label,
      meta: modelPayerHint(row),
      group: row.billingClassLabel,
      ...(row.selectable || row.id === input.saved
        ? {}
        : { disabled: true, disabledReason: row.unavailableReason ?? "Not available here." }),
    })),
  ];
  if (input.saved && !findPickerRow([...input.rows], input.saved)) {
    options.push({ value: input.saved, label: input.saved, meta: "Not available" });
  }
  return options;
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
  const { client } = useAppContext();
  const catalog = useWorkspaceModelCatalog(workspaceId);
  const [pending, setPending] = useState(false);
  const canEdit = agent.viewer.canEdit;
  const row = agent.model ? findPickerRow(catalog.rows, agent.model) : null;
  const dropped = agent.model !== null && !catalog.loading && !catalog.error && row === null;
  // The model its reasoning level is for: its own, or the workspace default.
  const defaultSelection = catalog.defaultSelection;
  const levelRow =
    row ?? (defaultSelection ? findPickerRow(catalog.rows, defaultSelection.model) : null);
  const levels = agentReasoningLevels(levelRow, agent.reasoningEffort);
  const followed = row
    ? defaultEffortForModel(row.catalog)
    : (defaultSelection?.reasoningEffort ?? null);
  const fitted =
    levelRow && agent.reasoningEffort && followed
      ? fittedReasoningEffort(levelRow, agent.reasoningEffort, followed)
      : agent.reasoningEffort;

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

  // No section title: the "Model" row already names it.
  return (
    <DetailSection>
      <SettingRow
        label="Model"
        description={
          dropped
            ? AGENT_MODEL_UNAVAILABLE
            : "For its chats and triggers, unless one chooses another."
        }
        controlWidth="select"
        data-agent-model=""
        control={
          <RowSelect
            options={agentModelOptions({
              rows: catalog.rows,
              defaultModel: catalog.defaultSelection?.model ?? null,
              saved: agent.model,
            })}
            value={agent.model ?? AGENT_MODEL_DEFAULT}
            disabled={!canEdit || pending}
            {...(canEdit ? {} : { disabledReason: AGENT_MODEL_EDITORS_ONLY })}
            onValueChange={(next) => {
              if (next === (agent.model ?? AGENT_MODEL_DEFAULT)) return;
              save({ model: next === AGENT_MODEL_DEFAULT ? null : next });
            }}
          />
        }
      />
      {levels.length > 0 ? (
        <SettingRow
          label="Reasoning"
          {...(levelRow && fitted && fitted !== agent.reasoningEffort
            ? {
                description: `${levelRow.label} doesn't offer this level, so it uses ${labelReasoningEffort(t, fitted)}.`,
              }
            : {})}
          controlWidth="select"
          data-agent-reasoning=""
          control={
            <RowSelect
              options={[
                {
                  value: AGENT_MODEL_DEFAULT,
                  label: row ? "Model default" : "Workspace default",
                  ...(followed ? { meta: labelReasoningEffort(t, followed) } : {}),
                },
                ...levels.map((effort) => ({
                  value: effort as string,
                  label: labelReasoningEffort(t, effort),
                })),
              ]}
              value={agent.reasoningEffort ?? AGENT_MODEL_DEFAULT}
              disabled={!canEdit || pending}
              {...(canEdit ? {} : { disabledReason: AGENT_MODEL_EDITORS_ONLY })}
              onValueChange={(next) => {
                if (next === (agent.reasoningEffort ?? AGENT_MODEL_DEFAULT)) return;
                save({
                  reasoningEffort: next === AGENT_MODEL_DEFAULT ? null : (next as ReasoningEffort),
                });
              }}
            />
          }
        />
      ) : null}
    </DetailSection>
  );
}
