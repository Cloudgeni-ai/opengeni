import {
  ArrowUpRightIcon,
  ChevronLeftIcon,
  PlugIcon,
  RefreshCwIcon,
  Loader2Icon,
  RotateCcwIcon,
  SearchIcon,
  Settings2Icon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import {
  ConnectionAccountPicker,
  type ConnectionAccountControls,
} from "./capabilities/connection-account-picker";
import {
  defaultConnectionAccountIds,
  lapsedConnectionAccount,
} from "./capabilities/session-connection-accounts";
import type { ConnectionMetadata } from "@opengeni/sdk";
import type { FirstPartyMcpToolName } from "@opengeni/contracts";
import { LogoTile } from "../../ui/logo-tile";
import { capabilityMonogram } from "../lib/capabilities";
import { ConnectorAction } from "../../ui/composer-menu-action";
import {
  ComposerMenuHeader,
  ComposerMenuSwitchIndicator,
  ComposerMenuRowsSkeleton,
} from "../../ui/composer-menu";
import {
  MENU_BACK_BUTTON_CLASS,
  MENU_BACK_HEADER_CLASS,
  MENU_LABEL_CLASS,
  MENU_NOTE_CLASS,
  MENU_SEPARATOR_CLASS,
} from "../../ui/menu-styles";
import { cn } from "../lib/utils";
import type { SessionToolSelection } from "./pickers";
import { isComposerConnector, type McpServerOption } from "../lib/session-tools";

export type SessionConnectorsMenuProps = {
  presentation?: "menu" | "dialog" | undefined;
  servers: McpServerOption[];
  firstPartyTools: ReadonlyArray<{ id: FirstPartyMcpToolName; name: string }>;
  selection: SessionToolSelection;
  onChange: (selection: SessionToolSelection) => void;
  /**
   * The chat has its own connector choices. Every row is a switch; turning one
   * starts customizing, and "Use workspace defaults" goes back.
   */
  customizing?: boolean | undefined;
  onCustomizingChange?: ((customizing: boolean) => void) | undefined;
  leading?: ReactNode | undefined;
  /** Reconnect a connector; with an account, that account (one that stopped working). */
  onReconnect?: ((serverId: string, account?: ConnectionMetadata) => void) | undefined;
  loading?: boolean | undefined;
  error?: string | null | undefined;
  busyId?: string | null | undefined;
  accountControls?: ConnectionAccountControls | undefined;
  /** "Manage connectors": opens the workspace's connectors page. */
  onManage?: (() => void) | undefined;
};

/** Above this many connectors the header becomes a search field. */
const SEARCH_THRESHOLD = 5;

/** Connected apps for one chat. Built-in tools follow the agent's capabilities (+ > Capabilities). */
export function SessionConnectorsMenuBody(props: SessionConnectorsMenuProps) {
  const connectors = props.servers.filter(isComposerConnector);
  const customizing = props.customizing === true;
  const [settingsId, setSettingsId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const settingsServer = connectors.find((server) => server.id === settingsId);
  const accounts = props.accountControls;
  const changeConnector = (serverId: string, enabled: boolean) => {
    const next = new Set(props.selection.mcpServerIds);
    if (enabled) next.add(serverId);
    else next.delete(serverId);
    props.onCustomizingChange?.(true);
    props.onChange({
      mcpServerIds: next,
      firstPartyToolIds: new Set(props.selection.firstPartyToolIds),
    });
  };
  if (settingsServer && accounts) {
    return (
      <>
        <ComposerMenuHeader
          title={settingsServer.name}
          leading={
            <ConnectorAction
              presentation={props.presentation}
              keepOpen
              label="Back to connectors"
              className={`${MENU_BACK_BUTTON_CLASS} w-8 gap-0 p-0`}
              onAction={() => setSettingsId(null)}
            >
              <ChevronLeftIcon aria-hidden="true" className="size-4" />
            </ConnectorAction>
          }
        />
        <div className="min-h-0 overflow-y-auto overscroll-contain">
          <p className={MENU_LABEL_CLASS}>Connected accounts</p>
          {accounts.loading &&
          !accounts.groups.some((group) => group.serverId === settingsServer.id) ? (
            <ComposerMenuRowsSkeleton rows={2} label="Loading accounts" />
          ) : null}
          <ConnectionAccountPicker
            {...accounts}
            groups={accounts.groups.filter((group) => group.serverId === settingsServer.id)}
            choices={
              props.selection.mcpServerIds.has(settingsServer.id)
                ? accounts.choices
                : { ...accounts.choices, [settingsServer.id]: [] }
            }
            onChoose={(serverId, ids) => {
              accounts.onChoose(serverId, ids);
              if (props.selection.mcpServerIds.has(serverId) !== ids.length > 0) {
                changeConnector(serverId, ids.length > 0);
              }
            }}
            presentation={props.presentation}
            disabled={accounts.disabled || accounts.loading || Boolean(accounts.error)}
            onReconnect={props.onReconnect}
          />
          {accounts.error ? (
            <p role="alert" className={cn(MENU_NOTE_CLASS, "text-og-status-failed")}>
              {accounts.error}
            </p>
          ) : null}
          {accounts.error && !accounts.accessDenied && accounts.onRefresh ? (
            <ConnectorAction
              presentation={props.presentation}
              keepOpen
              label="Retry accounts"
              onAction={accounts.onRefresh}
              disabled={accounts.loading}
            >
              <RefreshCwIcon className="size-4" /> Retry accounts
            </ConnectorAction>
          ) : null}
        </div>
      </>
    );
  }
  const query = search.trim().toLowerCase();
  const shown = query
    ? connectors.filter((server) => server.name.toLowerCase().includes(query))
    : connectors;
  return (
    <>
      {connectors.length > SEARCH_THRESHOLD ? (
        <div className={cn(MENU_BACK_HEADER_CLASS, !props.leading && "pl-2.5")}>
          {props.leading}
          <label className="flex min-w-0 flex-1 items-center gap-2 pr-1.5">
            <SearchIcon aria-hidden className="size-4 shrink-0 text-og-fg-subtle" />
            <input
              type="text"
              value={search}
              aria-label="Search connectors"
              placeholder="Search connectors"
              className="og-model-policy-search-input h-8 min-w-0 flex-1 bg-transparent text-sm text-og-fg outline-hidden placeholder:text-og-fg-subtle"
              onChange={(event) => setSearch(event.target.value)}
              // Typing stays in the field: the menu would otherwise jump to
              // the row whose name starts with the typed letter.
              onKeyDown={(event) => {
                if (event.key !== "Escape" && event.key !== "ArrowDown" && event.key !== "Tab") {
                  event.stopPropagation();
                }
              }}
            />
          </label>
        </div>
      ) : (
        <ComposerMenuHeader title="Connectors" leading={props.leading} />
      )}
      <div
        role="group"
        aria-label="Connectors"
        className="min-h-0 shrink overflow-y-auto overscroll-contain"
      >
        {accounts?.error ? (
          <p role="alert" className={cn(MENU_NOTE_CLASS, "text-og-status-failed")}>
            {accounts.error}
          </p>
        ) : null}
        {props.loading && !connectors.length ? (
          <ComposerMenuRowsSkeleton rows={4} size="connector" label="Loading connectors" />
        ) : null}
        {!props.loading && !connectors.length ? (
          <p className={MENU_NOTE_CLASS}>Connect an app to use it in your conversations.</p>
        ) : null}
        {connectors.length && !shown.length ? (
          <p className={MENU_NOTE_CLASS}>No connectors match.</p>
        ) : null}
        {shown.map((server) => {
          const selected = props.selection.mcpServerIds.has(server.id);
          const accountGroup = accounts?.groups.find((group) => group.serverId === server.id);
          // An account this chat would use stopped working: it keeps being
          // sent as picked, and the connector says so until it is reconnected
          // or turned off.
          const lapsed = selected
            ? lapsedConnectionAccount(accountGroup, accounts?.choices[server.id])
            : null;
          const repair = server.connectionStatus === "reconnect" || lapsed !== null;
          const connect = server.connectionStatus === "connect";
          const unavailable = server.connectionStatus === "unavailable";
          const needsSetup = connect || repair || unavailable;
          const busy = props.busyId === server.id;
          // Off and not usable yet: the row sets it up. On: the row turns it
          // off, and a small control beside it repairs it.
          const setupAction = needsSetup && !selected;
          const setupLabel = connect
            ? `Connect your ${server.name} account`
            : repair
              ? `Reconnect ${server.name}`
              : `${server.name} unavailable`;
          const setupText = connect ? "Connect" : repair ? "Reconnect" : "Unavailable";
          const recover = () => {
            if (lapsed) props.onReconnect?.(server.id, lapsed);
            else props.onReconnect?.(server.id);
          };
          const hasAccounts = Boolean(
            accounts &&
            accountGroup &&
            (accountGroup.accounts.length > 0 || (accounts.choices[server.id]?.length ?? 0) > 0),
          );
          return (
            <div key={server.id} className="group/connector flex min-w-0 items-center gap-0.5">
              <ConnectorAction
                presentation={props.presentation}
                keepOpen
                checked={setupAction ? undefined : selected}
                label={setupAction ? setupLabel : server.name}
                disabled={busy || accounts?.disabled || (!selected && accounts?.loading)}
                className="connector-control flex min-h-9 min-w-0 flex-1 items-center gap-2.5 rounded-[10px] px-2.5 py-1.5 pointer-coarse:min-h-11"
                onAction={() => {
                  if (setupAction) {
                    recover();
                    return;
                  }
                  if (!selected && accounts?.choices[server.id]?.length === 0) {
                    accounts.onChoose(
                      server.id,
                      accountGroup ? defaultConnectionAccountIds(accountGroup) : [],
                    );
                  }
                  changeConnector(server.id, !selected);
                }}
              >
                <LogoTile
                  src={server.logoSrc ?? null}
                  name={server.name}
                  size="sm"
                  monogram={capabilityMonogram(server.name)}
                  className="size-5 rounded-[5px] text-[9px]"
                />
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate text-sm",
                    needsSetup && !selected ? "text-og-fg-muted" : "text-og-fg",
                  )}
                >
                  {server.name}
                </span>
                {needsSetup && selected ? (
                  <span className="shrink-0 text-xs text-og-status-waiting">
                    {connect
                      ? "No connected account"
                      : repair
                        ? "Reconnect required"
                        : "Unavailable"}
                  </span>
                ) : null}
                {server.connectionStatus === "unknown" ? (
                  <span className="shrink-0 text-xs text-og-fg-subtle">Status unavailable</span>
                ) : null}
                {busy ? (
                  <Loader2Icon className="size-4 animate-og-tw-spin" />
                ) : setupAction ? (
                  <span className="shrink-0 text-xs text-og-status-waiting">{setupText}</span>
                ) : (
                  <ComposerMenuSwitchIndicator checked={selected} />
                )}
              </ConnectorAction>
              {needsSetup && selected ? (
                <ConnectorAction
                  presentation={props.presentation}
                  keepOpen
                  label={setupLabel}
                  disabled={busy}
                  className="connector-control flex size-9 shrink-0 items-center justify-center rounded-[10px] p-0 pointer-coarse:size-11"
                  onAction={recover}
                >
                  {connect ? (
                    <PlugIcon className="size-4 text-og-status-waiting" />
                  ) : (
                    <RefreshCwIcon className="size-4 text-og-status-waiting" />
                  )}
                </ConnectorAction>
              ) : null}
              {hasAccounts && accounts ? (
                // Accounts are a rare change: the gear stays quiet until the
                // row is hovered or focused (always shown on touch).
                <ConnectorAction
                  presentation={props.presentation}
                  keepOpen
                  label={`${server.name} account settings`}
                  disabled={busy || accounts.disabled}
                  className="connector-control flex size-9 shrink-0 items-center justify-center rounded-[10px] p-0 pointer-coarse:size-11 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/connector:opacity-100 [@media(hover:hover)]:focus-visible:opacity-100 [@media(hover:hover)]:data-[highlighted]:opacity-100"
                  onAction={() => setSettingsId(server.id)}
                >
                  <Settings2Icon className="size-4 text-og-fg-muted" />
                </ConnectorAction>
              ) : null}
            </div>
          );
        })}
      </div>
      {props.error ? (
        <p role="alert" className={cn(MENU_NOTE_CLASS, "text-og-status-failed")}>
          {props.error}
        </p>
      ) : null}
      {accounts?.error && !accounts.accessDenied && accounts.onRefresh ? (
        <ConnectorAction presentation={props.presentation} keepOpen onAction={accounts.onRefresh}>
          Retry accounts
        </ConnectorAction>
      ) : null}
      {customizing || props.onManage ? <div aria-hidden className={MENU_SEPARATOR_CLASS} /> : null}
      {customizing ? (
        <ConnectorAction
          presentation={props.presentation}
          keepOpen
          label="Use workspace defaults"
          className="flex min-h-8 items-center gap-2.5 rounded-[10px] px-2.5 py-1.5 text-sm text-og-fg-muted pointer-coarse:min-h-11"
          onAction={() => props.onCustomizingChange?.(false)}
        >
          <RotateCcwIcon aria-hidden className="size-4 text-og-fg-muted" />
          Use workspace defaults
        </ConnectorAction>
      ) : null}
      {props.onManage ? (
        <ConnectorAction
          presentation={props.presentation}
          label="Manage connectors"
          className="flex min-h-8 items-center gap-2.5 rounded-[10px] px-2.5 py-1.5 text-sm text-og-fg-muted pointer-coarse:min-h-11"
          onAction={props.onManage}
        >
          <PlugIcon aria-hidden className="size-4 text-og-fg-muted" />
          <span className="flex-1">Manage connectors</span>
          <ArrowUpRightIcon aria-hidden className="size-4 text-og-fg-subtle" />
        </ConnectorAction>
      ) : null}
    </>
  );
}
