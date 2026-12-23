import {
  type AuthRun,
  type BrowserClipboard,
  type BrowserDownload,
  type BrowserIdentity,
  type BrowserObservation,
  type BrowserRevision,
  type BrowserSession,
  type BrowserSessionMutationResponse,
  type BrowserTarget,
  type ClientConfig,
  type ComputerObservation,
  type ComputerSession,
  type ComputerSessionMutationResponse,
  type ComputerTarget,
  OPENGENI_API_CONTRACT_REVISION,
  type ScheduledTask,
  type SessionGoal,
  type SessionHumanInputRequest,
  type SessionStatus,
  type SessionTurn,
  type Workspace,
} from "@opengeni/sdk";

export const WORKSPACE_ID = "11111111-2222-4333-8444-555555555555";

export const MANAGER_SESSION_ID = "3f6e1a2b-4c5d-4e6f-8a9b-0c1d2e3f4a5b";

export const WORKER_SESSION_ID = "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d";

export const DEMO_HUMAN_INPUT_REQUEST_ID = "71000000-0000-4000-8000-000000000001";

export const DEMO_BROWSER_SESSION_ID = "81000000-0000-4000-8000-000000000001";

export const DEMO_BROWSER_TARGET_ID = "82000000-0000-4000-8000-000000000001";

export const DEMO_BROWSER_DOWNLOAD_ID = "82000000-0000-4000-8000-000000000002";

export const DEMO_BROWSER_IDENTITY_ID = "83000000-0000-4000-8000-000000000001";

export const DEMO_COMPUTER_SESSION_ID = "84000000-0000-4000-8000-000000000001";

export const DEMO_COMPUTER_WINDOW_ID = "85000000-0000-4000-8000-000000000001";

export const DEMO_COMPUTER_SCREEN_ID = "85000000-0000-4000-8000-000000000002";

let nextDemoUuid = 0;

/** Stable UUIDs keep screenshots deterministic and work in Vite's module
 *  evaluation context, where the browser-only `crypto.randomUUID` API is not
 *  guaranteed to exist. */
export function demoUuid(): string {
  nextDemoUuid += 1;
  return `00000000-0000-4000-8000-${String(nextDemoUuid).padStart(12, "0")}`;
}

