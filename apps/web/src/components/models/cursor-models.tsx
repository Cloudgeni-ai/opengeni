import type { CursorAccount } from "@opengeni/sdk";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { reserveBrowserConnectNavigation } from "@opengeni/connect";
import { useAppContext } from "@opengeni/react/app/app-context";
import {
  ModelsFormPage,
  ProviderTile,
  useModelsListLabel,
} from "@opengeni/react/app/components/models/models-ui";
import {
  SubscriptionUsageCell,
  SubscriptionUsageWindows,
  subscriptionUsageReadings,
} from "@opengeni/react/app/components/models/subscription-usage";
import { canConnectCursor } from "@opengeni/react/app/lib/permissions";
import {
  MODEL_SETTINGS_STALE_TIME_MS,
  notifyModelConnectionsChanged,
  useSharedQuery,
} from "@opengeni/react/app/lib/shared-query";
import {
  subscriptionLimit,
  subscriptionWindows,
  type SubscriptionWindow,
} from "@opengeni/react/app/lib/subscription-accounts";
import { apiErrorAdvice, userFacingError } from "@opengeni/react/ui/api-error";
import { Button } from "@opengeni/react/ui/button";
import { DetailSection } from "@opengeni/react/ui/detail-sheet";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import {
  formatAbsoluteTime,
  formatShortTime,
  inSentence,
  RelativeTime,
} from "@opengeni/react/ui/relative-time";
import { RetryButton } from "@opengeni/react/ui/retry-button";
import { SettingRow, SettingRowGroup } from "@opengeni/react/ui/setting-row";
import { StatusBadge } from "@opengeni/react/ui/status-badge";
import { UsageMeterGroup } from "@opengeni/react/ui/usage-meter";
import {
  SubscriptionAccountPage,
  type SubscriptionAccountPlaces,
} from "./subscription-account-detail";
import { AccountGroupRows, FOLD_OFF_AFTER, groupEntry, groupFacts } from "./account-fold";
import { ProviderGroupHeading } from "./subscription-usage-pool";
import { SubscriptionAccountRow } from "./subscription-account-ui";
import {
  subscriptionAccountName,
  useSubscriptionAccountPool,
  type SubscriptionAccountPoolOperations,
} from "./use-subscription-account-pool";

export const CURSOR_NAME = "Cursor";
const POLL_MS = 2_000;
/** Cursor's sign-in ends by itself after this long. */
const SIGN_IN_MS = 10 * 60_000;

/** Your own Cursor accounts, through the same list, mutations and cache as the others. */
export function useCursorAccounts(workspaceId: string, canManageConnections: boolean) {
  const { client, clientConfig, accessContext } = useAppContext();
  const allowed = canManageConnections && canConnectCursor(accessContext, workspaceId);
  const offeredToAll = clientConfig.cursorSubscriptionEnabled === true;
  // A deployment can offer Cursor to some people only. The app's first config read
  // doesn't say who is asking, so it leaves Cursor out; this one does.
  const own = useSharedQuery(
    client,
    ["client-config", workspaceId, accessContext?.subjectId ?? ""],
    (signal) => client.getClientConfig({ workspaceId, signal }),
    { enabled: allowed && !offeredToAll, staleTimeMs: MODEL_SETTINGS_STALE_TIME_MS },
  );
  const enabled = allowed && (offeredToAll || own.data?.cursorSubscriptionEnabled === true);
  const operations = useMemo<SubscriptionAccountPoolOperations<CursorAccount>>(
    () => ({
      load: () => client.listCursorAccounts(workspaceId),
      rotation: async () => undefined,
      activate: async () => undefined,
      allocator: (account, turnedOn) =>
        client.setCursorAccountAllocator(workspaceId, account.id, {
          enabled: turnedOn,
          expectedVersion: account.allocatorVersion,
        }),
      rename: (account, label) => client.renameCursorAccount(workspaceId, account.id, label),
      disconnect: async (account) => {
        await client.disconnectCursorAccount(workspaceId, account.id);
        await notifyModelConnectionsChanged(client);
      },
    }),
    [client, workspaceId],
  );
  const pool = useSubscriptionAccountPool({
    operations,
    client,
    identity: `cursor:${workspaceId}:${accessContext?.subjectId ?? ""}`,
    providerName: CURSOR_NAME,
    workspaceId,
    canManage: enabled,
    enabled,
  });
  // Kept here so the list is as you left it when you come back from an account.
  const [showAll, setShowAll] = useState(false);
  return {
    ...pool,
    loading: pool.loading || own.loading,
    enabled,
    client,
    workspaceId,
    showAll,
    setShowAll,
  };
}

