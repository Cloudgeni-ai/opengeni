import type { UpdateSessionToolPolicyRequest } from "@opengeni/sdk";
import { Suspense, useCallback, useEffect, useRef } from "react";
import type { AuthNeededItem } from "../../../session";
import { sessionAuthRecommendation } from "../../../session-auth-recommendation";
import { userErrorText } from "../../../ui/api-error";
import type { AppContextValue } from "../../app-context";
import type { SessionToolSelection } from "../../components/pickers";
import {
  connectorSelectionUpdate,
  sessionConnectorPolicyIsCustomized,
} from "../../lib/composer-connectors";
import { EMPTY_COMPOSER_LAUNCH, composerLaunchSearchKey } from "../../lib/composer-launch";
import { t } from "../../lib/console-text";
import { sessionPolicyPickerIds } from "../../lib/session-tools";
import { toast } from "../../lib/toast";
import { SessionCapabilityCard } from "./lazy-parts";
import type { SessionChatPaneProps } from "./pane-search";
import type { PaneTools } from "./pane-tools";

/** Connection cards, launch options from the link and saving the chosen tools. */
export function usePaneLaunch({
  tools,
  props,
  context,
}: {
  tools: PaneTools;
  props: SessionChatPaneProps;
  context: AppContextValue;
}) {
  const {
    selectableToolIds,
    durableToolSelection,
    setDurableToolSelection,
    durableToolsSnapshot,
    setDurableToolsSnapshot,
    durableToolsSaveInFlight,
    setDurableToolsHydrated,
    durableToolsSessionId,
    durableToolsSaving,
    setDurableToolsSaving,
    setDurableToolsError,
    connectorCustomizingOverride,
    setConnectorCustomizingOverride,
    readChatSendContext,
    stableSessionResources,
    afterConnectionSetup,
  } = tools;

  const renderAuthNeeded = useCallback(
    (item: AuthNeededItem) => {
      const recommendation = item.setupRequest
        ? item
        : sessionAuthRecommendation(t, item, context.workspaceCapabilityCatalog);
      return recommendation ? (
        <Suspense
          fallback={
            <p role="status" className="text-sm text-og-fg-muted">
              Loading connection card…
            </p>
          }
        >
          <SessionCapabilityCard
            key={`${props.session.id}:${props.session.tenancy?.authorityEpoch}:${item.id}`}
            item={recommendation}
            workspaceId={props.session.workspaceId}
            sessionId={props.session.id}
            visibility={props.session.tenancy?.visibility ?? "workspace"}
            resources={stableSessionResources}
            sendContext={readChatSendContext}
            onConfigured={afterConnectionSetup}
          />
        </Suspense>
      ) : undefined;
    },
    [
      context.workspaceCapabilityCatalog,
      props.session.id,
      props.session.workspaceId,
      props.session.tenancy?.visibility,
      props.session.tenancy?.authorityEpoch,
      stableSessionResources,
      readChatSendContext,
      afterConnectionSetup,
    ],
  );
  const launch = props.launch ?? EMPTY_COMPOSER_LAUNCH;
  const launchModel = launch.model;
  const launchEffort = launch.effort;
  const launchLatency = launch.latency;
  const launchRealtime = launch.realtime;
  const launchKey = composerLaunchSearchKey(launch);
  const appliedLaunchKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (durableToolsSessionId.current !== props.session.id) {
      durableToolsSessionId.current = props.session.id;
      setDurableToolsSnapshot(props.session);
      setDurableToolsHydrated(false);
      setConnectorCustomizingOverride(null);
      return;
    }
    if (!context.workspaceMcpCatalogReady) {
      setDurableToolsHydrated(false);
      return;
    }
    if (durableToolsSaving) return;
    // A PATCH response can be newer than the parent query. Never let stale
    // props restore a connector the user just excluded.
    const snapshot =
      props.session.toolPolicyVersion > durableToolsSnapshot.toolPolicyVersion
        ? props.session
        : durableToolsSnapshot;
    if (snapshot !== durableToolsSnapshot) setDurableToolsSnapshot(snapshot);
    const nextMcpIds = sessionPolicyPickerIds(
      snapshot,
      selectableToolIds,
      context.workspaceDefaultToolIds,
    );
    const nextFirstPartyIds = new Set(snapshot.firstPartyMcpTools);
    setDurableToolSelection((current) =>
      current.mcpServerIds.size === nextMcpIds.size &&
      [...nextMcpIds].every((id) => current.mcpServerIds.has(id)) &&
      current.firstPartyToolIds.size === nextFirstPartyIds.size &&
      [...nextFirstPartyIds].every((id) => current.firstPartyToolIds.has(id))
        ? current
        : { mcpServerIds: nextMcpIds, firstPartyToolIds: nextFirstPartyIds },
    );
    setDurableToolsHydrated(true);
  }, [
    context.workspaceMcpCatalogReady,
    context.workspaceDefaultToolIds,
    selectableToolIds,
    durableToolsSaving,
    durableToolsSnapshot,
    props.session,
    durableToolsSessionId,
    setDurableToolsSnapshot,
    setDurableToolsHydrated,
    setConnectorCustomizingOverride,
    setDurableToolSelection,
  ]);
  const connectorCustomizing =
    connectorCustomizingOverride ?? sessionConnectorPolicyIsCustomized(durableToolsSnapshot);
  const applyDurableToolPolicy = useCallback(
    async (request: UpdateSessionToolPolicyRequest, optimistic?: SessionToolSelection) => {
      if (durableToolsSaveInFlight.current) return;
      durableToolsSaveInFlight.current = true;
      const targetSessionId = props.session.id;
      if (optimistic) setDurableToolSelection(optimistic);
      setDurableToolsSaving(true);
      setDurableToolsError(null);
      try {
        const updated = await context.client.updateSessionToolPolicy(
          props.session.workspaceId,
          targetSessionId,
          request,
        );
        if (durableToolsSessionId.current !== targetSessionId) return;
        setDurableToolSelection({
          mcpServerIds: sessionPolicyPickerIds(
            updated,
            selectableToolIds,
            context.workspaceDefaultToolIds,
          ),
          firstPartyToolIds: new Set(updated.firstPartyMcpTools),
        });
        setDurableToolsSnapshot(updated);
        setConnectorCustomizingOverride((current) => (current === true ? true : null));
      } catch (error) {
        const message = userErrorText(error);
        setDurableToolsError(message);
        toast.error("Couldn't save session tools", { description: message });
        try {
          const refreshed = await context.client.getSession(
            props.session.workspaceId,
            props.session.id,
          );
          if (durableToolsSessionId.current !== targetSessionId) return;
          setDurableToolSelection({
            mcpServerIds: sessionPolicyPickerIds(
              refreshed,
              selectableToolIds,
              context.workspaceDefaultToolIds,
            ),
            firstPartyToolIds: new Set(refreshed.firstPartyMcpTools),
          });
          setDurableToolsSnapshot(refreshed);
          setConnectorCustomizingOverride((current) => (current === true ? true : null));
        } catch {
          if (durableToolsSessionId.current === targetSessionId) {
            setDurableToolSelection({
              mcpServerIds: sessionPolicyPickerIds(
                durableToolsSnapshot,
                selectableToolIds,
                context.workspaceDefaultToolIds,
              ),
              firstPartyToolIds: new Set(durableToolsSnapshot.firstPartyMcpTools),
            });
          }
        }
      } finally {
        durableToolsSaveInFlight.current = false;
        setDurableToolsSaving(false);
      }
    },
    [
      context.client,
      context.workspaceDefaultToolIds,
      durableToolsSnapshot,
      props.session.id,
      props.session.workspaceId,
      selectableToolIds,
      durableToolsSaveInFlight,
      setDurableToolSelection,
      setDurableToolsSaving,
      setDurableToolsError,
      durableToolsSessionId,
      setDurableToolsSnapshot,
      setConnectorCustomizingOverride,
    ],
  );
  const saveDurableToolPolicy = useCallback(
    async (next: SessionToolSelection) => {
      await applyDurableToolPolicy(
        connectorSelectionUpdate(
          durableToolsSnapshot,
          durableToolSelection.mcpServerIds,
          next.mcpServerIds,
          context.workspaceDefaultToolIds,
        ),
        {
          mcpServerIds: new Set(next.mcpServerIds),
          firstPartyToolIds: new Set(next.firstPartyToolIds),
        },
      );
    },
    [
      applyDurableToolPolicy,
      context.workspaceDefaultToolIds,
      durableToolsSnapshot,
      durableToolSelection,
    ],
  );

  return {
    renderAuthNeeded,
    launchModel,
    launchEffort,
    launchLatency,
    launchRealtime,
    launchKey,
    appliedLaunchKeyRef,
    connectorCustomizing,
    applyDurableToolPolicy,
    saveDurableToolPolicy,
  };
}

export type PaneLaunch = ReturnType<typeof usePaneLaunch>;
