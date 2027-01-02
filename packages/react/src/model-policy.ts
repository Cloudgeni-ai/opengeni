import {
  compareModelPickerOrder,
  modelLabelDistinctions,
  modelPickerBillingClassFor,
  type ModelPickerBillingClass,
  type ModelLabelGeography,
} from "@opengeni/sdk/model-picker-order";
import { modelDisplayName } from "@opengeni/sdk/model-display";
import {
  isClaudeSubscriptionModelId,
  isClaudeSubscriptionProviderId,
} from "@opengeni/contracts/claude-subscription-model-ids";
import type {
  ClientModel,
  DefaultModelSelection,
  LatencyMode,
  ReasoningEffort,
  WorkspaceModelCatalogModel,
} from "@opengeni/sdk";
import { type OpenGeniText } from "./messages/runtime";
import { regionRestrictedText } from "./inference-region";

export type PickerBillingClass = ModelPickerBillingClass;

export type PickerModelRow<TCatalog extends ClientModel = WorkspaceModelCatalogModel> = {
  id: string;
  label: string;
  /** Catalog-curated compact label for dense UI; fall back to `label` when absent. */
  shortLabel?: string | undefined;
  billingClass: PickerBillingClass;
  billingClassLabel: string;
  selectable: boolean;
  unavailableReason: string | null;
  fundingHint?: string | undefined;
  provider: string;
  providerLabel: string;
  catalog: TCatalog;
  /**
   * Set only while the person sees just the newest version of each model: the
   * listed models that are newer versions of this one on the same route. The
   * picker hides this row while one of them can be chosen, unless it is the
   * current choice (`newestVersionRows`).
   */
  newerVersions?: readonly string[] | undefined;
};

export type LatencyModeId = "standard" | "priority" | "fast" | "ultrafast";

const BILLING_CLASS_LABELS = (t: OpenGeniText): Record<PickerBillingClass, string> => ({
  opengeni_credits: t("modelPolicy.models"),
  external: t("modelPolicy.external"),
  codex_subscription: t("modelPolicy.codex"),
  supergrok_subscription: "SuperGrok",
  antigravity_subscription: "Google Antigravity (Gemini)",
  cursor_subscription: "Cursor",
  claude_subscription: t("modelPolicy.claudeSubscription"),
  // Who connected the key (organization or workspace) is a settings fact, not
  // a model choice: both scopes share one label and one picker group.
  byok: t("modelPolicy.apiKeys"),
  organization_byok: t("modelPolicy.apiKeys"),
});

/** Models settings keeps naming who connected the key. */
const SCOPED_BILLING_CLASS_LABELS = (t: OpenGeniText): Record<PickerBillingClass, string> => ({
  ...BILLING_CLASS_LABELS(t),
  byok: t("modelPolicy.workspaceProviders"),
  organization_byok: t("modelPolicy.organizationProviders"),
});

const AVAILABILITY_REASON_LABELS = (t: OpenGeniText): Record<string, string> => ({
  missing_credential: t("modelPolicy.credentialsRequired"),
  needs_reauth: t("modelPolicy.reconnectRequired"),
  credential_not_ready: t("modelPolicy.credentialNotReady"),
  not_entitled: t("modelPolicy.notEntitled"),
  provider_unhealthy: t("modelPolicy.providerUnavailable"),
  policy_blocked: t("modelPolicy.blockedByWorkspacePolicy"),
  unsupported: t("modelPolicy.unsupported"),
  credits_disabled: t("modelPolicy.opengeniCreditsOff"),
});

export function billingClassForModel(model: ClientModel): PickerBillingClass {
  if (
    model.provider === "organization-gateway" ||
    model.provider === "organization-openrouter" ||
    model.provider === "organization-opper" ||
    model.provider === "organization-openai" ||
    model.provider === "organization-azure-openai"
  ) {
    return "organization_byok";
  }
  // Keep in step with DIRECT_MODEL_PROVIDER_ID_PREFIXES in @opengeni/contracts;
  // the session entry must not import the zod-backed contracts barrel.
  if (
    model.provider?.startsWith("workspace-openai-") ||
    model.provider?.startsWith("workspace-azure-openai-") ||
    model.provider?.startsWith("workspace-compatible-")
  )
    return "byok";
  if (
    model.provider === "workspace-gateway" ||
    model.provider === "workspace-openrouter" ||
    model.provider === "workspace-opper"
  ) {
    return "byok";
  }
  return modelPickerBillingClassFor(model);
}

