import { describe, expect, jest, test } from "bun:test";
import { StreamFrame, StreamOpen, StreamOpenAck } from "@opengeni/agent-proto";
import { OpenGeniApiError, OpenGeniClient } from "@opengeni/sdk";
import type {
  AttachedBrowserBridge,
  AttachedBrowserDevice,
  BrowserActionRequest,
  BrowserActionReceipt,
  BrowserDownload,
  BrowserFrame,
  BrowserFrameMetadata,
  BrowserIdentity,
  BrowserObservation,
  BrowserRevision,
  BrowserSession,
  BrowserSessionAttachment,
  BrowserSessionMutationResponse,
  BrowserTarget,
  InteractionPlacement,
  InteractionIntervention,
  SiteAuthConnection,
} from "@opengeni/sdk/interaction";
import { act, useLayoutEffect } from "react";
import { browserKey, normalizeBrowserAddress } from "../src/components/browser-input";
import { BrowserViewer } from "../src/components/browser-viewer";
import { useAttachedBrowsers } from "../src/hooks/use-attached-browsers";
import type {
  BrowserFrameWebSocket,
  BrowserFrameWebSocketFactory,
} from "../src/hooks/use-browser-frame-stream";
import {
  BROWSER_FRAME_STALL_MS,
  useBrowserFrameStream,
} from "../src/hooks/use-browser-frame-stream";
import { useBrowserDownloads } from "../src/hooks/use-browser-downloads";
import { useBrowserSession } from "../src/hooks/use-browser-session";
import { useBrowserSessions } from "../src/hooks/use-browser-sessions";
import { fakeClient, SESSION_ID, WORKSPACE_ID } from "./fake-client";
import { actRun, flush, registerDom, renderComponent, renderHook } from "./render-hook";

registerDom({ clock: "virtual" });

const BROWSER_SESSION_ID = "44444444-4444-4444-8444-444444444444";
const PEER_BROWSER_SESSION_ID = "55555555-5555-4555-8555-555555555555";
const PEER_SESSION_ID = "33333333-3333-4333-8333-333333333333";
const ACCOUNT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SANDBOX_GROUP_ID = "66666666-6666-4666-8666-666666666666";
const OPERATION_ID = "77777777-7777-4777-8777-777777777777";
const BROWSER_IDENTITY_ID = "88888888-8888-4888-8888-888888888888";
const BROWSER_REVISION_ID = "99999999-9999-4999-8999-999999999999";
const COMPUTER_SESSION_ID = "abababab-abab-4bab-8bab-abababababab";
const NOW = "2026-08-09T12:00:00.000Z";

function browserDownload(overrides: Partial<BrowserDownload> = {}): BrowserDownload {
  return {
    id: "12121212-1212-4212-8212-121212121212",
    browserSessionId: BROWSER_SESSION_ID,
    controllerGeneration: "controller-1",
    targetId: "target-1",
    filename: "report.pdf",
    status: "completed",
    receivedBytes: 42_000,
    totalBytes: 42_000,
    sha256: "a".repeat(64),
    version: 1,
    startedAt: NOW,
    settledAt: NOW,
    failureCode: null,
    ...overrides,
  };
}