export function fabricateHumanInputRequest(): SessionHumanInputRequest {
  const createdAt = "2026-08-13T12:00:00.000Z";
  return {
    id: DEMO_HUMAN_INPUT_REQUEST_ID,
    workspaceId: WORKSPACE_ID,
    sessionId: MANAGER_SESSION_ID,
    turnId: "71000000-0000-4000-8000-000000000002",
    turnGeneration: 1,
    creationAttemptId: "71000000-0000-4000-8000-000000000003",
    toolCallId: "demo-request-human-input",
    status: "pending",
    questions: [
      {
        id: "environment",
        kind: "single_select",
        label: "Choose the next environment",
        prompt: "Which deployment should the manager inspect next?",
        helpText: "The same structured question remains available while realtime voice is active.",
        options: [
          { id: "staging", label: "Staging", description: "Inspect the current candidate." },
          { id: "production", label: "Production", description: "Check live drift first." },
        ],
        required: true,
        allowOther: false,
      },
    ],
    allowSkip: true,
    response: null,
    respondedBy: null,
    respondedAt: null,
    expiresAt: null,
    createdAt,
    updatedAt: createdAt,
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function fabricateBrowserClipboard(
  browserSessionId: string,
  controllerGeneration = "demo-controller-1",
): BrowserClipboard {
  return {
    browserSessionId,
    controllerGeneration,
    revision: 0,
    text: "",
    source: "empty",
    sourceTargetId: null,
    updatedAt: null,
  };
}

export function updateDemoClipboard(
  clipboard: BrowserClipboard,
  text: string,
  source: Exclude<BrowserClipboard["source"], "empty">,
  sourceTargetId: string,
): BrowserClipboard {
  return {
    ...clipboard,
    revision: clipboard.revision + 1,
    text,
    source,
    sourceTargetId,
    updatedAt: new Date().toISOString(),
  };
}

export function fabricateBrowserSession(
  associationSessionId: string,
  overrides: Partial<BrowserSession> = {},
): BrowserSession {
  const now = new Date().toISOString();
  const base: BrowserSession = {
    id: DEMO_BROWSER_SESSION_ID,
    accountId: ACCOUNT_ID,
    workspaceId: WORKSPACE_ID,
    name: "Agent browser",
    lifecycle: "active",
    placement: { kind: "sandbox_group", sandboxGroupId: MANAGER_SESSION_ID },
    controller: {
      controllerId: "opengeni-browserd",
      controllerGeneration: "demo-controller-1",
      placementInstanceId: "demo-placement-1",
    },
    driverId: "opengeni.cdp.v1",
    engine: "chromium",
    engineVersion: "151",
    headless: false,
    identityId: null,
    baseRevisionId: null,
    networkRouteId: null,
    linkedComputerSessionId: DEMO_COMPUTER_SESSION_ID,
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
      linkedComputer: true,
      privateCheckpoint: true,
      identityPublication: true,
      parallelTargets: true,
    },
    associations: [
      {
        sessionId: associationSessionId,
        turnId: null,
        attemptId: null,
        relationship: "created",
        actorSubjectId: "agent:demo",
        lastUsedAt: now,
      },
    ],
    createdBySubjectId: "agent:demo",
    createdAt: now,
    lastUsedAt: now,
    failureCode: null,
  };
  const session = { ...base, ...overrides };
  return {
    ...session,
    capabilities: {
      ...base.capabilities,
      ...(overrides.capabilities ?? {}),
      linkedComputer: session.linkedComputerSessionId !== null,
    },
  };
}

export function requireDemoBrowserController(
  session: BrowserSession,
): NonNullable<BrowserSession["controller"]> {
  if (session.lifecycle !== "active" || !session.controller) {
    throw new Error("The scripted browser controller is not active.");
  }
  return session.controller;
}

export function authRunSettled(run: AuthRun): boolean {
  return run.state === "verified" || run.state === "failed" || run.state === "cancelled";
}

export function fabricateComputerSession(
  associationSessionId: string,
  overrides: Partial<ComputerSession> = {},
): ComputerSession {
  const now = new Date().toISOString();
  return {
    id: DEMO_COMPUTER_SESSION_ID,
    accountId: ACCOUNT_ID,
    workspaceId: WORKSPACE_ID,
    name: "Agent computer",
    lifecycle: "active",
    placement: { kind: "sandbox_group", sandboxGroupId: MANAGER_SESSION_ID },
    controller: {
      controllerId: "opengeni-interaction-controller",
      controllerGeneration: "demo-computer-controller-1",
      placementInstanceId: "demo-placement-1",
    },
    platform: "linux",
    adapter: "opengeni.linux.atspi-x11.v1",
    seatId: "demo-seat-1",
    displayId: ":99",
    capabilities: {
      semanticObservation: true,
      appDiscovery: true,
      appLaunch: true,
      windowCapture: true,
      screenCapture: true,
      semanticActions: true,
      pointerInput: true,
      keyboardInput: true,
      clipboard: true,
      backgroundActions: true,
      parallelApps: true,
    },
    associations: [
      {
        sessionId: associationSessionId,
        turnId: null,
        attemptId: null,
        relationship: "created",
        actorSubjectId: "agent:demo",
        lastUsedAt: now,
      },
    ],
    createdBySubjectId: "agent:demo",
    createdAt: now,
    lastUsedAt: now,
    failureCode: null,
    ...overrides,
  };
}

export function requireDemoComputerController(
  session: ComputerSession,
): NonNullable<ComputerSession["controller"]> {
  if (session.lifecycle !== "active" || !session.controller) {
    throw new Error("The scripted computer controller is not active.");
  }
  return session.controller;
}

export function fabricateComputerTarget(
  computerSessionId: string,
  overrides: Partial<ComputerTarget> = {},
): ComputerTarget {
  return {
    id: DEMO_COMPUTER_WINDOW_ID,
    computerSessionId,
    controllerGeneration: "demo-computer-controller-1",
    targetGeneration: "demo-window-1",
    kind: "window",
    applicationId: "org.opengeni.demo",
    processId: 4_201,
    title: "Opengeni workspace",
    bounds: { x: 92, y: 68, width: 1_096, height: 612 },
    focused: true,
    ...overrides,
  };
}

export function fabricateComputerObservation(target: ComputerTarget): ComputerObservation {
  const semantic =
    target.kind === "screen"
      ? null
      : {
          kind: "snapshot" as const,
          roots: [
            {
              ref: "demo-window",
              role: "window",
              name: target.title,
              states: target.focused ? ["focused"] : [],
              actions: ["focus"],
              children: [
                {
                  ref: "demo-run",
                  role: "button",
                  name: "Run checks",
                  states: [],
                  actions: ["invoke"],
                },
                {
                  ref: "demo-status",
                  role: "status",
                  name: "Ready",
                  value: "All systems operational",
                  states: [],
                  actions: [],
                },
              ],
            },
          ],
          nodeCount: 3,
        };
  return {
    protocolVersion: 1,
    observationId: `demo-computer-observation-${Date.now()}`,
    computerSessionId: target.computerSessionId,
    target,
    frameId: `demo-computer-frame-${target.targetGeneration}`,
    semantic,
    screenshot: null,
    focusedRef: target.focused ? "demo-window" : null,
    changedRegions: [],
    observedAt: new Date().toISOString(),
  };
}

export function fabricateBrowserIdentity(
  overrides: Partial<BrowserIdentity> = {},
): BrowserIdentity {
  const now = new Date().toISOString();
  return {
    id: DEMO_BROWSER_IDENTITY_ID,
    accountId: ACCOUNT_ID,
    workspaceId: WORKSPACE_ID,
    name: "Signed-in work",
    status: "active",
    version: 1,
    defaultRevisionId: null,
    opensOn: null,
    headGeneration: 0,
    revisionCount: 0,
    createdBySubjectId: "user:demo",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

export function fabricateBrowserRevision(
  session: BrowserSession,
  identity: BrowserIdentity,
  parent: BrowserRevision | null,
): BrowserRevision {
  return {
    id: demoUuid(),
    accountId: ACCOUNT_ID,
    workspaceId: WORKSPACE_ID,
    identityId: identity.id,
    parentRevisionId: parent?.id ?? session.baseRevisionId,
    ordinal: identity.revisionCount + 1,
    sourceBrowserSessionId: session.id,
    manifestDigest: "a".repeat(64),
    components: [
      {
        id: demoUuid(),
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
          engineVersion: session.engineVersion,
          driverId: session.driverId,
          driverSchemaVersion: 1,
          profileCrypto: "chromium_basic",
          providerId: null,
          placement: null,
        },
      },
    ],
    createdBySubjectId: "user:demo",
    createdAt: new Date().toISOString(),
  };
}

export function fabricateBrowserTarget(
  browserSessionId: string,
  overrides: Partial<BrowserTarget> = {},
): BrowserTarget {
  return {
    id: DEMO_BROWSER_TARGET_ID,
    browserSessionId,
    controllerGeneration: "demo-controller-1",
    targetGeneration: "demo-target-1",
    documentGeneration: "demo-document-1",
    kind: "page",
    title: "Opengeni browser",
    url: "https://opengeni.ai/",
    selected: true,
    attached: true,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

export function fabricateBrowserDownload(browserSessionId: string): BrowserDownload {
  const now = new Date().toISOString();
  return {
    id: DEMO_BROWSER_DOWNLOAD_ID,
    browserSessionId,
    controllerGeneration: "demo-controller-1",
    targetId: DEMO_BROWSER_TARGET_ID,
    filename: "browser-report.pdf",
    status: "completed",
    receivedBytes: 184_320,
    totalBytes: 184_320,
    sha256: "d".repeat(64),
    version: 1,
    startedAt: now,
    settledAt: now,
    failureCode: null,
  };
}

export function fabricateBrowserObservation(
  target: BrowserTarget,
  downloadCount = 0,
): BrowserObservation {
  return {
    protocolVersion: 1,
    observationId: `demo-observation-${Date.now()}`,
    browserSessionId: target.browserSessionId,
    target,
    frameId: `demo-frame-${target.documentGeneration ?? "blank"}`,
    semantic: {
      kind: "snapshot",
      roots: [
        {
          ref: "demo-document",
          role: "document",
          name: target.title,
          states: [],
          actions: [],
          children: [
            {
              ref: "demo-link",
              role: "link",
              name: "Explore Opengeni",
              states: [],
              actions: ["click"],
            },
          ],
        },
      ],
      nodeCount: 2,
    },
    screenshot: null,
    focusedRef: null,
    changedRegions: [],
    diagnostics: {
      consoleErrorCount: 0,
      failedRequestCount: 0,
      downloadCount,
      pageErrorCount: 0,
    },
    dialog: null,
    observedAt: new Date().toISOString(),
  };
}

export function browserLifecycleReceipt(
  operationId: string,
  browserSessionId: string,
  kind: "create" | "resume" | "suspend" | "end",
): BrowserSessionMutationResponse["operation"] {
  const now = new Date().toISOString();
  return {
    operationId,
    resourceKind: "browser_session",
    resourceId: browserSessionId,
    kind,
    state: "completed",
    replayed: false,
    error: null,
    createdAt: now,
    dispatchedAt: now,
    settledAt: now,
  };
}

export function computerLifecycleReceipt(
  operationId: string,
  computerSessionId: string,
  kind: "create" | "end",
): ComputerSessionMutationResponse["operation"] {
  const now = new Date().toISOString();
  return {
    operationId,
    resourceKind: "computer_session",
    resourceId: computerSessionId,
    kind,
    state: "completed",
    replayed: false,
    error: null,
    createdAt: now,
    dispatchedAt: now,
    settledAt: now,
  };
}

/* --- fixtures ------------------------------------------------------------------ */

export const ACCOUNT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

/**
 * A two-provider deployment config so the demo composer exercises the
 * <ModelPicker>: the built-in OpenAI provider serving gpt-5.6-sol (the default,
 * `responses` wire API) plus a Fireworks AI registry provider serving GLM 5.2
 * (`chat` wire API) — exactly the host config example in model-providers.md.
 */
export const CLIENT_CONFIG: ClientConfig = {
  deploymentRevision: "demo",
  apiContractRevision: OPENGENI_API_CONTRACT_REVISION,
  managedAuthSessionSetMode: "legacy",
  defaultModel: "gpt-5.6-sol",
  allowedModels: ["gpt-5.6-sol", "accounts/fireworks/models/glm-5p2"],
  models: [
    {
      id: "gpt-5.6-sol",
      label: "gpt-5.6-sol",
      provider: "openai",
      providerLabel: "OpenAI",
      api: "responses",
    },
    {
      id: "accounts/fireworks/models/glm-5p2",
      label: "GLM 5.2",
      provider: "fireworks",
      providerLabel: "Fireworks AI",
      api: "chat",
      contextWindowTokens: 1_048_576,
    },
  ],
  defaultReasoningEffort: "medium",
  allowedReasoningEfforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  mcpServers: [{ id: "opengeni", name: "Opengeni" }],
  fileUploads: { enabled: true, maxSizeBytes: 25 * 1024 * 1024 },
  productAccessMode: "managed",
  auth: { mode: "none" },
  analytics: { consentRequired: true, providers: {} },
  structuredServices: { fileSystem: true, git: true, terminalEvents: true },
};

export function fabricateTurn(sessionId: string, position: number, prompt: string): SessionTurn {
  const now = new Date(Date.now() - (10 - position) * 60_000).toISOString();
  return {
    id: demoUuid(),
    workspaceId: WORKSPACE_ID,
    sessionId,
    triggerEventId: demoUuid(),
    temporalWorkflowId: `wf-${sessionId.slice(0, 8)}`,
    status: "queued",
    source: "user",
    position,
    prompt,
    resources: [],
    tools: [],
    toolsProvided: false,
    model: "gpt-5.2",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "modal",
    sandboxOs: "linux",
    metadata: {},
    version: 1,
    executionGeneration: 0,
    activeAttemptId: null,
    lineage: {},
    initiator: { kind: "subject", subjectId: "user:demo" },
    initiatorContext: {},
    startedAt: null,
    finishedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

export function fabricateGoal(sessionId: string): SessionGoal {
  const now = new Date().toISOString();
  return {
    id: demoUuid(),
    accountId: ACCOUNT_ID,
    workspaceId: WORKSPACE_ID,
    sessionId,
    status: "active",
    text: "Staging live for api + prod drift report delivered",
    successCriteria: "Staging environment reachable and drift report filed",
    rootConstraints: [],
    evidence: null,
    rationale: null,
    pausedReason: null,
    createdBy: "agent",
    version: 1,
    objectiveRevision: 1,
    mutationPolicy: "preserve_intent",
    autoContinuations: 2,
    noProgressStreak: 0,
    maxAutoContinuations: 25,
    metadata: {},
    continuation: {
      state: "running",
      reason: "goal_turn_running",
      wakeRevision: 2,
      observedRevision: 2,
      nextAttemptAt: null,
      lastError: null,
    },
    createdAt: now,
    updatedAt: now,
  };
}

export function fabricateWorkspace(name: string): Workspace {
  const now = new Date().toISOString();
  return {
    id: demoUuid(),
    accountId: ACCOUNT_ID,
    kind: "shared",
    name,
    slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    externalSource: null,
    externalId: null,
    agentInstructions: null,
    inferenceControl: {
      state: "active",
      revision: 0,
      reason: null,
      changedBy: null,
      changedAt: null,
    },
    settings: {},
    createdAt: now,
    updatedAt: now,
  };
}

/* --- fleet + schedule fixtures ----------------------------------------------- */

export const FLEET: {
  id: string;
  status: SessionStatus;
  title: string;
  agoMinutes: number;
}[] = [
  {
    id: MANAGER_SESSION_ID,
    status: "running",
    title: "Ops channel — manager session",
    agoMinutes: 0,
  },
  {
    id: WORKER_SESSION_ID,
    status: "running",
    title: "Stand up staging for the api service",
    agoMinutes: 2,
  },
  {
    id: "7385415a-aaaa-4bbb-8ccc-0123456789ab",
    status: "requires_action",
    title: "Migrate notification queue to managed Redis",
    agoMinutes: 34,
  },
  {
    id: "4ecb7a70-dddd-4eee-8fff-0123456789ab",
    status: "idle",
    title: "Nightly drift check — prod",
    agoMinutes: 540,
  },
  {
    id: "6d252830-1212-4343-8565-0123456789ab",
    status: "failed",
    title: "Rotate database credentials across environments",
    agoMinutes: 1500,
  },
  {
    id: "9a5be230-9898-4767-8545-0123456789ab",
    status: "cancelled",
    title: "Spike: evaluate preview environments per PR",
    agoMinutes: 4000,
  },
];

export const SCHEDULED_TASKS: ScheduledTask[] = [
  scheduledTask(
    "Drift check — prod",
    { type: "calendar", timeZone: "UTC", hour: 5, minute: 0 },
    "Run a full drift check against prod and file a report.",
  ),
  scheduledTask(
    "Dependency upgrade sweep",
    {
      type: "calendar",
      timeZone: "UTC",
      hour: 6,
      minute: 30,
      daysOfWeek: ["MONDAY"],
    },
    "Open PRs for safe dependency upgrades.",
  ),
  scheduledTask(
    "Preview-environment reaper",
    { type: "interval", everySeconds: 3600 },
    "Tear down preview environments for merged or stale PRs.",
  ),
];

function scheduledTask(
  name: string,
  schedule: ScheduledTask["schedule"],
  prompt: string,
): ScheduledTask {
  const now = new Date().toISOString();
  return {
    id: demoUuid(),
    accountId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    workspaceId: WORKSPACE_ID,
    name,
    status: "active",
    schedule,
    temporalScheduleId: `sched-${name.toLowerCase().replace(/[^a-z]+/g, "-")}`,
    ownerSubjectId: null,
    visibility: "workspace",
    runMode: "new_session_per_run",
    overlapPolicy: "skip",
    action: { kind: "agent_turn" },
    authorityRevision: 1,
    executionDigest: "a".repeat(64),
    agentConfig: { prompt, resources: [], tools: [], metadata: {} },
    targetSessionId: null,
    reusableSessionId: null,
    rigId: null,
    metadata: {},
    createdAt: now,
    updatedAt: now,
  };
}
