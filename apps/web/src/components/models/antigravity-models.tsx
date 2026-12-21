import type { AntigravityAccount, AntigravityAccountsResponse } from "@opengeni/sdk";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { reserveBrowserConnectNavigation } from "@opengeni/connect";
import { useAppContext } from "@opengeni/react/app/app-context";
import {
  ModelsFormPage,
  ProviderTile,
  useModelsListLabel,
} from "@opengeni/react/app/components/models/models-ui";
import {
  SubscriptionUsageCell,
  subscriptionUsageReadings,
} from "@opengeni/react/app/components/models/subscription-usage";
import { canConnectAntigravity } from "@opengeni/react/app/lib/permissions";
import { labelEffort } from "@opengeni/react/app/lib/session-tools";
import { notifyModelConnectionsChanged } from "@opengeni/react/app/lib/shared-query";
import {
  subscriptionLimit,
  subscriptionPlanLabel,
  subscriptionWindows,
  type SubscriptionWindow,
} from "@opengeni/react/app/lib/subscription-accounts";
import { apiErrorAdvice, userFacingError } from "@opengeni/react/ui/api-error";
import { Button } from "@opengeni/react/ui/button";
import { DetailPage, DetailPageHeader } from "@opengeni/react/ui/detail-page";
import { DetailSection, DetailSkeleton } from "@opengeni/react/ui/detail-sheet";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { Field, FieldStack } from "@opengeni/react/ui/field";
import { FLUSH_DETAIL_PAGE_CLASS } from "@opengeni/react/ui/flush-form-page";
import { RowButton } from "@opengeni/react/ui/page-actions";
import { formatAbsoluteTime, RelativeTime } from "@opengeni/react/ui/relative-time";
import { SettingRow, SettingRowGroup } from "@opengeni/react/ui/setting-row";
import { StatusBadge } from "@opengeni/react/ui/status-badge";
import { UsageMeterGroup } from "@opengeni/react/ui/usage-meter";
import { SecretInput } from "@/components/ui/secret-field";
import {
  SubscriptionAccountPage,
  type SubscriptionAccountPlaces,
} from "./subscription-account-detail";
import { SubscriptionAccountRow } from "./subscription-account-ui";
import {
  subscriptionAccountName,
  useSubscriptionAccountPool,
  type SubscriptionAccountPoolOperations,
} from "./use-subscription-account-pool";

export const ANTIGRAVITY_NAME = "Google Antigravity (Gemini)";

/**
 * Your own Google Antigravity accounts, through the same list, mutations and
 * cache as the other subscriptions. Google accounts are personal only: no
 * rotation or primary account to choose.
 */
export function useAntigravityAccounts(workspaceId: string, canManageConnections: boolean) {
  const { client, clientConfig, accessContext } = useAppContext();
  const enabled =
    clientConfig.antigravitySubscriptionEnabled === true &&
    canManageConnections &&
    canConnectAntigravity(accessContext, workspaceId);
  const operations = useMemo<SubscriptionAccountPoolOperations<AntigravityAccount>>(
    () => ({
      // The server validates each account as `AntigravityAccount`; the SDK
      // method keeps its original declared type for older callers.
      load: async () =>
        (await client.listAntigravityAccounts(workspaceId)) as AntigravityAccountsResponse,
      rotation: async () => undefined,
      activate: async () => undefined,
      allocator: (account, turnedOn) =>
        client.setAntigravityAccountAllocator(workspaceId, account.id, {
          enabled: turnedOn,
          expectedVersion: account.allocatorVersion,
        }),
      rename: (account, label) => client.renameAntigravityAccount(workspaceId, account.id, label),
      disconnect: async (account) => {
        await client.disconnectAntigravityAccount(workspaceId, account.id);
        await notifyModelConnectionsChanged(client);
      },
    }),
    [client, workspaceId],
  );
  const pool = useSubscriptionAccountPool({
    operations,
    client,
    identity: `antigravity:${workspaceId}:${accessContext?.subjectId ?? ""}`,
    providerName: "Google Antigravity",
    workspaceId,
    canManage: enabled,
    enabled,
  });
  return { ...pool, enabled, client, workspaceId };
}

type Accounts = ReturnType<typeof useAntigravityAccounts>;

function nameOf(account: AntigravityAccount) {
  return subscriptionAccountName(account);
}

/** The Google AI plan the account pays with: "Google AI Pro". */
export function antigravityPlan(account: AntigravityAccount): string {
  return subscriptionPlanLabel("antigravity", account.plan) ?? "Google AI plan";
}

