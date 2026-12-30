import { reserveBrowserConnectNavigation } from "@opengeni/connect/browser-navigation";
import { otherSignInHost } from "@opengeni/contracts/service-domains";
import { connectProviderAcceptsRequestedScopes } from "@opengeni/contracts/connect";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ToolReviewAccessNeeded } from "../../../components/approval-surface";
import type {
  AuthNeededRecoveryOptions,
  AuthNeededRecoveryResult,
} from "../../../components/auth-needed-row";
import { accessNeededWording } from "../../../auth-needed-presentation";
import type { AuthNeededItem } from "../../../session";
import { userErrorText } from "../../../ui/api-error";
import type { AppContextValue } from "../../app-context";
import { completeSessionCapabilityOAuth } from "../../components/capabilities/attach-session-capability";
import { useSignInSiteConfirm } from "../../components/capabilities/sign-in-site-confirm";
import type { NativeConnectRequest } from "../../lib/native-connect-request";
import { findConnectRecoveryTarget } from "../../lib/connect-recovery-account";
import type { CardStepUpOutcome } from "../../lib/connection-step-up";
import { t } from "../../lib/console-text";
import { DRIVE_CONNECT_RETURN_PARAM } from "../../lib/drive-connect-return";
import { githubAppConnectRequest } from "../../lib/github-app-connect";
import {
  clearGitHubInstallRequest,
  recordGitHubInstallRequest,
} from "../../lib/github-install-request";
import { markIntegrationConnectRedirect } from "../../lib/integration-connect-redirect";
import { startMcpOAuthWithTimeout } from "../../lib/mcp-oauth";
import { canConnectWorkspaceMcpFromChat } from "../../lib/permissions";
import { toast } from "../../lib/toast";
import type { ConnectionMetadata } from "../../types";
import {
  finishDriveConnectReturnInChat,
  finishMcpCapabilityOAuthReturn,
} from "../session-capability-oauth-return";
import type { RouteAttention } from "./route-attention";