type Accounts = ReturnType<typeof useCursorAccounts>;

/** The list reads Cursor again every few minutes, so an older number means that stopped working. */
const READING_MAX_AGE_MS = 60 * 60_000;

/** What is left of the month; empty when Cursor's number isn't known now. */
export function cursorUsageWindows(account: CursorAccount, now: number = Date.now()) {
  return readingIsCurrent(account, now) ? readWindows(account, now) : [];
}

function readingIsCurrent(account: CursorAccount, now: number): boolean {
  return now - Date.parse(account.usage?.observedAt ?? "") < READING_MAX_AGE_MS;
}

function readWindows(account: CursorAccount, now: number) {
  return subscriptionWindows("cursor", account.usage?.windows ?? [], now).filter(
    (window) => window.leftPercent !== null,
  );
}

/** Cursor says only that an allowance is out, sometimes with the time it is back. */
function limitText(until: string | null, now: number): string | null {
  const limit = subscriptionLimit([], until, now);
  if (!limit.reached) return null;
  return limit.until === null
    ? "Limit reached"
    : `Limit reached until ${inSentence(formatAbsoluteTime(limit.until, { now }))}`;
}

/** An account is out when it rests itself or each of its models does. */
export function cursorUsageText(account: CursorAccount, now: number = Date.now()): string | null {
  const resting = account.models.flatMap((model) => model.limitedUntil ?? []);
  const first = resting.length === account.models.length ? resting.sort()[0] : undefined;
  return limitText(account.usage?.exhaustedUntil ?? null, now) ?? limitText(first ?? null, now);
}

/** When the allowance that ends at `reset` began: Cursor's allowances are monthly. */
function monthBefore(reset: number): number {
  const start = new Date(reset);
  const day = start.getUTCDate();
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() - 1);
  const days = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();
  return start.setUTCDate(Math.min(day, days));
}

const DAY_MS = 24 * 60 * 60_000;

/** Composer and Grok draw on Cursor's own allowance, every other model on the second one. */
function allowanceOf(modelId: string): string {
  return /^cursor\/(composer|grok)-/.test(modelId) ? "month" : "month_other_models";
}

/** Cursor refuses this allowance, whatever the last reading said. */
function allowanceIsOut(account: CursorAccount, allowance: string, now: number): boolean {
  const ahead = (until: string | null | undefined) => Date.parse(until ?? "") > now;
  // A busy account rests for about a minute and still has its allowance.
  if (account.usage?.exhaustedKind !== "rate_limit" && ahead(account.usage?.exhaustedUntil))
    return true;
  // A refusal for one model rests only that model.
  const models = account.models.filter((model) => allowanceOf(model.id) === allowance);
  return models.length > 0 && models.every((model) => ahead(model.limitedUntil));
}

