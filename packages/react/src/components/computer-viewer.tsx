import type { DesktopStreamCapability } from "@opengeni/sdk";
import type {
  ComputerAction,
  ComputerActionReceipt,
  ComputerFrame,
  InteractionIntervention,
} from "@opengeni/sdk/interaction";
import { CircleAlertIcon, LoaderCircleIcon, RotateCcwIcon } from "lucide-react";
import { type ClipboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useComputerFrameStream } from "../hooks/use-computer-frame-stream";
import { useComputerInputPosture } from "../hooks/use-computer-input-posture";
import {
  computerActionReceiptError,
  isStaleComputerActionResult,
  useComputerSession,
} from "../hooks/use-computer-session";
import { useComputerSessions } from "../hooks/use-computer-sessions";
import { useInteractionInterventions } from "../hooks/use-interaction-interventions";
import { copyTextToClipboard } from "../lib/clipboard";
import { cn } from "../lib/cn";
import { isSourcePlacementChangedError } from "../lib/interaction-errors";
import { useOpenGeniText } from "../messages/runtime";
import {
  countInterventions,
  interventionTitle,
  isAttachedChromeGenerationLoss,
  isAttachedChromeGenerationLossError,
  isLiveComputer,
} from "./computer-viewer/labels";
import { ComputerSemanticPanel, semanticControls } from "./computer-viewer/semantic-fallback";
import { ComputerNotice, ComputerStatusBar } from "./computer-viewer/status-bar";
import { isComputerFrameTarget } from "./computer-viewer/target-picker";
import {
  ComputerLifecyclePanel,
  ComputerToolbar,
  ComputerUnselectedPanel,
} from "./computer-viewer/toolbar";
import type { ComputerSelection, ComputerViewerProps } from "./computer-viewer/types";
import { ComputerViewport, assertExactComputerClipboard } from "./computer-viewer/viewport";
import { DesktopViewer } from "./desktop-viewer";
import { InteractionInterventionBanner } from "./interaction-intervention-banner";

export { computerKey } from "./computer-viewer/canvas";
export type { ComputerViewerNotification, ComputerViewerProps } from "./computer-viewer/types";

/** Full ComputerSession surface: workspace discovery, peer switching, app/window/
 * screen navigation, semantic controls, exact-frame input, and live media. */
