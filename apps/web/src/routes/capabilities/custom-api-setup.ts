import {
  CUSTOM_API_NO_RENEWAL_TEXT,
  CUSTOM_API_SIGN_IN_CHANNEL,
  CUSTOM_API_SIGN_IN_RESULT_PARAMS,
  type CustomApiSignInResult,
  connectionOwnership,
  customApiAuthenticationMayBeRequired,
  customApiConnectionRequest,
  customApiInstallValidationError,
  customApiOAuthFailureMessage,
  customApiPreviewActions,
  customApiPreviewConnection,
  customApiPreviewStartActions,
  customApiProviderDomain,
  customApiSignInRenewal,
  customApiSignInResultFor,
  customApiSignInResultFromSearch,
  customApiSignInReturnPath,
  customApiSignInWindowName,
  customApiSourceFromDraft,
  isCustomApiOAuthConnection,
  previewForCustomApiAttempt,
  runCustomApiSignInAttempt,
  withSavedCustomApiOAuthApp,
  withoutCustomApiOAuthApp,
} from "@/components/capabilities/custom-api-flow";
import { organizationApiKeyNoun } from "@/components/capabilities/organization-api-key-dialog";
import {
  type IntegrationConnectTracker,
  beginIntegrationConnect,
  integrationConnectErrorOutcome,
} from "@opengeni/react/app/lib/integration-connect-analytics";
import type {
  ApiIntegrationInstallationSummary,
  ConnectionMetadata,
  CreateConnectionRequest,
  CustomApiOAuthApp,
  ListCustomApiOAuthAppsResponse,
  SaveCustomApiOAuthAppRequest,
} from "@opengeni/react/app/types";
import { userErrorText } from "@opengeni/react/ui/api-error";
import {
  deleteCustomApiOAuthApp as deleteCustomApiOAuthAppRequest,
  listCustomApiOAuthApps,
  saveCustomApiOAuthApp as saveCustomApiOAuthAppRequest,
  startCustomApiOAuth,
} from "@opengeni/sdk/custom-api-oauth";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { openedBySameOrigin } from "./oauth-return";
import type { CapabilitiesCatalogState, CapabilitiesDialogs } from "./page-state";

