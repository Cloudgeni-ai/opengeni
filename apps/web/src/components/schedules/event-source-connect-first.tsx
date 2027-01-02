/**
 * A GitHub source needs this workspace's GitHub connection (the GitHub App
 * installed on an account or organization): it receives the App's events.
 * Without one, the Add GitHub page says so and its one action is Connect
 * GitHub (the existing Connect flow) instead of failing with "Connect GitHub
 * to this workspace first". A "Slack (your DMs)" source needs the viewer's own
 * Slack account the same way, with access to their direct messages.
 */
import { useEffect, useState } from "react";

import { automationListReturn } from "@/lib/automation-return";
import { useAppContext } from "@opengeni/react/app/app-context";
import { githubConnectedOf, githubConnectHref } from "@opengeni/react/app/lib/github-connect";
import { Notice } from "@opengeni/react/ui/notice";
import { normalizeSlackScopes } from "@opengeni/contracts/slack-rest-mcp";
import { OPENGENI_SLACK_DIRECT_MESSAGE_EVENT_SCOPES } from "@opengeni/contracts/slack-bot-scopes";
import type { ConnectionMetadata, EventSource, GitHubAppInfo } from "@opengeni/sdk";

/** Where Connected tools opens the GitHub connection. */
export function connectGitHubHref(
  workspaceId: string,
  search: Record<string, unknown> = {},
): string {
  return withReturn(githubConnectHref(workspaceId), search);
}

/** Where Connected tools opens the viewer's Slack accounts. */
export function connectSlackHref(
  workspaceId: string,
  search: Record<string, unknown> = {},
): string {
  return withReturn(
    `/workspaces/${encodeURIComponent(workspaceId)}/plugins?open=integration:slack`,
    search,
  );
}

function withReturn(href: string, search: Record<string, unknown>): string {
  const { from, fromLabel } = automationListReturn(search);
  return from && fromLabel ? `${href}&${new URLSearchParams({ from, fromLabel })}` : href;
}

/**
 * Whether the workspace's GitHub status lets a GitHub source be added: null
 * when this server has no GitHub App ("disabled"), which the server explains.
 */
export function githubConnectedFromStatus(status: GitHubAppInfo["status"]): boolean | null {
  return githubConnectedOf(status);
}

/** True when GitHub is connected here, false when it isn't, null while unknown or unreadable. */
export function useGitHubConnected(workspaceId: string, enabled: boolean): boolean | null {
  const { client } = useAppContext();
  const [connected, setConnected] = useState<boolean | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    client.getGitHubApp(workspaceId).then(
      (app) => live && setConnected(githubConnectedFromStatus(app.status)),
      // Unknown: let the server decide when the source is added.
      () => live && setConnected(null),
    );
    return () => {
      live = false;
    };
  }, [client, enabled, workspaceId]);
  return enabled ? connected : null;
}

/** Why GitHub can't be added yet; the page's own action is Connect GitHub. */
export function ConnectGitHubFirst() {
  return <Notice>GitHub isn't connected to this workspace yet.</Notice>;
}

/** The viewer's own Slack accounts, and what stands between them and the source. */
export type OwnSlackAccounts = {
  /** The accounts whose direct messages can start automations. */
  ready: ConnectionMetadata[];
  /** What to do first when none can; null when one can, or while unknown. */
  needs: "connect" | "reconnect" | null;
};

export function ownSlackAccountsOf(
  connections: readonly ConnectionMetadata[],
  subjectId: string,
): OwnSlackAccounts {
  const own = connections.filter(
    (connection) =>
      connection.providerDomain.toLowerCase() === "slack.com" &&
      connection.kind === "oauth2" &&
      connection.subjectId === subjectId &&
      connection.status !== "revoked",
  );
  const ready = own.filter((connection) => {
    const granted = new Set(normalizeSlackScopes(connection.grantedScopes));
    return (
      connection.status === "active" &&
      OPENGENI_SLACK_DIRECT_MESSAGE_EVENT_SCOPES.every((scope) => granted.has(scope))
    );
  });
  return {
    ready,
    needs: ready.length > 0 ? null : own.length > 0 ? "reconnect" : "connect",
  };
}

const UNKNOWN_SLACK_ACCOUNTS: OwnSlackAccounts = { ready: [], needs: null };

export function useOwnSlackAccounts(workspaceId: string, enabled: boolean): OwnSlackAccounts {
  const { client, accessContext } = useAppContext();
  const [accounts, setAccounts] = useState<OwnSlackAccounts>(UNKNOWN_SLACK_ACCOUNTS);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    client.listConnections(workspaceId).then(
      (connections) =>
        live && setAccounts(ownSlackAccountsOf(connections, accessContext.subjectId)),
      // Unknown: let the server decide when the source is added.
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [accessContext.subjectId, client, enabled, workspaceId]);
  return enabled ? accounts : UNKNOWN_SLACK_ACCOUNTS;
}

/** Whether a source is held back by something that connecting the person's Slack again fixes. */
export function reconnectingSlackHelps(
  source: Pick<EventSource, "kind" | "status" | "statusReasonCode">,
): boolean {
  return (
    source.kind === "slack_personal" &&
    source.status === "blocked" &&
    (source.statusReasonCode === "reconnect" ||
      source.statusReasonCode === "missing_permission" ||
      source.statusReasonCode === "account_changed")
  );
}

/** Why a person's direct messages can't be added yet; the page's own action fixes it. */
export function ConnectSlackFirst({ needs }: { needs: "connect" | "reconnect" }) {
  return (
    <Notice>
      {needs === "connect"
        ? "You haven't connected your Slack account yet."
        : "Your Slack connection can't read your direct messages. Reconnect it and allow access."}
    </Notice>
  );
}