export function billingClassLabel(t: OpenGeniText, billingClass: PickerBillingClass): string {
  return BILLING_CLASS_LABELS(t)[billingClass];
}

/** The group label that names the connection scope, for Models settings only. */
export function scopedBillingClassLabel(t: OpenGeniText, billingClass: PickerBillingClass): string {
  return SCOPED_BILLING_CLASS_LABELS(t)[billingClass];
}

export function availabilityReasonLabel(
  t: OpenGeniText,
  reason: WorkspaceModelCatalogModel["availability"]["reason"],
): string | null {
  if (!reason) {
    return null;
  }
  return (
    regionRestrictedText(t, reason) ??
    AVAILABILITY_REASON_LABELS(t)[reason] ??
    t("modelPolicy.unavailable")
  );
}

export function effortOptionsForModel(model: ClientModel): ReasoningEffort[] {
  const efforts = model.capabilities?.reasoning.efforts;
  if (!efforts || efforts.length === 0) {
    return ["low"];
  }
  const order: ReasoningEffort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
  return order.filter((effort) => efforts.includes(effort));
}

export function defaultEffortForModel(model: ClientModel): ReasoningEffort {
  const options = effortOptionsForModel(model);
  const configured = model.capabilities?.reasoning.defaultEffort;
  if (configured && options.includes(configured)) {
    return configured;
  }
  return options[0] ?? "low";
}

export function coerceReasoningEffortForModel(
  model: ClientModel,
  effort: ReasoningEffort,
): ReasoningEffort {
  const options = effortOptionsForModel(model);
  if (options.includes(effort)) {
    return effort;
  }
  return defaultEffortForModel(model);
}

/** Whether the composer offers (and therefore labels) a reasoning-effort choice. */
export function modelOffersEffortChoice(model: ClientModel): boolean {
  return (
    effortOptionsForModel(model).length > 1 && model.capabilities?.reasoning.runnable !== false
  );
}

/**
 * The composer model pill at phone width: the catalog's compact name (falling
 * back to the display name) and the effort label when effort is a choice.
 */
export function compactModelPill(
  t: OpenGeniText,
  models: readonly ClientModel[],
  modelId: string,
  effort: ReasoningEffort | null | undefined,
): { name: string; effort: string | null } {
  const row = findPickerRow(projectClientModelRows(t, [...models]), modelId);
  return {
    name: row?.shortLabel ?? row?.label ?? modelDisplayName(modelId),
    effort:
      row && effort && modelOffersEffortChoice(row.catalog)
        ? labelReasoningEffort(t, effort)
        : null,
  };
}

export function runnableLatencyModesForModel(model: ClientModel): LatencyModeId[] {
  if (!model.capabilities) return model.choiceSpeeds?.slice() ?? [];
  const modes = model.capabilities.latencyModes;
  return modes.filter((mode) => mode.runnable).map((mode) => mode.id);
}

export function labelLatencyMode(t: OpenGeniText, mode: LatencyModeId): string {
  if (mode === "fast") {
    return t("modelPolicy.fast");
  }
  if (mode === "ultrafast") {
    return t("modelPolicy.ultrafast");
  }
  if (mode === "priority") {
    return t("modelPolicy.priority");
  }
  return t("modelPolicy.standard");
}

export function labelReasoningEffort(t: OpenGeniText, effort: ReasoningEffort): string {
  switch (effort) {
    case "none":
      return t("modelPolicy.effortNone");
    case "minimal":
      return t("modelPolicy.effortMinimal");
    case "low":
      return t("modelPolicy.effortLow");
    case "medium":
      return t("modelPolicy.effortMedium");
    case "high":
      return t("modelPolicy.effortHigh");
    case "xhigh":
      return t("modelPolicy.extraHigh");
    case "max":
      return t("modelPolicy.effortMax");
    default:
      // A level newer than this client still reads as a word.
      return String(effort).slice(0, 1).toUpperCase() + String(effort).slice(1);
  }
}

