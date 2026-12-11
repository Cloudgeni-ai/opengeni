import type { CodexAccount, ModelConnectionAccessResponse } from "@opengeni/sdk";
import { CheckIcon, PencilIcon, UnplugIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useOrganizationCodexOverview } from "@/components/models/use-organization-codex-overview";
import { ModelSettingsPlaceholder } from "@opengeni/react/app/components/models/model-settings-placeholder";
import { invalidateSharedQueries } from "@opengeni/react/app/lib/shared-query";

import {
  CodexDeviceCodePanel,
  CodexRedemptionDialog,
  ResetCreditInventory,
  codexAccountName,
  hasResetInventory,
  planLabel,
  planReportsNoResets,
  useCodexResetRedemption,
} from "@/components/codex-connection";
import {
  ConnectionAccessFormPage,
  ConnectionAccessRows,
  useConnectionAccess,
} from "@/components/connection-access-settings";
import {
  ModelsFormPage,
  ProviderTile,
  RenameAccountDialog,
  organizationReachLabel,
  type ModelsScopeLabels,
  useModelsListLabel,
} from "@opengeni/react/app/components/models/models-ui";
import { MoreMenu, RowButton } from "@opengeni/react/ui/page-actions";
import { DeviceSignInStatus } from "@/components/subscription-device-code-panel";
import type { OrganizationCodexSubscriptions } from "@/components/organization-codex-subscriptions";
import { Button } from "@opengeni/react/ui/button";
import { DestructiveConfirm } from "@opengeni/react/app/components/ui/destructive-confirm";
import { DetailPage, DetailPageBody, DetailPageHeader } from "@opengeni/react/ui/detail-page";
import { DetailSection, DetailSkeleton } from "@opengeni/react/ui/detail-sheet";
import { DropdownMenuItem } from "@opengeni/react/ui/dropdown-menu";
import { EmptyState } from "@opengeni/react/ui/empty-state";
import { FieldStack } from "@opengeni/react/ui/field";
import { Notice } from "@opengeni/react/ui/notice";
import { SettingRow, SettingRowGroup } from "@opengeni/react/ui/setting-row";
import { StatusBadge } from "@opengeni/react/ui/status-badge";
import { Switch } from "@opengeni/react/ui/switch";
import { CODEX_EXTRA_CREDITS_DESCRIPTION, OrganizationCodexUsage } from "./codex-account-usage";
import { EnableAccountRow } from "@/components/models/subscription-account-ui";
import { FLUSH_DETAIL_PAGE_CLASS } from "@opengeni/react/ui/flush-form-page";

/* ----------------------------------------------------------------------------
   The organization's Codex accounts on the one Models page: each account's
   page (Primary, Available in, Models it can serve), its access form and the
   Connect step for everyone in the organization. The rows live on the page,
   where they merge with what this workspace uses.
   -------------------------------------------------------------------------- */

/**
 * Whether an organization account reaches a workspace, from its "Available
 * in" policy and the workspaces that connected it. Null while unknown (still
 * loading, or the read failed) or when it is limited to chosen people; false
 * when that choice is empty (no one uses it).
 */
export function reachesWorkspace(
  access: ModelConnectionAccessResponse | null,
  workspace: { id: string; personal: boolean },
): boolean | null {
  if (!access) return null;
  const { policy, personalWorkspacesSupported } = access;
  // Chosen people use it wherever they work: not a property of the workspace.
  if (policy.allowedPeople) return policy.allowedPeople.length > 0 ? null : false;
  if (workspace.personal) return personalWorkspacesSupported && policy.allowPersonalWorkspaces;
  return (
    policy.allowedWorkspaces === null ||
    policy.allowedWorkspaces.includes(workspace.id) ||
    (access.localWorkspaceIds ?? []).includes(workspace.id)
  );
}

