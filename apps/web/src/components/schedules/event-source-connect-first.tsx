/**
 * A GitHub source needs this workspace's GitHub connection (the GitHub App
 * installed on an account or organization): it receives the App's events.
 * Without one, the Add GitHub page says so and its one action is Connect
 * GitHub (the existing Connect flow) instead of failing with "Connect GitHub
 * to this workspace first".
 */
import { useEffect, useState } from "react";

import { automationListReturn } from "@/lib/automation-return";
import { useAppContext } from "@opengeni/react/app/app-context";
import { githubConnectedOf, githubConnectHref } from "@opengeni/react/app/lib/github-connect";
import { Notice } from "@opengeni/react/ui/notice";
import type { GitHubAppInfo } from "@opengeni/sdk";

/** Where Connected tools opens the GitHub connection. */
export function connectGitHubHref(
  workspaceId: string,
  search: Record<string, unknown> = {},
): string {
  const href = githubConnectHref(workspaceId);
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