/** Payment prompts must use cost policy, never the presentation group. */
export function modelUsesCredits(model: ClientModel | undefined): boolean {
  if (model?.cost !== undefined) return model.cost === "credits";
  return model?.billing?.metering === "opengeni_credits";
}

/**
 * Which connected subscription serves a model, or
 * null. The workspace catalog leaves `credentialSource` out of its models, so
 * the public provider id and rail decide when it is absent.
 */
export function connectedSubscriptionProvider(
  model: Pick<ClientModel, "id" | "provider" | "source" | "credentialSource">,
): "codex" | "claude" | "xai" | "antigravity" | "cursor" | null {
  const source = model.credentialSource;
  if (source) return source.kind === "connected_subscription" ? source.provider : null;
  if (isClaudeSubscriptionProviderId(model.provider) || isClaudeSubscriptionModelId(model.id)) {
    return "claude";
  }
  if (model.source === "supergrok") return "xai";
  if (model.source === "antigravity" || model.provider === "antigravity-subscription")
    return "antigravity";
  if (model.source === "cursor" || model.provider === "cursor-subscription") return "cursor";
  if (model.source === "codex") return "codex";
  return null;
}

function subscriptionPayerSummary(t: OpenGeniText, model: ClientModel): string {
  switch (connectedSubscriptionProvider(model)) {
    case "antigravity":
      return t("modelPolicy.antigravitySubscriptionExternalBilling");
    case "cursor":
      return t("modelPolicy.cursorSubscriptionExternalBilling");
    case "claude":
      return t("modelPolicy.claudeSubscriptionExternalBilling");
    default:
      // A subscription only a newer server knows is never called Codex.
      if (modelPickerBillingClassFor(model) === "external")
        return t("modelPolicy.externalProviderNoOpengeniCredits");
      return model.source === "supergrok"
        ? t("modelPolicy.supergrokSubscriptionExternalBilling")
        : t("modelPolicy.codexSubscriptionExternalBilling");
  }
}

export function payerSummaryForModel(t: OpenGeniText, model: ClientModel): string {
  if (model.cost === "free") {
    return t("modelPolicy.freeInThisDeployment");
  }
  if (model.cost === "credits") {
    return t("modelPolicy.opengeniCredits");
  }
  if (model.cost === "subscription") {
    return subscriptionPayerSummary(t, model);
  }
  if (model.cost === "workspace") {
    return workspaceProviderPayerSummary(t, model);
  }
  if (model.cost === "organization") {
    return organizationProviderPayerSummary(t, model);
  }

  // Older client-config payloads do not carry `cost`; preserve their existing
  // settlement-derived label until every deployment has rolled forward.
  const billing = model.billing;
  if (!billing) {
    return t("modelPolicy.routeUnknown");
  }
  if (billing.metering === "opengeni_credits") {
    return t("modelPolicy.opengeniCreditsAutomaticManagedRoute");
  }
  if (billing.upstreamPayer === "connected_subscription") {
    return subscriptionPayerSummary(t, model);
  }
  if (billing.upstreamPayer === "workspace") {
    return workspaceProviderPayerSummary(t, model);
  }
  if (billing.upstreamPayer === "organization") {
    return organizationProviderPayerSummary(t, model);
  }
  return billing.upstreamPayer === "deployment"
    ? t("modelPolicy.opengeniNoModelCredits")
    : t("modelPolicy.externalProviderNoOpengeniCredits");
}

