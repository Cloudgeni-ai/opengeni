/**
 * The model picker's presentation logic, free of any renderer: which rows show,
 * how they group and filter, and which thinking/latency controls apply. The web
 * menu and native sheets both render from this.
 */
import type { ClientModel, LatencyMode, ReasoningEffort } from "@opengeni/sdk";
import {
  coerceReasoningEffortForModel,
  effortOptionsForModel,
  findPickerRow,
  groupPickerRowsByBillingClass,
  modelFundingHint,
  newestVersionRows,
  payerSummaryForModel,
  projectClientModelRows,
  runnableLatencyModesForModel,
  scopedBillingClassLabel,
  withDistinctLabels,
  type PickerBillingClass,
  type PickerModelRow,
} from "./model-policy";
import { type OpenGeniText } from "./messages/runtime";

type ClientPickerModelRow = PickerModelRow<ClientModel>;

export type ModelPolicyPickerMessages = {
  label: string;
  loading: string;
  noModels: string;
  connectTitle: string;
  connectBody: string;
  connectAction: string;
  thinking: string;
  fast: string;
  fastRateHint: string;
  /** Label for the Standard/Fast/Ultrafast choice shown when a model offers Ultrafast. */
  speed?: string;
  standard?: string;
  ultrafast?: string;
  /** How Ultrafast counts against a ChatGPT/Codex plan's usage limits. */
  ultrafastUsageHint?: string;
  codexOnly: string;
  searchLabel?: string;
  searchPlaceholder?: string;
  currentModel?: string;
  noMatches?: string;
  unsupportedAttachments?: string;
  thinkingEffort?: string;
  selected?: string;
  free?: string;

  billingHints: Record<PickerBillingClass, string>;
};

export const defaultModelPolicyPickerMessages = (t: OpenGeniText): ModelPolicyPickerMessages => ({
  label: t("modelPickerModel.modelAndEffort"),
  loading: t("modelPickerModel.loadingModelCatalog"),
  noModels: t("modelPickerModel.noModelsAvailable"),
  connectTitle: t("modelPickerModel.connectAModel"),
  connectBody: t("modelPickerModel.useASubscriptionOrA"),
  connectAction: t("modelPickerModel.openModels"),
  thinking: t("modelPickerModel.thinking"),
  fast: t("modelPickerModel.fast"),
  fastRateHint: "2× rate",
  speed: t("modelPickerModel.speed"),
  standard: t("modelPolicy.standard"),
  ultrafast: t("modelPolicy.ultrafast"),
  ultrafastUsageHint: "8× usage",
  codexOnly: t("modelPickerModel.codexOnlySession"),
  searchLabel: t("modelPickerModel.searchModelsOrProviders"),
  searchPlaceholder: t("modelPickerModel.searchModelsOrProviders2"),
  currentModel: t("modelPickerModel.currentModel"),
  noMatches: t("modelPickerModel.noMatchingModelsTryA"),
  unsupportedAttachments: t("modelPickerModel.thisModelCannotViewThe"),
  thinkingEffort: t("modelPickerModel.thinkingEffort"),
  selected: t("modelPickerModel.selected"),
  free: t("modelPickerModel.free"),

  billingHints: {
    opengeni_credits: t("modelPickerModel.providedByOpengeni"),
    external: t("modelPickerModel.providerTermsAndLimitsApply"),
    codex_subscription: t("modelPickerModel.chatgptCodexPlan"),
    supergrok_subscription: t("modelPickerModel.supergrokXaiPlan"),
    antigravity_subscription: t("modelPickerModel.antigravityPlan"),
    cursor_subscription: t("modelPickerModel.cursorPlan"),
    claude_subscription: t("modelPickerModel.claudePlan"),
    byok: t("modelPickerModel.billedToTheConnectedProvider"),
    organization_byok: t("modelPickerModel.billedToTheConnectedProvider"),
  },
});

/** Host branding for one payment group; the icon type belongs to the renderer. */
export type ModelPickerGroupBranding<TIcon = unknown> = {
  label?: string | undefined;
  /** Omit to preserve the default; null hides the supporting text. */
  description?: string | null | undefined;
  /** Decorative, non-interactive content. Omit for the default; null hides it. */
  icon?: TIcon | undefined;
};

export type ModelPickerGroupPresentation<TIcon = unknown> = Partial<
  Record<PickerBillingClass, ModelPickerGroupBranding<TIcon>>
>;

