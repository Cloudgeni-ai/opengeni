import type { SubscriptionAccountSummary } from "@opengeni/sdk";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { UnplugIcon } from "lucide-react";
import { reserveBrowserConnectNavigation } from "@opengeni/connect";
import { toast } from "sonner";
import { useAppContext } from "@opengeni/react/app/app-context";
import {
  ModelsFormPage,
  ProviderTile,
  useModelsListLabel,
} from "@opengeni/react/app/components/models/models-ui";
import { DestructiveConfirm } from "@opengeni/react/app/components/ui/destructive-confirm";
import { canConnectAntigravity } from "@opengeni/react/app/lib/permissions";
import {
  MODEL_SETTINGS_STALE_TIME_MS,
  notifyModelConnectionsChanged,
  useSharedQuery,
} from "@opengeni/react/app/lib/shared-query";
import {
  apiErrorAdvice,
  apiErrorDetails,
  apiErrorFacts,
  userFacingError,
} from "@opengeni/react/ui/api-error";
import { Button } from "@opengeni/react/ui/button";
import { DetailPage, DetailPageHeader } from "@opengeni/react/ui/detail-page";
import { DetailSkeleton } from "@opengeni/react/ui/detail-sheet";
import { DropdownMenuItem } from "@opengeni/react/ui/dropdown-menu";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { Field, FieldStack } from "@opengeni/react/ui/field";
import { FLUSH_DETAIL_PAGE_CLASS } from "@opengeni/react/ui/flush-form-page";
import { MoreMenu, RowButton } from "@opengeni/react/ui/page-actions";
import { StatusBadge } from "@opengeni/react/ui/status-badge";
import { SecretInput } from "@/components/ui/secret-field";
import { SubscriptionAccountRow } from "./subscription-account-ui";
import { subscriptionPoolQueryPrefix } from "./use-subscription-account-pool";

export const ANTIGRAVITY_NAME = "Google Antigravity (Gemini)";

// Google accounts are never shared pools. Use the same cache and refresh
// as the other subscriptions, without their allocator or access controls.
export function useAntigravityAccounts(workspaceId: string, canManageConnections: boolean) {
  const { client, clientConfig, accessContext } = useAppContext();
  const enabled =
    clientConfig.antigravitySubscriptionEnabled === true &&
    canManageConnections &&
    canConnectAntigravity(accessContext, workspaceId);
  const query = useSharedQuery(
    client,
    [
      ...subscriptionPoolQueryPrefix("antigravity"),
      "user",
      workspaceId,
      accessContext?.subjectId ?? null,
    ],
    () => client.listAntigravityAccounts(workspaceId),
    { enabled, staleTimeMs: MODEL_SETTINGS_STALE_TIME_MS },
  );
  const accounts = query.data?.accounts.filter((account) => account.scope === "user") ?? [];
  return { ...query, accounts, enabled, client, workspaceId };
}

type Accounts = ReturnType<typeof useAntigravityAccounts>;

function LoadError({ pool }: { pool: Accounts }) {
  const status = apiErrorFacts(pool.error).status;
  return (
    <ErrorMessage
      variant="inline"
      title="Couldn't load your Google Antigravity accounts."
      {...apiErrorDetails(pool.error)}
      action={<RowButton onClick={() => void pool.refresh()}>Try again</RowButton>}
    >
      {status === 401 || status === 403 ? apiErrorAdvice(pool.error) : null}
    </ErrorMessage>
  );
}

function nameOf(account: SubscriptionAccountSummary) {
  return account.label || account.email || ANTIGRAVITY_NAME;
}

function statusOf(account: SubscriptionAccountSummary) {
  if (account.status === "disabled" || !account.allocatorEnabled) return "disabled";
  return account.status === "active" ? "connected" : "needs_reconnect";
}