export function advancedSourceSummary(t: OpenGeniText, model: ClientModel): string | null {
  const source = model.credentialSource;
  if (!source || source.kind === "connected_subscription") {
    const subscription = connectedSubscriptionProvider(model);
    if (subscription === "antigravity") return t("modelPolicy.connectedAntigravitySubscription");
    if (subscription === "cursor") return t("modelPolicy.connectedCursorSubscription");
    if (subscription === "claude") return t("modelPolicy.connectedClaudeSubscription");
    if (subscription === "xai") return t("modelPolicy.connectedSupergrokSubscription");
    if (subscription === "codex") return t("modelPolicy.connectedCodexSubscription");
    return model.billing?.metering === "external" && model.billing.upstreamPayer === "deployment"
      ? t("modelPolicy.deploymentProvidedConnection")
      : null;
  }
  if (source.kind === "workspace_connection") {
    if (model.provider === "workspace-openrouter") {
      return t("modelPolicy.workspaceOpenrouterConnection");
    }
    if (model.provider === "workspace-opper") {
      return t("modelPolicy.workspaceOpperConnection");
    }
    if (model.provider === "workspace-gateway" || model.source === "workspace_gateway") {
      return t("modelPolicy.workspaceVercelAiGateway");
    }
    return t("modelPolicy.workspaceProviderConnection");
  }
  if (source.kind === "deployment") {
    return source.mechanism === "azure_ad_bearer"
      ? t("modelPolicy.deploymentAzureIdentity")
      : source.mechanism === "aws_iam"
        ? t("modelPolicy.deploymentAwsIdentity")
        : t("modelPolicy.deploymentApiKey");
  }
  return null;
}

function workspaceProviderPayerSummary(t: OpenGeniText, model: ClientModel): string {
  if (model.provider === "workspace-anthropic")
    return t("modelPolicy.billedToTheWorkspaceAnthropic");
  if (model.provider === "workspace-claude-subscription")
    return t("modelPolicy.usesTheWorkspaceClaudeSubscription");
  if (model.provider === "claude-subscription")
    return t("modelPolicy.usesTheConnectedClaudeSubscription");
  if (model.provider === "workspace-openrouter") {
    return t("modelPolicy.billedToTheWorkspaceOpenrouter");
  }
  if (model.provider === "workspace-opper") {
    return t("modelPolicy.billedToTheWorkspaceOpper");
  }
  if (model.provider === "workspace-gateway" || model.source === "workspace_gateway") {
    return t("modelPolicy.billedToTheWorkspaceVercel");
  }
  return t("modelPolicy.billedToTheWorkspaceProvider");
}

function organizationProviderPayerSummary(t: OpenGeniText, model: ClientModel): string {
  if (model.provider === "organization-anthropic")
    return t("modelPolicy.billedToTheOrganizationAnthropic");
  if (
    model.provider === "organization-claude-subscription" ||
    model.provider === "claude-subscription"
  )
    return t("modelPolicy.usesTheConnectedClaudeSubscription");
  if (model.provider === "organization-openrouter") {
    return t("modelPolicy.billedToTheOrganizationOpenrouter");
  }
  if (model.provider === "organization-opper") {
    return t("modelPolicy.billedToTheOrganizationOpper");
  }
  if (model.provider === "organization-openai") {
    return t("modelPolicy.billedToTheOrganizationOpenai");
  }
  if (model.provider === "organization-azure-openai") {
    return t("modelPolicy.billedToTheOrganizationAzureOpenai");
  }
  if (model.provider === "organization-gateway") {
    return t("modelPolicy.billedToTheOrganizationVercel");
  }
  return t("modelPolicy.billedToTheOrganizationProvider");
}

/**
 * The curated compact label, else a derived one for narrow triggers: the name
 * without trailing access and release-stage qualifiers ("Muse Spark 1.3
 * Contributor Free" → "Muse Spark 1.3"), which the picker's groups and
 * descriptions already carry. Claude names are already family-free
 * ("Opus 5.5") in the shared display name.
 */
function compactLabel(catalog: ClientModel): { shortLabel?: string } {
  if (catalog.shortLabel) return { shortLabel: catalog.shortLabel };
  const name = modelDisplayName(catalog);
  const trimmed = withoutTrailingQualifiers(name);
  return trimmed !== name ? { shortLabel: trimmed } : {};
}

const TRAILING_QUALIFIERS = new Set([
  "free",
  "contributor",
  "preview",
  "beta",
  "experimental",
  "exp",
  "latest",
]);

/** Drops trailing qualifier words ("Free", "Preview", "(free)") while a name remains. */
function withoutTrailingQualifiers(name: string): string {
  const words = name.trim().split(/\s+/u);
  while (words.length > 1) {
    const last = words
      .at(-1)!
      .replace(/^[([]|[)\]]$/gu, "")
      .toLowerCase();
    if (!TRAILING_QUALIFIERS.has(last)) break;
    words.pop();
  }
  return words.join(" ");
}