export interface OrgCodexPlaces {
  organizationName: string;
  openAccount: (accountId: string) => void;
  /** Opens the connect step; with an account, to sign that account in again. */
  openConnect: (reconnectAccountId?: string) => void;
  openAccess: (accountId: string) => void;
  backToList: () => void;
  /** The tags for who an account is for; its page says everyone or selected workspaces. */
  scope: ModelsScopeLabels;
}

export function OrgCodexAccountPage({
  codex,
  accountId,
  places,
}: {
  codex: OrganizationCodexSubscriptions;
  accountId: string;
  places: OrgCodexPlaces;
}) {
  const listLabel = useModelsListLabel();
  const account = codex.accounts.find((candidate) => candidate.id === accountId) ?? null;
  const back = { label: listLabel, onClick: places.backToList };
  if (codex.loading) {
    return (
      <DetailPage back={back} className={FLUSH_DETAIL_PAGE_CLASS}>
        <DetailSkeleton />
      </DetailPage>
    );
  }
  if (!account) {
    return (
      <DetailPage back={back} className={FLUSH_DETAIL_PAGE_CLASS}>
        <EmptyState
          variant="page"
          icon={<UnplugIcon />}
          title="This account isn't connected"
          description="It may have been disconnected."
          action={<RowButton onClick={places.backToList}>Back to Models</RowButton>}
        />
      </DetailPage>
    );
  }
  return <OrgCodexAccountDetail codex={codex} account={account} places={places} />;
}

