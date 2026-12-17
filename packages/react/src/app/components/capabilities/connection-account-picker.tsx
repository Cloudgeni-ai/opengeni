import { RefreshCwIcon } from "lucide-react";
import { connectionAccountLabel as accountLabel } from "@opengeni/contracts/connection-account-label";
import type { ConnectionMetadata } from "@opengeni/sdk";
import { useOptionalAppContext } from "../../app-context";
import { DropdownMenuItem } from "../../../ui/dropdown-menu";
import { ComposerMenuSwitchIndicator } from "../../../ui/composer-menu";
import { connectionAccountRows } from "./connection-account-rows";
import type { AccountOriginWorkspace } from "./connection-account-rows";
import type {
  ConnectedAccountGroup,
  ConnectionAccountChoices,
} from "./session-connection-accounts";
import { defaultConnectionAccountIds, isLapsedAccount } from "./session-connection-accounts";

export function connectionAccountLabel(account: ConnectionMetadata, fallback: string): string {
  return accountLabel(account, fallback);
}

export type ConnectionAccountPickerProps = {
  groups: ConnectedAccountGroup[];
  choices: ConnectionAccountChoices;
  onChoose: (serverId: string, connectionIds: string[]) => void;
  disabled?: boolean | undefined;
  presentation?: "menu" | "dialog" | undefined;
  emptySelectionHint?: string | undefined;
  /** The workspace being viewed, to name where another workspace's account came from.
   * Defaults to the console's current workspace. */
  workspaceId?: string | undefined;
  /** The workspaces the person can see. Defaults to the console's list. */
  workspaces?: readonly AccountOriginWorkspace[] | undefined;
  /** Reconnect an account that stopped working. */
  onReconnect?: ((serverId: string, account: ConnectionMetadata) => void) | undefined;
};

export type ConnectionAccountControls = ConnectionAccountPickerProps & {
  loading?: boolean | undefined;
  error?: string | null | undefined;
  accessDenied?: boolean | undefined;
  onRefresh?: (() => void) | undefined;
};

export function ConnectionAccountPicker(props: ConnectionAccountPickerProps) {
  const context = useOptionalAppContext();
  const workspaceId = props.workspaceId ?? context?.workspaceStateOwnerId ?? null;
  return props.groups.map((group) => {
    const chosen = props.choices[group.serverId] ?? defaultConnectionAccountIds(group);
    const missing = chosen.filter((id) => !group.accounts.some((account) => account.id === id));
    const rows = connectionAccountRows(group.accounts, {
      fallbackName: group.name,
      workspaceId,
      workspaces: props.workspaces ?? context?.workspaces,
    });
    return (
      <div key={group.serverId} role="group" aria-label={`${group.name} accounts`}>
        {props.presentation !== "menu" ? (
          <p className="text-xs text-og-fg-muted">{group.name} accounts</p>
        ) : null}
        {group.accounts.map((account) => {
          const checked = chosen.includes(account.id);
          const row = rows.get(account.id)!;
          const label = row.label;
          const ownership = row.scope;
          const lapsed = isLapsedAccount(account);
          const onToggle = () =>
            props.onChoose(
              group.serverId,
              checked ? chosen.filter((id) => id !== account.id) : [...chosen, account.id],
            );
          const content = (
            <>
              <span className="min-w-0 flex-1">
                <span className="block break-words text-sm">{label}</span>
                <span className="block text-xs text-og-fg-muted">{ownership}</span>
                {lapsed ? (
                  <span className="block text-og-2xs text-og-status-waiting">
                    Reconnect required
                  </span>
                ) : null}
              </span>
              <ComposerMenuSwitchIndicator checked={checked} />
            </>
          );
          const className =
            "flex min-h-11 w-full items-center gap-3 rounded-og-md px-2 py-2 text-left outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent disabled:opacity-50";
          const accessibleLabel = `${label}, ${ownership}${lapsed ? ", reconnect required" : ""}`;
          const reconnect =
            lapsed && props.onReconnect ? (
              <ReconnectAccountAction
                key={`${account.id}:reconnect`}
                presentation={props.presentation}
                label={`Reconnect ${label}`}
                disabled={props.disabled}
                onReconnect={() => props.onReconnect?.(group.serverId, account)}
              />
            ) : null;
          const toggle =
            props.presentation === "menu" ? (
              <DropdownMenuItem
                key={account.id}
                role="menuitemcheckbox"
                aria-checked={checked}
                aria-label={accessibleLabel}
                disabled={props.disabled}
                className={className}
                onSelect={(event) => {
                  event.preventDefault();
                  onToggle();
                }}
              >
                {content}
              </DropdownMenuItem>
            ) : (
              <button
                key={account.id}
                type="button"
                role="switch"
                aria-checked={checked}
                aria-label={accessibleLabel}
                disabled={props.disabled}
                className={className}
                onClick={onToggle}
              >
                {content}
              </button>
            );
          return reconnect ? [toggle, reconnect] : toggle;
        })}
        {missing.map((id, index) => {
          const label = `Remove disconnected account${missing.length > 1 ? ` ${index + 1}` : ""}`;
          const onRemove = () =>
            props.onChoose(
              group.serverId,
              chosen.filter((chosenId) => chosenId !== id),
            );
          const className = "min-h-11 px-2 text-left text-xs text-og-status-failed underline";
          return props.presentation === "menu" ? (
            <DropdownMenuItem
              key={id}
              disabled={props.disabled}
              className={className}
              onSelect={(event) => {
                event.preventDefault();
                onRemove();
              }}
            >
              {label}
            </DropdownMenuItem>
          ) : (
            <button
              key={id}
              type="button"
              disabled={props.disabled}
              className={className}
              onClick={onRemove}
            >
              {label}
            </button>
          );
        })}
        {!group.accounts.length ? (
          <p className="px-2 py-2 text-xs text-og-fg-muted">Connect an account in Capabilities.</p>
        ) : null}
        {!chosen.length && group.accounts.length > 0 ? (
          <p role="status" className="px-2 py-2 text-xs text-og-fg-muted">
            {props.emptySelectionHint ?? "No accounts selected."}
          </p>
        ) : null}
      </div>
    );
  });
}

function ReconnectAccountAction(props: {
  presentation?: "menu" | "dialog" | undefined;
  label: string;
  disabled?: boolean | undefined;
  onReconnect: () => void;
}) {
  const className =
    "flex min-h-11 w-full items-center gap-2 rounded-og-md px-2 text-left text-xs font-medium outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent disabled:opacity-50";
  const content = (
    <>
      <RefreshCwIcon aria-hidden="true" className="size-3.5 text-og-fg-muted" />
      Reconnect
    </>
  );
  return props.presentation === "menu" ? (
    <DropdownMenuItem
      aria-label={props.label}
      disabled={props.disabled}
      className={className}
      onSelect={props.onReconnect}
    >
      {content}
    </DropdownMenuItem>
  ) : (
    <button
      type="button"
      aria-label={props.label}
      disabled={props.disabled}
      className={className}
      onClick={props.onReconnect}
    >
      {content}
    </button>
  );
}