function attachedBrowserDevice(): AttachedBrowserDevice {
  return {
    id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    accountId: ACCOUNT_ID,
    workspaceId: WORKSPACE_ID,
    enrollmentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    name: "Work Chrome",
    profileLabel: "cloudgeni.ai",
    browserName: "Chrome",
    browserVersion: "151.0.0.0",
    extensionVersion: "1.0.0",
    platform: "macos",
    architecture: "arm64",
    state: "connected",
    connectionGeneration: "chrome-generation-1",
    inventoryRevision: 4,
    tabCount: 3,
    capabilities: {
      tabInventory: true,
      debuggerAttachment: true,
      semanticObservation: true,
      screenshots: true,
      liveFrames: true,
      humanInput: true,
      diagnostics: true,
      rawCdp: false,
      linkedComputer: true,
    },
    lastSeenAt: NOW,
    disconnectedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function attachedBrowserBridge(): AttachedBrowserBridge {
  return {
    enrollmentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    sandboxId: null,
    machineName: null,
    state: "online",
    bridgeGeneration: "bridge-generation-1",
    inventoryRevision: 4,
    connectedProfileCount: 0,
    lastSeenAt: NOW,
  };
}

function browserSession(
  id = BROWSER_SESSION_ID,
  associationSessionId = SESSION_ID,
  name = "Agent browser",
): BrowserSession {
  return {
    id,
    accountId: ACCOUNT_ID,
    workspaceId: WORKSPACE_ID,
    name,
    lifecycle: "active",
    placement: { kind: "sandbox_group", sandboxGroupId: SANDBOX_GROUP_ID },
    controller: {
      controllerId: "opengeni-browserd",
      controllerGeneration: "controller-1",
      placementInstanceId: "placement-1",
    },
    driverId: "opengeni.cdp.v1",
    engine: "chromium",
    engineVersion: "151",
    headless: true,
    identityId: null,
    baseRevisionId: null,
    networkRouteId: null,
    linkedComputerSessionId: null,
    capabilities: {
      semanticObservation: true,
      screenshots: true,
      liveFrames: true,
      humanInput: true,
      tabs: true,
      downloads: true,
      uploads: true,
      clipboard: true,
      permissions: true,
      diagnostics: true,
      rawCdp: false,
      linkedComputer: false,
      privateCheckpoint: true,
      identityPublication: false,
      parallelTargets: true,
    },
    associations: [
      {
        sessionId: associationSessionId,
        turnId: null,
        attemptId: null,
        relationship: "using",
        actorSubjectId: "user:test",
        lastUsedAt: NOW,
      },
    ],
    createdBySubjectId: "user:test",
    createdAt: NOW,
    lastUsedAt: NOW,
    failureCode: null,
  };
}

function lostConnectedBrowser(): BrowserSession {
  return {
    ...browserSession(),
    lifecycle: "lost",
    failureCode: "source_placement_changed",
    placement: { kind: "connected_machine", sandboxId: SANDBOX_GROUP_ID },
  };
}

function browserIdentity(): BrowserIdentity {
  return {
    id: BROWSER_IDENTITY_ID,
    accountId: ACCOUNT_ID,
    workspaceId: WORKSPACE_ID,
    name: "Work",
    status: "active",
    version: 1,
    defaultRevisionId: null,
    opensOn: null,
    headGeneration: 0,
    revisionCount: 0,
    createdBySubjectId: "user:test",
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function browserRevision(identity: BrowserIdentity, session: BrowserSession): BrowserRevision {
  return {
    id: BROWSER_REVISION_ID,
    accountId: ACCOUNT_ID,
    workspaceId: WORKSPACE_ID,
    identityId: identity.id,
    parentRevisionId: null,
    ordinal: 1,
    sourceBrowserSessionId: session.id,
    manifestDigest: "a".repeat(64),
    components: [
      {
        id: crypto.randomUUID(),
        kind: "chromium_profile",
        format: "opengeni.chromium-profile.v1+gzip+aes-256-gcm",
        artifactDigest: "b".repeat(64),
        sizeBytes: 1_024,
        materialization: {
          portability: "portable",
          reason: null,
          platform: "linux",
          architecture: "x64",
          engine: "chromium",
          engineVersion: "151",
          driverId: "opengeni.cdp.v1",
          driverSchemaVersion: 1,
          profileCrypto: "chromium_basic",
          providerId: null,
          placement: null,
        },
      },
    ],
    createdBySubjectId: "user:test",
    createdAt: NOW,
  };
}

function siteAuthConnection(
  identity: BrowserIdentity,
  overrides: Partial<SiteAuthConnection> = {},
): SiteAuthConnection {
  return {
    id: "12121212-abab-4bab-8bab-121212121212",
    accountId: ACCOUNT_ID,
    workspaceId: WORKSPACE_ID,
    name: "Google",
    accountLabel: "jorgen@cloudgeni.ai",
    origins: ["https://accounts.google.com"],
    loginUrl: "https://accounts.google.com/",
    verificationUrlPrefixes: ["https://myaccount.google.com/"],
    authorities: [
      {
        id: "kernel-managed",
        kind: "external_provider",
        label: "Kernel",
        adapterId: "kernel",
        connectionId: "managed-auth-1",
        credential: null,
      },
    ],
    methods: [
      {
        id: "passkey",
        kind: "passkey",
        label: "Passkey",
        authorityIds: ["kernel-managed"],
      },
    ],
    preferredIdentityId: identity.id,
    preferredPlacement: null,
    preferredNetworkRouteId: null,
    healthPolicy: {
      mode: "on_use",
      intervalSeconds: null,
      automaticRepair: false,
    },
    status: "active",
    verificationState: "needs_repair",
    lastVerifiedAt: null,
    lastVerifiedUrl: null,
    lastCheckedAt: NOW,
    nextCheckAt: null,
    maintenance: null,
    repairCode: "passkey_required",
    version: 1,
    createdBySubjectId: "user:test",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function target(
  browserSessionId = BROWSER_SESSION_ID,
  id = "target-1",
  documentGeneration = "document-1",
): BrowserTarget {
  return {
    id,
    browserSessionId,
    controllerGeneration: "controller-1",
    targetGeneration: `${id}-generation`,
    documentGeneration,
    kind: "page",
    title: "Opengeni",
    url: "https://opengeni.ai/",
    selected: true,
    attached: true,
    createdAt: NOW,
  };
}

function syntheticBrowserTarget(documentGeneration = "document-1"): BrowserTarget {
  return {
    ...target(BROWSER_SESSION_ID, "target-1", documentGeneration),
    title: "Fixture page",
    url: "https://example.test/",
  };
}

function observation(
  browserSessionId = BROWSER_SESSION_ID,
  browserTarget = target(browserSessionId),
): BrowserObservation {
  return {
    protocolVersion: 1,
    observationId: `observation-${browserTarget.documentGeneration}`,
    browserSessionId,
    target: browserTarget,
    frameId: `frame-${browserTarget.documentGeneration}`,
    semantic: {
      kind: "snapshot",
      roots: [
        {
          ref: "e1",
          role: "button",
          name: "Continue",
          states: [],
          actions: ["click"],
        },
      ],
      nodeCount: 1,
    },
    screenshot: null,
    focusedRef: null,
    changedRegions: [],
    diagnostics: {
      consoleErrorCount: 0,
      failedRequestCount: 0,
      downloadCount: 0,
      pageErrorCount: 0,
    },
    dialog: null,
    observedAt: NOW,
  };
}

function mutation(
  session = browserSession(),
  kind: BrowserSessionMutationResponse["operation"]["kind"] = "create",
  operationId = OPERATION_ID,
): BrowserSessionMutationResponse {
  return {
    session,
    operation: {
      operationId,
      resourceKind: "browser_session",
      resourceId: session.id,
      kind,
      state: "completed",
      replayed: false,
      error: null,
      createdAt: NOW,
      dispatchedAt: NOW,
      settledAt: NOW,
    },
  };
}

function receipt(current: BrowserObservation, operationId = OPERATION_ID): BrowserActionReceipt {
  return {
    protocolVersion: 1,
    operationId,
    browserSessionId: current.browserSessionId,
    controllerGeneration: current.target.controllerGeneration,
    targetId: current.target.id,
    state: "completed",
    dispatchedAt: NOW,
    settledAt: NOW,
    observation: current,
    error: null,
  };
}

function attachment(
  targetId: string,
  controllerGeneration = "controller-1",
): BrowserSessionAttachment {
  return {
    browserSessionId: BROWSER_SESSION_ID,
    controllerGeneration,
    targetId,
    stream: {
      kind: "direct_websocket",
      url: "wss://browser.example.test/v1/frames",
      protocols: ["opengeni.browser.v1", "opengeni.auth.super-secret"],
    },
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
  };
}

function intervention(overrides: Partial<InteractionIntervention> = {}): InteractionIntervention {
  return {
    id: "77777777-7777-4777-8777-777777777777",
    accountId: ACCOUNT_ID,
    workspaceId: WORKSPACE_ID,
    resourceKind: "browser_session",
    resourceId: BROWSER_SESSION_ID,
    targetId: "target-1",
    controllerGeneration: "controller-1",
    targetGeneration: "target-1-generation",
    documentGeneration: "document-1",
    kind: "manual_login",
    reason: "Sign in to continue checkout.",
    status: "open",
    authRunId: null,
    originatingSessionId: SESSION_ID,
    originatingTurnId: null,
    originatingAttemptId: null,
    originatingToolOperationId: null,
    responseActorSubjectId: null,
    version: 1,
    operationId: "88888888-8888-4888-8888-888888888888",
    expiresAt: "2026-08-10T12:15:00.000Z",
    createdAt: NOW,
    updatedAt: NOW,
    settledAt: null,
    ...overrides,
  };
}

let controlFailureCount = 0;

/** A connected machine's control-channel failure, as the API reports it. */
function controlFailure(
  status: number,
  controlFailureCode: "timeout" | "stream",
  retryable: boolean,
): OpenGeniApiError {
  controlFailureCount += 1;
  return new OpenGeniApiError(
    status,
    JSON.stringify({
      error: {
        status,
        code: "upstream_unavailable",
        message: "The connected machine could not open the browser live view stream.",
        retryable,
        requestId: `browser-request-${controlFailureCount}`,
        details: {
          interactionLayer: "connected_machine",
          interactionSurface: "browser",
          controlFailureCode,
          controlRequestId: `control-request-${controlFailureCount}`,
        },
      },
    }),
    { mutation: true },
  );
}

/** The SDK's error for a request whose response never arrived. */
function unconfirmedTransportFailure(): OpenGeniApiError {
  return new OpenGeniApiError(0, "", {
    code: "network_error",
    retryable: true,
    correlationId: "transport-request",
    outcomeUnknown: true,
    mutation: true,
    displayMessage: "The request could not be confirmed — reconcile before retrying.",
  });
}

function relayAttachment(targetId: string): BrowserSessionAttachment {
  return {
    browserSessionId: BROWSER_SESSION_ID,
    controllerGeneration: "controller-1",
    targetId,
    stream: {
      kind: "relay",
      url: "wss://relay.example.test/stream?opaque-routing-key",
      token: "ogs_test-relay-grant",
      channel: {
        channelId: "browser-channel-1",
        workspaceId: WORKSPACE_ID,
        agentId: "agent-1",
        kind: 3,
        port: 20_001,
      },
    },
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
  };
}

class FakeBrowserSocket {
  binaryType = "blob";
  readyState = 0;
  closed = false;
  sent: ArrayBuffer[] = [];
  private readonly listeners = new Map<string, Set<(event: any) => void>>();

  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {}

  addEventListener(type: string, listener: (event: any) => void): void {
    const listeners = this.listeners.get(type) ?? new Set<(event: any) => void>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: (event: any) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  send(data: ArrayBuffer): void {
    this.sent.push(data);
  }

  emit(type: string, event: any = {}): void {
    if (type === "open") this.readyState = 1;
    if (type === "close") this.readyState = 3;
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
}

describe("BrowserSession React resources", () => {
  test("discovers connected Chrome profile endpoints through the public client", async () => {
    const device = attachedBrowserDevice();
    const bridge = attachedBrowserBridge();
    const calls: unknown[] = [];
    const client = fakeClient({
      listAttachedBrowsers: async (_workspaceId, options) => {
        calls.push(options);
        return { revision: 7, bridges: [bridge], devices: [device] };
      },
    });
    const hook = await renderHook(
      () =>
        useAttachedBrowsers({
          client,
          workspaceId: WORKSPACE_ID,
          pollIntervalMs: 60_000,
        }),
      undefined,
    );
    await flush(20);

    expect(hook.result.current.revision).toBe(7);
    expect(hook.result.current.bridges).toEqual([bridge]);
    expect(hook.result.current.devices).toEqual([device]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ includeDisconnected: false });
    await hook.unmount();
  });

  test("discovers current-agent and peer browsers without hiding either", async () => {
    const current = browserSession();
    const peer = browserSession(PEER_BROWSER_SESSION_ID, PEER_SESSION_ID, "Peer browser");
    const created = browserSession(
      "88888888-8888-4888-8888-888888888888",
      SESSION_ID,
      "Second browser",
    );
    const client = fakeClient({
      listBrowserSessions: async () => ({
        revision: 3,
        sessions: [peer, current],
      }),
      createBrowserSession: async () => mutation(created),
    });
    const hook = await renderHook(
      () =>
        useBrowserSessions({
          client,
          workspaceId: WORKSPACE_ID,
          sessionId: SESSION_ID,
          pollIntervalMs: 60_000,
        }),
      undefined,
    );
    await flush(20);

    expect(hook.result.current.sessions.map((session) => session.id).sort()).toEqual(
      [BROWSER_SESSION_ID, PEER_BROWSER_SESSION_ID].sort(),
    );
    expect(hook.result.current.relevantSessions.map((session) => session.id)).toEqual([
      BROWSER_SESSION_ID,
    ]);

    await actRun(async () => {
      await hook.result.current.create({
        sessionId: SESSION_ID,
        name: "Second browser",
      });
    });
    expect(hook.result.current.sessions.some((session) => session.id === created.id)).toBe(true);
    await hook.unmount();
  });

  test("merges suspended and resumed lifecycle state immediately", async () => {
    const active = browserSession();
    const suspended: BrowserSession = {
      ...active,
      lifecycle: "suspended",
      controller: null,
    };
    const resumed: BrowserSession = {
      ...active,
      controller: {
        ...active.controller!,
        controllerGeneration: "controller-2",
      },
    };
    const calls: Array<{ kind: "suspend" | "resume"; operationId: string }> = [];
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [active] }),
      suspendBrowserSession: async (_workspaceId, _browserSessionId, request) => {
        calls.push({ kind: "suspend", operationId: request.operationId });
        return mutation(suspended, "suspend", request.operationId);
      },
      resumeBrowserSession: async (_workspaceId, _browserSessionId, request) => {
        calls.push({ kind: "resume", operationId: request.operationId });
        return mutation(resumed, "resume", request.operationId);
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserSessions({
          client,
          workspaceId: WORKSPACE_ID,
          sessionId: SESSION_ID,
          pollIntervalMs: 60_000,
        }),
      undefined,
    );
    await flush(20);

    await actRun(async () => {
      await hook.result.current.suspend(BROWSER_SESSION_ID, "suspend-operation");
    });
    expect(hook.result.current.sessions[0]?.lifecycle).toBe("suspended");
    await actRun(async () => {
      await hook.result.current.resume(BROWSER_SESSION_ID, "resume-operation");
    });
    expect(hook.result.current.sessions[0]?.lifecycle).toBe("active");
    expect(hook.result.current.sessions[0]?.controller?.controllerGeneration).toBe("controller-2");
    expect(calls).toEqual([
      { kind: "suspend", operationId: "suspend-operation" },
      { kind: "resume", operationId: "resume-operation" },
    ]);
    await hook.unmount();
  });

  test("lists exact downloads and preserves one save operation across an ambiguous retry", async () => {
    const download = browserDownload();
    const operationIds: string[] = [];
    let saveAttempts = 0;
    const client = fakeClient({
      listBrowserDownloads: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        downloads: [download],
      }),
      saveBrowserDownload: async (_workspaceId, _browserSessionId, _downloadId, request) => {
        operationIds.push(request.operationId);
        saveAttempts += 1;
        if (saveAttempts === 1) throw new Error("connection closed after dispatch");
        return {
          download,
          destinationPath: request.destinationPath,
          fileId: "13131313-1313-4313-8313-131313131313",
          operationId: request.operationId,
          replayed: true,
        };
      },
    });
    const hook = await renderHook(
      (enabled: boolean) =>
        useBrowserDownloads({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          enabled,
          pollIntervalMs: 60_000,
        }),
      true as boolean,
    );
    await flush(20);

    expect(hook.result.current.downloads).toEqual([download]);
    let firstError: unknown;
    await actRun(async () => {
      try {
        await hook.result.current.saveToWorkspace(download.id, "reports/report.pdf");
      } catch (cause) {
        firstError = cause;
      }
    });
    expect(firstError).toBeInstanceOf(Error);
    await hook.rerender(false);
    await hook.rerender(true);
    await flush(20);
    const response = await actRun(
      async () => await hook.result.current.saveToWorkspace(download.id, "reports/report.pdf"),
    );
    expect(response.replayed).toBe(true);
    expect(operationIds).toHaveLength(2);
    expect(operationIds[0]).toBe(operationIds[1]);
    expect(hook.result.current.savingDownloadIds).toEqual([]);
    await hook.unmount();
  });

  test("uses each completed action observation immediately for the next fence", async () => {
    const calls: Array<{
      targetId: string;
      expectedTargetGeneration: string | undefined;
      expectedDocumentGeneration: string | null | undefined;
      expectedFrameId: string | null | undefined;
    }> = [];
    const firstTarget = target();
    const firstObservation = observation(BROWSER_SESSION_ID, firstTarget);
    let generation = 1;
    const client = fakeClient({
      getBrowserSession: async () => browserSession(),
      listBrowserTargets: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [firstTarget],
      }),
      observeBrowserTarget: async () => firstObservation,
      actInBrowser: async (_workspaceId, _browserSessionId, request) => {
        calls.push({
          targetId: request.targetId,
          expectedTargetGeneration: request.expectedTargetGeneration,
          expectedDocumentGeneration: request.expectedDocumentGeneration,
          expectedFrameId: request.expectedFrameId,
        });
        generation += 1;
        return receipt(
          observation(
            BROWSER_SESSION_ID,
            target(BROWSER_SESSION_ID, "target-1", `document-${generation}`),
          ),
          request.operationId,
        );
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserSession({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          pollIntervalMs: 60_000,
        }),
      undefined,
    );
    await flush(20);

    await actRun(async () => {
      await hook.result.current.act({ type: "press", key: "Tab" });
      // React has not been given an intermediate act boundary. The hook must use
      // the first receipt directly, not a stale render closure.
      await hook.result.current.act({ type: "press", key: "Enter" });
      const displayedFrame: BrowserFrame = {
        frameId: "shown-frame",
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targetId: "shown-target",
        targetGeneration: "shown-target-generation",
        documentGeneration: "shown-document-generation",
        sequence: 42,
        mediaType: "image/png",
        width: 1,
        height: 1,
        deviceScaleFactor: 1,
        scrollX: 0,
        scrollY: 0,
        data: new Uint8Array([1]),
        capturedAt: NOW,
      };
      await hook.result.current.actFromFrame(
        { type: "pointer", action: "click", x: 0, y: 0 },
        displayedFrame,
      );
    });
    expect(calls).toEqual([
      {
        targetId: "target-1",
        expectedTargetGeneration: "target-1-generation",
        expectedDocumentGeneration: "document-1",
        expectedFrameId: "frame-document-1",
      },
      {
        targetId: "target-1",
        expectedTargetGeneration: "target-1-generation",
        expectedDocumentGeneration: "document-2",
        expectedFrameId: "frame-document-2",
      },
      {
        targetId: "shown-target",
        expectedTargetGeneration: "shown-target-generation",
        expectedDocumentGeneration: "shown-document-generation",
        expectedFrameId: "shown-frame",
      },
    ]);
    await hook.unmount();
  });

  test("uses the document found by a selected refresh observation for non-frame actions", async () => {
    const listed = target();
    const observed = target(BROWSER_SESSION_ID, listed.id, "document-2");
    const requests: BrowserActionRequest[] = [];
    const client = fakeClient({
      getBrowserSession: async () => browserSession(),
      listBrowserTargets: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [listed],
      }),
      observeBrowserTarget: async () => observation(BROWSER_SESSION_ID, observed),
      actInBrowser: async (_workspaceId, _browserId, request) => {
        requests.push(request);
        return receipt(observation(BROWSER_SESSION_ID, observed), request.operationId);
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserSession({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          pollIntervalMs: 60_000,
        }),
      undefined,
    );
    try {
      await flush();
      await actRun(() => hook.result.current.refresh());
      expect(hook.result.current.observation?.target.documentGeneration).toBe("document-2");
      await actRun(() =>
        hook.result.current.act({
          type: "navigate",
          url: "https://example.test/next",
        }),
      );
      expect(requests[0]!.expectedDocumentGeneration).toBe("document-2");
      expect(hook.result.current.selectedTarget?.documentGeneration).toBe("document-2");
    } finally {
      await hook.unmount();
    }
  });

  test("closing a tab preserves the document found by its new selected observation", async () => {
    const first = target();
    const listed = target(BROWSER_SESSION_ID, "target-2");
    const observed = target(BROWSER_SESSION_ID, listed.id, "document-2");
    const requests: BrowserActionRequest[] = [];
    const client = fakeClient({
      getBrowserSession: async () => browserSession(),
      listBrowserTargets: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [first, listed],
      }),
      observeBrowserTarget: async (_workspace, _browser, id) =>
        observation(BROWSER_SESSION_ID, id === first.id ? first : observed),
      closeBrowserTarget: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [listed],
      }),
      actInBrowser: async (_workspaceId, _browserId, request) => {
        requests.push(request);
        return receipt(observation(BROWSER_SESSION_ID, observed), request.operationId);
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserSession({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          pollIntervalMs: 60_000,
        }),
      undefined,
    );
    try {
      await flush();
      await actRun(() => hook.result.current.closeTarget(first.id));
      await actRun(() =>
        hook.result.current.act({
          type: "navigate",
          url: "https://example.test/next",
        }),
      );
      expect(requests).toHaveLength(1);
      expect(requests[0]!.targetId).toBe(listed.id);
      expect(requests[0]!.expectedDocumentGeneration).toBe("document-2");
      expect(hook.result.current.selectedTarget?.documentGeneration).toBe("document-2");
    } finally {
      await hook.unmount();
    }
  });

  test.each(["inventory", "observation"] as const)(
    "a late %s refresh cannot regress the document established by an action receipt",
    async (stage) => {
      const original = target();
      const navigated = target(BROWSER_SESSION_ID, original.id, "document-2");
      const requests: BrowserActionRequest[] = [];
      const inventory = {
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [original],
      };
      let hold = false;
      let finishInventory!: (value: typeof inventory) => void;
      let finishObservation!: (value: BrowserObservation) => void;
      const client = fakeClient({
        getBrowserSession: async () => browserSession(),
        listBrowserTargets: async () =>
          hold && stage === "inventory"
            ? await new Promise<typeof inventory>((resolve) => {
                finishInventory = resolve;
              })
            : inventory,
        observeBrowserTarget: async () =>
          hold && stage === "observation"
            ? await new Promise<BrowserObservation>((resolve) => {
                finishObservation = resolve;
              })
            : observation(BROWSER_SESSION_ID, original),
        actInBrowser: async (_workspaceId, _browserId, request) => {
          requests.push(request);
          return receipt(observation(BROWSER_SESSION_ID, navigated), request.operationId);
        },
      });
      const hook = await renderHook(
        () =>
          useBrowserSession({
            client,
            workspaceId: WORKSPACE_ID,
            browserSessionId: BROWSER_SESSION_ID,
            pollIntervalMs: 60_000,
          }),
        undefined,
      );
      try {
        await flush();
        hold = true;
        let refreshing!: Promise<void>;
        await actRun(() => {
          refreshing = hook.result.current.refresh();
        });
        await flush();
        await actRun(() =>
          hook.result.current.act({
            type: "navigate",
            url: "https://example.test/current",
          }),
        );
        await actRun(async () => {
          if (stage === "inventory") finishInventory(inventory);
          else finishObservation(observation(BROWSER_SESSION_ID, original));
          await refreshing;
        });
        expect(hook.result.current.selectedTarget?.documentGeneration).toBe("document-2");
        expect(hook.result.current.observation?.target.documentGeneration).toBe("document-2");
        await actRun(() =>
          hook.result.current.act({
            type: "navigate",
            url: "https://example.test/next",
          }),
        );
        expect(requests[1]!.expectedDocumentGeneration).toBe("document-2");
      } finally {
        await hook.unmount();
      }
    },
  );

  test("late action observations cannot retarget navigation after switching tabs", async () => {
    const first = target();
    const second = target(BROWSER_SESSION_ID, "target-2");
    const requests: BrowserActionRequest[] = [];
    let finish!: (value: BrowserActionReceipt) => void;
    const client = fakeClient({
      getBrowserSession: async () => browserSession(),
      listBrowserTargets: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [first, second],
      }),
      observeBrowserTarget: async () => observation(BROWSER_SESSION_ID, first),
      selectBrowserTarget: async () => observation(BROWSER_SESSION_ID, second),
      actInBrowser: async (_workspaceId, _browserId, request) => {
        requests.push(request);
        if (requests.length === 1)
          return new Promise<BrowserActionReceipt>((resolve) => {
            finish = resolve;
          });
        return receipt(observation(BROWSER_SESSION_ID, second), request.operationId);
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserSession({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          pollIntervalMs: 60_000,
        }),
      undefined,
    );
    try {
      await flush();
      let pending!: Promise<BrowserActionReceipt>;
      await actRun(() => {
        pending = hook.result.current.act({ type: "press", key: "Enter" });
      });
      await actRun(() => hook.result.current.selectTarget(second.id));
      await actRun(async () => {
        finish(
          receipt(
            observation(BROWSER_SESSION_ID, target(BROWSER_SESSION_ID, first.id, "document-2")),
            requests[0]!.operationId,
          ),
        );
        await pending;
      });
      expect(hook.result.current.selectedTarget?.id).toBe(second.id);
      expect(hook.result.current.observation?.target.id).toBe(second.id);
      await actRun(() =>
        hook.result.current.act({
          type: "navigate",
          url: "https://example.test/next",
        }),
      );
      expect(requests.map((request) => request.targetId)).toEqual([first.id, second.id]);
      expect(requests[1]!.expectedDocumentGeneration).toBe(second.documentGeneration);
    } finally {
      await hook.unmount();
    }
  });

  test("late action observations cannot replace a browser with the same target ID", async () => {
    let finish!: (value: BrowserActionReceipt) => void;
    const requests: Array<{
      browserId: string;
      request: BrowserActionRequest;
    }> = [];
    const client = fakeClient({
      getBrowserSession: async (_workspaceId, id) => browserSession(id),
      listBrowserTargets: async (_workspaceId, id) => ({
        browserSessionId: id,
        controllerGeneration: "controller-1",
        targets: [target(id)],
      }),
      observeBrowserTarget: async (_workspaceId, id) => observation(id),
      actInBrowser: async (_workspaceId, browserId, request) => {
        requests.push({ browserId, request });
        if (requests.length === 1)
          return new Promise<BrowserActionReceipt>((resolve) => {
            finish = resolve;
          });
        return receipt(observation(browserId), request.operationId);
      },
    });
    const hook = await renderHook(
      ({ id }: { id: string }) =>
        useBrowserSession({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: id,
          pollIntervalMs: 60_000,
        }),
      { id: BROWSER_SESSION_ID },
    );
    try {
      await flush();
      let pending!: Promise<BrowserActionReceipt>;
      await actRun(() => {
        pending = hook.result.current.act({ type: "press", key: "Enter" });
      });
      await hook.rerender({ id: PEER_BROWSER_SESSION_ID });
      await flush();
      await actRun(async () => {
        finish(receipt(observation(), requests[0]!.request.operationId));
        await pending;
      });
      expect(hook.result.current.observation?.browserSessionId).toBe(PEER_BROWSER_SESSION_ID);
      await actRun(() =>
        hook.result.current.act({
          type: "navigate",
          url: "https://example.test/next",
        }),
      );
      expect(requests.map((request) => request.browserId)).toEqual([
        BROWSER_SESSION_ID,
        PEER_BROWSER_SESSION_ID,
      ]);
      expect(hook.result.current.observation?.browserSessionId).toBe(PEER_BROWSER_SESSION_ID);
    } finally {
      await hook.unmount();
    }
  });

  test.each(["client", "workspace"] as const)(
    "late old receipts cannot enter a replacement %s with reused page identities",
    async (replacement) => {
      const nextWorkspace = "22222222-2222-4222-8222-222222222222";
      const oldView = {
        ...observation(BROWSER_SESSION_ID, syntheticBrowserTarget()),
        frameId: "frame-old-source",
      };
      const newView = {
        ...observation(BROWSER_SESSION_ID, syntheticBrowserTarget()),
        frameId: "frame-new-source",
      };
      let finish!: (value: BrowserActionReceipt) => void;
      let oldRequest!: BrowserActionRequest;
      const nextRequests: BrowserActionRequest[] = [];
      const makeClient = (newSource: boolean) =>
        fakeClient({
          getBrowserSession: async (workspaceId) => ({
            ...browserSession(),
            workspaceId,
          }),
          listBrowserTargets: async () => ({
            browserSessionId: BROWSER_SESSION_ID,
            controllerGeneration: "controller-1",
            targets: [syntheticBrowserTarget()],
          }),
          observeBrowserTarget: async (workspace) =>
            newSource || workspace === nextWorkspace ? newView : oldView,
          actInBrowser: async (workspace, _browser, request) => {
            if (!newSource && workspace !== nextWorkspace && !oldRequest) {
              oldRequest = request;
              return await new Promise<BrowserActionReceipt>((resolve) => {
                finish = resolve;
              });
            }
            nextRequests.push(request);
            return receipt(newView, request.operationId);
          },
        });
      const oldClient = makeClient(false);
      const initial = { client: oldClient, workspaceId: WORKSPACE_ID };
      const hook = await renderHook(
        (props: typeof initial) =>
          useBrowserSession({
            ...props,
            browserSessionId: BROWSER_SESSION_ID,
            pollIntervalMs: 60_000,
          }),
        initial,
      );
      try {
        await flush();
        const oldAct = hook.result.current.act;
        let pending!: Promise<BrowserActionReceipt>;
        await actRun(() => {
          pending = oldAct({
            type: "navigate",
            url: "https://example.test/old-navigation",
          });
        });
        await hook.rerender({
          client: replacement === "client" ? makeClient(true) : oldClient,
          workspaceId: replacement === "workspace" ? nextWorkspace : WORKSPACE_ID,
        });
        await flush();
        expect(hook.result.current.observation?.frameId).toBe("frame-new-source");
        await actRun(async () => {
          finish(
            receipt(
              {
                ...observation(BROWSER_SESSION_ID, syntheticBrowserTarget("document-2")),
                frameId: "frame-old-navigation",
              },
              oldRequest.operationId,
            ),
          );
          expect((await pending).state).toBe("completed");
        });
        expect(hook.result.current.observation?.frameId).toBe("frame-new-source");
        await expect(oldAct({ type: "press", key: "Enter" })).rejects.toThrow(
          "source is no longer selected",
        );
        await actRun(() => hook.result.current.act({ type: "press", key: "Tab" }));
        expect(nextRequests).toHaveLength(1);
        expect(nextRequests[0]?.expectedDocumentGeneration).toBe("document-1");
        expect(nextRequests[0]?.expectedFrameId).toBe("frame-new-source");
      } finally {
        await hook.unmount();
      }
    },
  );

  test.each(["client", "workspace"] as const)(
    "a replacement %s cannot paint or dispatch earlier page authority during layout",
    async (replacement) => {
      let finishInventory!: (value: {
        browserSessionId: string;
        controllerGeneration: string;
        targets: BrowserTarget[];
      }) => void;
      let holdInventory = false;
      let inventorySignal: AbortSignal | undefined;
      let transportCalls = 0;
      const makeClient = () =>
        fakeClient({
          getBrowserSession: async (workspaceId) => ({
            ...browserSession(),
            workspaceId,
          }),
          listBrowserTargets: async (_workspace, _browser, options) => {
            if (holdInventory) {
              inventorySignal = options?.signal;
              return await new Promise<{
                browserSessionId: string;
                controllerGeneration: string;
                targets: BrowserTarget[];
              }>((resolve) => {
                finishInventory = resolve;
              });
            }
            return {
              browserSessionId: BROWSER_SESSION_ID,
              controllerGeneration: "controller-1",
              targets: [syntheticBrowserTarget()],
            };
          },
          observeBrowserTarget: async () =>
            observation(BROWSER_SESSION_ID, syntheticBrowserTarget()),
          selectBrowserTarget: async () => {
            transportCalls += 1;
            return observation(BROWSER_SESSION_ID, syntheticBrowserTarget());
          },
          actInBrowser: async (_workspace, _browser, request) => {
            transportCalls += 1;
            return receipt(
              observation(BROWSER_SESSION_ID, syntheticBrowserTarget()),
              request.operationId,
            );
          },
        });
      const client = makeClient();
      const initial = { client, workspaceId: WORKSPACE_ID, changed: false };
      let layoutState:
        | { target: BrowserTarget | null; view: BrowserObservation | null }
        | undefined;
      let layoutAction!: Promise<string>;
      let layoutAttempted = false;
      const hook = await renderHook((props: typeof initial) => {
        const result = useBrowserSession({
          ...props,
          browserSessionId: BROWSER_SESSION_ID,
          pollIntervalMs: 60_000,
        });
        useLayoutEffect(() => {
          if (props.changed && !layoutAttempted) {
            layoutAttempted = true;
            layoutState = {
              target: result.selectedTarget,
              view: result.observation,
            };
            layoutAction = result.act({ type: "press", key: "Enter" }).then(
              () => "dispatched",
              (cause: Error) => cause.message,
            );
          }
        }, [props.changed, result]);
        return result;
      }, initial);
      try {
        await flush();
        expect(hook.result.current.observation).not.toBeNull();
        const oldSelect = hook.result.current.selectTarget;
        const oldRefresh = hook.result.current.refresh;
        holdInventory = true;
        await hook.rerenderThroughLayout({
          client: replacement === "client" ? makeClient() : client,
          workspaceId:
            replacement === "workspace" ? "22222222-2222-4222-8222-222222222222" : WORKSPACE_ID,
          changed: true,
        });
        expect(layoutState).toEqual({ target: null, view: null });
        expect(await layoutAction).toContain("not ready for input");
        await flush();
        expect(inventorySignal?.aborted).toBe(false);
        await expect(oldSelect("target-1")).rejects.toThrow("source is no longer selected");
        await oldRefresh();
        expect(inventorySignal?.aborted).toBe(false);
        expect(transportCalls).toBe(0);
        await actRun(() =>
          finishInventory({
            browserSessionId: BROWSER_SESSION_ID,
            controllerGeneration: "controller-1",
            targets: [syntheticBrowserTarget()],
          }),
        );
        expect(hook.result.current.observation?.frameId).toBe("frame-document-1");
      } finally {
        await hook.unmount();
      }
    },
  );

  test.each(["client", "workspace", "enabled"] as const)(
    "a %s round trip cannot revive a pending earlier action reply",
    async (transition) => {
      let finish!: (value: BrowserActionReceipt) => void;
      let request!: BrowserActionRequest;
      const client = fakeClient({
        getBrowserSession: async (workspaceId) => ({
          ...browserSession(),
          workspaceId,
        }),
        listBrowserTargets: async () => ({
          browserSessionId: BROWSER_SESSION_ID,
          controllerGeneration: "controller-1",
          targets: [syntheticBrowserTarget()],
        }),
        observeBrowserTarget: async () => observation(BROWSER_SESSION_ID, syntheticBrowserTarget()),
        actInBrowser: async (_workspace, _browser, value) => {
          request = value;
          return await new Promise<BrowserActionReceipt>((resolve) => {
            finish = resolve;
          });
        },
      });
      const initial = { client, workspaceId: WORKSPACE_ID, enabled: true };
      const hook = await renderHook(
        (props: typeof initial) =>
          useBrowserSession({
            ...props,
            browserSessionId: BROWSER_SESSION_ID,
            pollIntervalMs: 60_000,
          }),
        initial,
      );
      try {
        await flush();
        const oldAct = hook.result.current.act;
        let pending!: Promise<BrowserActionReceipt>;
        await actRun(() => {
          pending = oldAct({ type: "press", key: "Enter" });
        });
        await hook.rerender({
          ...initial,
          ...(transition === "client" ? { client: fakeClient({ ...client }) } : {}),
          ...(transition === "workspace"
            ? { workspaceId: "22222222-2222-4222-8222-222222222222" }
            : {}),
          ...(transition === "enabled" ? { enabled: false } : {}),
        });
        await hook.rerender(initial);
        await flush();
        expect(hook.result.current.observation?.frameId).toBe("frame-document-1");
        await actRun(async () => {
          finish(
            receipt(
              observation(BROWSER_SESSION_ID, syntheticBrowserTarget("document-2")),
              request.operationId,
            ),
          );
          await pending;
        });
        expect(hook.result.current.observation?.frameId).toBe("frame-document-1");
        await expect(oldAct({ type: "press", key: "Tab" })).rejects.toThrow(
          "source is no longer selected",
        );
      } finally {
        await hook.unmount();
      }
    },
  );

  test.each([
    ["targetGeneration", false],
    ["controllerGeneration", false],
    ["controllerGeneration", true],
  ] as const)(
    "a mutated %s record cannot rewrite a captured action fence",
    async (field, shared) => {
      const reused = syntheticBrowserTarget();
      const late = {
        ...observation(BROWSER_SESSION_ID, shared ? reused : { ...reused }),
        frameId: "frame-late-reply",
      };
      let finish!: (value: BrowserActionReceipt) => void;
      let request!: BrowserActionRequest;
      const client = fakeClient({
        getBrowserSession: async (workspaceId) => ({
          ...browserSession(),
          workspaceId,
        }),
        listBrowserTargets: async () => ({
          browserSessionId: BROWSER_SESSION_ID,
          controllerGeneration: "controller-1",
          targets: [reused],
        }),
        observeBrowserTarget: async () => observation(BROWSER_SESSION_ID, reused),
        actInBrowser: async (_workspace, _browser, value) => {
          request = value;
          return await new Promise<BrowserActionReceipt>((resolve) => {
            finish = resolve;
          });
        },
      });
      const hook = await renderHook(
        () =>
          useBrowserSession({
            client,
            workspaceId: WORKSPACE_ID,
            browserSessionId: BROWSER_SESSION_ID,
            pollIntervalMs: 60_000,
          }),
        undefined,
      );
      try {
        await flush();
        let pending!: Promise<BrowserActionReceipt>;
        await actRun(() => {
          pending = hook.result.current.act({ type: "press", key: "Enter" });
        });
        reused[field] = field === "controllerGeneration" ? "controller-2" : "target-generation-2";
        await actRun(async () => {
          finish(receipt(late, request.operationId));
          await pending;
        });
        expect(hook.result.current.observation?.frameId).toBe("frame-document-1");
      } finally {
        await hook.unmount();
      }
    },
  );

  test("late action observations cannot regress a newer document discovered by refresh", async () => {
    let current = target();
    let finish!: (value: BrowserActionReceipt) => void;
    const requests: BrowserActionRequest[] = [];
    const client = fakeClient({
      getBrowserSession: async () => browserSession(),
      listBrowserTargets: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [current],
      }),
      observeBrowserTarget: async () => observation(BROWSER_SESSION_ID, current),
      actInBrowser: async (_workspaceId, _browserId, request) => {
        requests.push(request);
        if (requests.length === 1)
          return new Promise<BrowserActionReceipt>((resolve) => {
            finish = resolve;
          });
        return receipt(observation(BROWSER_SESSION_ID, current), request.operationId);
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserSession({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          pollIntervalMs: 60_000,
        }),
      undefined,
    );
    try {
      await flush();
      let pending!: Promise<BrowserActionReceipt>;
      await actRun(() => {
        pending = hook.result.current.act({ type: "press", key: "Enter" });
      });
      current = target(BROWSER_SESSION_ID, "target-1", "document-3");
      await actRun(() => hook.result.current.refresh());
      await actRun(async () => {
        finish(
          receipt(
            observation(BROWSER_SESSION_ID, target(BROWSER_SESSION_ID, "target-1", "document-2")),
            requests[0]!.operationId,
          ),
        );
        await pending;
      });
      expect(hook.result.current.observation?.target.documentGeneration).toBe("document-3");
      await actRun(() =>
        hook.result.current.act({
          type: "navigate",
          url: "https://example.test/next",
        }),
      );
      expect(requests[1]!.expectedDocumentGeneration).toBe("document-3");
    } finally {
      await hook.unmount();
    }
  });

  test("lets the controller settle human input without a shorter UI deadline", async () => {
    const currentTarget = target();
    const currentObservation = observation(BROWSER_SESSION_ID, currentTarget);
    let settle!: (value: BrowserActionReceipt) => void;
    let requestOptions: unknown = "not-called";
    const client = fakeClient({
      getBrowserSession: async () => browserSession(),
      listBrowserTargets: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [currentTarget],
      }),
      observeBrowserTarget: async () => currentObservation,
      actInBrowser: async (_workspaceId, _browserSessionId, request, options) => {
        requestOptions = options;
        return await new Promise<BrowserActionReceipt>((resolve) => {
          settle = resolve;
        });
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserSession({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          pollIntervalMs: 60_000,
        }),
      undefined,
    );
    await flush(20);

    const pending = hook.result.current.act({
      type: "clipboard",
      operation: "paste",
      text: "x",
    });
    await flush(5);
    expect(requestOptions).toBeUndefined();

    settle(receipt(currentObservation));
    await actRun(async () => await pending);
    expect(hook.result.current.error).toBeNull();
    await hook.unmount();
  });

  test("reconciles a tab that disappears between inventory and selection", async () => {
    const stale = target(BROWSER_SESSION_ID, "stale-target");
    const live = target(BROWSER_SESSION_ID, "live-target");
    let inventoryCalls = 0;
    const selectionCalls: string[] = [];
    const client = fakeClient({
      getBrowserSession: async () => browserSession(),
      listBrowserTargets: async () => {
        inventoryCalls += 1;
        return {
          browserSessionId: BROWSER_SESSION_ID,
          controllerGeneration: "controller-1",
          targets: inventoryCalls === 1 ? [stale] : [live],
        };
      },
      observeBrowserTarget: async (_workspaceId, _browserSessionId, targetId) =>
        observation(BROWSER_SESSION_ID, targetId === live.id ? live : stale),
      selectBrowserTarget: async (_workspaceId, _browserSessionId, targetId) => {
        selectionCalls.push(targetId);
        if (targetId === stale.id) {
          throw new OpenGeniApiError(
            404,
            JSON.stringify({
              error: {
                code: "target_not_found",
                message: "browser target does not exist",
              },
            }),
          );
        }
        return observation(BROWSER_SESSION_ID, live);
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserSession({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          pollIntervalMs: 60_000,
        }),
      undefined,
    );
    await flush(20);

    const selected = await actRun(async () => await hook.result.current.selectTarget(stale.id));
    expect(selected.id).toBe(live.id);
    expect(selectionCalls).toEqual([stale.id, live.id]);
    expect(inventoryCalls).toBe(2);
    expect(hook.result.current.selectedTarget?.id).toBe(live.id);
    expect(hook.result.current.error).toBeNull();
    await hook.unmount();
  });
  test("keeps tab inventory polling while semantic observation is paused and refreshes on fallback", async () => {
    let inventoryCalls = 0;
    let observationCalls = 0;
    let currentTarget = target();
    const client = fakeClient({
      getBrowserSession: async () => browserSession(),
      listBrowserTargets: async () => {
        inventoryCalls += 1;
        return {
          browserSessionId: BROWSER_SESSION_ID,
          controllerGeneration: "controller-1",
          targets: [currentTarget],
        };
      },
      observeBrowserTarget: async () => {
        observationCalls += 1;
        return observation(BROWSER_SESSION_ID, currentTarget);
      },
    });
    const props = (semanticObservationEnabled: boolean, pollIntervalMs = 750) => ({
      client,
      workspaceId: WORKSPACE_ID,
      browserSessionId: BROWSER_SESSION_ID,
      pollIntervalMs,
      semanticObservationEnabled,
    });
    const hook = await renderHook(
      (options: ReturnType<typeof props>) => useBrowserSession(options),
      props(true),
    );
    await flush(20);
    expect(observationCalls).toBe(1);

    jest.useFakeTimers();
    try {
      // Changing the interval installs the timer under the fake clock.
      await hook.rerender(props(false, 760));
      await actRun(async () => {
        jest.advanceTimersByTime(800);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(inventoryCalls).toBeGreaterThan(1);
      expect(observationCalls).toBe(1);
      expect(hook.result.current.observation?.target.id).toBe(currentTarget.id);

      currentTarget = target(BROWSER_SESSION_ID, "target-1", "document-2");
      await actRun(async () => {
        jest.advanceTimersByTime(800);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(hook.result.current.observation).toBeNull();
      expect(observationCalls).toBe(1);

      await hook.rerender(props(true));
      await actRun(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(observationCalls).toBe(2);
      expect(hook.result.current.observation?.target.documentGeneration).toBe("document-2");
    } finally {
      await hook.unmount();
      jest.useRealTimers();
    }
  });

  test("stops polling a page whose observation is refused for good until it shows another document", async () => {
    let observationCalls = 0;
    let failure: "final" | "transient" | null = "transient";
    let currentTarget = target();
    const client = fakeClient({
      getBrowserSession: async () => browserSession(),
      listBrowserTargets: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [currentTarget],
      }),
      observeBrowserTarget: async () => {
        observationCalls += 1;
        if (failure === "transient")
          throw new OpenGeniApiError(
            503,
            JSON.stringify({
              error: { code: "upstream_unavailable", message: "busy", retryable: true },
            }),
          );
        if (failure === "final")
          throw new OpenGeniApiError(
            409,
            JSON.stringify({
              error: {
                code: "conflict",
                message: "Chrome does not let the extension control this tab.",
                retryable: false,
              },
            }),
          );
        return observation(BROWSER_SESSION_ID, currentTarget);
      },
    });
    const props = (pollIntervalMs = 750) => ({
      client,
      workspaceId: WORKSPACE_ID,
      browserSessionId: BROWSER_SESSION_ID,
      pollIntervalMs,
    });
    const hook = await renderHook(
      (options: ReturnType<typeof props>) => useBrowserSession(options),
      props(),
    );
    await flush(20);
    expect(observationCalls).toBe(1);

    const poll = async () =>
      await actRun(async () => {
        jest.advanceTimersByTime(800);
        for (let index = 0; index < 6; index++) await Promise.resolve();
      });
    jest.useFakeTimers();
    try {
      // Changing the interval installs the timer under the fake clock.
      await hook.rerender(props(760));
      // A failure that may pass is asked again.
      await poll();
      expect(observationCalls).toBe(2);

      failure = "final";
      await poll();
      expect(observationCalls).toBe(3);
      await poll();
      await poll();
      expect(observationCalls).toBe(3);
      expect(hook.result.current.error).toBeNull();

      // The tab shows another document: it is observed again.
      failure = null;
      currentTarget = target(BROWSER_SESSION_ID, "target-1", "document-2");
      await poll();
      expect(observationCalls).toBe(4);
      expect(hook.result.current.observation?.target.documentGeneration).toBe("document-2");
    } finally {
      await hook.unmount();
      jest.useRealTimers();
    }
  });

  test("uses a fresh tab-selection observation when the frame has not arrived yet", async () => {
    const currentTarget = target();
    let observationCalls = 0;
    const client = fakeClient({
      getBrowserSession: async () => browserSession(),
      listBrowserTargets: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [currentTarget],
      }),
      observeBrowserTarget: async () => {
        observationCalls += 1;
        return observation(BROWSER_SESSION_ID, currentTarget);
      },
      selectBrowserTarget: async () => observation(BROWSER_SESSION_ID, currentTarget),
    });
    const props = (semanticObservationEnabled: boolean) => ({
      client,
      workspaceId: WORKSPACE_ID,
      browserSessionId: BROWSER_SESSION_ID,
      semanticObservationEnabled,
    });
    const hook = await renderHook(
      (options: ReturnType<typeof props>) => useBrowserSession(options),
      props(false),
    );
    try {
      await flush(20);
      expect(observationCalls).toBe(0);
      await actRun(async () => await hook.result.current.selectTarget(currentTarget.id));
      await hook.rerender(props(true));
      expect(observationCalls).toBe(0);
      expect(hook.result.current.observation?.target.id).toBe(currentTarget.id);
    } finally {
      await hook.unmount();
    }
  });
});

describe("BrowserSession selection and refresh read ordering", () => {
  async function fixture() {
    const selectedTarget = syntheticBrowserTarget();
    const view = (sequence: number): BrowserObservation => ({
      ...observation(BROWSER_SESSION_ID, selectedTarget),
      observationId: "read-observation-" + sequence,
      frameId: "read-frame-" + sequence,
    });
    const choices: Array<{
      resolve: (value: BrowserObservation) => void;
      reject: (cause: unknown) => void;
    }> = [];
    const reads: Array<{ resolve: (value: BrowserObservation) => void }> = [];
    const actions: Array<{ resolve: (value: BrowserActionReceipt) => void }> = [];
    const requests: BrowserActionRequest[] = [];
    let sequence = 0;
    let holdSelection = false;
    let holdObservation = false;
    let holdAction = false;
    let nullAction = false;
    let actionError: Error | null = null;
    let inventoryReads = 0;
    let selectionCalls = 0;
    const choose = async (): Promise<BrowserObservation> => {
      selectionCalls++;
      if (!holdSelection) return view(sequence);
      holdSelection = false;
      return await new Promise<BrowserObservation>((resolve, reject) => {
        choices.push({ resolve, reject });
      });
    };
    const read = async (): Promise<BrowserObservation> => {
      if (!holdObservation) return view(sequence);
      return await new Promise<BrowserObservation>((resolve) => {
        reads.push({ resolve });
      });
    };
    const client = fakeClient({
      getBrowserSession: async () => browserSession(),
      listBrowserTargets: async () => {
        inventoryReads++;
        return {
          browserSessionId: BROWSER_SESSION_ID,
          controllerGeneration: "controller-1",
          targets: [selectedTarget],
        };
      },
      observeBrowserTarget: async () => await read(),
      selectBrowserTarget: async () => await choose(),
      actInBrowser: async (_workspace, _session, request) => {
        requests.push(request);
        if (holdAction)
          return await new Promise<BrowserActionReceipt>((resolve) => {
            actions.push({ resolve });
          });
        if (actionError) throw actionError;
        return {
          ...receipt(view(sequence), request.operationId),
          observation: nullAction ? null : view(sequence),
        };
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserSession({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          pollIntervalMs: 60_000,
        }),
      undefined,
    );
    await flush();
    return {
      hook,
      selectedTarget,
      view,
      choices,
      reads,
      actions,
      requests,
      sequence: (value: number) => {
        sequence = value;
      },
      holdSelection: () => {
        holdSelection = true;
      },
      holdObservation: () => {
        holdObservation = true;
      },
      holdAction: () => {
        holdAction = true;
      },
      nullAction: () => {
        nullAction = true;
      },
      actionError: (value: Error) => {
        actionError = value;
      },
      inventoryReads: () => inventoryReads,
      selectionCalls: () => selectionCalls,
    };
  }
  const input = { type: "press", key: "Tab" } as const;

  test.each(["observation", "error"] as const)(
    "an older selection %s cannot overwrite a newer same-view refresh or next input fence",
    async (delivery) => {
      const current = await fixture();
      try {
        current.holdSelection();
        let selected!: Promise<BrowserTarget>;
        await actRun(() => {
          selected = current.hook.result.current.selectTarget(current.selectedTarget.id);
        });
        const failure = new OpenGeniApiError(503, "Synthetic obsolete selection failure");
        const outcome = selected.catch((cause: unknown) => cause);
        current.sequence(2);
        await actRun(() => current.hook.result.current.refresh());
        expect(current.hook.result.current.observation?.frameId).toBe("read-frame-2");
        await actRun(async () => {
          if (delivery === "error") {
            current.choices[0]!.reject(failure);
            expect(await outcome).toBe(failure);
          } else {
            current.choices[0]!.resolve(current.view(1));
            await outcome;
          }
        });
        expect(current.hook.result.current.observation?.frameId).toBe("read-frame-2");
        expect(current.hook.result.current.error).toBeNull();

        await actRun(() => current.hook.result.current.act(input));
        expect(current.requests[0]?.expectedFrameId).toBe("read-frame-2");
      } finally {
        await current.hook.unmount();
      }
    },
  );

  test("a newer selection keeps its observation after an older refresh read resolves", async () => {
    const current = await fixture();
    try {
      current.holdObservation();
      let refreshing!: Promise<void>;
      await actRun(() => {
        refreshing = current.hook.result.current.refresh();
      });
      await flush();
      expect(current.reads).toHaveLength(1);
      current.sequence(2);
      await actRun(() => current.hook.result.current.selectTarget(current.selectedTarget.id));
      await actRun(async () => {
        current.reads[0]!.resolve(current.view(1));
        await refreshing;
      });
      expect(current.hook.result.current.observation?.frameId).toBe("read-frame-2");
      await actRun(() => current.hook.result.current.act(input));
      expect(current.requests[0]?.expectedFrameId).toBe("read-frame-2");
    } finally {
      await current.hook.unmount();
    }
  });

  test.each(["null observation", "error"] as const)(
    "an admitted selection remains coherent after immediate input returns %s before rendering",
    async (delivery) => {
      const current = await fixture();
      try {
        current.holdSelection();
        let selected!: Promise<BrowserTarget>;
        await actRun(() => {
          selected = current.hook.result.current.selectTarget(current.selectedTarget.id);
        });
        const failure = new OpenGeniApiError(503, "Synthetic current action failure");
        current.sequence(2);
        if (delivery === "error") current.actionError(failure);
        else {
          current.nullAction();
          current.holdObservation();
        }
        await actRun(async () => {
          current.choices[0]!.resolve(current.view(2));
          await selected;
          const outcome = current.hook.result.current.act(input).catch((cause: unknown) => cause);
          if (delivery === "error") expect(await outcome).toBe(failure);
          else expect(((await outcome) as BrowserActionReceipt).state).toBe("completed");
        });
        expect(current.requests).toHaveLength(1);
        expect(current.requests[0]?.expectedFrameId).toBe("read-frame-2");
        expect(current.hook.result.current.observation?.frameId).toBe("read-frame-2");
        expect(current.hook.result.current.error).toBe(delivery === "error" ? failure : null);
      } finally {
        await current.hook.unmount();
      }
    },
  );

  test.each(["completed", "outcome_unknown"] as const)(
    "a same-view refresh cannot discard a pending physical %s action outcome",
    async (state) => {
      const current = await fixture();
      try {
        current.holdAction();
        let pending!: Promise<BrowserActionReceipt>;
        await actRun(() => {
          pending = current.hook.result.current.act({
            type: "press",
            key: "Enter",
          });
        });
        current.sequence(2);
        await actRun(() => current.hook.result.current.refresh());
        expect(current.hook.result.current.observation?.frameId).toBe("read-frame-2");
        const result: BrowserActionReceipt = {
          ...receipt(current.view(3), current.requests[0]!.operationId),
          state,
          error:
            state === "outcome_unknown"
              ? {
                  code: "resource_unavailable",
                  message: "Synthetic uncertain delivery",
                  retryable: false,
                }
              : null,
        };
        await actRun(async () => {
          current.actions[0]!.resolve(result);
          expect(await pending).toEqual(result);
        });
        expect(current.hook.result.current.observation?.frameId).toBe("read-frame-3");
        expect(current.requests).toHaveLength(1);
        expect(current.hook.result.current.inputFailure?.state ?? null).toBe(
          state === "outcome_unknown" ? state : null,
        );
      } finally {
        await current.hook.unmount();
      }
    },
  );

  test("a missing selection reply superseded by refresh cannot reconcile or select a fallback", async () => {
    const current = await fixture();
    try {
      current.holdSelection();
      let selected!: Promise<BrowserTarget>;
      await actRun(() => {
        selected = current.hook.result.current.selectTarget(current.selectedTarget.id);
      });
      const failure = new OpenGeniApiError(
        404,
        JSON.stringify({
          error: {
            code: "target_not_found",
            message: "Synthetic missing page",
          },
        }),
      );
      const outcome = selected.catch((cause: unknown) => cause);
      current.sequence(2);
      await actRun(() => current.hook.result.current.refresh());
      await actRun(async () => {
        current.choices[0]!.reject(failure);
        expect(await outcome).toBe(failure);
      });
      expect(current.inventoryReads()).toBe(2);
      expect(current.selectionCalls()).toBe(1);
      expect(current.hook.result.current.observation?.frameId).toBe("read-frame-2");
      expect(current.hook.result.current.error).toBeNull();
    } finally {
      await current.hook.unmount();
    }
  });
});

describe("BrowserSession tab mutation selection ordering", () => {
  async function fixture() {
    const first = target(BROWSER_SESSION_ID, "page-a");
    const second = {
      ...target(BROWSER_SESSION_ID, "page-b", "document-b"),
      selected: false,
    };
    const opened = target(BROWSER_SESSION_ID, "page-c", "document-c");
    const background = {
      ...target(BROWSER_SESSION_ID, "page-d"),
      selected: false,
    };
    const view = (page: BrowserTarget, frameId = "frame-" + page.id): BrowserObservation => ({
      ...observation(BROWSER_SESSION_ID, page),
      frameId,
    });
    let inventory = [first, second, background];
    let inventoryReads = 0;
    let observations = 0;
    let holdCloseObservation = false;
    let finishOpen!: (value: BrowserObservation) => void;
    let finishClose!: (value: {
      browserSessionId: string;
      controllerGeneration: string;
      targets: BrowserTarget[];
    }) => void;
    let finishCloseObservation!: (value: BrowserObservation) => void;
    let finishSelection!: (value: BrowserObservation) => void;
    const requests: BrowserActionRequest[] = [];
    const client = fakeClient({
      getBrowserSession: async () => browserSession(),
      listBrowserTargets: async () => {
        inventoryReads++;
        return {
          browserSessionId: BROWSER_SESSION_ID,
          controllerGeneration: "controller-1",
          targets: inventory,
        };
      },
      observeBrowserTarget: async (_workspace, _browser, id) => {
        observations++;
        if (holdCloseObservation) {
          return await new Promise<BrowserObservation>((resolve) => {
            finishCloseObservation = resolve;
          });
        }
        return view(inventory.find((page) => page.id === id)!);
      },
      openBrowserTarget: async () =>
        await new Promise<BrowserObservation>((resolve) => {
          finishOpen = resolve;
        }),
      closeBrowserTarget: async () =>
        await new Promise((resolve) => {
          finishClose = resolve;
        }),
      selectBrowserTarget: async () =>
        await new Promise<BrowserObservation>((resolve) => {
          finishSelection = resolve;
        }),
      actInBrowser: async (_workspace, _browser, request) => {
        requests.push(request);
        return receipt(view(second, "latest-selection-frame"), request.operationId);
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserSession({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          pollIntervalMs: 60_000,
        }),
      undefined,
    );
    await flush();
    return {
      hook,
      first,
      second,
      opened,
      background,
      requests,
      inventoryReads: () => inventoryReads,
      observations: () => observations,
      holdCloseObservation: () => {
        holdCloseObservation = true;
      },
      finishOpen: () => {
        inventory = [...inventory, opened];
        finishOpen(view(opened));
      },
      finishClose: (closed: BrowserTarget) => {
        inventory = inventory.filter((page) => page.id !== closed.id);
        finishClose({
          browserSessionId: BROWSER_SESSION_ID,
          controllerGeneration: "controller-1",
          targets: inventory,
        });
      },
      finishCloseObservation: () => {
        holdCloseObservation = false;
        finishCloseObservation(view(first, "obsolete-close-frame"));
      },
      finishSelection: () => finishSelection(view(second, "latest-selection-frame")),
    };
  }

  test.each(["open", "close response", "close observation"] as const)(
    "a late %s preserves newer selection and reconciles the actual inventory",
    async (stage) => {
      const current = await fixture();
      let pendingTargetChange!: Promise<BrowserTarget | void>;
      try {
        await actRun(() => {
          pendingTargetChange =
            stage === "open"
              ? current.hook.result.current.openTarget("https://example.test/new")
              : current.hook.result.current.closeTarget(
                  stage === "close observation" ? current.background.id : current.first.id,
                );
        });
        if (stage === "close observation") {
          current.holdCloseObservation();
          await actRun(() => {
            current.finishClose(current.background);
          });
        }
        let selection!: Promise<BrowserTarget>;
        await actRun(() => {
          selection = current.hook.result.current.selectTarget(current.second.id);
        });
        await actRun(async () => {
          current.finishSelection();
          await selection;
        });
        const reads = current.inventoryReads();
        const observations = current.observations();
        await actRun(async () => {
          if (stage === "open") current.finishOpen();
          else if (stage === "close response") current.finishClose(current.first);
          else current.finishCloseObservation();
          expect(await pendingTargetChange).toEqual(stage === "open" ? current.opened : undefined);
        });
        await flush();
        expect(current.hook.result.current.selectedTarget?.id).toBe(current.second.id);
        expect(current.hook.result.current.observation?.frameId).toBe("latest-selection-frame");
        await actRun(() => current.hook.result.current.act({ type: "press", key: "Tab" }));
        expect(current.requests[0]?.targetId).toBe(current.second.id);
        expect(current.requests[0]?.expectedDocumentGeneration).toBe("document-b");
        expect(current.requests[0]?.expectedFrameId).toBe("latest-selection-frame");
        expect(current.inventoryReads()).toBe(reads + 1);
        expect(current.observations()).toBe(observations);
        expect(current.hook.result.current.targets.map((page) => page.id).sort()).toEqual(
          (stage === "open"
            ? [current.first.id, current.second.id, current.background.id, current.opened.id]
            : stage === "close response"
              ? [current.second.id, current.background.id]
              : [current.first.id, current.second.id]
          ).sort(),
        );
      } finally {
        await current.hook.unmount();
      }
    },
  );

  test("inventory reconciliation waits for a later selection read to finish", async () => {
    const current = await fixture();
    let opened!: Promise<BrowserTarget>;
    let selected!: Promise<BrowserTarget>;
    try {
      await actRun(() => {
        opened = current.hook.result.current.openTarget("https://example.test/new");
      });
      await actRun(() => {
        selected = current.hook.result.current.selectTarget(current.second.id);
      });
      const reads = current.inventoryReads();
      await actRun(async () => {
        current.finishOpen();
        expect(await opened).toEqual(current.opened);
      });
      expect(current.inventoryReads()).toBe(reads);
      expect(current.hook.result.current.mutating).toBe(true);
      await actRun(async () => {
        current.finishSelection();
        await selected;
      });
      await flush();
      expect(current.inventoryReads()).toBe(reads + 1);
      expect(current.hook.result.current.selectedTarget?.id).toBe(current.second.id);
      expect(current.hook.result.current.observation?.frameId).toBe("latest-selection-frame");
      await actRun(() => current.hook.result.current.act({ type: "press", key: "Enter" }));
      expect(current.requests[0]?.targetId).toBe(current.second.id);
      expect(current.requests[0]?.expectedFrameId).toBe("latest-selection-frame");
    } finally {
      await current.hook.unmount();
    }
  });
});

describe("BrowserSession selection invocation ordering", () => {
  async function fixture() {
    const firstTarget = syntheticBrowserTarget();
    const secondTarget = {
      ...syntheticBrowserTarget(),
      id: "target-2",
      selected: false,
    };
    const view = (current: BrowserTarget, sequence: number): BrowserObservation => ({
      ...observation(BROWSER_SESSION_ID, current),
      observationId: "selection-observation-" + sequence,
      frameId: "selection-frame-" + sequence,
    });
    const choices: Array<{
      resolve: (value: BrowserObservation) => void;
      reject: (cause: unknown) => void;
    }> = [];
    const selected: string[] = [];
    const requests: BrowserActionRequest[] = [];
    let inventoryReads = 0;
    const client = fakeClient({
      getBrowserSession: async () => browserSession(),
      listBrowserTargets: async () => {
        inventoryReads++;
        return {
          browserSessionId: BROWSER_SESSION_ID,
          controllerGeneration: "controller-1",
          targets: [firstTarget, secondTarget],
        };
      },
      observeBrowserTarget: async () => view(firstTarget, 0),
      selectBrowserTarget: async (_workspace, _browser, targetId) => {
        selected.push(targetId);
        if (selected.length > 3) return view(firstTarget, 99);
        return await new Promise<BrowserObservation>((resolve, reject) => {
          choices.push({ resolve, reject });
        });
      },
      actInBrowser: async (_workspace, _browser, request) => {
        requests.push(request);
        return receipt(view(firstTarget, 3), request.operationId);
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserSession({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          pollIntervalMs: 60_000,
        }),
      undefined,
    );
    await flush();
    let first!: Promise<BrowserTarget>;
    let second!: Promise<BrowserTarget>;
    let third!: Promise<BrowserTarget>;
    await actRun(() => {
      first = hook.result.current.selectTarget(firstTarget.id);
    });
    await actRun(() => {
      second = hook.result.current.selectTarget(secondTarget.id);
    });
    await actRun(() => {
      third = hook.result.current.selectTarget(firstTarget.id);
    });
    return {
      hook,
      firstTarget,
      secondTarget,
      view,
      choices,
      selected,
      requests,
      first,
      second,
      third,
      inventoryReads: () => inventoryReads,
    };
  }

  test("late A and B selections cannot replace a newer A observation or immediate input fence", async () => {
    const current = await fixture();
    try {
      expect(current.selected).toEqual([
        current.firstTarget.id,
        current.secondTarget.id,
        current.firstTarget.id,
      ]);
      await actRun(async () => {
        current.choices[2]!.resolve(current.view(current.firstTarget, 3));
        await current.third;
        await current.hook.result.current.act({ type: "press", key: "Tab" });
      });
      expect(current.requests[0]?.expectedFrameId).toBe("selection-frame-3");
      await actRun(async () => {
        current.choices[1]!.resolve(current.view(current.secondTarget, 2));
        expect(await current.second).toEqual(current.secondTarget);
      });
      expect(current.hook.result.current.selectedTarget?.id).toBe(current.firstTarget.id);
      await actRun(async () => {
        current.choices[0]!.resolve(current.view(current.firstTarget, 1));
        expect(await current.first).toEqual(current.firstTarget);
      });
      expect(current.hook.result.current.observation?.frameId).toBe("selection-frame-3");
      await actRun(() => current.hook.result.current.act({ type: "press", key: "Enter" }));
      expect(current.requests[1]?.expectedFrameId).toBe("selection-frame-3");
    } finally {
      await current.hook.unmount();
    }
  });

  test.each([0, 1])(
    "an obsolete selection error %s cannot replace the current successful posture",
    async (index) => {
      const current = await fixture();
      const failure = new OpenGeniApiError(503, "Synthetic obsolete selection failure");
      const pending = [current.first, current.second];
      const failed = pending[index]!.catch((cause: unknown) => cause);
      try {
        await actRun(async () => {
          current.choices[2]!.resolve(current.view(current.firstTarget, 3));
          await current.third;
          current.choices[index]!.reject(failure);
          expect(await failed).toBe(failure);
          const other = 1 - index;
          current.choices[other]!.resolve(
            current.view(other === 0 ? current.firstTarget : current.secondTarget, 1),
          );
          await pending[other];
        });
        expect(current.hook.result.current.error).toBeNull();
        expect(current.hook.result.current.observation?.frameId).toBe("selection-frame-3");
        await actRun(() => current.hook.result.current.act({ type: "press", key: "Tab" }));
        expect(current.requests[0]?.expectedFrameId).toBe("selection-frame-3");
      } finally {
        await current.hook.unmount();
      }
    },
  );

  test("older observations cannot clear the newest selection failure", async () => {
    const current = await fixture();
    const failure = new OpenGeniApiError(503, "Synthetic current selection failure");
    const failed = current.third.catch((cause: unknown) => cause);
    try {
      await actRun(async () => {
        current.choices[2]!.reject(failure);
        expect(await failed).toBe(failure);
        current.choices[1]!.resolve(current.view(current.secondTarget, 2));
        await current.second;
        current.choices[0]!.resolve(current.view(current.firstTarget, 1));
        await current.first;
      });
      expect(current.hook.result.current.error).toBe(failure);
      expect(current.hook.result.current.observation?.frameId).toBe("selection-frame-0");
    } finally {
      await current.hook.unmount();
    }
  });

  test("an older same-ID observation cannot enter while the latest selection is pending", async () => {
    const current = await fixture();
    try {
      await actRun(async () => {
        current.choices[0]!.resolve(current.view(current.firstTarget, 1));
        await current.first;
      });
      expect(current.hook.result.current.observation?.frameId).toBe("selection-frame-0");
      await actRun(async () => {
        current.choices[2]!.resolve(current.view(current.firstTarget, 3));
        await current.third;
        current.choices[1]!.resolve(current.view(current.secondTarget, 2));
        await current.second;
      });
      expect(current.hook.result.current.observation?.frameId).toBe("selection-frame-3");
    } finally {
      await current.hook.unmount();
    }
  });

  test("an obsolete missing-tab reply cannot start a fallback selection", async () => {
    const current = await fixture();
    const failure = new OpenGeniApiError(
      404,
      JSON.stringify({
        error: { code: "target_not_found", message: "Synthetic missing page" },
      }),
    );
    const failed = current.first.catch((cause: unknown) => cause);
    try {
      await actRun(async () => {
        current.choices[2]!.resolve(current.view(current.firstTarget, 3));
        await current.third;
        current.choices[1]!.resolve(current.view(current.secondTarget, 2));
        await current.second;
        current.choices[0]!.reject(failure);
        expect(await failed).toBe(failure);
      });
      expect(current.inventoryReads()).toBe(1);
      expect(current.selected).toHaveLength(3);
      expect(current.hook.result.current.error).toBeNull();
      expect(current.hook.result.current.observation?.frameId).toBe("selection-frame-3");
    } finally {
      await current.hook.unmount();
    }
  });

  test("a fallback inventory that becomes obsolete cannot dispatch or project its tab", async () => {
    const firstTarget = syntheticBrowserTarget();
    const secondTarget = {
      ...syntheticBrowserTarget(),
      id: "target-2",
      selected: false,
    };
    const fresh = {
      ...observation(BROWSER_SESSION_ID, firstTarget),
      frameId: "selection-frame-2",
    };
    const failure = new OpenGeniApiError(
      404,
      JSON.stringify({
        error: { code: "target_not_found", message: "Synthetic missing page" },
      }),
    );
    let reads = 0;
    let rejectFirst!: (cause: unknown) => void;
    let finishInventory!: (value: {
      browserSessionId: string;
      controllerGeneration: string;
      targets: BrowserTarget[];
    }) => void;
    const selected: string[] = [];
    const client = fakeClient({
      getBrowserSession: async () => browserSession(),
      listBrowserTargets: async () => {
        if (++reads === 1)
          return {
            browserSessionId: BROWSER_SESSION_ID,
            controllerGeneration: "controller-1",
            targets: [firstTarget, secondTarget],
          };
        return await new Promise((resolve) => {
          finishInventory = resolve;
        });
      },
      observeBrowserTarget: async () => observation(BROWSER_SESSION_ID, firstTarget),
      selectBrowserTarget: async (_workspace, _browser, targetId) => {
        selected.push(targetId);
        return selected.length === 1
          ? await new Promise<BrowserObservation>((_resolve, reject) => {
              rejectFirst = reject;
            })
          : fresh;
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserSession({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          pollIntervalMs: 60_000,
        }),
      undefined,
    );
    try {
      await flush();
      let failed!: Promise<unknown>;
      await actRun(() => {
        failed = hook.result.current.selectTarget(firstTarget.id).catch((cause: unknown) => cause);
        rejectFirst(failure);
      });
      await flush();
      expect(reads).toBe(2);
      await actRun(() => hook.result.current.selectTarget(firstTarget.id));
      await actRun(async () => {
        finishInventory({
          browserSessionId: BROWSER_SESSION_ID,
          controllerGeneration: "controller-1",
          targets: [secondTarget],
        });
        expect(await failed).toBe(failure);
      });
      expect(selected).toEqual([firstTarget.id, firstTarget.id]);
      expect(hook.result.current.selectedTarget?.id).toBe(firstTarget.id);
      expect(hook.result.current.observation?.frameId).toBe(fresh.frameId);
      expect(hook.result.current.error).toBeNull();
    } finally {
      await hook.unmount();
    }
  });
});

describe("BrowserSession action result ordering", () => {
  async function fixture() {
    const page = syntheticBrowserTarget();
    const view = (sequence: number): BrowserObservation => ({
      ...observation(BROWSER_SESSION_ID, { ...page }),
      frameId: `ordered-frame-${sequence}`,
      observationId: `ordered-observation-${sequence}`,
    });
    const requests: BrowserActionRequest[] = [];
    const deliveries: Array<{
      resolve: (value: BrowserActionReceipt) => void;
      reject: (cause: unknown) => void;
    }> = [];
    const client = fakeClient({
      getBrowserSession: async () => browserSession(),
      listBrowserTargets: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [{ ...page }],
      }),
      observeBrowserTarget: async () => view(0),
      actInBrowser: async (_workspace, _browser, request) => {
        requests.push(request);
        if (requests.length <= 2) {
          return await new Promise<BrowserActionReceipt>((resolve, reject) => {
            deliveries.push({ resolve, reject });
          });
        }
        return receipt(view(requests.length), request.operationId);
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserSession({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          pollIntervalMs: 60_000,
        }),
      undefined,
    );
    await flush();
    let first!: Promise<BrowserActionReceipt>;
    let second!: Promise<BrowserActionReceipt>;
    await actRun(() => {
      first = hook.result.current.act({ type: "press", key: "ArrowRight" });
      second = hook.result.current.act({ type: "press", key: "ArrowRight" });
    });
    const result = (
      index: number,
      sequence: number,
      state: BrowserActionReceipt["state"] = "completed",
      withObservation = true,
    ): BrowserActionReceipt => ({
      ...receipt(view(sequence), requests[index]!.operationId),
      state,
      observation: withObservation ? view(sequence) : null,
      dispatchedAt: state === "prepared" ? null : NOW,
      settledAt: state === "prepared" || state === "dispatched" ? null : NOW,
      error:
        state === "failed" || state === "outcome_unknown"
          ? {
              code: "resource_unavailable",
              message: "Synthetic action failure",
              retryable: false,
            }
          : null,
    });
    return { hook, requests, deliveries, first, second, result };
  }

  test.each(["completed", "failed", "outcome_unknown"] as const)(
    "a late first %s receipt cannot regress the second settled view or next input",
    async (state) => {
      const current = await fixture();
      try {
        await actRun(async () => {
          current.deliveries[1]!.resolve(current.result(1, 2));
          await current.second;
        });
        const old = current.result(0, 1, state);
        await actRun(async () => {
          current.deliveries[0]!.resolve(old);
          expect(await current.first).toEqual(old);
        });
        expect(current.hook.result.current.observation?.frameId).toBe("ordered-frame-2");
        expect(current.hook.result.current.inputFailure).toBeNull();
        await actRun(() => current.hook.result.current.act({ type: "press", key: "Tab" }));
        expect(current.requests).toHaveLength(3);
        expect(current.requests[2]?.expectedFrameId).toBe("ordered-frame-2");
      } finally {
        await current.hook.unmount();
      }
    },
  );

  test.each(["before", "after"] as const)(
    "an earlier transport failure delivered %s newer success cannot replace its cleared error",
    async (delivery) => {
      const current = await fixture();
      const failure = new OpenGeniApiError(503, "Synthetic delivery failure");
      const firstOutcome = current.first.catch((cause: unknown) => cause);
      try {
        await actRun(async () => {
          if (delivery === "before") {
            current.deliveries[0]!.reject(failure);
            expect(await firstOutcome).toBe(failure);
          }
          current.deliveries[1]!.resolve(current.result(1, 2));
          await current.second;
          if (delivery === "after") {
            current.deliveries[0]!.reject(failure);
            expect(await firstOutcome).toBe(failure);
          }
        });
        expect(current.hook.result.current.error).toBeNull();
        expect(current.hook.result.current.observation?.frameId).toBe("ordered-frame-2");
      } finally {
        await current.hook.unmount();
      }
    },
  );

  test.each([false, true])(
    "a first receipt cannot clear a newer transport failure (observation %s)",
    async (withObservation) => {
      const current = await fixture();
      const failure = new OpenGeniApiError(503, "Synthetic current action failure");
      const secondOutcome = current.second.catch((cause: unknown) => cause);
      try {
        await actRun(async () => {
          current.deliveries[1]!.reject(failure);
          expect(await secondOutcome).toBe(failure);
          current.deliveries[0]!.resolve(current.result(0, 1, "completed", withObservation));
          await current.first;
        });
        expect(current.hook.result.current.error).toBe(failure);
        expect(current.hook.result.current.observation?.frameId).toBe("ordered-frame-0");
      } finally {
        await current.hook.unmount();
      }
    },
  );

  test("a first settled receipt supplies immediate input while a later action is still pending", async () => {
    const current = await fixture();
    try {
      await actRun(async () => {
        current.deliveries[0]!.resolve(current.result(0, 1));
        await current.first;
        await current.hook.result.current.act({ type: "press", key: "Tab" });
        current.deliveries[1]!.resolve(current.result(1, 2));
        await current.second;
      });
      expect(current.requests[2]?.expectedFrameId).toBe("ordered-frame-1");
      expect(current.hook.result.current.observation?.frameId).toBe("ordered-frame-3");
    } finally {
      await current.hook.unmount();
    }
  });

  test.each(["prepared", "dispatched"] as const)(
    "an unfinished second %s receipt does not suppress the first settled observation",
    async (state) => {
      const current = await fixture();
      try {
        await actRun(async () => {
          current.deliveries[1]!.resolve(current.result(1, 2, state, false));
          expect((await current.second).state).toBe(state);
          current.deliveries[0]!.resolve(current.result(0, 1));
          await current.first;
        });
        expect(current.hook.result.current.observation?.frameId).toBe("ordered-frame-1");
      } finally {
        await current.hook.unmount();
      }
    },
  );

  test("a page selection round trip cannot revive its earlier action observation", async () => {
    const first = syntheticBrowserTarget();
    const second = { ...syntheticBrowserTarget(), id: "target-2" };
    const requests: BrowserActionRequest[] = [];
    let selections = 0;
    let finish!: (value: BrowserActionReceipt) => void;
    const client = fakeClient({
      getBrowserSession: async () => browserSession(),
      listBrowserTargets: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [first, second],
      }),
      observeBrowserTarget: async () => observation(BROWSER_SESSION_ID, first),
      selectBrowserTarget: async (_workspace, _browser, id) => ({
        ...observation(BROWSER_SESSION_ID, id === first.id ? first : second),
        frameId: `selected-frame-${++selections}`,
      }),
      actInBrowser: async (_workspace, _browser, request) => {
        requests.push(request);
        return requests.length === 1
          ? await new Promise<BrowserActionReceipt>((resolve) => {
              finish = resolve;
            })
          : receipt(observation(BROWSER_SESSION_ID, first), request.operationId);
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserSession({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          pollIntervalMs: 60_000,
        }),
      undefined,
    );
    try {
      await flush();
      let pending!: Promise<BrowserActionReceipt>;
      await actRun(() => {
        pending = hook.result.current.act({ type: "press", key: "Enter" });
      });
      await actRun(async () => {
        await hook.result.current.selectTarget(second.id);
        await hook.result.current.selectTarget(first.id);
        finish(receipt(observation(BROWSER_SESSION_ID, first), requests[0]!.operationId));
        await pending;
        await hook.result.current.act({ type: "press", key: "Tab" });
      });
      expect(requests[1]?.expectedFrameId).toBe("selected-frame-2");
    } finally {
      await hook.unmount();
    }
  });
});

describe("BrowserSession frame stream", () => {
  test("detaches media while the page is hidden and reconnects on return", async () => {
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    const sockets: FakeBrowserSocket[] = [];
    let attachCalls = 0;
    const client = fakeClient({
      attachBrowserSession: async (_workspaceId, _browserSessionId, request) => {
        attachCalls += 1;
        return attachment(request.targetId);
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserFrameStream({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          targetId: "target-1",
          webSocketFactory: (url, protocols) => {
            const socket = new FakeBrowserSocket(url, protocols);
            sockets.push(socket);
            return socket as unknown as BrowserFrameWebSocket;
          },
        }),
      undefined,
    );
    try {
      await flush(10);
      expect(attachCalls).toBe(1);
      expect(sockets).toHaveLength(1);

      visibility = "hidden";
      await actRun(() => document.dispatchEvent(new Event("visibilitychange")));
      await flush(2_050);
      expect(sockets[0]?.closed).toBe(true);
      expect(hook.result.current.state).toBe("idle");
      expect(attachCalls).toBe(1);

      visibility = "visible";
      await actRun(() => document.dispatchEvent(new Event("visibilitychange")));
      await flush(10);
      expect(attachCalls).toBe(2);
      expect(sockets).toHaveLength(2);
      expect(sockets[1]?.closed).toBe(false);
    } finally {
      await hook.unmount();
      if (originalVisibility) {
        Object.defineProperty(document, "visibilityState", originalVisibility);
      } else {
        Reflect.deleteProperty(document, "visibilityState");
      }
    }
  });

  test("keeps grants in protocols, accepts latest frames, and clears on target switch", async () => {
    // Native frame hashing/decoding is real asynchronous work, not a logical timer.
    jest.useRealTimers();
    const sockets: FakeBrowserSocket[] = [];
    const attachCalls: string[] = [];
    const client = fakeClient({
      attachBrowserSession: async (_workspaceId, _browserSessionId, request) => {
        attachCalls.push(request.targetId);
        return attachment(request.targetId);
      },
    });
    const factory: BrowserFrameWebSocketFactory = (url, protocols) => {
      const socket = new FakeBrowserSocket(url, protocols);
      sockets.push(socket);
      return socket as unknown as BrowserFrameWebSocket;
    };
    const hook = await renderHook(
      (props: { targetId: string }) =>
        useBrowserFrameStream({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          targetId: props.targetId,
          webSocketFactory: factory,
        }),
      { targetId: "target-1" },
    );
    await flush(10);

    expect(attachCalls).toEqual(["target-1"]);
    expect(sockets[0]?.url).not.toContain("super-secret");
    expect(sockets[0]?.protocols).toEqual(["opengeni.browser.v1", "opengeni.auth.super-secret"]);
    await dispatch(sockets[0]!, "open");
    await dispatch(sockets[0]!, "message", {
      data: frameMessage("target-1", 2).buffer,
    });
    await dispatch(sockets[0]!, "message", {
      data: frameMessage("target-1", 1).buffer,
    });
    await flush(5);
    expect(hook.result.current.frame?.sequence).toBe(2);

    await hook.rerender({ targetId: "target-2" });
    expect(hook.result.current.frame).toBeNull();
    expect(sockets[0]?.closed).toBe(true);
    await flush(10);
    expect(attachCalls).toEqual(["target-1", "target-2"]);
    await hook.unmount();
  });

  test("accepts a restarted frame sequence after each attachment renewal", async () => {
    // Native frame hashing/decoding is real asynchronous work, not a logical timer.
    jest.useRealTimers();
    const sockets: FakeBrowserSocket[] = [];
    const renewals: Array<() => void> = [];
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (typeof handler === "function" && (delay ?? 0) >= 100_000) {
        renewals.push(() => handler(...args));
      }
      return originalSetTimeout(handler, delay, ...args);
    }) as typeof setTimeout;
    let attachmentCalls = 0;
    const client = fakeClient({
      attachBrowserSession: async (_workspaceId, _browserSessionId, request) => {
        attachmentCalls += 1;
        return attachment(request.targetId);
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserFrameStream({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          targetId: "target-1",
          webSocketFactory: (url, protocols) => {
            const socket = new FakeBrowserSocket(url, protocols);
            sockets.push(socket);
            return socket as unknown as BrowserFrameWebSocket;
          },
        }),
      undefined,
    );
    try {
      await flush(10);
      expect(attachmentCalls).toBe(1);
      await dispatch(sockets[0]!, "open");
      await dispatch(sockets[0]!, "message", {
        data: frameMessage("target-1", 900).buffer,
      });
      expect(hook.result.current.frame?.sequence).toBe(900);

      for (const sequence of [1, 2]) {
        await actRun(() => renewals.shift()!());
        await flush(10);
        expect(attachmentCalls).toBe(sequence + 1);
        const socket = sockets[sequence]!;
        expect(sockets[sequence - 1]?.closed).toBe(true);
        await dispatch(socket, "open");
        await dispatch(socket, "message", {
          data: frameMessage("target-1", sequence).buffer,
        });
        expect(hook.result.current.frame?.sequence).toBe(sequence);
        await dispatch(socket, "message", {
          data: frameMessage("target-1", sequence - 1).buffer,
        });
        expect(hook.result.current.frame?.sequence).toBe(sequence);
        await dispatch(sockets[sequence - 1]!, "message", {
          data: frameMessage("target-1", 1_000 + sequence).buffer,
        });
        expect(hook.result.current.frame?.sequence).toBe(sequence);
      }
    } finally {
      await hook.unmount();
      globalThis.setTimeout = originalSetTimeout;
    }
  });

  test("does not show a stream that stopped sending frames as live", async () => {
    // Native frame hashing/decoding is real asynchronous work, not a logical timer.
    jest.useRealTimers();
    const sockets: FakeBrowserSocket[] = [];
    const stalls: Array<() => void> = [];
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const stallHandles = new Map<unknown, () => void>();
    globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (typeof handler === "function" && delay === BROWSER_FRAME_STALL_MS) {
        const handle = Symbol("stall");
        const run = () => {
          if (stallHandles.delete(handle)) handler(...args);
        };
        stallHandles.set(handle, run);
        stalls.push(run);
        return handle as unknown as ReturnType<typeof setTimeout>;
      }
      return originalSetTimeout(handler, delay, ...args);
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle?: unknown) => {
      if (stallHandles.delete(handle)) return;
      originalClearTimeout(handle as ReturnType<typeof setTimeout>);
    }) as typeof clearTimeout;
    const pendingStall = async () => {
      const live = stalls.filter((run) => [...stallHandles.values()].includes(run));
      expect(live).toHaveLength(1);
      await actRun(() => live[0]!());
    };
    const client = fakeClient({
      attachBrowserSession: async (_workspaceId, _browserSessionId, request) =>
        attachment(request.targetId),
    });
    const hook = await renderHook(
      () =>
        useBrowserFrameStream({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          targetId: "target-1",
          webSocketFactory: (url, protocols) => {
            const socket = new FakeBrowserSocket(url, protocols);
            sockets.push(socket);
            return socket as unknown as BrowserFrameWebSocket;
          },
        }),
      undefined,
    );
    try {
      await flush(10);
      await dispatch(sockets[0]!, "open");
      await dispatch(sockets[0]!, "message", { data: frameMessage("target-1", 1).buffer });
      await flush(5);
      expect(hook.result.current.state).toBe("live");
      expect(hook.result.current.frame?.sequence).toBe(1);

      // The socket stays open, but no frame follows.
      await pendingStall();
      expect(sockets[0]?.closed).toBe(true);
      expect(hook.result.current.state).toBe("reconnecting");
      await flush(400);
      expect(sockets).toHaveLength(2);

      // A stream that answers again is live again.
      await dispatch(sockets[1]!, "open");
      await dispatch(sockets[1]!, "message", { data: frameMessage("target-1", 1).buffer });
      await flush(5);
      expect(hook.result.current.state).toBe("live");

      // New streams that never send a frame are never labelled live; the hook
      // keeps opening new ones, each after a longer wait.
      for (const index of [1, 2]) {
        await pendingStall();
        await flush(1_200);
        expect(sockets).toHaveLength(index + 2);
        await dispatch(sockets[index + 1]!, "open");
        expect(hook.result.current.state).toBe("reconnecting");
      }
      await pendingStall();
      expect(hook.result.current.state).toBe("reconnecting");
      expect(hook.result.current.failure).toMatchObject({
        kind: "stalled",
        attempts: 3,
        retrying: true,
      });
      await flush(1_500);
      expect(sockets).toHaveLength(5);
    } finally {
      await hook.unmount();
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  });

  test("keeps retrying through a short outage of the browser's machine and recovers", async () => {
    // What a struggling connected machine returns while its control channel
    // is down: gateway timeouts, a stream the machine calls final, and
    // transport failures whose outcome the client cannot confirm.
    const outage = [
      controlFailure(504, "timeout", true),
      controlFailure(502, "stream", false),
      controlFailure(504, "timeout", true),
      unconfirmedTransportFailure(),
      controlFailure(502, "stream", false),
      unconfirmedTransportFailure(),
    ];
    const sockets: FakeBrowserSocket[] = [];
    let attaches = 0;
    const client = fakeClient({
      attachBrowserSession: async (_workspaceId, _browserSessionId, request) => {
        const failure = outage[attaches++];
        if (failure) throw failure;
        return attachment(request.targetId);
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserFrameStream({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          targetId: "target-1",
          webSocketFactory: (url, protocols) => {
            const socket = new FakeBrowserSocket(url, protocols);
            sockets.push(socket);
            return socket as unknown as BrowserFrameWebSocket;
          },
        }),
      undefined,
    );
    try {
      await flush(10);
      expect(attaches).toBe(1);
      expect(hook.result.current.state).toBe("reconnecting");
      // Each wait is longer than the one before, and none gives up.
      await flush(20_000);
      expect(attaches).toBe(7);
      // The failure stays until a picture proves the view is back.
      expect(hook.result.current.failure).toMatchObject({
        kind: "unreachable",
        attempts: 6,
        retrying: true,
        reference: "transport-request",
      });
      expect(sockets).toHaveLength(1);
      await dispatch(sockets[0]!, "open");
      await dispatch(sockets[0]!, "message", { data: frameMessage("target-1", 1).buffer });
      await flush(5);
      expect(hook.result.current.state).toBe("live");
      expect(hook.result.current.failure).toBeNull();
      expect(hook.result.current.error).toBeNull();
    } finally {
      await hook.unmount();
    }
  });

  test("tries again at once when the device comes back online", async () => {
    let attaches = 0;
    const client = fakeClient({
      attachBrowserSession: async () => {
        attaches += 1;
        throw unconfirmedTransportFailure();
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserFrameStream({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          targetId: "target-1",
          webSocketFactory: (url, protocols) =>
            new FakeBrowserSocket(url, protocols) as unknown as BrowserFrameWebSocket,
        }),
      undefined,
    );
    try {
      await flush(2_000);
      const before = attaches;
      expect(hook.result.current.failure?.retrying).toBe(true);
      await actRun(() => {
        window.dispatchEvent(new Event("online"));
      });
      expect(attaches).toBe(before + 1);
    } finally {
      await hook.unmount();
    }
  });

  test("stops retrying when the live view is refused", async () => {
    let attaches = 0;
    const client = fakeClient({
      attachBrowserSession: async () => {
        attaches += 1;
        throw new OpenGeniApiError(
          403,
          JSON.stringify({
            error: {
              status: 403,
              code: "forbidden",
              message: "missing permission: browser:control",
              retryable: false,
              requestId: "refused-request",
            },
          }),
          { mutation: true },
        );
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserFrameStream({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          targetId: "target-1",
          webSocketFactory: (url, protocols) =>
            new FakeBrowserSocket(url, protocols) as unknown as BrowserFrameWebSocket,
        }),
      undefined,
    );
    try {
      await flush(20_000);
      expect(attaches).toBe(1);
      expect(hook.result.current.state).toBe("error");
      expect(hook.result.current.failure).toMatchObject({
        kind: "refused",
        retrying: false,
        reference: "refused-request",
      });
      // A person can still ask again.
      await actRun(() => hook.result.current.reconnect());
      await flush(10);
      expect(attaches).toBe(2);
    } finally {
      await hook.unmount();
    }
  });

  test("rejects a frame from a controller generation outside the attachment", async () => {
    // Native frame hashing/decoding is real asynchronous work, not a logical timer.
    jest.useRealTimers();
    let socket: FakeBrowserSocket | null = null;
    const client = fakeClient({
      attachBrowserSession: async (_workspaceId, _browserSessionId, request) =>
        attachment(request.targetId),
    });
    const hook = await renderHook(
      () =>
        useBrowserFrameStream({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          targetId: "target-1",
          webSocketFactory: (url, protocols) => {
            socket = new FakeBrowserSocket(url, protocols);
            return socket as unknown as BrowserFrameWebSocket;
          },
        }),
      undefined,
    );
    await flush(10);
    await dispatch(socket!, "open");
    await dispatch(socket!, "message", {
      data: frameMessage("target-1", 1, "controller-forged").buffer,
    });
    await flush(5);
    expect(hook.result.current.error?.message).toContain("stale controller");
    expect(socket!.closed).toBe(true);
    await hook.unmount();
  });

  test("authenticates a browser relay in-band and unwraps canonical browser frames", async () => {
    // Native frame hashing/decoding is real asynchronous work, not a logical timer.
    jest.useRealTimers();
    let socket: FakeBrowserSocket | null = null;
    let attaches = 0;
    const client = fakeClient({
      attachBrowserSession: async (_workspaceId, _browserSessionId, request) => {
        attaches += 1;
        return relayAttachment(request.targetId);
      },
    });
    const hook = await renderHook(
      () =>
        useBrowserFrameStream({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          targetId: "target-1",
          webSocketFactory: (url, protocols) => {
            socket = new FakeBrowserSocket(url, protocols);
            return socket as unknown as BrowserFrameWebSocket;
          },
        }),
      undefined,
    );
    await flush(10);

    expect(socket!.url).toBe("wss://relay.example.test/stream?opaque-routing-key");
    expect(socket!.protocols).toEqual([]);
    await dispatch(socket!, "open");
    expect(socket!.sent).toHaveLength(1);
    const openDatagram = new Uint8Array(socket!.sent[0]!);
    expect(openDatagram[0]).toBe(1);
    expect(StreamOpen.decode(openDatagram.subarray(1))).toMatchObject({
      token: "ogs_test-relay-grant",
      role: 2,
      resumeFromSeq: "0",
      channel: {
        channelId: "browser-channel-1",
        workspaceId: WORKSPACE_ID,
        agentId: "agent-1",
        kind: 3,
        port: 20_001,
      },
    });

    // Data cannot be accepted until the relay has authenticated the viewer.
    await dispatch(socket!, "message", {
      data: relayMessage(
        3,
        StreamFrame.encode({
          channelId: "browser-channel-1",
          seq: "1",
          data: frameMessage("target-1", 1),
          producedAtMs: String(Date.now()),
        }).finish(),
      ),
    });
    expect(hook.result.current.frame).toBeNull();

    await dispatch(socket!, "message", {
      data: relayMessage(
        2,
        StreamOpenAck.encode({
          accepted: true,
          error: undefined,
          resumeFromSeq: "0",
        }).finish(),
      ),
    });
    await dispatch(socket!, "message", {
      data: relayMessage(
        3,
        StreamFrame.encode({
          channelId: "browser-channel-1",
          seq: "2",
          data: frameMessage("target-1", 2),
          producedAtMs: String(Date.now()),
        }).finish(),
      ),
    });
    await flush(5);
    expect(hook.result.current.state).toBe("live");
    expect(hook.result.current.frame?.sequence).toBe(2);
    // A producer that cannot continue must not leave the last picture marked
    // live. A new attachment opens a new producer.
    const ended = socket!;
    await dispatch(ended, "message", { data: relayMessage(4, new Uint8Array()) });
    await flush(5);
    expect(hook.result.current.state).toBe("reconnecting");
    expect(hook.result.current.failure).toMatchObject({ kind: "ended", retrying: true });
    expect(ended.closed).toBe(true);
    expect(attaches).toBe(1);
    await flush(400);
    expect(attaches).toBe(2);
    expect(socket).not.toBe(ended);
    await hook.unmount();
  });

  test("cannot publish a delayed frame from a detached socket after target switch", async () => {
    // Native frame hashing/decoding is real asynchronous work, not a logical timer.
    jest.useRealTimers();
    const sockets: FakeBrowserSocket[] = [];
    let release!: (value: ArrayBuffer) => void;
    const delayed = new (class extends Blob {
      override arrayBuffer(): Promise<ArrayBuffer> {
        return new Promise((resolve) => {
          release = resolve;
        });
      }
    })();
    const client = fakeClient({
      attachBrowserSession: async (_workspaceId, _browserSessionId, request) =>
        attachment(request.targetId),
    });
    const hook = await renderHook(
      (props: { targetId: string }) =>
        useBrowserFrameStream({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          targetId: props.targetId,
          webSocketFactory: (url, protocols) => {
            const socket = new FakeBrowserSocket(url, protocols);
            sockets.push(socket);
            return socket as unknown as BrowserFrameWebSocket;
          },
        }),
      { targetId: "target-1" },
    );
    await flush(10);
    await dispatch(sockets[0]!, "open");
    await dispatch(sockets[0]!, "message", { data: delayed });
    await hook.rerender({ targetId: "target-2" });
    await flush(10);
    release(frameMessage("target-1", 9).buffer as ArrayBuffer);
    await flush(20);
    expect(hook.result.current.frame).toBeNull();
    expect(sockets[0]?.closed).toBe(true);
    await hook.unmount();
  });
});

describe("BrowserViewer", () => {
  test("sends fenced history actions once and keeps keyboard focus while history is pending", async () => {
    let finishBack!: (receipt: BrowserActionReceipt) => void;
    const fixture = await renderViewerInputFixture(
      async (request, current) => {
        if (request.action.type === "history" && request.action.direction === "back") {
          return await new Promise<BrowserActionReceipt>((resolve) => {
            finishBack = resolve;
          });
        }
        return receipt(current, request.operationId);
      },
      false,
      false,
      undefined,
      { initialTarget: { ...target(), url: "https://example.test/start" } },
    );
    try {
      const back = fixture.rendered.container.querySelector<HTMLButtonElement>(
        "button[aria-label='Back']",
      )!;
      const forward = fixture.rendered.container.querySelector<HTMLButtonElement>(
        "button[aria-label='Forward']",
      )!;
      await actRun(() => {
        back.focus();
        back.click();
        back.click();
        forward.click();
      });
      await flush();
      expect(fixture.actions).toHaveLength(1);
      expect(fixture.actions[0]).toMatchObject({
        targetId: "target-1",
        expectedTargetGeneration: "target-1-generation",
        expectedDocumentGeneration: "document-1",
        expectedFrameId: "frame-document-1",
        action: { type: "history", direction: "back" },
      });
      expect(back.getAttribute("aria-disabled")).toBe("true");
      expect(forward.getAttribute("aria-disabled")).toBe("true");
      expect(document.activeElement).toBe(back);
      expect(
        fixture.rendered.container.querySelector<HTMLButtonElement>("button[aria-label='Reload']")!
          .disabled,
      ).toBe(true);
      await actRun(() =>
        finishBack(
          receipt(
            observation(BROWSER_SESSION_ID, {
              ...target(),
              documentGeneration: "document-2",
              url: "https://example.test/previous",
            }),
            fixture.actions[0]!.operationId,
          ),
        ),
      );
      await flush();
      expect(back.getAttribute("aria-disabled")).toBeNull();
      expect(document.activeElement).toBe(back);
      await actRun(() => {
        forward.focus();
        forward.click();
      });
      await flush();
      expect(fixture.actions).toHaveLength(2);
      expect(fixture.actions[1]).toMatchObject({
        targetId: "target-1",
        expectedTargetGeneration: "target-1-generation",
        expectedDocumentGeneration: "document-2",
        expectedFrameId: "frame-document-2",
        action: { type: "history", direction: "forward" },
      });
      expect(fixture.actions[1]!.operationId).not.toBe(fixture.actions[0]!.operationId);
      expect(document.activeElement).toBe(forward);
    } finally {
      await fixture.rendered.unmount();
    }
  });

  test("keeps the focused address through history without submitting it", async () => {
    const fixture = await renderViewerInputFixture(
      async (request, current) =>
        receipt(
          {
            ...current,
            target: { ...current.target, url: "https://example.test/previous" },
          },
          request.operationId,
        ),
      false,
      false,
      undefined,
      { initialTarget: { ...target(), url: "https://example.test/start" } },
    );
    try {
      const address = fixture.rendered.container.querySelector<HTMLInputElement>(
        "input[aria-label='Address']",
      )!;
      // Unfocused, the address reads without its scheme; focused, it is the full URL.
      expect(address.value).toBe("example.test/start");
      await actRun(() => address.focus());
      const draft = address.value;
      expect(draft).toBe("https://example.test/start");
      await actRun(() => {
        fixture.rendered.container
          .querySelector<HTMLButtonElement>("button[aria-label='Back']")!
          .click();
      });
      await flush();
      expect(address.value).toBe(draft);
      expect(document.activeElement).toBe(address);
      expect(fixture.actions.map(({ action }) => action)).toEqual([
        { type: "history", direction: "back" },
      ]);
    } finally {
      await fixture.rendered.unmount();
    }
  });

  test("refuses a late history observation after switching tabs before the new frame arrives", async () => {
    let finishBack!: (receipt: BrowserActionReceipt) => void;
    const fixture = await renderViewerInputFixture(
      () =>
        new Promise<BrowserActionReceipt>((resolve) => {
          finishBack = resolve;
        }),
      false,
      false,
      undefined,
      { initialTarget: { ...target(), url: "https://example.test/start" } },
    );
    try {
      const back = fixture.rendered.container.querySelector<HTMLButtonElement>(
        "button[aria-label='Back']",
      )!;
      await actRun(() => back.click());
      await flush();
      expect(fixture.actions).toHaveLength(1);
      await actRun(() => {
        [...fixture.rendered.container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent === "Second tab")!
          .click();
      });
      await flush();
      await actRun(() =>
        finishBack(
          receipt(
            observation(BROWSER_SESSION_ID, {
              ...target(),
              documentGeneration: "document-2",
            }),
            fixture.actions[0]!.operationId,
          ),
        ),
      );
      await flush();
      expect(back.disabled).toBe(false);
      expect(back.getAttribute("aria-disabled")).toBeNull();
      expect(
        [...fixture.rendered.container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent === "Second tab")!
          .parentElement!.classList.contains("bg-og-bg"),
      ).toBe(true);
      await actRun(() => back.click());
      await flush();
      expect(fixture.actions).toHaveLength(2);
      expect(fixture.actions[0]!.targetId).toBe("target-1");
      expect(fixture.actions[1]!.targetId).toBe("target-2");
      expect(fixture.actions[1]!.action).toEqual({
        type: "history",
        direction: "back",
      });
    } finally {
      await fixture.rendered.unmount();
    }
  });

  test("uses the new document frame after history succeeds without an observation", async () => {
    // Native frame hashing/decoding is real asynchronous work, not a logical timer.
    jest.useRealTimers();
    const canvas = mockBrowserCanvas();
    let observed = false;
    const fixture = await renderViewerInputFixture(
      async (request, current) => ({
        ...receipt(current, request.operationId),
        observation: null,
      }),
      false,
      false,
      async (current) => {
        if (observed) throw new Error("Synthetic semantic observation unavailable");
        observed = true;
        return current;
      },
      { initialTarget: { ...target(), url: "https://example.test/start" } },
    );
    try {
      await fixture.frame(1);
      await actRun(() =>
        fixture.rendered.container
          .querySelector<HTMLButtonElement>("button[aria-label='Back']")!
          .click(),
      );
      await flush();
      expect(fixture.actions[0]).toMatchObject({
        expectedTargetGeneration: "target-1-generation",
        expectedDocumentGeneration: "document-1",
        expectedFrameId: "frame-1",
        observationMode: "none",
        action: { type: "history", direction: "back" },
      });
      await fixture.frame(2, { documentGeneration: "document-2" });
      await flush(2_100);
      await actRun(() =>
        fixture.rendered.container
          .querySelector<HTMLButtonElement>("button[aria-label='Forward']")!
          .click(),
      );
      await flush();
      expect(fixture.actions).toHaveLength(2);
      expect(fixture.actions[1]).toMatchObject({
        expectedTargetGeneration: "target-1-generation",
        expectedDocumentGeneration: "document-2",
        expectedFrameId: "frame-2",
        observationMode: "none",
        action: { type: "history", direction: "forward" },
      });
    } finally {
      await fixture.rendered.unmount();
      canvas.restore();
    }
  });

  test.each([
    { controllerGeneration: "another-controller" },
    { browserSessionId: PEER_BROWSER_SESSION_ID },
    { targetGeneration: "another-target-generation" },
    // A picture of another document of the same tab is still that tab: its own
    // document generation fences the action (see "keeps the last picture ...").
  ])("refuses history without a matching frame or observation: %j", async (mismatch) => {
    const canvas = mockBrowserCanvas();
    const fixture = await renderViewerInputFixture(undefined, false, false, async () => {
      throw new Error("Synthetic semantic observation unavailable");
    });
    try {
      await fixture.frame(1, mismatch);
      await actRun(() =>
        fixture.rendered.container
          .querySelector<HTMLButtonElement>("button[aria-label='Back']")!
          .click(),
      );
      await flush();
      expect(fixture.actions).toEqual([]);
    } finally {
      await fixture.rendered.unmount();
      canvas.restore();
    }
  });

  test("disables history when no tab is selected", async () => {
    const fixture = await renderViewerInputFixture(undefined, false, false, undefined, {
      noTargets: true,
    });
    try {
      for (const label of ["Back", "Forward"]) {
        const button = fixture.rendered.container.querySelector<HTMLButtonElement>(
          `button[aria-label='${label}']`,
        )!;
        expect(button.disabled).toBe(true);
        await actRun(() => button.click());
      }
      expect(fixture.actions).toEqual([]);
    } finally {
      await fixture.rendered.unmount();
    }
  });

  test("disables history during a tab mutation", async () => {
    let finishSelection!: () => void;
    const fixture = await renderViewerInputFixture(undefined, false, false, undefined, {
      selectTarget: () =>
        new Promise<void>((resolve) => {
          finishSelection = resolve;
        }),
    });
    try {
      await actRun(() => {
        [...fixture.rendered.container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent === "Second tab")!
          .click();
      });
      await flush();
      for (const label of ["Back", "Forward"]) {
        const button = fixture.rendered.container.querySelector<HTMLButtonElement>(
          `button[aria-label='${label}']`,
        )!;
        expect(button.disabled).toBe(true);
        await actRun(() => button.click());
      }
      expect(fixture.actions).toEqual([]);
      await actRun(() => finishSelection());
      await flush();
      expect(
        fixture.rendered.container.querySelector<HTMLButtonElement>("button[aria-label='Back']")!
          .disabled,
      ).toBe(false);
    } finally {
      await fixture.rendered.unmount();
    }
  });

  test.each(["failed", "outcome_unknown"] as const)(
    "preserves %s history outcome without automatic retry",
    async (state) => {
      const fixture = await renderViewerInputFixture(
        async (request) => ({
          ...receipt(observation(), request.operationId),
          state,
          observation: null,
          error: {
            code: "resource_unavailable",
            message: "Synthetic history failure",
            retryable: false,
          },
        }),
        false,
        false,
        undefined,
        { initialTarget: { ...target(), url: "https://example.test/start" } },
      );
      try {
        await actRun(() =>
          fixture.rendered.container
            .querySelector<HTMLButtonElement>("button[aria-label='Back']")!
            .click(),
        );
        await flush(40);
        expect(fixture.actions.map(({ action }) => action)).toEqual([
          { type: "history", direction: "back" },
        ]);
        expect(fixture.rendered.container.textContent).toContain(
          state === "failed" ? "Browser input failed" : "Input result unknown",
        );
        expect(fixture.rendered.container.textContent).toContain(
          "Inspect the page before continuing.",
        );
        expect(fixture.rendered.container.textContent).not.toContain("Synthetic history failure");
        expect(
          fixture.rendered.container
            .querySelector<HTMLButtonElement>("button[aria-label='Back']")!
            .getAttribute("aria-disabled"),
        ).toBeNull();
      } finally {
        await fixture.rendered.unmount();
      }
    },
  );

  test.each([true, false])(
    "surfaces target discovery failure and retries inventory (live frames=%s)",
    async (liveFrames) => {
      const current = browserSession();
      current.capabilities.liveFrames = liveFrames;
      const currentTarget = target();
      let fail = true;
      let targetCalls = 0;
      const client = fakeClient({
        listBrowserSessions: async () => ({ revision: 1, sessions: [current] }),
        getBrowserSession: async () => current,
        listBrowserTargets: async () => {
          targetCalls += 1;
          if (fail) throw new Error("Browser target discovery timed out");
          return {
            browserSessionId: current.id,
            controllerGeneration: "controller-1",
            targets: [currentTarget],
          };
        },
        observeBrowserTarget: async () => observation(current.id, currentTarget),
        attachBrowserSession: async () => attachment(currentTarget.id),
      });
      const rendered = await renderComponent(
        <BrowserViewer
          client={client}
          workspaceId={WORKSPACE_ID}
          sessionId={SESSION_ID}
          webSocketFactory={(url, protocols) =>
            new FakeBrowserSocket(url, protocols) as unknown as BrowserFrameWebSocket
          }
        />,
      );
      try {
        await flush(30);
        expect(rendered.container.textContent).toContain("The connection to the browser dropped.");
        expect(rendered.container.textContent).not.toContain("Browser target discovery timed out");
        expect(rendered.container.textContent).not.toContain("Semantic browser");
        const retry = [...rendered.container.querySelectorAll("button")].find(
          (button) => button.textContent === "Reconnect",
        );
        expect(retry).toBeDefined();
        const before = targetCalls;
        fail = false;
        await actRun(() => retry!.click());
        await flush(30);
        expect(targetCalls).toBeGreaterThan(before);
        expect(rendered.container.textContent).not.toContain("Browser target discovery timed out");
        expect(
          rendered.container.querySelector<HTMLInputElement>('input[aria-label="Address"]')?.value,
        ).toBe("opengeni.ai");
      } finally {
        await rendered.unmount();
      }
    },
  );

  test("keeps the frame connection warm without AX polling behind another dock tab", async () => {
    // Native frame hashing/decoding is real asynchronous work, not a logical timer.
    jest.useRealTimers();
    let observationCalls = 0;
    let inventoryCalls = 0;
    const sockets: FakeBrowserSocket[] = [];
    const currentTarget = target();
    const client = fakeClient({
      listBrowserSessions: async () => ({
        revision: 1,
        sessions: [browserSession()],
      }),
      getBrowserSession: async () => browserSession(),
      listBrowserTargets: async () => {
        inventoryCalls += 1;
        return {
          browserSessionId: BROWSER_SESSION_ID,
          controllerGeneration: "controller-1",
          targets: [currentTarget],
        };
      },
      observeBrowserTarget: async () => {
        observationCalls += 1;
        return observation(BROWSER_SESSION_ID, currentTarget);
      },
      attachBrowserSession: async () => attachment(currentTarget.id),
    });
    const viewer = (active: boolean) => (
      <BrowserViewer
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        active={active}
        webSocketFactory={(url, protocols) => {
          const socket = new FakeBrowserSocket(url, protocols);
          sockets.push(socket);
          return socket as unknown as BrowserFrameWebSocket;
        }}
      />
    );
    const rendered = await renderComponent(viewer(true));
    await flush(30);
    expect(observationCalls).toBe(1);
    expect(sockets).toHaveLength(1);
    await dispatch(sockets[0]!, "open");
    await dispatch(sockets[0]!, "message", {
      data: frameMessage(currentTarget.id, 1).buffer,
    });
    await flush(10);

    try {
      await rendered.rerender(viewer(false));
      await flush(2_100);
      expect(inventoryCalls).toBeGreaterThan(1);
      expect(observationCalls).toBe(1);
      expect(sockets[0]?.closed).toBe(false);

      await rendered.rerender(viewer(true));
      await flush(2_100);
      expect(observationCalls).toBe(1);
      expect(sockets).toHaveLength(1);

      await dispatch(sockets[0]!, "close");
      await flush(20);
      expect(observationCalls).toBe(2);
    } finally {
      await rendered.unmount();
    }
  });

  test("retires a stale Connected Machine browser and stops polling the permanent conflict", async () => {
    const stale = {
      ...browserSession(),
      placement: {
        kind: "connected_machine" as const,
        sandboxId: SANDBOX_GROUP_ID,
      },
    };
    const lost = lostConnectedBrowser();
    let catalogCalls = 0;
    let targetCalls = 0;
    const client = fakeClient({
      listBrowserSessions: async () => ({
        revision: ++catalogCalls,
        sessions: catalogCalls === 1 ? [stale] : [lost],
      }),
      getBrowserSession: async () => stale,
      listBrowserTargets: async () => {
        targetCalls += 1;
        throw new OpenGeniApiError(
          409,
          JSON.stringify({
            error: {
              status: 409,
              code: "conflict",
              message: "This browser belonged to a previous task placement and was retired.",
              retryable: false,
              outcomeUnknown: false,
              details: {
                interactionResource: "browser_session",
                interactionFailureCode: "source_placement_changed",
                interactionLifecycle: "lost",
              },
            },
          }),
        );
      },
    });

    const rendered = await renderComponent(
      <BrowserViewer client={client} workspaceId={WORKSPACE_ID} sessionId={SESSION_ID} />,
    );
    await flush(120);
    expect(catalogCalls).toBeGreaterThanOrEqual(2);
    expect(targetCalls).toBe(1);
    expect(rendered.container.textContent).toContain("Browser unavailable");
    expect(rendered.container.textContent).toContain("This chat moved to another computer.");
    await flush(900);
    expect(targetCalls).toBe(1);
    await rendered.unmount();
  });

  test("explains a browser kept on the machine its chat moved away from", async () => {
    const kept = {
      ...browserSession(),
      placement: {
        kind: "connected_machine" as const,
        sandboxId: SANDBOX_GROUP_ID,
      },
    };
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [kept] }),
      getBrowserSession: async () => kept,
      listBrowserTargets: async () => {
        throw new OpenGeniApiError(
          409,
          JSON.stringify({
            error: {
              status: 409,
              code: "conflict",
              message: `This browser runs on Connected Machine ${SANDBOX_GROUP_ID}, and this task now runs on another machine.`,
              retryable: false,
              outcomeUnknown: false,
              details: {
                interactionResource: "browser_session",
                interactionFailureCode: "source_placement_elsewhere",
                connectedSandboxId: SANDBOX_GROUP_ID,
              },
            },
          }),
        );
      },
    });

    const rendered = await renderComponent(
      <BrowserViewer client={client} workspaceId={WORKSPACE_ID} sessionId={SESSION_ID} />,
    );
    await flush(120);
    expect(rendered.container.textContent).toContain(
      "This chat is working on another computer right now.",
    );
    expect(rendered.container.textContent).not.toContain(SANDBOX_GROUP_ID);
    await rendered.unmount();
  });

  test.each([false, true])(
    "explains the task's lost browser with live peers=%s",
    async (withPeer) => {
      const lost: BrowserSession = {
        ...browserSession(),
        name: "Research browser",
        lifecycle: "lost",
        failureCode: "provider_deadline_rotation",
      };
      const peer = browserSession(PEER_BROWSER_SESSION_ID, PEER_SESSION_ID, "Peer browser");
      let controllerCalls = 0;
      const client = fakeClient({
        listBrowserSessions: async () => ({
          revision: 1,
          sessions: withPeer ? [lost, peer] : [lost],
        }),
        getBrowserSession: async () => {
          controllerCalls += 1;
          return lost;
        },
      });
      const rendered = await renderComponent(
        <BrowserViewer
          client={client}
          workspaceId={WORKSPACE_ID}
          sessionId={SESSION_ID}
          renderEmpty={() => <p>Custom empty viewer</p>}
        />,
      );
      try {
        await flush(60);
        expect(rendered.container.textContent).toContain("Browser unavailable");
        expect(rendered.container.textContent).toContain("Research browser");
        expect(rendered.container.textContent).toContain("reached its time limit");
        expect(rendered.container.textContent).not.toContain("Custom empty viewer");
        expect(rendered.container.textContent).not.toContain("provider_deadline_rotation");
        expect(controllerCalls).toBe(0);
      } finally {
        await rendered.unmount();
      }
    },
  );

  test("a host's own empty screen keeps the host's toolbar actions", async () => {
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [] }),
    });
    const rendered = await renderComponent(
      <BrowserViewer
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        renderEmpty={() => <p>Custom empty viewer</p>}
        toolbarEnd={<button type="button">Hide the browser</button>}
      />,
    );
    try {
      await flush(60);
      expect(rendered.container.textContent).toContain("Custom empty viewer");
      expect(
        [...rendered.container.querySelectorAll("button")].some(
          (button) => button.textContent === "Hide the browser",
        ),
      ).toBe(true);
    } finally {
      await rendered.unmount();
    }
  });

  test("does not show a peer's loss or a loss older than the task's closed browser", async () => {
    const own = { ...browserSession(), lifecycle: "ended" as const };
    const old = {
      ...browserSession("66666666-4444-4444-8444-444444444444"),
      lifecycle: "lost" as const,
    };
    const peer = {
      ...browserSession(PEER_BROWSER_SESSION_ID, PEER_SESSION_ID, "Peer browser"),
      lifecycle: "lost" as const,
    };
    for (const sessions of [[peer], [own, old, peer]]) {
      const client = fakeClient({
        listBrowserSessions: async () => ({ revision: 1, sessions }),
      });
      const rendered = await renderComponent(
        <BrowserViewer client={client} workspaceId={WORKSPACE_ID} sessionId={SESSION_ID} />,
      );
      try {
        await flush(60);
        expect(rendered.container.textContent).toContain("No browser open");
        expect(rendered.container.textContent).not.toContain("Browser unavailable");
        expect(rendered.container.textContent).not.toContain("Peer browser");
      } finally {
        await rendered.unmount();
      }
    }
  });

  test("restores the task's last selected BrowserSession", async () => {
    const current = browserSession();
    const peer = browserSession(PEER_BROWSER_SESSION_ID, PEER_SESSION_ID, "Peer browser");
    const client = fakeClient({
      listBrowserSessions: async () => ({
        revision: 1,
        sessions: [current, peer],
      }),
      getBrowserSession: async (_workspaceId, browserSessionId) =>
        browserSessionId === peer.id ? peer : current,
      listBrowserTargets: async (_workspaceId, browserSessionId) => ({
        browserSessionId,
        controllerGeneration: "controller-1",
        targets: [],
      }),
    });
    const changes: Array<string | null> = [];
    const viewer = (enabled: boolean) => (
      <BrowserViewer
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        enabled={enabled}
        initialBrowserSessionId={peer.id}
        onBrowserSessionIdChange={(browserSessionId) => changes.push(browserSessionId)}
      />
    );
    const rendered = await renderComponent(viewer(true));
    await flush(40);

    expect(rendered.container.querySelector("summary")?.textContent).toContain("Peer browser");
    await rendered.rerender(viewer(false));
    await flush(10);
    await rendered.rerender(viewer(true));
    await flush(40);
    expect(rendered.container.querySelector("summary")?.textContent).toContain("Peer browser");
    expect(changes).toEqual([]);
    await rendered.unmount();
  });

  test("ignores standalone modifier keydowns before a browser shortcut", () => {
    const event = (key: string, overrides: Partial<Parameters<typeof browserKey>[0]> = {}) => ({
      altKey: false,
      ctrlKey: false,
      key,
      metaKey: false,
      shiftKey: false,
      ...overrides,
    });

    expect(browserKey(event("Meta", { metaKey: true }))).toBeNull();
    expect(browserKey(event("Control", { ctrlKey: true }))).toBeNull();
    expect(browserKey(event("Alt", { altKey: true }))).toBeNull();
    expect(browserKey(event("a", { metaKey: true }), "mac")).toBe("Mod+a");
    expect(browserKey(event("a", { ctrlKey: true }), "mac")).toBe("Control+a");
    expect(browserKey(event("a", { ctrlKey: true }), "other")).toBe("Mod+a");
    expect(browserKey(event("a", { metaKey: true }), "other")).toBe("Meta+a");
  });

  test("treats the browser address field as an omnibox", () => {
    expect(normalizeBrowserAddress("example.com")).toBe("https://example.com/");
    expect(normalizeBrowserAddress("localhost:3000/test")).toBe("http://localhost:3000/test");
    expect(normalizeBrowserAddress("opengeni browser platform")).toBe(
      "https://www.google.com/search?q=opengeni%20browser%20platform",
    );
  });

  test("keeps a struggling connected machine's live view calm, localized and retrying", async () => {
    const current = browserSession();
    const currentTarget = target();
    let machineAnswers = false;
    let attaches = 0;
    const sockets: FakeBrowserSocket[] = [];
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [current] }),
      getBrowserSession: async () => current,
      listBrowserTargets: async () => ({
        browserSessionId: current.id,
        controllerGeneration: "controller-1",
        targets: [currentTarget],
      }),
      observeBrowserTarget: async () => observation(current.id, currentTarget),
      heartbeatBrowserSession: async () => undefined as never,
      attachBrowserSession: async (_workspaceId, _browserSessionId, request) => {
        attaches += 1;
        if (machineAnswers) return attachment(request.targetId);
        throw new OpenGeniApiError(
          502,
          JSON.stringify({
            error: {
              status: 502,
              code: "upstream_unavailable",
              message: "The connected machine could not open the browser live view stream.",
              retryable: false,
              requestId: "outer-browser-request",
              details: {
                interactionLayer: "connected_machine",
                interactionSurface: "browser",
                controlFailureCode: "stream",
                controlRequestId: "inner-browser-request",
              },
            },
          }),
          { mutation: true },
        );
      },
    });
    const rendered = await renderComponent(
      <BrowserViewer
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        webSocketFactory={(url, protocols) => {
          const socket = new FakeBrowserSocket(url, protocols);
          sockets.push(socket);
          return socket as unknown as BrowserFrameWebSocket;
        }}
      />,
    );
    try {
      await flush(40);
      // A first failure reads as reconnecting, not as an error.
      expect(rendered.container.textContent).toContain("Reconnecting…");
      expect(rendered.container.textContent).not.toContain("Live view disconnected");

      await flush(3_000);
      const text = rendered.container.textContent ?? "";
      expect(attaches).toBeGreaterThanOrEqual(4);
      expect(text).toContain("Can't reach the browser");
      expect(text).toContain("The computer running the browser couldn't open the live view.");
      expect(text).toContain("Trying again automatically.");
      expect(text).toContain("Reference outer-browser-request");
      // Server and transport sentences are diagnostics, never shown.
      expect(text).not.toContain("could not open the browser live view stream");
      expect(text).not.toContain("API 502");

      // The machine answers again: "Try now" connects without waiting.
      machineAnswers = true;
      const tryNow = [...rendered.container.querySelectorAll("button")].find(
        (button) => button.textContent === "Try now",
      );
      expect(tryNow).toBeDefined();
      const before = attaches;
      await actRun(() => tryNow!.click());
      await flush(20);
      expect(attaches).toBe(before + 1);
      expect(sockets).toHaveLength(1);
    } finally {
      await rendered.unmount();
    }
  });

  for (const placement of [
    { kind: "connected_machine", sandboxId: SANDBOX_GROUP_ID },
    { kind: "sandbox_group", sandboxGroupId: SANDBOX_GROUP_ID },
  ] as const) {
    test(`reconnects the same ${placement.kind} browser after an attachment authority error`, async () => {
      const current = { ...browserSession(), placement };
      const currentTarget = target();
      const attachedDevice = attachedBrowserDevice();
      const unrelatedLostChrome: BrowserSession = {
        ...browserSession(PEER_BROWSER_SESSION_ID, PEER_SESSION_ID),
        lifecycle: "lost",
        failureCode: "controller_transition_expired",
        placement: { kind: "attached_device", deviceId: attachedDevice.id },
      };
      const attachedIds: string[] = [];
      let creates = 0;
      let inputs = 0;
      const sockets: FakeBrowserSocket[] = [];
      const client = fakeClient({
        listBrowserSessions: async () => ({
          revision: 1,
          sessions: [current, unrelatedLostChrome],
        }),
        getBrowserSession: async () => current,
        listBrowserTargets: async () => ({
          browserSessionId: current.id,
          controllerGeneration: "controller-1",
          targets: [currentTarget],
        }),
        observeBrowserTarget: async () => observation(current.id, currentTarget),
        attachBrowserSession: async (_workspaceId, id) => {
          attachedIds.push(id);
          if (attachedIds.length === 1) {
            throw new OpenGeniApiError(
              409,
              JSON.stringify({
                message: "BrowserSession controller authority changed",
              }),
            );
          }
          return attachment(currentTarget.id);
        },
        createBrowserSession: async () => {
          creates += 1;
          return mutation();
        },
        actInBrowser: async () => {
          inputs += 1;
          return receipt(observation());
        },
      });
      const rendered = await renderComponent(
        <BrowserViewer
          client={client}
          workspaceId={WORKSPACE_ID}
          sessionId={SESSION_ID}
          webSocketFactory={(url, protocols) => {
            const socket = new FakeBrowserSocket(url, protocols);
            sockets.push(socket);
            return socket as unknown as BrowserFrameWebSocket;
          }}
        />,
      );
      try {
        await flush(40);
        expect(rendered.container.textContent).toContain("Live view disconnected");
        expect(rendered.container.textContent).not.toContain("Chrome reconnected");
        const reconnect = [...rendered.container.querySelectorAll("button")].find(
          (button) => button.textContent === "Reconnect",
        );
        expect(reconnect).toBeDefined();
        await actRun(async () => reconnect!.click());
        await flush(30);
        expect(attachedIds).toEqual([current.id, current.id]);
        expect(sockets).toHaveLength(1);
        await dispatch(sockets[0]!, "open");
        expect(rendered.container.textContent).not.toContain("controller authority changed");
        expect(creates).toBe(0);
        expect(inputs).toBe(0);
      } finally {
        await rendered.unmount();
      }
    });
  }

  test("keeps fresh-browser recovery scoped to the selected attached Chrome", async () => {
    const device = attachedBrowserDevice();
    const current = {
      ...browserSession(),
      placement: { kind: "attached_device" as const, deviceId: device.id },
    };
    const currentTarget = target();
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [current] }),
      listAttachedBrowsers: async () => ({
        revision: 1,
        devices: [device],
        bridges: [attachedBrowserBridge()],
      }),
      getBrowserSession: async () => current,
      listBrowserTargets: async () => ({
        browserSessionId: current.id,
        controllerGeneration: "controller-1",
        targets: [currentTarget],
      }),
      observeBrowserTarget: async () => observation(current.id, currentTarget),
      attachBrowserSession: async () => {
        throw new OpenGeniApiError(
          409,
          JSON.stringify({
            message: "BrowserSession placement instance changed",
          }),
        );
      },
    });
    const rendered = await renderComponent(
      <BrowserViewer client={client} workspaceId={WORKSPACE_ID} sessionId={SESSION_ID} />,
    );
    try {
      await flush(40);
      expect(rendered.container.textContent).toContain("Chrome reconnected");
      expect(rendered.container.textContent).toContain("Open a fresh Connected Chrome");
      expect(
        [...rendered.container.querySelectorAll("button")].some(
          (button) => button.textContent === "Reconnect",
        ),
      ).toBe(false);
    } finally {
      await rendered.unmount();
    }
  });

  test("keeps diagnostic counts unavailable until the tab has an observation", async () => {
    const current = browserSession();
    const currentTarget = target();
    let completeObservation!: (value: BrowserObservation) => void;
    const pendingObservation = new Promise<BrowserObservation>((resolve) => {
      completeObservation = resolve;
    });
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [current] }),
      getBrowserSession: async () => current,
      listBrowserTargets: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [currentTarget],
      }),
      observeBrowserTarget: async () => pendingObservation,
      attachBrowserSession: async () => attachment(currentTarget.id),
    });
    const rendered = await renderComponent(
      <BrowserViewer
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        webSocketFactory={(url, protocols) =>
          new FakeBrowserSocket(url, protocols) as unknown as BrowserFrameWebSocket
        }
      />,
    );
    try {
      await flush(40);
      const debug = rendered.container.querySelector<HTMLButtonElement>(
        "button[aria-controls='browser-diagnostics-drawer']",
      );
      expect(debug).not.toBeNull();
      await actRun(() => debug!.click());
      await flush(10);
      const summary = rendered.container.querySelector(
        "section[aria-labelledby='browser-page-title']",
      );
      expect(summary).not.toBeNull();
      const counts = () => [...summary!.querySelectorAll("dd")].map((cell) => cell.textContent);
      expect(counts()).toEqual(["Unavailable", "Unavailable", "Unavailable", "Unavailable"]);

      await actRun(() => completeObservation(observation(BROWSER_SESSION_ID, currentTarget)));
      await flush(10);
      expect(counts()).toEqual(["0", "0", "0", "0"]);
    } finally {
      completeObservation(observation(BROWSER_SESSION_ID, currentTarget));
      await rendered.unmount();
    }
  });

  test("opens actionable runtime and tab diagnostics without leaving the browser", async () => {
    const current = browserSession();
    const currentTarget = target();
    const download = browserDownload();
    const saves: unknown[] = [];
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [current] }),
      getBrowserSession: async () => current,
      listBrowserTargets: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [currentTarget],
      }),
      observeBrowserTarget: async () => ({
        ...observation(BROWSER_SESSION_ID, currentTarget),
        diagnostics: {
          consoleErrorCount: 1,
          failedRequestCount: 1,
          downloadCount: 1,
          pageErrorCount: 0,
        },
      }),
      attachBrowserSession: async () => attachment(currentTarget.id),
      listBrowserDiagnostics: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targetId: currentTarget.id,
        targetGeneration: currentTarget.targetGeneration,
        entries: [
          {
            sequence: 1,
            kind: "failed_request",
            level: "error",
            message: "Request failed with status 503",
            url: "https://opengeni.ai/api/health",
            method: "GET",
            status: 503,
            filename: null,
            occurredAt: NOW,
          },
        ],
        cursor: 1,
        truncated: false,
      }),
      listBrowserDownloads: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        downloads: [download],
      }),
      saveBrowserDownload: async (_workspaceId, browserSessionId, downloadId, request) => {
        saves.push({ browserSessionId, downloadId, request });
        return {
          download,
          destinationPath: request.destinationPath,
          fileId: "13131313-1313-4313-8313-131313131313",
          operationId: request.operationId,
          replayed: false,
        };
      },
    });
    const rendered = await renderComponent(
      <BrowserViewer
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        webSocketFactory={(url, protocols) =>
          new FakeBrowserSocket(url, protocols) as unknown as BrowserFrameWebSocket
        }
      />,
    );
    await flush(40);

    const debug = rendered.container.querySelector<HTMLButtonElement>(
      "button[aria-controls='browser-diagnostics-drawer']",
    );
    expect(debug).not.toBeNull();
    await actRun(() => debug!.click());
    await flush(10);

    const drawer = rendered.container.querySelector("[aria-label='Browser diagnostics']");
    expect(drawer?.querySelector("#browser-page-title")?.textContent?.trim()).toBe(
      "Tab diagnostics",
    );
    expect(drawer?.textContent).toContain("Includes earlier pages in this tab.");
    expect(
      [...drawer!.querySelectorAll("section[aria-labelledby='browser-page-title'] dd")].map(
        (cell) => cell.textContent,
      ),
    ).toEqual(["1", "0", "1", "1"]);
    expect(drawer?.textContent).toContain("chromium 151 · headless");
    expect(drawer?.textContent).toContain("opengeni.cdp.v1");
    expect(drawer?.textContent).toContain("Semantic page structure available");
    expect(drawer?.textContent).toContain("Request failed with status 503");
    expect(drawer?.textContent).toContain("GET · 503 · https://opengeni.ai/api/health");
    expect(drawer?.textContent).toContain("report.pdf");

    const destination = rendered.container.querySelector<HTMLInputElement>(
      "input[aria-label='Workspace path for report.pdf']",
    );
    expect(destination).not.toBeNull();
    await actRun(() => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setValue?.call(destination, "reports/final.pdf");
      destination!.dispatchEvent(new InputEvent("input", { bubbles: true }));
    });
    const save = destination
      ?.closest("li")
      ?.querySelector<HTMLButtonElement>("button:not([disabled])");
    expect(save?.textContent?.trim()).toBe("Save");
    await actRun(() => save!.click());
    await flush(10);
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({
      browserSessionId: BROWSER_SESSION_ID,
      downloadId: download.id,
      request: { destinationPath: "reports/final.pdf", overwrite: false },
    });
    expect(drawer?.textContent).toContain("Saved");

    const close = rendered.container.querySelector<HTMLButtonElement>(
      "button[aria-label='Close browser diagnostics']",
    );
    expect(close).not.toBeNull();
    await actRun(() => close!.click());
    expect(rendered.container.querySelector("[aria-label='Browser diagnostics']")).toBeNull();
    await rendered.unmount();
  });

  test("does not advertise or query downloads when the selected controller lacks them", async () => {
    const current = browserSession();
    current.capabilities = { ...current.capabilities, downloads: false };
    const currentTarget = target();
    let downloadQueries = 0;
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [current] }),
      getBrowserSession: async () => current,
      listBrowserTargets: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [currentTarget],
      }),
      observeBrowserTarget: async () => observation(BROWSER_SESSION_ID, currentTarget),
      attachBrowserSession: async () => attachment(currentTarget.id),
      listBrowserDiagnostics: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targetId: currentTarget.id,
        targetGeneration: currentTarget.targetGeneration,
        entries: [],
        cursor: 0,
        truncated: false,
      }),
      listBrowserDownloads: async () => {
        downloadQueries += 1;
        throw new Error("unsupported");
      },
    });
    const rendered = await renderComponent(
      <BrowserViewer
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        webSocketFactory={(url, protocols) =>
          new FakeBrowserSocket(url, protocols) as unknown as BrowserFrameWebSocket
        }
      />,
    );
    await flush(30);
    const debug = rendered.container.querySelector<HTMLButtonElement>(
      "button[aria-controls='browser-diagnostics-drawer']",
    );
    await actRun(() => debug!.click());
    await flush(10);

    expect(rendered.container.querySelector("#browser-downloads-title")).toBeNull();
    expect(downloadQueries).toBe(0);
    await rendered.unmount();
  });

  test("surfaces and resolves an exact durable browser intervention", async () => {
    const current = browserSession();
    const currentTarget = target();
    let pending = intervention();
    const resolutions: unknown[] = [];
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [current] }),
      getBrowserSession: async () => current,
      listBrowserTargets: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [currentTarget],
      }),
      observeBrowserTarget: async () => observation(BROWSER_SESSION_ID, currentTarget),
      attachBrowserSession: async () => attachment(currentTarget.id),
      listInteractionInterventions: async () => ({
        interventions: pending.status === "open" ? [pending] : [],
      }),
      resolveInteractionIntervention: async (_workspaceId, interventionId, request) => {
        resolutions.push({ interventionId, ...request });
        pending = {
          ...pending,
          status: request.outcome,
          version: pending.version + 1,
          settledAt: NOW,
        };
        return {
          intervention: pending,
          operationId: request.operationId,
          replayed: false,
        };
      },
    });
    const rendered = await renderComponent(
      <BrowserViewer
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        webSocketFactory={(url, protocols) =>
          new FakeBrowserSocket(url, protocols) as unknown as BrowserFrameWebSocket
        }
      />,
    );
    await flush(40);

    expect(rendered.container.textContent).toContain("Sign in needed");
    expect(rendered.container.textContent).toContain("Sign in to continue checkout.");
    const done = [...rendered.container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Done",
    );
    expect(done).toBeDefined();
    await actRun(() => done!.click());
    await flush(10);

    expect(resolutions).toHaveLength(1);
    expect(resolutions[0]).toMatchObject({
      interventionId: pending.id,
      expectedVersion: 1,
      outcome: "completed",
    });
    expect(rendered.container.textContent).not.toContain("Sign in needed");
    await rendered.unmount();
  });

  test("keeps a selected suspended browser asleep until explicitly opened", async () => {
    const suspended: BrowserSession = {
      ...browserSession(),
      lifecycle: "suspended",
      controller: null,
    };
    const resumed = {
      ...browserSession(),
      controller: {
        ...browserSession().controller!,
        controllerGeneration: "controller-2",
      },
    };
    const sequence: string[] = [];
    const reopening = Promise.withResolvers<void>();
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [suspended] }),
      resumeBrowserSession: async (_workspaceId, _browserSessionId, request) => {
        sequence.push("resume");
        await reopening.promise;
        return mutation(resumed, "resume", request.operationId);
      },
      getBrowserSession: async () => {
        sequence.push("get");
        return resumed;
      },
      listBrowserTargets: async () => {
        sequence.push("targets");
        return {
          browserSessionId: BROWSER_SESSION_ID,
          controllerGeneration: "controller-2",
          targets: [],
        };
      },
    });
    const rendered = await renderComponent(
      <BrowserViewer
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        webSocketFactory={(url, protocols) =>
          new FakeBrowserSocket(url, protocols) as unknown as BrowserFrameWebSocket
        }
      />,
    );
    await flush(40);

    expect(sequence).toEqual([]);
    expect(rendered.container.textContent).toContain("Browser is sleeping");
    expect(rendered.container.textContent).toContain(
      "Sign-ins and cookies are kept. The open page reloads, and unsaved form entries are lost.",
    );
    expect(rendered.container.querySelector(".lucide-moon")).not.toBeNull();
    expect(rendered.container.querySelector(".lucide-loader-circle")).toBeNull();
    const open = [...rendered.container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Open browser",
    );
    expect(open).toBeDefined();
    await actRun(() => open!.click());
    await flush(40);

    expect(sequence).toEqual(["resume"]);
    expect(rendered.container.textContent).toContain("Opening browser");
    expect(rendered.container.textContent).not.toContain("unsaved form entries");
    expect(rendered.container.querySelector(".lucide-loader-circle")).not.toBeNull();
    reopening.resolve();
    await flush(40);

    expect(sequence[0]).toBe("resume");
    expect(sequence).toContain("targets");
    expect(sequence.indexOf("targets")).toBeGreaterThan(sequence.indexOf("resume"));
    await rendered.unmount();
  });

  test("retries an uncertain browser resume with the same operation id", async () => {
    const suspended: BrowserSession = {
      ...browserSession(),
      lifecycle: "suspended",
      controller: null,
    };
    const resumed = browserSession();
    const operationIds: string[] = [];
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [suspended] }),
      resumeBrowserSession: async (_workspaceId, _browserSessionId, request) => {
        operationIds.push(request.operationId);
        if (operationIds.length === 1) throw new Error("connection lost after dispatch");
        return mutation(resumed, "resume", request.operationId);
      },
      getBrowserSession: async () => resumed,
      listBrowserTargets: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [],
      }),
    });
    const rendered = await renderComponent(
      <BrowserViewer
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        webSocketFactory={(url, protocols) =>
          new FakeBrowserSocket(url, protocols) as unknown as BrowserFrameWebSocket
        }
      />,
    );
    await flush(30);

    expect(operationIds).toEqual([]);
    const open = [...rendered.container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Open browser",
    );
    expect(open).toBeDefined();
    await actRun(() => open!.click());
    await flush(30);

    expect(rendered.container.textContent).toContain("Browser could not reopen");
    const retry = [...rendered.container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Open browser",
    );
    expect(retry).toBeDefined();
    await actRun(() => retry!.click());
    await flush(30);

    expect(operationIds).toHaveLength(2);
    expect(operationIds[1]).toBe(operationIds[0]);
    await rendered.unmount();
  });

  test("shows peer browsers and routes semantic human input through the canonical action API", async () => {
    // Native frame hashing/decoding is real asynchronous work, not a logical timer.
    jest.useRealTimers();
    const canvasMock = mockBrowserCanvas();
    const current = browserSession();
    const peer = browserSession(PEER_BROWSER_SESSION_ID, PEER_SESSION_ID, "Peer browser");
    const currentTarget = target();
    const currentObservation = observation(BROWSER_SESSION_ID, currentTarget);
    const actions: unknown[] = [];
    const client = fakeClient({
      listBrowserSessions: async () => ({
        revision: 1,
        sessions: [current, peer],
      }),
      getBrowserSession: async () => current,
      listBrowserTargets: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [currentTarget],
      }),
      observeBrowserTarget: async () => currentObservation,
      attachBrowserSession: async () => attachment(currentTarget.id),
      actInBrowser: async (_workspaceId, _browserSessionId, request) => {
        actions.push(request);
        const nextObservation =
          request.action.type === "navigate"
            ? observation(BROWSER_SESSION_ID, {
                ...currentTarget,
                url: request.action.url,
                documentGeneration: "document-2",
              })
            : currentObservation;
        return receipt(nextObservation, request.operationId);
      },
    });
    const sockets: FakeBrowserSocket[] = [];
    const rendered = await renderComponent(
      <BrowserViewer
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        webSocketFactory={(url, protocols) => {
          const socket = new FakeBrowserSocket(url, protocols);
          sockets.push(socket);
          return socket as unknown as BrowserFrameWebSocket;
        }}
      />,
    );
    try {
      await flush(40);

      expect(rendered.container.textContent).toContain("Agent browser");
      expect(rendered.container.textContent).toContain("Peer browser");
      const continueButton = [...rendered.container.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Continue",
      );
      expect(continueButton).toBeDefined();
      await actRun(() => continueButton!.click());
      await flush(5);
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({
        targetId: "target-1",
        expectedTargetGeneration: "target-1-generation",
        expectedDocumentGeneration: "document-1",
        expectedFrameId: "frame-document-1",
        action: { type: "click", locator: { kind: "ref", ref: "e1" } },
      });
      expect(sockets).toHaveLength(1);

      await dispatch(sockets[0]!, "open");
      await dispatch(sockets[0]!, "message", {
        data: frameMessage("target-1", 1, "controller-1", {
          frameId: "frame-document-1",
          documentGeneration: "document-1",
        }).buffer,
      });
      await flush(5);
      const canvas = rendered.container.querySelector(
        "canvas[aria-label='Interactive browser page']",
      );
      expect(canvas?.className).not.toContain("invisible");

      const address = rendered.container.querySelector<HTMLInputElement>(
        "input[aria-label='Address']",
      );
      const form = address?.closest("form");
      expect(address).not.toBeNull();
      expect(form).not.toBeNull();
      await actRun(() => {
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setValue?.call(address, "example.com");
        address!.dispatchEvent(new InputEvent("input", { bubbles: true }));
        address!.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await actRun(() => form!.requestSubmit());
      await flush(5);
      expect(actions).toHaveLength(2);
      // The page it left stays on screen, dimmed and busy, until the new page paints.
      const left = rendered.container.querySelector("canvas")!;
      expect(left.className).not.toContain("invisible");
      expect(left.getAttribute("aria-busy")).toBe("true");
      expect(left.className).toContain("pointer-events-none");
    } finally {
      canvasMock.restore();
      await rendered.unmount();
    }
  });

  test("fences pointer input to the painted image and discards a decode after navigation", async () => {
    // Native frame hashing/decoding is real asynchronous work, not a logical timer.
    jest.useRealTimers();
    const canvasMock = mockBrowserCanvas(true);
    const fixture = await renderViewerInputFixture();
    try {
      await fixture.frame(1);
      await canvasMock.finishDecode(0);
      await fixture.frame(2, { deviceScaleFactor: 2 });
      await actRun(() => {
        fixture.canvas.dispatchEvent(
          new MouseEvent("pointerdown", {
            bubbles: true,
            button: 0,
            clientX: 25,
            clientY: 25,
          }),
        );
        fixture.canvas.dispatchEvent(
          new MouseEvent("pointerup", {
            bubbles: true,
            button: 0,
            clientX: 25,
            clientY: 25,
          }),
        );
      });
      await flush();
      expect(fixture.actions[0]).toMatchObject({
        expectedFrameId: "frame-1",
        action: { type: "pointer", action: "click", x: 0.25, y: 0.25 },
      });

      await actRun(() =>
        fixture.rendered.container
          .querySelector<HTMLButtonElement>("button[aria-label='Reload']")!
          .click(),
      );
      await flush();
      await canvasMock.finishDecode(1);
      // The page being left may still paint, but it takes no more input.
      expect(fixture.canvas.getAttribute("aria-busy")).toBe("true");
      await actRun(() => {
        for (const type of ["pointerdown", "pointerup"]) {
          fixture.canvas.dispatchEvent(
            new MouseEvent(type, { bubbles: true, button: 0, clientX: 25, clientY: 25 }),
          );
        }
      });
      await flush();
      expect(fixture.actions.filter((request) => request.action.type === "pointer")).toHaveLength(
        1,
      );
    } finally {
      await fixture.rendered.unmount();
      canvasMock.restore();
    }
  });

  test("drops queued semantic input when the human switches browser tabs", async () => {
    let finishFirst!: (receipt: BrowserActionReceipt) => void;
    const fixture = await renderViewerInputFixture(async (request, currentObservation) => {
      if (request.action.type === "click") {
        return await new Promise<BrowserActionReceipt>((resolve) => {
          finishFirst = resolve;
        });
      }
      return receipt(currentObservation, request.operationId);
    });
    try {
      const continueButton = [...fixture.rendered.container.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Continue",
      )!;
      await actRun(() => {
        continueButton.click();
        continueButton.click();
      });
      await flush();
      expect(fixture.actions).toHaveLength(1);
      await actRun(() =>
        [...fixture.rendered.container.querySelectorAll("button")]
          .find((button) => button.textContent?.trim() === "Second tab")!
          .click(),
      );
      await flush();
      await actRun(() => finishFirst({ ...receipt(observation()), observation: null }));
      await flush();
      expect(fixture.actions).toHaveLength(1);
    } finally {
      await fixture.rendered.unmount();
    }
  });

  test("retains owned keyboard focus after navigation without stealing address or other-tab focus", async () => {
    // Native frame hashing/decoding is real asynchronous work, not a logical timer.
    jest.useRealTimers();
    const canvasMock = mockBrowserCanvas();
    const fixture = await renderViewerInputFixture();
    try {
      await fixture.frame(1);
      await actRun(() =>
        fixture.canvas.dispatchEvent(
          new MouseEvent("pointerdown", {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientX: 25,
            clientY: 25,
          }),
        ),
      );
      const initialKeyboard = fixture.keyboard;
      expect(document.activeElement).toBe(initialKeyboard);
      const reload = fixture.rendered.container.querySelector<HTMLButtonElement>(
        "button[aria-label='Reload']",
      )!;
      await actRun(() => reload.click());
      await flush();
      // A new page in the same tab keeps the viewport, so its keyboard keeps focus.
      expect(fixture.keyboard).toBe(initialKeyboard);
      expect(document.activeElement === fixture.keyboard).toBe(true);

      const address = fixture.rendered.container.querySelector<HTMLInputElement>(
        "input[aria-label='Address']",
      )!;
      await actRun(() => {
        address.focus();
        reload.click();
      });
      await flush();
      expect(document.activeElement).toBe(address);
      expect(document.activeElement).not.toBe(fixture.keyboard);

      await actRun(() => {
        fixture.keyboard.focus();
        [...fixture.rendered.container.querySelectorAll("button")]
          .find((button) => button.textContent?.trim() === "Second tab")!
          .click();
      });
      await flush();
      expect(document.activeElement).not.toBe(fixture.keyboard);
    } finally {
      await fixture.rendered.unmount();
      canvasMock.restore();
    }
  });

  for (const supported of [false, true]) {
    test(`batches queued typing only with a negotiated helper (${supported})`, async () => {
      // Native frame hashing/decoding is real asynchronous work, not a logical timer.
      jest.useRealTimers();
      const canvasMock = mockBrowserCanvas();
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      let calls = 0;
      const fixture = await renderViewerInputFixture(async (request, current) => {
        if (++calls === 1) await blocked;
        return receipt(current, request.operationId);
      }, supported);
      const type = async (text: string) => {
        await actRun(() => {
          fixture.keyboard.value = text;
          fixture.keyboard.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
        });
        await flush(25);
      };
      try {
        await fixture.frame(1);
        await type("a");
        await type("b");
        await fixture.frame(2, { frameId: "frame-1" });
        await type("c");
        await actRun(() =>
          fixture.keyboard.dispatchEvent(
            new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }),
          ),
        );
        await type("d");
        await type("e");
        expect(fixture.actions).toHaveLength(1);
        release();
        await flush(80);
        expect(fixture.actions.map((request) => request.action)).toEqual(
          supported
            ? [
                { type: "type", text: "a" },
                {
                  type: "batch",
                  fenceEachAction: true,
                  actions: [
                    { type: "type", text: "b" },
                    { type: "type", text: "c" },
                  ],
                },
                { type: "press", key: "Enter" },
                {
                  type: "batch",
                  fenceEachAction: true,
                  actions: [
                    { type: "type", text: "d" },
                    { type: "type", text: "e" },
                  ],
                },
              ]
            : [
                { type: "type", text: "a" },
                { type: "type", text: "b" },
                { type: "type", text: "c" },
                { type: "press", key: "Enter" },
                { type: "type", text: "d" },
                { type: "type", text: "e" },
              ],
        );
      } finally {
        release();
        await fixture.rendered.unmount();
        canvasMock.restore();
      }
    });
  }

  test("a live frame does not hide an unavailable browser control channel", async () => {
    // Native frame hashing/decoding is real asynchronous work, not a logical timer.
    jest.useRealTimers();
    const canvasMock = mockBrowserCanvas();
    const fixture = await renderViewerInputFixture(async () => {
      throw new OpenGeniApiError(503, "Browser control unavailable");
    });
    try {
      await fixture.frame(1);
      expect(fixture.canvas.className).not.toContain("invisible");
      await actRun(() => {
        fixture.keyboard.value = "a";
        fixture.keyboard.dispatchEvent(new InputEvent("input", { bubbles: true, data: "a" }));
      });
      await flush(50);
      // Frames can continue arriving while the independent action API is down.
      await fixture.frame(2);
      expect(fixture.actions).toHaveLength(1);
      expect(fixture.canvas.className).toContain("invisible");
      expect(fixture.rendered.container.textContent).toContain("Browser controls unavailable");
      expect(fixture.rendered.container.textContent).not.toContain(
        "Page controls remain available",
      );
      expect(fixture.keyboard.disabled).toBe(true);
      // The server's own sentence is a diagnostic; people read the viewer's words.
      expect(fixture.rendered.container.textContent).not.toContain("Browser control unavailable");
      expect(fixture.rendered.container.textContent).toContain("Trying again automatically.");
    } finally {
      await fixture.rendered.unmount();
      canvasMock.restore();
    }
  });

  test("a control error that stops retrying does not promise an automatic retry", async () => {
    jest.useRealTimers();
    const canvasMock = mockBrowserCanvas();
    const fixture = await renderViewerInputFixture(async () => {
      throw new OpenGeniApiError(
        503,
        JSON.stringify({
          error: {
            status: 503,
            code: "upstream_unavailable",
            message: "Browser control unavailable",
            retryable: false,
            requestId: "control-request",
          },
        }),
      );
    });
    try {
      await fixture.frame(1);
      await actRun(() => {
        fixture.keyboard.value = "a";
        fixture.keyboard.dispatchEvent(new InputEvent("input", { bubbles: true, data: "a" }));
      });
      await flush(50);
      await fixture.frame(2);
      const text = fixture.rendered.container.textContent ?? "";
      expect(text).toContain("Browser controls unavailable");
      expect(text).not.toContain("Trying again automatically.");
      expect(text).not.toContain("Browser control unavailable");
    } finally {
      await fixture.rendered.unmount();
      canvasMock.restore();
    }
  });

  test("a refused live view replaces the frozen picture with its reason and a retry", async () => {
    jest.useRealTimers();
    const canvasMock = mockBrowserCanvas();
    let refuse = false;
    const fixture = await renderViewerInputFixture(undefined, false, false, undefined, {
      refuseAttach: () => refuse,
    });
    try {
      await fixture.frame(1);
      expect(fixture.canvas.className).not.toContain("invisible");
      // The attachment goes stale and the server now refuses the live view for good.
      refuse = true;
      await fixture.frame(2, { controllerGeneration: "controller-stale" });
      // The first automatic retry waits about 250 ms before it attaches again.
      await actRun(() => new Promise((resolve) => setTimeout(resolve, 600)));
      await flush(20);
      const text = fixture.rendered.container.textContent ?? "";
      expect(fixture.canvas.className).toContain("invisible");
      expect(text).toContain("You don't have access to this browser's live view.");
      expect(text).toContain("Reference refused-request");
      expect(text).not.toContain("Trying again automatically.");
      expect(text).not.toContain("missing permission");
      expect(
        [...fixture.rendered.container.querySelectorAll("button")].some((button) =>
          /Try again|Reconnect/u.test(button.textContent ?? ""),
        ),
      ).toBe(true);
    } finally {
      await fixture.rendered.unmount();
      canvasMock.restore();
    }
  });

  test("discards buffered typing batches behind an uncertain action without retry", async () => {
    // Native frame hashing/decoding is real asynchronous work, not a logical timer.
    jest.useRealTimers();
    const canvasMock = mockBrowserCanvas();
    let reject!: (error: Error) => void;
    const blocked = new Promise<void>((_resolve, fail) => {
      reject = fail;
    });
    const fixture = await renderViewerInputFixture(async () => {
      await blocked;
      throw new Error("unreachable");
    }, true);
    try {
      await fixture.frame(1);
      for (const text of ["a", "b", "c"]) {
        await actRun(() => {
          fixture.keyboard.value = text;
          fixture.keyboard.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
        });
        await flush(25);
      }
      reject(new Error("Outcome unknown"));
      await flush(50);
      expect(fixture.actions.map((request) => request.action)).toEqual([
        { type: "type", text: "a" },
      ]);
    } finally {
      await fixture.rendered.unmount();
      canvasMock.restore();
    }
  });

  for (const state of ["failed", "outcome_unknown"] as const) {
    test(`retains an HTTP 200 ${state} input notice while frames and polls remain healthy`, async () => {
      // Native frame hashing/decoding is real asynchronous work, not a logical timer.
      jest.useRealTimers();
      const canvasMock = mockBrowserCanvas();
      let requests = 0;
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const sdk = new OpenGeniClient({
        baseUrl: "https://api.example.test",
        fetch: async (input, init) => {
          expect(new URL(String(input)).pathname).toEndWith(
            `/browser-sessions/${BROWSER_SESSION_ID}/actions`,
          );
          expect(init?.method).toBe("POST");
          requests += 1;
          const request = JSON.parse(String(init?.body)) as BrowserActionRequest;
          await pending;
          return Response.json({
            ...receipt(observation(), request.operationId),
            state,
            observation: null,
            error: {
              code: state === "failed" ? "invalid_action" : "outcome_unknown",
              message: "Inspect the page before continuing.",
              retryable: false,
            },
          } satisfies BrowserActionReceipt);
        },
      });
      const fixture = await renderViewerInputFixture(
        async (request) => sdk.actInBrowser(WORKSPACE_ID, BROWSER_SESSION_ID, request),
        true,
      );
      try {
        await fixture.frame(1);
        for (const text of ["a", "b", "c"]) {
          await actRun(() => {
            fixture.keyboard.value = text;
            fixture.keyboard.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
          });
          await flush(25);
        }
        await actRun(() => release());
        await flush(50);
        await fixture.frame(2);
        await flush(2_050);
        const notice = fixture.rendered.container.querySelector(
          '[role="alert"][aria-label="Browser input status"]',
        );
        expect(notice?.textContent).toContain(
          state === "failed" ? "Browser input failed" : "Input result unknown",
        );
        expect(notice?.textContent).toContain("Inspect the page before continuing.");
        expect(fixture.canvas.className).not.toContain("invisible");
        expect(fixture.keyboard.disabled).toBe(false);
        expect(requests).toBe(1);
        const check = Array.from(notice!.querySelectorAll("button")).find(
          (button) => button.textContent === "Check browser",
        );
        await actRun(() => check!.click());
        await flush(30);
        expect(
          fixture.rendered.container.querySelector('[aria-label="Browser input status"]'),
        ).toBeNull();
        expect(requests).toBe(1);
        expect(fixture.actions).toHaveLength(1);
      } finally {
        release();
        await fixture.rendered.unmount();
        canvasMock.restore();
      }
    });
  }

  test("a fresh browser check cannot clear a newer failed input or replay either action", async () => {
    let release!: () => void;
    let gate: Promise<void> | null = null;
    let failRead = false;
    let actions = 0;
    const client = fakeClient({
      getBrowserSession: async () => browserSession(),
      listBrowserTargets: async () => {
        if (gate) await gate;
        if (failRead) throw new Error("Browser check unavailable");
        return {
          browserSessionId: BROWSER_SESSION_ID,
          controllerGeneration: "controller-1",
          targets: [target()],
        };
      },
      observeBrowserTarget: async () => observation(),
      actInBrowser: async (_workspaceId, _browserId, request) => ({
        ...receipt(observation(), request.operationId),
        state: "outcome_unknown",
        observation: null,
        error: {
          code: "outcome_unknown",
          message: `Unconfirmed input ${++actions}`,
          retryable: false,
        },
      }),
    });
    const hook = await renderHook(
      () =>
        useBrowserSession({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId: BROWSER_SESSION_ID,
          pollIntervalMs: 60_000,
        }),
      undefined,
    );
    try {
      await flush();
      await actRun(() => hook.result.current.act({ type: "press", key: "Enter" }));
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let check!: Promise<void>;
      await actRun(() => {
        check = hook.result.current.refresh();
      });
      await actRun(() => hook.result.current.act({ type: "press", key: "Tab" }));
      await actRun(async () => {
        gate = null;
        release();
        await check;
      });
      expect(hook.result.current.inputFailure?.error?.message).toBe("Unconfirmed input 2");
      failRead = true;
      await actRun(() => hook.result.current.refresh());
      expect(hook.result.current.inputFailure?.error?.message).toBe("Unconfirmed input 2");
      failRead = false;
      await actRun(() => hook.result.current.refresh());
      expect(hook.result.current.inputFailure).toBeNull();
      expect(actions).toBe(2);
    } finally {
      release?.();
      await hook.unmount();
    }
  });

  test("a late input receipt cannot mark a replacement browser as failed", async () => {
    let release!: (receipt: BrowserActionReceipt) => void;
    const pending = new Promise<BrowserActionReceipt>((resolve) => {
      release = resolve;
    });
    const client = fakeClient({
      getBrowserSession: async (_workspaceId, id) => browserSession(id),
      listBrowserTargets: async (_workspaceId, id) => ({
        browserSessionId: id,
        controllerGeneration: "controller-1",
        targets: [target(id)],
      }),
      observeBrowserTarget: async (_workspaceId, id) => observation(id),
      actInBrowser: async () => pending,
    });
    const hook = await renderHook(
      ({ browserSessionId }: { browserSessionId: string }) =>
        useBrowserSession({
          client,
          workspaceId: WORKSPACE_ID,
          browserSessionId,
        }),
      { browserSessionId: BROWSER_SESSION_ID },
    );
    try {
      await flush();
      let action!: Promise<BrowserActionReceipt>;
      await actRun(() => {
        action = hook.result.current.act({ type: "press", key: "Enter" });
      });
      await hook.rerender({ browserSessionId: PEER_BROWSER_SESSION_ID });
      await flush();
      await actRun(async () => {
        release({
          ...receipt(observation()),
          state: "failed",
          observation: null,
          error: {
            code: "invalid_action",
            message: "The old browser refused input.",
            retryable: false,
          },
        });
        await action;
      });
      expect(hook.result.current.session?.id).toBe(PEER_BROWSER_SESSION_ID);
      expect(hook.result.current.inputFailure).toBeNull();
    } finally {
      await hook.unmount();
    }
  });

  test("preserves a wheel burst across painted frame updates and before a key", async () => {
    // Native frame hashing/decoding is real asynchronous work, not a logical timer.
    jest.useRealTimers();
    const canvasMock = mockBrowserCanvas();
    const fixture = await renderViewerInputFixture();
    try {
      await fixture.frame(1);
      await actRun(() => fixture.canvas.dispatchEvent(browserWheel(10)));
      await fixture.frame(2);
      await actRun(() => {
        fixture.canvas.dispatchEvent(browserWheel(15));
        fixture.keyboard.dispatchEvent(
          new KeyboardEvent("keydown", {
            bubbles: true,
            key: "Enter",
          }),
        );
      });
      await flush(60);
      expect(fixture.actions.map((request) => request.action)).toEqual([
        {
          type: "pointer",
          action: "scroll",
          x: 0.2,
          y: 0.2,
          deltaX: 0,
          deltaY: 25,
        },
        { type: "press", key: "Enter" },
      ]);
    } finally {
      await fixture.rendered.unmount();
      canvasMock.restore();
    }
  });

  test("dispatches continuous wheel input within 45 ms without waiting for gesture idle", async () => {
    // Native frame hashing/decoding is real asynchronous work, not a logical timer.
    jest.useRealTimers();
    const canvasMock = mockBrowserCanvas();
    const fixture = await renderViewerInputFixture();
    try {
      await fixture.frame(1);
      const canvas = fixture.canvas;
      jest.useFakeTimers();
      let dispatchedBy60Ms = 0;
      for (let index = 0; index < 10; index += 1) {
        await actRun(() => {
          if (index > 0) jest.advanceTimersByTime(20);
          canvas.dispatchEvent(browserWheel(10));
        });
        if (index === 3) dispatchedBy60Ms = fixture.actions.length;
      }
      await actRun(() => jest.advanceTimersByTime(20));
      expect(fixture.actions.length >= 3).toBe(true);
      expect(dispatchedBy60Ms > 0).toBe(true);
      await actRun(() => jest.advanceTimersByTime(45));
      const scrolls = fixture.actions.map((request) => request.action);
      expect(
        scrolls.every((action) => action.type === "pointer" && action.action === "scroll"),
      ).toBe(true);
      expect(
        scrolls.reduce(
          (sum, action) => sum + (action.type === "pointer" ? (action.deltaY ?? 0) : 0),
          0,
        ),
      ).toBe(100);
    } finally {
      jest.useRealTimers();
      await fixture.rendered.unmount();
      canvasMock.restore();
    }
  });

  test("keeps unrelated workspace browsers discoverable without claiming one for this agent", async () => {
    const peer = browserSession(PEER_BROWSER_SESSION_ID, PEER_SESSION_ID, "Connected Mac browser");
    peer.placement = {
      kind: "connected_machine",
      sandboxId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    };
    let controllerReads = 0;
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [peer] }),
      getBrowserSession: async () => {
        controllerReads += 1;
        return peer;
      },
    });
    const rendered = await renderComponent(
      <BrowserViewer client={client} workspaceId={WORKSPACE_ID} sessionId={SESSION_ID} />,
    );
    await flush(30);

    expect(controllerReads).toBe(0);
    expect(rendered.container.textContent).toContain("No browser for this agent");
    expect(rendered.container.textContent).toContain("Workspace browsers");
    expect(rendered.container.textContent).toContain("Connected Mac browser");
    await rendered.unmount();
  });

  test("routes clipboard events and only committed IME text through causal browser actions", async () => {
    // Native frame hashing/decoding is real asynchronous work, not a logical timer.
    jest.useRealTimers();
    const canvasMock = mockBrowserCanvas();
    const current = browserSession();
    const currentTarget = target();
    const currentObservation = observation(BROWSER_SESSION_ID, currentTarget);
    const actions: BrowserActionReceipt["operationId"][] = [];
    const actionValues: unknown[] = [];
    const copied: string[] = [];
    const priorClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => copied.push(text) },
    });
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [current] }),
      getBrowserSession: async () => current,
      listBrowserTargets: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [currentTarget],
      }),
      observeBrowserTarget: async () => currentObservation,
      attachBrowserSession: async () => attachment(currentTarget.id),
      actInBrowser: async (_workspaceId, _browserSessionId, request) => {
        actions.push(request.operationId);
        actionValues.push(request.action);
        return receipt(currentObservation, request.operationId);
      },
      readBrowserClipboard: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        revision: 1,
        text: "remote selection",
        source: "copy",
        sourceTargetId: currentTarget.id,
        updatedAt: NOW,
      }),
    });
    const socket = new FakeBrowserSocket("wss://browser.example.test/v1/frames", [
      "opengeni.browser.v1",
      "opengeni.auth.test",
    ]);
    const rendered = await renderComponent(
      <BrowserViewer
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        webSocketFactory={() => socket as unknown as BrowserFrameWebSocket}
      />,
    );
    try {
      await flush(30);
      await dispatch(socket, "open");
      await dispatch(socket, "message", {
        data: frameMessage("target-1", 1).buffer,
      });
      await flush(5);
      const keyboard = rendered.container.querySelector<HTMLTextAreaElement>(
        "textarea[aria-label='Browser keyboard input']",
      );
      expect(keyboard).not.toBeNull();
      const canvas = rendered.container.querySelector<HTMLCanvasElement>(
        "canvas[aria-label='Interactive browser page']",
      );
      expect(canvas).not.toBeNull();
      const focusPointer = new MouseEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: 10,
        clientY: 10,
      });
      await actRun(() => {
        canvas!.dispatchEvent(focusPointer);
      });
      expect(focusPointer.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(keyboard);
      const paste = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(paste, "clipboardData", {
        value: {
          getData: (kind: string) => (kind === "text/plain" ? "local paste" : ""),
        },
      });
      await actRun(() => {
        keyboard!.dispatchEvent(paste);
        keyboard!.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, cancelable: true }));
      });
      await flush(20);

      const keyboardAfterClipboard = rendered.container.querySelector<HTMLTextAreaElement>(
        "textarea[aria-label='Browser keyboard input']",
      );
      expect(keyboardAfterClipboard).not.toBeNull();
      await actRun(() => {
        keyboardAfterClipboard!.dispatchEvent(
          new CompositionEvent("compositionstart", { bubbles: true, data: "" }),
        );
        keyboardAfterClipboard!.value = "に";
        keyboardAfterClipboard!.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            data: "に",
            isComposing: true,
          }),
        );
        for (const key of ["ArrowDown", "Backspace", "Escape", "Enter"]) {
          const candidateKey = new KeyboardEvent("keydown", {
            key,
            bubbles: true,
            cancelable: true,
            isComposing: true,
          });
          keyboardAfterClipboard!.dispatchEvent(candidateKey);
          expect(candidateKey.defaultPrevented).toBe(false);
        }
        keyboardAfterClipboard!.value = "日本";
        keyboardAfterClipboard!.dispatchEvent(
          new CompositionEvent("compositionend", {
            bubbles: true,
            data: "日本",
          }),
        );
        keyboardAfterClipboard!.dispatchEvent(new Event("input", { bubbles: true }));
        // A native composing key must also be ignored outside composition events.
        const commitKey = new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
          isComposing: true,
        });
        keyboardAfterClipboard!.dispatchEvent(commitKey);
        expect(commitKey.defaultPrevented).toBe(false);
      });
      await flush(20);

      expect(actions).toHaveLength(3);
      expect(actionValues).toEqual([
        { type: "clipboard", operation: "paste", text: "local paste" },
        { type: "clipboard", operation: "copy" },
        { type: "type", text: "日本" },
      ]);
      expect(copied).toEqual(["remote selection"]);
      await actRun(() => {
        keyboardAfterClipboard!.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await flush(20);
      expect(actionValues.at(-1)).toEqual({ type: "press", key: "Enter" });
      expect(actions).toHaveLength(4);
    } finally {
      canvasMock.restore();
      if (priorClipboard) Object.defineProperty(navigator, "clipboard", priorClipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
      await rendered.unmount();
    }
  });

  test("turns a temporary browser into an explicit reusable profile version", async () => {
    let current: BrowserSession = {
      ...browserSession(),
      capabilities: {
        ...browserSession().capabilities,
        identityPublication: true,
      },
    };
    let savedIdentity: BrowserIdentity | null = null;
    let savedRevision: BrowserRevision | null = null;
    const publishRequests: unknown[] = [];
    const currentTarget = target();
    const currentObservation = observation(BROWSER_SESSION_ID, currentTarget);
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [current] }),
      listBrowserIdentities: async () => ({
        revision: 1,
        identities: savedIdentity ? [savedIdentity] : [],
      }),
      createBrowserIdentity: async (_workspaceId, request) => {
        savedIdentity = { ...browserIdentity(), name: request.name };
        return {
          identity: savedIdentity,
          operationId: request.operationId,
          replayed: false,
        };
      },
      publishBrowserRevision: async (_workspaceId, browserSessionId, request) => {
        publishRequests.push({ browserSessionId, ...request });
        const identity = savedIdentity!;
        const revision = browserRevision(identity, current);
        savedRevision = revision;
        savedIdentity = {
          ...identity,
          defaultRevisionId: revision.id,
          headGeneration: 1,
          revisionCount: 1,
          version: identity.version + 1,
        };
        current = {
          ...current,
          identityId: identity.id,
          baseRevisionId: revision.id,
        };
        return {
          identity: savedIdentity,
          revision,
          outcome: "saved_as_default",
          replayed: false,
        };
      },
      listBrowserRevisions: async () => ({
        identity: savedIdentity!,
        revisions: savedRevision ? [savedRevision] : [],
      }),
      getBrowserSession: async () => current,
      listBrowserTargets: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [currentTarget],
      }),
      observeBrowserTarget: async () => currentObservation,
      attachBrowserSession: async () => attachment(currentTarget.id),
    });
    const notifications: string[] = [];
    const rendered = await renderComponent(
      <BrowserViewer
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        onNotify={(notification) => notifications.push(notification.message)}
        webSocketFactory={(url, protocols) =>
          new FakeBrowserSocket(url, protocols) as unknown as BrowserFrameWebSocket
        }
      />,
    );
    await flush(30);

    const profileSummary = [...rendered.container.querySelectorAll("summary")].find((summary) =>
      summary.textContent?.includes("Temporary"),
    );
    expect(profileSummary).toBeDefined();
    await actRun(() => profileSummary!.click());
    const name = rendered.container.querySelector<HTMLInputElement>("input[placeholder='Work']");
    expect(name).not.toBeNull();
    await actRun(() => {
      name!.value = "Work";
      name!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const save = [...rendered.container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Save",
    );
    expect(save).toBeDefined();
    await actRun(() => save!.click());
    await flush(30);

    expect(publishRequests).toHaveLength(1);
    expect(publishRequests[0]).toMatchObject({
      browserSessionId: BROWSER_SESSION_ID,
      identityId: BROWSER_IDENTITY_ID,
      expectedHeadGeneration: 0,
      advanceDefault: true,
    });
    expect(rendered.container.textContent).toMatch(/Work\s*·\s*v1/u);
    expect(notifications).toContain("Work version 1\u00a0saved for future browsers.");
    await rendered.unmount();
  });

  test("retries first-save publication into the existing empty identity", async () => {
    const current: BrowserSession = {
      ...browserSession(),
      capabilities: {
        ...browserSession().capabilities,
        identityPublication: true,
      },
    };
    const emptyIdentity: BrowserIdentity = {
      ...browserIdentity(),
      name: "Google",
    };
    let createCalls = 0;
    const publishRequests: unknown[] = [];
    const currentTarget = target();
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [current] }),
      listBrowserIdentities: async () => ({
        revision: 1,
        identities: [emptyIdentity],
      }),
      createBrowserIdentity: async () => {
        createCalls += 1;
        throw new Error("the empty identity should be reused");
      },
      publishBrowserRevision: async (_workspaceId, browserSessionId, request) => {
        publishRequests.push({ browserSessionId, ...request });
        const revision = browserRevision(emptyIdentity, current);
        return {
          identity: {
            ...emptyIdentity,
            defaultRevisionId: revision.id,
            headGeneration: 1,
            revisionCount: 1,
            version: emptyIdentity.version + 1,
          },
          revision,
          outcome: "saved_as_default",
          replayed: false,
        };
      },
      getBrowserSession: async () => current,
      listBrowserTargets: async () => ({
        browserSessionId: BROWSER_SESSION_ID,
        controllerGeneration: "controller-1",
        targets: [currentTarget],
      }),
      observeBrowserTarget: async () => observation(BROWSER_SESSION_ID, currentTarget),
      attachBrowserSession: async () => attachment(currentTarget.id),
    });
    const rendered = await renderComponent(
      <BrowserViewer
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        webSocketFactory={(url, protocols) =>
          new FakeBrowserSocket(url, protocols) as unknown as BrowserFrameWebSocket
        }
      />,
    );
    await flush(30);

    const profileSummary = [...rendered.container.querySelectorAll("summary")].find((summary) =>
      summary.textContent?.includes("Temporary"),
    );
    await actRun(() => profileSummary!.click());
    const name = rendered.container.querySelector<HTMLInputElement>("input[placeholder='Work']")!;
    await actRun(() => {
      name.value = "google";
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const save = [...rendered.container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Save",
    );
    await actRun(() => save!.click());
    await flush(30);

    expect(createCalls).toBe(0);
    expect(publishRequests).toHaveLength(1);
    expect(publishRequests[0]).toMatchObject({
      identityId: emptyIdentity.id,
      expectedHeadGeneration: 0,
      advanceDefault: true,
    });
    await rendered.unmount();
  });

  test("starts a browser from a selected reusable profile", async () => {
    const identity: BrowserIdentity = {
      ...browserIdentity(),
      defaultRevisionId: BROWSER_REVISION_ID,
      headGeneration: 1,
      revisionCount: 1,
    };
    const created: BrowserSession = {
      ...browserSession(),
      name: "Work browser",
      identityId: identity.id,
      baseRevisionId: identity.defaultRevisionId,
      capabilities: {
        ...browserSession().capabilities,
        identityPublication: true,
      },
    };
    const createRequests: unknown[] = [];
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [] }),
      listBrowserIdentities: async () => ({
        revision: 1,
        identities: [identity],
      }),
      listBrowserRevisions: async () => ({
        identity,
        revisions: [browserRevision(identity, created)],
      }),
      createBrowserSession: async (_workspaceId, request) => {
        createRequests.push(request);
        return mutation(created);
      },
      getBrowserSession: async () => created,
      listBrowserTargets: async () => ({
        browserSessionId: created.id,
        controllerGeneration: "controller-1",
        targets: [],
      }),
    });
    const rendered = await renderComponent(
      <BrowserViewer client={client} workspaceId={WORKSPACE_ID} sessionId={SESSION_ID} />,
    );
    await flush(30);

    const launchSummary = rendered.container.querySelector<HTMLElement>(
      "summary[aria-label='New browser']",
    );
    expect(launchSummary).not.toBeNull();
    await actRun(() => launchSummary!.click());
    const launchMenu = launchSummary!.closest("details");
    const work = [...(launchMenu?.querySelectorAll("button") ?? [])].find(
      (button) =>
        button.textContent?.includes("Work") &&
        button.textContent?.includes("1\u00a0saved version"),
    );
    expect(work).toBeDefined();
    await actRun(() => work!.click());
    await flush(30);

    expect(createRequests).toHaveLength(1);
    expect(createRequests[0]).toMatchObject({
      sessionId: SESSION_ID,
      name: "Work browser",
      identityId: BROWSER_IDENTITY_ID,
    });
    expect(createRequests[0]).not.toHaveProperty("baseRevisionId");
    expect(rendered.container.textContent).toMatch(/Work\s*·\s*v1/u);
    await rendered.unmount();
  });

  test("opens one exact saved profile version without changing the future default", async () => {
    const secondRevisionId = "aaaaaaaa-9999-4999-8999-999999999999";
    const createdSessionId = "aaaaaaaa-7777-4777-8777-777777777777";
    const identity: BrowserIdentity = {
      ...browserIdentity(),
      version: 3,
      defaultRevisionId: BROWSER_REVISION_ID,
      headGeneration: 2,
      revisionCount: 2,
    };
    const current: BrowserSession = {
      ...browserSession(),
      identityId: identity.id,
      baseRevisionId: secondRevisionId,
      capabilities: {
        ...browserSession().capabilities,
        identityPublication: true,
        liveFrames: false,
      },
    };
    const first = { ...browserRevision(identity, current), ordinal: 1 };
    const second = { ...first, id: secondRevisionId, ordinal: 2 };
    const createRequests: unknown[] = [];
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [current] }),
      listBrowserIdentities: async () => ({
        revision: 1,
        identities: [identity],
      }),
      listBrowserRevisions: async () => ({
        identity,
        revisions: [first, second],
      }),
      createBrowserSession: async (_workspaceId, request) => {
        createRequests.push(request);
        return mutation({
          ...current,
          id: createdSessionId,
          baseRevisionId: request.baseRevisionId ?? identity.defaultRevisionId,
        });
      },
      getBrowserSession: async () => current,
      listBrowserTargets: async () => ({
        browserSessionId: current.id,
        controllerGeneration: "controller-1",
        targets: [target()],
      }),
      observeBrowserTarget: async () => observation(current.id, target()),
    });
    const rendered = await renderComponent(
      <BrowserViewer client={client} workspaceId={WORKSPACE_ID} sessionId={SESSION_ID} />,
    );
    await flush(30);

    const profileSummary = [...rendered.container.querySelectorAll("summary")].find((summary) =>
      /Work\s*·\s*v2/u.test(summary.textContent ?? ""),
    );
    expect(profileSummary).toBeDefined();
    await actRun(() => profileSummary!.click());
    const openFirst = rendered.container.querySelector<HTMLButtonElement>(
      "button[aria-label='Open Work version 1']",
    );
    expect(openFirst).not.toBeNull();
    await actRun(() => openFirst!.click());
    await flush(30);

    expect(createRequests).toHaveLength(1);
    expect(createRequests[0]).toMatchObject({
      sessionId: SESSION_ID,
      name: "Work browser",
      identityId: identity.id,
      baseRevisionId: first.id,
      headless: false,
      initialUrl: "https://www.google.com/",
    });
    expect(identity.defaultRevisionId).toBe(BROWSER_REVISION_ID);
    await rendered.unmount();
  });

  test("selects a future default version and archives a profile without changing the live browser", async () => {
    const secondRevisionId = "aaaaaaaa-9999-4999-8999-999999999999";
    let identity: BrowserIdentity = {
      ...browserIdentity(),
      version: 3,
      defaultRevisionId: BROWSER_REVISION_ID,
      headGeneration: 1,
      revisionCount: 2,
    };
    const current: BrowserSession = {
      ...browserSession(),
      identityId: identity.id,
      baseRevisionId: secondRevisionId,
      capabilities: {
        ...browserSession().capabilities,
        identityPublication: true,
        liveFrames: false,
      },
    };
    const first = { ...browserRevision(identity, current), ordinal: 1 };
    const second = { ...first, id: secondRevisionId, ordinal: 2 };
    const updates: unknown[] = [];
    const currentTarget = target();
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [current] }),
      listBrowserIdentities: async () => ({
        revision: 1,
        identities: [identity],
      }),
      listBrowserRevisions: async () => ({
        identity,
        revisions: [first, second],
      }),
      listSiteAuthConnections: async () => ({
        revision: 1,
        connections: [siteAuthConnection(identity)],
      }),
      updateBrowserIdentity: async (_workspaceId, identityId, request) => {
        updates.push({ identityId, ...request });
        const defaultChanged =
          request.defaultRevisionId !== undefined &&
          request.defaultRevisionId !== identity.defaultRevisionId;
        identity = {
          ...identity,
          ...(request.status !== undefined ? { status: request.status } : {}),
          ...(request.defaultRevisionId !== undefined
            ? { defaultRevisionId: request.defaultRevisionId }
            : {}),
          headGeneration: identity.headGeneration + (defaultChanged ? 1 : 0),
          version: identity.version + 1,
        };
        return { identity, operationId: request.operationId, replayed: false };
      },
      getBrowserSession: async () => current,
      listBrowserTargets: async () => ({
        browserSessionId: current.id,
        controllerGeneration: "controller-1",
        targets: [currentTarget],
      }),
      observeBrowserTarget: async () => observation(current.id, currentTarget),
    });
    const notifications: string[] = [];
    const rendered = await renderComponent(
      <BrowserViewer
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        onNotify={(notification) => notifications.push(notification.message)}
      />,
    );
    await flush(30);

    const profileSummary = [...rendered.container.querySelectorAll("summary")].find((summary) =>
      /Work\s*·\s*v2/u.test(summary.textContent ?? ""),
    );
    expect(profileSummary).toBeDefined();
    await actRun(() => profileSummary!.click());
    expect(rendered.container.textContent).toContain("Portable browser data");
    expect(rendered.container.textContent).toContain("Google");
    expect(rendered.container.textContent).toContain("Sign-in needs attention");
    expect(rendered.container.textContent).toContain(
      "Saved browser data can be copied; a website may still expire or re-verify its own session.",
    );
    const chooseDefault = rendered.container.querySelector<HTMLButtonElement>(
      "button[aria-label='Use Work version 2\u00a0by default']",
    );
    expect(chooseDefault).not.toBeNull();
    await actRun(() => chooseDefault!.click());
    await flush(20);

    expect(updates[0]).toMatchObject({
      identityId: identity.id,
      expectedVersion: 3,
      defaultRevisionId: secondRevisionId,
    });
    expect(current.baseRevisionId).toBe(secondRevisionId);
    expect(notifications).toContain("Work version 2\u00a0will open by default in future browsers.");

    const archive = [...rendered.container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Hide from new browsers",
    );
    expect(archive).toBeDefined();
    await actRun(() => archive!.click());
    await flush(20);
    expect(updates[1]).toMatchObject({
      identityId: identity.id,
      expectedVersion: 4,
      status: "archived",
    });
    expect(rendered.container.textContent).toContain(
      "Hidden from new browsers. This already-open browser is unchanged.",
    );
    await rendered.unmount();
  });

  test("creates a managed browser inside an exact ComputerSession and opens that resource", async () => {
    const created: BrowserSession = {
      ...browserSession(),
      headless: false,
      linkedComputerSessionId: COMPUTER_SESSION_ID,
      capabilities: { ...browserSession().capabilities, linkedComputer: true },
    };
    const sequence: string[] = [];
    const createRequests: unknown[] = [];
    const opened: string[] = [];
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [] }),
      listBrowserIdentities: async () => ({ revision: 1, identities: [] }),
      createBrowserSession: async (_workspaceId, request) => {
        sequence.push("browser");
        createRequests.push(request);
        return mutation(created);
      },
      getBrowserSession: async () => created,
      listBrowserTargets: async () => ({
        browserSessionId: created.id,
        controllerGeneration: "controller-1",
        targets: [],
      }),
    });
    const rendered = await renderComponent(
      <BrowserViewer
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        createLinkedComputer={async (name) => {
          sequence.push(`computer:${name}`);
          return {
            id: COMPUTER_SESSION_ID,
            placement: created.placement,
          };
        }}
        onOpenComputer={(computerSessionId) => opened.push(computerSessionId)}
      />,
    );
    await flush(30);

    const launchSummary = rendered.container.querySelector<HTMLElement>(
      "summary[aria-label='New browser']",
    );
    expect(launchSummary).not.toBeNull();
    await actRun(() => launchSummary!.click());
    const clean = [...(launchSummary!.closest("details")?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent?.includes("Fresh browser"),
    );
    expect(clean).toBeDefined();
    await actRun(() => clean!.click());
    await flush(30);

    expect(sequence).toEqual(["computer:Browser desktop", "browser"]);
    expect(createRequests).toHaveLength(1);
    expect(createRequests[0]).toMatchObject({
      sessionId: SESSION_ID,
      name: "Browser",
      headless: false,
      initialUrl: "https://www.google.com/",
      linkedComputerSessionId: COMPUTER_SESSION_ID,
      placement: created.placement,
    });
    const openComputer = rendered.container.querySelector<HTMLButtonElement>(
      "button[aria-label='Open this browser window in Desktop']",
    );
    expect(openComputer).not.toBeNull();
    await actRun(() => openComputer!.click());
    expect(opened).toEqual([COMPUTER_SESSION_ID]);
    await rendered.unmount();
  });

  test("keeps the fast semantic browser agent-only in human creation UI", async () => {
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [] }),
      listBrowserIdentities: async () => ({ revision: 1, identities: [] }),
    });
    const rendered = await renderComponent(
      <BrowserViewer client={client} workspaceId={WORKSPACE_ID} sessionId={SESSION_ID} />,
    );
    await flush(30);

    const launchSummary = rendered.container.querySelector<HTMLElement>(
      "summary[aria-label='New browser']",
    );
    expect(launchSummary).not.toBeNull();
    await actRun(() => launchSummary!.click());
    expect(launchSummary!.closest("details")?.textContent).not.toContain("Fast semantic browser");
    await rendered.unmount();
  });

  test("human creation is headed even when the embed has no linked computer", async () => {
    const created: BrowserSession = { ...browserSession(), headless: false };
    const createRequests: unknown[] = [];
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [] }),
      listBrowserIdentities: async () => ({ revision: 1, identities: [] }),
      createBrowserSession: async (_workspaceId, request) => {
        createRequests.push(request);
        return mutation(created);
      },
      getBrowserSession: async () => created,
      listBrowserTargets: async () => ({
        browserSessionId: created.id,
        controllerGeneration: "controller-1",
        targets: [],
      }),
    });
    const rendered = await renderComponent(
      <BrowserViewer client={client} workspaceId={WORKSPACE_ID} sessionId={SESSION_ID} />,
    );
    await flush(30);

    const launchSummary = rendered.container.querySelector<HTMLElement>(
      "summary[aria-label='New browser']",
    );
    expect(launchSummary).not.toBeNull();
    await actRun(() => launchSummary!.click());
    const clean = [...(launchSummary!.closest("details")?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent?.includes("Fresh browser"),
    );
    expect(clean).toBeDefined();
    await actRun(() => clean!.click());
    await flush(30);

    expect(createRequests).toHaveLength(1);
    expect(createRequests[0]).toMatchObject({
      sessionId: SESSION_ID,
      name: "Browser",
      headless: false,
    });
    expect(createRequests[0]).not.toHaveProperty("linkedComputerSessionId");
    await rendered.unmount();
  });

  test("opens a browser when optional linked Computer creation is unavailable", async () => {
    const created: BrowserSession = { ...browserSession(), headless: false };
    const createRequests: unknown[] = [];
    const notifications: Array<{ kind: string; message: string }> = [];
    const client = fakeClient({
      listBrowserSessions: async () => ({ revision: 1, sessions: [] }),
      listBrowserIdentities: async () => ({ revision: 1, identities: [] }),
      createBrowserSession: async (_workspaceId, request) => {
        createRequests.push(request);
        return mutation(created);
      },
      getBrowserSession: async () => created,
      listBrowserTargets: async () => ({
        browserSessionId: created.id,
        controllerGeneration: "controller-1",
        targets: [],
      }),
    });
    const rendered = await renderComponent(
      <BrowserViewer
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        createLinkedComputer={async () => {
          throw new Error("No display is available on this placement");
        }}
        onNotify={(notification) => notifications.push(notification)}
      />,
    );
    await flush(30);

    const launchSummary = rendered.container.querySelector<HTMLElement>(
      "summary[aria-label='New browser']",
    );
    expect(launchSummary).not.toBeNull();
    await actRun(() => launchSummary!.click());
    const clean = [...(launchSummary!.closest("details")?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent?.includes("Fresh browser"),
    );
    expect(clean).toBeDefined();
    await actRun(() => clean!.click());
    await flush(30);

    expect(createRequests).toHaveLength(1);
    expect(createRequests[0]).toMatchObject({
      sessionId: SESSION_ID,
      name: "Browser",
      headless: false,
    });
    expect(createRequests[0]).not.toHaveProperty("linkedComputerSessionId");
    expect(createRequests[0]).not.toHaveProperty("placement");
    expect(notifications).toEqual([
      {
        kind: "info",
        message: "Browser opened. Desktop view is unavailable on this placement.",
      },
    ]);
    await rendered.unmount();
  });

  test("starts the canonical BrowserSession against a connected Chrome profile", async () => {
    const device = attachedBrowserDevice();
    const created: BrowserSession = {
      ...browserSession(),
      name: "cloudgeni.ai",
      placement: { kind: "attached_device", deviceId: device.id },
      engine: "chrome",
      headless: false,
      linkedComputerSessionId: COMPUTER_SESSION_ID,
      capabilities: {
        ...browserSession().capabilities,
        downloads: false,
        uploads: false,
        privateCheckpoint: false,
        identityPublication: false,
        linkedComputer: true,
      },
    };
    const createRequests: unknown[] = [];
    const linkedComputerCreates: Array<{
      name: string;
      placement: InteractionPlacement | undefined;
    }> = [];
    const client = fakeClient({
      listAttachedBrowsers: async () => ({
        revision: 4,
        bridges: [],
        devices: [device],
      }),
      listBrowserSessions: async () => ({ revision: 1, sessions: [] }),
      listBrowserIdentities: async () => ({ revision: 1, identities: [] }),
      createBrowserSession: async (_workspaceId, request) => {
        createRequests.push(request);
        return mutation(created);
      },
      getBrowserSession: async () => created,
      listBrowserTargets: async () => ({
        browserSessionId: created.id,
        controllerGeneration: "controller-1",
        targets: [],
      }),
    });
    const rendered = await renderComponent(
      <BrowserViewer
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        createLinkedComputer={async (name, placement) => {
          linkedComputerCreates.push({ name, placement });
          return {
            id: COMPUTER_SESSION_ID,
            placement: created.placement,
          };
        }}
      />,
    );
    await flush(30);

    const launchSummary = rendered.container.querySelector<HTMLElement>(
      "summary[aria-label='New browser']",
    );
    expect(launchSummary).not.toBeNull();
    await actRun(() => launchSummary!.click());
    const launchMenu = launchSummary!.closest("details");
    const connectedChrome = [...(launchMenu?.querySelectorAll("button") ?? [])].find((button) =>
      button.textContent?.includes("cloudgeni.ai"),
    );
    expect(connectedChrome).toBeDefined();
    await actRun(() => connectedChrome!.click());
    await flush(30);

    expect(createRequests).toHaveLength(1);
    expect(createRequests[0]).toMatchObject({
      sessionId: SESSION_ID,
      name: "cloudgeni.ai",
      headless: false,
      linkedComputerSessionId: COMPUTER_SESSION_ID,
      placement: { kind: "attached_device", deviceId: device.id },
    });
    expect(linkedComputerCreates).toEqual([
      {
        name: "cloudgeni.ai desktop",
        placement: { kind: "attached_device", deviceId: device.id },
      },
    ]);
    expect(rendered.container.textContent).toContain("Your browser");
    expect(rendered.container.textContent).toContain("live");
    await rendered.unmount();
  });

  test("offers attached-Chrome setup when the machine bridge has no connected profile", async () => {
    const client = fakeClient({
      listAttachedBrowsers: async () => ({
        revision: 4,
        bridges: [attachedBrowserBridge()],
        devices: [],
      }),
      listBrowserSessions: async () => ({ revision: 1, sessions: [] }),
      listBrowserIdentities: async () => ({ revision: 1, identities: [] }),
    });
    const rendered = await renderComponent(
      <BrowserViewer
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        browserExtensionSetupUrl="/browser-extension-setup.html"
      />,
    );
    await flush(30);

    const launchSummary = rendered.container.querySelector<HTMLElement>(
      "summary[aria-label='New browser']",
    );
    expect(launchSummary).not.toBeNull();
    await actRun(() => launchSummary!.click());
    const setup = [...(launchSummary!.closest("details")?.querySelectorAll("a") ?? [])].find(
      (link) => link.textContent?.includes("Connect this Chrome profile"),
    );
    expect(setup?.getAttribute("href")).toBe("/browser-extension-setup.html");
    expect(setup?.textContent).toContain("Chrome extension missing");
    await rendered.unmount();
  });
});