function OrgCodexAccountDetail({
  codex,
  account,
  places,
}: {
  codex: OrganizationCodexSubscriptions;
  account: CodexAccount;
  places: OrgCodexPlaces;
}) {
  const listLabel = useModelsListLabel();
  const [renaming, setRenaming] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  // Bumped after a reset is redeemed, so the usage above reads the fresh limits.
  const [usageEpoch, setUsageEpoch] = useState(0);
  const name = codexAccountName(account);
  const access = useConnectionAccess({
    client: codex.client,
    organizationId: codex.organizationId,
    kind: "codex",
    connectionId: account.id,
  });
  const reconnect = account.status !== "active";
  return (
    <DetailPage
      back={{ label: listLabel, onClick: places.backToList }}
      className={FLUSH_DETAIL_PAGE_CLASS}
    >
      <DetailPageHeader
        leading={<ProviderTile provider="codex" />}
        title={name}
        chips={
          reconnect ? (
            <StatusBadge status="needs_reconnect" variant="outline" />
          ) : !account.allocatorEnabled ? (
            <StatusBadge status="disabled" variant="outline" />
          ) : null
        }
        meta={[
          planLabel(account.plan, "ChatGPT"),
          account.email && account.email !== name ? account.email : null,
          organizationReachLabel(places.scope, access.data),
        ]}
        actions={
          <MoreMenu label={`More actions for ${name}`}>
            <DropdownMenuItem onSelect={() => setRenaming(true)}>
              <PencilIcon />
              Rename
            </DropdownMenuItem>
            <DropdownMenuItem variant="destructive" onSelect={() => setDisconnecting(true)}>
              <UnplugIcon />
              Disconnect
            </DropdownMenuItem>
          </MoreMenu>
        }
      />
      <DetailPageBody>
        {reconnect ? (
          <DetailSection>
            <Notice
              tone="waiting"
              title="Sign in to ChatGPT again"
              action={
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  onClick={() => places.openConnect(account.id)}
                  className="rounded-[10px] pointer-coarse:h-11"
                >
                  Sign in again
                </Button>
              }
            >
              {account.lastError ?? "This account can't be used until someone signs in again."}
            </Notice>
          </DetailSection>
        ) : null}
        <DetailSection title="Usage">
          <OrganizationCodexUsage
            key={`${codex.organizationId}:${account.id}:${usageEpoch}`}
            client={codex.client}
            organizationId={codex.organizationId}
            account={account}
            onNeedsReconnect={codex.refresh}
          />
        </DetailSection>
        <DetailSection title="Settings">
          <SettingRowGroup className="-my-3">
            <EnableAccountRow
              name={name}
              checked={account.allocatorEnabled}
              pending={codex.working === `allocator:${account.id}`}
              disabled={codex.busy}
              onCheckedChange={(next) => void codex.setAllocator(account, next)}
            />
            <SettingRow
              label="Use extra credits"
              description={CODEX_EXTRA_CREDITS_DESCRIPTION}
              control={
                <Switch
                  aria-label={`Use extra credits on ${name}`}
                  checked={account.extraCreditsEnabled ?? false}
                  pending={codex.working === `extra-credits:${account.id}`}
                  disabled={codex.busy}
                  onCheckedChange={(next) => void codex.setExtraCredits(account, next)}
                />
              }
            />
            {/* A workspace's account can't be the organization primary; shown once known. */}
            {codex.accounts.length > 1 && !access.data?.managedByWorkspaceId ? (
              <SettingRow
                label="Primary account"
                description="New chats start here when work isn’t spread across accounts."
                control={
                  !access.data ? (
                    <ModelSettingsPlaceholder />
                  ) : account.id === codex.activeAccountId ? (
                    <span className="inline-flex h-8 items-center gap-1.5 text-sm font-medium text-fg-muted">
                      <CheckIcon aria-hidden="true" className="size-4 text-status-idle" />
                      Primary
                    </span>
                  ) : (
                    <RowButton
                      disabled={codex.busy || reconnect}
                      onClick={() => void codex.activate(account)}
                    >
                      Make primary
                    </RowButton>
                  )
                }
              />
            ) : null}
            <ConnectionAccessRows
              access={access}
              organization
              canManage
              onEdit={() => places.openAccess(account.id)}
            />
          </SettingRowGroup>
        </DetailSection>
        <OrgCodexResets
          codex={codex}
          account={account}
          busy={codex.busy}
          onReconnect={() => places.openConnect(account.id)}
          onRedeemed={() => setUsageEpoch((epoch) => epoch + 1)}
        />
      </DetailPageBody>
      <RenameAccountDialog
        open={renaming}
        onOpenChange={setRenaming}
        name={name}
        label={account.label}
        provider="ChatGPT"
        onSave={(label) => codex.rename(account, label)}
      />
      <DestructiveConfirm
        open={disconnecting}
        onOpenChange={setDisconnecting}
        title={`Disconnect ${name}?`}
        consequences={[
          `Workspaces that use ${name} stop using it for new work.`,
          "Work already running finishes first.",
          "You'll need to sign in to ChatGPT again to reconnect it.",
        ]}
        confirmLabel="Disconnect"
        pendingLabel="Disconnecting…"
        onConfirm={async () => {
          await codex.disconnect(account);
          places.backToList();
        }}
      />
    </DetailPage>
  );
}

/**
 * An organization account's usage limit resets, on its page in Organization
 * settings: its owners and admins redeem them here, whether or not any
 * workspace uses the account. Redeeming is done by the person in their own
 * browser, never by an agent.
 */
