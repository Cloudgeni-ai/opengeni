import { CONNECTION_LABEL_MAX_LENGTH } from "@opengeni/contracts/connection-account-label";
import { OwnershipSelector } from "./connection-ownership-selector";
export { OwnershipSelector } from "./connection-ownership-selector";
import {
  ExternalLinkIcon,
  Loader2Icon,
  PlugIcon,
  PowerIcon,
  RefreshCwIcon,
  SparklesIcon,
  TrashIcon,
} from "lucide-react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

import {
  ConnectorToolPermissions,
  hasConnectorToolPermissionTarget,
} from "./connector-tool-permissions";
import { CapabilityLogo } from "./capability-logo";
import { McpAuthDiscoveryNotice } from "./mcp-auth-discovery-notice";
import { OnePasswordCatalogLink } from "./onepassword-catalog-link";
import { ExcelAddinSetupSteps } from "./excel-addin-catalog-link";
import { CapabilityDialogContent } from "./detail-dialog";
import {
  capabilityPresentation,
  presentationPermissions,
  type IntegrationPresentationCopy,
} from "./integration-experience";
import { Button } from "../../../ui/button";
import { Input } from "../../../ui/input";
import { Label } from "../../../ui/label";
import { MetaChip } from "../../../ui/meta-chip";
import { Notice } from "../../../ui/notice";
import {
  Dialog as Sheet,
  DialogDescription as SheetDescription,
  DialogHeader as SheetHeader,
  DialogTitle as SheetTitle,
} from "../../../ui/dialog";
import {
  belongsToOrganization,
  ORGANIZATION_SKILL_UPDATE_NOTICE,
} from "../../lib/organization-skill-updates";
import {
  capabilityCategoryLabel,
  capabilityConnectPlan,
  capabilityItemKindLabel,
  capabilityReconnectPlan,
  connectionAttentionLabel,
  connectionRepairLabel,
  defaultCapabilityConnectionOwnership,
  capabilitySourceLabel,
  curatedSkillProvenance,
  socialConnectionsForOwnership,
  DEFAULT_CONNECTION_OWNERSHIP,
  GENERIC_API_KEY_FIELD,
  type ConnectionHealth,
} from "../../lib/capabilities";
import { focusCapabilitySuccessor } from "../../lib/capability-focus";
import { analyticsAction, type AnalyticsAction } from "../../../ui/analytics-actions";
import { cn } from "../../lib/utils";
import type {
  CapabilityCatalogItem,
  ConnectionMetadata,
  ConnectionOwnership,
  SocialConnection,
} from "../../types";
// Imported where its classes are used: a module that only re-exported
// would be dropped with its stylesheet by tree shaking.
import "./session-capability-card.css";

export type ConnectAction =
  | { type: "enable"; item: CapabilityCatalogItem }
  | { type: "install_skill"; item: CapabilityCatalogItem }
  | { type: "remove_skill"; item: CapabilityCatalogItem }
  | {
      type: "social_oauth";
      item: CapabilityCatalogItem;
      provider: "x" | "reddit";
      ownership: ConnectionOwnership;
    }
  | {
      type: "disconnect_social";
      item: CapabilityCatalogItem;
      connectionId: string;
    }
  // connectionId is the existing Fiken row to rewrite in place (reconnect /
  // replace token), or null for a first connect.
  | {
      type: "fiken_api_token";
      item: CapabilityCatalogItem;
      apiToken: string;
      connectionId: string | null;
    }
  | {
      type: "fiken_disconnect";
      item: CapabilityCatalogItem;
      connectionId: string;
    }
  // OAuth against the registered Fiken app; connectionId re-authorizes an
  // existing row in place.
  | {
      type: "fiken_oauth";
      item: CapabilityCatalogItem;
      connectionId: string | null;
    }
  | {
      type: "oauth";
      item: CapabilityCatalogItem;
      ownership: ConnectionOwnership;
    }
  | {
      type: "api_key";
      item: CapabilityCatalogItem;
      ownership: ConnectionOwnership;
      headers: Record<string, string>;
      /** The person's name for the new account, shown when the service can't say which it is. */
      label?: string | null | undefined;
    }
  // connectionId is the existing row to reuse, or null when the row was deleted
  // (reconnect then mints a fresh connection and re-enables with its ref).
  | {
      type: "reconnect_oauth";
      item: CapabilityCatalogItem;
      connectionId: string | null;
      ownership: ConnectionOwnership;
      /** The account's own workspace when it was connected in another one. */
      connectionWorkspaceId?: string | undefined;
    }
  // Sign in a further account; never refreshes or replaces an existing one.
  | {
      type: "add_oauth_account";
      item: CapabilityCatalogItem;
      ownership: ConnectionOwnership;
    }
  // Disconnect exactly one account; the connector itself stays as it is.
  | {
      type: "remove_connection";
      item: CapabilityCatalogItem;
      connection: Pick<ConnectionMetadata, "id" | "workspaceId">;
    }
  // Turn on here your own working account connected in another workspace.
  | {
      type: "turn_on_here";
      item: CapabilityCatalogItem;
      connection: Pick<ConnectionMetadata, "authorityId">;
    }
  // Name exactly one account (null removes the name); nothing else changes.
  | {
      type: "rename_connection";
      item: CapabilityCatalogItem;
      connection: Pick<ConnectionMetadata, "id" | "workspaceId">;
      label: string | null;
    }
  | {
      type: "reconnect_api_key";
      item: CapabilityCatalogItem;
      connectionId: string | null;
      ownership: ConnectionOwnership;
      /** The account's own workspace when it was connected in another one. */
      connectionWorkspaceId?: string | undefined;
      headers: Record<string, string>;
    }
  | { type: "disconnect"; item: CapabilityCatalogItem }
  // Remove a custom MCP server the viewer may remove (`item.canRemove`).
  | { type: "remove_server"; item: CapabilityCatalogItem };

// Re-exported from the shared library so the sheet and the row/tile quick-connect
// fast path can never drift on what a new connection defaults to.
export { DEFAULT_CONNECTION_OWNERSHIP };