async function dispatch(socket: FakeBrowserSocket, type: string, event: any = {}): Promise<void> {
  await act(async () => socket.emit(type, event));
}

function mockBrowserCanvas(deferred = false) {
  const priorBitmap = Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap");
  const priorContext = HTMLCanvasElement.prototype.getContext;
  const painted: number[] = [];
  const decodes: {
    bitmap: ImageBitmap;
    resolve: (bitmap: ImageBitmap) => void;
  }[] = [];
  Object.defineProperty(globalThis, "createImageBitmap", {
    configurable: true,
    value: () => {
      const index = decodes.length;
      const bitmap = { index, close() {} } as unknown as ImageBitmap;
      return new Promise<ImageBitmap>((resolve) => {
        decodes.push({ bitmap, resolve });
        if (!deferred) resolve(bitmap);
      });
    },
  });
  HTMLCanvasElement.prototype.getContext = (() => ({
    drawImage: (bitmap: { index: number }) => painted.push(bitmap.index),
  })) as unknown as typeof priorContext;
  return {
    painted,
    finishDecode: async (index: number) => {
      expect(decodes[index]).toBeDefined();
      await actRun(() => decodes[index]!.resolve(decodes[index]!.bitmap));
      await flush();
    },
    restore: () => {
      HTMLCanvasElement.prototype.getContext = priorContext;
      if (priorBitmap) Object.defineProperty(globalThis, "createImageBitmap", priorBitmap);
      else Reflect.deleteProperty(globalThis, "createImageBitmap");
    },
  };
}

