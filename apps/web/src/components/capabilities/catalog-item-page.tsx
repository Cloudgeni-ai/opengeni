import type { ChangeConnectorAddressRequest } from "@opengeni/contracts";
import {
  LinkIcon,
  Loader2Icon,
  PlugIcon,
  PowerIcon,
  PowerOffIcon,
  PuzzleIcon,
  RefreshCwIcon,
  SparklesIcon,
  TrashIcon,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";

import {
  capabilityDescription,
  capabilityPublisher,
  capabilityTitle,
  isCommunityCapability,
  ownershipLabel,
  OWNERSHIP_HELP,
  personalOnlyCapability,
} from "@/components/capabilities/capability-copy";
import { ChangeConnectorAddressDialog } from "@/components/connector-address-dialog";
import { personalExtensionOrigin } from "@/components/capabilities/catalog-presentation";
import {
  CredentialForm,
  FikenConnectorControls,
  type ConnectAction,
} from "@opengeni/react/app/components/capabilities/capability-detail-sheet";
import {
  CapabilityAside,
  CapabilityMark,
  CapabilityPage,
  OutcomeList,
  TechnicalDetails,
} from "@opengeni/react/ui/capability-page";
import {
  ConnectorToolPermissions,
  hasConnectorToolPermissionTarget,
} from "@opengeni/react/app/components/capabilities/connector-tool-permissions";
import {
  capabilityPresentation,
  presentationPermissions,
} from "@opengeni/react/app/components/capabilities/integration-experience";
import type { IntegrationViewModel } from "@opengeni/react/app/components/capabilities/integration-view-model";
import { McpAuthDiscoveryNotice } from "@opengeni/react/app/components/capabilities/mcp-auth-discovery-notice";
import { OnePasswordCatalogLink } from "@opengeni/react/app/components/capabilities/onepassword-catalog-link";
import {
  ExcelAddinCatalogLink,
  ExcelAddinSetupSteps,
} from "@opengeni/react/app/components/capabilities/excel-addin-catalog-link";
import {
  CatalogConnectedAccounts,
  mcpDestinationConnectionError,
  type CatalogConnectedAccountsManagement,
  type CatalogConnectedAccountsProps,
} from "./catalog-connected-accounts";
import type { AccountOriginWorkspace } from "@opengeni/react/app/components/capabilities/connection-account-rows";
import { MoreMenu, RowButton } from "@opengeni/react/ui/page-actions";
import { Button } from "@opengeni/react/ui/button";
import { ChoiceCard, ChoiceCards } from "@opengeni/react/ui/choice-cards";
import { DetailSection } from "@opengeni/react/ui/detail-sheet";
import { DropdownMenuItem } from "@opengeni/react/ui/dropdown-menu";
import { MetaChip } from "@opengeni/react/ui/meta-chip";
import { Notice } from "@opengeni/react/ui/notice";
import { StatusBadge } from "@opengeni/react/ui/status-badge";
import {
  capabilityCategoryLabel,
  capabilityConnectPlan,
  capabilityReconnectPlan,
  connectionAttentionLabel,
  connectionRepair,
  connectionRepairLabel,
  capabilitySourceLabel,
  capabilityStateChip,
  curatedSkillProvenance,
  defaultCapabilityConnectionOwnership,
  GENERIC_API_KEY_FIELD,
  organizationConnectorTurnedOff,
  socialConnectionsForOwnership,
  type ConnectionHealth,
} from "@opengeni/react/app/lib/capabilities";
import type {
  CapabilityCatalogItem,
  ConnectionOwnership,
  SocialConnection,
} from "@opengeni/react/app/types";

/* ----------------------------------------------------------------------------
   The page for a catalog entry: a connection from the catalog or the public
   registry, a first-party API (Reddit, Fiken) or a library skill. The same
   ConnectAction contract the old dialog used; the page only changes where
   things sit and what they are called.
   -------------------------------------------------------------------------- */

const buttonClass = "rounded-[10px] pointer-coarse:h-11";

/** A server someone added in this workspace, not one from a catalog, plugin or the organization. */
function workspaceOwnedMcpServer(item: CapabilityCatalogItem, workspaceId: string): boolean {
  return (
    item.kind === "mcp" &&
    item.workspaceId === workspaceId &&
    item.source !== "built_in" &&
    item.source !== "configured" &&
    item.provenance !== "plugin_configured_mcp" &&
    item.metadata.pluginInstallationId === undefined &&
    item.metadata.organizationConnector === undefined
  );
}

function changeAddressItem(busy: boolean, onSelect: () => void): ReactNode {
  return (
    <DropdownMenuItem key="change-address" disabled={busy} onSelect={onSelect}>
      <LinkIcon />
      Change server address
    </DropdownMenuItem>
  );
}

export function CatalogItemPage({
  workspaceId,
  item,
  health,
  logoSrc,
  busy,
  errorMessage,
  socialConnections,
  canManageSocial,
  canManageSkills,
  canTurnOnOrOff,
  onChangeAddress,
  readSignIn,
  onAction,
  onConnectAccount,
  onRetryAuthInspection,
  onBack,
  backLabel,
  setupUnavailable,
  fikenSetup,
  socialSetupAvailable = true,
  connectionAccounts,
  accountManagement,
  personalOnly: onlyMine = false,
  workspaces,
}: {
  workspaceId: string;
  item: CapabilityCatalogItem;
  health: ConnectionHealth;
  logoSrc: string | null;
  busy: boolean;
  errorMessage: string | null;
  socialConnections: SocialConnection[];
  canManageSocial: boolean;
  canManageSkills: boolean;
  /**
   * Turning an integration off for everyone in this workspace, or an
   * organization connector back on, is integration admin work (capabilities:manage).
   */
  canTurnOnOrOff: boolean;
  /** Moves a custom server added in this workspace to another address. */
  onChangeAddress?: ((request: ChangeConnectorAddressRequest) => Promise<void>) | undefined;
  /** Whether a server without a connection has a saved key; read when the form opens. */
  readSignIn?: (() => Promise<"key" | "none">) | undefined;
  onAction: (action: ConnectAction) => void;
  /** Sign-in connections run their short connect step (a popup flow) in a dialog. */
  onConnectAccount?: (() => void) | undefined;
  onRetryAuthInspection?: (() => void) | undefined;
  onBack: () => void;
  backLabel?: string;
  /** A native readiness check blocks only fresh setup, never existing management. */
  setupUnavailable?: IntegrationViewModel["notice"];
  fikenSetup?: { oauthAvailable: boolean; tokenAvailable: boolean };
  /** Existing social rows stay manageable; any new OAuth attempt still needs provider readiness. */
  socialSetupAvailable?: boolean;
  connectionAccounts?: Omit<CatalogConnectedAccountsProps, "item" | "management">;
  /** Per-account Reconnect / Remove / Add. Omit to show the accounts read-only. */
  accountManagement?: Pick<
    CatalogConnectedAccountsManagement,
    | "viewerSubjectId"
    | "canWrite"
    | "canRemoveOwnIn"
    | "canReconnectOwnIn"
    | "onRemove"
    | "onRename"
  >;
  /** Only the person's own account can be connected here (a Personal
   * workspace, or no permission to connect a shared one): no ownership choice. */
  personalOnly?: boolean;
  /** The workspaces the person can see, to name where an account was added. */
  workspaces?: readonly AccountOriginWorkspace[];
}) {
  const setupBlocked = !item.enabled && setupUnavailable !== undefined;
  const plan = useMemo(() => capabilityConnectPlan(item), [item]);
  const organizationTurnedOff = organizationConnectorTurnedOff(item);
  const personalOnly = onlyMine || personalOnlyCapability(item);
  const personalWorkspace =
    workspaces?.find((workspace) => workspace.id === workspaceId)?.kind === "personal";
  const defaultOwnership = personalOnly ? "personal" : defaultCapabilityConnectionOwnership(item);
  const [ownership, setOwnership] = useState<ConnectionOwnership>(defaultOwnership);
  useEffect(() => setOwnership(defaultOwnership), [item.id, defaultOwnership]);
  const [reconnecting, setReconnecting] = useState(false);
  useEffect(() => setReconnecting(false), [item.id]);

  const [changingAddress, setChangingAddress] = useState(false);
  const movable =
    onChangeAddress !== undefined &&
    canTurnOnOrOff &&
    item.endpointUrl !== null &&
    workspaceOwnedMcpServer(item, workspaceId);

  const title = capabilityTitle(item);
  const description = capabilityDescription(item);
  const carriedFrom = personalExtensionOrigin(item);
  const publisher = capabilityPublisher(item);
  const community = isCommunityCapability(item);
  const category = capabilityCategoryLabel(item.category);
  const presentation = capabilityPresentation(item.metadata);
  const outcomes = [
    ...(presentation?.capabilities ?? []),
    ...presentationPermissions(plan.mode === "oauth" ? plan.requestedScopes : [], presentation).map(
      (permission) => ({ title: permission.label, description: permission.description }),
    ),
  ].slice(0, 4);
  const reconnect = capabilityReconnectPlan(item, health);
  const destinationError =
    health.state === "attention" && mcpDestinationConnectionError(health.connection);
  const repair = connectionRepair(health);
  const missingPersonalAccount =
    item.enabled &&
    health.state === "attention" &&
    health.connection === null &&
    (personalOnly || item.connectionRef?.subjectScope === "subject");
  const canDisconnect =
    canTurnOnOrOff && item.enabled && item.kind === "mcp" && item.actions.includes("disconnect");
  const addAccountOwnership = catalogAddAccountOwnership(item, personalOnly);
  const isSkill = item.kind === "skill";
  const signInFlow =
    item.kind === "mcp" && item.authKind === "oauth2" && !item.enabled && onConnectAccount;
  const keyPageUrl = item.installUrl ?? item.homepageUrl;
  const chip = capabilityStateChip(item, health);
  // The same reason the catalog row shows, from the same health.
  const status =
    item.enabled &&
    !isSkill &&
    item.surfaceType !== "codex_apps" &&
    plan.mode !== "social_oauth" &&
    health.state === "attention" ? (
      <StatusBadge status="needs_reconnect" variant="outline">
        {connectionAttentionLabel(health.reason)}
      </StatusBadge>
    ) : missingPersonalAccount ? (
      "Not connected"
    ) : isSkill ? (
      item.enabled ? (
        item.metadata.updateAvailable === true ? (
          "Update available"
        ) : (
          "Installed"
        )
      ) : undefined
    ) : item.surfaceType === "codex_apps" ? (
      item.runtime.available ? (
        "Connected"
      ) : (
        "Unavailable"
      )
    ) : plan.mode === "social_oauth" ? (
      socialConnections.some(
        (connection) =>
          connection.provider === plan.provider && connection.status === "needs_reauth",
      ) ? (
        "Needs attention"
      ) : socialConnections.some(
          (connection) =>
            connection.provider === plan.provider && connection.status === "connected",
        ) ? (
        "Connected"
      ) : undefined
    ) : plan.mode === "fiken_api_token" ? (
      health.state === "connected" ? (
        "Connected"
      ) : health.state === "attention" ? (
        "Needs attention"
      ) : undefined
    ) : (
      chip.label
    );
  const spinner = <Loader2Icon className="animate-spin" aria-hidden="true" />;
  const socialAccounts =
    plan.mode === "social_oauth"
      ? socialConnectionsForOwnership(
          socialConnections.filter((connection) => connection.provider === plan.provider),
          ownership,
        )
      : [];
  const canConnectSocial = ownership === "personal" || canManageSocial;
  const connectedScope: "personal" | "workspace" | null = item.enabled
    ? item.connectionRef?.subjectScope === "subject" ||
      (health.state === "connected" || health.state === "attention"
        ? (health.connection?.subjectId ?? null) !== null
        : false)
      ? "personal"
      : item.connectionRef
        ? "workspace"
        : null
    : null;

  // --- Header actions: at most one primary, then the ⋯ menu. -----------------
  let primary: ReactNode = null;
  const menu: ReactNode[] = [];
  if (isSkill) {
    const updateAvailable = item.metadata.updateAvailable === true;
    if (!item.enabled || updateAvailable) {
      primary = (
        <Button
          type="button"
          size="sm"
          className={buttonClass}
          disabled={busy || !canManageSkills || !item.runtime.available}
          onClick={() => onAction({ type: "install_skill", item })}
        >
          {busy ? spinner : null}
          {item.enabled ? "Update skill" : "Install skill"}
        </Button>
      );
    }
    if (item.enabled) {
      menu.push(
        <DropdownMenuItem
          key="remove"
          variant="destructive"
          disabled={busy || !canManageSkills}
          onSelect={() => onAction({ type: "remove_skill", item })}
        >
          <TrashIcon />
          Remove skill
        </DropdownMenuItem>,
      );
    }
  } else if (item.surfaceType === "codex_apps") {
    primary = null;
  } else if (item.surfaceType === "first_party_onepassword") {
    primary = <OnePasswordCatalogLink workspaceId={workspaceId} connected={item.enabled} />;
  } else if (item.surfaceType === "first_party_excel_addin") {
    primary = <ExcelAddinCatalogLink item={item} />;
  } else if (plan.mode === "social_oauth") {
    primary = socialSetupAvailable ? (
      <Button
        type="button"
        size="sm"
        className={buttonClass}
        disabled={busy || !canConnectSocial}
        onClick={() => onAction({ type: "social_oauth", item, provider: plan.provider, ownership })}
      >
        {busy ? spinner : null}
        {socialAccounts.some((connection) => connection.status === "needs_reauth")
          ? `Reconnect ${title}`
          : socialAccounts.some((connection) => connection.status === "connected")
            ? "Add another account"
            : `Connect ${title}`}
      </Button>
    ) : null;
  } else if (item.enabled) {
    if (repair === "turn_on_here" && health.state === "attention" && health.connection) {
      const account = health.connection;
      primary = (
        <Button
          type="button"
          size="sm"
          className={buttonClass}
          disabled={busy}
          onClick={() => onAction({ type: "turn_on_here", item, connection: account })}
        >
          {busy ? spinner : <PowerIcon aria-hidden="true" />}
          {connectionRepairLabel(repair, title)}
        </Button>
      );
    } else if (reconnect?.kind === "oauth") {
      primary = (
        <Button
          type="button"
          size="sm"
          className={buttonClass}
          disabled={busy}
          onClick={() =>
            onAction({
              type: "reconnect_oauth",
              item,
              connectionId: reconnect.connectionId,
              ownership: reconnect.ownership,
              ...(reconnect.connectionWorkspaceId
                ? { connectionWorkspaceId: reconnect.connectionWorkspaceId }
                : {}),
            })
          }
        >
          {busy ? (
            spinner
          ) : missingPersonalAccount ? (
            <PlugIcon aria-hidden="true" />
          ) : (
            <RefreshCwIcon aria-hidden="true" />
          )}
          {missingPersonalAccount ? `Connect ${title}` : "Reconnect"}
        </Button>
      );
    } else if (reconnect?.kind === "api_key" && !reconnecting) {
      primary = (
        <Button
          type="button"
          size="sm"
          className={buttonClass}
          disabled={busy}
          onClick={() => setReconnecting(true)}
        >
          <RefreshCwIcon aria-hidden="true" />
          Reconnect
        </Button>
      );
    }
    if (movable) menu.push(changeAddressItem(busy, () => setChangingAddress(true)));
    if (canDisconnect) {
      menu.push(
        <DropdownMenuItem
          key="disconnect"
          disabled={busy}
          onSelect={() => onAction({ type: "disconnect", item })}
        >
          <PowerOffIcon />
          Turn off for this workspace
        </DropdownMenuItem>,
      );
    } else if (item.enabled && item.kind === "mcp" && item.canRemove === true) {
      // A member removes a custom server they added; admins turn servers off.
      menu.push(
        <DropdownMenuItem
          key="remove-server"
          variant="destructive"
          disabled={busy}
          onSelect={() => onAction({ type: "remove_server", item })}
        >
          <TrashIcon />
          Remove from this workspace
        </DropdownMenuItem>,
      );
    }
  } else if (organizationTurnedOff) {
    // Back on means the organization's setup again: no sign-in or key of its own.
    primary = (
      <Button
        type="button"
        size="sm"
        className={buttonClass}
        disabled={busy || !canTurnOnOrOff}
        title={canTurnOnOrOff ? undefined : "Only workspace admins can turn it on."}
        onClick={() => onAction({ type: "enable", item })}
      >
        {busy ? spinner : <PowerIcon aria-hidden="true" />}
        Turn on for this workspace
      </Button>
    );
  } else if (signInFlow) {
    primary = (
      <Button type="button" size="sm" className={buttonClass} onClick={onConnectAccount}>
        {`Connect ${title}`}
      </Button>
    );
  } else if (plan.mode === "oauth") {
    primary = (
      <Button
        type="button"
        size="sm"
        className={buttonClass}
        disabled={busy}
        onClick={() => onAction({ type: "oauth", item, ownership })}
      >
        {busy ? spinner : null}
        {`Connect ${title}`}
      </Button>
    );
  } else if (plan.mode === "enable" && item.kind === "mcp") {
    primary = (
      <Button
        type="button"
        size="sm"
        className={buttonClass}
        disabled={busy || !item.runtime.available}
        title={!item.runtime.available ? (item.runtime.notes ?? undefined) : undefined}
        onClick={() => onAction({ type: "enable", item })}
      >
        {busy ? spinner : null}
        {`Connect ${title}`}
      </Button>
    );
  }
  if (!item.enabled && movable) menu.push(changeAddressItem(busy, () => setChangingAddress(true)));
  if (!item.enabled && !organizationTurnedOff && item.kind === "mcp" && item.canRemove === true) {
    // A custom server that isn't on, for example one whose first Connect
    // failed: an admin removes what is left of it.
    menu.push(
      <DropdownMenuItem
        key="remove-server"
        variant="destructive"
        disabled={busy}
        onSelect={() => onAction({ type: "remove_server", item })}
      >
        <TrashIcon />
        Remove from this workspace
      </DropdownMenuItem>,
    );
  }

  // --- The one section where you set it up, when setting it up needs input. ---
  const ownershipChoice =
    personalOnly || item.enabled ? null : (
      <ChoiceCards
        label="Who can use it?"
        value={ownership}
        onValueChange={(value) => setOwnership(value as ConnectionOwnership)}
        disabled={busy}
      >
        <ChoiceCard
          value="workspace"
          title="Everyone in this workspace"
          description={OWNERSHIP_HELP.workspace}
        />
        <ChoiceCard value="personal" title="Only me" description={OWNERSHIP_HELP.personal} />
      </ChoiceCards>
    );

  let setup: ReactNode = null;
  if (!isSkill && item.surfaceType !== "codex_apps") {
    if (organizationTurnedOff) {
      setup = (
        <DetailSection title="Turned off in this workspace">
          <p className="m-0 max-w-prose text-sm leading-5 text-fg-muted">
            {`Your organization added ${title} for this workspace, and it was turned off here. Turning it back on uses your organization's setup.`}
            {canTurnOnOrOff ? "" : " Ask a workspace admin to turn it back on."}
          </p>
        </DetailSection>
      );
    } else if (item.surfaceType === "first_party_excel_addin") {
      setup = (
        <DetailSection title="Set up">
          <div className="max-w-md">
            <ExcelAddinSetupSteps item={item} />
          </div>
        </DetailSection>
      );
    } else if (plan.mode === "social_oauth") {
      setup = (
        <DetailSection title={socialAccounts.length ? "Accounts" : `Connect ${title}`}>
          <div className="grid gap-5">
            {personalOnly ? null : (
              <ChoiceCards
                label="Who can use it?"
                value={ownership}
                onValueChange={(value) => setOwnership(value as ConnectionOwnership)}
                disabled={busy}
              >
                <ChoiceCard
                  value="workspace"
                  title="Everyone in this workspace"
                  description={OWNERSHIP_HELP.workspace}
                  disabled={!canManageSocial}
                  disabledReason={
                    canManageSocial
                      ? undefined
                      : "Only workspace admins can connect a shared account."
                  }
                />
                <ChoiceCard
                  value="personal"
                  title="Only me"
                  description={OWNERSHIP_HELP.personal}
                />
              </ChoiceCards>
            )}
            {socialAccounts.length ? (
              <ul className="m-0 list-none divide-y divide-border p-0">
                {socialAccounts.map((connection) => (
                  <li key={connection.id} className="flex min-w-0 items-center gap-3 py-3">
                    <span
                      aria-hidden="true"
                      className={
                        connection.status === "connected"
                          ? "size-2 shrink-0 rounded-full bg-status-idle"
                          : connection.status === "needs_reauth"
                            ? "size-2 shrink-0 rounded-full bg-status-waiting"
                            : "size-2 shrink-0 rounded-full bg-fg-subtle"
                      }
                    />
                    <div className="min-w-0 flex-1">
                      <p className="m-0 truncate text-sm leading-5 font-medium text-fg">
                        {connection.accountName || `@${connection.accountHandle}`}
                      </p>
                      <p className="m-0 truncate text-xs leading-4.5 text-fg-muted">
                        {`@${connection.accountHandle} · ${
                          connection.status === "connected"
                            ? "Connected"
                            : connection.status === "needs_reauth"
                              ? "Needs you to sign in again"
                              : "Disconnected"
                        }`}
                      </p>
                    </div>
                    {connection.status !== "disabled" ? (
                      <RowButton
                        disabled={busy || !canConnectSocial}
                        aria-label={`Disconnect @${connection.accountHandle}`}
                        className="text-fg-muted hover:text-danger"
                        onClick={() =>
                          onAction({
                            type: "disconnect_social",
                            item,
                            connectionId: connection.id,
                          })
                        }
                      >
                        Disconnect
                      </RowButton>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </DetailSection>
      );
    } else if (plan.mode === "fiken_api_token") {
      setup = (
        <DetailSection title="Connection">
          <div className="max-w-md [&_.text-center]:text-left [&_button.w-full]:w-auto [&_button.mx-auto]:mx-0">
            <FikenConnectorControls
              item={item}
              health={health}
              keyPageUrl={keyPageUrl}
              busy={busy}
              onAction={onAction}
              {...(!item.enabled ? fikenSetup : {})}
            />
          </div>
        </DetailSection>
      );
    } else if (item.enabled) {
      setup =
        reconnecting && reconnect?.kind === "api_key" ? (
          <DetailSection title="Reconnect" description="Paste a new credential to keep it working.">
            <div className="max-w-md">
              <CredentialForm
                fields={
                  plan.mode === "api_key" && plan.fields.length > 0
                    ? plan.fields
                    : [GENERIC_API_KEY_FIELD]
                }
                itemName={title}
                keyPageUrl={keyPageUrl}
                submitLabel="Reconnect"
                submitIcon={<RefreshCwIcon />}
                busy={busy}
                onCancel={() => setReconnecting(false)}
                onSubmit={(headers) =>
                  onAction({
                    type: "reconnect_api_key",
                    item,
                    connectionId: reconnect.connectionId,
                    ownership: reconnect.ownership,
                    headers,
                  })
                }
              />
            </div>
          </DetailSection>
        ) : health.state === "attention" &&
          // A plain sign-out is already said once, by the header's status and
          // its Reconnect; a notice would only say it again.
          (missingPersonalAccount || destinationError || !reconnect) ? (
          <DetailSection>
            <Notice
              tone={missingPersonalAccount ? "muted" : "waiting"}
              title={
                missingPersonalAccount
                  ? `Connect your ${title} account`
                  : destinationError
                    ? "Connector address unavailable"
                    : `Sign in again to keep using ${title}`
              }
            >
              {missingPersonalAccount
                ? "This connector is enabled for the workspace. Each person connects their own account."
                : destinationError
                  ? connectionAccounts?.connections?.some(({ id }) => id === health.connection?.id)
                    ? "Check the affected account below before reconnecting."
                    : destinationError
                  : connectedScope === "personal"
                    ? "Your connection stopped working."
                    : "The workspace connection stopped working."}
            </Notice>
          </DetailSection>
        ) : null;
    } else if (plan.mode === "api_key") {
      setup = (
        <DetailSection
          title={`Connect ${title}`}
          description="Use a key for your own account or a service account. It is stored encrypted."
        >
          <div className="grid max-w-md gap-5">
            {ownershipChoice}
            <CredentialForm
              fields={plan.fields}
              itemName={title}
              keyPageUrl={keyPageUrl}
              submitLabel={`Connect ${title}`}
              submitIcon={null}
              busy={busy}
              nameField
              onSubmit={(headers, label) =>
                onAction({ type: "api_key", item, ownership, headers, label })
              }
            />
          </div>
        </DetailSection>
      );
    } else if (plan.mode === "oauth" && !signInFlow) {
      setup = (
        <DetailSection title={`Connect ${title}`}>
          {ownershipChoice ?? (
            <p className="m-0 text-sm leading-5 text-fg-muted">{OWNERSHIP_HELP.personalOnly}</p>
          )}
        </DetailSection>
      );
    } else if (plan.mode === "setup_required") {
      setup = (
        <DetailSection>
          <McpAuthDiscoveryNotice
            checking={item.metadata.authDiscovery === "checking"}
            message={
              typeof item.metadata.authDiscoveryMessage === "string"
                ? item.metadata.authDiscoveryMessage
                : undefined
            }
            onRetry={onRetryAuthInspection}
          />
        </DetailSection>
      );
    }
  }

  const provenance = curatedSkillProvenance(item);
  const scopes = plan.mode === "oauth" ? plan.requestedScopes : [];

  return (
    <CapabilityPage
      onBack={onBack}
      backLabel={backLabel}
      mark={
        <CapabilityMark
          name={title}
          src={logoSrc}
          icon={isSkill ? <SparklesIcon /> : item.kind === "mcp" ? undefined : <PuzzleIcon />}
        />
      }
      title={title}
      status={setupBlocked ? undefined : status}
      chips={community ? <MetaChip variant="outline">Community</MetaChip> : undefined}
      meta={[publisher ? `By ${publisher}` : null, category, isSkill ? "Skill" : null]}
      actions={
        (!setupBlocked && primary) || menu.length ? (
          <>
            {setupBlocked ? null : primary}
            {menu.length ? <MoreMenu label={`More actions for ${title}`}>{menu}</MoreMenu> : null}
          </>
        ) : undefined
      }
      aside={
        <CapabilityAside
          name={title}
          items={[
            publisher ? { label: "Made by", value: publisher } : null,
            // Nothing to choose while setup can't start here.
            !isSkill && item.kind === "mcp" && (connectedScope || !setupBlocked)
              ? {
                  label: "Who can use it",
                  value: connectedScope
                    ? ownershipLabel(connectedScope)
                    : personalWorkspace
                      ? ownershipLabel("personal")
                      : personalOnly
                        ? "Each person connects their own account"
                        : "You choose when you connect",
                }
              : null,
            community ? { label: "Source", value: "Community - not reviewed by Opengeni" } : null,
            category ? { label: "Category", value: category } : null,
          ]}
        />
      }
    >
      {movable ? (
        <ChangeConnectorAddressDialog
          open={changingAddress}
          onOpenChange={setChangingAddress}
          name={title}
          endpointUrl={item.endpointUrl!}
          signIn={
            !item.enabled
              ? "none"
              : !item.connectionRef
                ? (readSignIn ?? "none")
                : item.connectionRef.subjectScope === "subject"
                  ? "personal"
                  : item.connectionRef.kind === "oauth2"
                    ? "shared_account"
                    : "key"
          }
          headerName={plan.mode === "api_key" ? plan.fields[0]?.name : undefined}
          onSave={onChangeAddress}
        />
      ) : null}
      {item.stale ? (
        <DetailSection>
          <Notice tone="muted">
            No longer listed in the public registry. Existing connections keep working.
          </Notice>
        </DetailSection>
      ) : null}
      {errorMessage ? (
        <DetailSection>
          <Notice tone="failed" title="That didn't work">
            {errorMessage}
          </Notice>
        </DetailSection>
      ) : null}

      <DetailSection title="About">
        {description || presentation?.introduction ? (
          <p className="m-0 text-sm leading-6 text-fg">
            {presentation?.introduction ?? description}
          </p>
        ) : (
          <p className="m-0 text-sm leading-6 text-fg-muted">
            {isSkill
              ? "Instructions agents load when they need them."
              : `Lets agents use ${title}.`}
          </p>
        )}
        {outcomes.length ? (
          <div className="mt-4">
            <OutcomeList items={outcomes} />
          </div>
        ) : null}
        {isSkill ? (
          <p className="mt-4 mb-0 text-xs leading-4.5 text-fg-muted">
            Skills add instructions only. They never get credentials or connect accounts.
            {!canManageSkills ? " Only workspace admins can install or remove skills." : ""}
          </p>
        ) : null}
        {item.surfaceType === "codex_apps" ? (
          <p className="mt-4 mb-0 text-xs leading-4.5 text-fg-muted">
            {item.runtime.available
              ? "Uses the Codex account chosen for Apps in workspace settings. Pick it from a session's tools."
              : "Choose a Codex account for Apps in workspace settings first."}
          </p>
        ) : null}
        {/* "Who can use it" beside the page already says whose it is. */}
        {connectedScope && carriedFrom ? (
          <p className="mt-4 mb-0 text-xs leading-4.5 text-fg-muted">
            {`You connected it only for yourself in ${carriedFrom}. ${OWNERSHIP_HELP.personal}`}
          </p>
        ) : null}
      </DetailSection>

      {setupBlocked ? (
        <DetailSection>
          <Notice
            tone={setupUnavailable.tone}
            title={setupUnavailable.title}
            live="polite"
            action={
              setupUnavailable.action ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={setupUnavailable.action.onClick}
                >
                  {setupUnavailable.action.label}
                </Button>
              ) : undefined
            }
          >
            {setupUnavailable.description}
          </Notice>
        </DetailSection>
      ) : (
        setup
      )}

      {connectionAccounts ? (
        <CatalogConnectedAccounts
          item={item}
          repairInHeader={Boolean(primary && reconnect)}
          workspaceId={workspaceId}
          workspaces={workspaces}
          {...connectionAccounts}
          {...(accountManagement
            ? {
                management: {
                  ...accountManagement,
                  busy,
                  // Re-sign-in reuses exactly this row. Only while the connector
                  // is on: the OAuth return would otherwise also turn it on.
                  ...(item.enabled
                    ? {
                        onReconnect: (account) =>
                          onAction({
                            type: "reconnect_oauth",
                            item,
                            connectionId: account.id,
                            ownership: account.subjectId === null ? "workspace" : "personal",
                            ...(account.workspaceId !== workspaceId
                              ? { connectionWorkspaceId: account.workspaceId }
                              : {}),
                          }),
                      }
                    : {}),
                  ...(addAccountOwnership
                    ? {
                        addOwnership: addAccountOwnership,
                        onAdd: () =>
                          onAction({
                            type: "add_oauth_account",
                            item,
                            ownership: addAccountOwnership,
                          }),
                      }
                    : {}),
                },
              }
            : {})}
        />
      ) : null}

      {workspaceId && hasConnectorToolPermissionTarget(item, health) ? (
        <DetailSection
          title="Approvals"
          description="Choose which actions run automatically and which need your review."
        >
          <ConnectorToolPermissions
            key={`${workspaceId}:${item.id}:${
              connectionAccounts?.connections
                ?.map((account) => `${account.id}:${account.version}:${account.status}`)
                .sort()
                .join(",") ?? ""
            }`}
            workspaceId={workspaceId}
            capabilityId={item.id}
            bare
          />
        </DetailSection>
      ) : null}

      <TechnicalDetails
        facts={[
          { label: "Source", value: capabilitySourceLabel(item.source) },
          { label: "Provider", value: item.providerDomain ?? null },
          { label: "Endpoint", value: item.mcpUrl ?? item.endpointUrl ?? null, mono: true },
          {
            label: "Homepage",
            value: item.homepageUrl ? <ExternalLink href={item.homepageUrl} /> : null,
          },
          {
            label: "Setup guide",
            value:
              item.installUrl && item.installUrl !== item.homepageUrl ? (
                <ExternalLink href={item.installUrl} />
              ) : null,
          },
          {
            label: "Access requested",
            value: scopes.length ? scopes.join(", ") : null,
            mono: true,
          },
          {
            label: "Version",
            value: provenance?.version ?? null,
            mono: true,
          },
          { label: "Content hash", value: provenance?.contentSha256 ?? null, mono: true },
          { label: "Source version", value: provenance?.sourceCommit ?? null, mono: true },
          { label: "License", value: provenance?.license ?? null },
          { label: "ID", value: item.id, mono: true },
        ]}
      />
    </CapabilityPage>
  );
}

function ExternalLink({ href }: { href: string }) {
  let label = href;
  try {
    label = new URL(href).hostname;
  } catch {
    // Not a URL: show it as written.
  }
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className="font-medium og-link">
      {label}
    </a>
  );
}

/** A further account can be added only where the installation uses every
 * eligible account (never an exact single-account pin, which a new sign-in
 * would replace). The new account keeps the installation's ownership. */
export function catalogAddAccountOwnership(
  item: Pick<CapabilityCatalogItem, "enabled" | "kind" | "surfaceType" | "connectionRef">,
  personalOnly: boolean,
): ConnectionOwnership | null {
  const ref = item.connectionRef;
  if (!item.enabled || item.kind !== "mcp" || item.surfaceType === "codex_apps" || !ref)
    return null;
  if (ref.authoritySource === "host" || ref.connectionId || ref.kind !== "oauth2") return null;
  if (ref.subjectScope === "subject" || personalOnly) return "personal";
  return ref.accountSelection === "all_eligible" ? "workspace" : null;
}