/** The renderer-neutral inputs every picker surface shares. */
export type ModelPickerInput<TIcon = unknown> = {
  /** Hide purchase-directed hints while keeping availability and selection unchanged. */
  showPurchasePrompts?: boolean | undefined;
  groupPresentation?: ModelPickerGroupPresentation<TIcon> | undefined;
  models?: ClientModel[] | undefined;
  rows?: PickerModelRow[] | undefined;
  hasImageAttachments?: boolean | undefined;
  model: string;
  /**
   * Models the list keeps beside `model` while it shows only the newest
   * versions: the saved value when `model` is an unsaved draft.
   */
  keepVisible?: readonly string[] | undefined;
  effort: ReasoningEffort;
  latencyMode: LatencyMode;
  codexOnly?: boolean | undefined;
  collapseScopes?: boolean | undefined;
  allowLatencyMode?: boolean | undefined;
  messages?: Partial<ModelPolicyPickerMessages> | undefined;
};

/** Models settings keeps naming who is billed for a key. */
export const SCOPED_BILLING_HINTS = (
  t: OpenGeniText,
): Partial<Record<PickerBillingClass, string>> => ({
  byok: t("modelPickerModel.billedToTheWorkspaceProvider"),
  organization_byok: t("modelPickerModel.billedToTheOrganizationProvider"),
});

export function isCodexPickerModel(model: ClientModel): boolean {
  return model.id.startsWith("codex/") || model.source === "codex";
}