function browserWheel(deltaY: number): WheelEvent {
  const event = new WheelEvent("wheel", {
    bubbles: true,
    cancelable: true,
    deltaY,
  });
  // happy-dom's WheelEvent does not implement its inherited pointer coordinates.
  Object.defineProperties(event, {
    clientX: { value: 20 },
    clientY: { value: 20 },
  });
  return event;
}

async function renderViewerInputFixture(
  actInBrowser?: (
    request: BrowserActionRequest,
    current: BrowserObservation,
  ) => Promise<BrowserActionReceipt>,
  fencedInputBatches = false,
  focusedInputObservations = false,
  observeInput?: (current: BrowserObservation) => Promise<BrowserObservation>,
  options: {
    initialTarget?: BrowserTarget;
    noTargets?: boolean;
    selectTarget?: () => Promise<void>;
    /** Later attaches are refused with a 403 while this returns true. */
    refuseAttach?: () => boolean;
  } = {},
) {
  const current = browserSession();
  let currentTarget = options.initialTarget ?? target();
  let documentGeneration = 1;
  const secondTarget = {
    ...target(BROWSER_SESSION_ID, "target-2"),
    title: "Second tab",
    selected: false,
  };
  const actions: BrowserActionRequest[] = [];
  const socket = new FakeBrowserSocket("wss://browser.example.test/v1/frames", []);
  const client = fakeClient({
    listBrowserSessions: async () => ({ revision: 1, sessions: [current] }),
    getBrowserSession: async () => current,
    listBrowserTargets: async () => ({
      browserSessionId: BROWSER_SESSION_ID,
      controllerGeneration: "controller-1",
      targets: options.noTargets ? [] : [currentTarget, secondTarget],
    }),
    observeBrowserTarget: async () =>
      observeInput
        ? await observeInput(observation(BROWSER_SESSION_ID, currentTarget))
        : observation(BROWSER_SESSION_ID, currentTarget),
    attachBrowserSession: async () => {
      if (options.refuseAttach?.())
        throw new OpenGeniApiError(
          403,
          JSON.stringify({
            error: {
              status: 403,
              code: "forbidden",
              message: "missing permission: browser:control",
              retryable: false,
              requestId: "refused-request",
            },
          }),
          { mutation: true },
        );
      return {
        ...attachment(currentTarget.id),
        ...(fencedInputBatches ? { fencedInputBatches: true as const } : {}),
        ...(focusedInputObservations ? { focusedInputObservations: true as const } : {}),
      };
    },
    selectBrowserTarget: async () => {
      await options.selectTarget?.();
      currentTarget = { ...secondTarget, selected: true };
      return observation(BROWSER_SESSION_ID, currentTarget);
    },
    actInBrowser: async (_workspaceId, _browserSessionId, request) => {
      actions.push(request);
      if (request.action.type === "navigate" || request.action.type === "history") {
        currentTarget = {
          ...currentTarget,
          documentGeneration: `document-${++documentGeneration}`,
        };
      }
      const currentObservation = observation(BROWSER_SESSION_ID, currentTarget);
      return actInBrowser
        ? await actInBrowser(request, currentObservation)
        : receipt(currentObservation, request.operationId);
    },
  });
  const rendered = await renderComponent(
    <BrowserViewer
      client={client}
      workspaceId={WORKSPACE_ID}
      sessionId={SESSION_ID}
      webSocketFactory={() => socket as unknown as BrowserFrameWebSocket}
    />,
  );
  await flush(30);
  await dispatch(socket, "open");
  return {
    rendered,
    socket,
    actions,
    get canvas() {
      const canvas = rendered.container.querySelector<HTMLCanvasElement>(
        "canvas[aria-label='Interactive browser page']",
      )!;
      canvas.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 100, height: 100 }) as DOMRect;
      return canvas;
    },
    get keyboard() {
      return rendered.container.querySelector<HTMLTextAreaElement>(
        "textarea[aria-label='Browser keyboard input']",
      )!;
    },
    frame: async (sequence: number, overrides: Partial<BrowserFrameMetadata> = {}) => {
      await dispatch(socket, "message", {
        data: frameMessage("target-1", sequence, "controller-1", overrides).buffer,
      });
      await flush();
    },
  };
}

