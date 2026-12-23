import {
  DESKTOP_CONNECT_POLL_MS,
  type DesktopConnectWatch,
  desktopConnectAlreadyFinished,
  finishedDesktopConnection,
  rememberDesktopConnectFinished,
} from "@/lib/desktop-connect-watch";
import {
  markPersonalGitHubRepositoryChooser,
  personalGitHubOAuthFailureMessage,
  personalGitHubOAuthReturn,
} from "@/lib/personal-github-oauth";
import { sameConnectorProviderDomain } from "@opengeni/contracts/nango";
import {
  capabilityErrorToast,
  catalogConnectionAccountSelection,
  oauthConnectionOwnership,
  oauthConnectionRef,
  oauthResumeAction,
  oauthServerFinish,
} from "@opengeni/react/app/lib/capabilities";
import {
  DRIVE_CONNECT_RETURN_PARAM,
  DRIVE_MCP_URL,
  completeDriveConnectReturn,
  resolveDriveConnectReturn,
} from "@opengeni/react/app/lib/drive-connect-return";
import {
  mcpOAuthCallbackFailureMessage,
  oauthCallbackFailureMessage,
} from "@opengeni/react/app/lib/oauth-callback-messages";
import type {
  CapabilityCatalogItem,
  ConnectionMetadata,
  ConnectionOwnership,
} from "@opengeni/react/app/types";
import { userErrorText } from "@opengeni/react/ui/api-error";
import type { ChatClient } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { catalogNavigation } from "./catalog-access";
import type {
  CapabilitiesCatalogState,
  CapabilitiesDialogs,
  CapabilitiesNavigation,
} from "./page-state";

/** Whether this window was opened by a page of this same app (the sign-in window). */
export function openedBySameOrigin(): boolean {
  try {
    return Boolean(window.opener) && window.opener.location.origin === window.location.origin;
  } catch {
    return false;
  }
}

/** Keep the OAuth-return connection read alive even when the catalog read fails. */
export function fetchOAuthReturnRows(
  client: Pick<ChatClient<OpenGeniBrowserClient>, "listCapabilities">,
  workspaceId: string,
  fetchConnections: () => Promise<ConnectionMetadata[] | null>,
) {
  return Promise.all([client.listCapabilities(workspaceId), fetchConnections()]);
}