export function AntigravityAccountRows({
  pool,
  onOpen,
}: {
  pool: Accounts;
  onOpen: (id: string) => void;
}) {
  if (pool.error)
    return (
      <li className="col-span-full list-none p-3">
        <LoadError pool={pool} />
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
        meta={["Only you", ANTIGRAVITY_NAME]}
        cells={{
          usage: status === "disabled" ? <StatusBadge status="disabled" variant="dot" /> : null,
        }}
        indicator={
          status === "needs_reconnect" ? { kind: "attention", label: "Needs reconnect" } : "open"
        }
        onOpen={() => onOpen(account.id)}
      />
    );
  });
}

export function AntigravityPage({
  pool,
  accountId,
  connect,
  planNote,
  onClose,
  onReconnect,
}: {
  pool: Accounts;
  accountId: string | undefined;
  connect: boolean;
  planNote: ReactNode;
  onClose: () => void;
  onReconnect: (id: string) => void;
}) {
  const listLabel = useModelsListLabel();
  const [disconnecting, setDisconnecting] = useState(false);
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
  if (accountId && (!account || pool.error)) {
    return (
      <DetailPage back={back} className={FLUSH_DETAIL_PAGE_CLASS}>
        {pool.loading ? (
          <DetailSkeleton />
        ) : pool.error ? (
          <LoadError pool={pool} />
        ) : (
          <DetailPageHeader title="This account isn't connected here" />
        )}
      </DetailPage>
    );
  }
  if (connect || !account) {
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
              const started = await pool.client.antigravityConnectStart(
                pool.workspaceId,
                accountId,
              );
              if (!mounted.current) {
                navigation.close();
                return false;
              }
              setAttempt(started);
              navigation.navigation.openPopup(started.authorizationUrl);
              return false;
            } catch (error) {
              navigation.close();
              throw userFacingError(
                error,
                `Couldn't start Google sign-in. ${apiErrorAdvice(error)}`,
              );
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
  const name = nameOf(account);
  return (
    <DetailPage back={back} className={FLUSH_DETAIL_PAGE_CLASS}>
      <DetailPageHeader
        leading={<ProviderTile provider="antigravity" />}
        title={name}
        chips={<StatusBadge status={statusOf(account)} variant="outline" />}
        meta={[ANTIGRAVITY_NAME, account.email !== name ? account.email : null, "Only you"]}
        actions={
          <>
            <RowButton onClick={() => onReconnect(account.id)}>Sign in again</RowButton>
            <MoreMenu label={`More actions for ${name}`}>
              <DropdownMenuItem variant="destructive" onSelect={() => setDisconnecting(true)}>
                <UnplugIcon /> Disconnect
              </DropdownMenuItem>
            </MoreMenu>
          </>
        }
      />
      <p className="mt-4 text-sm text-fg-muted">
        {statusOf(account) === "needs_reconnect"
          ? "Sign in again with the same Google account to continue using Gemini."
          : statusOf(account) === "disabled"
            ? "This account can't be used for new work."
            : "Choose Gemini under Google Antigravity in the app’s model picker to use this subscription."}
      </p>
      <DestructiveConfirm
        open={disconnecting}
        onOpenChange={setDisconnecting}
        title={`Disconnect ${name}?`}
        consequences={[
          "Opengeni will stop using this account for Gemini. Your Google subscription won't be cancelled.",
          "You'll need to sign in with Google again to reconnect it.",
        ]}
        confirmLabel="Disconnect"
        pendingLabel="Disconnecting…"
        onConfirm={async () => {
          try {
            await pool.client.disconnectAntigravityAccount(pool.workspaceId, account.id);
          } catch (error) {
            throw userFacingError(
              error,
              `Couldn't disconnect Google Antigravity. ${apiErrorAdvice(error)}`,
            );
          }
          await notifyModelConnectionsChanged(pool.client);
          if (mounted.current) {
            toast.success("Google Antigravity disconnected");
            onClose();
          }
        }}
      />
    </DetailPage>
  );
}