function relayMessage(tag: number, body: Uint8Array): ArrayBuffer {
  const message = new Uint8Array(body.byteLength + 1);
  message[0] = tag;
  message.set(body, 1);
  return message.buffer;
}

function frameMessage(
  targetId: string,
  sequence: number,
  controllerGeneration = "controller-1",
  overrides: Partial<BrowserFrameMetadata> = {},
): Uint8Array {
  const png = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    ),
    (character) => character.charCodeAt(0),
  );
  const metadata: BrowserFrameMetadata = {
    frameId: `frame-${sequence}`,
    browserSessionId: BROWSER_SESSION_ID,
    controllerGeneration,
    targetId,
    targetGeneration: `${targetId}-generation`,
    documentGeneration: "document-1",
    sequence,
    mediaType: "image/png",
    width: 1,
    height: 1,
    deviceScaleFactor: 1,
    scrollX: 0,
    scrollY: 0,
    capturedAt: NOW,
    ...overrides,
  };
  const encodedMetadata = new TextEncoder().encode(JSON.stringify(metadata));
  const message = new Uint8Array(4 + encodedMetadata.byteLength + png.byteLength);
  new DataView(message.buffer).setUint32(0, encodedMetadata.byteLength, false);
  message.set(encodedMetadata, 4);
  message.set(png, 4 + encodedMetadata.byteLength);
  return message;
}