/** Reconnecting an account from a chat, and returning from a provider's sign-in page. */
export function useRouteConnections({
  attention,
  workspaceId,
  sessionId,
  context,
  page,
}: {
  attention: RouteAttention;
  workspaceId: string;
  sessionId: string;
  context: AppContextValue;
  page: Readonly<{
    href: () => string;
    origin: () => string;
    readQuery: () => URLSearchParams;
    replaceQuery: (
      query: URLSearchParams,
      options?: { keepHistoryState?: boolean } | undefined,
    ) => void;
    assign: (url: string, options?: { replace?: boolean } | undefined) => void;
    opensBeside: boolean;
    open: (url: string) => void;
    openTab: () => Window | null;
  }>;
}) {
  const { oauthReturnHandled } = attention;
  const { confirmSignIn, signInSiteDialog } = useSignInSiteConfirm();

  const capabilityClient = context.client;
  const capabilityCatalog = context.workspaceCapabilityCatalog;
  const capabilityCatalogReady = context.workspaceMcpCatalogReady;
  const refreshCapabilityCatalog = context.refreshWorkspaceMcpServers;
  useEffect(() => {
    if (oauthReturnHandled.current || !capabilityCatalogReady) {
      return;
    }
    const params = page.readQuery();
    const outcome = params.get("integration_oauth");
    if (!outcome) {
      return;
    }
    oauthReturnHandled.current = true;
    page.replaceQuery(new URLSearchParams());
    const capabilityId = params.get("capability_auth");
    if (outcome !== "success") {
      // The failure copy loads only on this path, keeping it out of the route.
      void import("../../lib/oauth-callback-messages").then(({ mcpOAuthCallbackFailureMessage }) =>
        toast.error("Reconnect failed", {
          description: mcpOAuthCallbackFailureMessage(params.get("stage"), params.get("reason")),
        }),
      );
      return;
    }
    if (!capabilityId) {
      toast.success("Connection restored", {
        description: "The earlier tool call wasn't replayed. Send a new message to try again.",
      });
      return;
    }
    void (async () => {
      const finished = await finishMcpCapabilityOAuthReturn({
        client: capabilityClient,
        workspaceId,
        sessionId,
        capabilityId,
        params,
        catalog: capabilityCatalog,
        refreshCatalog: refreshCapabilityCatalog,
      });
      toast.success(`${finished.name} connected`, {
        description: finished.needsPersonalReview
          ? "Review its connection card to allow your personal account in this conversation."
          : "It is available to new tool calls in this session.",
      });
    })().catch((error) => {
      toast.error("Connection succeeded, but setup needs attention", {
        description: userErrorText(error),
      });
    });
  }, [
    page,
    capabilityCatalog,
    capabilityCatalogReady,
    capabilityClient,
    refreshCapabilityCatalog,
    workspaceId,
    sessionId,
    oauthReturnHandled,
  ]);

  const nativeReturnHandled = useRef(false);
  // A Google Drive connect from this chat's card returns here with only its
  // nonce. On failure the nonce stays, so a reload checks again.
  const driveReturnHandled = useRef(false);
  useEffect(() => {
    if (driveReturnHandled.current || !capabilityCatalogReady) return;
    const nonce = page.readQuery().get(DRIVE_CONNECT_RETURN_PARAM);
    if (!nonce) return;
    driveReturnHandled.current = true;
    let active = true;
    void finishDriveConnectReturnInChat({
      client: capabilityClient,
      workspaceId,
      sessionId,
      nonce,
      storage: window.sessionStorage,
      refreshCatalog: refreshCapabilityCatalog,
    })
      .then((finished) => {
        if (!active) return;
        const query = page.readQuery();
        if (query.get(DRIVE_CONNECT_RETURN_PARAM) === nonce) {
          query.delete(DRIVE_CONNECT_RETURN_PARAM);
          query.delete("capability_auth");
          page.replaceQuery(query);
        }
        toast.success(`${finished.name} connected`, {
          description: finished.needsPersonalReview
            ? "Review its connection card to allow your personal account in this conversation."
            : "It is available to new tool calls in this session.",
        });
      })
      .catch((error: unknown) => {
        if (!active) return;
        toast.error("Google Drive setup needs attention", {
          description: userErrorText(error),
        });
      });
    return () => {
      active = false;
      driveReturnHandled.current = false;
    };
  }, [
    page,
    capabilityCatalogReady,
    capabilityClient,
    refreshCapabilityCatalog,
    workspaceId,
    sessionId,
  ]);

  useEffect(() => {
    if (nativeReturnHandled.current || !capabilityCatalogReady) return;
    const params = page.readQuery();
    const social = params.get("social_oauth");
    const fiken = params.get("fiken");
    if (!social && !fiken) return;
    nativeReturnHandled.current = true;
    page.replaceQuery(new URLSearchParams());
    if (social === "success" || fiken === "connected") {
      const capabilityId = params.get("capability_auth");
      void (async () => {
        await refreshCapabilityCatalog(workspaceId);
        await completeSessionCapabilityOAuth(
          t,
          capabilityClient,
          workspaceId,
          sessionId,
          capabilityId,
        );
        toast.success("Connection setup completed", {
          description: "It is available to new tool calls in this session.",
        });
      })().catch((error) =>
        toast.error("Connection authorized, but setup needs attention", {
          description: userErrorText(error),
        }),
      );
    } else {
      toast.error("Connection wasn't completed", {
        description: "You can retry from the connection card.",
      });
    }
  }, [
    page,
    capabilityCatalogReady,
    capabilityClient,
    refreshCapabilityCatalog,
    workspaceId,
    sessionId,
  ]);

  const githubReturnHandled = useRef(false);
  useEffect(() => {
    if (githubReturnHandled.current) return;
    const params = page.readQuery();
    const outcome = params.get("github");
    if (outcome !== "connected" && outcome !== "requested") return;
    githubReturnHandled.current = true;
    page.replaceQuery(new URLSearchParams());
    if (outcome === "requested") {
      // A non-owner asked their GitHub organization owners to approve the app.
      recordGitHubInstallRequest(workspaceId);
      toast.success("Request sent to your GitHub organization owners", {
        description:
          "After an owner approves, an owner of the organization connects it here. Your GitHub card updates on its own.",
      });
      return;
    }
    clearGitHubInstallRequest(workspaceId);
    toast.success("GitHub connected", {
      description: "Repository access is now available to new tool calls in this session.",
    });
  }, [page, workspaceId]);

  // Start the recovery flow for a lapsed connection surfaced inline in the
  // timeline. OAuth connections reconnect in place (reuse the connectionId) and
  // return to this session; api-key ones can't OAuth, so hand off to credential
  // re-entry on the capabilities sheet for that provider. Throwing bubbles a
  // calm inline error on the reconnect card.
  const reconnectTransport = useMemo(() => context.client.connectTransport(), [context.client]);
  const [reconnectRequest, setReconnectRequest] = useState<NativeConnectRequest | null>(null);
  // An approval waiting for the access its open setup asks for: the action
  // goes through once it is allowed, without another press.
  const waitingApproval = useRef<{
    request: NativeConnectRequest;
    settle: (allowed: boolean) => void;
  } | null>(null);
  const settleWaitingApproval = useCallback((request: NativeConnectRequest, allowed: boolean) => {
    const waiting = waitingApproval.current;
    if (waiting?.request !== request) return;
    waitingApproval.current = null;
    waiting.settle(allowed);
  }, []);
  // Setup opened from one chat never stays open over another.
  useEffect(
    () => () => {
      const waiting = waitingApproval.current;
      if (waiting) settleWaitingApproval(waiting.request, false);
      setReconnectRequest(null);
    },
    [workspaceId, sessionId, reconnectTransport, settleWaitingApproval],
  );
  // The account whose card in this chat opened each reconnect: once it is
  // done, the agent continues the request that stopped, as after a first
  // setup. Kept per request, since a reconnect can finish after its dialog
  // closed and another one opened.
  const reconnectCardConnections = useRef(new WeakMap<NativeConnectRequest, string>());
  // Workspace GitHub App setup from the follow-up repository menu uses this
  // route-level Connect dialog: the menu closes when GitHub's authorization
  // popup takes focus, which would unmount a dialog hosted inside it.
  const connectGitHubApp = useCallback(() => {
    setReconnectRequest(githubAppConnectRequest(workspaceId, reconnectTransport, page.href()));
  }, [page, reconnectTransport, workspaceId]);
  const connectPersonalGitHub = context.connectPersonalGitHub;
  const reconnectPersonalGitHub = context.reconnectPersonalGitHub;
  const personalGitHubConnection = context.personalGitHubStatus?.connection ?? null;
  // An existing connection that needs reauthorization reconnects; otherwise connect.
  const personalGitHubNeedsReconnect =
    personalGitHubConnection !== null &&
    personalGitHubConnection.status !== "active" &&
    personalGitHubConnection.status !== "revoked";
  const reconnectViaSetup = useCallback(
    async (item: AuthNeededItem) => {
      if (item.authoritySource === "host") {
        if (!item.authorizationUrl) {
          throw new Error(
            "This connection is managed by the embedding host and has no recovery link.",
          );
        }
        page.assign(item.authorizationUrl);
        return;
      }
      if (item.connectionId) {
        const { findConnectRecoveryAccount } = await import("@opengeni/connect");
        // The exact account, in the workspace that owns it: an own account
        // turned on here from another workspace reconnects there.
        const target = await findConnectRecoveryTarget({
          workspaceId,
          connectionId: item.connectionId,
          accounts: (id) => reconnectTransport.accounts(id),
          ownAccounts: () =>
            context.client.listOwnConnectionAccounts(workspaceId, { includeInactive: true }),
          find: findConnectRecoveryAccount,
        });
        if (target?.via === "connector") {
          // An integration platform's account signs in again through its
          // connector's own Connect, never a native reconnect attempt.
          page.assign(
            `/workspaces/${encodeURIComponent(target.workspaceId)}/capabilities?reconnect_domain=${encodeURIComponent(item.providerDomain)}`,
          );
          return;
        }
        if (target) {
          const { account } = target;
          const request: NativeConnectRequest = {
            scope: { workspaceId: target.workspaceId, transport: reconnectTransport },
            providerId: account.providerId,
            ownership: account.ownership,
            reconnectAccountId: account.id,
            // A tool needed more access than the account was connected with:
            // the reconnect asks the provider for exactly that (incremental consent).
            // Other providers keep their fixed permission set.
            ...(item.reason === "insufficient_scope" &&
            item.scopes.length > 0 &&
            connectProviderAcceptsRequestedScopes(account.providerId)
              ? { requestedScopes: [...item.scopes] }
              : {}),
            displayName: account.label,
            returnUrl: page.href(),
            // Sign-in runs in a popup: it ends on a page that closes it,
            // never on a second copy of this chat.
            finishInPopup: true,
            idempotencyKey: crypto.randomUUID(),
          };
          reconnectCardConnections.current.set(request, item.connectionId);
          setReconnectRequest(request);
          return;
        }
      }
      if (item.capability) {
        const returnPath = `${new URL(page.href()).pathname}?capability_auth=${encodeURIComponent(item.capability.id)}`;
        if (item.capability.id === "api:github-app") {
          const status = await context.client.getGitHubApp(workspaceId, {
            returnPath,
          });
          if (status.status === "bound") {
            toast.success("GitHub is already connected");
            return;
          }
          if (!status.linkUrl) {
            throw new Error(
              status.configured
                ? "Your account cannot manage this workspace's GitHub connection."
                : "GitHub is not configured on this deployment.",
            );
          }
          await markIntegrationConnectRedirect("github", "app_install");
          page.assign(status.linkUrl);
          return;
        }
        if (item.capability.id === "api:github-personal") {
          await (personalGitHubNeedsReconnect ? reconnectPersonalGitHub : connectPersonalGitHub)(
            workspaceId,
            page,
          );
          return;
        }
        if (item.capability.id === "mcp:codex_apps") {
          page.assign(`/workspaces/${encodeURIComponent(workspaceId)}/settings`);
          return;
        }
        const catalogItem = context.workspaceCapabilityCatalog.find(
          (candidate) => candidate.id === item.capability?.id,
        );
        const canInstall = canConnectWorkspaceMcpFromChat(
          context.accessContext,
          workspaceId,
          catalogItem,
          context.workspaceMemberIntegrationSetup,
        );
        const mcpUrl = catalogItem?.mcpUrl ?? catalogItem?.endpointUrl ?? null;
        if (
          canInstall &&
          catalogItem?.kind === "mcp" &&
          catalogItem.authKind === "oauth2" &&
          mcpUrl
        ) {
          const response = await startMcpOAuthWithTimeout(context.client, workspaceId, {
            mcpUrl,
            ...(catalogItem.providerDomain ? { providerDomain: catalogItem.providerDomain } : {}),
            ownership: "workspace",
            returnPath,
          });
          if (!response.authorizationUrl) {
            throw new Error("The provider did not return an authorization link.");
          }
          const host = otherSignInHost(mcpUrl, response.authorizationUrl);
          if (host && !(await confirmSignIn(host))) return;
          await markIntegrationConnectRedirect({ domain: mcpUrl }, "oauth");
          page.assign(response.authorizationUrl);
          return;
        }
        page.assign(
          `/workspaces/${encodeURIComponent(workspaceId)}/capabilities?suggested_capability=${encodeURIComponent(item.capability.id)}`,
        );
        return;
      }
      if (item.serverId === "codex_apps") {
        // Codex Apps is authorized by the designated workspace subscription,
        // not by the generic connection broker. Send the user to the existing
        // Codex subscription control instead of starting a meaningless OAuth
        // flow for chatgpt.com.
        page.assign(`/workspaces/${encodeURIComponent(workspaceId)}/settings`);
        return;
      }
      const connections = await context.client
        .listConnections(workspaceId)
        .catch(() => [] as ConnectionMetadata[]);
      const connection = item.connectionId
        ? (connections.find((candidate) => candidate.id === item.connectionId) ?? null)
        : null;
      if (connection?.kind === "api_key") {
        page.assign(
          `/workspaces/${encodeURIComponent(workspaceId)}/capabilities?reconnect_domain=${encodeURIComponent(item.providerDomain)}`,
        );
        return;
      }
      const pageUrl = new URL(page.href());
      const returnPath = `${pageUrl.pathname}${pageUrl.search}`;
      const response = await context.client.startConnectionOAuth(workspaceId, {
        providerDomain: item.providerDomain,
        ...(item.connectionId ? { connectionId: item.connectionId } : {}),
        ...(item.resource ? { resource: item.resource } : {}),
        returnPath,
      });
      if (!response.authorizationUrl) {
        throw new Error("The provider did not return an authorization link.");
      }
      const host = item.connectionId
        ? null
        : otherSignInHost(
            item.resource ?? `https://${item.providerDomain}`,
            response.authorizationUrl,
          );
      if (host && !(await confirmSignIn(host))) return;
      await markIntegrationConnectRedirect({ domain: item.providerDomain }, "oauth");
      page.assign(response.authorizationUrl);
    },
    [
      page,
      confirmSignIn,
      context.accessContext,
      context.client,
      connectPersonalGitHub,
      reconnectPersonalGitHub,
      personalGitHubNeedsReconnect,
      context.workspaceCapabilityCatalog,
      context.workspaceMemberIntegrationSetup,
      workspaceId,
      reconnectTransport,
    ],
  );
  // A connected account that needs more access (an OAuth step-up) goes
  // straight from its card to the provider's consent page: no setup dialog
  // in between, and the card follows it until the account is updated.
  // Anything the card can't finish in one step falls back to the dialog.
  // Ask a connected account's provider for more access in the window the
  // person's click opens. Not async before the window: it must open in the
  // click itself, or the browser blocks it. Null when no window can open.
  const stepUpConnection = useCallback(
    (
      connectionId: string,
      scopes: readonly string[],
      options: { signal?: AbortSignal | undefined; continueAfterSetup?: () => Promise<unknown> },
    ): Promise<CardStepUpOutcome> | null => {
      let reserved: ReturnType<typeof reserveBrowserConnectNavigation>;
      try {
        if (typeof window === "undefined") return null;
        reserved = reserveBrowserConnectNavigation(window);
      } catch {
        return null;
      }
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        reserved.close();
      };
      return (async () => {
        try {
          const [{ findConnectRecoveryAccount }, { stepUpFromCard }] = await Promise.all([
            import("@opengeni/connect"),
            import("../../lib/connection-step-up"),
          ]);
          return await stepUpFromCard({
            connectionId,
            scopes,
            window: { navigation: reserved.navigation, close },
            transport: reconnectTransport,
            findTarget: () =>
              findConnectRecoveryTarget({
                workspaceId,
                connectionId,
                accounts: (id) => reconnectTransport.accounts(id),
                ownAccounts: () =>
                  context.client.listOwnConnectionAccounts(workspaceId, { includeInactive: true }),
                find: findConnectRecoveryAccount,
              }),
            returnUrl: page.href(),
            ...(options.continueAfterSetup
              ? { continueAfterSetup: options.continueAfterSetup }
              : {}),
            signal: options.signal,
          });
        } finally {
          close();
        }
      })();
    },
    [context.client, page, reconnectTransport, workspaceId],
  );
  const onReconnect = useCallback(
    async (
      item: AuthNeededItem,
      options?: AuthNeededRecoveryOptions,
    ): Promise<AuthNeededRecoveryResult | undefined> => {
      const connectionId = item.connectionId;
      const running =
        item.authoritySource !== "host" &&
        item.reason === "insufficient_scope" &&
        connectionId &&
        item.scopes.length > 0 &&
        !item.capability &&
        !item.setupRequest
          ? stepUpConnection(connectionId, item.scopes, {
              signal: options?.signal,
              continueAfterSetup: () =>
                context.client.continueAfterCapabilitySetup(workspaceId, sessionId, {
                  connectionId,
                }),
            })
          : null;
      const outcome = running ? await running : null;
      if (outcome?.status === "allowed") return { outcome: "done" };
      if (outcome?.status === "resume_in_dialog" && connectionId) {
        // The dialog resumes this same attempt (same account and access).
        reconnectCardConnections.current.set(outcome.request, connectionId);
        setReconnectRequest(outcome.request);
        return undefined;
      }
      await reconnectViaSetup(item);
      return undefined;
    },
    [context.client, reconnectViaSetup, sessionId, stepUpConnection, workspaceId],
  );
  // Approving an action whose account lacks access asks the provider for it
  // first, in the same click; the approval then covers only that one call.
  // When no consent ran, the action stays waiting and says why: approving a
  // call that is sure to fail would use up the decision.
  const allowAccessForApproval = useCallback(
    async (
      access: ToolReviewAccessNeeded,
      _approval?: unknown,
      signal?: AbortSignal,
    ): Promise<boolean> => {
      const running = stepUpConnection(access.connectionId, access.scopes, { signal });
      if (!running) {
        toast.error(t("connectWindowHost.allowPopups"));
        return false;
      }
      const outcome = await running.catch(async (error: unknown) => {
        const { moreAccessFailure } = await import("../../lib/connection-step-up");
        throw moreAccessFailure(t, error, accessNeededWording(t, access).consent);
      });
      if (outcome.status === "resume_in_dialog") {
        // The person finishes it there; closing it leaves the action waiting.
        const { request } = outcome;
        return await new Promise<boolean>((resolve) => {
          const earlier = waitingApproval.current;
          if (earlier) settleWaitingApproval(earlier.request, false);
          waitingApproval.current = { request, settle: resolve };
          signal?.addEventListener("abort", () => settleWaitingApproval(request, false), {
            once: true,
          });
          setReconnectRequest(request);
        });
      }
      if (outcome.status === "not_handled") {
        toast.error(t("connectSetup.setupCouldNotContinueTryAgain"));
        return false;
      }
      return true;
    },
    [settleWaitingApproval, stepUpConnection],
  );

  return {
    reconnectTransport,
    reconnectRequest,
    setReconnectRequest,
    reconnectCardConnections,
    connectGitHubApp,
    onReconnect,
    allowAccessForApproval,
    settleWaitingApproval,
    signInSiteDialog,
  };
}