/** Finishing a sign-in that comes back from another site or the desktop app. */
export function useOAuthReturns({
  workspaceCatalog,
  navigation,
  dialogs,
  workspaceId,
  catalogConnectionAccounts,
}: {
  workspaceCatalog: CapabilitiesCatalogState;
  navigation: CapabilitiesNavigation;
  dialogs: CapabilitiesDialogs;
  workspaceId: string;
  catalogConnectionAccounts: {
    connections: ConnectionMetadata[] | null;
    loadFailed: boolean;
    accessDenied: boolean;
    onRetry: () => void;
    ownReach: { client: ChatClient<OpenGeniBrowserClient>; workspaceId: string };
  };
}) {
  const { context, client, onRuntimeChanged, items, setItems, fetchConnections, loading, refresh } =
    workspaceCatalog;
  const { setBusyId, setQuery, navigate, searchStr, clearReturnParams, setSelected } = navigation;
  const { setSheetError, setCallbackNotice, setOpenIntegration } = dialogs;

  const personalGitHubOAuthHandled = useRef(false);
  useEffect(() => {
    if (personalGitHubOAuthHandled.current) return;
    const result = personalGitHubOAuthReturn(window.location.search);
    if (!result) return;
    personalGitHubOAuthHandled.current = true;
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${result.cleanedSearch}${window.location.hash}`,
    );
    setOpenIntegration("github", true);
    if (result.outcome === "success") {
      // The GitHub page opens its repository chooser once the connection loads.
      markPersonalGitHubRepositoryChooser(workspaceId);
      void context
        .refreshPersonalGitHub(workspaceId, undefined, { userInitiated: true })
        .then(() => {
          toast.success("Your GitHub is connected");
        });
      return;
    }
    toast.error("Couldn't connect your GitHub", {
      description: personalGitHubOAuthFailureMessage(result.reason),
    });
  }, [context, workspaceId, setOpenIntegration]);

  const socialOAuthHandled = useRef(false);
  useEffect(() => {
    if (socialOAuthHandled.current || loading) return;
    const params = new URLSearchParams(window.location.search);
    const outcome = params.get("social_oauth");
    if (!outcome) return;
    socialOAuthHandled.current = true;
    const itemId = params.get("connect_item");
    const accountHandle = params.get("accountHandle");
    clearReturnParams();
    if (outcome === "success") {
      void refresh();
      toast.success(accountHandle ? `Connected @${accountHandle}` : "Social account connected");
      return;
    }
    const reason = params.get("reason");
    const item = itemId ? (items.find((candidate) => candidate.id === itemId) ?? null) : null;
    const message = oauthCallbackFailureMessage(reason);
    if (item) {
      setSheetError(message);
      setSelected(
        {
          id: item.id,
          registry: false,
          snapshotFallback: false,
          snapshot: item,
        },
        true,
      );
    } else {
      setCallbackNotice(message);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, items, setQuery, setSheetError, setCallbackNotice]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (
      params.get("google_drive") === "error" &&
      params.get("reason") === "google_drive_native_retired"
    ) {
      setCallbackNotice(
        "The previous Google Drive connected tool is retired. Connect Google Drive MCP and use an automation for recurring work. Your imported documents and history are kept.",
      );
      clearReturnParams();
    }
  }, [clearReturnParams, setCallbackNotice]);

  const driveReturnHandled = useRef(false);
  useEffect(() => {
    if (driveReturnHandled.current || loading) return;
    const params = new URLSearchParams(window.location.search);
    const nonce = params.get(DRIVE_CONNECT_RETURN_PARAM);
    if (!nonce) return;
    driveReturnHandled.current = true;
    let active = true;
    void resolveDriveConnectReturn({ client, workspaceId, nonce, storage: window.sessionStorage })
      .then(async ({ itemId, connectionId }) => {
        if (!active) return;
        const catalog = await client.listCapabilities(workspaceId);
        if (!active) return;
        const item = catalog.items.find((candidate) => candidate.id === itemId);
        if ((item?.mcpUrl ?? item?.endpointUrl) !== DRIVE_MCP_URL)
          throw new Error("The Google Drive connector changed. Open Drive to finish setup.");
        const finished = await resumeOAuthConnect(
          itemId,
          connectionId,
          "drivemcp.googleapis.com",
          "personal",
        );
        if (!active || !finished) return;
        completeDriveConnectReturn(workspaceId, nonce, window.sessionStorage);
        const url = new URL(window.location.href);
        if (url.searchParams.get(DRIVE_CONNECT_RETURN_PARAM) === nonce) {
          url.searchParams.delete(DRIVE_CONNECT_RETURN_PARAM);
          window.history.replaceState(window.history.state, "", url.toString());
        }
      })
      .catch((error: unknown) => {
        if (!active) return;
        const message = userErrorText(
          error,
          "Google Drive setup could not be checked. Reload to try again.",
        );
        setCallbackNotice(message);
        toast.error("Google Drive setup needs attention", { description: message });
      });
    return () => {
      active = false;
      driveReturnHandled.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, client, workspaceId, setCallbackNotice]);

  // Resume an OAuth round-trip. The callback lands back on this path with
  // ?integration_oauth=success|error; we read it once, strip it from the URL,
  // and either auto-enable with the fresh connection or reopen the sheet with a
  // human error + retry. Runs after the catalog loads so the item is resolvable.
  // Keyed by the search it read: the desktop app can bring a later outcome to
  // this page while it is open, without a reload.
  const oauthHandled = useRef<string | null>(null);
  useEffect(() => {
    if (loading) return;
    const search = window.location.search;
    if (oauthHandled.current === search) return;
    const params = new URLSearchParams(search);
    const outcome = params.get("integration_oauth");
    if (!outcome) return;
    // Provider-definition API integrations have their own immutable preview/install
    // continuation. Leave those callback parameters intact for the control
    // center instead of treating them as a legacy MCP catalog connection.
    if (params.has("api_integration_definition")) return;
    oauthHandled.current = search;

    const itemId = params.get("connect_item");
    // Strip the OAuth params so a refresh doesn't reprocess them.
    clearReturnParams();

    const connectionId = params.get("connectionId");
    if (outcome === "success" && connectionId && desktopConnectAlreadyFinished(connectionId)) {
      // The app finished this connection while the browser was still open.
      void refresh();
      return;
    }
    if (outcome === "success" && connectionId) {
      // The hand-back arrived first: finish here, and stop watching for it.
      rememberDesktopConnectFinished(connectionId);
      setDesktopWatch(null);
    }
    if (outcome === "success") {
      const { directReturnTo: backTo } = catalogNavigation(params);
      void resumeOAuthConnect(
        itemId,
        connectionId,
        params.get("providerDomain"),
        oauthConnectionOwnership(params.get("ownership")),
        oauthServerFinish(params.get("capability")),
      ).then((finished) => {
        if (finished && backTo) void navigate({ href: backTo.path });
      });
    } else {
      const reason = params.get("reason");
      const message = mcpOAuthCallbackFailureMessage(params.get("stage"), reason);
      const item = itemId ? (items.find((candidate) => candidate.id === itemId) ?? null) : null;
      if (item) {
        setSheetError(message);
        setSelected(
          {
            id: item.id,
            registry: false,
            snapshotFallback: false,
            snapshot: item,
          },
          true,
        );
      } else {
        setCallbackNotice(message);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, items, setQuery, searchStr, setSheetError, setCallbackNotice]);

  // An agent recommendation deep-links to the same human-reviewed setup sheet
  // as a marketplace click. Loading the live catalog again prevents an old
  // session event from authorizing a removed or changed entry.
  const suggestionHandled = useRef(false);
  useEffect(() => {
    if (suggestionHandled.current || loading) return;
    const params = new URLSearchParams(window.location.search);
    const capabilityId = params.get("suggested_capability");
    if (!capabilityId) return;
    suggestionHandled.current = true;
    clearReturnParams();
    const item = items.find((candidate) => candidate.id === capabilityId);
    if (item) {
      setSelected(
        {
          id: item.id,
          registry: false,
          snapshotFallback: false,
          snapshot: item,
        },
        true,
      );
    } else {
      clearReturnParams(capabilityId.replace(/^[^:]+:/, ""));
      toast.error("That recommended capability is no longer available");
    }
  }, [loading, items, setQuery, setSelected, clearReturnParams]);

  // Deep-link from an in-session reconnect card for an api-key connection:
  // ?reconnect_domain=<domain> opens the connect sheet for the enabled item on
  // that provider so the credential can be re-entered. Runs after the catalog
  // loads (it resolves the item by connectionRef domain); a miss just seeds the
  // search so the user can find it. Stripped from the URL after one read.
  const reconnectHandled = useRef(false);
  useEffect(() => {
    if (reconnectHandled.current || loading) return;
    const params = new URLSearchParams(window.location.search);
    const domain = params.get("reconnect_domain");
    if (!domain) return;
    reconnectHandled.current = true;
    clearReturnParams();
    const item = items.find(
      (candidate) =>
        candidate.enabled &&
        candidate.connectionRef &&
        sameConnectorProviderDomain(candidate.connectionRef.providerDomain, domain),
    );
    if (item) {
      setSelected(
        {
          id: item.id,
          registry: false,
          snapshotFallback: false,
          snapshot: item,
        },
        true,
      );
    } else {
      clearReturnParams(domain);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, items, setQuery]);

  async function resumeOAuthConnect(
    itemId: string | null,
    connectionId: string | null,
    providerDomain: string | null,
    ownership: ConnectionOwnership | null,
    // What the sign-in callback already did with the capability. The callback
    // turns it on itself, so this page usually only shows the result.
    serverFinish: "enabled" | "on" | null = null,
  ) {
    setBusyId(itemId ?? "oauth-return");
    // Hoisted above the try so the catch can reopen the sheet from the freshly
    // fetched rows (falling back to closure items only if the fetch itself failed).
    let freshItems: CapabilityCatalogItem[] | null = null;
    try {
      // Resolve the item from a FRESH catalog fetch: a registry item persisted
      // moments before the redirect won't be in the pre-redirect snapshot.
      const [catalog, conns] = await fetchOAuthReturnRows(client, workspaceId, fetchConnections);
      freshItems = catalog.items;
      setItems(catalog.items);
      const item =
        (itemId ? catalog.items.find((candidate) => candidate.id === itemId) : undefined) ?? null;
      const action = oauthResumeAction(item, connectionId);

      if (action === "missing") {
        // Connection was created but the catalog row is gone - never leave the
        // success half-handled silently; say plainly it wasn't enabled.
        toast.success(
          "Connected - but this connected tool is no longer in the catalog, so it wasn't enabled.",
        );
        return false;
      }
      if (action === "no_connection") {
        toast.success(`Connected ${item!.name}. Open it to finish enabling.`);
        return false;
      }
      if (action === "reconnect") {
        // Already enabled: the exact pinned row was refreshed in place, or a
        // personal account (refreshed or newly added) joined the generic binding,
        // or the sign-in callback turned it on.
        onRuntimeChanged();
        catalogConnectionAccounts.onRetry();
        toast.success(
          serverFinish === "enabled" && !items.find((candidate) => candidate.id === itemId)?.enabled
            ? `Connected and enabled ${item!.name}`
            : item!.connectionRef?.connectionId === connectionId && serverFinish !== "enabled"
              ? `Reconnected ${item!.name}`
              : `Connected ${item!.name}`,
        );
        return true;
      }

      // Build the enable connectionRef from the redirect's own authoritative
      // values - the callback carries the canonical providerDomain alongside the
      // connectionId - so enabling never depends on listConnections succeeding
      // (a transient failure or a grant without connections:read would otherwise
      // leave the connection created but the capability un-enabled). Fall back to
      // the fetched row only for an older callback that omitted providerDomain.
      const refDomain =
        providerDomain ??
        conns?.find((candidate) => candidate.id === connectionId)?.providerDomain ??
        null;
      if (!refDomain) {
        toast.success(`Connected ${item!.name}. Open it to finish enabling.`);
        return false;
      }
      const returnedConnection = conns?.find((candidate) => candidate.id === connectionId) ?? null;
      const resolvedOwnership =
        ownership ?? (returnedConnection?.subjectId === null ? "workspace" : "personal");
      await client.enableCapability(workspaceId, item!.id, {
        connectionRef: oauthConnectionRef(
          resolvedOwnership,
          connectionId!,
          refDomain,
          catalogConnectionAccountSelection(item!),
        ),
      });
      await refresh();
      onRuntimeChanged();
      // An already-enabled item reached here only because its old connection row
      // was gone and OAuth minted a new one - that's a reconnect, not a first enable.
      catalogConnectionAccounts.onRetry();
      toast.success(
        !item!.enabled
          ? `Connected and enabled ${item!.name}`
          : item!.connectionRef?.accountSelection === "all_eligible"
            ? `Connected ${item!.name}`
            : `Reconnected ${item!.name}`,
      );
      return true;
    } catch (error) {
      // The sign-in callback may have turned it on at the same moment (the
      // desktop app sees the new account as soon as it is saved). If it is on
      // with this account now, setup is done.
      if (itemId && connectionId) {
        const settled = await client.listCapabilities(workspaceId).catch(() => null);
        const now = settled?.items.find((candidate) => candidate.id === itemId) ?? null;
        if (settled && now && oauthResumeAction(now, connectionId) === "reconnect") {
          setItems(settled.items);
          onRuntimeChanged();
          catalogConnectionAccounts.onRetry();
          toast.success(`Connected ${now.name}`);
          return true;
        }
      }
      const copy = capabilityErrorToast(error, "Couldn't finish connecting");
      setSheetError(copy.description);
      // Reopen the sheet on the item so the failure has a Retry, when resolvable.
      const item = itemId
        ? ((freshItems ?? items).find((candidate) => candidate.id === itemId) ?? null)
        : null;
      if (item)
        setSelected(
          {
            id: item.id,
            registry: false,
            snapshotFallback: false,
            snapshot: item,
          },
          true,
        );
      toast.error(copy.title, { description: copy.description });
      return false;
    } finally {
      setBusyId(null);
    }
  }

  // In the desktop app a connection's sign-in finishes in the person's
  // browser. Watch for the new connection and finish here as soon as it
  // appears, instead of waiting for the browser to hand the person back.
  const [desktopWatch, setDesktopWatch] = useState<DesktopConnectWatch | null>(null);
  const resumeFromWatch = useRef(resumeOAuthConnect);
  resumeFromWatch.current = resumeOAuthConnect;
  useEffect(() => {
    if (!desktopWatch) return;
    let stopped = false;
    let checking = false;
    const check = async () => {
      if (stopped || checking) return;
      if (Date.now() > desktopWatch.until) {
        stopped = true;
        setDesktopWatch(null);
        return;
      }
      checking = true;
      try {
        const finished = finishedDesktopConnection(
          desktopWatch,
          await client.listConnections(workspaceId),
          (id) => desktopConnectAlreadyFinished(id),
        );
        if (!finished || stopped) return;
        stopped = true;
        setDesktopWatch(null);
        rememberDesktopConnectFinished(finished.id);
        await resumeFromWatch.current(
          desktopWatch.itemId,
          finished.id,
          finished.providerDomain,
          desktopWatch.ownership,
        );
      } catch {
        // Read again on the next tick.
      } finally {
        checking = false;
      }
    };
    const timer = window.setInterval(() => void check(), DESKTOP_CONNECT_POLL_MS);
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [desktopWatch, client, workspaceId]);

  return { setDesktopWatch };
}