/**
 * "Needs Pro": the plan an own-subscription model waits for, named from the
 * catalog's `requiredPlan`; null when the model can run or the list has no
 * plan facts (older servers, client-config lists).
 */
export function requiredPlanHint(
  t: OpenGeniText,
  model: ClientModel,
  { showPurchasePrompts = true }: { showPurchasePrompts?: boolean | undefined } = {},
): string | null {
  const plan = (model as Partial<Pick<WorkspaceModelCatalogModel, "requiredPlan">>).requiredPlan;
  return plan
    ? showPurchasePrompts
      ? t("modelPolicy.needsPlan", { plan: plan.label })
      : t("modelPolicy.notOnCurrentPlan")
    : null;
}

export function modelFundingHint(
  t: OpenGeniText,
  model: ClientModel,
  { showPurchasePrompts = true }: { showPurchasePrompts?: boolean | undefined } = {},
): string | undefined {
  const funding = (model as Partial<Pick<WorkspaceModelCatalogModel, "creditFunding">>)
    .creditFunding;
  return (
    requiredPlanHint(t, model, { showPurchasePrompts }) ??
    (funding === "promotional"
      ? showPurchasePrompts
        ? t("modelPolicy.freeCredits")
        : undefined
      : funding === "general"
        ? t("modelPolicy.usesCredits")
        : funding === "unavailable"
          ? t(showPurchasePrompts ? "modelPolicy.needsCredits" : "modelPolicy.unavailable")
          : undefined)
  );
}

/**
 * Older published Site hosts list bare `{ id }` rows. A row without readiness
 * or availability is one the server offers, so it is ready and selectable.
 */
export function projectPickerRows(
  t: OpenGeniText,
  models: WorkspaceModelCatalogModel[],
  options: {
    showPurchasePrompts?: boolean | undefined;
    /** The catalog's `newestModelVersionsOnly`: mark older versions for pickers to hide. */
    newestModelVersionsOnly?: boolean | undefined;
  } = {},
): PickerModelRow[] {
  const newer = options.newestModelVersionsOnly ? newerVersionsById(models) : null;
  const rows = models
    .filter((catalog) => (catalog.credentialReadiness?.status ?? "ready") === "ready")
    .map((catalog) => {
      const billingClass = billingClassForModel(catalog);
      const selectable = catalog.availability?.selectable ?? true;
      const newerVersions = newer?.get(catalog.id);
      return {
        id: catalog.id,
        label: modelDisplayName(catalog),
        ...compactLabel(catalog),
        billingClass,
        billingClassLabel: billingClassLabel(t, billingClass),
        selectable,
        // An own subscription the organization's plan doesn't include stays
        // selectable; the row names the plan it needs ("Needs Pro").
        fundingHint: modelFundingHint(t, catalog, options),
        unavailableReason: selectable
          ? null
          : availabilityReasonLabel(t, catalog.availability?.reason ?? null),
        provider: catalog.provider,
        providerLabel: catalog.providerLabel,
        catalog,
        ...(newerVersions ? { newerVersions } : {}),
      };
    });
  return withDistinctLabels(t, rows);
}

/** Each listed model's newer versions in the same list, from their `newerVersionOf`. */
function newerVersionsById(models: readonly WorkspaceModelCatalogModel[]): Map<string, string[]> {
  const newer = new Map<string, string[]>();
  for (const model of models) {
    for (const older of model.newerVersionOf ?? []) {
      if (older === model.id) continue;
      const list = newer.get(older);
      if (list) list.push(model.id);
      else newer.set(older, [model.id]);
    }
  }
  return newer;
}

/**
 * The rows a picker lists while the person sees only the newest version of
 * each model: a row is left out when a newer version of it can be chosen
 * right now (its row is selectable). The current choice and `keep` (such as
 * the saved value while the choice is an unsaved draft) always stay, and a
 * model whose newer versions can't be chosen stays too. Presentation only:
 * defaults, policy and what can run are unchanged.
 */