test("native option input keeps its captured frame fence and rejects a changed target", async () => {
  let currentTarget = target();
  const requests: BrowserActionRequest[] = [];
  const observed = observation(BROWSER_SESSION_ID, currentTarget);
  const client = fakeClient({
    getBrowserSession: async () => browserSession(),
    listBrowserTargets: async () => ({
      browserSessionId: BROWSER_SESSION_ID,
      controllerGeneration: "controller-1",
      targets: [currentTarget],
    }),
    observeBrowserTarget: async () => observation(BROWSER_SESSION_ID, currentTarget),
    actInBrowser: async (_workspace, _browser, request) => {
      requests.push(request);
      return receipt(observed, request.operationId);
    },
  });
  const hook = await renderHook(
    () =>
      useBrowserSession({
        client,
        workspaceId: WORKSPACE_ID,
        browserSessionId: BROWSER_SESSION_ID,
      }),
    undefined,
  );
  try {
    await flush();
    const captured = await hook.result.current.observeForInput();
    const action = {
      type: "select",
      locator: { kind: "ref", ref: "select-1" },
      values: ["high"],
    } as const;
    await actRun(() =>
      hook.result.current.actFromObservation({ ...action, values: [...action.values] }, captured),
    );
    expect(requests[0]).toMatchObject({
      targetId: captured.target.id,
      expectedTargetGeneration: captured.target.targetGeneration,
      expectedDocumentGeneration: captured.target.documentGeneration,
      expectedFrameId: captured.frameId,
    });
    currentTarget = { ...currentTarget, documentGeneration: "new-document" };
    await actRun(() => hook.result.current.refresh());
    await expect(
      hook.result.current.actFromObservation({ ...action, values: [...action.values] }, captured),
    ).rejects.toThrow("page changed");
    expect(requests).toHaveLength(1);
  } finally {
    await hook.unmount();
  }
});