/** What is left across the accounts that take work, and how long it lasts at this month's pace. */
export function cursorOverview(accounts: readonly CursorAccount[], now: number = Date.now()) {
  const on = accounts.filter((account) => statusOf(account) === "connected");
  const totals = new Map<string, { window: SubscriptionWindow; left: number[]; perMs: number }>();
  const resets: number[] = [];
  let unread = 0;
  for (const account of on) {
    const current = readingIsCurrent(account, now);
    // An old reading says nothing about what is left, but a refused allowance is empty anyway.
    const all = readWindows(account, now);
    const windows = all.filter((window) => current || allowanceIsOut(account, window.id, now));
    if (windows.length === 0 || windows.length < all.length) unread += 1;
    for (const window of windows) {
      const out = allowanceIsOut(account, window.id, now);
      const total = totals.get(window.id) ?? { window, left: [], perMs: 0 };
      total.left.push(out ? 0 : window.leftPercent!);
      if (window.resetsAt !== null) {
        resets.push(window.resetsAt);
        // The first day says too little about a month.
        const elapsed = Math.max(DAY_MS, now - monthBefore(window.resetsAt));
        total.perMs += (100 - window.leftPercent!) / elapsed;
      }
      totals.set(window.id, total);
    }
  }
  const reset = resets.length ? Math.min(...resets) : null;
  const windows = [...totals.values()].map(({ window, left, perMs }) => {
    const sum = left.reduce((all, each) => all + each, 0);
    return {
      ...window,
      leftPercent: sum / left.length,
      resetsAt: null,
      limitReached: sum === 0,
      nearLimit: false,
      runsOutAt: sum === 0 ? now : perMs > 0 ? now + sum / perMs : null,
    };
  });
  return { on: on.length, unread, reset, windows };
}

/** The overview's sentences: how long it lasts, what is missing, and how work is shared out. */
export function cursorOverviewNotes(
  { on, unread, reset, windows }: ReturnType<typeof cursorOverview>,
  now: number = Date.now(),
): string[] {
  const time = (at: number) => inSentence(formatShortTime(at, { now }));
  const notes =
    reset === null
      ? []
      : windows.flatMap((window) =>
          window.limitReached
            ? [`${window.label}: nothing left. The next reset is ${time(reset)}.`]
            : window.runsOutAt !== null && window.runsOutAt < reset
              ? [
                  `${window.label}: at this pace it runs out ${time(window.runsOutAt)}, before the next reset ${time(reset)}.`,
                ]
              : [],
        );
  if (reset !== null && notes.length === 0)
    notes.push(`At this pace it lasts past the next reset, ${time(reset)}.`);
  if (unread > 0 && windows.length > 0)
    notes.push(
      `Leaves out ${unread} ${unread === 1 ? "account" : "accounts"} with no current reading.`,
    );
  if (on > 1)
    notes.push(
      "New chats are spread across your accounts. When one runs out, its chats move to another, unless you chose the account for the chat.",
    );
  return notes;
}

function statusOf(account: CursorAccount) {
  if (account.status !== "active") return "needs_reconnect";
  return account.allocatorEnabled ? "connected" : "disabled";
}

/** Both allowances; a narrow list has one line, so there the one with the least left. */
function CursorUsageCell({
  windows,
  checkedAt,
}: {
  windows: readonly SubscriptionWindow[];
  checkedAt: string | null | undefined;
}) {
  const shown = windows.map((window) => ({ ...window, resetsAt: null }));
  const least = [...shown].sort((left, right) => left.leftPercent! - right.leftPercent!);
  return (
    <>
      <span className="@max-[639px]/list:hidden">
        <SubscriptionUsageCell windows={shown} fallback="Unknown" checkedAt={checkedAt} />
      </span>
      <span className="@min-[640px]/list:hidden">
        <SubscriptionUsageCell windows={least.slice(0, 1)} fallback="Unknown" />
      </span>
    </>
  );
}