export function newestVersionRows<TCatalog extends ClientModel>(
  rows: readonly PickerModelRow<TCatalog>[],
  currentModelId: string | undefined,
  keep: readonly string[] = [],
): PickerModelRow<TCatalog>[] {
  if (!rows.some((row) => row.newerVersions?.length)) return [...rows];
  const selectable = new Set(rows.filter((row) => row.selectable).map((row) => row.id));
  return rows.filter(
    (row) =>
      row.id === currentModelId ||
      keep.includes(row.id) ||
      !row.newerVersions?.some((id) => id !== row.id && selectable.has(id)),
  );
}

/**
 * Project the lightweight client-config model list into the same picker
 * contract. Only a region restriction makes a row unselectable here: the
 * other availability reasons are hints this list never enforced.
 */
export function projectClientModelRows(
  t: OpenGeniText,
  models: ClientModel[],
): PickerModelRow<ClientModel>[] {
  const rows = models.map((catalog) => {
    const billingClass = billingClassForModel(catalog);
    const regionRestricted = regionRestrictedText(t, catalog.availability?.reason);
    return {
      id: catalog.id,
      label: modelDisplayName(catalog),
      ...compactLabel(catalog),
      billingClass,
      billingClassLabel: billingClassLabel(t, billingClass),
      selectable: regionRestricted === null,
      unavailableReason: regionRestricted,
      provider: catalog.provider,
      providerLabel: catalog.providerLabel,
      catalog,
    };
  });
  return withDistinctLabels(t, rows);
}

const GEOGRAPHY_LABELS = (t: OpenGeniText): Record<ModelLabelGeography, string> => ({
  eu: t("modelPolicy.geographyEu"),
  us: t("modelPolicy.geographyUs"),
  global: t("modelPolicy.geographyGlobal"),
});

/**
 * Rows shown under the same name in the same group say what differs, from the
 * route's residency record or provider: "GPT-6.1 Sol" and "GPT-6.1 Sol (EU)".
 * Rows with a unique name keep it unchanged, and organization and workspace
 * copies of one model, which the picker shows as one choice, count once.
 */
export function withDistinctLabels<TCatalog extends ClientModel>(
  t: OpenGeniText,
  rows: PickerModelRow<TCatalog>[],
): PickerModelRow<TCatalog>[] {
  const choiceId = (row: PickerModelRow<TCatalog>) => {
    // Older Site hosts list bare `{ id }` rows without a provider.
    const identity = row.provider ? scopeFreeIdentity(row) : null;
    return identity === null ? `model\u0000${row.id}` : `scope\u0000${identity}`;
  };
  const choices = new Map<string, PickerModelRow<TCatalog>>();
  for (const row of rows) if (!choices.has(choiceId(row))) choices.set(choiceId(row), row);
  const distinctions = modelLabelDistinctions(
    [...choices].map(([id, row]) => ({
      id,
      label: row.label,
      group: row.billingClassLabel,
      providerLabel: row.providerLabel,
      residency: row.catalog.residency,
    })),
  );
  if (distinctions.size === 0) return rows;
  const geographies = GEOGRAPHY_LABELS(t);
  return rows.map((row) => {
    const distinction = distinctions.get(choiceId(row));
    if (!distinction) return row;
    const suffix = ` (${[
      distinction.geography ? geographies[distinction.geography] : undefined,
      // A scope copy names its own connection.
      distinction.providerLabel ? row.providerLabel : undefined,
    ]
      .filter(Boolean)
      .join(", ")})`;
    return {
      ...row,
      label: `${row.label}${suffix}`,
      ...(row.shortLabel ? { shortLabel: `${row.shortLabel}${suffix}` } : {}),
    };
  });
}

export function sortPickerRows<TCatalog extends ClientModel>(
  rows: PickerModelRow<TCatalog>[],
): PickerModelRow<TCatalog>[] {
  return [...rows].sort(compareModelPickerOrder);
}

export function findPickerRow<TCatalog extends ClientModel>(
  rows: PickerModelRow<TCatalog>[],
  modelId: string,
): PickerModelRow<TCatalog> | null {
  // A redirected id (a catalog alias) finds the model it now runs on. Aliases
  // never repeat a canonical id, so one pass finds the same row.
  return rows.find((row) => row.id === modelId || row.catalog.aliases?.includes(modelId)) ?? null;
}