test("live image updates keep React timing diagnostics independent of screenshot bytes", async () => {
  // Native frame hashing/decoding is real asynchronous work, not a logical timer.
  jest.useRealTimers();
  // This assertion observes React's real Performance API instrumentation.
  jest.useRealTimers();
  const canvasMock = mockBrowserCanvas();
  const diagnosticSizes: number[] = [];
  const measure = performance.measure.bind(performance);
  const spy = jest.spyOn(performance, "measure").mockImplementation((name, options, end) => {
    if (name.includes("BrowserViewport") && typeof options === "object") {
      const detail = options.detail as { devtools?: { properties?: unknown[] } } | undefined;
      if (detail?.devtools?.properties) diagnosticSizes.push(detail.devtools.properties.length);
    }
    return measure(name, options, end);
  });
  let unmount: (() => Promise<void>) | undefined;
  try {
    const fixture = await renderViewerInputFixture();
    unmount = () => fixture.rendered.unmount();
    for (let sequence = 1; sequence <= 3; sequence++) await fixture.frame(sequence);
    expect(canvasMock.painted).toHaveLength(3);
    expect(diagnosticSizes.length).toBeGreaterThan(0);
    // Even this tiny 68-byte PNG previously added two indexed byte listings
    // to every changed-frame diagnostic. Actual screenshots multiply that cost.
    expect(Math.max(...diagnosticSizes)).toBeLessThan(64);
  } finally {
    await unmount?.();
    spy.mockRestore();
    canvasMock.restore();
  }
});