/** Adding, signing in to, editing and removing an API integration. */
export function useCustomApiSetup({
  workspaceCatalog,
  dialogs,
  workspaceId,
}: {
  workspaceCatalog: CapabilitiesCatalogState;
  dialogs: CapabilitiesDialogs;
  workspaceId: string;
}) {
  const { client, onRuntimeChanged, connections, refresh } = workspaceCatalog;
  const {
    customApi,
    dispatchCustomApi,
    setCustomApiBusyKey,
    setCustomApiOAuthApps,
    setCustomApiSigningIn,
    setCustomApiSavingApp,
    customApiSignInAbort,
    customApiOAuthAppsReads,
    ownKeyFor,
    setOwnKeyFor,
    customApiRemoveTarget,
    setCustomApiRemoveTarget,
  } = dialogs;

  // --- Custom (workspace-defined) API connectors ------------------------------
  // The creation wizard (paste a spec, preview, pick tools, authenticate,
  // create) stays its own multi-phase flow; an already-installed instance
  // renders as an ordinary row in the Connectors section via CustomApiSection.

  function openCustomApi() {
    if (
      customApi.draft.url.trim() ||
      customApi.preview ||
      customApi.error ||
      customApi.editingInstance
    ) {
      dispatchCustomApi({ type: "open" });
      return;
    }
    dispatchCustomApi({ type: "new" });
  }

  function editCustomApi(
    instance: ApiIntegrationInstallationSummary,
    intent: "update" | "reconnect",
  ) {
    const connection = instance.connectionId
      ? ((connections ?? []).find((candidate) => candidate.id === instance.connectionId) ?? null)
      : null;
    dispatchCustomApi({ type: "edit", intent, instance, connection });
  }

  /**
   * Reads the API. `adopt` is for a sign-in's Connection, which joins the
   * wizard only once this preview settles (see `customApiPreviewActions`).
   */
  async function previewCustomApi(
    connection = customApiPreviewConnection(customApi),
    signal?: AbortSignal,
    adopt = false,
  ) {
    let source;
    try {
      source = customApiSourceFromDraft(customApi.draft);
    } catch (error) {
      dispatchCustomApi({
        type: "preview_error",
        message: userErrorText(error),
        authenticationMayBeRequired: false,
      });
      return;
    }
    for (const action of customApiPreviewStartActions(adopt)) dispatchCustomApi(action);
    // A sign-in attempt's preview can return after the wizard was closed and
    // another setup started: it then leaves the wizard alone.
    const read = await previewForCustomApiAttempt({
      signal,
      read: () =>
        client.previewApiIntegration(workspaceId, {
          source,
          // The Connection's own ownership, which a renewal keeps whatever the draft says.
          ...(connection
            ? { connectionId: connection.id, ownership: connectionOwnership(connection) }
            : {}),
        }),
    });
    for (const action of customApiPreviewActions(read, {
      connection,
      adopt,
      previewError: (error) => ({
        type: "preview_error",
        message: `Couldn't read this API. ${userErrorText(error)}`,
        authenticationMayBeRequired: customApiAuthenticationMayBeRequired(source, error),
      }),
    })) {
      dispatchCustomApi(action);
    }
  }

  // Consent-gated connect journey for a custom API: started when the person
  // submits credentials (or installs a keyless API), finished by the install.
  const customApiJourney = useRef<IntegrationConnectTracker | null>(null);
  const startCustomApiJourney = () => {
    customApiJourney.current?.finish("abandoned");
    customApiJourney.current = beginIntegrationConnect("other", "custom");
  };

  async function authenticateCustomApi() {
    startCustomApiJourney();
    let connection: ConnectionMetadata;
    dispatchCustomApi({ type: "phase", phase: "creating_connection", error: null });
    try {
      if (customApi.draft.connectionMode === "existing") {
        const selectedConnection = (connections ?? []).find(
          (candidate) => candidate.id === customApi.draft.existingConnectionId,
        );
        if (!selectedConnection) throw new Error("Choose a compatible existing Connection.");
        connection = selectedConnection;
      } else {
        const providerDomain =
          customApi.preview?.providerDomain ?? customApiProviderDomain(customApi.draft);
        connection = await client.createConnection(
          workspaceId,
          customApiConnectionRequest({
            preview: customApi.preview,
            draft: customApi.draft,
            providerDomain,
          }),
        );
        await refresh();
      }
      dispatchCustomApi({ type: "connection", connection });
      await previewCustomApi(connection);
    } catch (error) {
      customApiJourney.current?.finish(integrationConnectErrorOutcome(error));
      customApiJourney.current = null;
      dispatchCustomApi({
        type: "phase",
        phase: "auth",
        error: `Couldn't connect your account. ${userErrorText(error)}`,
      });
    }
  }

  async function installCustomApi() {
    const validationError = customApiInstallValidationError(customApi);
    if (validationError) {
      dispatchCustomApi({ type: "phase", phase: "review", error: validationError });
      return;
    }
    const preview = customApi.preview!;
    const source = preview.source;
    if (source.kind === "openapi_document") {
      // The web flow only previews URL sources; an inline document must be
      // resent in full on install, which this echo intentionally omits.
      dispatchCustomApi({
        type: "phase",
        phase: "review",
        error: "Inline API documents are installed through the API.",
      });
      return;
    }
    dispatchCustomApi({ type: "phase", phase: "installing", error: null });
    const editing = customApi.editingInstance;
    if (!customApiJourney.current && !editing) startCustomApiJourney();
    try {
      await client.installApiIntegration(workspaceId, {
        source,
        expectedRevisionId: preview.revisionId,
        expectedContentSha256: preview.contentSha256,
        ...(customApi.connection && preview.auth.kind !== "none"
          ? {
              connectionId: customApi.connection.id,
              // The Connection's own ownership, as Preview sends it.
              ownership: connectionOwnership(customApi.connection),
            }
          : {}),
        instanceKey: editing?.instanceKey ?? `custom-${crypto.randomUUID()}`,
        displayName: customApi.draft.displayName.trim(),
        ...(editing ? { expectedInstanceVersion: editing.instanceVersion } : {}),
        allowedTools: customApi.selectedTools,
      });
      await refresh();
      onRuntimeChanged();
      toast.success(`${customApi.draft.displayName.trim()} ${editing ? "updated" : "installed"}`, {
        description: `${customApi.selectedTools.length} tools are available through this exact instance.`,
      });
      customApiJourney.current?.finish("connected");
      customApiJourney.current = null;
      dispatchCustomApi({ type: "reset" });
    } catch (error) {
      customApiJourney.current?.finish(integrationConnectErrorOutcome(error));
      customApiJourney.current = null;
      dispatchCustomApi({
        type: "phase",
        phase: "review",
        error: `Couldn't ${editing ? "update" : "install"} this API. ${userErrorText(error)}`,
      });
    }
  }

  function customApiBack() {
    if (customApi.phase === "review" && customApi.preview?.auth.kind !== "none") {
      dispatchCustomApi({ type: "phase", phase: "auth", error: null });
      return;
    }
    dispatchCustomApi({ type: "phase", phase: "source", error: null });
  }

  // Another workspace starts from no list and discards reads still in flight.
  useEffect(() => {
    customApiOAuthAppsReads.current.changeWorkspace();
    setCustomApiOAuthApps(null);
  }, [client, workspaceId, customApiOAuthAppsReads, setCustomApiOAuthApps]);

  // The sign-in apps load when the wizard opens, so the authentication step can
  // offer "Sign in" for an API whose provider has one.
  useEffect(() => {
    if (!customApi.open) return;
    let cancelled = false;
    const reads = customApiOAuthAppsReads.current;
    const ticket = reads.startRead();
    void listCustomApiOAuthApps(client, workspaceId).then(
      (response) => {
        if (!cancelled && reads.isCurrent(ticket)) setCustomApiOAuthApps(response);
      },
      () => {
        if (!cancelled && reads.isCurrent(ticket)) setCustomApiOAuthApps(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, workspaceId, customApi.open, customApiOAuthAppsReads, setCustomApiOAuthApps]);

  // Closing the wizard stops waiting for a sign-in that never finished.
  useEffect(() => {
    if (customApi.open) return;
    customApiSignInAbort.current?.abort();
    customApiSignInAbort.current = null;
    setCustomApiSigningIn(false);
  }, [customApi.open, customApiSignInAbort, setCustomApiSigningIn]);

  // The sign-in window comes back to this page with `custom_api_oauth` set.
  // It reports the result of its own attempt on a same-origin channel (which
  // works even when the identity provider's cross-origin isolation severed it
  // from the page that opened it), then closes itself when it can. Opened any
  // other way, it says what happened and cleans the address.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const outcome = params.get("custom_api_oauth");
    if (!outcome) return;
    const result = customApiSignInResultFromSearch(window.location.search);
    if (result && typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(CUSTOM_API_SIGN_IN_CHANNEL);
      channel.postMessage(result);
      channel.close();
    }
    if (openedBySameOrigin()) {
      window.close();
      return;
    }
    const reason = params.get("reason");
    const cleaned = new URL(window.location.href);
    for (const key of CUSTOM_API_SIGN_IN_RESULT_PARAMS) cleaned.searchParams.delete(key);
    window.history.replaceState(null, "", `${cleaned.pathname}${cleaned.search}${cleaned.hash}`);
    if (outcome === "success") {
      toast.success("Signed in", {
        description: `The account is connected.${
          params.get("renewal") === "unavailable" ? ` ${CUSTOM_API_NO_RENEWAL_TEXT}` : ""
        } Close this window and finish setup in the other.`,
      });
    } else {
      toast.error("Sign-in didn't finish", { description: customApiOAuthFailureMessage(reason) });
    }
  }, []);

  async function saveCustomApiOAuthApp(
    providerDomain: string,
    request: SaveCustomApiOAuthAppRequest,
  ): Promise<boolean> {
    setCustomApiSavingApp(true);
    const workspace = customApiOAuthAppsReads.current.writeScope();
    let saved: CustomApiOAuthApp;
    try {
      saved = await saveCustomApiOAuthAppRequest(client, workspaceId, providerDomain, request);
    } catch (error) {
      toast.error("Couldn't save the sign-in app", { description: userErrorText(error) });
      return false;
    } finally {
      setCustomApiSavingApp(false);
    }
    toast.success(`Sign-in set up for ${providerDomain}`);
    applyCustomApiOAuthAppWrite(workspace, (current) => withSavedCustomApiOAuthApp(current, saved));
    return true;
  }

  async function deleteCustomApiOAuthApp(app: CustomApiOAuthApp): Promise<boolean> {
    setCustomApiSavingApp(true);
    const workspace = customApiOAuthAppsReads.current.writeScope();
    try {
      await deleteCustomApiOAuthAppRequest(client, workspaceId, app.providerDomain, app.version);
    } catch (error) {
      toast.error("Couldn't remove the sign-in app", { description: userErrorText(error) });
      return false;
    } finally {
      setCustomApiSavingApp(false);
    }
    applyCustomApiOAuthAppWrite(workspace, (current) =>
      withoutCustomApiOAuthApp(current, app.providerDomain),
    );
    toast.success(`Sign-in removed for ${app.providerDomain}`, {
      description:
        "Connected accounts stop renewing their access; members sign in again once sign-in is set up.",
    });
    return true;
  }

  // A successful save or removal is authoritative: it makes every earlier read
  // stale and updates the list itself. The reload afterwards only picks up
  // other changes, so its failure keeps the list as it is.
  function applyCustomApiOAuthAppWrite(
    workspace: number,
    apply: (
      current: ListCustomApiOAuthAppsResponse | null,
    ) => ListCustomApiOAuthAppsResponse | null,
  ) {
    const reads = customApiOAuthAppsReads.current;
    const ticket = reads.writeSucceeded(workspace);
    if (!ticket) return;
    setCustomApiOAuthApps(apply);
    void listCustomApiOAuthApps(client, workspaceId).then(
      (response) => {
        if (reads.isCurrent(ticket)) setCustomApiOAuthApps(response);
      },
      () => {},
    );
  }

  /**
   * Signs in to a custom API in a separate window, then picks up the
   * Connection that exact attempt created: the wizard keeps its preview and
   * tool choices. The window reports its attempt's result on a same-origin
   * channel; a sibling sign-in (another member, another tab) never counts, and
   * a closed-looking window is not a result, since cross-origin isolation can
   * make it look closed while consent is still open. Waiting ends with the
   * result, the person's Cancel, or after ten minutes. The window is opened
   * before any await so a pop-up blocker allows it. Each attempt has its own
   * window, and an attempt that was cancelled or replaced touches neither the
   * new attempt's window nor the wizard (`runCustomApiSignInAttempt`).
   */
  function signInCustomApi(providerDomain: string) {
    // Reconnect renews the exact Connection the install uses, keeping its ownership.
    const renewing = customApiSignInRenewal(customApi, connections, providerDomain);
    const ownership = renewing ? connectionOwnership(renewing) : customApi.draft.ownership;
    const attempt = crypto.randomUUID();
    const popup = window.open(
      "about:blank",
      customApiSignInWindowName(attempt),
      "popup,width=520,height=720",
    );
    if (!popup) {
      dispatchCustomApi({
        type: "phase",
        phase: "auth",
        error: "Allow pop-ups for this site to sign in, then try again.",
      });
      return;
    }
    if (typeof BroadcastChannel === "undefined") {
      popup.close();
      dispatchCustomApi({
        type: "phase",
        phase: "auth",
        error: "This browser can't finish a sign-in here. Paste a token instead.",
      });
      return;
    }
    customApiSignInAbort.current?.abort();
    const abort = new AbortController();
    customApiSignInAbort.current = abort;
    // Listen before the window can report, so no result is missed.
    const channel = new BroadcastChannel(CUSTOM_API_SIGN_IN_CHANNEL);
    const result = new Promise<CustomApiSignInResult | null>((resolve) => {
      const timeout = setTimeout(() => resolve(null), 10 * 60_000);
      const done = (value: CustomApiSignInResult | null) => {
        clearTimeout(timeout);
        resolve(value);
      };
      channel.onmessage = (event: MessageEvent) => {
        const reported = customApiSignInResultFor(event.data, attempt);
        if (reported) done(reported);
      };
      abort.signal.addEventListener("abort", () => done(null), { once: true });
    });
    startCustomApiJourney();
    setCustomApiSigningIn(true);
    dispatchCustomApi({ type: "phase", phase: "auth", error: null });
    void runCustomApiSignInAttempt({
      signal: abort.signal,
      popup,
      start: () =>
        startCustomApiOAuth(client, workspaceId, {
          providerDomain,
          ...(renewing ? { connectionId: renewing.id } : { ownership }),
          returnPath: customApiSignInReturnPath(window.location, attempt),
        }),
      result,
      // Exactly the Connection this attempt created, and still the sign-in asked for.
      findConnection: async (connectionId) =>
        (await client.listConnections(workspaceId)).find(
          (candidate) =>
            candidate.id === connectionId &&
            (!renewing || candidate.id === renewing.id) &&
            isCustomApiOAuthConnection(candidate, providerDomain, ownership),
        ) ?? null,
    })
      .then(async (outcome) => {
        if (outcome.kind === "superseded" || abort.signal.aborted) return;
        if (outcome.kind === "failed") {
          customApiJourney.current?.finish("abandoned");
          customApiJourney.current = null;
          dispatchCustomApi({
            type: "phase",
            phase: "auth",
            error: outcome.result
              ? `Sign-in didn't finish. ${customApiOAuthFailureMessage(outcome.result.reason)}`
              : "Sign-in didn't finish. Try again, or paste a token instead.",
          });
          return;
        }
        await refresh();
        if (abort.signal.aborted) return;
        if (outcome.renewalUnavailable) {
          toast.warning("Signed in without renewal", { description: CUSTOM_API_NO_RENEWAL_TEXT });
        }
        // Kept to this attempt until its preview settles, so Cancel meanwhile
        // leaves the fallback draft (a pasted token and its ownership) intact.
        await previewCustomApi(outcome.connection, abort.signal, true);
      })
      .catch((error) => {
        if (abort.signal.aborted) return;
        customApiJourney.current?.finish(integrationConnectErrorOutcome(error));
        customApiJourney.current = null;
        dispatchCustomApi({
          type: "phase",
          phase: "auth",
          error: `Couldn't sign in. ${userErrorText(error)}`,
        });
      })
      .finally(() => {
        channel.close();
        // A cancelled or replaced attempt leaves the waiting state to whoever
        // replaced it (Cancel and closing the wizard clear it themselves).
        if (customApiSignInAbort.current !== abort) return;
        customApiSignInAbort.current = null;
        setCustomApiSigningIn(false);
      });
  }

  /** Stop waiting for a sign-in the person gave up on. */
  function cancelCustomApiSignIn() {
    const abort = customApiSignInAbort.current;
    if (!abort) return;
    customApiSignInAbort.current = null;
    abort.abort();
    customApiJourney.current?.finish("abandoned");
    customApiJourney.current = null;
    setCustomApiSigningIn(false);
    dispatchCustomApi({ type: "phase", phase: "auth", error: null });
  }

  function toggleCustomApiTool(toolId: string, toolSelected: boolean) {
    const next = toolSelected
      ? [...new Set([...customApi.selectedTools, toolId])]
      : customApi.selectedTools.filter((candidate) => candidate !== toolId);
    dispatchCustomApi({ type: "tools", selectedTools: next });
  }

  async function previewRemoveCustomApi(instance: ApiIntegrationInstallationSummary) {
    setCustomApiBusyKey(instance.instanceKey);
    try {
      const preview = await client.previewApiIntegrationUninstall(
        workspaceId,
        instance.capabilityId,
        instance.instanceKey,
      );
      setCustomApiRemoveTarget({ instance, removesDefinition: preview.removesDefinition });
    } catch (error) {
      toast.error("Couldn't inspect removal impact", {
        description: userErrorText(error),
      });
    } finally {
      setCustomApiBusyKey(null);
    }
  }

  // An organization's API is managed in its settings; a workspace manager
  // only turns it off here or back on.
  async function setOrganizationApiHere(
    instance: ApiIntegrationInstallationSummary,
    enabledHere: boolean,
  ) {
    setCustomApiBusyKey(instance.instanceKey);
    try {
      await client.setOrganizationApiIntegrationHere(workspaceId, instance.capabilityId, {
        enabledHere,
      });
      await refresh();
      onRuntimeChanged();
      toast.success(
        enabledHere ? `${instance.displayName} is on here` : `${instance.displayName} is off here`,
        {
          description: enabledHere
            ? "Chats in this workspace can use it again."
            : "Chats in this workspace stop using it. Your organization's other workspaces keep it.",
        },
      );
    } catch (error) {
      toast.error("Couldn't change it", { description: userErrorText(error) });
    } finally {
      setCustomApiBusyKey(null);
    }
  }

  async function addOrganizationApiKey(connectionRequest: CreateConnectionRequest) {
    if (!ownKeyFor) return;
    const instance = ownKeyFor;
    await client.createConnection(workspaceId, connectionRequest);
    await refresh();
    onRuntimeChanged();
    setOwnKeyFor(null);
    toast.success(`Your ${organizationApiKeyNoun(instance)} for ${instance.displayName} is added`, {
      description: "Only you can use it.",
    });
  }

  async function removeCustomApiInstance(): Promise<boolean> {
    if (!customApiRemoveTarget) return false;
    const { instance } = customApiRemoveTarget;
    setCustomApiBusyKey(instance.instanceKey);
    try {
      await client.uninstallApiIntegration(
        workspaceId,
        instance.capabilityId,
        instance.instanceKey,
        {
          expectedInstallationVersion: instance.installationVersion,
          expectedInstanceVersion: instance.instanceVersion,
        },
      );
      setCustomApiRemoveTarget(null);
      await refresh();
      onRuntimeChanged();
      toast.success(`${instance.displayName} removed`, {
        description: "Its Connection was retained and can be reused or disconnected separately.",
      });
      return true;
    } catch (error) {
      toast.error("Couldn't remove this instance", {
        description: userErrorText(error),
      });
      return false;
    } finally {
      setCustomApiBusyKey(null);
    }
  }

  return {
    openCustomApi,
    editCustomApi,
    previewCustomApi,
    authenticateCustomApi,
    installCustomApi,
    customApiBack,
    saveCustomApiOAuthApp,
    deleteCustomApiOAuthApp,
    signInCustomApi,
    cancelCustomApiSignIn,
    toggleCustomApiTool,
    previewRemoveCustomApi,
    setOrganizationApiHere,
    addOrganizationApiKey,
    removeCustomApiInstance,
  };
}

export type CustomApiSetup = ReturnType<typeof useCustomApiSetup>;
