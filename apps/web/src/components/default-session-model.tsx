import { t } from "@opengeni/react/app/lib/console-text";
import { resolveWorkspaceSessionDefaults } from "@opengeni/contracts";
import type { DefaultModelSelectionSource, WorkspaceModelCatalogModel } from "@opengeni/sdk";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { payerShortLabel } from "@opengeni/react/app/components/models/models-ui";
import { ModelPicker } from "@opengeni/react/app/components/pickers";
import { buttonVariants } from "@opengeni/react/ui/button";
import { SettingRow } from "@opengeni/react/ui/setting-row";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { useAppContext } from "@opengeni/react/app/app-context";
import {
  availabilityReasonLabel,
  billingClassForModel,
  billingClassLabel,
  payerSummaryForModel,
  type PickerModelRow,
} from "@opengeni/react/app/lib/model-policy";
import { initialReasoningEffort } from "@opengeni/react/app/lib/session-tools";
import { useWorkspaceModelCatalog } from "@opengeni/react/app/lib/use-workspace-model-catalog";
import { cn } from "@opengeni/react/app/lib/utils";
import type { OrganizationModelDefaultsState } from "@/components/models/use-organization-model-defaults";
import type { IntelligenceEffort } from "@opengeni/react/app/lib/session-tools";

type Draft = { model: string; reasoningEffort: IntelligenceEffort };

/** How an unsaved workspace default is chosen, in plain words. */
function automaticDefaultNote(source: DefaultModelSelectionSource | undefined): string {
  switch (source) {
    case "organization":
      return "Uses the default.";
    case "subscription":
      return "Picked from your connected subscription until you choose one.";
    case "credits":
      return "Picked for your Opengeni credits until you choose one.";
    default:
      return "The deployment's default until you choose one.";
  }
}

/** A small text button inside a row's description, like "Use default". */
function InlineAction({ children, onClick }: { children: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded-sm font-medium og-link focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring/55 pointer-coarse:min-h-11"
    >
      {children}
    </button>
  );
}

/**
 * Picker rows for the default-model row. The shared picker only lists models
 * whose credentials are ready, but the current default may be one that can't
 * run yet (e.g. Opengeni credits without a balance). Keep that real catalog
 * entry visible as an unselectable row so the trigger shows its label and
 * payment source instead of a raw id.
 */
export function defaultModelPickerRows(
  rows: PickerModelRow[],
  models: WorkspaceModelCatalogModel[],
  modelId: string,
): PickerModelRow[] {
  if (rows.some((row) => row.id === modelId)) return rows;
  const catalog = models.find((model) => model.id === modelId);
  if (!catalog) return rows;
  const billingClass = billingClassForModel(catalog);
  return [
    ...rows,
    {
      id: catalog.id,
      label: catalog.label,
      ...(catalog.shortLabel ? { shortLabel: catalog.shortLabel } : {}),
      billingClass,
      billingClassLabel: billingClassLabel(t, billingClass),
      selectable: false,
      unavailableReason: availabilityReasonLabel(t, catalog.availability.reason) ?? "Unavailable",
      provider: catalog.provider,
      providerLabel: catalog.providerLabel,
      catalog,
    },
  ];
}

/** One line naming the default, who pays for it, and whether it can run now. */
export function defaultModelSummary(
  models: WorkspaceModelCatalogModel[],
  modelId: string,
): { text: string; unavailable: string | null } | null {
  const catalog = models.find((model) => model.id === modelId);
  if (!catalog) return null;
  const runnable =
    catalog.credentialReadiness.status === "ready" && catalog.availability.selectable;
  return {
    text: `${catalog.label} · ${payerSummaryForModel(t, catalog)}`,
    unavailable: runnable
      ? null
      : `Can't run right now: ${
          availabilityReasonLabel(t, catalog.availability.reason) ?? "Unavailable"
        }`,
  };
}

/**
 * The default model for new chats and new scheduled tasks: one workspace's,
 * which follows its organization's until it saves its own, or (with
 * `organizationDefaults`) the organization's default for every workspace.
 */