function OrgCodexResets({
  codex,
  account,
  busy,
  onReconnect,
  onRedeemed,
}: {
  codex: OrganizationCodexSubscriptions;
  account: CodexAccount;
  busy: boolean;
  onReconnect: () => void;
  onRedeemed: () => void;
}) {
  const { client, organizationId } = codex;
  const query = useOrganizationCodexOverview(client, organizationId, account);
  // Reset details come only from the live read; the saved reading carries a
  // count at most, so the section waits for the live read.
  const overview = query.live ?? undefined;
  const afterRedemption = useCallback(async () => {
    await invalidateSharedQueries(client, ["model-settings"]);
    onRedeemed();
  }, [client, onRedeemed]);
  const resets = useCodexResetRedemption("organization", organizationId, afterRedemption);
  const attempts = resets.redemptionAttempts(account.id, overview);
  if (planReportsNoResets(overview, attempts)) return null;
  const count = overview?.resetCredits.availableCount ?? 0;
  return (
    <DetailSection title={count > 0 ? `Usage limit resets (${count})` : "Usage limit resets"}>
      {!overview ? (
        <SettingRow
          label={
            query.error ? (
              "Couldn't check usage limit resets."
            ) : query.loading || query.fetching ? (
              <ModelSettingsPlaceholder />
            ) : (
              "Sign in to check usage limit resets."
            )
          }
          control={
            query.error ? (
              <RowButton variant="ghost" onClick={() => void query.refresh()}>
                Try again
              </RowButton>
            ) : null
          }
        />
      ) : !hasResetInventory(overview, attempts) ? (
        <SettingRow label="No usage limit resets available" />
      ) : (
        <ResetCreditInventory
          organization
          overview={overview}
          busy={busy || resets.preparingReset != null}
          recoveryAttempts={attempts}
          onRedeem={(credit, recovery) => void resets.beginRedemption(account.id, credit, recovery)}
          onReconnectSameAccount={onReconnect}
        />
      )}
      <CodexRedemptionDialog
        codex={{
          redemption: resets.redemption,
          now: Date.now(),
          closeRedemption: resets.closeRedemption,
          confirmRedemption: resets.confirmRedemption,
        }}
      />
    </DetailSection>
  );
}

export function OrgCodexAccessPage({
  codex,
  accountId,
  organizationName,
  onClose,
}: {
  codex: OrganizationCodexSubscriptions;
  accountId: string;
  organizationName?: string | undefined;
  onClose: () => void;
}) {
  const account = codex.accounts.find((candidate) => candidate.id === accountId);
  const access = useConnectionAccess({
    client: codex.client,
    organizationId: codex.organizationId,
    kind: "codex",
    connectionId: accountId,
  });
  return (
    <ConnectionAccessFormPage
      access={access}
      organization
      organizationName={organizationName}
      canManage
      name={account ? codexAccountName(account) : "this account"}
      onClose={onClose}
    />
  );
}

export function OrgCodexConnectPage({
  codex,
  places,
  onClose,
  fields,
  blockedReason,
  onAccountConnected,
}: {
  codex: OrganizationCodexSubscriptions;
  places: OrgCodexPlaces;
  onClose: () => void;
  /** Fields above the sign-in, such as which workspaces can use the account. */
  fields?: ReactNode;
  /** Why the sign-in can't start yet (a choice above is incomplete). */
  blockedReason?: string | null;
  /** Runs once the account is connected, before its page opens, even if this page was left. */
  onAccountConnected?: ((accountId: string | null) => Promise<void> | void) | undefined;
}) {
  const [connected, setConnected] = useState(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const signingIn = Boolean(codex.pending);
  return (
    <ModelsFormPage
      connectStep
      title="Connect Codex"
      description={`Sign in with the ChatGPT account whose plan pays for work across ${places.organizationName}.`}
      onClose={onClose}
      submitLabel="Sign in with ChatGPT"
      pendingLabel="Opening ChatGPT…"
      // While the code waits, the step holds its own actions.
      footer={signingIn || connected ? false : undefined}
      submitDisabled={codex.busy || connected || Boolean(blockedReason)}
      disabledReason={blockedReason ?? undefined}
      onSubmit={async () => {
        if (signingIn) return false;
        await codex.connect({
          onConnected: (accountId) =>
            void (async () => {
              await onAccountConnected?.(accountId);
              if (!active.current) return;
              setConnected(true);
              if (accountId) places.openAccount(accountId);
              else places.backToList();
            })(),
        });
        return false;
      }}
    >
      <FieldStack>
        {fields}
        <DeviceSignInStatus
          provider="codex"
          connected={connected}
          panel={
            codex.pending ? (
              <CodexDeviceCodePanel
                userCode={codex.pending.userCode}
                verificationUri={codex.pending.verificationUri}
              />
            ) : null
          }
        />
      </FieldStack>
    </ModelsFormPage>
  );
}
