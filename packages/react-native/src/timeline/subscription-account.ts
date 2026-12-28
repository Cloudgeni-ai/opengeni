import type { ChatClient, SessionEvent } from "@opengeni/sdk";
import type { OpenGeniText } from "@opengeni/react/messages";
import { useCodexAccounts, useSessionModelAccount } from "@opengeni/react/session";
import {
  CODEX_AUTOMATIC_TARGET,
  codexAccountState,
  sharedAccountState,
  subscriptionAccountChoiceIsNoop,
  subscriptionAccountLeft,
  subscriptionAccountMenuContent,
  type SubscriptionAccountState,
} from "@opengeni/react/subscription-account-model";

/* ----------------------------------------------------------------------------
   A chat's subscription account on the phone: the web header's account menu
   (`subscription-account-indicator`) as one quiet row in the model sheet. The
   same hooks, state adapters, choice rule and copy; only the chrome is native.
   -------------------------------------------------------------------------- */

export type SubscriptionAccountChoiceOptions = {
  client: ChatClient;
  workspaceId: string;
  sessionId: string;
  /** The chat model's subscription provider (`codex`, `claude`, `xai`). */
  provider: string;
  /** The screen's event log, so no second stream opens. */
  events?: SessionEvent[] | undefined;
};

// Codex's live usage check runs from the web menu; the phone shows stored readings.
const NO_LIVE_CHECK = { checking: false, checked: false, failed: false };

/** The chat's account state for `provider`, and choosing an account or Automatic (null). */
export function useSubscriptionAccountChoice(options: SubscriptionAccountChoiceOptions): {
  state: SubscriptionAccountState;
  choose: (accountId: string | null) => void;
} {
  const { client, workspaceId, sessionId, provider, events } = options;
  // Codex reads its own session endpoint, which alone reports a waiting turn.
  const codexSource = provider === "codex";
  const codex = useCodexAccounts({
    client,
    workspaceId,
    sessionId,
    enabled: codexSource,
    pollIntervalMs: 30_000,
    ...(events !== undefined ? { events } : {}),
  });
  const shared = useSessionModelAccount({
    client,
    workspaceId,
    sessionId,
    provider,
    enabled: !codexSource,
    pollIntervalMs: 60_000,
    ...(events !== undefined ? { events } : {}),
  });
  const state = codexSource
    ? codexAccountState(codex, NO_LIVE_CHECK)
    : sharedAccountState(provider, shared, undefined);
  return {
    state,
    choose: (accountId) => {
      if (subscriptionAccountChoiceIsNoop(state, accountId)) return;
      if (codexSource) void codex.pin(accountId ?? CODEX_AUTOMATIC_TARGET);
      else void shared.choose(accountId);
    },
  };
}

export type SubscriptionAccountChoiceView = {
  /** "Account". */
  label: string;
  /** The chat's account and what is left: "Team 1 · 64% left", "Automatic". */
  value: string;
  /** The account can't take work now (a waiting turn, a reached limit, a reconnect). */
  attention: boolean;
  /** The menu's heading: "Use for next turn", or "Retry with" while a turn waits. */
  title: string;
  /** Automatic first, then every account this person may pick. */
  options: Array<{ id: string | null; title: string; checked: boolean; disabled: boolean }>;
  /** After a choice: where it applies. A failed choice says so instead. */
  receipt: string | null;
  error: string | null;
  choosing: boolean;
};

/**
 * The row and its menu, or null when there is nothing to switch: still
 * loading, unreadable, or one account with Automatic already choosing it. The
 * row stays out of the way for everyone who never needs it.
 */
export function subscriptionAccountChoiceView(
  state: SubscriptionAccountState,
  t: OpenGeniText,
  now: number = Date.now(),
): SubscriptionAccountChoiceView | null {
  if (state.loading || state.unavailable) return null;
  if (state.accounts.length < 2 && state.automatic && !state.waiting) return null;
  const content = subscriptionAccountMenuContent(state, now, t);
  const left = (account: SubscriptionAccountState["current"]) => {
    const share = subscriptionAccountLeft(account);
    return share === null
      ? null
      : share === 0
        ? t("subscriptionAccount.usage.limitReached")
        : t("native.timeline.subscriptionAccount.left", { percent: share });
  };
  const currentLeft = state.waiting
    ? t("subscriptionAccount.usage.limitReached")
    : left(state.current);
  const byId = new Map(state.accounts.map((account) => [account.id, account]));
  return {
    label: t("native.timeline.subscriptionAccount.label"),
    value: [content.displayName, currentLeft].filter(Boolean).join(" · "),
    attention: content.tone !== "ok",
    title: content.actionLabel,
    options: [
      {
        id: null,
        title: content.automaticLabel,
        checked: content.automaticSelected,
        disabled: state.choosing,
      },
      ...content.accounts.map((row) => ({
        id: row.id,
        title: [row.label, row.status ?? row.usageMessage ?? left(byId.get(row.id) ?? null)]
          .filter(Boolean)
          .join(" · "),
        checked: row.id === content.selectedId,
        disabled: state.choosing || row.disabled === true,
      })),
    ],
    receipt: state.appliedTo !== null ? content.note : null,
    error: content.error,
    choosing: state.choosing,
  };
}