/** The Gemini 5-hour and weekly limits from the last reading, as the shared usage windows. */
export function antigravityUsageWindows(
  account: AntigravityAccount,
  now: number = Date.now(),
): SubscriptionWindow[] {
  return subscriptionWindows("antigravity", account.usage?.windows ?? [], now);
}

/**
 * Words for a limit no shown window explains: Google refused without saying
 * when it resets, so the account rests until Opengeni tries it again.
 */
export function antigravityLimitMessage(
  account: AntigravityAccount,
  now: number = Date.now(),
): string | null {
  const windows = antigravityUsageWindows(account, now);
  const limit = subscriptionLimit(windows, account.usage?.exhaustedUntil ?? null, now);
  if (!limit.reached || windows.some((window) => window.limitReached)) return null;
  return limit.until === null
    ? "Limit reached"
    : `Limit reached until ${formatAbsoluteTime(limit.until, { now })}`;
}

function statusOf(account: AntigravityAccount) {
  if (account.status !== "active") return "needs_reconnect";
  return account.allocatorEnabled ? "connected" : "disabled";
}

export function AntigravityAccountRows({
  pool,
  onOpen,
}: {
  pool: Accounts;
  onOpen: (id: string) => void;
}) {
  if (pool.loadError)
    return (
      <li className="col-span-full list-none p-3">
        <ErrorMessage
          variant="inline"
          title="Couldn't load your Google Antigravity accounts."
          action={<RowButton onClick={() => void pool.refresh()}>Try again</RowButton>}
        >
          {pool.loadError}
        </ErrorMessage>
      </li>
    );
  return pool.accounts.map((account) => {
    const status = statusOf(account);
    return (
      <SubscriptionAccountRow
        key={account.id}
        provider="antigravity"
        title={nameOf(account)}
        email={account.email}
        meta={["Only you", antigravityPlan(account)]}
        cells={{
          usage:
            status === "needs_reconnect" ? null : status === "disabled" ? (
              <StatusBadge status="disabled" variant="dot" />
            ) : (
              <SubscriptionUsageCell
                windows={antigravityUsageWindows(account)}
                fallback={antigravityLimitMessage(account) ?? undefined}
                checkedAt={account.usage?.observedAt}
              />
            ),
        }}
        indicator={
          status === "needs_reconnect" ? { kind: "attention", label: "Needs reconnect" } : "open"
        }
        onOpen={() => onOpen(account.id)}
      />
    );
  });
}

/** One Gemini model, with the thinking levels you choose as its reasoning effort. */
function ModelsSection({ account }: { account: AntigravityAccount }) {
  const models = account.models ?? [];
  if (!models.length) return null;
  return (
    <DetailSection
      title="Models"
      description="Choose the thinking level next to the model in the model picker."
    >
      <SettingRowGroup className="-my-3">
        {models.map((model) => (
          <SettingRow
            key={model.id}
            label={model.label}
            description={
              model.efforts.length
                ? `Thinking: ${model.efforts.map((effort) => labelEffort(effort)).join(", ")}`
                : "One thinking level"
            }
            control={
              model.defaultEffort ? (
                <span className="text-sm text-fg-muted">
                  {`Default: ${labelEffort(model.defaultEffort)}`}
                </span>
              ) : null
            }
          />
        ))}
      </SettingRowGroup>
    </DetailSection>
  );
}

export function AntigravityAccountPage({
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
      provider="antigravity"
      providerName="Google Antigravity"
      connectionKind={null}
      plan={antigravityPlan}
      renderUsage={(account) => {
        const now = Date.now();
        const windows = antigravityUsageWindows(account, now);
        const limit = antigravityLimitMessage(account, now);
        return (
          <DetailSection title="Usage">
            {limit ? <p className="m-0 mb-3 text-sm leading-5 text-fg-muted">{limit}</p> : null}
            {windows.length ? (
              <UsageMeterGroup
                windows={subscriptionUsageReadings(windows, now)}
                checked={
                  account.usage?.observedAt ? (
                    <RelativeTime date={account.usage.observedAt} prefix="Checked" />
                  ) : undefined
                }
              />
            ) : limit ? null : (
              <p className="m-0 text-sm leading-5 text-fg-muted">
                Your Gemini limits show here after your next message with this account.
              </p>
            )}
          </DetailSection>
        );
      }}
      renderModels={(account) => <ModelsSection account={account} />}
    />
  );
}