export type GroupPickerRowsOptions = {
  codexOnly?: boolean;
  /**
   * Default true: organization- and workspace-connected keys share one group
   * and identical copies show once. Models settings passes false.
   */
  collapseScopes?: boolean | undefined;
  /** Kept visible when it has an identical twin (see below). */
  selectedId?: string | undefined;
};

/**
 * Organization- and workspace-connected API keys are one choice for the person
 * picking a model, so they share one group.
 */
function displayGroupFor(billingClass: PickerBillingClass): PickerBillingClass {
  return billingClass === "organization_byok" ? "byok" : billingClass;
}

/**
 * The same model through the same provider kind, whichever scope connected it:
 * `organization-anthropic/claude-opus-5-5` and `workspace-anthropic/claude-opus-5-5`
 * share a key, while OpenRouter and the Anthropic API never do (different
 * accounts and bills).
 */
function scopeFreeIdentity(row: PickerModelRow<ClientModel>): string | null {
  const provider = row.provider.replace(/^(?:organization|workspace)-/, "");
  if (provider === row.provider) return null;
  const upstream =
    row.catalog.deployment?.upstreamModelId ??
    (row.id.startsWith(`${row.provider}/`) ? row.id.slice(row.provider.length + 1) : row.id);
  return `${provider}\u0000${upstream}`;
}

/**
 * Two rows that are the same model through the same provider kind, connected
 * by the organization and by the workspace, are one choice: show one. Keep the
 * current selection, else a selectable row, else the first in picker order.
 */
function prefersTwin<TCatalog extends ClientModel>(
  candidate: PickerModelRow<TCatalog>,
  current: PickerModelRow<TCatalog>,
  selectedId: string | undefined,
): boolean {
  if (selectedId !== undefined && current.id === selectedId) return false;
  if (selectedId !== undefined && candidate.id === selectedId) return true;
  return candidate.selectable && !current.selectable;
}

export function groupPickerRowsByBillingClass(
  t: OpenGeniText,
  rows: PickerModelRow[],
  options?: GroupPickerRowsOptions,
): Array<{ billingClass: PickerBillingClass; label: string; rows: PickerModelRow[] }>;
export function groupPickerRowsByBillingClass<TCatalog extends ClientModel>(
  t: OpenGeniText,
  rows: PickerModelRow<TCatalog>[],
  options?: GroupPickerRowsOptions,
): Array<{
  billingClass: PickerBillingClass;
  label: string;
  rows: PickerModelRow<TCatalog>[];
}>;
export function groupPickerRowsByBillingClass<TCatalog extends ClientModel>(
  t: OpenGeniText,
  rows: PickerModelRow<TCatalog>[],
  options?: GroupPickerRowsOptions,
): Array<{
  billingClass: PickerBillingClass;
  label: string;
  rows: PickerModelRow<TCatalog>[];
}> {
  const sorted = sortPickerRows(rows);
  const groups: Array<{
    billingClass: PickerBillingClass;
    label: string;
    rows: PickerModelRow<TCatalog>[];
  }> = [];
  for (const row of sorted) {
    const collapse = options?.collapseScopes !== false;
    const billingClass = collapse ? displayGroupFor(row.billingClass) : row.billingClass;
    const existing = groups.find((group) => group.billingClass === billingClass);
    if (existing) {
      const identity = collapse ? scopeFreeIdentity(row) : null;
      const twin =
        identity === null
          ? -1
          : existing.rows.findIndex((candidate) => scopeFreeIdentity(candidate) === identity);
      if (twin < 0) {
        existing.rows.push(row);
      } else if (prefersTwin(row, existing.rows[twin]!, options?.selectedId)) {
        existing.rows[twin] = row;
      }
      continue;
    }
    groups.push({
      billingClass,
      label:
        billingClass === row.billingClass
          ? row.billingClassLabel
          : billingClassLabel(t, billingClass),
      rows: [row],
    });
  }
  const codexIndex = groups.findIndex((group) => group.billingClass === "codex_subscription");
  const codex = groups[codexIndex];
  const selectableOpenGeni = groups
    .find((group) => group.billingClass === "opengeni_credits")
    ?.rows.filter((row) => row.selectable);
  // Presentation only: never change the catalog/default model ordering or selection.
  const onlyFreeOpenGeni =
    selectableOpenGeni !== undefined &&
    selectableOpenGeni.length > 0 &&
    selectableOpenGeni.every((row) => row.catalog.cost === "free");
  if (
    codex &&
    codex.rows.some((row) => row.selectable) &&
    (options?.codexOnly || onlyFreeOpenGeni)
  ) {
    groups.splice(codexIndex, 1);
    groups.unshift(codex);
  }
  return groups;
}
export { modelDisplayName, modelVendor } from "@opengeni/sdk/model-display";