/** Cursor in the list of providers: its heading with what is left, and the accounts. */
export function CursorAccountRows({
  pool,
  onOpen,
}: {
  pool: Pick<Accounts, "accounts" | "loadError" | "refresh" | "showAll" | "setShowAll">;
  onOpen: (id: string) => void;
}) {
  if (pool.loadError)
    return (
      <li className="col-span-full list-none p-3">
        <ErrorMessage
          variant="inline"
          title="Couldn't load your Cursor accounts."
          action={<RetryButton onRetry={() => pool.refresh()} />}
        >
          {pool.loadError}
        </ErrorMessage>
      </li>
    );
  const entries = pool.accounts.map((account) => {
    const status = statusOf(account);
    const limited = cursorUsageText(account);
    const windows = status === "connected" && !limited ? cursorUsageWindows(account) : [];
    // Both allowances reset together, so the row says when once.
    const reset = windows.find((window) => window.resetsAt !== null)?.resetsAt ?? null;
    return groupEntry(
      account.id,
      account,
      <SubscriptionAccountRow
        key={account.id}
        provider="cursor"
        title={subscriptionAccountName(account)}
        email={account.email}
        meta={["Only you", reset === null ? null : `Resets ${inSentence(formatShortTime(reset))}`]}
        cells={{
          usage:
            status === "needs_reconnect" ? null : status === "disabled" ? (
              <StatusBadge status="disabled" variant="dot" />
            ) : limited ? (
              <span className="text-xs leading-4.5 text-fg-muted">{limited}</span>
            ) : (
              <CursorUsageCell windows={windows} checkedAt={account.usage?.observedAt} />
            ),
        }}
        indicator={
          status === "needs_reconnect" ? { kind: "attention", label: "Sign in again" } : "open"
        }
        onOpen={() => onOpen(account.id)}
      />,
    );
  });
  const overview = cursorOverview(pool.accounts);
  return (
    <>
      <ProviderGroupHeading
        title={CURSOR_NAME}
        facts={groupFacts(entries)}
        usage={
          overview.windows.length ? (
            <SubscriptionUsageWindows
              windows={overview.windows}
              layout="stack"
              align="end"
              className="text-xs leading-4.5"
            />
          ) : null
        }
        notes={cursorOverviewNotes(overview)}
      />
      <AccountGroupRows
        title={CURSOR_NAME}
        entries={entries}
        foldOn={entries.length > FOLD_OFF_AFTER}
        showOff={pool.showAll}
        onShowOff={pool.setShowAll}
      />
    </>
  );
}

export function CursorAccountPage({
  pool,
  accountId,
  places,
}: {
  pool: Accounts;
  accountId: string;
  places: SubscriptionAccountPlaces;
}) {
  return (
    <SubscriptionAccountPage
      pool={pool}
      accountId={accountId}
      places={places}
      client={pool.client}
      provider="cursor"
      providerName={CURSOR_NAME}
      connectionKind={null}
      choosesPrimary={false}
      plan={() => CURSOR_NAME}
      renderUsage={(account) => {
        // An ended sign-in says nothing about limits; the page asks for a new one.
        if (statusOf(account) === "needs_reconnect") return null;
        const now = Date.now();
        const limited = cursorUsageText(account, now);
        const windows = cursorUsageWindows(account, now);
        return (
          <DetailSection title="Usage">
            {limited ? <p className="m-0 mb-3 text-sm leading-5">{limited}</p> : null}
            {windows.length ? (
              <UsageMeterGroup
                windows={subscriptionUsageReadings(windows, now)}
                checked={
                  account.usage?.observedAt ? (
                    <RelativeTime date={account.usage.observedAt} prefix="Checked" />
                  ) : undefined
                }
              />
            ) : (
              <p className="m-0 text-sm leading-5">What's left is unknown right now.</p>
            )}
            <p className="m-0 mt-3 text-sm leading-5 text-fg-muted">
              When an account runs out, automatic choice uses another of your Cursor accounts.
            </p>
            {account.expiresAt ? (
              <p className="m-0 mt-3 text-sm leading-5 text-fg-muted">
                {`Sign in again by ${inSentence(formatAbsoluteTime(Date.parse(account.expiresAt)))}.`}
              </p>
            ) : null}
          </DetailSection>
        );
      }}
      renderModels={(account) =>
        account.models.length ? (
          <DetailSection
            title="Models"
            description="Your Cursor plan pays for these. If you allow additional usage in Cursor, they can also cost extra."
          >
            <SettingRowGroup className="-my-3">
              {account.models.map((model) => (
                <SettingRow
                  key={model.id}
                  label={model.label}
                  description={limitText(model.limitedUntil ?? null, Date.now()) ?? undefined}
                  control={null}
                />
              ))}
            </SettingRowGroup>
          </DetailSection>
        ) : null
      }
    />
  );
}

