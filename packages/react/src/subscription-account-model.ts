// @opengeni/react/subscription-account-model: one provider-neutral shape for a
// chat's subscription account (Codex, Claude, SuperGrok) and its projection
// onto the account menu, without React or the DOM, so the web header and the
// native app read the same state. Data sources normalize into
// `SubscriptionAccountState` (`codexAccountState`, `sharedAccountState`);
// everything a person sees is decided here, so every provider shows the same
// structure and copy. Only names, marks and plan labels differ.
import type {
  ClientModel,
  CodexAccount,
  CodexUsageMap,
  ModelAccountChoiceOption,
  ModelAccountChoiceRefusal,
  SessionModelAccountChoiceResponse,
} from "@opengeni/sdk";
import { isClaudeSubscriptionModelId } from "@opengeni/contracts/claude-subscription-model-ids";
import type { UseCodexAccountsResult } from "./hooks/use-codex-accounts";
import type { UseSessionModelAccountResult } from "./hooks/use-session-model-account";
import { createOpenGeniText, type OpenGeniText } from "./messages/runtime";
import { connectedSubscriptionProvider } from "./model-policy";
import { isCodexProductModel } from "./session-list-model";
import {
  codexWindowInputs,
  subscriptionLimit,
  subscriptionPlanLabel,
  subscriptionPlanWindows,
  subscriptionWindows,
  type SubscriptionLimit,
  type SubscriptionWindow,
} from "./app/lib/subscription-accounts";
import { subscriptionProviderPresentation } from "./app/lib/subscription-provider";

const ENGLISH = createOpenGeniText();

export type SubscriptionAccountMenuRow = {
  id: string;
  /** The account's full name (label or email); wraps, never truncated. */
  label: string;
  /** The email under a label that differs from it. */
  email?: string | null | undefined;
  /** The plan's own name, only when the listed accounts' plans differ. */
  plan?: string | null | undefined;
  status?: string | null;
  /** `next_turn`: the chosen account. `in_use`: the account the chat runs on. */
  mark?: "next_turn" | "in_use" | null | undefined;
  /** Every reported window; null while hidden (the current account, a live check). */
  windows?: SubscriptionWindow[] | null | undefined;
  /** Words instead of windows: no reading yet, or a limit no window shows. */
  usageMessage?: string | null | undefined;
  detail?: string;
  personal?: boolean;
  disabled?: boolean;
};

export type SubscriptionAccountMenuUsage = {
  checking?: boolean | undefined;
  unavailable?: boolean | undefined;
  message?: string | undefined;
  note?: string | undefined;
  windows?: SubscriptionWindow[] | undefined;
};

export type SubscriptionAccountUsage = {
  /** When the reading was taken; null when unknown. */
  observedAt: string | null;
  windows: Array<{
    id: string;
    /** Null means unknown; values over 100 can represent overage. */
    usedPercent: number | null;
    resetsAt: string | null;
    status: "ok" | "warning" | "exhausted" | "unknown";
  }>;
  exhaustedUntil: string | null;
  exhaustedKind: "quota" | "rate_limit" | null;
};

export type SubscriptionAccount = {
  id: string;
  label: string | null;
  email: string | null;
  plan: string | null;
  /** Who the account belongs to; null when the source does not say. */
  source: "personal" | "workspace" | "organization" | null;
  /** The provider's account status (`active`, `needs_relogin`, …). */
  status: string;
  refusal: ModelAccountChoiceRefusal | null;
  choosable: boolean;
  /** Undefined: not reported. Null: no reading yet. */
  usage: SubscriptionAccountUsage | null | undefined;
};