export function CapabilityDetailSheet({
  workspaceId,
  item,
  health,
  logoSrc,
  open,
  onOpenChange,
  restoreFocusRef,
  restoreFocusFallbackRef,
  busy,
  errorMessage,
  socialConnections,
  canManageSocial = false,
  canManageSkills = false,
  canUpdateOrganizationSkills = false,
  onAction,
}: {
  workspaceId?: string | undefined;
  item: CapabilityCatalogItem | null;
  health: ConnectionHealth;
  logoSrc: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  restoreFocusRef?: RefObject<HTMLElement | null> | undefined;
  restoreFocusFallbackRef?: RefObject<HTMLElement | null> | undefined;
  busy: boolean;
  errorMessage: string | null;
  socialConnections?: SocialConnection[] | undefined;
  canManageSocial?: boolean | undefined;
  canManageSkills?: boolean | undefined;
  /** Owners and admins of the organization update the Skills that belong to it. */
  canUpdateOrganizationSkills?: boolean | undefined;
  onAction: (action: ConnectAction) => void;
}) {
  const localRestoreFocusRef = useRef<HTMLElement | null>(null);
  const focusRef = restoreFocusRef ?? localRestoreFocusRef;
  const focusTargetIdRef = useRef<string | null>(null);

  // The selected item is cleared at the same time the controlled sheet closes.
  // Retain its identity independently so the close autofocus hook can find the
  // newly rendered Enabled control after a successful enable refresh.
  useLayoutEffect(() => {
    if (item) focusTargetIdRef.current = item.id;
  }, [item]);

  // Capture before Radix's focus scope moves focus into the sheet. Routes pass
  // a synchronously captured opener for click/keyboard activation; this local
  // fallback keeps the controlled sheet safe for other callers too.
  useLayoutEffect(() => {
    if (!open) return;
    if (focusRef.current) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) {
      focusRef.current = active;
    }
  }, [focusRef, open]);

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <CapabilityDialogContent
        onCloseAutoFocus={(event) => {
          const opener = focusRef.current;
          focusRef.current = null;
          if (opener?.isConnected) {
            event.preventDefault();
            opener.focus();
            return;
          }

          const restore = () =>
            focusCapabilitySuccessor(
              focusTargetIdRef.current,
              restoreFocusFallbackRef?.current ?? null,
            );
          event.preventDefault();
          // Refresh + close normally commit the Enabled control before Radix
          // invokes this hook. One frame covers the rare slower commit without
          // allowing Radix to restore focus to document.body in the meantime.
          if (!restore()) {
            if (typeof window.requestAnimationFrame === "function") {
              window.requestAnimationFrame(restore);
            } else {
              window.setTimeout(restore, 0);
            }
          }
        }}
      >
        {item ? (
          <DetailBody
            workspaceId={workspaceId}
            item={item}
            health={health}
            logoSrc={logoSrc}
            busy={busy}
            errorMessage={errorMessage}
            socialConnections={socialConnections}
            canManageSocial={canManageSocial}
            canManageSkills={canManageSkills}
            canUpdateOrganizationSkills={canUpdateOrganizationSkills}
            onAction={onAction}
          />
        ) : null}
      </CapabilityDialogContent>
    </Sheet>
  );
}