const OUTCOME_TEXT = {
  failed: "The sign-in didn't finish. Start it again.",
  other_account: "You signed in with a different Cursor account. Start again with the same one.",
  no_models: "This Cursor account has no models Opengeni can use.",
} as const;

/** Approve on Cursor's page; this page finishes by itself. */
export function CursorConnectPage({
  pool,
  accountId,
  planNote,
  onClose,
  onConnected,
}: {
  pool: Accounts;
  accountId: string | undefined;
  planNote: ReactNode;
  onClose: () => void;
  onConnected: (accountId: string) => void;
}) {
  const listLabel = useModelsListLabel();
  const [attempt, setAttempt] = useState<{
    connectToken: string;
    authorizationUrl: string;
    until: number;
  } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const account = pool.accounts.find((candidate) => candidate.id === accountId);
  // The service hands a finished sign-in out once, so a new render must never
  // restart the poll that is fetching it: only a new attempt does.
  const latest = useRef({ ...pool, onConnected });
  latest.current = { ...pool, onConnected };
  const { client, workspaceId } = pool;
  useEffect(() => {
    if (!attempt) return;
    const { client: poller, workspaceId: startedIn } = latest.current;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const end = (text: string) => {
      setAttempt(null);
      setProblem(text);
    };
    const poll = async () => {
      try {
        const result = await poller.cursorConnectPoll(startedIn, attempt.connectToken);
        if (stopped) return;
        if (result.outcome === "connected") {
          await notifyModelConnectionsChanged(poller);
          await latest.current.refresh();
          if (!stopped) latest.current.onConnected(result.accountId);
          return;
        }
        if (result.outcome !== "pending") return end(OUTCOME_TEXT[result.outcome]);
      } catch (error) {
        if (!stopped) end(`Couldn't connect Cursor. ${apiErrorAdvice(error)}`);
        return;
      }
      if (Date.now() > attempt.until) return end(OUTCOME_TEXT.failed);
      timer = setTimeout(() => void poll(), POLL_MS);
    };
    timer = setTimeout(() => void poll(), POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [attempt]);
  return (
    <ModelsFormPage
      connectStep
      title={`${accountId ? "Sign in again to" : "Connect"} ${CURSOR_NAME}`}
      headerAside={<ProviderTile provider="cursor" />}
      description={
        account?.email
          ? `Sign in with the same Cursor account (${account.email}).`
          : "Sign in with the Cursor account you want to use. You can add more than one."
      }
      backLabel={account ? subscriptionAccountName(account) : listLabel}
      onClose={onClose}
      submitLabel="Sign in with Cursor"
      pendingLabel="Opening Cursor…"
      submitDisabled={Boolean(attempt)}
      onSubmit={async () => {
        setProblem(null);
        const navigation = reserveBrowserConnectNavigation(window);
        try {
          const started = await client.cursorConnectStart(workspaceId, accountId);
          navigation.navigation.openPopup(started.authorizationUrl);
          setAttempt({ ...started, until: Date.now() + SIGN_IN_MS });
          return false;
        } catch (error) {
          navigation.close();
          throw userFacingError(error, `Couldn't start Cursor sign-in. ${apiErrorAdvice(error)}`);
        }
      }}
      onSubmitted={onClose}
    >
      <div className="grid gap-3">
        {planNote}
        {attempt ? (
          <div
            role="status"
            className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm leading-5"
          >
            <span>Waiting for you to approve in Cursor…</span>
            <Button asChild variant="link" size="sm">
              <a href={attempt.authorizationUrl} target="_blank" rel="noopener noreferrer">
                Open Cursor again
              </a>
            </Button>
          </div>
        ) : null}
        {problem ? <ErrorMessage variant="inline" announce title={problem} /> : null}
        <p className="m-0 text-sm leading-5 text-fg-muted">
          Only you can use this subscription. Opengeni gets its own key, which you can revoke in
          Cursor&apos;s settings.
        </p>
      </div>
    </ModelsFormPage>
  );
}