export function ComputerViewer({
  sessionId,
  enabled = true,
  className,
  onNotify,
  webSocketFactory,
  renderEmpty,
  requestedComputerSessionId,
  requestedComputerRequestId,
  initialComputerSessionId,
  onComputerSessionIdChange,
  ...override
}: ComputerViewerProps) {
  const t = useOpenGeniText();
  const registry = useComputerSessions({ ...override, sessionId, enabled });
  const createSession = registry.create;
  const refreshRegistry = registry.refresh;
  const liveRelevant = useMemo(
    () => registry.relevantSessions.filter((session) => isLiveComputer(session)),
    [registry.relevantSessions],
  );
  const connectedPlacementLoss = useMemo(
    () =>
      registry.relevantSessions.find(
        (session) =>
          session.lifecycle === "lost" &&
          session.failureCode === "source_placement_changed" &&
          session.placement.kind === "connected_machine",
      ) ?? null,
    [registry.relevantSessions],
  );
  const recentRelevantFailure = useMemo(
    () =>
      liveRelevant.length === 0
        ? (registry.relevantSessions.find(
            (session) =>
              ["failed", "lost"].includes(session.lifecycle) &&
              !(
                session.failureCode === "source_placement_changed" &&
                session.placement.kind === "connected_machine"
              ),
          ) ?? null)
        : null,
    [liveRelevant.length, registry.relevantSessions],
  );
  const liveSessions = useMemo(() => {
    const sessions = registry.sessions.filter((session) => isLiveComputer(session));
    return recentRelevantFailure ? [...sessions, recentRelevantFailure] : sessions;
  }, [recentRelevantFailure, registry.sessions]);
  const relevant = useMemo(
    () =>
      liveRelevant.length > 0 ? liveRelevant : recentRelevantFailure ? [recentRelevantFailure] : [],
    [liveRelevant, recentRelevantFailure],
  );
  const [selection, setSelection] = useState<ComputerSelection>(() =>
    initialComputerSessionId ? { sessionId: initialComputerSessionId, pinned: true } : null,
  );
  const selectComputerSession = useCallback(
    (next: ComputerSelection) => {
      setSelection(next);
      onComputerSessionIdChange?.(next?.sessionId ?? null);
    },
    [onComputerSessionIdChange],
  );
  const interventions = useInteractionInterventions({
    ...override,
    enabled,
    resourceKind: "computer_session",
  });
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<Error | null>(null);
  const [showControls, setShowControls] = useState(false);
  const previousSessionIdRef = useRef(sessionId);
  const handledRequestRef = useRef<string | null>(null);
  const seenInterventionIdsRef = useRef(new Set<string>());
  const createInFlightRef = useRef(false);
  const autoCreateSessionRef = useRef<string | null>(null);
  const emptyCatalogConfirmationRef = useRef<string | null>(null);
  const endedGenerationLossRef = useRef(new Set<string>());
  const recreatedPlacementLossRef = useRef(new Set<string>());
  const [suppressGenericCreate, setSuppressGenericCreate] = useState(false);
  const endStaleComputer = registry.end;
  useEffect(() => {
    if (!enabled) return;
    for (const session of registry.sessions) {
      if (!isAttachedChromeGenerationLoss(session)) continue;
      setSuppressGenericCreate(true);
      if (endedGenerationLossRef.current.has(session.id)) continue;
      endedGenerationLossRef.current.add(session.id);
      void endStaleComputer(session.id).catch(() => {
        endedGenerationLossRef.current.delete(session.id);
      });
    }
  }, [enabled, endStaleComputer, registry.sessions]);

  const notifyError = useCallback(
    (cause: unknown, fallback: string) => {
      if (isStaleComputerActionResult(cause)) return;
      onNotify?.({
        kind: "error",
        message: cause instanceof Error ? cause.message : fallback,
      });
    },
    [onNotify],
  );

  useEffect(() => {
    if (previousSessionIdRef.current === sessionId) return;
    previousSessionIdRef.current = sessionId;
    handledRequestRef.current = null;
    autoCreateSessionRef.current = null;
    emptyCatalogConfirmationRef.current = null;
    recreatedPlacementLossRef.current.clear();
    setSuppressGenericCreate(false);
    setCreateError(null);
    setSelection(
      initialComputerSessionId ? { sessionId: initialComputerSessionId, pinned: true } : null,
    );
  }, [initialComputerSessionId, sessionId]);

  useEffect(() => {
    if (!enabled || registry.loading) return;
    const requested = requestedComputerSessionId
      ? (liveSessions.find((session) => session.id === requestedComputerSessionId) ?? null)
      : null;
    const requestKey = requested
      ? `${requestedComputerRequestId ?? "default"}:${requested.id}`
      : null;
    if (requested && requestKey && handledRequestRef.current !== requestKey) {
      handledRequestRef.current = requestKey;
      selectComputerSession({ sessionId: requested.id, pinned: true });
      return;
    }

    const selectedStillLive = liveSessions.some((session) => session.id === selection?.sessionId);
    // Peer computers remain one click away, but never become the implicit
    // computer for another agent. Otherwise opening a sandbox's Computer tab
    // can silently select—and send input to—a connected user's Mac.
    if (selection?.pinned && selectedStillLive) return;
    const preferred = relevant[0] ?? null;
    if (!preferred) {
      if (selection) selectComputerSession(null);
      return;
    }
    if (!selectedStillLive || !selection?.pinned) {
      if (selection?.sessionId !== preferred.id || selection.pinned) {
        selectComputerSession({ sessionId: preferred.id, pinned: false });
      }
    }
  }, [
    liveSessions,
    enabled,
    registry.loading,
    relevant,
    requestedComputerRequestId,
    requestedComputerSessionId,
    selectComputerSession,
    selection,
  ]);

  const selectedRegistrySession = useMemo(
    () => liveSessions.find((session) => session.id === selection?.sessionId) ?? null,
    [liveSessions, selection?.sessionId],
  );
  const interventionCounts = useMemo(
    () => countInterventions(interventions.interventions),
    [interventions.interventions],
  );
  const selectedInterventions = useMemo(
    () =>
      interventions.interventions.filter(
        (intervention) => intervention.resourceId === selection?.sessionId,
      ),
    [interventions.interventions, selection?.sessionId],
  );
  const controllerReady = selectedRegistrySession?.lifecycle === "active";
  const computer = useComputerSession({
    ...override,
    computerSessionId: selection?.sessionId ?? null,
    enabled: enabled && selection !== null && controllerReady,
  });
  useEffect(() => {
    setShowControls(computer.selectedTarget?.kind === "app");
  }, [sessionId, selection?.sessionId, computer.selectedTarget?.id, computer.selectedTarget?.kind]);
  useEffect(() => {
    if (!isSourcePlacementChangedError(computer.error, "computer_session")) return;
    void refreshRegistry();
  }, [computer.error, refreshRegistry]);
  const act = computer.act;
  const actFromFrame = computer.actFromFrame;
  const refreshComputer = computer.refresh;
  const frames = useComputerFrameStream({
    ...override,
    computerSessionId: selection?.sessionId ?? null,
    targetId: computer.selectedTarget?.id ?? null,
    enabled:
      enabled &&
      selection !== null &&
      controllerReady &&
      computer.selectedTarget !== null &&
      isComputerFrameTarget(computer.selectedTarget),
    stream: {
      format: "jpeg",
      quality: 78,
      maxWidth: 1_920,
      maxHeight: 1_200,
      everyNthFrame: 1,
    },
    ...(webSocketFactory ? { webSocketFactory } : {}),
  });
  const displayedFrame =
    frames.frame &&
    frames.frame.computerSessionId === selection?.sessionId &&
    frames.frame.targetId === computer.selectedTarget?.id &&
    frames.frame.targetGeneration === computer.selectedTarget?.targetGeneration
      ? frames.frame
      : null;
  const rfbStream =
    frames.attachment?.stream.kind === "direct_rfb" ? frames.attachment.stream : null;
  const appTarget = computer.selectedTarget?.kind === "app";
  const appInputPosture = useComputerInputPosture({
    ...override,
    computerSessionId: selection?.sessionId ?? null,
    controllerGeneration: computer.session?.controller?.controllerGeneration ?? null,
    enabled: enabled && controllerReady && appTarget,
  });
  const inputPostureRef = useRef({
    sessionId: selection?.sessionId ?? null,
    controllerGeneration: computer.session?.controller?.controllerGeneration ?? null,
    denied: false,
  });
  const postureSessionId = selection?.sessionId ?? null;
  const postureController = computer.session?.controller?.controllerGeneration ?? null;
  if (
    inputPostureRef.current.sessionId !== postureSessionId ||
    inputPostureRef.current.controllerGeneration !== postureController
  ) {
    inputPostureRef.current = {
      sessionId: postureSessionId,
      controllerGeneration: postureController,
      denied: false,
    };
  }
  if (
    frames.attachment?.computerSessionId === postureSessionId &&
    frames.attachment.controllerGeneration === postureController
  ) {
    inputPostureRef.current.denied = frames.attachment.inputAllowed === false;
  }
  // Keep a known denial while a fresh attachment is pending or a semantic-only
  // target has no stream. Only a fresh posture for this controller clears it.
  const inputDenied = appTarget
    ? appInputPosture.inputAllowed !== true
    : inputPostureRef.current.denied;
  const attachmentInputAllowed = frames.attachment !== null && !inputDenied;
  const inputPosturePending = appTarget
    ? appInputPosture.pending
    : inputDenied && (frames.state === "attaching" || frames.state === "reconnecting");
  const machineLocked = selectedRegistrySession?.failureCode === "machine_locked";
  const controlUnavailable = computer.controlError !== null;
  const connectionState = controlUnavailable ? "error" : frames.state;
  // RFB has one combined input switch; partial native input stays view-only.
  const rfbInputEnabled =
    rfbStream?.inputAllowed === true &&
    attachmentInputAllowed &&
    !machineLocked &&
    !controlUnavailable &&
    computer.session?.capabilities?.pointerInput === true &&
    computer.session?.capabilities?.keyboardInput === true;
  const rfbCapability = useMemo<DesktopStreamCapability | null>(() => {
    if (!rfbStream || !frames.attachment) return null;
    const bounds = computer.selectedTarget?.bounds;
    return {
      transport: "vnc-ws",
      client: "novnc",
      mode: rfbInputEnabled ? "interactive" : "read-only",
      url: rfbStream.url,
      token: null,
      expiresAt: frames.attachment.expiresAt,
      resolution: [bounds?.width ?? 1_440, bounds?.height ?? 900],
      unredacted: true,
      requiresAcknowledgment: false,
      acknowledged: true,
      shared: false,
      sharedSessionIds: [],
      reason: null,
    };
  }, [computer.selectedTarget?.bounds, frames.attachment, rfbInputEnabled, rfbStream]);
  const currentIds = useMemo(() => new Set(relevant.map((session) => session.id)), [relevant]);

  useEffect(() => {
    for (const intervention of interventions.interventions) {
      if (seenInterventionIdsRef.current.has(intervention.id)) continue;
      seenInterventionIdsRef.current.add(intervention.id);
      onNotify?.({
        kind: "info",
        message: `${interventionTitle(t, intervention)}: ${intervention.reason}`,
      });
    }
  }, [interventions.interventions, onNotify, t]);

  const resolveIntervention = useCallback(
    (intervention: InteractionIntervention, outcome: "completed" | "dismissed") => {
      void interventions
        .resolve(intervention.id, {
          expectedVersion: intervention.version,
          outcome,
        })
        .then(() => {
          onNotify?.({
            kind: "info",
            message:
              outcome === "completed"
                ? t("computerViewer.agentNotifiedContinuingWork")
                : t("computerViewer.requestCancelled"),
          });
        })
        .catch((cause) => notifyError(cause, t("computerViewer.couldNotUpdateTheDesktop")));
    },
    [interventions, notifyError, onNotify, t],
  );

  const createComputer = useCallback(() => {
    if (createInFlightRef.current) return;
    createInFlightRef.current = true;
    setCreateError(null);
    setCreating(true);
    void createSession({ sessionId, name: "Desktop" })
      .then((response) => {
        selectComputerSession({ sessionId: response.session.id, pinned: false });
      })
      .catch((cause) => {
        const error =
          cause instanceof Error ? cause : new Error(t("computerViewer.couldNotOpenADesktop"));
        setCreateError(error);
        notifyError(error, t("computerViewer.couldNotOpenADesktop"));
      })
      .finally(() => {
        createInFlightRef.current = false;
        setCreating(false);
      });
  }, [createSession, notifyError, selectComputerSession, sessionId, t]);

  useEffect(() => {
    if (
      !enabled ||
      registry.loading ||
      registry.refreshing ||
      liveRelevant.length > 0 ||
      !connectedPlacementLoss ||
      recreatedPlacementLossRef.current.has(connectedPlacementLoss.id)
    ) {
      return;
    }
    recreatedPlacementLossRef.current.add(connectedPlacementLoss.id);
    autoCreateSessionRef.current = sessionId;
    emptyCatalogConfirmationRef.current = null;
    createComputer();
  }, [
    connectedPlacementLoss,
    createComputer,
    enabled,
    liveRelevant.length,
    registry.loading,
    registry.refreshing,
    sessionId,
  ]);

  useEffect(() => {
    // Once this task's Desktop has been observed, a later transient empty
    // registry snapshot must not create a second one. This can happen while the
    // lazy surface is disabled/re-enabled or while an invalidation refresh
    // briefly races the association projection. The existing Desktop remains
    // the task's authority; explicit New desktop is still available.
    if (relevant.length > 0) {
      autoCreateSessionRef.current = sessionId;
      emptyCatalogConfirmationRef.current = null;
    }
  }, [relevant.length, sessionId]);

  useEffect(() => {
    if (
      !enabled ||
      registry.loading ||
      registry.refreshing ||
      registry.error ||
      relevant.length > 0 ||
      suppressGenericCreate ||
      autoCreateSessionRef.current === sessionId
    ) {
      return;
    }
    // A lazy surface can momentarily publish an empty settled projection while
    // its initial catalog and a workspace invalidation cross. Confirm the empty
    // result with one authoritative refresh before creating anything. A real
    // empty catalog creates on the following render; an existing association
    // appears and cancels this path.
    if (emptyCatalogConfirmationRef.current !== sessionId) {
      emptyCatalogConfirmationRef.current = sessionId;
      void refreshRegistry();
      return;
    }
    autoCreateSessionRef.current = sessionId;
    createComputer();
  }, [
    createComputer,
    enabled,
    refreshRegistry,
    registry.error,
    registry.loading,
    registry.refreshing,
    relevant.length,
    sessionId,
    suppressGenericCreate,
  ]);

  const perform = useCallback(
    async (
      action: ComputerAction,
      frame: ComputerFrame | null,
      operationId?: string,
    ): Promise<ComputerActionReceipt> => {
      if (computer.controlError) throw computer.controlError;
      if (inputDenied) throw new Error(t("computerViewer.desktopIsViewOnlyRefresh"));
      let receipt;
      if (action.type === "pointer") {
        if (!frame) throw new Error(t("computerViewer.desktopViewIsNotReady"));
        receipt = await actFromFrame(action, frame, operationId);
      } else {
        receipt = await act(action, operationId);
      }
      if (!isStaleComputerActionResult(receipt) && receipt.state !== "completed") {
        throw computerActionReceiptError(t, receipt);
      }
      return receipt;
    },
    [act, actFromFrame, computer.controlError, inputDenied, t],
  );

  const reconnect = () => {
    void refreshComputer();
    if (appTarget) appInputPosture.refresh();
    else frames.reconnect();
  };

  const copyFromRfb = useCallback(
    (event: ClipboardEvent<HTMLDivElement>) => {
      if (!rfbInputEnabled || !rfbStream || computer.session?.capabilities?.clipboard !== true)
        return;
      event.preventDefault();
      event.stopPropagation();
      void (async () => {
        const receipt = await perform({ type: "clipboard", operation: "copy" }, null);
        if (isStaleComputerActionResult(receipt)) return;
        const clipboard = await computer.readClipboard();
        if (isStaleComputerActionResult(receipt) || isStaleComputerActionResult(clipboard)) return;
        if (clipboard.text && !(await copyTextToClipboard(clipboard.text))) {
          throw new Error(t("computerViewer.desktopTextCouldNotBe"));
        }
      })().catch((cause) => notifyError(cause, t("computerViewer.couldNotCopyFromThe")));
    },
    [computer, notifyError, perform, rfbInputEnabled, rfbStream, t],
  );

  const pasteIntoRfb = useCallback(
    (text: string): boolean => {
      if (!rfbInputEnabled || !rfbStream || computer.session?.capabilities?.clipboard !== true)
        return false;
      // Keep paste on the canonical ComputerSession action path. RFB
      // ClientCutText synchronization varies by server and can acknowledge a
      // local paste without ever updating the remote graphical seat. These two
      // awaited actions run against the exact selected ComputerSession/target.
      // Read-after-write is the causal readiness barrier on X11: clipboard
      // ownership is asynchronous, so a successful write response alone does
      // not prove that the graphical seat can already serve the selection.
      void (async () => {
        const receipt = await perform({ type: "clipboard", operation: "write", text }, null);
        if (isStaleComputerActionResult(receipt)) return;
        const clipboard = await computer.readClipboard();
        if (isStaleComputerActionResult(receipt) || isStaleComputerActionResult(clipboard)) return;
        assertExactComputerClipboard(t, clipboard, text);
        await perform({ type: "clipboard", operation: "paste" }, null);
      })().catch((cause) => notifyError(cause, t("computerViewer.couldNotPasteIntoThe")));
      return true;
    },
    [computer, notifyError, perform, rfbInputEnabled, rfbStream, t],
  );

  const hideGenericCreate = suppressGenericCreate && liveRelevant.length === 0;
  const generationLossSelected =
    selectedRegistrySession !== null && isAttachedChromeGenerationLoss(selectedRegistrySession);
  const generationLossFrames = isAttachedChromeGenerationLossError(frames.error);

  if (!enabled) return null;
  if (registry.loading && liveSessions.length === 0) {
    return (
      <ComputerNotice
        icon={<LoaderCircleIcon className="size-4 animate-og-tw-spin" />}
        text={t("computerViewer.findingWorkspaceDesktops")}
        {...(className ? { className } : {})}
      />
    );
  }
  if (liveSessions.length === 0) {
    if (hideGenericCreate) {
      return (
        <div className={cn("grid h-full place-items-center bg-og-bg p-6", className)}>
          <div className="max-w-sm text-center">
            <CircleAlertIcon className="mx-auto size-5 text-og-danger" />
            <p className="mt-3 text-og-menu font-medium text-og-fg">
              {t("computerViewer.chromeReconnectedOpenAFresh")}
            </p>
            <p className="mt-1 text-og-control leading-5 text-og-fg-muted">
              {t("computerViewer.thisChromeProfileIsLive")}
            </p>
          </div>
        </div>
      );
    }
    if (renderEmpty) return renderEmpty(createComputer, creating);
    const error = createError ?? registry.error;
    return (
      <div className={cn("grid h-full place-items-center bg-og-bg p-6", className)}>
        <div className="max-w-sm text-center">
          <span className="mx-auto grid size-10 place-items-center rounded-og-lg border border-og-border bg-og-surface-1 text-og-fg-muted">
            {error ? (
              <CircleAlertIcon className="size-5 text-og-danger" />
            ) : (
              <LoaderCircleIcon className="size-5 animate-og-tw-spin" />
            )}
          </span>
          <p className="mt-3 text-og-menu font-medium text-og-fg">
            {error ? t("computerViewer.desktopDidnTOpen") : t("computerViewer.openingDesktop")}
          </p>
          <p className="mt-1 text-og-control leading-5 text-og-fg-muted">
            {error?.message ?? t("computerViewer.preparingThisAgentSDesktop")}
          </p>
          {error ? (
            <button
              type="button"
              onClick={createError ? createComputer : () => void refreshRegistry()}
              disabled={creating || registry.refreshing}
              className="mt-4 inline-flex h-8 items-center gap-1.5 rounded-og-sm border border-og-primary-border bg-og-primary text-og-primary-fg px-3 text-og-control font-medium transition hover:bg-og-primary-hover disabled:opacity-50"
            >
              {creating || registry.refreshing ? (
                <LoaderCircleIcon className="size-3.5 animate-og-tw-spin" />
              ) : (
                <RotateCcwIcon className="size-3.5" />
              )}
              {t("computerViewer.tryAgain")}
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div
      className={cn(
        "@container/computer-viewer relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-og-bg",
        className,
      )}
    >
      <ComputerToolbar
        sessions={liveSessions}
        relevantSessionIds={currentIds}
        selectedSessionId={selection?.sessionId ?? null}
        creating={creating}
        refreshing={registry.refreshing || inputPosturePending}
        interventionCounts={interventionCounts}
        targets={controllerReady ? computer.targets : []}
        selectedTargetId={computer.selectedTarget?.id ?? null}
        targetsLoading={controllerReady && computer.loading}
        onSelectTarget={(targetId) => {
          void computer
            .selectTarget(targetId)
            .catch((cause) => notifyError(cause, t("computerViewer.couldNotSwitchDesktopViews")));
        }}
        onSelect={(computerSessionId) =>
          selectComputerSession({ sessionId: computerSessionId, pinned: true })
        }
        onFollow={() => {
          if (relevant[0]) selectComputerSession({ sessionId: relevant[0].id, pinned: false });
        }}
        onCreate={hideGenericCreate ? undefined : createComputer}
        onRefresh={() => {
          if (appTarget) {
            appInputPosture.refresh();
          } else if (
            (connectionState === "error" || inputDenied) &&
            !generationLossSelected &&
            !generationLossFrames
          ) {
            frames.reconnect();
          }
          void Promise.all([refreshRegistry(), refreshComputer()]);
        }}
      />
      <InteractionInterventionBanner
        interventions={selectedInterventions}
        activeTargetId={computer.selectedTarget?.id ?? null}
        mutating={interventions.mutating}
        onOpen={(intervention) =>
          void computer
            .selectTarget(intervention.targetId)
            .catch((cause) => notifyError(cause, t("computerViewer.couldNotOpenTheRequested")))
        }
        onResolve={resolveIntervention}
      />
      {!selectedRegistrySession ? (
        <ComputerUnselectedPanel
          peerCount={liveSessions.length}
          creating={creating}
          error={createError}
          generationLoss={suppressGenericCreate}
          onCreate={createComputer}
        />
      ) : !controllerReady ? (
        <ComputerLifecyclePanel
          session={selectedRegistrySession}
          creating={creating}
          onRefresh={registry.refresh}
          onRetry={createComputer}
        />
      ) : (
        <>
          <div className="flex min-h-0 flex-1 flex-col @xl/computer-viewer:flex-row">
            {rfbStream ? (
              <div className="relative min-h-0 flex-1 bg-black" onCopyCapture={copyFromRfb}>
                <DesktopViewer
                  capability={rfbCapability}
                  interactive={rfbInputEnabled}
                  showControlToggle={false}
                  webSocketProtocols={rfbStream.protocols}
                  onPasteText={pasteIntoRfb}
                  targetPlatform={computer.session?.platform ?? null}
                  className="h-full"
                />
                {!rfbInputEnabled ? (
                  <div className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border border-white/10 bg-black/70 px-3 py-1 text-[11px] text-white/80 backdrop-blur">
                    {controlUnavailable ? (
                      <>
                        {t("computerViewer.desktopControlsUnavailable")}{" "}
                        <button
                          type="button"
                          onClick={reconnect}
                          className="pointer-events-auto ml-2 font-medium underline"
                        >
                          {t("computerViewer.reconnect")}
                        </button>
                      </>
                    ) : (
                      t("computerViewer.viewOnlyDirectInputUnavailable")
                    )}
                  </div>
                ) : null}
              </div>
            ) : (
              <ComputerViewport
                key={JSON.stringify([
                  selection?.sessionId,
                  computer.selectedTarget?.id,
                  computer.selectedTarget?.targetGeneration,
                  frames.attachment?.controllerGeneration,
                ])}
                frame={machineLocked ? null : displayedFrame}
                observation={computer.observation}
                target={computer.selectedTarget}
                machineLocked={machineLocked}
                controlUnavailable={controlUnavailable}
                inputAllowed={!inputDenied}
                connectionState={connectionState}
                connectionError={
                  computer.controlError ?? appInputPosture.error ?? frames.error ?? computer.error
                }
                mutating={computer.mutating}
                backgroundActions={computer.session?.capabilities?.backgroundActions === true}
                backgroundInput={computer.session?.capabilities?.backgroundInput === true}
                allowForegroundInputWithinOwnedSeat={
                  computer.session?.platform === "linux" &&
                  computer.session.adapter === "opengeni.cua.linux.v1" &&
                  computer.session.seatId === `linux-virtual:${computer.session.id}` &&
                  Boolean(computer.session.displayId)
                }
                clipboardEnabled={
                  attachmentInputAllowed && computer.session?.capabilities?.clipboard === true
                }
                pointerInput={
                  attachmentInputAllowed && computer.session?.capabilities?.pointerInput === true
                }
                pointerClickContinuation={
                  attachmentInputAllowed &&
                  computer.session?.capabilities?.pointerClickContinuation === true
                }
                keyboardInput={
                  attachmentInputAllowed && computer.session?.capabilities?.keyboardInput === true
                }
                onAction={perform}
                onReadClipboard={computer.readClipboard}
                onReconnect={
                  generationLossSelected || generationLossFrames ? () => undefined : reconnect
                }
                onError={(cause) => notifyError(cause, t("computerViewer.desktopInputFailed"))}
              />
            )}
            {showControls ? (
              <ComputerSemanticPanel
                observation={computer.observation}
                mutating={computer.mutating || controlUnavailable || inputDenied}
                controlUnavailable={controlUnavailable}
                inputAllowed={!inputDenied}
                onAction={(action) =>
                  void perform(action, null).catch((cause) =>
                    notifyError(cause, t("computerViewer.desktopActionFailed")),
                  )
                }
              />
            ) : null}
          </div>
          <ComputerStatusBar
            session={computer.session}
            target={computer.selectedTarget}
            connectionState={connectionState}
            controlUnavailable={controlUnavailable}
            inputAllowed={!inputDenied}
            refreshing={registry.refreshing}
            showControls={showControls}
            controlCount={semanticControls(t, computer.observation).length}
            onToggleControls={() => setShowControls((current) => !current)}
          />
        </>
      )}
    </div>
  );
}
