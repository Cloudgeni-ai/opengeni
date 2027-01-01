import {
  antigravitySubscriptionOffersModel,
  claudeCodeEnabledFor,
  cursorSubscriptionEnabledFor,
  cursorSubscriptionOffersModel,
  canonicalizeConfiguredModelId,
  CLAUDE_CONNECTION_KINDS,
  providerSendsDeclaredReasoning,
  resolveModelProviderForTurn,
  type ClaudeConnectionCatalog,
  type ConfiguredModel,
  type Settings,
} from "@opengeni/config";
import {
  EMPTY_SUBSCRIPTION_PERSONAL_AUTHORITY_V2,
  resolveWorkspaceSessionDefaults,
  ReasoningEffort,
  type DefaultModelSelection,
  type ScheduledTask,
  type WorkspaceSessionDefaults,
  type ClaudeProviderAccountAuthoritySnapshotV1,
  type BillingBalance,
  type ConnectionMetadata,
  type OrganizationModelDefaults,
  type BillingOrigin,
  type SubscriptionPersonalAuthorityV2,
} from "@opengeni/contracts";
import {
  getAgent,
  getScheduledTaskClaudeProviderAccountAuthoritySnapshot,
  getScheduledTaskSubscriptionAuthority,
  getSession,
  getWorkspace,
  getWorkspaceConnectionModelRestrictions,
  getWorkspaceModelPolicy,
  loadWorkspaceModelCatalogInputs,
  readSubscriptionCoreReadiness,
  readSubscriptionCoreClaudeCatalogReadiness,
  type SubscriptionCoreClaudeCatalogReadiness,
  workspaceProviderApiKeyConnectionMetadataFromConnections,
  getBillingBalance,
  getOrganizationModelDefaults,
  chargeBillingOrigin,
  readScheduledTaskBillingOrigin,
  spendableCreditMicros,
  type ConnectionModelRestrictions,
  type Database,
  type WorkspaceCustomModelProviderKind,
} from "@opengeni/db";
import {
  isWorkspaceModelAdmissible,
  resolveWorkspaceModelSelection,
  type WorkspaceModelSelection,
  type WorkspaceModelSelectionInput,
} from "./model-catalog";
import { HTTPException } from "hono/http-exception";

import { loadWorkspaceCodexCatalogReadiness } from "./codex-model-availability";
import {
  connectedSubscriptionsRefusedForOrigin,
  ownModelFunding,
  ownSubscriptionPlanAllows,
  ownSubscriptionPlanRequired,
} from "./billing/byok-platform-fee";
import { fundedBillingOrigin } from "./billing-origin";

