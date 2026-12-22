import type {
  BrowserDownloadSaveResponse,
  BrowserIdentity,
  BrowserRevision,
  BrowserSession,
  ComputerSession,
  InteractionIntervention,
} from "@opengeni/sdk/interaction";
import { CircleAlertIcon, Globe2Icon, LoaderCircleIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAttachedBrowsers } from "../hooks/use-attached-browsers";
import { useBrowserDownloads } from "../hooks/use-browser-downloads";
import { useBrowserFrameStream } from "../hooks/use-browser-frame-stream";
import { useBrowserIdentities } from "../hooks/use-browser-identities";
import { useBrowserSession } from "../hooks/use-browser-session";
import { useBrowserSessions } from "../hooks/use-browser-sessions";
import { useClientConfigFlags } from "../hooks/use-client-config-flags";
import { useInteractionInterventions } from "../hooks/use-interaction-interventions";
import { useSiteAuthConnections } from "../hooks/use-site-auth-connections";
import { cn } from "../lib/cn";
import {
  isInteractionControlUnavailable,
  isSourcePlacementChangedError,
} from "../lib/interaction-errors";
import { useOpenGeniText } from "../messages/runtime";
import { useEmbeddedBrowserInteraction } from "../session-context";
import { HUMAN_BROWSER_HOME_URL } from "./browser-input";
import { BrowserAddressBar, BrowserChromeRow, BrowserFrame } from "./browser-viewer/address-bar";
import { BrowserDiagnosticsDrawer } from "./browser-viewer/diagnostics";
import { frameMatchesSelectedTarget } from "./browser-viewer/frames";
import {
  BrowserNotice,
  attachedChromeGenerationLoss,
  countInterventions,
  interventionTitle,
  isAttachedChromeGenerationLossError,
  isLiveBrowser,
} from "./browser-viewer/labels";
import { BrowserLaunchMenu } from "./browser-viewer/launch-menu";
import {
  BrowserLifecyclePanel,
  BrowserUnavailableNotice,
  BrowserUnselectedPanel,
} from "./browser-viewer/sessions-panel";
import { BrowserTabs } from "./browser-viewer/tabs";
import { BrowserToolbar } from "./browser-viewer/toolbar";
import {
  type BrowserDiagnosticsView,
  type BrowserLaunchChoice,
  type BrowserResumeAttempt,
  type BrowserSelection,
  type BrowserViewerProps,
  type BrowserViewportFrame,
  staleBrowserEndRetryDelayMs,
} from "./browser-viewer/types";
import { BrowserViewport } from "./browser-viewer/viewport";
import { InteractionInterventionBanner } from "./interaction-intervention-banner";
import { TooltipProvider } from "./tooltip";
import { browserViewerFrameLimit, useFitBrowserViewport } from "./use-fit-browser-viewport";

export {
  staleBrowserEndRetryDelayMs,
  type BrowserViewerNotification,
  type BrowserViewerProps,
} from "./browser-viewer/types";

/**
 * Complete browser-native session surface: workspace discovery, agent relevance,
 * browser/tab switching, live frames, semantic fallback, direct human input,
 * address navigation, diagnostics, and reconnect. Closing it never closes the browser.
 */