for (const switchTarget of [false, true]) {
  test(`queued input releases old image buffers (${switchTarget ? "target switch" : "ordered drain"})`, async () => {
    // Native frame hashing/decoding is real asynchronous work, not a logical timer.
    jest.useRealTimers();
    const canvasMock = mockBrowserCanvas();
    const imageBuffers: WeakRef<Uint8Array>[] = [];
    const originalSlice = Uint8Array.prototype.slice;
    // The viewer copies PNG bytes into its decode Blob. Observe the original
    // byte array weakly; neither the test nor mock decoder may keep it alive.
    // A mock spy records its receivers strongly, invalidating this GC probe.
    // oxlint-disable-next-line no-extend-native -- Scoped weak observer, restored in finally.
    Uint8Array.prototype.slice = function (start?: number, end?: number) {
      if (start === undefined && this.length === 68 && this[0] === 137 && this[1] === 80) {
        imageBuffers.push(new WeakRef(this));
      }
      return originalSlice.call(this, start, end);
    };
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    let unmount: (() => Promise<void>) | undefined;
    try {
      const fixture = await renderViewerInputFixture(async (request, current) => {
        if (++calls === 1) await blocked;
        return receipt(current, request.operationId);
      }, true);
      unmount = () => fixture.rendered.unmount();
      for (let index = 1; index <= 24; index++) {
        await fixture.frame(index, { frameId: "stable-main-frame" });
        await actRun(() =>
          fixture.canvas.dispatchEvent(
            new MouseEvent("contextmenu", {
              bubbles: true,
              clientX: index,
              clientY: 20,
            }),
          ),
        );
      }
      expect(fixture.actions).toHaveLength(1);
      expect(imageBuffers).toHaveLength(24);
      // WeakRef targets survive their current job. Cross turns before each GC.
      for (let index = 0; index < 4; index++) {
        await flush();
        Bun.gc(true);
      }
      // Current, previous React render, and the in-flight action may remain.
      // The other queued inputs must not each own their earlier screenshot.
      expect(imageBuffers.filter((reference) => reference.deref()).length).toBeLessThanOrEqual(4);
      if (switchTarget) {
        await actRun(() =>
          [...fixture.rendered.container.querySelectorAll("button")]
            .find((button) => button.textContent?.trim() === "Second tab")!
            .click(),
        );
        await flush();
      }
      release();
      await flush(100);
      expect(fixture.actions).toHaveLength(switchTarget ? 1 : 24);
      expect(fixture.actions.map((request) => request.action)).toEqual(
        Array.from({ length: switchTarget ? 1 : 24 }, (_, index) => ({
          type: "pointer",
          action: "click",
          x: (index + 1) / 100,
          y: 0.2,
          button: "right",
        })),
      );
      expect(new Set(fixture.actions.map((request) => request.operationId)).size).toBe(
        fixture.actions.length,
      );
      expect(
        fixture.actions.every((request) => request.expectedFrameId === "stable-main-frame"),
      ).toBe(true);
    } finally {
      release();
      await unmount?.();
      // oxlint-disable-next-line no-extend-native -- Restore the original built-in after the probe.
      Uint8Array.prototype.slice = originalSlice;
      canvasMock.restore();
    }
  });
}

function nativeSelectObservation(view: BrowserObservation): BrowserObservation {
  return {
    ...view,
    focusedRef: "priority",
    semantic: {
      kind: "snapshot",
      nodeCount: 1,
      roots: [
        {
          ref: "priority",
          role: "combobox",
          name: "Priority",
          states: ["focused"],
          actions: ["select"],
          native: {
            platform: "dom",
            data: {
              kind: "native-select",
              multiple: false,
              disabled: false,
              options: [
                { value: "low", label: "Low", selected: true, disabled: false },
                {
                  value: "high",
                  label: "High",
                  selected: false,
                  disabled: false,
                },
              ],
            },
          },
        },
      ],
    },
  };
}

async function clickFixtureCanvas(fixture: Awaited<ReturnType<typeof renderViewerInputFixture>>) {
  await actRun(() => {
    for (const type of ["pointerdown", "pointerup"])
      fixture.canvas.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          button: 0,
          clientX: 25,
          clientY: 25,
        }),
      );
  });
  await flush();
}

for (const negotiated of [false, true]) {
  test(`native popup discovery respects the live controller capability (${negotiated})`, async () => {
    // Native frame hashing/decoding is real asynchronous work, not a logical timer.
    jest.useRealTimers();
    const canvas = mockBrowserCanvas();
    const fixture = await renderViewerInputFixture(
      async (request, view) => ({
        ...receipt(view, request.operationId),
        observation: request.observationMode === "input" ? nativeSelectObservation(view) : null,
      }),
      false,
      negotiated,
    );
    try {
      await fixture.frame(1);
      expect(fixture.rendered.container.textContent?.includes("Choose option")).toBe(!negotiated);
      await clickFixtureCanvas(fixture);
      expect(fixture.actions[0]?.observationMode).toBe(negotiated ? "input" : "none");
      const panel = fixture.rendered.container.querySelector(
        'section[aria-label="Page selection options"]',
      );
      expect(Boolean(panel)).toBe(negotiated);
      if (negotiated) {
        const high = [...panel!.querySelectorAll("button")].find((b) => b.textContent === "High")!;
        await actRun(() => high.click());
        await flush();
        expect(fixture.actions[1]).toMatchObject({
          observationMode: "none",
          action: {
            type: "select",
            locator: { kind: "ref", ref: "priority" },
            values: ["high"],
          },
          expectedFrameId: "frame-document-1",
        });
        expect(fixture.rendered.container.querySelector("section")).toBeNull();
        expect(document.activeElement).toBe(fixture.keyboard);
        expect(fixture.rendered.container.textContent?.includes("Choose option")).toBe(false);
      }
    } finally {
      await fixture.rendered.unmount();
      canvas.restore();
    }
  });
}

for (const negotiated of [false, true]) {
  test(`keyboard Alt+Down opens native options with legacy or current controller (${negotiated})`, async () => {
    // Native frame hashing/decoding is real asynchronous work, not a logical timer.
    jest.useRealTimers();
    const canvas = mockBrowserCanvas();
    const fixture = await renderViewerInputFixture(
      async (request, view) => ({
        ...receipt(view, request.operationId),
        observation: null,
      }),
      false,
      negotiated,
      async (view) => nativeSelectObservation(view),
    );
    try {
      await fixture.frame(1);
      await actRun(() =>
        fixture.keyboard.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "ArrowDown",
            altKey: true,
            bubbles: true,
          }),
        ),
      );
      await flush();
      expect(fixture.actions[0]).toMatchObject({
        action: { type: "press", key: "Alt+ArrowDown" },
        observationMode: "none",
      });
      const panel = fixture.rendered.container.querySelector(
        'section[aria-label="Page selection options"]',
      );
      expect(panel?.textContent).toContain("High");
      expect(fixture.rendered.container.textContent?.includes("Choose option")).toBe(!negotiated);
      await actRun(() =>
        panel!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
      );
      await flush();
      expect(
        fixture.rendered.container.querySelector('section[aria-label="Page selection options"]'),
      ).toBeNull();
      expect(document.activeElement).toBe(fixture.keyboard);
      expect(fixture.actions).toHaveLength(1);
    } finally {
      await fixture.rendered.unmount();
      canvas.restore();
    }
  });
}

test("ordinary page input does not show page selection controls", async () => {
  // Native frame hashing/decoding is real asynchronous work, not a logical timer.
  jest.useRealTimers();
  const canvas = mockBrowserCanvas();
  const fixture = await renderViewerInputFixture(
    async (request, view) => receipt(view, request.operationId),
    false,
    true,
  );
  try {
    await fixture.frame(1);
    await clickFixtureCanvas(fixture);
    expect(fixture.rendered.container.textContent?.includes("Choose option")).toBe(false);
    expect(
      fixture.rendered.container.querySelector('section[aria-label="Page selection options"]'),
    ).toBeNull();
  } finally {
    await fixture.rendered.unmount();
    canvas.restore();
  }
});

test("late dropdown metadata cannot reopen after newer canvas input", async () => {
  // Native frame hashing/decoding is real asynchronous work, not a logical timer.
  jest.useRealTimers();
  const canvas = mockBrowserCanvas();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fixture = await renderViewerInputFixture(
    async (request, view) => {
      if (request.observationMode === "input") await pending;
      return {
        ...receipt(view, request.operationId),
        observation: nativeSelectObservation(view),
      };
    },
    false,
    true,
  );
  try {
    await fixture.frame(1);
    await clickFixtureCanvas(fixture);
    await actRun(() => fixture.canvas.dispatchEvent(browserWheel(10)));
    await actRun(() => release());
    await flush(60);
    expect(
      fixture.rendered.container.querySelector('section[aria-label="Page selection options"]'),
    ).toBeNull();
  } finally {
    release();
    await fixture.rendered.unmount();
    canvas.restore();
  }
});