export type SubscriptionAccountState = {
  /** `codex`, `claude`, `xai`, … */
  provider: string;
  /** True until the first read settles. */
  loading: boolean;
  /** The accounts could not be read. */
  unavailable: boolean;
  /** Accounts this person can pick for the next turn. */
  accounts: SubscriptionAccount[];
  /** The account the chat runs on (or will next), when this person can see it. */
  current: SubscriptionAccount | null;
  /** The chat runs on a chosen or serving account this person cannot see. */
  currentHidden: boolean;
  /** `current`/`currentHidden` is the account serving the chat's latest turn. */
  serving: boolean;
  /** Automatic selection, not a person's explicit choice. */
  automatic: boolean;
  /** The explicitly chosen account, when this person can see it. */
  chosenId: string | null;
  /** A turn waits for capacity on the current account. */
  waiting: boolean;
  /**
   * A live usage check, for sources that offer one: `checking` until its
   * first reading arrives, `failed` when it produced none for this account.
   */
  usageCheck: "idle" | "checking" | "failed";
  choosing: boolean;
  /** The in-flight target (`null` is automatic; `undefined` when idle). */
  choosingTarget: string | null | undefined;
  appliedTo: "waiting_turn" | "next_turn" | null;
  mutationError: string | null;
};

export { subscriptionProviderPresentation };

const REFUSAL_COPY = {
  inactive: "subscriptionAccount.refusal.inactive",
  personal_not_allowed: "subscriptionAccount.refusal.personalNotAllowed",
  personal_not_owner_work: "subscriptionAccount.refusal.personalNotOwnerWork",
  session_has_no_owner: "subscriptionAccount.refusal.sessionHasNoOwner",
} as const satisfies Record<ModelAccountChoiceRefusal, string>;

const STATUS_COPY = {
  needs_relogin: "subscriptionAccount.status.needsRelogin",
  error: "subscriptionAccount.status.error",
  disabled: "subscriptionAccount.status.disabled",
  revoked: "subscriptionAccount.status.revoked",
  expired: "subscriptionAccount.status.expired",
  suspended: "subscriptionAccount.status.suspended",
  paused: "subscriptionAccount.status.paused",
  inactive: "subscriptionAccount.status.inactive",
  limit_reached: "subscriptionAccount.status.limitReached",
} as const;