/** The payment group a selection the catalog no longer lists most likely belonged to. */
export function billingClassForMissingSelection(modelId: string): PickerBillingClass {
  if (modelId.startsWith("claude/")) return "claude_subscription";
  if (modelId.startsWith("workspace-claude-subscription/")) return "claude_subscription";
  if (modelId.startsWith("workspace-anthropic/")) return "byok";
  if (modelId.startsWith("organization-claude-subscription/")) return "claude_subscription";
  if (modelId.startsWith("organization-anthropic/")) return "organization_byok";
  // Every organization OpenAI or Azure OpenAI id is an organization-paid model.
  if (modelId.startsWith("organization-openai/")) return "organization_byok";
  if (modelId.startsWith("organization-azure-openai/")) return "organization_byok";
  if (modelId.startsWith("workspace-gateway/")) return "byok";
  if (modelId.startsWith("workspace-openrouter/")) return "byok";
  if (modelId.startsWith("workspace-opper/")) return "byok";
  if (/^workspace-(?:openai|azure-openai|compatible)-[^/]+\//u.test(modelId)) return "byok";
  if (/^organization-(?:gateway|openrouter|opper)\//u.test(modelId)) return "organization_byok";
  // A deployment OpenRouter or Opper ID does not encode its workspace-facing cost.
  // Missing rows therefore use the credits-safe rail instead of falsely
  // claiming that an unknown former selection was externally funded.
  if (modelId.startsWith("openrouter/")) return "opengeni_credits";
  if (modelId.startsWith("opper/")) return "opengeni_credits";
  if (modelId.startsWith("codex/")) return "codex_subscription";
  if (modelId.startsWith("supergrok/")) return "supergrok_subscription";
  if (modelId.startsWith("antigravity/")) return "antigravity_subscription";
  if (modelId.startsWith("cursor/")) return "cursor_subscription";
  return "opengeni_credits";
}

function applyCodexOnly(
  rows: ClientPickerModelRow[],
  codexOnly: boolean,
  unavailableReason: string,
): ClientPickerModelRow[] {
  if (!codexOnly) return rows;
  return rows.map((row) =>
    isCodexPickerModel(row.catalog)
      ? row
      : {
          ...row,
          selectable: false,
          unavailableReason: row.unavailableReason ?? unavailableReason,
        },
  );
}

/**
 * Host branding for a payment group. While scopes are collapsed, API keys are
 * one group, so either API-key presentation serves both.
 */
export function groupPresentationFor<TIcon>(
  props: {
    groupPresentation?: ModelPickerGroupPresentation<TIcon> | undefined;
    collapseScopes?: boolean | undefined;
  },
  billingClass: PickerBillingClass,
): ModelPickerGroupBranding<TIcon> | undefined {
  const own = props.groupPresentation?.[billingClass];
  if (own !== undefined || props.collapseScopes === false) return own;
  if (billingClass === "byok") return props.groupPresentation?.organization_byok;
  if (billingClass === "organization_byok") return props.groupPresentation?.byok;
  return undefined;
}

export function effectiveRows<TIcon>(
  t: OpenGeniText,
  props: ModelPickerInput<TIcon>,
): ClientPickerModelRow[] {
  const rows =
    props.rows !== undefined ? props.rows : projectClientModelRows(t, props.models ?? []);
  const messages = { ...defaultModelPolicyPickerMessages(t), ...props.messages };
  const available = applyCodexOnly(rows, props.codexOnly === true, messages.codexOnly);
  const scopedRows =
    props.collapseScopes === false
      ? withDistinctLabels(
          t,
          available.map((row) => {
            const scoped = {
              ...row,
              label: row.catalog.label,
              billingClassLabel: scopedBillingClassLabel(t, row.billingClass),
            };
            if (row.catalog.shortLabel) scoped.shortLabel = row.catalog.shortLabel;
            else delete scoped.shortLabel;
            return scoped;
          }),
        )
      : available;
  return scopedRows.map((row) => {
    const label = groupPresentationFor(props, row.billingClass)?.label;
    if (label === undefined && props.showPurchasePrompts !== false) return row;
    return {
      ...row,
      ...(label === undefined ? {} : { billingClassLabel: label }),
      ...(props.showPurchasePrompts === false
        ? { fundingHint: modelFundingHint(t, row.catalog, { showPurchasePrompts: false }) }
        : {}),
    };
  });
}

export type ModelPickerMenuGroup = {
  billingClass: PickerBillingClass;
  label: string;
  description: string | null;
  rows: ClientPickerModelRow[];
};

export type ModelPickerThinking = {
  efforts: ReasoningEffort[];
  value: ReasoningEffort;
  showThinking: boolean;
  /** The single Fast toggle; false when `speeds` replaces it. */
  showFast: boolean;
  /**
   * The speed choice for models that offer more than one faster mode
   * (Standard, Fast, Ultrafast), or null when the Fast toggle (or nothing) applies.
   */
  speeds: ModelPickerSpeed[] | null;
  /** The selected row cannot run, so its controls are read-only. */
  disabled: boolean;
};

export type ModelPickerSpeed = {
  id: LatencyMode;
  label: string;
  /** What the speed costs relative to Standard, or null for Standard. */
  hint: string | null;
};

export type ModelPickerMenuView = {
  messages: ModelPolicyPickerMessages;
  /** Every row, including older versions the list leaves out; for lookups. */
  rows: ClientPickerModelRow[];
  selected: ClientPickerModelRow | null;
  /** Any row can run; otherwise the surface offers to connect models instead. */
  anySelectable: boolean;
  /** Whether the query is non-empty (decides "no matches" versus "no models"). */
  searching: boolean;
  groups: ModelPickerMenuGroup[];
  matchCount: number;
  /** Thinking and Fast controls for the selected model, or null when it has none. */
  thinking: ModelPickerThinking | null;
  /** The selected model cannot view images the draft carries. */
  unsupportedAttachments: boolean;
};

/** Everything a picker menu shows for this input and search query. */
export function modelPickerMenuView<TIcon>(
  t: OpenGeniText,
  props: ModelPickerInput<TIcon>,
  query: string,
): ModelPickerMenuView {
  const messages = { ...defaultModelPolicyPickerMessages(t), ...props.messages };
  const rows = effectiveRows(t, props);
  const selected = findPickerRow(rows, props.model);
  // A redirected (alias) id is the row it now runs on.
  const currentId = selected?.id ?? props.model;
  // Older versions a newer selectable version replaces stay out of the list
  // (only rows marked for it), never the current choice.
  const keepVisible = props.keepVisible?.map((id) => findPickerRow(rows, id)?.id ?? id);
  const listed = newestVersionRows(rows, currentId, keepVisible);
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const filtered = listed.filter((row) => {
    const description = groupPresentationFor(props, row.billingClass)?.description;
    const text =
      `${row.label} ${row.id} ${row.providerLabel} ${row.billingClassLabel} ${description === undefined ? payerSummaryForModel(t, row.catalog) : (description ?? "")}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
  const matchingIds = new Set(filtered.map((row) => row.id));
  const groups = groupPickerRowsByBillingClass(t, listed, {
    codexOnly: props.codexOnly === true,
    selectedId: currentId,
    collapseScopes: props.collapseScopes !== false,
  })
    .map((group) => {
      const presentation = groupPresentationFor(props, group.billingClass);
      const override = presentation?.description;
      const defaultHint =
        props.collapseScopes === false &&
        messages.billingHints[group.billingClass] ===
          defaultModelPolicyPickerMessages(t).billingHints[group.billingClass]
          ? (SCOPED_BILLING_HINTS(t)[group.billingClass] ??
            messages.billingHints[group.billingClass])
          : messages.billingHints[group.billingClass];
      return {
        billingClass: group.billingClass,
        label: presentation?.label ?? group.label,
        rows: group.rows.filter((row) => matchingIds.has(row.id)),
        description:
          props.showPurchasePrompts === false
            ? null
            : override === undefined
              ? group.billingClass === "opengeni_credits"
                ? null
                : defaultHint
              : override,
      };
    })
    .filter((group) => group.rows.length > 0);
  const anySelectable = rows.some((row) => row.selectable);
  const unsupportedAttachments =
    props.hasImageAttachments === true &&
    selected?.catalog.capabilities?.inputModalities.includes("image") === false;
  return {
    messages,
    rows,
    selected,
    anySelectable,
    searching: words.length > 0,
    groups,
    matchCount: filtered.length,
    thinking: selected ? modelPickerThinking(props, selected, messages) : null,
    unsupportedAttachments,
  };
}

function modelPickerThinking(
  props: Pick<ModelPickerInput, "effort" | "allowLatencyMode">,
  selected: ClientPickerModelRow,
  messages: ModelPolicyPickerMessages,
): ModelPickerThinking | null {
  const efforts = effortOptionsForModel(selected.catalog);
  const showThinking =
    efforts.length > 1 && selected.catalog.capabilities?.reasoning.runnable !== false;
  const runnable =
    props.allowLatencyMode === false ? [] : runnableLatencyModesForModel(selected.catalog);
  const speeds = runnable.includes("ultrafast") ? speedOptions(selected, runnable, messages) : null;
  const showFast = speeds === null && runnable.includes("fast");
  if (!showThinking && !showFast && !speeds) return null;
  return {
    efforts,
    value: coerceReasoningEffortForModel(selected.catalog, props.effort),
    showThinking,
    showFast,
    speeds,
    disabled: !selected.selectable,
  };
}

function speedOptions(
  selected: ClientPickerModelRow,
  runnable: readonly LatencyMode[],
  messages: ModelPolicyPickerMessages,
): ModelPickerSpeed[] {
  const speeds: ModelPickerSpeed[] = [
    { id: "standard", label: messages.standard ?? "Standard", hint: null },
  ];
  if (runnable.includes("fast")) {
    speeds.push({ id: "fast", label: messages.fast, hint: messages.fastRateHint });
  }
  speeds.push({
    id: "ultrafast",
    label: messages.ultrafast ?? "Ultrafast",
    hint: ultrafastHint(selected, messages),
  });
  return speeds;
}

/** Plans count Ultrafast against usage limits; metered routes bill a multiple of the rate. */
function ultrafastHint(
  selected: ClientPickerModelRow,
  messages: ModelPolicyPickerMessages,
): string | null {
  if (selected.billingClass === "codex_subscription") return messages.ultrafastUsageHint ?? null;
  const bps = selected.catalog.capabilities?.latencyModes.find(
    (mode) => mode.id === "ultrafast",
  )?.billingMultiplierBps;
  return bps && bps > 10_000 ? `${bps / 10_000}× rate` : null;
}

export type ModelPickerChoice = {
  /** The new model, or null when the row is already selected. */
  model: string | null;
  /** Always reported, so hosts can commit model and effort together. */
  effort: ReasoningEffort;
  /** Fast falls back to standard when the new model cannot run it. */
  latencyMode: LatencyMode | null;
};

/** What choosing a row changes, or null when the row cannot be chosen. */
export function modelPickerChoice(
  props: Pick<ModelPickerInput, "model" | "effort" | "latencyMode">,
  row: ClientPickerModelRow,
): ModelPickerChoice | null {
  if (!row.selectable) return null;
  return {
    model: row.id === props.model ? null : row.id,
    effort: coerceReasoningEffortForModel(row.catalog, props.effort),
    latencyMode:
      props.latencyMode !== "standard" &&
      !runnableLatencyModesForModel(row.catalog).includes(props.latencyMode)
        ? "standard"
        : null,
  };
}

/** The web segmented control's short labels ("X-high" fits a phone row). */
export function compactEffortLabel(
  t: OpenGeniText,
  effort: ReasoningEffort,
  label: string,
): string {
  return effort === "xhigh" ? t("modelPickerModel.xHigh") : label;
}