export function DefaultSessionModelPreferenceRow(props: {
  /** The workspace whose default this is, or whose models the organization's default lists. */
  workspaceId: string;
  canManage: boolean;
  /**
   * Who pays for the default, in words: "paid with Acme's Opengeni credits".
   * The trigger already names the model and its payment source; this says whose.
   */
  describePayer?: ((model: WorkspaceModelCatalogModel) => string) | undefined;
  /** Names the organization a workspace follows. */
  organizationName?: string | undefined;
  /** Edit the organization's default for every workspace instead. */
  organizationDefaults?: OrganizationModelDefaultsState | undefined;
}) {
  const context = useAppContext();
  const catalog = useWorkspaceModelCatalog(props.workspaceId);
  const workspace = context.workspaces.find((candidate) => candidate.id === props.workspaceId);
  const organizationScope = props.organizationDefaults !== undefined;
  const configured = organizationScope
    ? (props.organizationDefaults?.defaults?.sessionDefaults ?? null)
    : resolveWorkspaceSessionDefaults(workspace?.settings);
  // Without a saved default, show what new chats actually get: the server
  // resolves the organization's default, then a connected subscription, then
  // credits, then the deployment model. The organization's own row only
  // shows the automatic part, never one workspace's own choice.
  const resolved = catalog.defaultSelection;
  const automatic =
    organizationScope && (resolved?.source === "workspace" || resolved?.source === "organization")
      ? null
      : resolved;
  const effective: Draft = {
    model: configured?.model ?? automatic?.model ?? context.clientConfig.defaultModel,
    reasoningEffort:
      configured?.reasoningEffort ??
      automatic?.reasoningEffort ??
      initialReasoningEffort(context.clientConfig),
  };
  const [draft, setDraft] = useState<Draft>(effective);
  const draftRef = useRef(draft);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const next = {
      model: configured?.model ?? automatic?.model ?? context.clientConfig.defaultModel,
      reasoningEffort:
        configured?.reasoningEffort ??
        automatic?.reasoningEffort ??
        initialReasoningEffort(context.clientConfig),
    };
    draftRef.current = next;
    setDraft(next);
  }, [
    automatic?.model,
    automatic?.reasoningEffort,
    configured?.model,
    configured?.reasoningEffort,
    context.clientConfig,
  ]);

  const pickerRows = defaultModelPickerRows(catalog.rows, catalog.models, draft.model);

  function updateDraft(next: Draft) {
    draftRef.current = next;
    setDraft(next);
  }

  /** Saves a default, or null to follow the organization (or the automatic choice) again. */
  async function persist(next: Draft | null): Promise<boolean> {
    if (props.organizationDefaults) {
      try {
        await props.organizationDefaults.update({ sessionDefaults: next });
        return true;
      } catch (caught) {
        toast.error(userErrorText(caught, "Couldn't save the default model. Try again."));
        return false;
      }
    }
    return Boolean(
      await context.updateWorkspaceSettings(props.workspaceId, { sessionDefaults: next }),
    );
  }

  async function save(reasoningEffort: IntelligenceEffort) {
    const next = { ...draftRef.current, reasoningEffort };
    updateDraft(next);
    setSaving(true);
    try {
      if (await persist(next)) {
        toast.success("Default model updated");
      } else {
        updateDraft(effective);
      }
    } finally {
      setSaving(false);
    }
  }

  async function reset() {
    setSaving(true);
    try {
      if (await persist(null)) {
        toast.success(
          organizationScope
            ? "Default model is automatic again"
            : "Default model is back to the default",
        );
        if (!organizationScope) await catalog.refresh();
      }
    } finally {
      setSaving(false);
    }
  }

  const selected = pickerRows.find((row) => row.id === draft.model) ?? null;
  const selectedModel = catalog.models.find((model) => model.id === draft.model) ?? null;
  const payer = selectedModel && props.describePayer ? props.describePayer(selectedModel) : null;
  const starts = organizationScope
    ? "New chats and automations in every workspace start with this model."
    : payer
      ? `New chats and automations start with this model, ${payer}.`
      : "New chats and automations start with this model.";
  // A workspace's own catalog says what can run there; the organization's
  // default is checked in each workspace instead.
  const cantRun =
    catalog.loading || catalog.error || organizationScope
      ? null
      : !selected
        ? "The current default isn't available in this workspace, so new work can't start with it. Pick another model."
        : !selected.selectable
          ? `${selected.label} can't run right now${
              selected.unavailableReason
                ? `: ${selected.unavailableReason.toLocaleLowerCase()}`
                : ""
            }. Pick another model.`
          : null;

  return (
    <SettingRow
      label="Default model"
      controlWidth="auto"
      description={
        configured ? (
          <>
            {starts}{" "}
            {organizationScope
              ? null
              : props.organizationName
                ? "Changed for this workspace."
                : null}
            {props.canManage && !saving && (organizationScope || props.organizationName) ? (
              <>
                {" "}
                <InlineAction onClick={() => void reset()}>
                  {organizationScope ? "Make automatic" : "Use the default"}
                </InlineAction>
              </>
            ) : null}
          </>
        ) : organizationScope ? (
          `${starts} Automatic until you choose one: a connected subscription, then Opengeni credits, then this server’s default.`
        ) : (
          `${starts} ${automaticDefaultNote(automatic?.source)}`
        )
      }
      error={cantRun}
      hint={saving ? "Saving…" : undefined}
      control={
        <ModelPicker
          rows={pickerRows}
          onOpenChange={(open) => {
            if (open) void catalog.refresh();
          }}
          model={draft.model}
          // The saved or automatic default stays listed while a change saves.
          keepVisible={[effective.model]}
          effort={draft.reasoningEffort}
          latencyMode="standard"
          allowLatencyMode={false}
          disabled={!props.canManage || saving}
          loading={catalog.loading}
          error={catalog.error}
          messages={{ label: "Default model and reasoning" }}
          // Models settings keeps its scope-aware presentation.
          collapseScopes={false}
          triggerStyle="field"
          triggerMeta={selected ? payerShortLabel(selected) : null}
          // The secondary button's exact look, so every control on the row matches.
          className={cn(
            buttonVariants({ variant: "outline", size: "sm" }),
            "max-w-full min-w-[180px] justify-start gap-2 rounded-[10px] px-2.5 pointer-coarse:h-11",
          )}
          onModelChange={(model) => updateDraft({ ...draftRef.current, model })}
          onEffortChange={(effort) => void save(effort)}
          onLatencyModeChange={() => {}}
        />
      }
    />
  );
}