/**
 * Connection- and subscription-owned product ids: workspace/organization
 * Gateway, OpenRouter, Opper, Claude and direct-provider models, Codex and SuperGrok.
 * An existing session may keep running a retained definition the catalog no
 * longer lists, so only the API's refusal can say these are unavailable.
 */
const CONNECTION_OWNED_MODEL_ID =
  /^(?:codex|supergrok|antigravity|cursor|(?:workspace|organization)-[a-z0-9-]+)\//;

/**
 * Is this deployment-catalog model absent from the loaded workspace catalog?
 * The catalog lists every deployment model a new message may use, so absence
 * means it was retired or removed and the API refuses it with
 * `details.code: "model_unavailable"`. Connection-owned ids are left to that
 * refusal. Unknown until the catalog has loaded; a refresh judges against the
 * previous list.
 */
export function sessionModelMissingFromCatalog(input: {
  model: string;
  models: readonly Pick<ClientModel, "id" | "aliases">[];
  error: string | null;
}): boolean {
  if (input.error !== null || input.models.length === 0) return false;
  if (CONNECTION_OWNED_MODEL_ID.test(input.model)) return false;
  return !input.models.some(
    (candidate) => candidate.id === input.model || candidate.aliases?.includes(input.model),
  );
}

export type UnavailableModelReplacement = {
  model: string;
  label: string;
  reasoningEffort: ReasoningEffort;
  /** Set only when the session's speed is not runnable on the replacement. */
  latencyMode: LatencyMode | null;
};

/** Models that only run on one person's own plan. */
export function isPersonalPlanModelId(modelId: string | null | undefined): boolean {
  return /^(?:antigravity|cursor)\//.test(modelId ?? "");
}

/** Services the person or workspace connected rank ahead of other fallbacks. */
const CONNECTED_BILLING_CLASSES = new Set([
  "codex_subscription",
  "supergrok_subscription",
  "antigravity_subscription",
  "cursor_subscription",
  "byok",
  "external",
]);

/**
 * The composer selection offered in place of an unavailable session model:
 * the server-resolved default when selectable, else a selectable connected
 * service, else the first selectable model in picker order. Applies only to
 * the next message; accepted turns and history keep their frozen model.
 */
export function unavailableModelReplacement(input: {
  selectedModel?: string | undefined;
  rows: readonly PickerModelRow<ClientModel>[];
  defaultSelection: DefaultModelSelection | null;
  latencyMode: LatencyMode;
}): UnavailableModelReplacement | null {
  // A refused turn on a personal plan must not silently change its payer on retry.
  if (isPersonalPlanModelId(input.selectedModel)) return null;
  const selectable = input.rows.filter((row) => row.selectable);
  const resolved = input.defaultSelection
    ? findPickerRow(selectable, input.defaultSelection.model)
    : undefined;
  const row =
    resolved ??
    selectable.find((candidate) => CONNECTED_BILLING_CLASSES.has(candidate.billingClass)) ??
    selectable[0];
  if (!row) return null;
  const latencyRunnable =
    input.latencyMode === "standard" ||
    runnableLatencyModesForModel(row.catalog).includes(input.latencyMode);
  return {
    model: row.id,
    label: row.label,
    reasoningEffort:
      resolved && input.defaultSelection
        ? input.defaultSelection.reasoningEffort
        : defaultEffortForModel(row.catalog),
    latencyMode: latencyRunnable ? null : "standard",
  };
}