const REASONING_EFFORT_ORDER: readonly ReasoningEffort[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

function supportedReasoningEfforts(model: ConfiguredModel): ReasoningEffort[] {
  const efforts = model.capabilities.reasoning.efforts;
  return REASONING_EFFORT_ORDER.filter((effort) => efforts.includes(effort));
}

/**
 * What a model without reasoning levels is stored with. Every picker shows and
 * accepts only this for such a model, and nothing of it reaches the provider.
 */
const EFFORT_WITHOUT_LEVELS: ReasoningEffort = "low";

/** The model's own default effort, matching the web picker's choice. */
export function defaultReasoningEffortForConfiguredModel(model: ConfiguredModel): ReasoningEffort {
  const options = supportedReasoningEfforts(model);
  if (options.length === 0) return EFFORT_WITHOUT_LEVELS;
  const configured = model.capabilities.reasoning.defaultEffort;
  if (configured && options.includes(configured)) return configured;
  return options[0]!;
}

/** The highest supported effort at or below `preferred`. */
export function clampReasoningEffortForConfiguredModel(
  model: ConfiguredModel,
  preferred: ReasoningEffort,
  fallback: ReasoningEffort,
): ReasoningEffort {
  const options = supportedReasoningEfforts(model);
  if (options.length === 0) return fallback;
  if (options.includes(preferred)) return preferred;
  const ceiling = REASONING_EFFORT_ORDER.indexOf(preferred);
  const below = options.filter((effort) => REASONING_EFFORT_ORDER.indexOf(effort) <= ceiling);
  return below.at(-1) ?? defaultReasoningEffortForConfiguredModel(model);
}

/**
 * Fit an effort nobody chose for this model (the deployment default, or one
 * inherited from a parent turn) to what the model supports: an effort above
 * what it offers comes down to the highest it offers at or below it. An
 * effort below everything it offers (`none`, `minimal`) is kept, because the
 * model adapters already run those (no thinking, or their lowest level), and
 * raising it would switch thinking on. An effort a caller chose explicitly is
 * never passed through this: `assertReasoningEffortOffered` refuses one the
 * model cannot run.
 */
export function fitInheritedReasoningEffort(
  settings: Settings,
  modelId: string,
  effort: ReasoningEffort,
): ReasoningEffort {
  const model = resolveModelProviderForTurn(settings, modelId)?.model;
  return model ? lowerInheritedReasoningEffort(model, effort) : effort;
}

function lowerInheritedReasoningEffort(
  model: ConfiguredModel,
  effort: ReasoningEffort,
): ReasoningEffort {
  const options = supportedReasoningEfforts(model);
  if (options.length === 0 || options.includes(effort)) return effort;
  const ceiling = REASONING_EFFORT_ORDER.indexOf(effort);
  return (
    options.filter((option) => REASONING_EFFORT_ORDER.indexOf(option) <= ceiling).at(-1) ?? effort
  );
}

/**
 * The efforts the model offers when it cannot run `effort`, else null. Null
 * too for every effort that runs today without being offered: `none` and
 * `minimal` (see `fitInheritedReasoningEffort`), any effort on a model that
 * declares none, and any effort on a provider that fits it when the request is
 * built.
 */
function offeredInsteadOf(
  settings: Settings,
  modelId: string,
  effort: ReasoningEffort,
): ReasoningEffort[] | null {
  if (effort === "none" || effort === "minimal") return null;
  const resolved = resolveModelProviderForTurn(settings, modelId);
  if (
    !resolved ||
    resolved.provider.kind === "antigravity-subscription" ||
    resolved.provider.kind === "cursor-subscription" ||
    providerSendsDeclaredReasoning(resolved.provider)
  ) {
    return null;
  }
  const options = supportedReasoningEfforts(resolved.model);
  return options.length === 0 || options.includes(effort) ? null : options;
}

/**
 * Refuse an effort a caller chose for this model that the model cannot run,
 * where the choice is made: accepted, it would fail every turn. An absent
 * effort, or a model the catalog cannot resolve (refused elsewhere), passes.
 */
export function assertReasoningEffortOffered(
  settings: Settings,
  modelId: string,
  effort: ReasoningEffort | null | undefined,
): void {
  const offered = effort ? offeredInsteadOf(settings, modelId, effort) : null;
  if (!offered) return;
  throw new HTTPException(422, {
    message: `model "${modelId}" does not offer reasoning effort "${effort}" (it offers: ${offered.join(", ")})`,
  });
}

/**
 * An effort saved for later work, or carried over from another model, for the
 * model it now runs on: unchanged when the model can run it, else brought down
 * like an inherited one.
 */
export function fitSavedReasoningEffort(
  settings: Settings,
  modelId: string,
  effort: ReasoningEffort,
): ReasoningEffort {
  return offeredInsteadOf(settings, modelId, effort)
    ? fitInheritedReasoningEffort(settings, modelId, effort)
    : effort;
}

function findSelection(
  selections: readonly WorkspaceModelSelection[],
  modelId: string,
): WorkspaceModelSelection | undefined {
  return (
    selections.find((selection) => selection.model.id === modelId) ??
    selections.find((selection) => selection.model.aliases.includes(modelId))
  );
}

export type DefaultSessionModelInput = {
  /** Catalog-resolved settings: `openaiModel` is the deployment default. */
  settings: Settings;
  /** This workspace's selection, in operator catalog order. */
  selections: readonly WorkspaceModelSelection[];
  workspaceDefaults: WorkspaceSessionDefaults | null;
  /** The organization's default every workspace follows until it saves its own. */
  organizationDefaults?: WorkspaceSessionDefaults | null | undefined;
  /**
   * True while the organization holds a positive Opengeni credit balance from
   * any source, the verified-signup trial grant included (see
   * `organizationHoldsCredits`).
   */
  creditsAvailable: boolean;
  creditBalance?: BillingBalance;
};

/**
 * The selections as an exact model list sees them: a model allowed only as a
 * newer version of a listed one reads as policy-blocked. Derived defaults try
 * this view first, so a list that includes newer versions keeps the default
 * it had without them, and a newer version is chosen only when nothing the
 * lists name can run.
 */
function exactListSelections(
  selections: readonly WorkspaceModelSelection[],
): readonly WorkspaceModelSelection[] {
  if (!selections.some((selection) => selection.allowedOnlyAsNewerVersion)) return selections;
  return selections.map((selection) => {
    if (!selection.allowedOnlyAsNewerVersion) return selection;
    const { allowedOnlyAsNewerVersion: _newer, ...rest } = selection;
    return {
      ...rest,
      policyAllowed: false,
      availability: {
        status: "unavailable" as const,
        selectable: false as const,
        reason: "policy_blocked" as const,
        checkedAt: selection.availability.checkedAt,
      },
    };
  });
}

function creditsCandidate(
  input: Pick<DefaultSessionModelInput, "settings" | "selections" | "creditBalance">,
): DefaultModelSelection | null {
  const selections = input.creditBalance
    ? input.selections.filter(
        (selection) => spendableCreditMicros(input.creditBalance!, selection.model.id) > 0,
      )
    : input.selections;
  const deployment = findSelection(selections, input.settings.openaiModel);
  const configured = findSelection(selections, input.settings.creditsDefaultModel);
  if (deployment?.availability.selectable && deployment.model.cost === "credits") {
    // A funded paid deployment default is preserved. When it is the
    // credits default model itself, credit holders get the credits default
    // effort rather than the deployment-wide fallback effort.
    if (configured?.model.id !== deployment.model.id) return null;
    return {
      model: deployment.model.id,
      reasoningEffort: clampReasoningEffortForConfiguredModel(
        deployment.model,
        input.settings.creditsDefaultReasoningEffort,
        EFFORT_WITHOUT_LEVELS,
      ),
      source: "credits",
    };
  }
  if (configured?.availability.selectable && configured.model.cost === "credits") {
    return {
      model: configured.model.id,
      reasoningEffort: clampReasoningEffortForConfiguredModel(
        configured.model,
        input.settings.creditsDefaultReasoningEffort,
        EFFORT_WITHOUT_LEVELS,
      ),
      source: "credits",
    };
  }
  const first = selections.find(
    (selection) => selection.availability.selectable && selection.model.cost === "credits",
  );
  return first
    ? {
        model: first.model.id,
        reasoningEffort: defaultReasoningEffortForConfiguredModel(first.model),
        source: "credits",
      }
    : null;
}

/**
 * Default model policy for a new chat or scheduled task that names no model.
 *
 * Precedence, first match wins:
 *
 * 1. `workspace`: the saved workspace default (`settings.sessionDefaults`)
 *    while it is selectable in this workspace, its saved effort clamped to
 *    what the model supports today.
 * 1b. `organization`: the organization's default, the same way, for a
 *    workspace that saved none (or whose own default can't run here).
 * 2. `subscription`: the first selectable connected-subscription model in
 *    operator catalog order. A personal account counts only for work that may
 *    use it: a scheduled run needs it in the task's frozen authority. The
 *    deployment default wins inside this step when it is itself a selectable
 *    subscription model.
 * 3. `credits`: while the organization holds a positive Opengeni credit
 *    balance (a purchase, a grant, or the verified-signup trial grant), the
 *    configured credits default (`OPENGENI_CREDITS_DEFAULT_MODEL`, effort
 *    clamped to what the model supports), or the first selectable
 *    credits-billed model when that one is not selectable. When the
 *    deployment default is already a funded, selectable credits-billed model it
 *    keeps the deployment effort, except that it takes the
 *    credits default effort when it is the credits default model itself.
 * 4. `deployment`: the deployment default with the deployment reasoning effort
 *    when stably admissible; otherwise the first stably admissible catalog
 *    model with its own default effort. With no admitted models, retain the
 *    deployment hint and let fresh creation refuse it.
 *
 * Steps 2 to 4 first read models a model list allows only as a newer version
 * of a listed one as blocked, so a list that includes newer versions keeps the
 * default it would have without them. Only when nothing else can run do they
 * pick such a model.
 *
 * An explicit model on the request, the scheduled task, or the person's
 * new-chat draft is never passed through this function.
 */
export function selectDefaultSessionModel(input: DefaultSessionModelInput): DefaultModelSelection {
  const fallbackEffort = input.settings.openaiReasoningEffort;
  for (const [saved, source] of [
    [input.workspaceDefaults, "workspace"],
    [input.organizationDefaults ?? null, "organization"],
  ] as const) {
    if (!saved) continue;
    const selection = findSelection(input.selections, saved.model);
    if (selection?.availability.selectable) {
      return {
        model: selection.model.id,
        reasoningEffort: clampReasoningEffortForConfiguredModel(
          selection.model,
          saved.reasoningEffort,
          EFFORT_WITHOUT_LEVELS,
        ),
        source,
      };
    }
  }
  const exact = exactListSelections(input.selections);
  return (
    derivedDefaultSessionModel(input, exact) ??
    (exact === input.selections ? null : derivedDefaultSessionModel(input, input.selections)) ?? {
      model: canonicalizeConfiguredModelId(input.settings, input.settings.openaiModel),
      reasoningEffort: fallbackEffort,
      source: "deployment",
    }
  );
}

/** Steps 2 to 4 of `selectDefaultSessionModel` over one view of the selections. */
function derivedDefaultSessionModel(
  input: DefaultSessionModelInput,
  selections: readonly WorkspaceModelSelection[],
): DefaultModelSelection | null {
  const fallbackEffort = input.settings.openaiReasoningEffort;
  const deployment = findSelection(selections, input.settings.openaiModel);
  const subscription =
    deployment?.availability.selectable && deployment.model.cost === "subscription"
      ? deployment
      : selections.find(
          (selection) =>
            selection.availability.selectable && selection.model.cost === "subscription",
        );
  if (subscription) {
    return {
      model: subscription.model.id,
      reasoningEffort: defaultReasoningEffortForConfiguredModel(subscription.model),
      source: "subscription",
    };
  }
  if (input.creditsAvailable) {
    const credits = creditsCandidate({ ...input, selections });
    if (credits) return credits;
  }
  if (deployment && isWorkspaceModelAdmissible(deployment)) {
    return {
      model: deployment.model.id,
      reasoningEffort: lowerInheritedReasoningEffort(deployment.model, fallbackEffort),
      source: "deployment",
    };
  }
  const fallback = selections.find(isWorkspaceModelAdmissible);
  return fallback
    ? {
        model: fallback.model.id,
        reasoningEffort: defaultReasoningEffortForConfiguredModel(fallback.model),
        source: "deployment",
      }
    : null;
}

/**
 * The default this workspace would use while its organization holds a
 * positive Opengeni credit balance. Null when the deployment does not bill
 * credits.
 */
export function creditsDefaultSessionModel(input: {
  settings: Settings;
  selections: readonly WorkspaceModelSelection[];
  workspaceSettings: unknown;
  organizationDefaults?: Pick<OrganizationModelDefaults, "sessionDefaults"> | null;
  creditBalance?: BillingBalance;
}): DefaultModelSelection | null {
  if (input.settings.billingMode !== "stripe") return null;
  return selectDefaultSessionModel({
    settings: input.settings,
    selections: input.selections,
    workspaceDefaults: resolveWorkspaceSessionDefaults(input.workspaceSettings),
    organizationDefaults: input.organizationDefaults?.sessionDefaults ?? null,
    creditsAvailable: true,
    ...(input.creditBalance ? { creditBalance: input.creditBalance } : {}),
  });
}

/**
 * Resolve the default for an already-loaded workspace selection. The credit
 * ledger is read only when it can change the answer.
 */
export async function resolveDefaultSessionModelForSelections(
  db: Database,
  input: {
    settings: Settings;
    accountId: string;
    workspaceSettings: unknown;
    selections: readonly WorkspaceModelSelection[];
    /** Already-read organization defaults; read here when omitted. */
    organizationDefaults?: Pick<OrganizationModelDefaults, "sessionDefaults"> | null;
    /** Request-local ledger snapshot, shared with the catalog's funding projection. */
    creditBalance?: BillingBalance;
    /** API work cannot choose a connected subscription, including saved defaults. */
    billingOrigin?: BillingOrigin | null;
  },
): Promise<DefaultModelSelection> {
  const workspaceDefaults = resolveWorkspaceSessionDefaults(input.workspaceSettings);
  const organizationDefaults =
    input.organizationDefaults !== undefined
      ? (input.organizationDefaults?.sessionDefaults ?? null)
      : (await getOrganizationModelDefaults(db, input.accountId)).sessionDefaults;
  const selections = await withoutUnusableOwnSubscriptions(db, input);
  const decision = {
    settings: input.settings,
    selections,
    workspaceDefaults,
    organizationDefaults,
  };
  const withoutCredits = selectDefaultSessionModel({ ...decision, creditsAvailable: false });
  if (
    withoutCredits.source !== "deployment" ||
    input.settings.billingMode !== "stripe" ||
    !selections.some(
      (selection) => selection.availability.selectable && selection.model.cost === "credits",
    )
  ) {
    return withoutCredits;
  }
  const creditBalance = input.creditBalance ?? (await getBillingBalance(db, input.accountId));
  return selectDefaultSessionModel({ ...decision, creditsAvailable: true, creditBalance });
}

/**
 * Own subscriptions need a paid plan of at least $20 a month. Without one
 * (Free), a connected subscription stays connected but every use is refused
 * with Upgrade, so it is never chosen as a default: new chats and scheduled
 * tasks fall through to a model the account can run. The plan is read only
 * when a selectable own-subscription model could be chosen. A failed plan
 * read keeps every model: admission still refuses an unusable subscription
 * with Upgrade, so a default is never worth failing a create or catalog read.
 */
async function withoutUnusableOwnSubscriptions(
  db: Database,
  input: {
    settings: Settings;
    accountId: string;
    selections: readonly WorkspaceModelSelection[];
    billingOrigin?: BillingOrigin | null;
  },
): Promise<readonly WorkspaceModelSelection[]> {
  const isOwnSubscription = (selection: WorkspaceModelSelection) =>
    ownModelFunding(selection.model) === "subscription";
  if (
    connectedSubscriptionsRefusedForOrigin(input.settings, chargeBillingOrigin(input.billingOrigin))
  ) {
    return input.selections.filter((selection) => !isOwnSubscription(selection));
  }
  if (
    !ownSubscriptionPlanRequired(input.settings, input.accountId) ||
    !input.selections.some(
      (selection) => selection.availability.selectable && isOwnSubscription(selection),
    )
  ) {
    return input.selections;
  }
  const allowed = await ownSubscriptionPlanAllows(db, input.settings, input.accountId).catch(
    () => true,
  );
  if (allowed) return input.selections;
  return input.selections.filter((selection) => !isOwnSubscription(selection));
}

export type WorkspaceModelSelectionContext = {
  accountId: string;
  workspaceId: string;
  billingOrigin?: BillingOrigin | null;
  /**
   * The subject whose connected-subscription authority applies: the
   * authenticated caller for direct creates, or a scheduled task's immutable
   * execution owner. Never another member.
   */
  subjectId: string;
  /** Already accepted Claude pool; never replace it with current selection. */
  claudeAuthoritySnapshot?: ClaudeProviderAccountAuthoritySnapshotV1 | undefined;
  /**
   * The personal authority the work already runs on, for work whose authority
   * was frozen before this request (a scheduled task's run). The subject's own
   * accounts then count only for the providers it names: a model whose only
   * account is one the run may not use is not selectable for it. Absent for a
   * person's own new work, which freezes its authority when it is accepted.
   */
  acceptedPersonalAuthority?: SubscriptionPersonalAuthorityV2 | undefined;
};

type SubscriptionReadinessContext = {
  accountId: string;
  workspaceId: string;
  subjectId: string | null;
  acceptedPersonalAuthority?: SubscriptionPersonalAuthorityV2 | undefined;
};

/**
 * SuperGrok readiness and its `supergrok/` model restriction on the shared
 * core (design 5.3, SuperGrok track X1a, EP-T18/EP-S25/EP-N26): the core
 * eligibility projection for the subject (shared pools; their own personal
 * connection only in their own Personal workspace). Null when the deployment
 * disables SuperGrok (no read): the caller then treats SuperGrok as not ready
 * with no selectable model.
 */
export async function loadCoreRoutedXaiCatalogReadiness(
  db: Database,
  settings: Pick<Settings, "supergrokSubscriptionEnabled">,
  context: SubscriptionReadinessContext,
): Promise<{ ready: boolean; allowedModelIds: string[] | null } | null> {
  if (!settings.supergrokSubscriptionEnabled) return null;
  return await readSubscriptionCoreReadiness(db, { provider: "xai", ...context });
}

/**
 * No deployment-wide or default credentials. An unknown entitlement is empty.
 * Lists the verified ids in both forms: each family's product model and the
 * levels verified for it, which limit the catalog's efforts.
 */
export async function loadAntigravityModelIds(
  db: Database,
  settings: Pick<Settings, "antigravitySubscriptionEnabled" | "antigravitySubscriptionModels">,
  context: SubscriptionReadinessContext,
): Promise<string[]> {
  if (!settings.antigravitySubscriptionEnabled || !context.subjectId?.startsWith("user:"))
    return [];
  const { ready, allowedModelIds } = await readSubscriptionCoreReadiness(db, {
    provider: "antigravity",
    accountId: context.accountId,
    workspaceId: context.workspaceId,
    subjectId: context.subjectId,
    acceptedPersonalAuthority: context.acceptedPersonalAuthority,
  });
  if (!ready || !allowedModelIds) return [];
  return allowedModelIds.filter((id) => antigravitySubscriptionOffersModel(settings, id));
}

/** The models the person's own Cursor accounts listed. An unknown entitlement is empty. */
export async function loadCursorModelIds(
  db: Database,
  settings: Pick<Settings, "cursorSubscriptionEnabled" | "cursorSubscriptionUserIds">,
  context: SubscriptionReadinessContext,
): Promise<string[]> {
  if (
    !context.subjectId?.startsWith("user:") ||
    !cursorSubscriptionEnabledFor(settings, context.subjectId)
  )
    return [];
  const { ready, allowedModelIds } = await readSubscriptionCoreReadiness(db, {
    provider: "cursor",
    accountId: context.accountId,
    workspaceId: context.workspaceId,
    subjectId: context.subjectId,
    acceptedPersonalAuthority: context.acceptedPersonalAuthority,
  });
  if (!ready || !allowedModelIds) return [];
  return allowedModelIds.filter((id) => cursorSubscriptionOffersModel(settings, id));
}

/** The connection restrictions with SuperGrok's replaced by the core's answer. */
export function withCoreRoutedXaiRestriction(
  restrictions: ConnectionModelRestrictions,
  core: { allowedModelIds: string[] | null },
): ConnectionModelRestrictions {
  return { ...restrictions, "supergrok/": core.allowedModelIds };
}

/**
 * Claude readiness and its model restrictions on the shared core (design 5.3,
 * Claude track C2a, EP-T18/EP-S25/EP-N26): the core eligibility projection
 * for the subject (shared connections reaching the workspace, and the
 * subject's own personal connection in their own Personal workspace), one
 * answer for every Claude subscription model id form
 * (docs/design/ownership-and-reach.md). Null when the deployment disables
 * Claude subscriptions (no read). Frozen v1 Claude snapshots are not read.
 */
export async function loadCoreRoutedClaudeCatalogReadiness(
  db: Database,
  settings: Pick<Settings, "claudeSubscriptionEnabled">,
  context: SubscriptionReadinessContext,
): Promise<SubscriptionCoreClaudeCatalogReadiness | null> {
  if (!settings.claudeSubscriptionEnabled) return null;
  return await readSubscriptionCoreClaudeCatalogReadiness(db, {
    accountId: context.accountId,
    workspaceId: context.workspaceId,
    subjectId: context.subjectId,
    acceptedPersonalAuthority: context.acceptedPersonalAuthority,
  });
}

/**
 * Connection restrictions and SuperGrok readiness for the subject. With a
 * frozen authority (a scheduled task's snapshot), a user pool that no longer
 * resolves (disconnected, reconnected under a new authority generation, or its
 * owner left) means SuperGrok is not ready: no SuperGrok model is selectable,
 * and resolution falls through to credits or the deployment default instead of
 * failing the occurrence. The frozen authority is never swapped for the
 * subject's current one; the SuperGrok restriction is closed outright, while
 * the other providers' restrictions do not depend on SuperGrok authority.
 */
async function connectionRestrictionsAndXaiReadiness(
  db: Database,
  settings: Settings,
  context: WorkspaceModelSelectionContext,
  claudeCoreReadiness: SubscriptionCoreClaudeCatalogReadiness | null,
  workspaceConnections?: Promise<readonly ConnectionMetadata[] | undefined>,
): Promise<{ restrictions: ConnectionModelRestrictions; xaiSubscriptionActive: boolean }> {
  const claudeCore = claudeCoreReadiness?.restrictions;
  const [restrictions, core] = await Promise.all([
    getWorkspaceConnectionModelRestrictions(
      db,
      context.workspaceId,
      context.subjectId,
      context.claudeAuthoritySnapshot,
      claudeCore,
      workspaceConnections,
      context.acceptedPersonalAuthority,
    ),
    loadCoreRoutedXaiCatalogReadiness(db, settings, context),
  ]);
  if (!core) {
    return { restrictions: { ...restrictions, "supergrok/": [] }, xaiSubscriptionActive: false };
  }
  return {
    restrictions: withCoreRoutedXaiRestriction(restrictions, core),
    xaiSubscriptionActive: core.ready,
  };
}

/**
 * Readiness for the subject's current or already accepted Claude pool observes
 * metadata only; quota is handled by the runtime allocator. This is not an
 * authorization: callers must supply their authenticated or frozen subject.
 */
export async function loadWorkspaceClaudeSubscriptionReadiness(
  db: Database,
  settings: Settings,
  context: WorkspaceModelSelectionContext,
  /**
   * Claude's core readiness when the caller already read it for this
   * request (`loadCoreRoutedClaudeCatalogReadiness`; null on the legacy
   * route), so the route is read once per request. Read here when absent.
   */
  claudeCoreReadiness?: SubscriptionCoreClaudeCatalogReadiness | null,
): Promise<{ workspace: boolean; organization: boolean }> {
  if (!settings.claudeSubscriptionEnabled) return { workspace: false, organization: false };
  // Claude's core route: the core projection, never a v1 snapshot.
  const core =
    claudeCoreReadiness === undefined
      ? await loadCoreRoutedClaudeCatalogReadiness(db, settings, context)
      : claudeCoreReadiness;
  return { workspace: core?.workspace ?? false, organization: core?.organization ?? false };
}

/** Load the same inputs the workspace model catalog route evaluates. */
export async function loadWorkspaceModelSelectionInput(
  db: Database,
  settings: Settings,
  context: WorkspaceModelSelectionContext,
  options: {
    observeAvailability?: boolean;
    catalogInputs?: Awaited<ReturnType<typeof loadWorkspaceModelCatalogInputs>>;
  } = {},
): Promise<WorkspaceModelSelectionInput> {
  const { accountId, workspaceId } = context;
  // The exact provider set the catalog route reads. A disabled Claude
  // subscription contributes no catalog entry, so its rows are not read.
  const providerKinds: WorkspaceCustomModelProviderKind[] = [
    "vercel_gateway",
    "openrouter",
    "opper",
    ...CLAUDE_CONNECTION_KINDS.filter(
      (kind) => kind !== "claude_subscription" || settings.claudeSubscriptionEnabled,
    ),
  ];
  // Only pool-backed callers share this read across the independent batches.
  // A transaction has one LOCAL scope and must retain its batch ordering;
  // minimal/custom database ports retain the historical fallback as well.
  const readCatalog = async () =>
    await loadWorkspaceModelCatalogInputs(db, {
      accountId,
      workspaceId,
      providerKinds,
      organizationProviderKinds: [...providerKinds, "openai", "azure_openai"],
    });
  const sharedCatalogRead = options.catalogInputs
    ? Promise.resolve(options.catalogInputs)
    : typeof db.transaction === "function" &&
        typeof (db as Database & { rollback?: unknown }).rollback !== "function"
      ? readCatalog()
      : undefined;
  // The catalog batch still owns this failure. An unavailable shared read
  // must not replace the input batch's independent restriction error.
  const restrictionMetadata = sharedCatalogRead
    ?.then((catalog) => catalog.workspaceConnections)
    .catch(() => undefined);
  const inputRead = (async () => {
    // Claude's provider route and core projection, read once for both
    // readers that need it; the other reads do not wait for it.
    const claudeCore = loadCoreRoutedClaudeCatalogReadiness(db, settings, context);
    return await Promise.all([
      claudeCore.then((core) =>
        connectionRestrictionsAndXaiReadiness(db, settings, context, core, restrictionMetadata),
      ),
      claudeCore.then((core) =>
        loadWorkspaceClaudeSubscriptionReadiness(db, settings, context, core),
      ),
      getWorkspaceModelPolicy(db, workspaceId),
      // Codex readiness and live availability by the organization's Codex
      // cutover row: legacy without one, the shared core when enabled, not
      // ready while disabled. Never another person's personal connection.
      loadWorkspaceCodexCatalogReadiness(
        db,
        settings,
        {
          accountId,
          workspaceId,
          subjectId: context.subjectId,
          acceptedPersonalAuthority: context.acceptedPersonalAuthority,
        },
        { observeAvailability: options.observeAvailability !== false },
      ),
      loadAntigravityModelIds(db, settings, context),
      loadCursorModelIds(db, settings, context),
    ]);
  })();
  // Transaction handles share one backend and LOCAL scope. Preserve the old
  // batch ordering there rather than introduce concurrent nested savepoints.
  if (typeof (db as Database & { rollback?: unknown }).rollback === "function") await inputRead;
  // The public metadata families share one short tenant scope. Subscription
  // discovery stays outside it, and admission loads a new catalog of its own.
  const catalogRead = sharedCatalogRead ?? readCatalog();
  // Observe both batches before admission resumes or fails. Retain the previous
  // input-batch error precedence even if the independent catalog fails first.
  const [inputResult, catalogResult] = await Promise.allSettled([inputRead, catalogRead]);
  if (inputResult.status === "rejected") throw inputResult.reason;
  if (catalogResult.status === "rejected") throw catalogResult.reason;
  const [
    { restrictions: connectionModelRestrictions, xaiSubscriptionActive },
    claudePool,
    policy,
    { active: codexSubscriptionActive, observations },
    antigravityModelIds,
    cursorModelIds,
  ] = inputResult.value;
  const { workspaceConnections, workspaceCustomModels, organizationProviders } =
    catalogResult.value;
  const workspaceConnectionActive = (kind: WorkspaceCustomModelProviderKind) =>
    workspaceProviderApiKeyConnectionMetadataFromConnections(workspaceConnections, kind) !== null;
  const claudeConnections: ClaudeConnectionCatalog = {};
  const workspaceClaudeConnections: ClaudeConnectionCatalog = {};
  for (const kind of CLAUDE_CONNECTION_KINDS) {
    if (kind === "claude_subscription" && !settings.claudeSubscriptionEnabled) continue;
    claudeConnections[kind] = {
      active:
        kind === "claude_subscription"
          ? claudePool.organization
          : organizationProviders[kind].active,
      models: organizationProviders[kind].models,
    };
    workspaceClaudeConnections[kind] = {
      active:
        kind === "claude_subscription" ? claudePool.workspace : workspaceConnectionActive(kind),
      models: workspaceCustomModels[kind],
    };
  }
  return {
    claudeConnections,
    workspaceClaudeConnections,
    connectionModelRestrictions,
    settings,
    policy,
    codexSubscriptionActive,
    observations,
    xaiSubscriptionActive,
    antigravityModelIds,
    cursorModelIds,
    claudeCodeAvailable: claudeCodeEnabledFor(settings, context.subjectId),
    workspaceGatewayConnectionActive: workspaceConnectionActive("vercel_gateway"),
    workspaceGatewayCustomModels: workspaceCustomModels.vercel_gateway,
    workspaceOpenRouterConnectionActive: workspaceConnectionActive("openrouter"),
    workspaceOpenRouterCustomModels: workspaceCustomModels.openrouter,
    organizationGatewayConnectionActive: organizationProviders.vercel_gateway.active,
    organizationOpenRouterConnectionActive: organizationProviders.openrouter.active,
    organizationGatewayCustomModels: organizationProviders.vercel_gateway.models,
    organizationOpenRouterCustomModels: organizationProviders.openrouter.models,
    workspaceOpperConnectionActive: workspaceConnectionActive("opper"),
    workspaceOpperCustomModels: workspaceCustomModels.opper ?? [],
    organizationOpperConnectionActive: organizationProviders.opper?.active === true,
    organizationOpperCustomModels: organizationProviders.opper?.models ?? [],
    organizationDirect: {
      openai: {
        active: organizationProviders.openai?.active === true,
        models: organizationProviders.openai?.models ?? [],
      },
      azure_openai: {
        active: organizationProviders.azure_openai?.active === true,
        endpoint: organizationProviders.azure_openai?.endpoint ?? null,
        models: organizationProviders.azure_openai?.models ?? [],
      },
    },
  };
}

/**
 * Caller-scoped stable fresh admission; never re-admit already accepted work.
 * Live discovery is opt-in: its token refresh can mutate connection readiness,
 * so a health hint must not change the billing rail of an explicit create.
 */
export async function resolveCallerWorkspaceModelSelections(
  db: Database,
  settings: Settings,
  context: WorkspaceModelSelectionContext,
  options: {
    observeAvailability?: boolean;
    catalogInputs?: Awaited<ReturnType<typeof loadWorkspaceModelCatalogInputs>>;
  } = {},
): Promise<WorkspaceModelSelection[]> {
  return resolveWorkspaceModelSelection(
    await loadWorkspaceModelSelectionInput(db, settings, context, {
      observeAvailability: options.observeAvailability === true,
      ...(options.catalogInputs ? { catalogInputs: options.catalogInputs } : {}),
    }),
  );
}

/**
 * Catalog membership only: true while the workspace still lists the model,
 * selectable or not. Retired and removed models are not listed.
 */
export function workspaceCatalogListsModel(
  selections: readonly WorkspaceModelSelection[],
  modelId: string,
): boolean {
  return findSelection(selections, modelId) !== undefined;
}

/** Same stable decision used by client config and direct fresh session creation. */
export function admissibleWorkspaceModel(
  selections: readonly WorkspaceModelSelection[],
  modelId: string,
): WorkspaceModelSelection | undefined {
  const selection = findSelection(selections, modelId);
  return selection && isWorkspaceModelAdmissible(selection) ? selection : undefined;
}

/**
 * The model new work resolved when it named none: the workspace's default
 * (`DefaultModelSelection`), or the model of the agent the work is with.
 */
export type ResolvedSessionModel = Omit<DefaultModelSelection, "source"> & {
  source: DefaultModelSelection["source"] | "agent";
  /**
   * Nothing can run and the deployment default has no key: the model is only a
   * hint, and work that runs without a person choosing a model is refused.
   */
  missingCredential?: true;
};

/**
 * An agent's own model for work that names none, or null to use the
 * workspace default: the agent has no model, or whoever the work runs as
 * can't select it now (the catalog no longer lists it, its provider is not
 * connected for them, or it is turned off). The reasoning level is the
 * agent's, brought down to what the model offers, or the model's own default.
 * An agent's reasoning level on the workspace default model is
 * {@link withAgentReasoningEffort}.
 */
export function selectAgentSessionModel(input: {
  settings: Settings;
  selections: readonly WorkspaceModelSelection[];
  agent: { model: string | null; reasoningEffort: string | null } | null;
}): ResolvedSessionModel | null {
  if (!input.agent?.model) return null;
  const selection = findSelection(input.selections, input.agent.model);
  if (!selection?.availability.selectable) return null;
  const saved = ReasoningEffort.safeParse(input.agent.reasoningEffort);
  return {
    model: selection.model.id,
    reasoningEffort: saved.success
      ? clampReasoningEffortForConfiguredModel(selection.model, saved.data, EFFORT_WITHOUT_LEVELS)
      : defaultReasoningEffortForConfiguredModel(selection.model),
    source: "agent",
  };
}

/**
 * The workspace default with an agent's own reasoning level, brought down to
 * the highest level that model offers at or below it. Unchanged when the
 * agent has none, the model is not one this workspace lists, or the model
 * offers nothing at or below the agent's level: the agent's level never
 * raises the work above what it would have had anyway, and never falls to
 * the model's own default in place of the workspace's.
 */
export function withAgentReasoningEffort(
  resolved: ResolvedSessionModel,
  input: {
    settings: Settings;
    selections: readonly WorkspaceModelSelection[];
    agent: { reasoningEffort: string | null } | null;
  },
): ResolvedSessionModel {
  const saved = ReasoningEffort.safeParse(input.agent?.reasoningEffort);
  const selection = findSelection(input.selections, resolved.model);
  if (!saved.success || !selection) return resolved;
  const ceiling = REASONING_EFFORT_ORDER.indexOf(saved.data);
  const fitted = supportedReasoningEfforts(selection.model)
    .filter((effort) => REASONING_EFFORT_ORDER.indexOf(effort) <= ceiling)
    .at(-1);
  return fitted ? { ...resolved, reasoningEffort: fitted } : resolved;
}

/**
 * Server-side default for new work that names no model: API and Slack session
 * creates, new-chat drafts that follow the default, and scheduled-task
 * occurrences. The result is resolved once and then frozen by the accepted
 * session or occurrence like any other model choice.
 *
 * Work with an agent (`agentId`) that has its own model uses that model
 * first, while whoever the work runs as can select it; otherwise the
 * workspace default applies as for any other work, with the agent's own
 * reasoning level when it has one. The agent is read in its
 * home workspace only; whether the caller may use it is decided by the create
 * that names it.
 */
export async function resolveDefaultSessionModel(
  db: Database,
  settings: Settings,
  context: WorkspaceModelSelectionContext & {
    workspaceSettings?: unknown;
    agentId?: string | null | undefined;
  },
): Promise<ResolvedSessionModel> {
  const [selectionInput, workspaceSettings, agent] = await Promise.all([
    loadWorkspaceModelSelectionInput(db, settings, context),
    context.workspaceSettings !== undefined
      ? Promise.resolve(context.workspaceSettings)
      : getWorkspace(db, context.workspaceId).then((workspace) => workspace?.settings ?? {}),
    context.agentId
      ? getAgent(
          db,
          { accountId: context.accountId, workspaceId: context.workspaceId },
          context.agentId,
        ).catch(() => null)
      : Promise.resolve(null),
  ]);
  const selections = resolveWorkspaceModelSelection(selectionInput);
  if (agent?.model) {
    const own = selectAgentSessionModel({
      settings,
      selections: await withoutUnusableOwnSubscriptions(db, {
        settings,
        accountId: context.accountId,
        selections,
        ...(context.billingOrigin ? { billingOrigin: context.billingOrigin } : {}),
      }),
      agent,
    });
    if (own) return own;
  }
  const resolved = await resolveDefaultSessionModelForSelections(db, {
    settings,
    accountId: context.accountId,
    workspaceSettings,
    selections,
    ...(context.billingOrigin ? { billingOrigin: context.billingOrigin } : {}),
  });
  const missingCredential =
    resolved.source === "deployment" &&
    findSelection(selections, resolved.model)?.availability.reason === "missing_credential";
  return {
    ...(agent ? withAgentReasoningEffort(resolved, { settings, selections, agent }) : resolved),
    ...(missingCredential ? { missingCredential } : {}),
  };
}

/**
 * The default a scheduled occurrence uses when its task names no model and the
 * occurrence creates its own session: resolved under the task's immutable
 * execution owner (or its creator for a workspace/service task) and the task's
 * frozen subscription authority, never another member's and never more than the
 * run itself gets: its owner's personal account counts only when the task froze
 * it, so the default is always a model the run may use. The worker stamps the
 * result onto the accepted execution, so retries and recovery replay it; the
 * API's manual-trigger limit check uses the same resolution so it gates the
 * model that will run.
 */
export async function resolveScheduledTaskDefaultModel(
  db: Database,
  settings: Settings,
  task: Pick<
    ScheduledTask,
    "id" | "accountId" | "workspaceId" | "ownerSubjectId" | "createdBy" | "authorityRevision"
  > & {
    /** Its agent's own model comes before the workspace default. */
    agentConfig?: Pick<ScheduledTask["agentConfig"], "agentId"> | undefined;
  },
): Promise<ResolvedSessionModel> {
  return await resolveDefaultSessionModel(db, settings, {
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    subjectId: task.ownerSubjectId ?? task.createdBy.subjectId,
    agentId: task.agentConfig?.agentId ?? null,
    billingOrigin: fundedBillingOrigin(
      task.accountId,
      await readScheduledTaskBillingOrigin(db, {
        accountId: task.accountId,
        workspaceId: task.workspaceId,
        taskId: task.id,
      }),
    ),
    claudeAuthoritySnapshot: await getScheduledTaskClaudeProviderAccountAuthoritySnapshot(
      db,
      task.workspaceId,
      task.id,
    ),
    // The value the run's chat and turn are created with. A revision another
    // person authorized already reads as empty here, and dispatch refuses it.
    acceptedPersonalAuthority:
      (await getScheduledTaskSubscriptionAuthority(db, {
        workspaceId: task.workspaceId,
        taskId: task.id,
        taskAuthorityRevision: task.authorityRevision,
        revisionAuthorizerSubjectId: task.ownerSubjectId,
      })) ?? EMPTY_SUBSCRIPTION_PERSONAL_AUTHORITY_V2,
  });
}

/**
 * The model a manual trigger's limit pre-check evaluates, matching what the
 * occurrence will run: the task's explicit model, else the target or reusable
 * session's model when that session exists, else the resolved scheduled
 * default. The worker still resolves authoritatively at dispatch.
 */
export async function resolveScheduledTaskPreflightModel(
  db: Database,
  settings: Settings,
  task: Pick<
    ScheduledTask,
    | "id"
    | "accountId"
    | "workspaceId"
    | "ownerSubjectId"
    | "createdBy"
    | "authorityRevision"
    | "agentConfig"
    | "runMode"
    | "targetSessionId"
    | "reusableSessionId"
  >,
): Promise<string> {
  if (task.agentConfig.model) return task.agentConfig.model;
  const targetSessionId =
    task.runMode === "existing_session"
      ? task.targetSessionId
      : task.runMode === "reusable_session"
        ? task.reusableSessionId
        : null;
  if (targetSessionId) {
    const session = await getSession(db, task.workspaceId, targetSessionId);
    if (session) return session.model;
  }
  return (await resolveScheduledTaskDefaultModel(db, settings, task)).model;
}
