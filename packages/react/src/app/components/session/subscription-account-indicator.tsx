// The session-header account control for every subscription provider: the
// provider's mark opens one menu with the account the chat uses, its usage,
// and the accounts that can serve the next turn. The control and its content
// are provider-neutral (`subscription-account-model.ts`); only where the data comes
// from differs. Codex still reads its session endpoint, which alone reports a
// turn waiting for capacity and offers a live usage check.
import { useState, type ReactNode } from "react";
import type { SessionEvent } from "@opengeni/sdk";

import { useCodexAccounts } from "../../../hooks/use-codex-accounts";
import { useSessionModelAccount } from "../../../hooks/use-session-model-account";
import { useOpenGeniText } from "../../../messages/runtime";
import {
  CODEX_AUTOMATIC_TARGET,
  codexAccountState,
  sharedAccountState,
  showsSubscriptionAccountMenu,
  subscriptionAccountChoiceIsNoop,
  subscriptionAccountLeft,
  subscriptionAccountMenuContent,
  subscriptionProviderPresentation,
  type SubscriptionAccountState,
} from "../../../subscription-account-model";
import { Skeleton } from "../../../ui/skeleton";
import { BillingClassMark } from "../billing-class-mark";
import { SubscriptionAccountMenu } from "./subscription-account-menu";

type IndicatorProps = {
  workspaceId: string;
  sessionId: string;
  /** The session's organization; scopes personal-account choices. */
  organizationId: string | null;
  /** The session model's subscription provider (`codex`, `claude`, `xai`). */
  provider: string;
  /** The newest started turn, to show the account that served it. */
  servingTurnId?: string | undefined;
  events?: SessionEvent[];
};

export function SubscriptionAccountIndicator(props: IndicatorProps) {
  return props.provider === "codex" ? (
    <CodexAccountSource {...props} />
  ) : (
    <SharedAccountSource {...props} />
  );
}

/**
 * The share of the chat's subscription account still left, from its most
 * used window (a 5-hour or weekly limit), or null when the account's usage
 * isn't known. The same readings the account menu shows.
 */
export function subscriptionUsageLeft(state: SubscriptionAccountState): number | null {
  return subscriptionAccountLeft(state.current);
}

/** Renders `children` with the chat's subscription usage left (see `subscriptionUsageLeft`). */
export function SubscriptionUsageLeft(
  props: IndicatorProps & { children: (left: number | null) => ReactNode },
) {
  return props.provider === "codex" ? (
    <CodexUsageLeft {...props} />
  ) : (
    <SharedUsageLeft {...props} />
  );
}

function CodexUsageLeft(props: IndicatorProps & { children: (left: number | null) => ReactNode }) {
  const codex = useCodexAccounts({
    sessionId: props.sessionId,
    pollIntervalMs: 60_000,
    ...(props.events !== undefined ? { events: props.events } : {}),
  });
  const state = codexAccountState(codex, { checking: false, checked: false, failed: false });
  return <>{props.children(subscriptionUsageLeft(state))}</>;
}

function SharedUsageLeft(props: IndicatorProps & { children: (left: number | null) => ReactNode }) {
  const account = useSessionModelAccount({
    workspaceId: props.workspaceId,
    sessionId: props.sessionId,
    provider: props.provider,
    organizationId: props.organizationId,
    pollIntervalMs: 60_000,
    ...(props.events !== undefined ? { events: props.events } : {}),
  });
  const state = sharedAccountState(props.provider, account, props.servingTurnId);
  return <>{props.children(subscriptionUsageLeft(state))}</>;
}

/** Renders the neutral state; identical for every provider. */
export function SubscriptionAccountControl({
  state,
  onChoose,
  onOpenChange,
}: {
  state: SubscriptionAccountState;
  onChoose: (accountId: string | null) => void;
  onOpenChange?: ((open: boolean) => void) | undefined;
}) {
  const t = useOpenGeniText();
  const { name, billingClass } = subscriptionProviderPresentation(state.provider);
  if (state.loading) {
    return (
      <Skeleton
        role="status"
        className="h-6 w-11 shrink-0 rounded-full"
        aria-label={`Loading ${name} account`}
      />
    );
  }
  // Nothing to choose or show (the provider's accounts are not offered for
  // this chat): the provider's mark alone, as on any other subscription chat.
  if (!showsSubscriptionAccountMenu(state)) {
    return (
      <BillingClassMark
        billingClass={billingClass}
        className="size-3.5 shrink-0 text-og-fg-muted"
        aria-label=""
      />
    );
  }
  return (
    <SubscriptionAccountMenu
      {...subscriptionAccountMenuContent(state, Date.now(), t)}
      triggerMark={
        <BillingClassMark
          billingClass={billingClass}
          className="size-3.5 text-current"
          aria-label=""
        />
      }
      headerMark={<BillingClassMark billingClass={billingClass} className="size-4 text-current" />}
      choosing={state.choosing}
      choosingTarget={state.choosingTarget}
      onChoose={onChoose}
      onOpenChange={onOpenChange}
    />
  );
}

function SharedAccountSource(props: IndicatorProps) {
  const { provider } = props;
  const account = useSessionModelAccount({
    workspaceId: props.workspaceId,
    sessionId: props.sessionId,
    provider,
    organizationId: props.organizationId,
    pollIntervalMs: 60_000,
    ...(props.events !== undefined ? { events: props.events } : {}),
  });
  const state = sharedAccountState(provider, account, props.servingTurnId);
  return (
    <SubscriptionAccountControl
      state={state}
      onChoose={(id) => {
        // After a failed read the selection is unknown, so Automatic is sent.
        if (subscriptionAccountChoiceIsNoop(state, id)) return;
        void account.choose(id);
      }}
    />
  );
}

// ── Codex ───────────────────────────────────────────────────────────────────

// Reopening the menu reuses live readings this recent instead of asking the
// provider again; older ones stay on screen while the menu re-checks.
const LIVE_USAGE_REUSE_MS = 30_000;

function CodexAccountSource(props: IndicatorProps) {
  const codex = useCodexAccounts({
    sessionId: props.sessionId,
    pollIntervalMs: 30_000,
    ...(props.events !== undefined ? { events: props.events } : {}),
  });
  const [checkingUsage, setCheckingUsage] = useState(false);
  const [usageChecked, setUsageChecked] = useState(false);
  const [usageCheckFailed, setUsageCheckFailed] = useState(false);
  const state = codexAccountState(codex, {
    checking: checkingUsage,
    checked: usageChecked,
    failed: usageCheckFailed,
  });
  return (
    <SubscriptionAccountControl
      state={state}
      onChoose={(id) => {
        // Choosing again while a turn waits retries it on that account.
        // After a failed read the selection is unknown, so the choice is sent.
        if (subscriptionAccountChoiceIsNoop(state, id)) return;
        void codex.pin(id ?? CODEX_AUTOMATIC_TARGET);
      }}
      onOpenChange={(open) => {
        if (!open) return;
        setCheckingUsage(true);
        setUsageChecked(false);
        setUsageCheckFailed(false);
        void codex.refreshUsage({ maxAgeMs: LIVE_USAGE_REUSE_MS }).then(
          (ok) => {
            setUsageChecked(ok);
            setUsageCheckFailed(!ok);
            setCheckingUsage(false);
          },
          () => {
            setUsageCheckFailed(true);
            setCheckingUsage(false);
          },
        );
      }}
    />
  );
}

export {
  codexAccountState,
  codexUsage,
  sharedAccount,
  sharedAccountState,
} from "../../../subscription-account-model";