export function BrowserViewer({
  sessionId,
  enabled = true,
  active = true,
  showAdvancedControls = true,
  fitViewport = false,
  className,
  toolbarEnd,
  pageHint,
  onNotify,
  webSocketFactory,
  renderEmpty,
  createLinkedComputer,
  onOpenComputer,
  initialBrowserSessionId,
  onBrowserSessionIdChange,
  browserExtensionSetupUrl,
  ...override
}: BrowserViewerProps) {
  const t = useOpenGeniText();
  const registry = useBrowserSessions({ ...override, sessionId, enabled });
  const attached = useAttachedBrowsers({ ...override, enabled: enabled && showAdvancedControls });
  const { client: configClient, workspaceId } = useEmbeddedBrowserInteraction(override);
  // The deployment's own branded extension when it ships one.
  const browserExtensionName = useClientConfigFlags(configClient as never).browserExtension?.name;
  const onlineAttachedBridges = useMemo(
    () => attached.bridges.filter((bridge) => bridge.state === "online"),
    [attached.bridges],
  );
  const profiles = useBrowserIdentities({
    ...override,
    enabled: enabled && showAdvancedControls,
    includeArchived: true,
  });
  const siteAuth = useSiteAuthConnections({
    ...override,
    enabled: enabled && showAdvancedControls && profiles.identities.length > 0,
  });
  const createRegistryBrowser = registry.create;
  const refreshRegistry = registry.refresh;
  const loadProfileRevisions = profiles.revisions;
  const liveSessions = useMemo(
    () => registry.sessions.filter((session) => isLiveBrowser(session)),
    [registry.sessions],
  );
  const attachedGenerationLoss = useMemo(
    () => attachedChromeGenerationLoss(registry.sessions),
    [registry.sessions],
  );
  const endedGenerationLossRef = useRef(new Set<string>());
  const endStaleBrowserAttemptsRef = useRef(new Map<string, number>());
  const endStaleBrowser = registry.end;
  useEffect(() => {
    if (!enabled) return;
    for (const session of registry.sessions) {
      if (
        session.lifecycle !== "lost" ||
        session.failureCode !== "controller_transition_expired" ||
        session.placement.kind !== "attached_device"
      ) {
        continue;
      }
      if (endedGenerationLossRef.current.has(session.id)) continue;
      endedGenerationLossRef.current.add(session.id);
      void endStaleBrowser(session.id).catch((cause: unknown) => {
        const attempts = (endStaleBrowserAttemptsRef.current.get(session.id) ?? 0) + 1;
        endStaleBrowserAttemptsRef.current.set(session.id, attempts);
        const delay = staleBrowserEndRetryDelayMs(cause, attempts);
        if (delay === null) return;
        setTimeout(() => endedGenerationLossRef.current.delete(session.id), delay);
      });
    }
  }, [enabled, endStaleBrowser, registry.sessions]);
  const relevant = useMemo(
    () => registry.relevantSessions.filter((session) => isLiveBrowser(session)),
    [registry.relevantSessions],
  );
  const latestRelevantBrowser = registry.relevantSessions[0];
  const unavailableBrowser =
    latestRelevantBrowser?.lifecycle === "lost" || latestRelevantBrowser?.lifecycle === "failed"
      ? latestRelevantBrowser
      : undefined;
  const [selection, setSelection] = useState<BrowserSelection>(() =>
    initialBrowserSessionId ? { sessionId: initialBrowserSessionId, pinned: true } : null,
  );
  const selectBrowserSession = useCallback(
    (next: BrowserSelection) => {
      setSelection(next);
      onBrowserSessionIdChange?.(next?.sessionId ?? null);
    },
    [onBrowserSessionIdChange],
  );
  const interventions = useInteractionInterventions({
    ...override,
    enabled,
    resourceKind: "browser_session",
  });
  const [creating, setCreating] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [baseRevisionOrdinal, setBaseRevisionOrdinal] = useState<number | null>(null);
  const [profileHistory, setProfileHistory] = useState<{
    identityId: string;
    loading: boolean;
    revisions: BrowserRevision[];
  } | null>(null);
  const [resumeAttempt, setResumeAttempt] = useState<{
    sessionId: string;
    attempt: BrowserResumeAttempt;
  } | null>(null);
  const resumeAttemptsRef = useRef(new Map<string, BrowserResumeAttempt>());
  const previousSessionIdRef = useRef(sessionId);
  const seenInterventionIdsRef = useRef(new Set<string>());
  const diagnosticRequestRef = useRef(0);
  const viewportFocusHandoffRef = useRef<string | null>(null);
  const [diagnosticsView, setDiagnosticsView] = useState<BrowserDiagnosticsView | null>(null);

  // Says what failed in the viewer's own words. A server or transport message is
  // English diagnostic text and never reaches people.
  const notifyError = useCallback(
    (_cause: unknown, fallback: string) => {
      onNotify?.({ kind: "error", message: fallback });
    },
    [onNotify],
  );

  useEffect(() => {
    if (previousSessionIdRef.current !== sessionId) {
      previousSessionIdRef.current = sessionId;
      setSelection(
        initialBrowserSessionId ? { sessionId: initialBrowserSessionId, pinned: true } : null,
      );
    }
  }, [initialBrowserSessionId, sessionId]);

  useEffect(() => {
    if (!enabled || registry.loading) return;
    const selectedStillLive = liveSessions.some((session) => session.id === selection?.sessionId);
    // A manually selected workspace browser stays selected, but an unrelated
    // browser must never become the implicit browser for this agent. That made
    // a Modal session appear to own a connected Mac browser.
    if (selection?.pinned && selectedStillLive) return;
    const preferred = relevant[0] ?? null;
    if (!preferred) {
      if (selection) selectBrowserSession(null);
      return;
    }
    if (!selectedStillLive || !selection?.pinned) {
      if (selection?.sessionId !== preferred.id || selection.pinned) {
        selectBrowserSession({ sessionId: preferred.id, pinned: false });
      }
    }
  }, [enabled, liveSessions, registry.loading, relevant, selectBrowserSession, selection]);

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
  const resumeSession = registry.resume;
  const [hasLiveFrame, setHasLiveFrame] = useState(false);

  const wakeBrowser = useCallback(
    async (session: BrowserSession, retry = false): Promise<void> => {
      const current = resumeAttemptsRef.current.get(session.id);
      if (current?.running || (!retry && current)) return;
      const operationId = current && !current.terminal ? current.operationId : crypto.randomUUID();
      const attempt: BrowserResumeAttempt = {
        operationId,
        running: true,
        terminal: false,
        error: null,
      };
      resumeAttemptsRef.current.set(session.id, attempt);
      setResumeAttempt({ sessionId: session.id, attempt });
      try {
        const response = await resumeSession(session.id, operationId);
        if (response.operation.state !== "completed") {
          throw Object.assign(new Error(t("browserViewer.browserCouldNotReopen2")), {
            terminal: true,
          });
        }
        resumeAttemptsRef.current.delete(session.id);
        setResumeAttempt((visible) => (visible?.sessionId === session.id ? null : visible));
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        const failed: BrowserResumeAttempt = {
          operationId,
          running: false,
          terminal:
            typeof cause === "object" && cause !== null && "terminal" in cause
              ? cause.terminal === true
              : false,
          error,
        };
        resumeAttemptsRef.current.set(session.id, failed);
        setResumeAttempt({ sessionId: session.id, attempt: failed });
        notifyError(error, t("browserViewer.couldNotReopenThisBrowser"));
      }
    },
    [notifyError, resumeSession, t],
  );

  useEffect(() => {
    if (!selectedRegistrySession) return;
    if (selectedRegistrySession.lifecycle === "active") {
      resumeAttemptsRef.current.delete(selectedRegistrySession.id);
      setResumeAttempt((visible) =>
        visible?.sessionId === selectedRegistrySession.id ? null : visible,
      );
    }
  }, [selectedRegistrySession]);

  const browser = useBrowserSession({
    ...override,
    browserSessionId: selection?.sessionId ?? null,
    enabled: enabled && selection !== null && controllerReady,
    semanticObservationEnabled: active && !hasLiveFrame,
  });
  useEffect(() => {
    if (!isSourcePlacementChangedError(browser.error, "browser_session")) return;
    void refreshRegistry();
  }, [browser.error, refreshRegistry]);
  const downloads = useBrowserDownloads({
    ...override,
    browserSessionId: selection?.sessionId ?? null,
    enabled:
      enabled &&
      showAdvancedControls &&
      diagnosticsView !== null &&
      controllerReady &&
      browser.session?.capabilities.downloads === true,
  });
  const loadBrowserDiagnostics = browser.diagnostics;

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
                ? t("browserViewer.agentNotifiedContinuingWork")
                : t("browserViewer.requestCancelled"),
          });
        })
        .catch((cause) => notifyError(cause, t("browserViewer.couldNotUpdateTheBrowser")));
    },
    [interventions, notifyError, onNotify, t],
  );
  const frames = useBrowserFrameStream({
    ...override,
    browserSessionId: selection?.sessionId ?? null,
    targetId: browser.selectedTarget?.id ?? null,
    enabled:
      enabled &&
      selection !== null &&
      controllerReady &&
      browser.selectedTarget !== null &&
      browser.session?.capabilities.liveFrames === true,
    stream: { format: "jpeg", quality: 76, ...browserViewerFrameLimit },
    ...(webSocketFactory ? { webSocketFactory } : {}),
  });
  const receivedFrame = frameMatchesSelectedTarget(
    frames.frame,
    browser.session,
    browser.selectedTarget,
  )
    ? frames.frame
    : null;
  const displayedFrame = useMemo<BrowserViewportFrame | null>(
    () => (receivedFrame ? { ...receivedFrame, data: receivedFrame.data.slice().buffer } : null),
    [receivedFrame],
  );
  // The last picture of each tab, shown dimmed while switching back to it until
  // its live picture arrives. Never a source of input.
  const lastFramesRef = useRef(new Map<string, BrowserViewportFrame>());
  useEffect(() => {
    if (!displayedFrame) return;
    const lastFrames = lastFramesRef.current;
    const key = `${displayedFrame.browserSessionId}:${displayedFrame.targetId}`;
    lastFrames.delete(key);
    lastFrames.set(key, displayedFrame);
    while (lastFrames.size > 12) lastFrames.delete(lastFrames.keys().next().value!);
  }, [displayedFrame]);
  const selectedTargetForFrames = browser.selectedTarget;
  const cachedFrame =
    !displayedFrame && selection && selectedTargetForFrames
      ? (lastFramesRef.current.get(`${selection.sessionId}:${selectedTargetForFrames.id}`) ?? null)
      : null;
  const placeholderFrame =
    cachedFrame && cachedFrame.targetGeneration === selectedTargetForFrames?.targetGeneration
      ? cachedFrame
      : null;
  // The live picture shows a new page before the tab inventory does. Read the
  // inventory once for that page so the address and title follow at once
  // instead of on the next poll.
  // Which side is newer when the picture's document differs from the tab's: a
  // document the stream already painted is older, so a tab still on it is
  // behind the picture (the page loaded; the inventory follows). Otherwise the
  // tab moved on (navigation started) and the picture shows the page it left,
  // so it stays on screen, dimmed, and takes no input until the new page paints.
  const paintedDocumentsRef = useRef(new Set<string>());
  if (receivedFrame) {
    paintedDocumentsRef.current.add(
      JSON.stringify([
        receivedFrame.targetId,
        receivedFrame.targetGeneration,
        receivedFrame.documentGeneration,
      ]),
    );
    if (paintedDocumentsRef.current.size > 64) paintedDocumentsRef.current.clear();
  }
  const pageLoading =
    receivedFrame !== null &&
    browser.selectedTarget !== null &&
    receivedFrame.documentGeneration !== browser.selectedTarget.documentGeneration &&
    !paintedDocumentsRef.current.has(
      JSON.stringify([
        browser.selectedTarget.id,
        browser.selectedTarget.targetGeneration,
        browser.selectedTarget.documentGeneration,
      ]),
    );
  const refreshTargets = browser.refreshTargets;
  const reconciledDocumentRef = useRef<string | null>(null);
  const frameDocument = receivedFrame
    ? `${receivedFrame.targetId}:${receivedFrame.documentGeneration}`
    : null;
  const frameShowsNewDocument =
    receivedFrame !== null &&
    !pageLoading &&
    receivedFrame.documentGeneration !== browser.selectedTarget?.documentGeneration;
  useEffect(() => {
    if (!frameShowsNewDocument || browser.mutating || !frameDocument) return;
    if (reconciledDocumentRef.current === frameDocument) return;
    reconciledDocumentRef.current = frameDocument;
    void refreshTargets();
  }, [browser.mutating, frameDocument, frameShowsNewDocument, refreshTargets]);
  const frameIsLive = frames.state === "live" && displayedFrame !== null;
  useEffect(() => {
    setHasLiveFrame(frameIsLive);
  }, [frameIsLive]);
  const supportsLiveFrames =
    (browser.session ?? selectedRegistrySession)?.capabilities.liveFrames === true;
  const controlUnavailable = isInteractionControlUnavailable(browser.error);
  // While the live view retries by itself it is reconnecting, not failed.
  const framesRetrying = frames.failure?.retrying === true;
  const connectionError = controlUnavailable
    ? browser.error
    : framesRetrying
      ? null
      : (frames.error ?? browser.error);
  // A managed controller can reject a stale attachment while the same browser
  // remains healthy. Only extension-attached Chrome requires a new browser on
  // connection-generation loss; an unrelated lost Chrome must not poison the
  // selected managed browser's recovery UI.
  const selectedPlacement = (browser.session ?? selectedRegistrySession)?.placement;
  const viewportRef = useFitBrowserViewport({
    frame: receivedFrame,
    scope:
      fitViewport &&
      enabled &&
      active &&
      frameIsLive &&
      receivedFrame &&
      !controlUnavailable &&
      selectedPlacement?.kind !== "attached_device" &&
      browser.session?.engine === "chromium" &&
      browser.session.capabilities.humanInput
        ? JSON.stringify([
            workspaceId,
            receivedFrame.browserSessionId,
            receivedFrame.controllerGeneration,
            receivedFrame.targetId,
            receivedFrame.targetGeneration,
          ])
        : null,
    onResize: (frame, width, height) =>
      // The same fenced action as manual viewport changes, without treating a
      // refused automatic resize as a failure of the person's input.
      configClient.actInBrowser(workspaceId, frame.browserSessionId, {
        operationId: crypto.randomUUID(),
        targetId: frame.targetId,
        expectedTargetGeneration: frame.targetGeneration,
        expectedDocumentGeneration: frame.documentGeneration,
        expectedFrameId: frame.frameId,
        observationMode: "none",
        action: { type: "viewport", width, height, mobile: false, mode: "fit" },
      }),
  });
  const selectedChromeGenerationLoss =
    selectedPlacement?.kind === "attached_device" &&
    isAttachedChromeGenerationLossError(connectionError);
  const replacementChromeDevice =
    selectedChromeGenerationLoss && selectedPlacement.kind === "attached_device"
      ? attached.devices.find((candidate) => candidate.id === selectedPlacement.deviceId)
      : null;
  const displayConnectionState =
    connectionError && (!frameIsLive || controlUnavailable)
      ? "error"
      : !browser.session
        ? "connecting"
        : supportsLiveFrames
          ? frames.state === "live" && !displayedFrame
            ? "connecting"
            : frames.state === "idle"
              ? "connecting"
              : frames.state
          : "semantic";
  const selectedProfile = useMemo(
    () =>
      profiles.identities.find(
        (identity) =>
          identity.id === (browser.session?.identityId ?? selectedRegistrySession?.identityId),
      ) ?? null,
    [browser.session?.identityId, profiles.identities, selectedRegistrySession?.identityId],
  );
  const selectedProfileAuth = useMemo(
    () =>
      selectedProfile
        ? siteAuth.connections.filter(
            (connection) => connection.preferredIdentityId === selectedProfile.id,
          )
        : [],
    [selectedProfile, siteAuth.connections],
  );

  useEffect(() => {
    diagnosticRequestRef.current += 1;
    setDiagnosticsView(null);
  }, [browser.session?.id, browser.selectedTarget?.id]);

  const loadDiagnostics = useCallback(() => {
    const browserSessionId = browser.session?.id;
    const targetId = browser.selectedTarget?.id;
    if (!browserSessionId || !targetId) return;
    const requestId = diagnosticRequestRef.current + 1;
    diagnosticRequestRef.current = requestId;
    setDiagnosticsView((current) => ({
      browserSessionId,
      targetId,
      loading: true,
      batch:
        current?.browserSessionId === browserSessionId && current.targetId === targetId
          ? current.batch
          : null,
      error: null,
    }));
    void loadBrowserDiagnostics({ limit: 100 })
      .then((batch) => {
        if (diagnosticRequestRef.current !== requestId) return;
        setDiagnosticsView({ browserSessionId, targetId, loading: false, batch, error: null });
      })
      .catch((cause) => {
        if (diagnosticRequestRef.current !== requestId) return;
        setDiagnosticsView({
          browserSessionId,
          targetId,
          loading: false,
          batch: null,
          error: cause instanceof Error ? cause : new Error(String(cause)),
        });
      });
  }, [browser.selectedTarget?.id, browser.session?.id, loadBrowserDiagnostics]);

  const closeDiagnostics = useCallback(() => {
    diagnosticRequestRef.current += 1;
    setDiagnosticsView(null);
  }, []);

  const refreshDiagnostics = useCallback(() => {
    loadDiagnostics();
    if (browser.session?.capabilities.downloads) void downloads.refresh();
  }, [browser.session?.capabilities.downloads, downloads, loadDiagnostics]);

  const saveDownload = useCallback(
    async (
      downloadId: string,
      destinationPath: string,
      overwrite: boolean,
    ): Promise<BrowserDownloadSaveResponse> => {
      const response = await downloads.saveToWorkspace(downloadId, destinationPath, { overwrite });
      onNotify?.({
        kind: "info",
        message: t("browserViewer.filenameSavedToDestinationpath", {
          filename: response.download.filename,
          destinationPath: response.destinationPath,
        }),
      });
      return response;
    },
    [downloads, onNotify, t],
  );

  useEffect(() => {
    const identityId = browser.session?.identityId ?? selectedRegistrySession?.identityId;
    const revisionId = browser.session?.baseRevisionId ?? selectedRegistrySession?.baseRevisionId;
    if (!identityId) {
      setBaseRevisionOrdinal(null);
      setProfileHistory(null);
      return;
    }
    let disposed = false;
    setBaseRevisionOrdinal(null);
    setProfileHistory({ identityId, loading: true, revisions: [] });
    void loadProfileRevisions(identityId)
      .then((response) => {
        if (!disposed) {
          setBaseRevisionOrdinal(
            revisionId
              ? (response.revisions.find((revision) => revision.id === revisionId)?.ordinal ?? null)
              : null,
          );
          setProfileHistory({ identityId, loading: false, revisions: response.revisions });
        }
      })
      .catch(() => {
        if (!disposed) setProfileHistory({ identityId, loading: false, revisions: [] });
      });
    return () => {
      disposed = true;
    };
  }, [
    browser.session?.baseRevisionId,
    browser.session?.identityId,
    loadProfileRevisions,
    selectedRegistrySession?.baseRevisionId,
    selectedRegistrySession?.identityId,
  ]);

  const createBrowser = useCallback(
    (choice: BrowserLaunchChoice = { kind: "clean" }) => {
      if (creating) return;
      const identity =
        choice.kind === "profile"
          ? profiles.identities.find((candidate) => candidate.id === choice.identityId)
          : null;
      if (choice.kind === "profile" && (!identity || identity.status !== "active")) {
        onNotify?.({
          kind: "error",
          message: t("browserViewer.thisBrowserProfileIsNo"),
        });
        return;
      }
      const device = choice.kind === "attached" ? choice.device : null;
      const browserName =
        device?.profileLabel ??
        device?.name ??
        (identity ? `${identity.name} browser` : t("browserViewer.browser"));
      setCreating(true);
      void (async () => {
        let linkedComputer: Pick<ComputerSession, "id" | "placement"> | null = null;
        let computerViewUnavailable = false;
        if (createLinkedComputer) {
          try {
            linkedComputer = await createLinkedComputer(
              `${browserName} desktop`,
              device ? { kind: "attached_device", deviceId: device.id } : undefined,
            );
          } catch {
            // Browser control is independently useful on locked/headless placements.
            // A linked ComputerSession is an optional visual enhancement and must not
            // prevent the canonical BrowserSession from starting.
            computerViewUnavailable = true;
          }
        }
        const response = await createRegistryBrowser({
          sessionId,
          name: browserName,
          // Human-created browsers are always ordinary visual Chromium/Chrome.
          // Lightpanda remains an agent-only optimization requested explicitly
          // through browser_open; if an agent creates one it is still visible in
          // the shared BrowserSession switcher.
          headless: false,
          initialUrl: HUMAN_BROWSER_HOME_URL,
          ...(device
            ? {
                placement: {
                  kind: "attached_device" as const,
                  deviceId: device.id,
                },
              }
            : {}),
          ...(linkedComputer
            ? {
                linkedComputerSessionId: linkedComputer.id,
                placement: linkedComputer.placement,
              }
            : {}),
          ...(identity
            ? {
                identityId: identity.id,
                ...(choice.kind === "profile" && choice.baseRevisionId
                  ? { baseRevisionId: choice.baseRevisionId }
                  : {}),
              }
            : {}),
        });
        selectBrowserSession({ sessionId: response.session.id, pinned: true });
        if (computerViewUnavailable) {
          onNotify?.({
            kind: "info",
            message: t("browserViewer.browserOpenedDesktopViewIs"),
          });
        }
      })()
        .catch((cause) => notifyError(cause, t("browserViewer.couldNotOpenABrowser")))
        .finally(() => setCreating(false));
    },
    [
      createLinkedComputer,
      createRegistryBrowser,
      creating,
      notifyError,
      onNotify,
      selectBrowserSession,
      profiles.identities,
      sessionId,
      t,
    ],
  );

  const saveProfileVersion = useCallback(
    async (newProfileName?: string): Promise<boolean> => {
      const session = browser.session;
      if (!session || savingProfile || !session.capabilities.identityPublication) return false;
      setSavingProfile(true);
      try {
        let identity = selectedProfile;
        if (!identity) {
          const name = newProfileName?.trim() ?? "";
          if (!name) return false;
          // First-save is intentionally two-phase: the named identity exists
          // before its first immutable revision. If capture/upload failed after
          // that create, retry into the same empty identity instead of turning
          // the recoverable draft into a permanent name conflict.
          identity =
            profiles.identities.find(
              (candidate) =>
                candidate.status === "active" &&
                candidate.revisionCount === 0 &&
                candidate.name.localeCompare(name, undefined, { sensitivity: "base" }) === 0,
            ) ?? (await profiles.create({ name })).identity;
        }
        const response = await profiles.publish(session.id, {
          identityId: identity.id,
          expectedHeadGeneration: identity.headGeneration,
          advanceDefault: true,
        });
        setBaseRevisionOrdinal(response.revision.ordinal);
        setProfileHistory((current) => ({
          identityId: response.identity.id,
          loading: false,
          revisions:
            current?.identityId === response.identity.id
              ? [
                  ...current.revisions.filter((revision) => revision.id !== response.revision.id),
                  response.revision,
                ]
              : [response.revision],
        }));
        await Promise.all([browser.refresh(), registry.refresh()]);
        onNotify?.({
          kind: "info",
          message:
            response.outcome === "saved_as_default"
              ? t("browserViewer.nameVersionOrdinalSavedFor", {
                  name: response.identity.name,
                  ordinal: response.revision.ordinal,
                })
              : t("browserViewer.nameVersionOrdinalSavedAnother", {
                  name: response.identity.name,
                  ordinal: response.revision.ordinal,
                }),
        });
        return true;
      } catch (cause) {
        notifyError(cause, t("browserViewer.couldNotSaveThisBrowser"));
        return false;
      } finally {
        setSavingProfile(false);
      }
    },
    [browser, notifyError, onNotify, profiles, registry, savingProfile, selectedProfile, t],
  );

  const updateProfile = useCallback(
    async (
      identity: BrowserIdentity,
      update: { name?: string; status?: "active" | "archived"; defaultRevisionId?: string },
    ): Promise<boolean> => {
      if (savingProfile) return false;
      setSavingProfile(true);
      try {
        const response = await profiles.update(identity.id, {
          expectedVersion: identity.version,
          ...update,
        });
        if (update.defaultRevisionId) {
          const ordinal = profileHistory?.revisions.find(
            (revision) => revision.id === update.defaultRevisionId,
          )?.ordinal;
          onNotify?.({
            kind: "info",
            message: ordinal
              ? t("browserViewer.nameVersionOpensByDefault", {
                  name: response.identity.name,
                  ordinal,
                })
              : t("browserViewer.nameOpensByDefault", { name: response.identity.name }),
          });
        } else if (update.status === "archived") {
          onNotify?.({
            kind: "info",
            message: t("browserViewer.nameHiddenFromNewBrowsers", { name: response.identity.name }),
          });
        } else if (update.status === "active") {
          onNotify?.({ kind: "info", message: `${response.identity.name} restored.` });
        }
        return true;
      } catch (cause) {
        notifyError(cause, t("browserViewer.couldNotUpdateThisBrowser"));
        await profiles.refresh().catch(() => undefined);
        return false;
      } finally {
        setSavingProfile(false);
      }
    },
    [notifyError, onNotify, profileHistory?.revisions, profiles, savingProfile, t],
  );

  if (!enabled) return null;
  if (registry.loading && liveSessions.length === 0) {
    return (
      <BrowserFrame className={className} toolbarEnd={toolbarEnd}>
        <BrowserNotice
          icon={<LoaderCircleIcon aria-hidden="true" className="size-4 animate-og-tw-spin" />}
          text={t("browserViewer.findingBrowsers")}
        />
      </BrowserFrame>
    );
  }
  if (liveSessions.length === 0 || (!showAdvancedControls && !selectedRegistrySession)) {
    if (showAdvancedControls && renderEmpty && !unavailableBrowser) {
      const empty = renderEmpty(() => createBrowser(), creating);
      // The host's own empty screen keeps the host's toolbar actions above it.
      return toolbarEnd ? (
        <TooltipProvider delayDuration={400}>
          <div
            className={cn(
              "og-root flex h-full min-h-0 flex-col overflow-hidden bg-og-bg",
              className,
            )}
          >
            <BrowserChromeRow end={toolbarEnd} />
            <div className="flex min-h-0 flex-1 flex-col">{empty}</div>
          </div>
        </TooltipProvider>
      ) : (
        <>{empty}</>
      );
    }
    return (
      <BrowserFrame className={className} toolbarEnd={toolbarEnd}>
        <div className="max-w-sm text-center">
          <span className="mx-auto grid size-10 place-items-center rounded-og-md border border-og-border bg-og-surface-1 text-og-fg-muted">
            <Globe2Icon className="size-4.5" />
          </span>
          {unavailableBrowser && (!attachedGenerationLoss || !showAdvancedControls) ? (
            <BrowserUnavailableNotice
              session={unavailableBrowser}
              canOpenNewBrowser={showAdvancedControls}
            />
          ) : (
            <>
              <p className="mt-3 text-og-menu font-medium text-og-fg">
                {attachedGenerationLoss
                  ? t("browserViewer.chromeReconnectedOpenAFresh")
                  : t("browserViewer.noBrowserOpen")}
              </p>
              <p className="mt-1 text-og-control leading-5 text-og-fg-muted">
                {attachedGenerationLoss
                  ? t("browserViewer.thisChromeProfileIsLive")
                  : t("browserViewer.aBrowserAppearsHereWhen")}
              </p>
            </>
          )}
          {showAdvancedControls ? (
            <BrowserLaunchMenu
              attachedBridges={onlineAttachedBridges}
              attachedDevices={attached.devices}
              identities={profiles.identities}
              creating={creating}
              mutatingProfile={savingProfile}
              onCreate={createBrowser}
              onRestore={(identity) => updateProfile(identity, { status: "active" })}
              setupUrl={browserExtensionSetupUrl}
              extensionName={browserExtensionName}
              prominent
            />
          ) : null}
          {registry.error ? (
            <p className="mt-3 text-og-control text-og-danger">
              {t("browserViewer.couldNotLoadBrowsers")}
            </p>
          ) : null}
        </div>
      </BrowserFrame>
    );
  }

  return (
    <TooltipProvider delayDuration={400}>
      <div
        className={cn(
          "og-root relative flex h-full min-h-0 flex-col overflow-hidden bg-og-bg",
          className,
        )}
      >
        {showAdvancedControls ? (
          <BrowserToolbar
            sessions={liveSessions}
            relevantSessionIds={new Set(relevant.map((session) => session.id))}
            selectedSessionId={selection?.sessionId ?? null}
            identities={profiles.identities}
            attachedBridges={onlineAttachedBridges}
            attachedDevices={attached.devices}
            selectedProfile={selectedProfile}
            baseRevisionOrdinal={baseRevisionOrdinal}
            profileHistory={profileHistory}
            authConnections={selectedProfileAuth}
            creating={creating}
            savingProfile={savingProfile}
            refreshing={registry.refreshing || attached.refreshing}
            interventionCounts={interventionCounts}
            onSelect={(browserSessionId) =>
              selectBrowserSession({ sessionId: browserSessionId, pinned: true })
            }
            onFollow={() => {
              const preferred = relevant[0];
              if (preferred) selectBrowserSession({ sessionId: preferred.id, pinned: false });
            }}
            onCreate={createBrowser}
            onSaveProfile={saveProfileVersion}
            onUpdateProfile={updateProfile}
            onOpenProfileVersion={(identityId, baseRevisionId) =>
              createBrowser({ kind: "profile", identityId, baseRevisionId })
            }
            onRefresh={() => void Promise.all([registry.refresh(), attached.refresh()])}
            setupUrl={browserExtensionSetupUrl}
            extensionName={browserExtensionName}
          />
        ) : null}
        <InteractionInterventionBanner
          interventions={selectedInterventions}
          activeTargetId={browser.selectedTarget?.id ?? null}
          mutating={interventions.mutating}
          onOpen={(intervention) =>
            void browser
              .selectTarget(intervention.targetId)
              .catch((cause) => notifyError(cause, t("browserViewer.couldNotOpenTheRequested")))
          }
          onResolve={resolveIntervention}
        />
        {(!selectedRegistrySession || !controllerReady) && toolbarEnd ? (
          <BrowserChromeRow end={toolbarEnd} />
        ) : null}
        {!selectedRegistrySession ? (
          <BrowserUnselectedPanel
            unavailableBrowser={unavailableBrowser}
            peerCount={liveSessions.length}
            creating={creating}
            onCreate={() => createBrowser()}
          />
        ) : !controllerReady ? (
          <BrowserLifecyclePanel
            session={selectedRegistrySession}
            attempt={
              resumeAttempt?.sessionId === selectedRegistrySession.id ? resumeAttempt.attempt : null
            }
            onResume={() => void wakeBrowser(selectedRegistrySession, true)}
          />
        ) : (
          <>
            <BrowserTabs
              targets={browser.targets}
              selectedTargetId={browser.selectedTarget?.id ?? null}
              mutating={savingProfile}
              tabControl={browser.session?.capabilities.tabs === true}
              end={toolbarEnd}
              onSelect={(targetId) =>
                void browser
                  .selectTarget(targetId)
                  .catch((cause) => notifyError(cause, t("browserViewer.couldNotSwitchTabs")))
              }
              onClose={(targetId) =>
                void browser
                  .closeTarget(targetId)
                  .catch((cause) => notifyError(cause, t("browserViewer.couldNotCloseTheTab")))
              }
              onOpen={() =>
                void browser
                  .openTarget(HUMAN_BROWSER_HOME_URL)
                  .catch((cause) => notifyError(cause, t("browserViewer.couldNotOpenATab")))
              }
            />
            <BrowserAddressBar
              target={browser.selectedTarget}
              connectionState={displayConnectionState}
              errorCount={
                (browser.observation?.diagnostics.consoleErrorCount ?? 0) +
                (browser.observation?.diagnostics.pageErrorCount ?? 0) +
                (browser.observation?.diagnostics.failedRequestCount ?? 0)
              }
              diagnosticsOpen={diagnosticsView !== null}
              onOpenComputer={
                browser.session?.linkedComputerSessionId && onOpenComputer
                  ? () => {
                      const computerSessionId = browser.session?.linkedComputerSessionId;
                      if (computerSessionId) onOpenComputer(computerSessionId);
                    }
                  : undefined
              }
              onDiagnostics={
                showAdvancedControls
                  ? diagnosticsView
                    ? closeDiagnostics
                    : loadDiagnostics
                  : undefined
              }
              loading={browser.loading || browser.mutating || savingProfile}
              onNavigate={(url) =>
                void browser
                  .act({ type: "navigate", url })
                  .catch((cause) => notifyError(cause, t("browserViewer.couldNotNavigate")))
              }
              onHistory={async (direction) => {
                try {
                  const action = { type: "history", direction } as const;
                  if (receivedFrame) await browser.actFromFrame(action, receivedFrame);
                  else {
                    if (!browser.observation)
                      throw new Error("browser page is not ready for input");
                    await browser.actFromObservation(action, browser.observation);
                  }
                } catch (cause) {
                  notifyError(
                    cause,
                    direction === "back"
                      ? t("browserViewer.couldNotGoBack")
                      : t("browserViewer.couldNotGoForward"),
                  );
                }
              }}
              onReload={() => {
                const url = browser.selectedTarget?.url;
                if (url)
                  void browser
                    .act({ type: "navigate", url })
                    .catch((cause) => notifyError(cause, t("browserViewer.couldNotReload")));
              }}
            />
            {browser.inputFailure ? (
              <div
                role="alert"
                aria-label={t("browserViewer.browserInputStatus")}
                className="flex shrink-0 items-center gap-2.5 border-b border-og-border bg-og-surface-1 px-3 py-1.5"
              >
                <CircleAlertIcon
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-og-status-failed"
                />
                <p className="min-w-0 flex-1 truncate text-og-control text-og-fg">
                  <span className="font-medium">
                    {browser.inputFailure.state === "failed"
                      ? t("browserViewer.browserInputFailed")
                      : t("browserViewer.inputResultUnknown")}
                  </span>{" "}
                  <span className="text-og-fg-muted">
                    {t("browserViewer.inspectThePageBeforeContinuing")}
                  </span>
                </p>
                <button
                  type="button"
                  onClick={() => void browser.refresh()}
                  className="h-7 shrink-0 rounded-og-sm border border-og-border bg-og-bg px-2.5 text-og-control font-medium text-og-fg transition-colors hover:bg-og-surface-2"
                >
                  {t("browserViewer.checkBrowser")}
                </button>
              </div>
            ) : null}
            <div ref={viewportRef} className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
              <BrowserViewport
                // A new control scope must discard every buffered gesture and queued action.
                // A page load inside the same tab keeps the viewport (and its picture)
                // and drops buffered input itself when the picture's document changes.
                key={JSON.stringify([
                  selection?.sessionId,
                  browser.selectedTarget?.id,
                  browser.selectedTarget?.targetGeneration,
                  frames.attachment?.controllerGeneration,
                ])}
                focusHandoffRef={viewportFocusHandoffRef}
                focusScope={JSON.stringify([
                  selection?.sessionId,
                  browser.selectedTarget?.id,
                  browser.selectedTarget?.targetGeneration,
                ])}
                frame={displayedFrame}
                placeholderFrame={placeholderFrame}
                pageLoading={pageLoading}
                pageHint={pageHint}
                connectionState={displayConnectionState}
                supportsLiveFrames={supportsLiveFrames}
                connectionError={connectionError}
                streamFailure={frames.failure}
                streamError={frames.error}
                controlUnavailable={controlUnavailable}
                observation={browser.observation}
                mutating={browser.mutating || savingProfile}
                activityLabel={savingProfile ? t("browserViewer.savingBrowserVersion") : undefined}
                clipboardEnabled={browser.session?.capabilities.clipboard === true}
                inputBatchAttachment={frames.attachment}
                onAction={async (action, frame) => {
                  const focusedInput =
                    frame &&
                    action.type === "pointer" &&
                    action.action === "click" &&
                    (action.button === undefined || action.button === "left") &&
                    frames.attachment?.focusedInputObservations === true &&
                    frames.attachment.browserSessionId === frame.browserSessionId &&
                    frames.attachment.controllerGeneration === frame.controllerGeneration &&
                    frames.attachment.targetId === frame.targetId &&
                    Date.parse(frames.attachment.expiresAt) > Date.now();
                  const receipt = frame
                    ? await browser.actFromFrame(
                        action,
                        frame,
                        undefined,
                        focusedInput ? "input" : "none",
                      )
                    : await browser.act(action);
                  if (receipt.state !== "completed") {
                    throw new Error(t("browserViewer.browserInputDidNotComplete"));
                  }
                  return receipt;
                }}
                onReadClipboard={browser.readClipboard}
                onObserveForInput={browser.observeForInput}
                onSelectFromObservation={browser.actFromObservation}
                onReconnect={
                  selectedChromeGenerationLoss && showAdvancedControls
                    ? () => {
                        if (replacementChromeDevice) {
                          createBrowser({ kind: "attached", device: replacementChromeDevice });
                        }
                      }
                    : () => {
                        void browser.refresh();
                        frames.reconnect();
                      }
                }
                reconnectLabel={
                  selectedChromeGenerationLoss && showAdvancedControls && replacementChromeDevice
                    ? t("browserViewer.openAFreshConnectedChrome")
                    : undefined
                }
                reconnectMessage={
                  selectedChromeGenerationLoss
                    ? t("browserViewer.chromeReconnectedOpenAFresh")
                    : undefined
                }
                onError={(cause) => notifyError(cause, t("browserViewer.browserInputFailed2"))}
              />
              {showAdvancedControls && diagnosticsView ? (
                <BrowserDiagnosticsDrawer
                  session={browser.session}
                  profile={selectedProfile}
                  target={browser.selectedTarget}
                  observation={browser.observation}
                  baseRevisionOrdinal={baseRevisionOrdinal}
                  state={diagnosticsView}
                  downloads={downloads.downloads}
                  downloadsEnabled={browser.session?.capabilities.downloads === true}
                  downloadsLoading={downloads.loading}
                  downloadsRefreshing={downloads.refreshing}
                  downloadsError={downloads.error}
                  savingDownloadIds={downloads.savingDownloadIds}
                  onSaveDownload={saveDownload}
                  onRefreshDownloads={() => void downloads.refresh()}
                  onRefresh={refreshDiagnostics}
                  onClose={closeDiagnostics}
                />
              ) : null}
            </div>
          </>
        )}
      </div>
    </TooltipProvider>
  );
}