function time(value: string | number | null, t: OpenGeniText): string | null {
  if (value === null) return null;
  const at = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(at)) return null;
  return new Date(at).toLocaleString(t.locale, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** The name an account goes by: its label, else its email, else its plan. */
export function accountLabel(
  account: SubscriptionAccount,
  provider = "",
  t: OpenGeniText = ENGLISH,
): string {
  return (
    account.label ??
    account.email ??
    subscriptionPlanLabel(provider, account.plan) ??
    account.plan ??
    t("subscriptionAccount.fallbackLabel")
  );
}

export function accountStatus(
  account: SubscriptionAccount,
  t: OpenGeniText = ENGLISH,
): string | null {
  // Inactive is a broad refusal; retain the actual status when it explains why.
  if (account.refusal && account.refusal !== "inactive") return t(REFUSAL_COPY[account.refusal]);
  if (account.status !== "active") {
    const key = STATUS_COPY[account.status as keyof typeof STATUS_COPY];
    return key ? t(key) : account.status;
  }
  return account.refusal ? t(REFUSAL_COPY[account.refusal]) : null;
}

function accountSource(account: SubscriptionAccount, t: OpenGeniText): string | null {
  return account.source === "personal"
    ? t("subscriptionAccount.source.personal")
    : account.source === "workspace"
      ? t("subscriptionAccount.source.workspace")
      : account.source === "organization"
        ? t("subscriptionAccount.source.organization")
        : null;
}

/** The provider's name, or a plain word for a provider this build doesn't know. */
function providerName(provider: string, t: OpenGeniText): string {
  const presentation = subscriptionProviderPresentation(provider);
  return presentation.billingClass === "external"
    ? t("subscriptionAccount.genericProvider")
    : presentation.name;
}

/** An account's usage as every surface shows it: its reported windows and its limit. */
export type SubscriptionAccountUsageView = {
  windows: SubscriptionWindow[];
  limit: SubscriptionLimit;
  /** Words instead of windows: no reading, or a limit with no window to show it. */
  message: string | null;
  /** "Updated 3 Nov, 15:29", when the reading says when it was taken. */
  note: string | null;
};

/**
 * The reading as the provider reported it: every window, labelled, never
 * completed. A window the plan keeps quiet (Ultra's 5h) shows only while it
 * holds the account back; limits are read from every window.
 */
export function subscriptionAccountUsage(
  provider: string,
  usage: SubscriptionAccountUsage | null | undefined,
  now = Date.now(),
  plan?: string | null,
  t: OpenGeniText = ENGLISH,
): SubscriptionAccountUsageView {
  const reported = subscriptionWindows(provider, usage?.windows ?? [], now);
  const windows = subscriptionPlanWindows(provider, plan, reported);
  const limit = subscriptionLimit(reported, usage?.exhaustedUntil ?? null, now);
  const until = time(limit.until, t);
  const observed = time(usage?.observedAt ?? null, t);
  return {
    windows,
    limit,
    // A limit that no account-wide window shows (a refusal) still says until
    // when; a full model-scoped week (Fable) doesn't show the account's limit.
    message:
      limit.reached && !windows.some((window) => window.limitReached && !window.scoped)
        ? until
          ? t("subscriptionAccount.usage.limitReachedUntil", { time: until })
          : t("subscriptionAccount.usage.limitReached")
        : windows.length === 0
          ? t("subscriptionAccount.usage.noReading")
          : null,
    note: observed ? t("subscriptionAccount.usage.updated", { time: observed }) : null,
  };
}

/** One plan label when every listed account has the same plan, else null. */
function sharedPlan(provider: string, accounts: readonly SubscriptionAccount[]): string | null {
  const plans = new Set(accounts.map((account) => subscriptionPlanLabel(provider, account.plan)));
  const [only] = plans;
  return plans.size === 1 && only ? only : null;
}

/**
 * Whether there is anything to show or choose. A chat whose provider offers
 * no accounts to this person, with nothing chosen, serving or waiting, shows
 * the provider's mark alone instead of an empty menu.
 */
export function showsSubscriptionAccountMenu(state: SubscriptionAccountState): boolean {
  return (
    state.unavailable ||
    state.accounts.length > 0 ||
    state.current !== null ||
    state.currentHidden ||
    state.waiting ||
    !state.automatic
  );
}

/**
 * The subscription whose accounts a chat's header offers, or null for a chat
 * that does not run on a subscription. Codex product models are Codex
 * subscriptions even before (or after) the catalog lists them, and so are
 * Claude subscription and SuperGrok model ids. The workspace catalog leaves
 * `credentialSource` out, so its public provider id and rail decide for the
 * rest.
 */
export function subscriptionAccountProvider(
  modelId: string,
  model: Pick<ClientModel, "id" | "provider" | "source" | "credentialSource"> | null | undefined,
): string | null {
  if (isCodexProductModel(modelId)) return "codex";
  if (isClaudeSubscriptionModelId(modelId)) return "claude";
  if (modelId.startsWith("supergrok/")) return "xai";
  if (modelId.startsWith("antigravity/")) return "antigravity";
  return model ? connectedSubscriptionProvider(model) : null;
}

/** Everything the account menu shows, from the neutral state. */
export function subscriptionAccountMenuContent(
  state: SubscriptionAccountState,
  now: number = Date.now(),
  t: OpenGeniText = ENGLISH,
) {
  const name = providerName(state.provider, t);
  const provider = state.provider;
  const current = state.current;
  // A failed read does not know the selection; never claim Automatic for it.
  const unknown = state.unavailable && !current && !state.currentHidden;
  const displayName = current
    ? accountLabel(current, provider, t)
    : state.currentHidden
      ? t("subscriptionAccount.accountUnavailable")
      : unknown
        ? t("subscriptionAccount.accountsUnavailable")
        : t("subscriptionAccount.automatic");
  const status = current ? accountStatus(current, t) : null;
  const selectionLabel = state.waiting
    ? t("subscriptionAccount.usage.limitReached")
    : state.serving && (current || state.currentHidden)
      ? t("subscriptionAccount.currentAccount")
      : !state.automatic && !unknown && (!current || current.id === state.chosenId)
        ? t("subscriptionAccount.chosenAccount")
        : current
          ? t("subscriptionAccount.currentAccount")
          : t("subscriptionAccount.accountSelection");
  const currentUsage = current
    ? subscriptionAccountUsage(provider, current.usage, now, current.plan, t)
    : null;
  const limitTone = currentUsage?.limit.reached || currentUsage?.limit.near;
  const tone: "ok" | "warn" | "bad" =
    current?.status === "needs_relogin" || current?.status === "error"
      ? "bad"
      : status || state.waiting || limitTone
        ? "warn"
        : "ok";
  const usage: SubscriptionAccountMenuUsage = !current
    ? {
        message: state.currentHidden
          ? t("subscriptionAccount.usageHidden")
          : unknown
            ? t("subscriptionAccount.usageUnavailable")
            : t("subscriptionAccount.chooseToSeeUsage"),
      }
    : state.usageCheck === "checking"
      ? { checking: true }
      : state.usageCheck === "failed"
        ? { unavailable: true }
        : {
            windows: currentUsage!.windows,
            ...(currentUsage!.message ? { message: currentUsage!.message } : {}),
            ...(currentUsage!.note ? { note: currentUsage!.note } : {}),
          };
  // The plan is shown once: beside the list when every account has the same
  // plan, else on each row (by its own name, the provider being clear here).
  const plan = sharedPlan(provider, state.accounts);
  const selectedId = state.automatic || unknown ? null : state.chosenId;
  const accounts: SubscriptionAccountMenuRow[] = state.accounts.map((account) => {
    const label = accountLabel(account, provider, t);
    const rowStatus = accountStatus(account, t);
    // The current account's usage is shown above the list; a live check
    // hides every reading until it answers.
    const rowUsage =
      account.id === current?.id || state.usageCheck === "checking"
        ? null
        : subscriptionAccountUsage(provider, account.usage, now, account.plan, t);
    return {
      id: account.id,
      label,
      email: account.email && account.email !== label ? account.email : null,
      plan: plan ? null : subscriptionPlanLabel(provider, account.plan, { brand: false }),
      status: rowStatus,
      mark:
        account.id === selectedId
          ? "next_turn"
          : account.id === current?.id && !state.currentHidden
            ? "in_use"
            : null,
      windows: rowUsage?.windows ?? null,
      // A row without a reading stays quiet; only a limit no window shows gets words.
      usageMessage: rowUsage?.limit.reached ? rowUsage.message : null,
      detail: [
        label,
        account.email,
        subscriptionPlanLabel(provider, account.plan),
        accountSource(account, t),
        rowStatus,
      ]
        .filter((part, index, parts) => part && parts.indexOf(part) === index)
        .join(" · "),
      personal: account.source === "personal",
      disabled: !account.choosable,
    };
  });
  return {
    ariaLabel: [
      t("subscriptionAccount.providerAccount", { name }),
      displayName,
      state.waiting
        ? t("subscriptionAccount.usage.limitReached")
        : (status ??
          (currentUsage?.limit.reached
            ? t("subscriptionAccount.usage.limitReached")
            : currentUsage?.limit.near
              ? t("subscriptionAccount.nearLimit")
              : null)),
    ]
      .filter(Boolean)
      .join(" · "),
    selectionLabel,
    displayName,
    identity: current?.email && current.email !== displayName ? current.email : null,
    metadata: current
      ? [subscriptionPlanLabel(provider, current.plan), accountSource(current, t), status]
          .filter(Boolean)
          .join(" · ") || t("subscriptionAccount.providerSubscription", { name })
      : t("subscriptionAccount.providerSubscription", { name }),
    tone,
    usage,
    accounts,
    plan,
    selectedId,
    automaticSelected: state.automatic && !unknown,
    actionLabel: state.waiting
      ? t("subscriptionAccount.retryWith")
      : t("subscriptionAccount.useForNextTurn"),
    automaticLabel: t("subscriptionAccount.automatic"),
    emptyMessage: state.unavailable
      ? t("subscriptionAccount.emptyUnavailable")
      : t("subscriptionAccount.empty"),
    error: state.mutationError
      ? t("subscriptionAccount.switchFailed", { error: state.mutationError })
      : null,
    note:
      state.appliedTo === "waiting_turn"
        ? t("subscriptionAccount.note.waitingTurn")
        : state.appliedTo === "next_turn"
          ? t("subscriptionAccount.note.nextTurn")
          : state.waiting
            ? t("subscriptionAccount.note.waiting")
            : t("subscriptionAccount.note.default"),
  };
}

/**
 * The share of an account still left, from its most used window (a 5-hour or
 * weekly limit), or null when its usage isn't known.
 */
export function subscriptionAccountLeft(
  account: Pick<SubscriptionAccount, "usage"> | null | undefined,
): number | null {
  const usage = account?.usage;
  if (!usage) return null;
  if (usage.exhaustedUntil) return 0;
  const used = usage.windows
    .map((window) => window.usedPercent)
    .filter((value): value is number => typeof value === "number");
  if (used.length === 0) return null;
  return Math.max(0, Math.min(100, Math.round(100 - Math.max(...used))));
}

/**
 * Whether choosing `accountId` (null: Automatic) would change nothing, so it
 * is not sent. While a turn waits, choosing again retries it on that account;
 * after a failed read the selection is unknown, so the choice is always sent.
 */
export function subscriptionAccountChoiceIsNoop(
  state: Pick<SubscriptionAccountState, "unavailable" | "waiting" | "automatic" | "chosenId">,
  accountId: string | null,
): boolean {
  if (state.unavailable || state.waiting) return false;
  return accountId === null ? state.automatic : !state.automatic && state.chosenId === accountId;
}

// ── Shared subscription core (Claude, SuperGrok, …) ─────────────────────────

export function sharedAccount(option: ModelAccountChoiceOption): SubscriptionAccount {
  return {
    id: option.connectionId,
    label: option.label,
    email: option.accountEmail,
    plan: option.planType,
    source: option.personal ? "personal" : option.source,
    status: option.status,
    refusal: option.refusal,
    choosable: option.choosable,
    usage: option.usage,
  };
}

/** The shared subscription core's session choice as the neutral state. */
export function sharedAccountState(
  provider: string,
  account: Pick<
    UseSessionModelAccountResult,
    "loading" | "choosing" | "choosingTarget" | "appliedTo" | "mutationError"
  > & { choice: SessionModelAccountChoiceResponse | null },
  servingTurnId: string | undefined,
): SubscriptionAccountState {
  const choice = account.choice;
  const options = (choice?.accounts ?? []).filter((each) => each.provider === provider);
  const binding =
    choice?.bindings?.find((each) => each.provider === provider) ??
    (choice?.binding?.provider === provider ? choice.binding : null);
  const explicit = binding?.choice === "explicit";
  const serving =
    choice?.serving &&
    choice.serving.turnId === servingTurnId &&
    choice.serving.provider === provider
      ? choice.serving
      : null;
  const currentId = serving ? serving.connectionId : binding?.connectionId;
  const current = currentId
    ? (options.find((each) => each.connectionId === currentId) ?? null)
    : null;
  return {
    provider,
    loading: account.loading && !choice,
    unavailable: !choice,
    accounts: options.map(sharedAccount),
    current: current ? sharedAccount(current) : null,
    currentHidden: !current && (explicit || serving !== null),
    serving: serving !== null,
    automatic: !explicit,
    chosenId: explicit ? (binding?.connectionId ?? null) : null,
    waiting: false,
    // Only the authorized stored reading; opening the menu never probes a provider.
    usageCheck: "idle",
    choosing: account.choosing,
    choosingTarget: account.choosingTarget,
    appliedTo: account.appliedTo,
    mutationError: account.mutationError?.message ?? null,
  };
}

// ── Codex ───────────────────────────────────────────────────────────────────

/** The Codex pin target for Automatic. */
export const CODEX_AUTOMATIC_TARGET = "auto";

export function codexUsage(
  account: CodexAccount,
  live: CodexUsageMap[string] | undefined,
  now = Date.now(),
): SubscriptionAccountUsage | null {
  // Only the windows the endpoint reported: a Pro plan without a 5-hour limit has none.
  const windows: SubscriptionAccountUsage["windows"] = codexWindowInputs(account).map((input) => ({
    id: input.id,
    usedPercent: input.usedPercent,
    resetsAt:
      typeof input.resetsAt === "number" ? new Date(input.resetsAt).toISOString() : input.resetsAt,
    status:
      input.usedPercent === null
        ? "unknown"
        : input.usedPercent >= 100
          ? "exhausted"
          : input.usedPercent >= 90
            ? "warning"
            : "ok",
  }));
  // The endpoint reports a cooldown even after it ended; only a future one applies.
  const exhaustedUntil =
    account.exhaustedUntil && Date.parse(account.exhaustedUntil) > now
      ? account.exhaustedUntil
      : null;
  if (windows.length === 0 && !exhaustedUntil) return null;
  return {
    observedAt: live?.usage?.fetchedAt ?? account.usageCheckedAt ?? null,
    windows,
    exhaustedUntil,
    exhaustedKind: exhaustedUntil ? "quota" : null,
  };
}

/** The Codex session endpoint as the neutral state. */
export function codexAccountState(
  codex: Pick<
    UseCodexAccountsResult,
    | "accounts"
    | "pinnedAccountId"
    | "currentSelection"
    | "currentAccount"
    | "switchAppliedTo"
    | "loading"
    | "error"
    | "liveUsage"
    | "liveUsageUpdatedAt"
    | "pinning"
    | "pinningTarget"
    | "mutationError"
  >,
  check: { checking: boolean; checked: boolean; failed: boolean },
): SubscriptionAccountState {
  // Live readings from an earlier check (this menu, another session's, or
  // Settings) stay visible while a new check runs instead of flashing away.
  const awaitingFirstUsage = check.checking && codex.liveUsageUpdatedAt === null;
  const selection = codex.currentSelection;
  const effective =
    (selection ? codex.currentAccount : null) ??
    codex.accounts.find(
      (account) => account.id === (selection ? selection.credentialId : codex.pinnedAccountId),
    ) ??
    null;
  // A live check that returned nothing for an account hides its older reading.
  const liveMissing = (id: string) => {
    const status = codex.liveUsage[id]?.status;
    return check.failed || (check.checked && !status) || status === "error" || status === "no-data";
  };
  const account = (each: CodexAccount): SubscriptionAccount => ({
    id: each.id,
    // The ChatGPT account id names an account only when nothing else does.
    label: each.label ?? (each.email || each.plan ? null : (each.chatgptAccountId ?? null)),
    email: each.email ?? null,
    plan: each.plan ?? null,
    source: each.source ?? null,
    status: each.status,
    refusal: null,
    choosable: true,
    usage: liveMissing(each.id) ? null : codexUsage(each, codex.liveUsage[each.id]),
  });
  return {
    provider: "codex",
    loading: codex.loading && !effective,
    unavailable: Boolean(codex.error),
    accounts: codex.accounts.map(account),
    current: effective ? account(effective) : null,
    currentHidden: !effective && Boolean(selection?.credentialId ?? codex.pinnedAccountId),
    serving: selection !== null,
    automatic: codex.pinnedAccountId === null,
    chosenId: codex.pinnedAccountId,
    waiting: selection?.waiting === true,
    usageCheck: awaitingFirstUsage
      ? "checking"
      : effective && liveMissing(effective.id)
        ? "failed"
        : "idle",
    choosing: codex.pinning,
    choosingTarget:
      codex.pinningTarget === CODEX_AUTOMATIC_TARGET ? null : (codex.pinningTarget ?? undefined),
    appliedTo: codex.switchAppliedTo,
    mutationError: codex.mutationError?.message ?? null,
  };
}