export function DetailBody({
  workspaceId,
  item,
  inline = false,
  setupOnly = inline,
  showIdentity = true,
  onCancel,
  health,
  logoSrc,
  busy,
  errorMessage,
  socialConnections,
  canManageSocial,
  canManageSkills = false,
  canUpdateOrganizationSkills = false,
  onAction,
  onRetryAuthInspection,
  nobodyToShareWith = false,
}: {
  workspaceId?: string | undefined;
  item: CapabilityCatalogItem;
  inline?: boolean | undefined;
  /** Chat setup must not expose disconnect/removal actions, regardless of layout. */
  setupOnly?: boolean | undefined;
  /** The containing dialog may already render the provider identity. */
  showIdentity?: boolean | undefined;
  onCancel?: (() => void) | undefined;
  health: ConnectionHealth;
  logoSrc: string | null;
  busy: boolean;
  errorMessage: string | null;
  socialConnections?: SocialConnection[] | undefined;
  canManageSocial: boolean;
  canManageSkills?: boolean | undefined;
  /** Owners and admins of the organization update the Skills that belong to it. */
  canUpdateOrganizationSkills?: boolean | undefined;
  onAction: (action: ConnectAction) => void;
  onRetryAuthInspection?: (() => void) | undefined;
  /**
   * The person is alone in this workspace: a new connection is their own, so
   * there is no "who can use it" choice to ask about.
   */
  nobodyToShareWith?: boolean | undefined;
}) {
  const plan = useMemo(() => capabilityConnectPlan(item), [item]);
  const defaultOwnership = nobodyToShareWith
    ? "personal"
    : defaultCapabilityConnectionOwnership(item);
  // API-key reconnect reveals the credential form in place of the button.
  const [reconnecting, setReconnecting] = useState(false);
  useEffect(() => setReconnecting(false), [item.id]);
  const [connectionOwnership, setConnectionOwnership] =
    useState<ConnectionOwnership>(defaultOwnership);
  useEffect(() => setConnectionOwnership(defaultOwnership), [item.id, defaultOwnership]);

  const canDisconnect =
    !setupOnly && item.enabled && item.kind === "mcp" && item.actions.includes("disconnect");
  const keyPageUrl = item.installUrl ?? item.homepageUrl;
  // Repair is driven by the installation's OWN connectionRef.kind, not the catalog
  // plan — on catalog/registry drift an enabled item can carry a live connectionRef
  // while its current catalog auth fields read as plain "enable", and gating on the
  // plan would leave "Needs attention" with no Reconnect (the dead end we killed).
  const reconnect = capabilityReconnectPlan(item, health);
  // When the catalog no longer supplies requiredHeaders, fall back to one generic
  // "API key" field so an api-key reconnect still has something to submit.
  const reconnectFields =
    plan.mode === "api_key" && plan.fields.length > 0 ? plan.fields : [GENERIC_API_KEY_FIELD];
  const SkillHeading = inline ? "h4" : "h3";

  return (
    <div
      className={cn("flex min-h-0 flex-col", inline ? "session-capability-card__form" : "flex-1")}
    >
      {!showIdentity ? null : inline ? (
        <div className="flex items-start gap-3">
          <CapabilityLogo
            src={logoSrc}
            name={item.name}
            className="session-capability-identity-logo"
          />
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-medium text-og-fg">{item.name}</h3>
            {item.providerDomain ? (
              <p className="mt-0.5 text-xs text-og-fg-subtle">{item.providerDomain}</p>
            ) : null}
          </div>
          <MetaChip>{capabilityItemKindLabel(item)}</MetaChip>
        </div>
      ) : (
        <SheetHeader className="gap-3 border-b border-og-border p-6 pr-12 text-left sm:p-8 sm:pr-14">
          <div className="flex items-start gap-3">
            <CapabilityLogo
              src={logoSrc}
              name={item.name}
              size="lg"
              fallback={item.kind === "skill" ? <SparklesIcon className="size-5" /> : undefined}
            />
            <div className="min-w-0 flex-1">
              <SheetTitle className="text-xl font-semibold tracking-tight">{item.name}</SheetTitle>
              <SheetDescription className="mt-0.5 text-xs text-og-fg-subtle">
                {capabilityItemKindLabel(item)}
                {capabilityCategoryLabel(item.category)
                  ? ` · ${capabilityCategoryLabel(item.category)}`
                  : ""}
              </SheetDescription>
            </div>
          </div>
        </SheetHeader>
      )}

      {/* Scrollable body */}
      <div
        className={cn(
          "min-h-0 flex-1",
          inline ? "space-y-3 text-xs" : "space-y-6 overflow-y-auto p-6 sm:p-8",
          inline && showIdentity && "mt-3",
          !showIdentity && !inline && "p-0 sm:p-0",
        )}
      >
        {item.stale ? (
          <Notice tone="muted">
            No longer listed in the public registry. Existing installations keep working.
          </Notice>
        ) : null}

        {item.description && (!inline || showIdentity) && !(setupOnly && item.kind === "skill") ? (
          <p className="text-sm leading-6 text-og-fg-muted">{item.description}</p>
        ) : null}

        {!inline && item.tags.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {item.tags.slice(0, 10).map((tag) => (
              <MetaChip key={tag}>{tag}</MetaChip>
            ))}
          </div>
        ) : null}

        {!inline ? (
          <dl className="grid gap-2.5 text-xs">
            <MetaRow label="Source">{capabilitySourceLabel(item.source)}</MetaRow>
            {item.homepageUrl ? (
              <MetaRow label="Homepage">
                <ExternalMetaLink href={item.homepageUrl} />
              </MetaRow>
            ) : null}
            {item.installUrl && item.installUrl !== item.homepageUrl ? (
              <MetaRow label="Setup">
                <ExternalMetaLink href={item.installUrl} />
              </MetaRow>
            ) : null}
            {item.endpointUrl ? (
              <MetaRow label="Endpoint">
                <span className="min-w-0 truncate font-og-mono text-og-fg-muted">
                  {item.endpointUrl}
                </span>
              </MetaRow>
            ) : null}
          </dl>
        ) : null}

        {setupOnly && item.kind === "skill" ? (
          <div className="space-y-3 border-t border-og-border pt-3">
            <SkillHeading className="text-xs font-medium text-og-fg">
              What this skill adds
            </SkillHeading>
            <p className="session-capability-card__lede text-og-fg-muted">
              {item.description || "Review this skill's source and version before installing."}
            </p>
            {curatedSkillProvenance(item) ? (
              <details className="session-capability-card__fine text-og-fg-subtle">
                <summary className="cursor-pointer rounded-og-sm focus-visible:outline-2 focus-visible:outline-og-accent">
                  Review source and version
                </summary>
                <div className="pt-3">
                  <CuratedSkillProvenanceSection item={item} />
                </div>
              </details>
            ) : null}
          </div>
        ) : (
          <CuratedSkillProvenanceSection item={item} />
        )}
        {workspaceId && !setupOnly && hasConnectorToolPermissionTarget(item, health) ? (
          <ConnectorToolPermissions
            key={`${workspaceId}:${item.id}`}
            workspaceId={workspaceId}
            capabilityId={item.id}
          />
        ) : null}

        {/* Action — flows directly after the content so a sparse item stays a
            compact top-flowing column, with no dead void before a bottom-pinned
            button. The whole body scrolls only when content actually overflows. */}
        <div
          className={cn(
            "space-y-3",
            inline
              ? "[&>button]:ml-auto [&>button]:flex [&>button]:w-auto [&>div>button]:ml-auto [&>div>button]:flex [&>div>button]:w-auto"
              : "border-t border-og-border pt-5",
          )}
        >
          {errorMessage ? <Notice tone="failed">{errorMessage}</Notice> : null}

          {item.surfaceType === "codex_apps" ? (
            <div className="space-y-3">
              <Notice tone={item.runtime.available ? "success" : "waiting"}>
                {item.runtime.available
                  ? "Available through the active workspace Apps designation."
                  : "Unavailable. An active Codex Apps credential must be designated in Workspace Settings before it can be selected."}
              </Notice>
              <p className="text-center text-xs text-og-fg-subtle">
                {item.runtime.available
                  ? "Select Codex Apps from a session's Tools picker, or leave the policy at the workspace default."
                  : "This surface cannot be enabled from the capability catalog; its authorization is managed by the workspace Codex subscription."}
              </p>
            </div>
          ) : item.surfaceType === "first_party_excel_addin" ? (
            <ExcelAddinSetupSteps item={item} preserveChat={setupOnly} />
          ) : item.surfaceType === "first_party_onepassword" && workspaceId ? (
            <div className="space-y-3">
              <p className="text-sm text-og-fg-muted">
                {setupOnly ? "Opens Secrets in a new tab. " : ""}
                Connect a service account and choose which vaults agents can use.
              </p>
              <OnePasswordCatalogLink
                workspaceId={workspaceId}
                connected={item.enabled}
                preserveChat={setupOnly}
              />
            </div>
          ) : item.kind === "skill" ? (
            <SkillControls
              item={item}
              busy={busy}
              canManage={canManageSkills}
              updateLocked={
                item.enabled && belongsToOrganization(item) && !canUpdateOrganizationSkills
              }
              setupOnly={setupOnly}
              onCancel={onCancel}
              onAction={onAction}
            />
          ) : plan.mode === "social_oauth" ? (
            <SocialConnectorControls
              item={item}
              provider={plan.provider}
              connections={socialConnections ?? []}
              ownership={connectionOwnership}
              onOwnershipChange={setConnectionOwnership}
              askOwnership={!nobodyToShareWith}
              busy={busy}
              canManage={canManageSocial}
              setupOnly={setupOnly}
              onAction={onAction}
            />
          ) : plan.mode === "fiken_api_token" ? (
            <FikenConnectorControls
              item={item}
              health={health}
              keyPageUrl={keyPageUrl}
              busy={busy}
              setupOnly={setupOnly}
              onAction={onAction}
            />
          ) : item.enabled ? (
            <div className="space-y-3">
              <ConnectionStatus item={item} health={health} />
              {/* Reconnect is the primary repair action when the connection broke;
                Disable drops to secondary. Healthy items show only Disable. */}
              {health.state === "attention" && health.reason === "off_here" && health.connection ? (
                <Button
                  type="button"
                  className="w-full"
                  disabled={busy}
                  onClick={() =>
                    health.connection &&
                    onAction({ type: "turn_on_here", item, connection: health.connection })
                  }
                >
                  {busy ? <Loader2Icon className="animate-og-tw-spin" /> : <PowerIcon />}
                  {connectionRepairLabel("turn_on_here", item.name)}
                </Button>
              ) : reconnect ? (
                reconnect.kind === "oauth" ? (
                  <Button
                    type="button"
                    className="w-full"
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
                    {busy ? <Loader2Icon className="animate-og-tw-spin" /> : <RefreshCwIcon />}
                    Reconnect {item.name}
                  </Button>
                ) : reconnecting ? (
                  <CredentialForm
                    compact={inline}
                    onCancel={onCancel}
                    fields={reconnectFields}
                    itemName={item.name}
                    keyPageUrl={keyPageUrl}
                    submitLabel="Reconnect"
                    submitIcon={<RefreshCwIcon />}
                    busy={busy}
                    onSubmit={(next) =>
                      onAction({
                        type: "reconnect_api_key",
                        item,
                        connectionId: reconnect.connectionId,
                        ownership: reconnect.ownership,
                        ...(reconnect.connectionWorkspaceId
                          ? { connectionWorkspaceId: reconnect.connectionWorkspaceId }
                          : {}),
                        headers: next,
                      })
                    }
                  />
                ) : (
                  <Button
                    type="button"
                    className="w-full"
                    disabled={busy}
                    onClick={() => setReconnecting(true)}
                  >
                    <RefreshCwIcon />
                    Reconnect {item.name}
                  </Button>
                )
              ) : null}
              {canDisconnect ? (
                <Button
                  type="button"
                  variant="outline"
                  className="w-full text-og-status-failed hover:bg-og-status-failed/10 hover:text-og-status-failed pointer-coarse:min-h-11"
                  disabled={busy}
                  onClick={() => onAction({ type: "disconnect", item })}
                >
                  {busy && !reconnect ? (
                    <Loader2Icon className="animate-og-tw-spin" />
                  ) : (
                    <TrashIcon />
                  )}
                  Disconnect
                </Button>
              ) : !setupOnly ? (
                <p className="text-center text-xs text-og-fg-subtle">
                  Manage this capability from its dedicated controls.
                </p>
              ) : null}
            </div>
          ) : plan.mode === "api_key" ? (
            <div className="space-y-3">
              <ConnectorConsentCopy
                presentation={capabilityPresentation(item.metadata)}
                requestedScopes={[]}
              />
              <p className="text-sm text-og-fg-muted">
                You’ll use credentials for your own provider account or service account.
              </p>
              {nobodyToShareWith ? null : (
                <OwnershipSelector
                  compact={inline}
                  credentialBased
                  value={connectionOwnership}
                  onChange={setConnectionOwnership}
                />
              )}

              <CredentialForm
                compact={inline}
                onCancel={onCancel}
                analytics="connect_integration"
                fields={plan.fields}
                itemName={item.name}
                keyPageUrl={keyPageUrl}
                submitLabel={
                  inline
                    ? "Verify & connect"
                    : nobodyToShareWith
                      ? "Connect"
                      : connectionOwnership === "workspace"
                        ? "Connect for workspace"
                        : "Connect only for me"
                }
                submitIcon={<PlugIcon />}
                busy={busy}
                nameField
                onSubmit={(next, label) =>
                  onAction({
                    type: "api_key",
                    item,
                    ownership: connectionOwnership,
                    headers: next,
                    label,
                  })
                }
              />
            </div>
          ) : plan.mode === "oauth" ? (
            <div className="space-y-3">
              <ConnectorConsentCopy
                presentation={capabilityPresentation(item.metadata)}
                requestedScopes={plan.requestedScopes}
              />
              <p className="text-sm text-og-fg-muted">You’ll sign in with your own account.</p>
              {nobodyToShareWith ? null : (
                <OwnershipSelector
                  compact={inline}
                  value={connectionOwnership}
                  onChange={setConnectionOwnership}
                />
              )}

              <ConnectionActions onCancel={onCancel} busy={busy}>
                <Button
                  type="button"
                  className="w-full"
                  disabled={busy}
                  onClick={() =>
                    onAction({
                      type: "oauth",
                      item,
                      ownership: connectionOwnership,
                    })
                  }
                  {...analyticsAction("connect_integration")}
                >
                  {busy ? (
                    <Loader2Icon className="animate-og-tw-spin" />
                  ) : !inline ? (
                    <PlugIcon />
                  ) : null}
                  {inline
                    ? "Continue authorization"
                    : nobodyToShareWith
                      ? "Connect"
                      : connectionOwnership === "workspace"
                        ? "Connect for workspace"
                        : "Connect only for me"}
                </Button>
              </ConnectionActions>
            </div>
          ) : plan.mode === "setup_required" ? (
            <McpAuthDiscoveryNotice
              checking={item.metadata.authDiscovery === "checking"}
              message={
                typeof item.metadata.authDiscoveryMessage === "string"
                  ? item.metadata.authDiscoveryMessage
                  : undefined
              }
              onRetry={onRetryAuthInspection}
            />
          ) : item.kind === "mcp" ? (
            <ConnectionActions onCancel={onCancel} busy={busy}>
              <Button
                type="button"
                className="w-full"
                disabled={busy || (item.kind === "mcp" && !item.runtime.available)}
                title={
                  item.kind === "mcp" && !item.runtime.available
                    ? (item.runtime.notes ?? undefined)
                    : undefined
                }
                onClick={() => onAction({ type: "enable", item })}
                {...analyticsAction("connect_integration")}
              >
                {busy ? <Loader2Icon className="animate-og-tw-spin" /> : <PlugIcon />}
                Add to workspace
              </Button>
            </ConnectionActions>
          ) : (
            <p className="text-center text-xs text-og-fg-subtle">
              Install or connect this capability from its dedicated controls.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

function SkillControls({
  item,
  busy,
  canManage,
  updateLocked,
  onAction,
  onCancel,
  setupOnly = false,
}: {
  item: CapabilityCatalogItem;
  busy: boolean;
  onCancel?: (() => void) | undefined;
  setupOnly?: boolean | undefined;
  canManage: boolean;
  /** The Skill belongs to the organization, and this person can't update it. */
  updateLocked: boolean;
  onAction: (action: ConnectAction) => void;
}) {
  const updateAvailable = item.metadata.updateAvailable === true;
  return (
    <div className="space-y-3">
      {setupOnly && !item.enabled ? (
        <div className="space-y-2">
          <p className="session-capability-card__fine font-medium text-og-fg">Install for</p>
          <p className="session-capability-card__install border border-og-border bg-og-surface-2 text-og-fg">
            Workspace
          </p>
          <p className="session-capability-card__fine text-og-fg-subtle">
            Available to everyone on the team in this workspace.
          </p>
          <p className="session-capability-card__fine text-og-fg-subtle">
            This library skill can currently be installed for the workspace only.
          </p>
        </div>
      ) : null}
      {item.enabled ? (
        <div className="flex items-center gap-2 text-sm text-og-status-idle">
          <span className="size-2 rounded-full bg-og-status-idle" />
          {updateAvailable ? "Installed · update available" : "Installed"}
        </div>
      ) : null}
      {!item.enabled || (updateAvailable && !updateLocked) ? (
        <ConnectionActions onCancel={onCancel} busy={busy}>
          <Button
            type="button"
            className="w-full"
            disabled={busy || !canManage || !item.runtime.available}
            onClick={() => onAction({ type: "install_skill", item })}
            {...analyticsAction(item.enabled ? null : "install_skill")}
          >
            {busy ? (
              <Loader2Icon className="animate-og-tw-spin" />
            ) : !setupOnly ? (
              <SparklesIcon />
            ) : null}
            {busy && setupOnly
              ? "Installing…"
              : item.enabled
                ? "Update Skill"
                : setupOnly
                  ? "Install & use"
                  : "Install Skill"}
          </Button>
        </ConnectionActions>
      ) : null}
      {item.enabled && !setupOnly ? (
        <Button
          type="button"
          variant="outline"
          className="w-full text-og-status-failed hover:bg-og-status-failed/10 hover:text-og-status-failed pointer-coarse:min-h-11"
          disabled={busy || !canManage}
          onClick={() => onAction({ type: "remove_skill", item })}
        >
          {busy ? <Loader2Icon className="animate-og-tw-spin" /> : <TrashIcon />}
          Remove Skill
        </Button>
      ) : null}
      {!canManage ? (
        <p className="text-center text-xs text-og-fg-muted">
          Workspace administrator permission is required to install, update, or remove Skills.
        </p>
      ) : updateAvailable && updateLocked ? (
        <p className="text-center text-xs text-og-fg-muted">{ORGANIZATION_SKILL_UPDATE_NOTICE}</p>
      ) : null}
      <p className="text-center text-xs text-og-fg-subtle">
        Skills add reviewed instructions only. They never grant credentials or connect provider
        accounts.
      </p>
    </div>
  );
}

/**
 * Curated consent copy for a connector's OAuth connect: what agents will do
 * and what the requested scopes mean in plain language. Rendered only when the
 * catalog row carries `metadata.presentation`; an uncurated connector keeps
 * the plain connect button exactly as before. Presentation-only - the actual
 * grant is whatever the provider's consent screen shows.
 */
function ConnectorConsentCopy({
  presentation,
  requestedScopes,
}: {
  presentation: IntegrationPresentationCopy | undefined;
  requestedScopes: string[];
}) {
  if (!presentation) return null;
  const permissions = presentationPermissions(requestedScopes, presentation);
  // Content-derived keys with an ordinal suffix only for exact duplicates, so
  // reordering or removing unrelated entries never remounts a row.
  const uniqueKeys = (contents: string[]): string[] => {
    const seen = new Map<string, number>();
    return contents.map((content) => {
      const occurrence = seen.get(content) ?? 0;
      seen.set(content, occurrence + 1);
      return occurrence === 0 ? content : `${content}#${occurrence}`;
    });
  };
  const capabilityKeys = uniqueKeys(
    (presentation.capabilities ?? []).map((entry) => `${entry.title}:${entry.description}`),
  );
  const permissionKeys = uniqueKeys(
    permissions.map((entry) => `${entry.label}:${entry.description}`),
  );
  return (
    <div className="space-y-3 rounded-og-lg border border-og-border bg-og-surface-1 p-3 text-left">
      {presentation.introduction ? (
        <p className="text-sm text-og-fg">{presentation.introduction}</p>
      ) : null}
      {presentation.capabilities?.length ? (
        <ul className="space-y-1.5">
          {presentation.capabilities.map((capability, index) => (
            <li key={capabilityKeys[index]} className="text-xs">
              <span className="font-medium text-og-fg">{capability.title}</span>{" "}
              <span className="text-og-fg-muted">{capability.description}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {permissions.length > 0 ? (
        <ul className="space-y-1">
          {permissions.map((permission, index) => (
            <li key={permissionKeys[index]} className="text-xs">
              <span className="font-medium text-og-fg">{permission.label}</span>{" "}
              <span className="text-og-fg-muted">{permission.description}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {presentation.permissionSummary ? (
        <p className="text-xs text-og-fg-subtle">{presentation.permissionSummary}</p>
      ) : null}
    </div>
  );
}

export function SocialConnectorControls({
  item,
  provider,
  connections,
  ownership,
  onOwnershipChange,
  askOwnership = true,
  busy,
  canManage,
  onAction,
  setupOnly = false,
}: {
  item: CapabilityCatalogItem;
  provider: "x" | "reddit";
  connections: SocialConnection[];
  ownership: ConnectionOwnership;
  onOwnershipChange: (ownership: ConnectionOwnership) => void;
  /** False when the person is alone in the workspace and the account is theirs. */
  askOwnership?: boolean | undefined;
  busy: boolean;
  setupOnly?: boolean | undefined;
  canManage: boolean;
  onAction: (action: ConnectAction) => void;
}) {
  const visibleConnections = socialConnectionsForOwnership(
    connections.filter((candidate) => candidate.provider === provider),
    ownership,
  );
  const connected = visibleConnections.filter((connection) => connection.status === "connected");
  const needsReauth = visibleConnections.filter(
    (connection) => connection.status === "needs_reauth",
  );
  const hasUsableAccount = connected.length + needsReauth.length > 0;
  const canConnect = ownership === "personal" || canManage;
  return (
    <div className="space-y-3">
      <p className="text-sm text-og-fg-muted">You’ll sign in with your own account.</p>
      {askOwnership ? (
        <OwnershipSelector compact={setupOnly} value={ownership} onChange={onOwnershipChange} />
      ) : null}
      {visibleConnections.length > 0 ? (
        <div className="divide-y divide-og-border" role="list">
          {visibleConnections.map((connection) => (
            <div
              key={connection.id}
              className="flex min-h-14 items-center gap-3 py-2.5"
              role="listitem"
            >
              <span
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  connection.status === "connected"
                    ? "bg-og-status-idle"
                    : connection.status === "needs_reauth"
                      ? "bg-og-status-waiting"
                      : "bg-og-status-cancelled",
                )}
                aria-hidden
              />
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-medium text-og-fg">
                  {connection.accountName || `@${connection.accountHandle}`}
                </p>
                <p className="truncate text-og-2xs text-og-fg-subtle">
                  @{connection.accountHandle} · {socialConnectionStatusLabel(connection.status)}
                </p>
              </div>
              {!setupOnly && connection.status !== "disabled" ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="shrink-0 text-og-status-failed hover:bg-og-status-failed/10 hover:text-og-status-failed pointer-coarse:min-h-11"
                  disabled={busy || !canConnect}
                  aria-label={`Disconnect @${connection.accountHandle}`}
                  onClick={() =>
                    onAction({
                      type: "disconnect_social",
                      item,
                      connectionId: connection.id,
                    })
                  }
                >
                  <TrashIcon />
                  Disconnect
                </Button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
      <Button
        type="button"
        className="w-full"
        disabled={busy || !canConnect}
        onClick={() => onAction({ type: "social_oauth", item, provider, ownership })}
      >
        {busy ? <Loader2Icon className="animate-og-tw-spin" /> : <PlugIcon />}
        {needsReauth.length > 0
          ? `Reconnect or add ${item.name} account`
          : hasUsableAccount
            ? `Add another ${item.name} account`
            : !askOwnership
              ? `Connect ${item.name}`
              : ownership === "workspace"
                ? `Connect ${item.name} for workspace`
                : `Connect ${item.name} only for me`}
      </Button>
      {ownership === "workspace" && !canManage ? (
        <p className="text-center text-xs text-og-fg-subtle">
          Workspace admin permission is required to manage this connection.
        </p>
      ) : null}
    </div>
  );
}

const FIKEN_TOKEN_FIELD = { name: "apiToken", label: "Personal API token" };

/**
 * Connect / reconnect / disconnect controls for the first-party Fiken
 * connector. Phase 1 is workspace-owned only, so there is no ownership
 * selector; the token is verified against Fiken before it is stored.
 */
export function FikenConnectorControls({
  item,
  health,
  keyPageUrl,
  busy,
  onAction,
  setupOnly = false,
  oauthAvailable = true,
  tokenAvailable = true,
}: {
  item: CapabilityCatalogItem;
  health: ConnectionHealth;
  keyPageUrl: string | null;
  busy: boolean;
  setupOnly?: boolean | undefined;
  oauthAvailable?: boolean | undefined;
  tokenAvailable?: boolean | undefined;
  onAction: (action: ConnectAction) => void;
}) {
  const [replacing, setReplacing] = useState(false);
  const [usingToken, setUsingToken] = useState(false);
  useEffect(() => {
    setReplacing(false);
    setUsingToken(false);
  }, [item.id]);
  const connection =
    health.state === "connected" || health.state === "attention" ? health.connection : null;

  const tokenForm = (submitLabel: string, submitIcon: ReactNode) => (
    <CredentialForm
      compact={setupOnly}
      fields={[FIKEN_TOKEN_FIELD]}
      itemName={item.name}
      keyPageUrl={keyPageUrl}
      submitLabel={submitLabel}
      submitIcon={submitIcon}
      busy={busy}
      onSubmit={(next) =>
        onAction({
          type: "fiken_api_token",
          item,
          apiToken: next[FIKEN_TOKEN_FIELD.name] ?? "",
          connectionId: connection?.id ?? null,
        })
      }
    />
  );

  const oauthButton = (label: string, icon: ReactNode) => (
    <Button
      type="button"
      className="w-full"
      disabled={busy}
      onClick={() =>
        onAction({
          type: "fiken_oauth",
          item,
          connectionId: connection?.id ?? null,
        })
      }
    >
      {busy ? <Loader2Icon className="animate-og-tw-spin" /> : icon}
      {label}
    </Button>
  );

  const tokenFallbackToggle = (
    <button
      type="button"
      className="mx-auto block text-xs font-medium og-link"
      onClick={() => setUsingToken(true)}
    >
      Use an API token instead
    </button>
  );

  if (health.state === "connected" && connection) {
    return (
      <div className="space-y-3">
        <ConnectionStatus item={item} health={health} />
        {replacing ? (
          <div className="space-y-3">
            {oauthButton("Re-authorize with Fiken", <RefreshCwIcon />)}
            {tokenForm("Replace API token", <RefreshCwIcon />)}
          </div>
        ) : (
          <Button
            type="button"
            variant="outline"
            className="w-full"
            disabled={busy}
            onClick={() => setReplacing(true)}
          >
            <RefreshCwIcon />
            Replace credential
          </Button>
        )}
        {!setupOnly ? (
          <Button
            type="button"
            variant="outline"
            className="w-full text-og-status-failed hover:bg-og-status-failed/10 hover:text-og-status-failed pointer-coarse:min-h-11"
            disabled={busy}
            onClick={() =>
              onAction({
                type: "fiken_disconnect",
                item,
                connectionId: connection.id,
              })
            }
          >
            {busy ? <Loader2Icon className="animate-og-tw-spin" /> : <TrashIcon />}
            Disconnect
          </Button>
        ) : null}
        <p className="text-center text-xs text-og-fg-subtle">
          Credentials are stored encrypted and used only for this workspace's Fiken tools.
        </p>
      </div>
    );
  }

  if (health.state === "attention") {
    return (
      <div className="space-y-3">
        <ConnectionStatus item={item} health={health} />
        {oauthButton(`Reconnect ${item.name}`, <RefreshCwIcon />)}
        {usingToken
          ? tokenForm("Reconnect with API token", <RefreshCwIcon />)
          : tokenFallbackToggle}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {oauthAvailable ? oauthButton("Connect Fiken", <PlugIcon />) : null}
      <p className="text-center text-xs text-og-fg-subtle">
        Uses your Fiken account. Agents and automations in this workspace can use it.
      </p>
      {tokenAvailable && (usingToken || !oauthAvailable) ? (
        <div className="space-y-3">
          {tokenForm("Connect for workspace", <PlugIcon />)}
          <p className="text-center text-xs text-og-fg-subtle">
            Create a personal API token in Fiken under Rediger konto → API. Fiken's terms allow
            personal tokens only for integrating your own company.
          </p>
        </div>
      ) : tokenAvailable ? (
        tokenFallbackToggle
      ) : null}
    </div>
  );
}

function socialConnectionStatusLabel(status: SocialConnection["status"]): string {
  if (status === "connected") return "Connected";
  if (status === "needs_reauth") return "Needs reconnection";
  return "Disconnected";
}

function CuratedSkillProvenanceSection({ item }: { item: CapabilityCatalogItem }) {
  const metadata = curatedSkillProvenance(item);
  if (!metadata) return null;

  return (
    <section
      aria-labelledby="curated-skill-provenance-heading"
      className="space-y-2.5 border-t border-og-border pt-5"
    >
      <div>
        <h3 id="curated-skill-provenance-heading" className="text-sm font-medium text-og-fg">
          Curated skill provenance
        </h3>
        <p className="mt-1 text-xs leading-5 text-og-fg-subtle">
          Immutable reviewed metadata for the exact artifact selected by this workspace.
        </p>
      </div>
      <dl className="grid gap-2.5 text-xs">
        <MetaRow label="Status">
          <span className="font-medium text-og-fg">
            {metadata.status === "enabled" ? "Enabled" : "Not enabled"}
          </span>
        </MetaRow>
        <MetaRow label="Effective selection">
          <span className="min-w-0 break-words text-right">
            {humanizeSelection(metadata.effectiveSelection)}
          </span>
        </MetaRow>
        <MetaRow label="Version (immutable)">
          <span className="font-og-mono text-og-fg-muted">{metadata.version ?? "Unavailable"}</span>
        </MetaRow>
        <MetaRow label="Artifact SHA-256">
          <span className="min-w-0 break-all font-og-mono text-og-fg-muted">
            {metadata.contentSha256 ?? "Unavailable"}
          </span>
        </MetaRow>
        <MetaRow label="Source version">
          <span className="min-w-0 break-all font-og-mono text-og-fg-muted">
            {metadata.sourceCommit ?? "Unavailable"}
          </span>
        </MetaRow>
        <MetaRow label="Provenance">
          <span className="min-w-0 break-words text-right text-og-fg-muted">
            {metadata.provenance ?? "Unavailable"}
          </span>
        </MetaRow>
        {metadata.sourceUrl ? (
          <MetaRow label="Source">
            <ExternalMetaLink href={metadata.sourceUrl} />
          </MetaRow>
        ) : null}
        {metadata.documentationUrl ? (
          <MetaRow label="Documentation">
            <ExternalMetaLink href={metadata.documentationUrl} />
          </MetaRow>
        ) : null}
        {metadata.license ? <MetaRow label="License">{metadata.license}</MetaRow> : null}
      </dl>
    </section>
  );
}

function humanizeSelection(value: string): string {
  const normalized = value.replaceAll("_", " ").trim();
  return normalized ? normalized.charAt(0).toUpperCase() + normalized.slice(1) : "Unknown";
}

// The labeled credential form, shared by first-time connect and reconnect. It
// owns its own header state so it starts empty each time it mounts (a fresh
// sheet, or the reveal on reconnect) — credentials are never prefilled.
export function CredentialForm({
  fields,
  itemName,
  keyPageUrl,
  submitLabel,
  submitIcon,
  busy,
  onSubmit,
  onCancel,
  compact = false,
  analytics,
  nameField = false,
}: {
  fields: { name: string; label: string }[];
  itemName: string;
  keyPageUrl: string | null;
  submitLabel: string;
  submitIcon: ReactNode;
  busy: boolean;
  onCancel?: (() => void) | undefined;
  compact?: boolean | undefined;
  /** Closed analytics label for the submit control; omit for reconnects. */
  analytics?: AnalyticsAction | undefined;
  /** Offer an optional name for a new account: a key doesn't say which account it is. */
  nameField?: boolean | undefined;
  onSubmit: (headers: Record<string, string>, label: string | null) => void;
}) {
  const inputId = useId();
  const [headers, setHeaders] = useState<Record<string, string>>({});
  const [label, setLabel] = useState("");
  const ready = fields.every((field) => headers[field.name]?.trim());

  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !busy) onSubmit(headers, label.trim() || null);
      }}
    >
      {fields.map((field) => (
        <div key={field.name} className="space-y-1.5">
          <Label htmlFor={`${inputId}-cred-${field.name}`} className="text-xs text-og-fg-muted">
            {field.label}
          </Label>
          <Input
            id={`${inputId}-cred-${field.name}`}
            type="password"
            autoComplete="off"
            value={headers[field.name] ?? ""}
            onChange={(event) =>
              setHeaders((current) => ({
                ...current,
                [field.name]: event.target.value,
              }))
            }
            placeholder={`Paste your ${field.label}`}
          />
        </div>
      ))}
      {nameField ? (
        <div className="space-y-1.5">
          <Label htmlFor={`${inputId}-name`} className="text-xs text-og-fg-muted">
            Name (optional)
          </Label>
          <Input
            id={`${inputId}-name`}
            autoComplete="off"
            maxLength={CONNECTION_LABEL_MAX_LENGTH}
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            placeholder="For example: Team inbox"
          />
          <p className="text-xs text-og-fg-subtle">
            Tells this key apart from others for {itemName}, for you and your agents.
          </p>
        </div>
      ) : null}
      {keyPageUrl ? (
        <a
          href={keyPageUrl}
          target="_blank"
          rel="noreferrer noopener"
          className="inline-flex items-center gap-1 text-xs font-medium og-link"
        >
          {compact
            ? `Where do I find my ${fields[0]?.label ?? "credentials"}?`
            : `Get your ${fields[0]?.label ?? "credentials"}`}
          <ExternalLinkIcon className="size-3" />
        </a>
      ) : !compact ? (
        <p className="text-xs text-og-fg-subtle">
          Stored encrypted and used only to reach {itemName}.
        </p>
      ) : null}
      {compact ? (
        <p className="session-capability-card__fine text-og-fg-subtle">
          Your credential is stored encrypted, never in the conversation.
        </p>
      ) : null}
      <ConnectionActions onCancel={onCancel} busy={busy}>
        <Button
          type="submit"
          className="w-full pointer-coarse:h-11"
          disabled={busy || !ready}
          {...analyticsAction(analytics)}
        >
          {busy ? <Loader2Icon className="animate-og-tw-spin" /> : compact ? null : submitIcon}
          <span className="truncate">{busy && compact ? "Connecting…" : submitLabel}</span>
        </Button>
      </ConnectionActions>
    </form>
  );
}

export function ConnectionStatus({
  item,
  health,
}: {
  item: CapabilityCatalogItem;
  health: ConnectionHealth;
}) {
  // "none" = enabled without a connection (headers-enabled or credential-free);
  // "unverified" = it has a connection but the connections list didn't load, so we
  // can't check it. Both render a neutral "Enabled" — honest, and never a false
  // "Needs attention".
  if (health.state === "none" || health.state === "unverified") {
    return (
      <div className="flex items-center gap-2 text-sm text-og-status-idle">
        <span className="size-2 rounded-full bg-og-status-idle" />
        Enabled
      </div>
    );
  }
  const attention = health.state === "attention";
  const personal =
    item.connectionRef?.subjectScope === "subject" ||
    (health.connection ? health.connection.subjectId !== null : false);
  return (
    <div className="space-y-1">
      <div
        className={cn(
          "flex items-center gap-2 text-sm",
          attention ? "text-og-status-waiting" : "text-og-status-idle",
        )}
      >
        <span
          className={cn(
            "size-2 rounded-full",
            attention ? "bg-og-status-waiting" : "bg-og-status-idle",
          )}
        />
        {attention ? connectionAttentionLabel(health.reason) : "Connected"}
      </div>
      <p className="text-xs text-og-fg-subtle">
        {attention
          ? `${personal ? "Personal" : "Workspace"} connection.`
          : personal
            ? `Personal connection to ${health.connection.providerDomain}. Your messages and personal automations can use this account.`
            : `Workspace connection to ${health.connection.providerDomain}. Shared with agents and automations here.`}
      </p>
    </div>
  );
}

function MetaRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[6rem_minmax(0,1fr)] items-center gap-3">
      <dt className="text-og-fg-subtle">{label}</dt>
      <dd className="flex min-w-0 justify-end text-right text-og-fg-muted">{children}</dd>
    </div>
  );
}

function ExternalMetaLink({ href }: { href: string }) {
  let label = href;
  try {
    label = new URL(href).hostname;
  } catch {
    // Non-URL string: show it verbatim.
  }
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className="inline-flex min-w-0 items-center gap-1 truncate font-medium og-link"
    >
      <span className="truncate">{label}</span>
      <ExternalLinkIcon className="size-3 shrink-0" />
    </a>
  );
}

/** The same action row for inline OAuth review, credentials, and Skills. */
function ConnectionActions({
  onCancel,
  busy,
  children,
}: {
  onCancel?: (() => void) | undefined;
  busy: boolean;
  children: ReactNode;
}) {
  if (!onCancel) return children;
  return (
    <div className="flex flex-wrap items-center justify-end gap-2 [&>button]:w-auto pointer-coarse:[&>button]:h-11">
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
        Cancel
      </Button>
      {children}
    </div>
  );
}