/** Sign in with Google, or sign an account in again (`accountId`). */
export function AntigravityConnectPage({
  pool,
  accountId,
  planNote,
  onClose,
}: {
  pool: Accounts;
  accountId: string | undefined;
  planNote: ReactNode;
  onClose: () => void;
}) {
  const listLabel = useModelsListLabel();
  // Google's sign-in page shows a code; it is pasted back here to finish.
  const [attempt, setAttempt] = useState<{
    connectToken: string;
    authorizationUrl: string;
  } | null>(null);
  const [code, setCode] = useState("");
  const [signInError, setSignInError] = useState<string | null>(null);
  const mounted = useMemo(
    () => ({ client: pool.client, workspaceId: pool.workspaceId, accountId, current: false }),
    [pool.client, pool.workspaceId, accountId],
  );
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, [mounted]);
  const account = pool.accounts.find((candidate) => candidate.id === accountId);
  const back = { label: listLabel, onClick: onClose };
  if (accountId && (!account || pool.loadError)) {
    return (
      <DetailPage back={back} className={FLUSH_DETAIL_PAGE_CLASS}>
        {pool.loading ? (
          <DetailSkeleton />
        ) : pool.loadError ? (
          <ErrorMessage
            variant="inline"
            title="Couldn't load your Google Antigravity accounts."
            action={<RowButton onClick={() => void pool.refresh()}>Try again</RowButton>}
          >
            {pool.loadError}
          </ErrorMessage>
        ) : (
          <DetailPageHeader title="This account isn't connected here" />
        )}
      </DetailPage>
    );
  }
  return (
    <ModelsFormPage
      connectStep
      title={`${account ? "Reconnect" : "Connect"} ${ANTIGRAVITY_NAME}`}
      headerAside={<ProviderTile provider="antigravity" />}
      description={
        account
          ? `Sign in again with the same Google account${account.email ? ` (${account.email})` : ""}.`
          : "Sign in with the Google account that has your Antigravity subscription."
      }
      backLabel={account ? nameOf(account) : "Connect provider"}
      onClose={onClose}
      submitLabel={attempt ? "Complete sign-in" : "Sign in with Google"}
      pendingLabel={attempt ? "Connecting…" : "Opening Google…"}
      submitDisabled={Boolean(attempt) && !code.trim()}
      onSubmit={async () => {
        setSignInError(null);
        if (!attempt) {
          const navigation = reserveBrowserConnectNavigation(window);
          try {
            const started = await pool.client.antigravityConnectStart(pool.workspaceId, accountId);
            if (!mounted.current) {
              navigation.close();
              return false;
            }
            setAttempt(started);
            navigation.navigation.openPopup(started.authorizationUrl);
            return false;
          } catch (error) {
            navigation.close();
            throw userFacingError(error, `Couldn't start Google sign-in. ${apiErrorAdvice(error)}`);
          }
        }
        try {
          await pool.client.antigravityConnectComplete(pool.workspaceId, {
            connectToken: attempt.connectToken,
            code: code.trim(),
          });
        } catch (error) {
          setSignInError(`Couldn't connect Google Antigravity. ${apiErrorAdvice(error)}`);
          return false;
        }
        setAttempt(null);
        setCode("");
        await notifyModelConnectionsChanged(pool.client);
        await pool.refresh();
        return true;
      }}
      onSubmitted={onClose}
    >
      {planNote}
      <FieldStack>
        <Field
          label="Sign-in code"
          hint={
            attempt
              ? "Approve access on Google's page, then paste the code it shows."
              : "Start sign-in to get a code."
          }
          aside={
            attempt ? (
              <Button asChild variant="link" size="sm">
                <a href={attempt.authorizationUrl} target="_blank" rel="noopener noreferrer">
                  Open Google sign-in
                </a>
              </Button>
            ) : null
          }
        >
          <SecretInput
            value={code}
            autoComplete="off"
            aria-label="Google sign-in code"
            disabled={!attempt}
            onChange={(event) => {
              setCode(event.target.value);
              setSignInError(null);
            }}
          />
        </Field>
        {signInError ? <ErrorMessage variant="inline" announce title={signInError} /> : null}
      </FieldStack>
      <p className="m-0 text-sm leading-5 text-fg-muted">
        Only you can use this subscription. Choose Gemini under Google Antigravity in the app’s
        model picker.
      </p>
    </ModelsFormPage>
  );
}
