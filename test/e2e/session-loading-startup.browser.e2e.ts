// Production app + staged API responses, not a component imitation.
// The production artifact is built once and shared by the suite.
import { afterAll, beforeAll, test } from "bun:test";
import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright";
import { freePort } from "@opengeni/testing/compose";
import { runCommand, startProcess, type StartedProcess } from "@opengeni/testing/process";
import { OPENGENI_API_CONTRACT_REVISION, type BrowserSession } from "@opengeni/sdk";
import { fakeCapabilities } from "../../packages/react/test/sandbox-fixtures";
import { hideWorkspace, openDockTab } from "./dock";

const repo = new URL("../..", import.meta.url).pathname;
const output =
  process.env.SESSION_LOADING_ARTIFACT_DIR ?? `${repo}/.agent/evidence/session-loading-startup`;
const workspaceId = "11111111-1111-4111-8111-111111111111";
const accountId = "22222222-2222-4222-8222-222222222222";
const sessionId = "33333333-3333-4333-8333-333333333333";
const otherSessionId = "33333333-3333-4333-8333-444444444444";
const turnId = "44444444-4444-4444-8444-444444444444";
const bundleRevision = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
let base: string;
let web: StartedProcess | undefined;
let browser: Browser;
let questionAsset: string;
let composerMenuAsset: string;
let workspaceFilesAsset: string;

async function cleanup() {
  await Promise.allSettled([browser?.close(), web?.stop()]);
}

beforeAll(async () => {
  try {
    // Match session-lazy-panels: production chunks and the unchanged budget gate,
    // with one build for the suite rather than a build per viewport/state.
    const build = await runCommand(["bun", "run", "build"], {
      cwd: `${repo}/apps/web`,
      env: {
        NODE_ENV: "production",
        VITE_API_BASE_URL: "",
        VITE_OPENGENI_DEPLOYMENT_REVISION: bundleRevision,
      },
      timeoutMs: 180_000,
    });
    if (build.exitCode !== 0)
      throw new Error(
        `Production web build failed:\n${build.stderr}\n${build.stdout.slice(-6000)}`,
      );
    const manifest = JSON.parse(
      await readFile(`${repo}/apps/web/dist/.vite/manifest.json`, "utf8"),
    ) as Record<string, { file: string; name?: string; imports?: string[]; isEntry?: boolean }>;
    const questionEntry = Object.entries(manifest).find(
      ([key, entry]) =>
        key.endsWith("/hooks/latest-question.ts") || entry.name === "session-question-navigation",
    );
    assert.ok(
      questionEntry,
      "The public newest-message hook retains its optional production chunk",
    );
    questionAsset = questionEntry[1].file;
    composerMenuAsset =
      manifest["../../packages/react/src/app/components/composer-mobile-plus-panel.tsx"]!.file;
    assert.ok(composerMenuAsset, "Composer menu must retain its optional production chunk");
    const eager = new Set<string>();
    const visit = (key: string) => {
      if (eager.has(key)) return;
      eager.add(key);
      for (const dependency of manifest[key]?.imports ?? []) visit(dependency);
    };
    for (const [key, entry] of Object.entries(manifest))
      if (entry.isEntry || key === "src/routes/session-route.tsx") visit(key);
    assert.equal(
      eager.has("../../packages/react/src/app/components/composer-mobile-plus-panel.tsx"),
      false,
      "Composer menu must remain outside the eager production graph",
    );
    workspaceFilesAsset = manifest["../../packages/react/src/components/sandbox-files.tsx"]!.file;
    assert.ok(workspaceFilesAsset, "Files must retain its optional production chunk");
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    web = await startProcess(
      [
        "bun",
        "run",
        "vite",
        "preview",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--strictPort",
      ],
      {
        cwd: `${repo}/apps/web`,
        ready: async () =>
          (await fetch(base, { signal: AbortSignal.timeout(2000) }).catch(() => null))?.ok === true,
        timeoutMs: 30_000,
      },
    );
    const executablePath =
      process.env.CHROMIUM_EXECUTABLE_PATH ??
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
      process.env.OPENGENI_BROWSER_BIN ??
      ["/opt/google/chrome/chrome", "/usr/local/bin/chromium"].find(existsSync);
    browser = await chromium.launch({
      executablePath,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    await mkdir(output, { recursive: true });
  } catch (error) {
    // Includes launch failure after the preview server has already started.
    await cleanup();
    throw error;
  }
}, 210_000);
afterAll(cleanup);

async function controlIdlePreloads(page: Page) {
  // DESIGN warms menus during browser idle time. Control that scheduling so the
  // cold boundary and idle preload are both asserted rather than raced against
  // the browser's first idle period. Interaction-triggered preloads stay real.
  await page.addInitScript(() => {
    let nextId = 0;
    const pending = new Map<number, IdleRequestCallback>();
    window.requestIdleCallback = (callback) => {
      pending.set(++nextId, callback);
      return nextId;
    };
    window.cancelIdleCallback = (id) => {
      pending.delete(id);
    };
    window.addEventListener("test:run-idle-preloads", () => {
      const callbacks = [...pending.values()];
      pending.clear();
      for (const callback of callbacks) callback({ didTimeout: false, timeRemaining: () => 50 });
    });
  });
}

function gate() {
  let release!: () => void;
  let reached!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    reached = resolve;
  });
  return {
    release,
    entered,
    wait: async () => {
      reached();
      await pending;
    },
  };
}

const control = {
  state: "active",
  directState: "active",
  controlVersion: 0,
  controlEtag: "fixture-0",
  primaryBlocker: null,
  additionalBlockerCount: 0,
  blockers: [],
  resumeOptions: [],
  override: null,
  settlement: null,
};
function fixtures() {
  const now = new Date(Date.now() - 60_000).toISOString();
  const session = {
    id: sessionId,
    workspaceId,
    accountId,
    status: "idle",
    title: "Loading and startup verification",
    titleSource: "user",
    initialMessage: "Keep this conversation visible.",
    instructions: null,
    policyRole: null,
    resources: [],
    skills: [],
    tools: [],
    toolPolicy: { mode: "explicit" },
    toolPolicyVersion: 0,
    metadata: {},
    createdBy: { type: "user", id: "fixture" },
    createdByContext: {},
    model: "gpt-5.6-sol",
    reasoningEffort: "low",
    latencyMode: "standard",
    sandboxBackend: "none",
    sandboxOs: "linux",
    sandboxGroupId: sessionId,
    activeSandboxId: null,
    activeEpoch: 0,
    workingDir: null,
    variableSetIds: [],
    variableSetId: null,
    environmentId: null,
    rigId: null,
    rigVersionId: null,
    channelId: null,
    firstPartyMcpPermissions: null,
    firstPartyMcpTools: [],
    mcpServers: [],
    parentSessionId: null,
    rootSessionId: sessionId,
    nestedAgentDepth: 0,
    maxNestedAgentDepthOverride: null,
    effectiveMaxNestedAgentDepth: 8,
    nestedAgentDepthPolicySource: "default",
    nestedAgentDepthPolicySessionId: null,
    createIdempotencyKey: null,
    temporalWorkflowId: null,
    activeTurnId: null as string | null,
    queueVersion: 0,
    queueHeadPosition: 0,
    queueTailPosition: 0,
    effectiveControl: control,
    lastSequence: 1,
    codexCompactionMode: "portable",
    createdAt: now,
    updatedAt: now,
    dispatchWait: {
      state: "acknowledged",
      attempts: 1,
      nextAttemptAt: null,
      lastError: null as string | null,
    },
  };
  const workspace = {
    id: workspaceId,
    accountId,
    kind: "shared",
    name: "UX verification",
    slug: "ux-verification",
    settings: {},
    agentInstructions: null,
    inferenceControl: {
      state: "active",
      revision: 0,
      reason: null,
      changedBy: null,
      changedAt: null,
    },
    defaultRigId: null,
    createdAt: now,
    updatedAt: now,
  };
  const events: Record<string, unknown>[] = [
    {
      id: crypto.randomUUID(),
      workspaceId,
      sessionId,
      turnId,
      sequence: 1,
      type: "user.message",
      payload: { text: session.initialMessage, resources: [] },
      occurredAt: now,
    },
  ];
  return {
    session,
    workspace,
    events,
    turns: [] as Record<string, unknown>[],
    denyAccess: false,
    accountPermissions: ["account:admin", "workspace:admin"],
    workspacePermissions: [
      "workspace:admin",
      "sessions:read",
      "sessions:write",
      "sessions:control",
      "files:read",
      "capabilities:read",
      "connections:read",
    ],
    failHistory: false,
    emptyHistory: false,
    paginatedHistory: false,
    enableCreate: false,
    created: false,
    deploymentRevision: "",
    configContractRevision: OPENGENI_API_CONTRACT_REVISION,
    configContractHeader: OPENGENI_API_CONTRACT_REVISION,
    configReads: 0,
    failStream: false,
    holdStreams: false,
    streamHold: gate(),
    // A connection kept open until the test releases it, then ended normally.
    parkStream: undefined as ReturnType<typeof gate> | undefined,
    streamRequests: [] as { after: number; replayed: number }[],
    failQueue: false,
    deferQueue: false,
    nextQueueTransition: "" as "" | "fail" | "withdraw" | "hold",
    deferDetail: false,
    gates: {
      config: gate(),
      access: gate(),
      detail: gate(),
      history: gate(),
      send: gate(),
      other: gate(),
      stream: gate(),
      streamError: gate(),
      dispatchDetail: gate(),
      queue: gate(),
      create: gate(),
    },
    draft: {
      revision: 0,
      text: "",
      resources: [],
      model: session.model,
      reasoningEffort: "low",
      latencyMode: "standard",
      sourceTurnId: null,
      sourceTurnVersion: null,
      updatedAt: null as string | null,
    },
    newDraft: {
      revision: 0,
      text: "",
      resources: [],
      tools: [],
      toolsProvided: false,
      model: session.model,
      reasoningEffort: "low",
      latencyMode: "standard",
      options: { sandboxBackend: "none" },
      selectionHistory: { projects: [] },
      updatedAt: null,
    } as Record<string, unknown>,
  };
}

async function installApi(page: Page, state: ReturnType<typeof fixtures>) {
  await page.route(`${base}/v1/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const json = (body: unknown, status = 200) =>
      route.fulfill({
        status,
        contentType: "application/json",
        headers: {
          "x-opengeni-api-contract":
            path === "/v1/config/client"
              ? state.configContractHeader
              : OPENGENI_API_CONTRACT_REVISION,
        },
        body: JSON.stringify(body),
      });
    if (path === "/v1/config/client") {
      state.configReads++;
      await state.gates.config.wait();
      return json({
        deploymentRevision: state.deploymentRevision,
        apiContractRevision: state.configContractRevision,
        defaultModel: state.session.model,
        allowedModels: [state.session.model],
        models: [],
        defaultReasoningEffort: "low",
        allowedReasoningEfforts: ["low"],
        mcpServers: [],
        fileUploads: { enabled: false, maxSizeBytes: 1048576 },
        productAccessMode: "configured",
        defaultSandboxBackend: "none",
        auth: { mode: "none" },
        structuredServices: { fileSystem: false, git: false, terminalEvents: false },
      });
    }
    if (path === "/v1/access/me") {
      await state.gates.access.wait();
      if (state.denyAccess) return json({ message: "Workspace access revoked" }, 403);
      return json({
        mode: "configured",
        subjectId: "fixture",
        subjectLabel: "Fixture",
        accountGrants: [
          {
            accountId,
            subjectId: "fixture",
            role: "owner",
            permissions: state.accountPermissions,
          },
        ],
        workspaceGrants: [
          {
            workspaceId,
            accountId,
            subjectId: "fixture",
            permissions: state.workspacePermissions,
          },
        ],
        defaultAccountId: accountId,
        defaultWorkspaceId: workspaceId,
      });
    }
    if (path === "/v1/workspaces") return json([state.workspace]);
    if (path === `/v1/workspaces/${workspaceId}`) return json(state.workspace);
    if (path === `/v1/workspaces/${workspaceId}/sessions` && request.method() === "POST") {
      const input = request.postDataJSON();
      await state.gates.create.wait();
      state.created = true;
      state.session.initialMessage = input.initialMessage;
      state.session.lastSequence = 1;
      state.events = [
        {
          id: crypto.randomUUID(),
          workspaceId,
          sessionId,
          turnId,
          sequence: 1,
          clientEventId: input.clientEventId,
          type: "user.message",
          payload: { text: input.initialMessage, resources: [] },
          occurredAt: state.session.createdAt,
        },
      ];
      state.newDraft = {
        ...state.newDraft,
        text: "",
        revision: Number(state.newDraft.revision) + 1,
      };
      return json(state.session);
    }
    if (path === `/v1/workspaces/${workspaceId}/sessions`) {
      const params = new URL(request.url()).searchParams;
      const rows =
        state.enableCreate && !state.created
          ? []
          : [
              state.session,
              {
                ...state.session,
                id: otherSessionId,
                rootSessionId: otherSessionId,
                title: "Unloaded other session",
              },
            ];
      const needsYou = (row: (typeof rows)[number]) =>
        row.status === "requires_action" || row.status === "failed";
      const needsYouOnly = params.get("needsYouOnly") === "true";
      const pinsOnly = params.get("pinsOnly") === "true";
      const archiveStatus = params.get("archiveStatus") ?? "active";
      const filtered = needsYouOnly ? rows.filter(needsYou) : rows;
      // All fixture roots are unarchived and unpinned. Global pin metadata
      // remains complete when ordinary browse rows are filtered or absent.
      const measured = pinsOnly ? rows : archiveStatus === "archived" ? [] : filtered;
      return json({
        sessions:
          pinsOnly ||
          archiveStatus === "archived" ||
          (params.has("parentSessionId") && params.get("parentSessionId") !== "null")
            ? []
            : filtered,
        pinned: [],
        pinnedTruncated: false,
        nextCursor: null,
        filtersApplied: true,
        sortBy: params.get("sortBy") ?? "updatedAt",
        archiveStatus,
        ...(needsYouOnly ? { needsYouOnly: true } : {}),
        ...(params.get("includeTotals") === "true"
          ? {
              totals: {
                needsYouCount: rows.filter(needsYou).length,
                groups: measured.length
                  ? [
                      {
                        channelId: null,
                        total: measured.length,
                        attention: measured.filter((row) => row.status === "requires_action")
                          .length,
                        attentionSince: null,
                        failed: 0,
                        active: measured.filter(
                          (row) =>
                            row.effectiveControl.state !== "paused" &&
                            (row.status === "running" || row.status === "recovering"),
                        ).length,
                        queued: measured.filter(
                          (row) =>
                            row.effectiveControl.state !== "paused" &&
                            (row.status === "queued" || row.status === "waiting_capacity"),
                        ).length,
                        unread: 0,
                        activeWork: 0,
                      },
                    ]
                  : [],
              },
            }
          : {}),
      });
    }
    if (
      path === `/v1/workspaces/${workspaceId}/sessions/${otherSessionId}` ||
      path === `/v1/workspaces/${workspaceId}/sessions/${otherSessionId}/events`
    ) {
      await state.gates.other.wait();
      return json(
        path.endsWith("/events")
          ? []
          : { ...state.session, id: otherSessionId, title: "Unloaded other session" },
      );
    }
    if (path === `/v1/workspaces/${workspaceId}/sessions/${sessionId}`) {
      await state.gates.detail.wait();
      if (state.deferDetail) await state.gates.dispatchDetail.wait();
      return json(state.session);
    }
    if (path === `/v1/workspaces/${workspaceId}/sessions/${otherSessionId}/events/stream`)
      return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
    if (path.endsWith("/events/stream")) {
      if (state.failStream) {
        await state.gates.streamError.wait();
        return json({ message: "Live event stream unavailable" }, 400);
      }
      await state.gates.stream.wait();
      const after = Number(new URL(request.url()).searchParams.get("after") ?? 0);
      const replay = state.events.filter((event) => Number(event.sequence) > after);
      state.streamRequests.push({ after, replayed: replay.length });
      // A connection that never answers, like one that died in a sleep.
      if (state.holdStreams) {
        await state.streamHold.wait();
        return route.abort("connectionclosed").catch(() => {});
      }
      const park = state.parkStream;
      if (park) await park.wait();
      return route.fulfill({
        contentType: "text/event-stream",
        body: replay
          .map((event) => `id: ${event.sequence}\ndata: ${JSON.stringify(event)}\n\n`)
          .join(""),
      });
    }
    if (path.endsWith("/events")) {
      await state.gates.history.wait();
      // A definitive failure, so the error and Retry appear at once. A 502-504
      // or retryable read is ridden out quietly for about 20 seconds first;
      // packages/react/test/transient-read-retry.test.tsx covers that.
      if (state.failHistory)
        return json({ message: "Initial history unavailable", retryable: false }, 500);
      if (state.paginatedHistory) {
        const params = new URL(request.url()).searchParams;
        const limit = Number(params.get("limit") ?? 200);
        const before = Number(params.get("before") ?? Number.MAX_SAFE_INTEGER);
        const after = Number(params.get("after") ?? 0);
        const includeTypes = params.get("includeTypes")?.split(",");
        const matching = state.events.filter(
          (event) =>
            Number(event.sequence) > after &&
            Number(event.sequence) < before &&
            (!includeTypes || includeTypes.includes(String(event.type))),
        );
        return json(
          params.has("before") || params.get("direction") === "before"
            ? matching.slice(-limit)
            : matching.slice(0, limit),
        );
      }
      return json(state.emptyHistory ? [] : state.events);
    }
    if (path.endsWith("/composer-draft/submit")) {
      const input = request.postDataJSON();
      await state.gates.send.wait();
      const accepted = {
        id: crypto.randomUUID(),
        clientEventId: input.clientEventId,
        workspaceId,
        sessionId,
        turnId,
        sequence: 2,
        type: "user.message",
        payload: { text: input.text, resources: [], routing: "accepted_for_execution" },
        occurredAt: new Date().toISOString(),
      };
      const turn = {
        id: turnId,
        workspaceId,
        sessionId,
        triggerEventId: accepted.id,
        status: "queued",
        source: "user",
        position: 1,
        prompt: input.text,
        annotations: [],
        resources: [],
        tools: [],
        metadata: {},
        version: 1,
        executionGeneration: 0,
        activeAttemptId: null,
        createdAt: accepted.occurredAt,
        updatedAt: accepted.occurredAt,
      };
      state.events.push(accepted);
      state.events.push({
        id: crypto.randomUUID(),
        workspaceId,
        sessionId,
        turnId,
        sequence: 3,
        type: "session.status.changed",
        payload: { status: "queued" },
        occurredAt: accepted.occurredAt,
      });
      // Match getSessionQueueSnapshot: direct admission is a physical queued
      // turn, but is intentionally absent from the operator-visible queue.
      state.turns = [];
      Object.assign(state.session, {
        status: "queued",
        lastSequence: 3,
        queueVersion: 1,
        updatedAt: accepted.occurredAt,
      });
      state.draft = { ...state.draft, text: "", revision: state.draft.revision + 1 };
      state.deferDetail = true;
      state.gates.stream.release();
      return json({
        accepted,
        turn,
        draft: state.draft,
        routing: "accepted_for_execution",
        receipt: { appliedQueueVersion: 1, affectedTurnIds: [turnId] },
        interruptionCount: 0,
        replay: false,
      });
    }
    if (path.endsWith("/composer-draft")) {
      if (request.method() === "PUT")
        state.draft = {
          ...state.draft,
          ...request.postDataJSON(),
          revision: state.draft.revision + 1,
        };
      return json(state.draft);
    }
    if (path.endsWith("/queue")) {
      if (path.includes(otherSessionId))
        return json({
          version: 0,
          effectiveControl: control,
          items: [],
          pendingInputs: [],
          pendingInputAttachment: null,
        });
      if (state.deferQueue) await state.gates.queue.wait();
      if (state.failQueue) return json({ message: "Queue unavailable" }, 503);
      const snapshot = {
        version: state.session.queueVersion,
        effectiveControl: state.session.effectiveControl,
        activePersonalConnections: [],
        stoppingPreviousAttempt: false,
        items: state.turns,
        pendingInputs: [],
        pendingInputAttachment: null,
      };
      const transition = state.nextQueueTransition;
      state.nextQueueTransition = "";
      if (transition === "fail") state.failQueue = true;
      if (transition === "withdraw") {
        state.turns = [];
        state.session.queueVersion += 1;
        state.events.push({
          id: crypto.randomUUID(),
          workspaceId,
          sessionId,
          turnId: snapshot.items[0]?.id,
          sequence: 5,
          type: "session.queue.changed",
          payload: { operation: "delete", turnId: snapshot.items[0]?.id },
          occurredAt: state.session.updatedAt,
        });
      }
      if (transition === "hold") state.deferQueue = true;
      return json(snapshot);
    }
    if (path.endsWith("/goal")) return json({ message: "No goal" }, 404);
    if (path.endsWith("/lineage")) return json({ ancestors: [], children: [], truncated: false });
    if (path.endsWith("/human-input-requests")) return json({ requests: [] });
    if (path.endsWith("/background-commands")) return json({ commands: [] });
    if (path.endsWith("/session-tenancy/capabilities"))
      return json({ activated: true, canCreatePrivate: false, reason: "available" });
    if (path.endsWith("/session-message-search")) {
      const query = new URL(request.url()).searchParams.get("query") ?? "";
      const match = state.events.find(
        (event) => (event.payload as { text?: string })?.text === query,
      );
      return json({
        matches: match
          ? [
              {
                sessionId,
                sessionTitle: state.session.title,
                eventId: match.id,
                sequence: match.sequence,
                turnId: match.turnId,
                role: "user",
                messageId: null,
                messageMatchOffset: 0,
                snippet: { text: query, matchStart: 0, matchEnd: query.length },
              },
            ]
          : [],
        nextCursor: null,
        hasMore: false,
        scannedMessages: state.events.length,
        matchedMessageCount: match ? 1 : 0,
        matchedOccurrenceCount: match ? 1 : 0,
        countIsExact: true,
      });
    }
    if (path.endsWith("/new-session-draft")) {
      if (request.method() === "PUT")
        state.newDraft = {
          ...state.newDraft,
          ...request.postDataJSON(),
          revision: Number(state.newDraft.revision) + 1,
        };
      return json(state.newDraft);
    }
    if (state.enableCreate && path.endsWith("/model-catalog"))
      return json({
        models: [
          {
            id: state.session.model,
            label: "Fixture model",
            provider: "openai",
            providerLabel: "OpenAI",
            api: "responses",
            source: "opengeni",
            cost: "credits",
            policyAllowed: true,
            capabilities: {
              reasoning: { efforts: ["low"], defaultEffort: "low" },
              latencyModes: [],
            },
            credentialReadiness: {
              status: "ready",
              reason: null,
              basis: "configuration",
              checkedAt: null,
            },
            availability: { status: "available", selectable: true, reason: null, checkedAt: null },
          },
        ],
      });
    if (path.endsWith("/models") || path.endsWith("/model-catalog")) return json({ models: [] });
    if (path.endsWith("/stream-capabilities"))
      return json(
        fakeCapabilities({
          sessionId,
          FileSystem: {
            available: false,
            readOnly: true,
            root: "/",
            pathSep: "/",
            treeMode: "lazy",
            reason: "backend_unsupported",
          },
          Git: { available: false, repos: [], reason: "backend_unsupported" },
        }),
      );
    if (path.endsWith("/machines"))
      return json({ machines: [], activeSandboxId: null, activeEpoch: 0 });
    if (path.endsWith("/capabilities")) return json({ items: [], installations: [] });
    if (path.endsWith("/connections")) return json({ connections: [] });
    if (path.endsWith("/integrations")) return json({ integrations: [] });
    if (path.endsWith("/editable-artifacts") || path.endsWith("/published-artifacts"))
      return json({ artifacts: [], nextCursor: null });
    if (path.endsWith("/connection-authorities")) return json({ authorities: [] });
    if (path.endsWith("/skills") || path.endsWith("/skills/content"))
      return json({ skills: [], nextCursor: null });
    if (path.endsWith("/capabilities/discovery/plugins"))
      return json({ items: [], total: 0, nextOffset: null });
    if (path.endsWith("/plugins")) return json({ plugins: [] });
    if (path.endsWith("/github/app"))
      return json({
        configured: false,
        status: "disabled",
        missing: [],
        installUrl: null,
        installations: [],
      });
    if (path.endsWith("/connections/github")) return json({ enabled: false, connection: null });
    if (path.endsWith("/feedback") || path.endsWith("/feedback/mine"))
      return json({ feedback: [], turns: [] });
    if (/\/(channels|variable-sets|rigs|sandboxes|repositories)$/.test(path)) return json([]);
    return json({ message: "Endpoint not provided by fixture" }, 404);
  });
}

for (const width of [1280, 390]) {
  if (width === 1280) {
    test("a cold opening fills a tall conversation viewport and follows old search links", async () => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 1600 } });
      const page = await context.newPage();
      const state = fixtures();
      state.paginatedHistory = true;
      state.events = [
        ...Array.from({ length: 60 }, (_, index) => ({
          id: crypto.randomUUID(),
          workspaceId,
          sessionId,
          turnId: crypto.randomUUID(),
          sequence: index + 1,
          type: "user.message",
          payload: { text: `Short question ${index + 1}`, resources: [] },
          occurredAt: state.session.createdAt,
        })),
        // Activity that is present on the event page but draws no chat row.
        ...Array.from({ length: 31 }, (_, index) => ({
          id: crypto.randomUUID(),
          workspaceId,
          sessionId,
          turnId: null,
          sequence: 61 + index,
          type: "session.title_set",
          payload: { title: `Title ${index + 1}` },
          occurredAt: state.session.createdAt,
        })),
      ];
      state.session.lastSequence = 91;
      for (const deferred of Object.values(state.gates)) deferred.release();
      const path = `${base}/workspaces/${workspaceId}/sessions/${sessionId}`;
      const scroller = page.locator("[data-og-timeline-scroller]");
      try {
        await installApi(page, state);
        const older = page.waitForRequest(
          (request) => {
            const url = new URL(request.url());
            return url.pathname.endsWith("/events") && url.searchParams.get("before") === "60";
          },
          { timeout: 10_000 },
        );
        await page.goto(path);
        await older;
        await page.getByText("Short question 59", { exact: true }).waitFor();
        await page.waitForFunction(() => {
          const root = document.querySelector("[data-og-timeline-scroller]");
          return root && root.scrollHeight - root.clientHeight > 1;
        });
        assert.equal(await scroller.getAttribute("data-og-bottom-follow"), "true");
        assert.equal(await scroller.getByText("Short question 4", { exact: true }).count(), 0);

        await page.goto(`${path}?find=Short+question+4&matchSequence=4&matchOffset=0`);
        const hit = scroller.locator('mark[data-og-search-sequence="4"]');
        await hit.waitFor();
        assert.equal(await hit.textContent(), "Short question 4");
        await page.waitForFunction(() => {
          const root = document.querySelector("[data-og-timeline-scroller]");
          const match = root?.querySelector('mark[data-og-search-sequence="4"]');
          if (!root || !match) return false;
          const box = match.getBoundingClientRect();
          const viewport = root.getBoundingClientRect();
          return box.height > 0 && box.top >= viewport.top && box.bottom <= viewport.bottom;
        });
      } finally {
        await context.close();
      }
    }, 60_000);
  }
  test(`production refresh and truthful startup at ${width}px`, async () => {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const state = fixtures();
    state.failHistory = true;
    await installApi(page, state);
    const capture = async (name: string) =>
      page.screenshot({ path: `${output}/${width}-${name}.png` });
    try {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.goto(`${base}/workspaces/${workspaceId}/sessions/${sessionId}`);
      let anchor: { x: number; y: number; width: number; height: number } | null = null;
      let animationOrigin: number | null = null;
      for (const phase of ["config", "access", "detail", "history"] as const) {
        await state.gates[phase].entered;
        await page.locator("[data-page-loading]").waitFor();
        // Compare the same font metrics across staged API transitions. A cold
        // font swap can otherwise move the first anchor before any transition.
        if (anchor === null) await page.evaluate(() => document.fonts.ready.then(() => {}));
        const loading = page.locator("[data-page-loading]");
        const box = await loading.boundingBox();
        assert(box);
        if (anchor) {
          for (const axis of ["x", "y", "width", "height"] as const)
            assert(
              Math.abs(box[axis] - anchor[axis]) <= 1,
              `Loading anchor changed during ${phase}: ${JSON.stringify({ box, anchor })}`,
            );
        } else anchor = box;
        assert.equal(
          await loading.evaluate((element) => getComputedStyle(element).pointerEvents),
          "none",
        );
        const origin = await loading.locator("svg").evaluate((element) => {
          const animation = element.getAnimations()[0];
          return animation
            ? Number(animation.startTime) + Number(animation.effect!.getTiming().delay)
            : null;
        });
        assert(origin !== null, "loading animation is active");
        if (animationOrigin !== null) {
          const delta = (((origin - animationOrigin) % 1000) + 1000) % 1000;
          assert(
            Math.min(delta, 1000 - delta) < 120,
            `Loading animation restarted during ${phase}: ${delta}`,
          );
        } else animationOrigin = origin;
        assert.equal(
          await page.getByText(state.session.initialMessage, { exact: true }).count(),
          0,
          `No stale/genesis content during ${phase}`,
        );
        assert(
          !/Checking session|Opening session|Preparing session|Loading conversation|Loading page/.test(
            await page.locator("body").innerText(),
          ),
        );
        if (phase === "config" || phase === "access")
          assert.equal(
            await page.locator("[data-rail-scroll-viewport]").count(),
            0,
            "No tenant rail before access",
          );
        await capture(phase);
        state.gates[phase].release();
      }
      await page.emulateMedia({ reducedMotion: "reduce" });
      const transcript = page.locator('[data-testid="timeline-user"]');
      await page.getByRole("button", { name: "Retry conversation", exact: true }).waitFor();
      assert.equal(
        await transcript.count(),
        0,
        "failed first history read must not show genesis fallback",
      );
      await capture("history-error");
      state.failHistory = false;
      state.emptyHistory = true;
      state.failStream = true;
      state.gates.history = gate();
      await page.getByRole("button", { name: "Retry conversation", exact: true }).click();
      await state.gates.history.entered;
      await page.locator("[data-page-loading]").waitFor();
      assert.equal(await transcript.count(), 0, "retry must remain pending until history succeeds");
      await capture("history-retry");
      state.gates.history.release();
      await transcript.getByText(state.session.initialMessage, { exact: true }).waitFor();
      // Let the real transient error notification settle before capturing the
      // recovered conversation and exercising the unrelated startup sequence.
      await page.locator("[data-sonner-toast]").waitFor({ state: "hidden" });
      await capture("empty-history-ready");
      assert.equal(await page.getByRole("button", { name: "Retry conversation" }).count(), 0);
      await page
        .getByRole("textbox", { name: /Message|Prompt|Ask anything/i })
        .first()
        .waitFor();
      await state.gates.streamError.entered;
      state.gates.streamError.release();
      await page.getByText(/Live event stream unavailable/).waitFor();
      assert.equal(await page.locator("[data-page-loading]").count(), 0);
      assert.equal(
        await transcript.getByText(state.session.initialMessage, { exact: true }).count(),
        1,
      );
      await page
        .getByRole("textbox", { name: /Message|Prompt|Ask anything/i })
        .first()
        .waitFor();
      await capture("post-open-stream-error");
      state.failStream = false;
      state.emptyHistory = false;
      if (width < 1024)
        await page.getByRole("button", { name: "Open navigation", exact: true }).click();
      await page.locator(`a[data-session-row="${otherSessionId}"]:visible`).click();
      await state.gates.other.entered;
      await page.locator("[data-page-loading]").waitFor();
      await capture("other-pending");
      state.gates.history = gate();
      await page.goBack();
      await state.gates.history.entered;
      await page.locator("[data-page-loading]").waitFor();
      assert.equal(
        await transcript.count(),
        0,
        "returning A through unloaded B must not reuse A's opening lifetime",
      );
      const returnedAnchor = await page.locator("[data-page-loading]").boundingBox();
      assert(returnedAnchor && anchor);
      assert(
        Math.abs(returnedAnchor.x - anchor.x) <= 1 && Math.abs(returnedAnchor.y - anchor.y) <= 1,
      );
      await capture("return-pending");
      state.gates.history.release();
      state.gates.other.release();
      await transcript.getByText(state.session.initialMessage, { exact: true }).waitFor();
      await page.locator("[data-sonner-toast]").waitFor({ state: "hidden" });
      await capture("ready");
      const input = page.getByRole("textbox", { name: /Message|Prompt|Ask anything/i }).first();
      await input.fill("Start this next step.");
      await input.press("Enter");
      await state.gates.send.entered;
      await transcript.getByText("Start this next step.", { exact: true }).waitFor();
      const startup = page.locator(".og-genie-loading");
      assert.equal(await startup.count(), 0, "pending Send has not been accepted yet");
      await capture("optimistic");
      state.gates.send.release();
      await page
        .locator('.og-genie-loading [role="status"]')
        .getByText("Preparing your task.", { exact: true })
        .waitFor();
      assert.equal(await startup.count(), 1, "accepted work has one startup indicator");
      assert.equal(await transcript.getByText("Start this next step.", { exact: true }).count(), 1);
      assert.equal(await page.getByRole("button", { name: /queued prompt/i }).count(), 0);
      assert.equal(await page.locator('[data-og-session-chrome-panel="queue"]').count(), 0);
      // The chat's header shows no status; the startup line above says it.
      assert.equal(await page.locator("header [data-status]").count(), 0);
      await state.gates.dispatchDetail.entered;
      assert.equal(
        await startup.getByText("A little longer than usual…", { exact: true }).count(),
        0,
      );
      await capture("delayed-detail");
      state.deferDetail = false;
      state.gates.dispatchDetail.release();
      await capture("starting");
      // A hard reconnect must recover durable admission without moving the bubble.
      await page.reload();
      await transcript.getByText("Start this next step.", { exact: true }).waitFor();
      await startup
        .getByRole("status")
        .getByText("Preparing your task.", { exact: true })
        .waitFor();
      assert.equal(await startup.count(), 1);
      await capture("reconnected");
      const acceptedAt = new Date(Date.now() - 65_000).toISOString();
      for (const event of state.events) {
        if (event.turnId === turnId) event.occurredAt = acceptedAt;
      }
      state.session.updatedAt = acceptedAt;
      await page.reload();
      await startup
        .getByRole("status")
        .getByText("Preparing your task. Taking longer than usual.", { exact: true })
        .waitFor();
      await startup.getByText("A little longer than usual…", { exact: true }).waitFor();
      await startup.getByRole("button", { name: "Behind the magic" }).click();
      await page.getByText("No agent turn is running yet.", { exact: true }).waitFor();
      await page
        .getByText("The start request was accepted; a worker has not started the turn yet.", {
          exact: true,
        })
        .waitFor();
      assert.equal(await transcript.getByText("Start this next step.", { exact: true }).count(), 1);
      await capture("stalled");
      state.session.dispatchWait = {
        state: "pending",
        attempts: 3,
        nextAttemptAt: new Date(Date.now() + 60_000).toISOString(),
        lastError: "Worker dispatch unavailable",
      };
      await page.reload();
      await startup
        .getByRole("status")
        .getByText("Unable to start yet.", { exact: true })
        .waitFor();
      await startup.getByRole("button", { name: "Behind the magic" }).click();
      await page.getByText("3 dispatch attempts.", { exact: true }).waitFor();
      await page.getByText(/Automatic start retry at/).waitFor();
      await page
        .getByText("Last recorded dispatch error: Worker dispatch unavailable", { exact: true })
        .waitFor();
      await capture("retry");
      Object.assign(state.session, { status: "waiting_capacity" });
      await page.reload();
      // The sidebar says what the chat is doing (a phone's is behind its
      // navigation); the calm header stays quiet.
      const sidebarSays = async (text: string) => {
        const phone = width < 1024;
        if (phone) await page.getByRole("button", { name: "Open navigation", exact: true }).click();
        const row = page.locator(`a[data-session-row="${sessionId}"]:visible`);
        await row.getByText(text, { exact: true }).waitFor();
        if (phone) {
          await page.keyboard.press("Escape");
          await row.waitFor({ state: "hidden" });
        }
      };
      await sidebarSays("Limit reached.");
      await transcript.getByText("Start this next step.", { exact: true }).waitFor();
      assert.equal(await page.locator("header [data-status]").count(), 0);
      assert.equal(await startup.count(), 0);
      assert.equal(await page.locator("[data-og-startup-dispatch-details]").count(), 0);
      await capture("capacity");
      Object.assign(state.session, { status: "running", activeTurnId: turnId });
      state.turns = [];
      await page.reload();
      await sidebarSays("Working.");
      assert.equal(await page.locator("header [data-status]").count(), 0);
      await transcript.getByText("Start this next step.", { exact: true }).waitFor();
      assert.equal(await page.locator("[data-og-startup-dispatch-details]").count(), 0);
      assert.equal(await page.getByText("Unable to start yet.", { exact: true }).count(), 0);
      await capture("running");
      state.turns = [
        {
          id: "55555555-5555-4555-8555-555555555555",
          sessionId,
          workspaceId,
          triggerEventId: crypto.randomUUID(),
          status: "queued",
          source: "user",
          position: 2,
          prompt: "A genuine follow-up behind running work",
          resources: [],
          tools: [],
          metadata: {},
          version: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ];
      await page.reload();
      await page.getByRole("button", { name: /1\squeued prompt/ }).waitFor();
      await page.getByRole("list", { name: "Queued prompts" }).waitFor();
      assert.equal(await startup.count(), 1, "a queued follow-up must not add another startup");
      await capture("genuine-queue");
      state.session.effectiveControl = { ...control, state: "paused", directState: "paused" };
      await page.reload();
      await page.getByRole("list", { name: "Queued prompts" }).waitFor();
      assert.equal(await startup.count(), 0);
      assert.equal(await page.locator("[data-og-startup-dispatch-details]").count(), 0);
      await capture("paused-queue");
      state.denyAccess = true;
      await page.reload();
      await page.getByRole("button", { name: "Retry", exact: true }).waitFor();
      assert.equal(await page.locator("[data-rail-scroll-viewport]").count(), 0);
      assert.equal(await transcript.count(), 0);
      await capture("access-error");
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      assert.deepEqual(errors, []);
      console.log(
        `Verified staged production refresh + optimistic/accepted/reconnect/stall/retry/capacity/running/genuine+paused-queue/access-error at ${width}px`,
      );
    } catch (error) {
      await capture("failure");
      throw new Error(
        `${width}px: ${JSON.stringify(errors)}\n${await page.locator("body").innerText()}`,
        { cause: error },
      );
    } finally {
      for (const deferred of Object.values(state.gates)) deferred.release();
      await context.close();
    }
  }, 90_000);

  for (const origin of ["existing", "created"] as const) {
    test(`production ${origin} latest-tail reload never resurrects genesis at ${width}px`, async () => {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      const state = fixtures();
      state.paginatedHistory = true;
      state.enableCreate = origin === "created";
      state.session.initialMessage = "Original first question must not reappear.";
      state.session.lastSequence = 5000;
      const history = Array.from({ length: 5000 }, (_, index) => ({
        id: crypto.randomUUID(),
        workspaceId,
        sessionId,
        turnId: crypto.randomUUID(),
        sequence: index + 1,
        type: "user.message",
        payload: {
          text: index === 0 ? state.session.initialMessage : `History question ${index + 1}`,
          resources: [],
        },
        occurredAt: state.session.createdAt,
      }));
      state.events = history;
      for (const name of ["config", "access", "detail", "create"] as const)
        state.gates[name].release();
      if (origin === "existing") state.gates.history.release();
      await installApi(page, state);
      const capture = (name: string) =>
        page.screenshot({ path: `${output}/${width}-${origin}-${name}.png` });
      const transcript = page.locator('[data-testid="timeline-user"]');
      const input = page.getByRole("textbox", { name: /Message|Prompt|Ask anything/i }).first();
      const assertRetained = async () => {
        assert.equal(
          await transcript.getByText(state.session.initialMessage, { exact: true }).count(),
          0,
        );
        assert.equal(await input.getAttribute("data-reload-probe"), "same-composer");
        assert(await input.isVisible());
      };
      try {
        if (origin === "created") {
          await page.goto(`${base}/workspaces/${workspaceId}/sessions`);
          const create = page
            .getByRole("textbox", { name: /Message|Prompt|Ask anything/i })
            .first();
          await create.fill(state.session.initialMessage);
          await create.press("Enter");
          await state.gates.create.entered;
          await state.gates.history.entered;
          await transcript.getByText(state.session.initialMessage, { exact: true }).waitFor();
          await capture("creation-pending");
          state.gates.history.release();
          await state.gates.stream.entered;
          assert.equal(
            await transcript.getByText(state.session.initialMessage, { exact: true }).count(),
            1,
          );
          await capture("creation-reconciled");
          state.events = [state.events[0]!, ...history.slice(1)];
          state.session.lastSequence = 5000;
          state.gates.stream.release();
          // Setup, not the claim under test: 5,000 live rows arrive in one burst
          // and lay out at once, which passes 30 s on a loaded machine.
          await transcript
            .getByText("History question 5000", { exact: true })
            .waitFor({ timeout: 90_000 });
        } else await page.goto(`${base}/workspaces/${workspaceId}/sessions/${sessionId}`);
        await transcript.getByText("History question 5000", { exact: true }).waitFor();
        // The first paint lands at the tip without mounting older turns.
        // The search/older-page paths below must still reach them.
        if (origin === "existing") {
          assert.equal(
            await transcript.getByText("History question 4900", { exact: true }).count(),
            0,
          );
        }
        if (origin === "created") {
          // Ctrl/Cmd+F opens Find at every width (phones keep the button in "…").
          await page.keyboard.press("Control+f");
          await page
            .getByRole("searchbox", { name: "Find in conversation", exact: true })
            .fill("History question 4000");
          await page.locator('[data-og-search-sequence="4000"]').first().waitFor();
          await page
            .getByRole("button", { name: "Close conversation search", exact: true })
            .click();
        }
        assert.equal(
          await transcript.getByText(state.session.initialMessage, { exact: true }).count(),
          0,
        );
        await input.evaluate((node) => node.setAttribute("data-reload-probe", "same-composer"));
        const scroller = page.locator("[data-og-timeline-scroller]");
        await scroller.hover();
        await page.mouse.wheel(0, -500);
        await scroller.evaluate((node) => {
          node.scrollTop = 0;
        });
        const oldest = page.getByRole("button", { name: "Jump to start", exact: true });
        await oldest.click();
        // "Jump to latest" already shows from the scroll up. Until the start
        // page has landed it only scrolls back down, without the read this test
        // is about to hold.
        await transcript.getByText(state.session.initialMessage, { exact: true }).waitFor();
        await page.getByRole("button", { name: "Jump to latest", exact: true }).waitFor();
        state.gates.history = gate();
        await page.getByRole("button", { name: "Jump to latest", exact: true }).click();
        await state.gates.history.entered;
        await page.locator("[data-page-loading]").waitFor();
        await assertRetained();
        await capture("latest-pending");
        state.failHistory = true;
        state.gates.history.release();
        await page.getByRole("button", { name: "Retry conversation", exact: true }).waitFor();
        await assertRetained();
        await capture("latest-failed");
        state.failHistory = false;
        state.gates.history = gate();
        await page.getByRole("button", { name: "Retry conversation", exact: true }).click();
        await state.gates.history.entered;
        await page.locator("[data-page-loading]").waitFor();
        await assertRetained();
        await capture("latest-retry");
        state.gates.history.release();
        await transcript.getByText("History question 5000", { exact: true }).waitFor();
        await assertRetained();
        await capture("latest-ready");
        if (origin === "created") {
          if (width < 1024)
            await page.getByRole("button", { name: "Open navigation", exact: true }).click();
          state.gates.other.release();
          await page.locator(`a[data-session-row="${otherSessionId}"]:visible`).click();
          await page.waitForURL(`**/sessions/${otherSessionId}`);
          state.gates.history = gate();
          await page.goBack();
          await state.gates.history.entered;
          // A chat seen before shows its kept view at once while the fresh
          // read lands: no loading page, and still never the first message.
          await transcript.getByText("History question 5000", { exact: true }).waitFor();
          assert.equal(await page.locator("[data-page-loading]").count(), 0);
          assert.equal(
            await transcript.getByText(state.session.initialMessage, { exact: true }).count(),
            0,
          );
          await capture("creation-return-pending");
          state.gates.history.release();
          await transcript.getByText("History question 5000", { exact: true }).waitFor();
          assert.equal(
            await transcript.getByText(state.session.initialMessage, { exact: true }).count(),
            0,
          );
        }
      } catch (error) {
        await capture("latest-failure");
        throw new Error(`${width}px latest reload: ${await page.locator("body").innerText()}`, {
          cause: error,
        });
      } finally {
        for (const deferred of Object.values(state.gates)) deferred.release();
        await context.close();
      }
    }, 180_000);
  }

  test(`Jump to start keeps its place and works while older messages load at ${width}px`, async () => {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      reducedMotion: "reduce",
      hasTouch: width === 390,
    });
    const page = await context.newPage();
    const state = fixtures();
    state.paginatedHistory = true;
    state.session.initialMessage = "The first question of a long chat.";
    state.session.lastSequence = 5000;
    state.events = Array.from({ length: 5000 }, (_, index) => ({
      id: crypto.randomUUID(),
      workspaceId,
      sessionId,
      turnId: crypto.randomUUID(),
      sequence: index + 1,
      type: "user.message",
      payload: {
        text: index === 0 ? state.session.initialMessage : `History question ${index + 1}`,
        resources: [],
      },
      occurredAt: state.session.createdAt,
    }));
    for (const deferred of Object.values(state.gates)) deferred.release();
    await installApi(page, state);
    const capture = (name: string) =>
      page.screenshot({ path: `${output}/${width}-jump-to-start-${name}.png` });
    const scroller = page.locator("[data-og-timeline-scroller]");
    const button = page.getByRole("button", { name: "Jump to start", exact: true });
    const first = page
      .locator('[data-testid="timeline-user"]')
      .getByText(state.session.initialMessage, { exact: true });
    // A person at the very top, with the older page that starts held back.
    const scrollToTop = async () => {
      state.gates.history = gate();
      await scroller.hover();
      await page.mouse.wheel(0, -500);
      await scroller.evaluate((node) => {
        node.scrollTop = 0;
      });
      await state.gates.history.entered;
      await page.getByText("Loading earlier activity…", { exact: true }).waitFor({
        state: "attached",
      });
      // The wheel's own easing can still be on its way: a place counts once the
      // scroll has rested at the top.
      await scroller.evaluate(async (node) => {
        for (let still = 0; still < 10; still += 1) {
          await new Promise(requestAnimationFrame);
          if (node.scrollTop !== 0) still = -1;
        }
      });
      const box = await button.boundingBox();
      assert.ok(box, "Jump to start stays while the older page loads");
      return box;
    };
    const olderLands = async () => {
      state.gates.history.release();
      await page.getByText("History question 4940", { exact: true }).waitFor({ state: "attached" });
      await page.evaluate(
        () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
      );
    };
    const assertSamePlace = async (before: { x: number; y: number }) => {
      const after = await button.boundingBox();
      assert.ok(after, "Jump to start stays when the older page lands");
      assert(
        Math.abs(after.x - before.x) <= 1 && Math.abs(after.y - before.y) <= 1,
        `Jump to start moved: ${JSON.stringify({ before, after })}`,
      );
    };
    const assertAtStart = async () => {
      await first.waitFor();
      await page.waitForFunction(
        () => document.querySelector("[data-og-timeline-scroller]")!.scrollTop === 0,
      );
    };
    const open = async () => {
      state.gates.history.release();
      await page.goto(`${base}/workspaces/${workspaceId}/sessions/${sessionId}`);
      await page.getByText("History question 5000", { exact: true }).waitFor();
    };
    try {
      // Pressed while the older page loads.
      await open();
      let box = await scrollToTop();
      await capture("loading");
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await page.getByText("Jumping to start…", { exact: true }).waitFor();
      state.gates.history.release();
      await assertAtStart();

      // The older page lands between pressing and letting go.
      await open();
      box = await scrollToTop();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await olderLands();
      await assertSamePlace(box);
      await page.mouse.up();
      await assertAtStart();

      // The older page has landed, and the reader hasn't moved since.
      await open();
      box = await scrollToTop();
      await olderLands();
      await assertSamePlace(box);
      await capture("landed");
      if (width === 390) await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      else await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await assertAtStart();

      // Reading on puts it back above the oldest row.
      await open();
      await scrollToTop();
      await olderLands();
      await scroller.hover();
      await page.mouse.wheel(0, 120);
      await page.waitForFunction(() => {
        const node = document.querySelector("[data-og-jump-to-start]");
        return !node || node.getBoundingClientRect().bottom < 0;
      });
      await capture("reading-on");
    } catch (error) {
      await capture("failure");
      throw error;
    } finally {
      for (const deferred of Object.values(state.gates)) deferred.release();
      await context.close();
    }
  }, 90_000);

  test(`production contextual prompt navigation ignores the saved queued row at ${width}px`, async () => {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    const state = fixtures();
    const queuedId = "55555555-5555-4555-8555-555555555555";
    const queuedEventId = crypto.randomUUID();
    const prompt = "Next queued question stays saved.";
    const queued = {
      id: queuedId,
      workspaceId,
      sessionId,
      triggerEventId: queuedEventId,
      status: "queued",
      source: "user",
      position: 1,
      prompt,
      resources: [],
      tools: [],
      annotations: [],
      metadata: {},
      version: 1,
      createdAt: state.session.createdAt,
      updatedAt: state.session.updatedAt,
    };
    state.paginatedHistory = true;
    state.turns = [queued];
    Object.assign(state.session, {
      status: "running",
      activeTurnId: turnId,
      queueVersion: 1,
      lastSequence: 4,
    });
    state.events.push(
      {
        id: crypto.randomUUID(),
        workspaceId,
        sessionId,
        turnId,
        sequence: 2,
        type: "agent.message.completed",
        payload: {
          text: Array.from(
            { length: 60 },
            (_, i) =>
              `Completed answer paragraph ${i + 1}. This is retained conversation history, not the next queued question.`,
          ).join("\n\n"),
        },
        occurredAt: state.session.createdAt,
      },
      {
        id: queuedEventId,
        workspaceId,
        sessionId,
        turnId: queuedId,
        sequence: 3,
        type: "user.message",
        payload: { text: prompt, resources: [], routing: "queued_for_execution" },
        occurredAt: state.session.createdAt,
      },
      {
        id: crypto.randomUUID(),
        workspaceId,
        sessionId,
        turnId: queuedId,
        sequence: 4,
        type: "turn.queued",
        payload: { triggerEventId: queuedEventId, turnId: queuedId },
        occurredAt: state.session.createdAt,
      },
    );
    for (const name of ["config", "access", "detail", "history", "other"] as const)
      state.gates[name].release();
    await installApi(page, state);
    const queueWrites: string[] = [];
    let questionAssetRequested = false;
    let globalQuestionLookups = 0;
    let composerMenuRequested = false;
    const menuLoad = gate();
    await controlIdlePreloads(page);
    await page.route(`**/${composerMenuAsset}`, async (route) => {
      composerMenuRequested = true;
      await menuLoad.wait();
      await route.continue();
    });
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === `/${questionAsset}`) questionAssetRequested = true;
      const url = new URL(request.url());
      if (
        url.pathname.endsWith("/events") &&
        url.searchParams.get("includeTypes")?.split(",").includes("user.message")
      )
        globalQuestionLookups++;
      if (
        request.method() !== "GET" &&
        /\/(queue|turns)(\/|$)/.test(new URL(request.url()).pathname)
      )
        queueWrites.push(`${request.method()} ${request.url()}`);
    });
    const capture = (name: string) => page.screenshot({ path: `${output}/${width}-${name}.png` });
    const latest = page.getByRole("button", { name: "Back to your message", exact: true });
    const row = page.locator(`[data-queue-turn-id="${queuedId}"]`);
    const collapseQueue = async () => {
      if (await page.locator('[data-og-session-chrome-panel="queue"]').count())
        await page.getByRole("button", { name: /1\squeued prompt/ }).click();
    };
    const assertNotFocused = async () => {
      assert.equal(
        await page.evaluate(
          (id) => document.activeElement?.closest(`[data-queue-turn-id="${id}"]`) !== null,
          queuedId,
        ),
        false,
      );
    };
    try {
      await page.goto(`${base}/workspaces/${workspaceId}/sessions/${sessionId}`);
      await page.getByRole("button", { name: /1\squeued prompt/ }).waitFor();
      await collapseQueue();
      await latest.waitFor();
      assert.equal(
        composerMenuRequested,
        false,
        "optional composer menu must wait for idle or interaction",
      );
      const composerActions = page.getByRole("button", {
        name: "More composer actions",
        exact: true,
      });
      await page.evaluate(() => window.dispatchEvent(new Event("test:run-idle-preloads")));
      await menuLoad.entered;
      assert.equal(await composerActions.getAttribute("aria-expanded"), "false");
      assert.equal(await latest.isVisible(), true, "idle preload must not replace the chat");
      await composerActions.click();
      const loading = page.getByRole("status", { name: "Loading composer actions", exact: true });
      await loading.waitFor();
      assert.equal(await loading.locator(':scope > [aria-hidden="true"]').count(), 4);
      assert.equal(await loading.innerText(), "", "the cold menu uses skeletons, not loading copy");
      await capture("composer-menu-loading");
      menuLoad.release();
      await page.getByRole("menuitem", { name: "Connectors", exact: true }).waitFor();
      await capture("composer-menu-ready");
      await page.getByRole("menuitem", { name: "Repositories", exact: true }).click();
      await page.getByRole("menuitem", { name: "Back", exact: true }).click();
      await page.getByRole("menuitem", { name: "Connectors", exact: true }).waitFor();
      await page.keyboard.press("Escape");
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("aria-label") === "More composer actions",
      );
      assert.equal(questionAssetRequested, false, "optional navigation must not load with chat");
      await capture("contextual-older-answer");
      await latest.click();
      await page.waitForFunction(
        (text) =>
          document.activeElement?.hasAttribute("data-og-prompt") === true &&
          document.activeElement.textContent?.includes(text),
        state.session.initialMessage,
      );
      assert.equal(
        questionAssetRequested,
        false,
        "contextual navigation never loads the global resolver",
      );
      assert.equal(
        globalQuestionLookups,
        0,
        "contextual navigation never queries a global destination",
      );
      const destination = await page.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>("[data-og-timeline-scroller]")!;
        return {
          top:
            document.activeElement!.getBoundingClientRect().top -
            scroller.getBoundingClientRect().top,
          following: scroller.dataset.ogBottomFollow,
        };
      });
      assert.ok(Math.abs(destination.top - 12) <= 2);
      assert.equal(destination.following, "false");
      assert.equal(
        await page
          .locator('[data-testid="timeline-user"]')
          .getByText(prompt, { exact: true })
          .count(),
        0,
      );
      await latest.waitFor({ state: "hidden" });
      await capture("contextual-prompt-destination");
      await assertNotFocused();
      assert.equal(await page.locator('[data-og-session-chrome-panel="queue"]').count(), 0);
      // The separate live-bottom action still works and does not consume queue state.
      await page.locator("[data-og-jump-to-latest]").click();
      await page.waitForFunction(
        () =>
          document
            .querySelector("[data-og-timeline-scroller]")
            ?.getAttribute("data-og-bottom-follow") === "true",
      );
      await latest.waitFor();
      await latest.click();
      await assertNotFocused();
      assert.equal(questionAssetRequested, false);
      assert.equal(globalQuestionLookups, 0);
      if (width < 1024)
        await page.getByRole("button", { name: "Open navigation", exact: true }).click();
      await page.locator(`a[data-session-row="${otherSessionId}"]:visible`).click();
      await page
        .getByRole("textbox", { name: /Message|Prompt|Ask anything/i })
        .first()
        .waitFor();
      await assertNotFocused();
      assert.equal(await row.count(), 0);
      assert.equal(await page.locator('[data-og-session-chrome-panel="queue"]').count(), 0);
      await capture("queued-question-session-switch");
      assert.deepEqual(queueWrites, []);
      assert.equal(state.turns[0]?.id, queuedId, "navigation must not consume the saved prompt");
    } catch (error) {
      await capture("queued-question-failure");
      throw new Error(`${width}px queued question: ${await page.locator("body").innerText()}`, {
        cause: error,
      });
    } finally {
      menuLoad.release();
      for (const deferred of Object.values(state.gates)) deferred.release();
      await context.close();
    }
  }, 90_000);

  test(`production composer menu failure after deployment recovery preserves chat at ${width}px`, async () => {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    await controlIdlePreloads(page);
    const state = fixtures();
    for (const name of ["config", "access", "detail", "history"] as const)
      state.gates[name].release();
    await installApi(page, state);
    await page.route(`**/${composerMenuAsset}`, (route) => route.abort("failed"));
    try {
      await page.goto(`${base}/workspaces/${workspaceId}/sessions/${sessionId}`);
      const input = page.getByRole("textbox", { name: /Message|Prompt|Ask anything/i }).first();
      await input.waitFor();
      // Preserve the app's existing one-time stale-chunk reload; exercise the
      // local fallback when that recovery has already been attempted.
      await Promise.all([
        page.waitForEvent("load"),
        page.getByRole("button", { name: "More composer actions", exact: true }).click(),
      ]);
      await input.waitFor();
      await input.fill("Draft survives optional menu failure");
      await page.getByRole("button", { name: "More composer actions", exact: true }).click();
      await page
        .getByRole("alert")
        .filter({ hasText: "Composer actions could not be loaded." })
        .waitFor();
      assert.equal(await page.getByRole("button", { name: "Reload", exact: true }).count(), 1);
      await page.screenshot({ path: `${output}/${width}-composer-menu-load-error.png` });
      await page.keyboard.press("Escape");
      assert.equal(await input.inputValue(), "Draft survives optional menu failure");
      await input.fill("Still editable");
      assert.equal(await input.inputValue(), "Still editable");
    } finally {
      for (const deferred of Object.values(state.gates)) deferred.release();
      await context.close();
    }
  }, 30_000);

  test(`production Files failure after deployment recovery preserves chat at ${width}px`, async () => {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    const state = fixtures();
    for (const name of ["config", "access", "detail", "history"] as const)
      state.gates[name].release();
    await installApi(page, state);
    const first = gate();
    const second = gate();
    let requests = 0;
    await page.route(`**/${workspaceFilesAsset}`, async (route) => {
      await (++requests === 1 ? first : second).wait();
      await route.abort("failed");
    });
    const input = page.getByRole("textbox", { name: /Message|Prompt|Ask anything/i }).first();
    const openFiles = async () => {
      const open = page.getByRole("button", { name: "Open workspace", exact: true });
      if (await open.isVisible()) await open.click();
      await openDockTab(page, "Files");
    };
    const showChat = async () => {
      // A phone restores the dock as an overlay; close it before editing chat.
      // Its inert/aria-hidden primary pane is deliberately absent from role queries.
      if (width < 1024) await hideWorkspace(page);
      await input.waitFor();
    };
    try {
      await page.goto(`${base}/workspaces/${workspaceId}/sessions/${sessionId}`);
      await input.waitFor();
      await openFiles();
      await first.entered;
      // A stale deployment still gets the app's existing one guarded reload.
      const reloaded = page.waitForEvent("load");
      first.release();
      await reloaded;
      await showChat();
      await input.fill("Draft survives optional Files failure");
      const originalInput = await input.elementHandle();
      await openFiles();
      await second.entered;
      await page.getByText("Opening Files", { exact: true }).waitFor();
      second.release();
      await page.getByRole("alert").filter({ hasText: "Files could not be loaded." }).waitFor();
      assert.equal(await originalInput!.evaluate((node) => node.isConnected), true);
      assert.equal(await page.getByRole("button", { name: "Reload", exact: true }).count(), 1);
      for (const theme of ["dark", "light"] as const) {
        await page.evaluate(
          (value) => document.documentElement.setAttribute("data-og-theme", value),
          theme,
        );
        await page.screenshot({ path: `${output}/${width}-files-load-error-${theme}.png` });
      }
      await hideWorkspace(page);
      assert.equal(await input.inputValue(), "Draft survives optional Files failure");
      await input.fill("Still editable after Files failed");
      assert.equal(await input.inputValue(), "Still editable after Files failed");
      await openFiles();
      await page.getByRole("alert").filter({ hasText: "Files could not be loaded." }).waitFor();
      assert.equal(requests, 2, "reopening keeps the failure local without a request loop");
      await page.unroute(`**/${workspaceFilesAsset}`);
      await Promise.all([
        page.waitForEvent("load"),
        page.getByRole("button", { name: "Reload", exact: true }).click(),
      ]);
      await showChat();
      await openFiles();
      await page
        .getByRole("tabpanel", { name: "Files", exact: true })
        .getByText("Files unavailable", { exact: true })
        .waitFor();
      assert.equal(
        await page.getByRole("alert").filter({ hasText: "Files could not be loaded." }).count(),
        0,
      );
    } catch (error) {
      await page.screenshot({ path: `${output}/${width}-files-load-error-failure.png` });
      throw new Error(`${width}px Files failure: ${await page.locator("body").innerText()}`, {
        cause: error,
      });
    } finally {
      first.release();
      second.release();
      await context.close();
    }
  }, 45_000);
}

for (const cause of ["reconnect", "sleep"] as const) {
  test(`production chat ${cause === "sleep" ? "waking from a sleep" : "reconnecting"} shows the newest messages without replaying the backlog`, async () => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    const state = fixtures();
    state.paginatedHistory = true;
    const message = (sequence: number) => ({
      id: crypto.randomUUID(),
      workspaceId,
      sessionId,
      turnId: crypto.randomUUID(),
      sequence,
      type: "user.message",
      payload: { text: `History question ${sequence}`, resources: [] },
      occurredAt: state.session.createdAt,
    });
    state.events = Array.from({ length: 40 }, (_, index) => message(index + 1));
    state.session.lastSequence = 40;
    // "reconnect": every response ends, so the SDK keeps reconnecting by
    // itself. "sleep": the connection never answers, as after a laptop sleep,
    // and only the page noticing the wake can restore it.
    state.holdStreams = cause === "sleep";
    for (const name of ["config", "access", "detail", "history", "stream"] as const)
      state.gates[name].release();
    await installApi(page, state);
    const transcript = page.locator('[data-testid="timeline-user"]');
    const waitForStreamAfter = async (sequence: number) => {
      const deadline = Date.now() + 20_000;
      while (!state.streamRequests.some((request) => request.after >= sequence)) {
        if (Date.now() > deadline)
          throw new Error(`No stream after ${sequence}: ${JSON.stringify(state.streamRequests)}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    try {
      if (cause === "sleep") await page.clock.install();
      await page.goto(`${base}/workspaces/${workspaceId}/sessions/${sessionId}`);
      await transcript.getByText("History question 40", { exact: true }).waitFor();
      await waitForStreamAfter(40);
      // "reconnect": hold the chat on its next open connection, so the
      // messages arrive between connections rather than between a
      // reconnect's head check and its stream request (which would hand that
      // request the whole backlog as if it had been live for it).
      const park = cause === "reconnect" ? (state.parkStream = gate()) : undefined;
      if (park) await park.entered;
      const before = state.streamRequests.length;
      // 3,000 messages arrive while the chat is away: far more than the
      // conversation catch-up appends, so the newest window loads instead.
      state.events.push(...Array.from({ length: 3_000 }, (_, index) => message(41 + index)));
      state.session.lastSequence = 3_040;
      // The held connection ends normally; the SDK reconnects by itself.
      state.parkStream = undefined;
      park?.release();
      if (cause === "sleep") await page.clock.fastForward(5 * 60_000);
      await transcript.getByText("History question 3040", { exact: true }).waitFor();
      await waitForStreamAfter(3_040);
      const rejoined = state.streamRequests.slice(before);
      assert(
        rejoined.every((request) => request.replayed <= 16),
        `The stream replayed the backlog: ${JSON.stringify(rejoined)}`,
      );
      assert.equal(
        await transcript.getByText("History question 41", { exact: true }).count(),
        0,
        "The chat shows the newest window, not the missed backlog",
      );
      await page.screenshot({ path: `${output}/stream-rejoin-${cause}.png` });
    } finally {
      state.parkStream?.release();
      state.streamHold.release();
      for (const deferred of Object.values(state.gates)) deferred.release();
      await context.close();
    }
  }, 90_000);
}

test("a mounted tab refreshes a changed deployment while retaining its URL, draft and browser", async () => {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  const state = fixtures();
  state.deploymentRevision = bundleRevision;
  for (const pendingGate of Object.values(state.gates)) pendingGate.release();
  const browserId = "77777777-7777-4777-8777-777777777777";
  const retainedBrowser: BrowserSession = {
    id: browserId,
    accountId,
    workspaceId,
    name: "Retained browser",
    lifecycle: "active",
    placement: { kind: "sandbox_group", sandboxGroupId: sessionId },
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
      semanticObservation: false,
      screenshots: false,
      liveFrames: false,
      humanInput: false,
      tabs: true,
      downloads: false,
      uploads: false,
      clipboard: false,
      permissions: false,
      diagnostics: false,
      rawCdp: false,
      linkedComputer: false,
      privateCheckpoint: false,
      identityPublication: false,
      parallelTargets: true,
    },
    associations: [
      {
        sessionId,
        turnId: null,
        attemptId: null,
        relationship: "using",
        actorSubjectId: "fixture",
        lastUsedAt: state.session.updatedAt,
      },
    ],
    createdBySubjectId: "fixture",
    createdAt: state.session.createdAt,
    lastUsedAt: state.session.updatedAt,
    failureCode: null,
  };
  let browserReads = 0;
  const pin = gate();
  const lifecycleWrites: string[] = [];
  let documents = 0;
  page.on("request", (request) => {
    if (
      request.isNavigationRequest() &&
      request.resourceType() === "document" &&
      request.frame() === page.mainFrame()
    )
      documents++;
  });
  await installApi(page, state);
  await page.route(
    `${base}/v1/workspaces/${workspaceId}/sessions/${sessionId}/pin`,
    async (route) => {
      await pin.wait();
      return route.fulfill({
        contentType: "application/json",
        headers: { "x-opengeni-api-contract": OPENGENI_API_CONTRACT_REVISION },
        body: JSON.stringify({
          ...state.session,
          pinned: true,
          pinVersion: 1,
          pinnedAt: state.session.updatedAt,
        }),
      });
    },
  );
  await page.route(`${base}/v1/workspaces/${workspaceId}/browser-sessions**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    let payload: unknown;
    if (path.endsWith("/heartbeat") && request.method() === "POST") {
      payload = { browserSessionId: browserId, controllerGeneration: "controller-1", alive: true };
    } else if (request.method() !== "GET") {
      lifecycleWrites.push(path);
      return route.fulfill({ status: 500, body: "Unexpected browser lifecycle write" });
    } else if (path.endsWith("/browser-sessions")) {
      browserReads++;
      payload = { revision: 1, sessions: [retainedBrowser] };
    } else if (path.endsWith(`/${browserId}`)) payload = retainedBrowser;
    else if (path.endsWith("/targets"))
      payload = { browserSessionId: browserId, activeTargetId: null, targets: [] };
    else return route.fallback();
    return route.fulfill({
      contentType: "application/json",
      headers: { "x-opengeni-api-contract": OPENGENI_API_CONTRACT_REVISION },
      body: JSON.stringify(payload),
    });
  });
  try {
    await page.clock.install();
    const url = `${base}/workspaces/${workspaceId}/sessions/${sessionId}`;
    await page.goto(url);
    const input = page.getByRole("textbox", { name: "Message the agent" });
    await input.waitFor();
    await page.getByRole("button", { name: "Open workspace", exact: true }).click();
    await openDockTab(page, "Browser");
    await page.getByText("Retained browser", { exact: true }).first().waitFor();
    assert.equal(documents, 1);
    assert(browserReads > 0);
    await input.fill("Keep this unsent draft.");
    state.deploymentRevision = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const beforeCheck = state.configReads;
    const configResponse = page.waitForResponse((response) =>
      response.url().endsWith("/v1/config/client"),
    );
    await page.clock.fastForward(60_001);
    await configResponse;
    assert(state.configReads > beforeCheck);
    assert.equal(documents, 1, "A deployment check must leave an unsent draft mounted");
    assert.equal(await input.inputValue(), "Keep this unsent draft.");
    assert.equal(
      await page.evaluate(
        (revision) => sessionStorage.getItem(`opengeni.reloadForRevision:${revision}`),
        state.deploymentRevision,
      ),
      null,
      "Deferring for a draft must not consume the reload loop guard",
    );
    await page.screenshot({ path: `${output}/deployment-refresh-draft-protected.png` });
    await input.fill("");
    await page.clock.runFor(1_000);
    await page
      .locator("header")
      .getByRole("button", { name: "More session actions", exact: true })
      .click();
    await page.getByRole("menuitem", { name: "Pin", exact: true }).click();
    await pin.entered;
    const duringPin = page.waitForResponse((response) =>
      response.url().endsWith("/v1/config/client"),
    );
    await page.clock.fastForward(60_001);
    await duringPin;
    await page.clock.runFor(1_000);
    assert.equal(documents, 1, "A deployment check must leave an active mutation running");
    assert.equal(
      await page.evaluate(
        (revision) => sessionStorage.getItem(`opengeni.reloadForRevision:${revision}`),
        state.deploymentRevision,
      ),
      null,
    );
    const pinned = page.waitForResponse((response) => response.url().endsWith(`/${sessionId}/pin`));
    pin.release();
    await pinned;
    await page.clock.runFor(1_000);
    const navigation = page.waitForNavigation({ waitUntil: "domcontentloaded" });
    await page.clock.fastForward(60_001);
    await navigation;
    await page.getByText("Retained browser", { exact: true }).first().waitFor();
    assert.equal(page.url(), url);
    assert.equal(documents, 2);
    assert(browserReads > 1, "Reload rehydrates the same owned browser");
    assert.equal(retainedBrowser.id, browserId);
    assert.equal(retainedBrowser.controller?.controllerGeneration, "controller-1");
    assert.deepEqual(lifecycleWrites, []);
    await page.clock.fastForward(120_001);
    assert.equal(documents, 2, "The existing revision guard prevents repeated reloads");
  } finally {
    pin.release();
    await context.close();
  }
}, 45_000);

for (const [mismatch, width] of [
  ["header", 1280],
  ["config", 1280],
  ["header", 390],
] as const) {
  test(`contract ${mismatch} notice preserves controls and drafts at ${width}px`, async () => {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    const state = fixtures();
    for (const pendingGate of Object.values(state.gates)) pendingGate.release();
    let documents = 0;
    page.on("request", (request) => {
      if (
        request.isNavigationRequest() &&
        request.resourceType() === "document" &&
        request.frame() === page.mainFrame()
      )
        documents++;
    });
    await installApi(page, state);
    const pin = gate();
    const pinWrites: boolean[] = [];
    await page.route(
      `${base}/v1/workspaces/${workspaceId}/sessions/${sessionId}/pin`,
      async (route) => {
        const request = route.request().postDataJSON() as { pinned: boolean };
        pinWrites.push(request.pinned);
        await pin.wait();
        Object.assign(state.session, {
          pinned: request.pinned,
          pinVersion: pinWrites.length,
          pinnedAt: request.pinned ? state.session.updatedAt : null,
        });
        return route.fulfill({
          contentType: "application/json",
          headers: { "x-opengeni-api-contract": OPENGENI_API_CONTRACT_REVISION },
          body: JSON.stringify(state.session),
        });
      },
    );
    try {
      await page.clock.install();
      const url = `${base}/workspaces/${workspaceId}/sessions/${sessionId}`;
      await page.goto(url);
      const input = page.getByRole("textbox", { name: "Message the agent" });
      await input.waitFor();
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
      await input.fill("Preserve the existing draft.");
      const contract = "synthetic-contract-next";
      const setContract = (revision: string) => {
        if (mismatch === "header") state.configContractHeader = revision;
        else state.configContractRevision = revision;
      };
      const key = `opengeni.reloadForApiContract:${contract}`;
      const reloadNotice =
        mismatch === "header"
          ? page.locator("#opengeni-api-update-notice")
          : page.getByText("Opengeni updated — reloading…", { exact: true });
      const check = async () => {
        const checked = page.waitForResponse(
          (response) =>
            response.url().endsWith("/v1/config/client") &&
            response.request().headers()["content-type"] === "application/json",
        );
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await (await checked).finished();
      };
      // Returning also reconciles the stock provider. It must not bypass the
      // console's guard with an independent unconditional reload.
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await page.clock.runFor(2_001);
      setContract(contract);
      const returned = page.waitForResponse(
        (response) =>
          response.url().endsWith("/v1/config/client") &&
          response.request().headers()["content-type"] === "application/json",
      );
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "visible",
        });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await (await returned).finished();
      assert.equal(
        await page.evaluate((storageKey) => sessionStorage.getItem(storageKey), key),
        null,
        "The stock provider must leave the contract guard unconsumed while a draft is active",
      );
      await page.clock.runFor(151);
      assert.equal(documents, 1, "A contract update must preserve an existing draft");
      assert.equal(await input.count(), 1, "The stock provider must keep the draft mounted");
      assert.equal(await input.inputValue(), "Preserve the existing draft.");
      const notice = page.locator("#opengeni-api-update-notice");
      await notice.waitFor();
      const noticeBounds = await notice.boundingBox();
      const headerBounds = await page.locator("header").boundingBox();
      const inputBounds = await input.boundingBox();
      assert(noticeBounds && headerBounds && inputBounds);
      assert(
        noticeBounds.y + noticeBounds.height <= headerBounds.y,
        "The update notice must reserve space above the header controls",
      );
      assert(
        inputBounds.y >= headerBounds.y + headerBounds.height &&
          inputBounds.y + inputBounds.height <= 900,
        "The notice must leave the composer within the viewport",
      );
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        true,
        "The notice must not introduce horizontal overflow",
      );
      await page.screenshot({
        path: `${output}/contract-${mismatch}-${width}-notice-controls.png`,
      });
      // Pin lives in the header's "…" menu at every width.
      const moreButton = page
        .locator("header")
        .getByRole("button", { name: "More session actions", exact: true });
      await moreButton.click();
      await page.getByRole("menuitem", { name: "Pin", exact: true }).click();
      await pin.entered;
      assert.deepEqual(pinWrites, [true], "A real pointer click must reach the save exactly once");
      await input.fill("");
      await page.clock.runFor(1_000);
      await check();
      await page.clock.runFor(151);
      assert.equal(documents, 1, "A contract update must leave a save running");
      assert.equal(
        await page.evaluate((storageKey) => sessionStorage.getItem(storageKey), key),
        null,
      );
      await input.fill("Preserve while the save settles.");
      const pinned = page.waitForResponse((response) =>
        response.url().endsWith(`/${sessionId}/pin`),
      );
      pin.release();
      await pinned;
      await page.clock.runFor(1_000);
      const unpinButton = page.getByRole("menuitem", { name: "Unpin", exact: true });
      await moreButton.focus();
      await moreButton.press("Enter");
      await unpinButton.waitFor();
      await unpinButton.focus();
      const unpinned = page.waitForResponse((response) =>
        response.url().endsWith(`/${sessionId}/pin`),
      );
      await unpinButton.press("Enter");
      await unpinned;
      assert.deepEqual(pinWrites, [true, false], "Keyboard activation must reach the second save");
      assert.equal(await input.inputValue(), "Preserve while the save settles.");
      assert.equal(documents, 1, "The notice and both saves must leave the draft mounted");
      setContract(OPENGENI_API_CONTRACT_REVISION);
      await page.clock.runFor(1_000);
      await input.fill("");
      await page.clock.runFor(1_000);
      setContract(contract);
      await check();
      await reloadNotice.waitFor();
      await page.clock.runFor(149);
      await input.fill("Draft started during the update notice.");
      await page.clock.runFor(2);
      assert.equal(documents, 1, "The delayed reload must recheck foreground work");
      assert.equal(await input.inputValue(), "Draft started during the update notice.");
      assert.equal(
        await page.evaluate((storageKey) => sessionStorage.getItem(storageKey), key),
        null,
      );
      await page.screenshot({
        path: `${output}/contract-${mismatch}-${width}-draft-protected.png`,
      });
      setContract(OPENGENI_API_CONTRACT_REVISION);
      await page.clock.runFor(1_000);
      await input.fill("");
      await page.clock.runFor(1_000);
      setContract(contract);
      await check();
      await reloadNotice.waitFor();
      await page.clock.runFor(149);
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await page.clock.runFor(2);
      assert.equal(documents, 1, "The delayed reload must leave a hidden tab alone");
      assert.equal(
        await page.evaluate((storageKey) => sessionStorage.getItem(storageKey), key),
        null,
      );
      const available = page.waitForResponse(
        (response) =>
          response.url().endsWith("/v1/config/client") &&
          response.request().headers()["content-type"] === "application/json",
      );
      // Resume ordinary browser time for the successful reload; only the
      // foreground-work races above need a precisely paused clock.
      await page.clock.resume();
      const navigation = page.waitForNavigation({ waitUntil: "domcontentloaded" });
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "visible",
        });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await (await available).finished();
      await navigation;
      assert.equal(page.url(), url);
      assert.equal(documents, 2);
      assert.equal(
        await page.evaluate((storageKey) => sessionStorage.getItem(storageKey), key),
        OPENGENI_API_CONTRACT_REVISION,
      );
      await page.clock.runFor(1_000);
      assert.equal(documents, 2, "The contract guard still prevents repeated reloads");
    } finally {
      pin.release();
      await context.close();
    }
  }, 45_000);
}

// Review the shipped chat surface against exact saved facts, including on a cold reload.
for (const width of [390, 1440]) {
  test(`production account tool choices ${width}px`, async () => {
    const { CapabilityCatalogItem } = await import("@opengeni/contracts");
    const { default: AxeBuilder } = await import("@axe-core/playwright");
    const context = await browser.newContext({
      viewport: { width, height: 950 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage(),
      state = fixtures();
    Object.values(state.gates).forEach((value) => value.release());
    await installApi(page, state);
    const capabilityId = "mcp:synthetic-mail";
    const item = CapabilityCatalogItem.parse({
      id: capabilityId,
      kind: "mcp",
      source: "manual",
      name: "Example Mail",
      category: "communication",
      description: "Manage synthetic messages.",
      enabled: true,
      runtime: { available: true },
      mcpUrl: "https://mail.example.test/mcp",
      authKind: "none",
      actions: ["configure", "inspect"],
    });
    await page.route(`${base}/v1/workspaces/${workspaceId}/capabilities`, (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ items: [item], installations: [] }),
      }),
    );
    const accounts = [
      { connectionId: "account-a", label: "First · first@example.test", scope: "personal" },
      { connectionId: "account-b", label: "Second · second@example.test", scope: "personal" },
    ];
    let permission = "ask",
      revision = "initial",
      conflict = true;
    const writes: Record<string, unknown>[] = [];
    const reads: string[] = [];
    const clientErrors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") clientErrors.push(message.text());
    });
    page.on("pageerror", (error) => clientErrors.push(error.message));
    await page.route(
      `${base}/v1/workspaces/${workspaceId}/capabilities/*/tool-permissions*`,
      async (route) => {
        if (route.request().method() === "PATCH") {
          const input = route.request().postDataJSON();
          writes.push(input);
          if (conflict) {
            conflict = false;
            revision = "changed-elsewhere";
            return route.fulfill({
              status: 409,
              contentType: "application/json",
              body: JSON.stringify({ message: "Tool permissions changed. Reload before saving." }),
            });
          }
          permission = input.permission ?? "ask";
          revision = "saved";
          return route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({ updated: true }),
          });
        }
        const connectionId =
          new URL(route.request().url()).searchParams.get("connectionId") ??
          accounts[0]!.connectionId;
        reads.push(connectionId);
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({
            connectionId,
            serverId: "synthetic-mail",
            defaultPermission: null,
            revision,
            accountLabel: accounts.find((a) => a.connectionId === connectionId)!.label,
            accounts,
            tools: [
              {
                name: "organize",
                title: "Organize messages",
                group: "write",
                permission,
                inherited: false,
                approvalRequired: true,
                source: "tool",
                conditional: revision === "initial",
                actionPermissions:
                  revision === "initial" ? [{ actionName: "trash", permission: "block" }] : [],
                resetReason: revision !== "saved" ? "operation_changed" : undefined,
              },
            ],
            discoveryError: null,
            canManage: true,
            appliesTo: "next_attempt",
          }),
        });
      },
    );
    try {
      await page.goto(
        `${base}/workspaces/${workspaceId}/plugins?open=${encodeURIComponent(`item:${capabilityId}`)}`,
      );
      const permissions = page.getByRole("region", { name: "Tool permissions" });
      await permissions.getByRole("combobox", { name: "Account for tool permissions" }).waitFor();
      assert.ok((await permissions.innerText()).includes("Some actions changed"));
      assert.ok(
        (
          await permissions
            .getByRole("combobox", { name: "Tools that make changes permission" })
            .innerText()
        ).includes("Mixed"),
      );
      await permissions.getByRole("combobox", { name: "Account for tool permissions" }).click();
      await page.getByRole("option", { name: "Second · second@example.test" }).click();
      await page.waitForFunction(() =>
        document
          .querySelector('[aria-label="Account for tool permissions"]')
          ?.textContent?.includes("Second"),
      );
      await permissions.getByRole("button", { name: "Tools that make changes" }).click();
      const choice = permissions.getByRole("combobox", {
        name: "Permission for Organize messages",
        exact: true,
      });
      await choice.click();
      await page.getByRole("option", { name: "Allow", exact: false }).click();
      await permissions.getByText(/Couldn't save tool permissions/).waitFor();
      assert.equal(writes.length, 1);
      assert.equal(writes[0]!.connectionId, "account-b");
      assert.equal(writes[0]!.expectedRevision, "initial");
      await permissions.getByRole("button", { name: "Retry" }).click();
      await choice.waitFor();
      await choice.click();
      await page.getByRole("option", { name: "Allow", exact: false }).click();
      await permissions.getByText("Permissions saved.", { exact: true }).waitFor();
      assert.equal(writes[1]!.expectedRevision, "changed-elsewhere");
      await choice.click();
      await page.getByRole("option", { name: "Use default", exact: true }).click();
      await permissions.getByText("Permissions saved.", { exact: true }).waitFor();
      assert.equal(writes[2]!.permission, null);
      if (width === 390) await page.evaluate(() => document.documentElement.classList.add("dark"));
      const scan = await new AxeBuilder({ page })
        .include('[aria-label="Tool permissions"]')
        .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
        .analyze();
      assert.deepEqual(
        scan.violations.filter((v) => v.impact === "serious" || v.impact === "critical"),
        [],
      );
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
        ),
        true,
      );
      for (const choiceControl of await permissions.getByRole("combobox").all()) {
        const bounds = await choiceControl.boundingBox();
        assert.ok(
          bounds && bounds.x >= 0 && bounds.x + bounds.width <= width - 16,
          "Permission choices remain inside the page padding",
        );
      }
      await page.screenshot({ path: `${output}/permissions-${width}.png`, fullPage: true });
    } catch (error) {
      await page.screenshot({ path: `${output}/permissions-failure-${width}.png`, fullPage: true });
      await Bun.write(
        `${output}/permissions-failure-${width}.json`,
        JSON.stringify({
          reads,
          writes,
          clientErrors,
          text: await page.locator("body").innerText(),
        }),
      );
      throw error;
    } finally {
      await context.close();
    }
  }, 90_000);
}

for (const theme of ["light", "dark"] as const) {
  for (const width of [390, 768, 1440]) {
    test(`production tool review ${width}px ${theme}`, async () => {
      const { toolReviewAction, toolReviewFields, toolReviewDetails } =
        await import("@opengeni/contracts");
      const { default: AxeBuilder } = await import("@axe-core/playwright");
      const context = await browser.newContext({
        viewport: { width, height: 950 },
        colorScheme: theme,
        reducedMotion: "reduce",
        hasTouch: width === 390,
      });
      const page = await context.newPage();
      const state = fixtures();
      const approvalId = "synthetic-mail-action";
      const args = {
        messageIds: Array.from({ length: 600 }, (_, i) => `synthetic-${i + 1}`),
        addLabelIds: ["TRASH", "ExampleLabel"],
        removeLabelIds: ["INBOX"],
      };
      const hints = { kind: "gmail" as const, accountLabel: "Mail · mailbox@example.test" };
      let decisions = 0;
      const review = {
        version: 1 as const,
        id: approvalId,
        actionDigest: "b".repeat(64),
        revision: "1",
        status: "pending" as const,
        ...toolReviewAction("batch_modify_messages", args, hints),
        ...toolReviewFields(args, hints),
        accountLabel: hints.accountLabel,
        reason: "Your permission setting for this action is Ask.",
        createdAt: state.session.createdAt,
        updatedAt: state.session.updatedAt,
        availableActions: ["approve", "reject"],
        detailsAvailable: true,
      };
      state.session.status = "requires_action";
      state.session.activeTurnId = turnId;
      for (const [type, payload] of [
        ["turn.started", {}],
        [
          "agent.toolCall.created",
          { id: approvalId, name: "mcp_example__batch_modify_messages", arguments: args },
        ],
        [
          "session.requiresAction",
          {
            approvals: [
              { id: approvalId, name: "mcp_example__batch_modify_messages", arguments: args },
            ],
          },
        ],
      ] as const)
        state.events.push({
          id: crypto.randomUUID(),
          workspaceId,
          sessionId,
          turnId,
          sequence: state.events.length + 1,
          type,
          payload,
          occurredAt: state.session.createdAt,
        });
      state.session.lastSequence = state.events.length;
      Object.values(state.gates).forEach((value) => value.release());
      await installApi(page, state);
      await page.route(
        `${base}/v1/workspaces/${workspaceId}/sessions/${sessionId}/tool-reviews/**`,
        async (route) => {
          const url = new URL(route.request().url());
          await route.fulfill({
            contentType: "application/json",
            body: JSON.stringify(
              url.pathname.endsWith("/details")
                ? {
                    version: 1,
                    id: approvalId,
                    actionDigest: review.actionDigest,
                    ...toolReviewDetails(
                      args,
                      hints,
                      url.searchParams.get("path") ?? "",
                      Number(url.searchParams.get("offset") ?? 0),
                    ),
                  }
                : review,
            ),
          });
        },
      );
      await page.route(
        `${base}/v1/workspaces/${workspaceId}/sessions/${sessionId}/events`,
        async (route) => {
          if (route.request().method() !== "POST") return route.fallback();
          const input = route.request().postDataJSON();
          assert.equal(input.type, "user.approvalDecision");
          assert.equal(input.payload.approvalId, approvalId);
          decisions++;
          const event = {
            ...input,
            id: crypto.randomUUID(),
            workspaceId,
            sessionId,
            turnId,
            sequence: state.events.length + 1,
            occurredAt: new Date().toISOString(),
          };
          state.events.push(event);
          state.session.lastSequence = state.events.length;
          review.availableActions = [];
          Object.assign(review, {
            status: input.payload.decision === "approve" ? "approved" : "rejected",
            revision: "2",
          });
          await route.fulfill({ contentType: "application/json", body: JSON.stringify(event) });
        },
      );
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      try {
        await page.goto(`${base}/workspaces/${workspaceId}/sessions/${sessionId}`);
        await page.evaluate(
          (value) => document.documentElement.classList.toggle("dark", value === "dark"),
          theme,
        );
        const surface = page.locator("[data-og-approval-surface]");
        await surface.getByRole("heading", { name: "Move 600 messages to Trash" }).waitFor();
        const verifyForcedColorsFocus = async (selector: string) => {
          await page.emulateMedia({ forcedColors: "active" });
          const heading = page.locator(selector).getByRole("heading");
          await heading.focus();
          assert.deepEqual(
            await heading.evaluate((element) => {
              const style = getComputedStyle(element);
              return { style: style.outlineStyle, width: style.outlineWidth };
            }),
            { style: "solid", width: "2px" },
          );
          await page.emulateMedia({ forcedColors: "none" });
        };
        await verifyForcedColorsFocus("[data-og-approval-surface]");
        assert.ok((await surface.innerText()).includes("ExampleLabel"));
        assert.ok((await surface.innerText()).includes(hints.accountLabel));
        assert.equal(await surface.locator("pre").count(), 0);
        const scan = async (selector: string) => {
          const report = await new AxeBuilder({ page })
            .include(selector)
            .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
            .analyze();
          assert.deepEqual(
            report.violations.filter(
              (item) => item.impact === "serious" || item.impact === "critical",
            ),
            [],
          );
          assert.equal(
            await page.evaluate(
              () =>
                document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
            ),
            true,
          );
        };
        await scan("[data-og-approval-surface]");
        await page.screenshot({ path: `${output}/review-${width}-${theme}.png`, fullPage: true });
        const open = surface.getByRole("button", { name: "View all 600 messages" });
        await open.focus();
        await page.keyboard.press("Enter");
        const details = page.locator("[data-og-review-details]");
        await details.getByText("synthetic-25", { exact: true }).waitFor();
        await verifyForcedColorsFocus("[data-og-review-details]");
        assert.equal(await details.getByText("synthetic-26", { exact: true }).count(), 0);
        await details.getByRole("button", { name: "Next", exact: true }).click();
        await details.getByText("synthetic-50", { exact: true }).waitFor();
        await scan("[data-og-review-details]");
        await details.getByRole("button", { name: "Back to review" }).click();
        await surface.waitFor();
        // The surface restores focus to the opener in the next animation frame,
        // so wait for it instead of reading focus in the same frame as the render.
        assert.equal(
          await open.evaluate(
            (element) =>
              new Promise<boolean>((resolve) => {
                const deadline = performance.now() + 5_000;
                const check = () => {
                  if (element === document.activeElement) resolve(true);
                  else if (performance.now() > deadline) resolve(false);
                  else requestAnimationFrame(check);
                };
                check();
              }),
          ),
          true,
        );
        if (width === 768) {
          await page.evaluate(() => {
            document.documentElement.style.zoom = "2";
          });
          await scan("[data-og-approval-surface]");
        }
        await surface.getByRole("button", { name: "Move to Trash", exact: true }).click();
        await surface.waitFor({ state: "hidden" });
        assert.equal(decisions, 1);
        assert.deepEqual(errors, []);
        await page.reload();
        await page.locator('[data-testid="session-timeline"]').waitFor();
        assert.equal(await page.locator("[data-og-approval-surface]").count(), 0);
        assert.equal(decisions, 1);
      } finally {
        await context.close();
      }
    }, 120_000);
  }
}

for (const surface of ["new chat", "existing chat"] as const) {
  test(`someone who may only read sees up front that they can't send: ${surface}`, async () => {
    const context = await browser.newContext({
      viewport: { width: 1024, height: 800 },
      serviceWorkers: "block",
    });
    try {
      const page = await context.newPage();
      const state = fixtures();
      state.accountPermissions = [];
      state.workspacePermissions = ["sessions:read"];
      state.enableCreate = true;
      state.created = surface === "existing chat";
      for (const pending of Object.values(state.gates)) pending.release();
      await installApi(page, state);
      const writes: string[] = [];
      page.on("request", (request) => {
        if (/draft|\/sessions$/.test(request.url()) && request.method() !== "GET")
          writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
      });
      await page.goto(
        `${base}/workspaces/${workspaceId}/sessions${surface === "existing chat" ? `/${sessionId}` : ""}`,
      );
      const line = page.getByText("You can't send messages here. Ask a workspace admin.");
      await line.waitFor();
      const box = page.locator("textarea:not([aria-hidden])");
      assert.equal(await box.isDisabled(), true);
      assert.equal(await line.count(), 1);
      assert.deepEqual(writes, []);

      // An admin lets them in: coming back to the page is enough.
      state.workspacePermissions = ["sessions:read", "sessions:create", "sessions:control"];
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await line.waitFor({ state: "detached" });
      await page.locator("textarea:not([aria-hidden]):enabled").waitFor();
    } finally {
      await context.close();
    }
  }, 60_000);
}

test("a new chat the server refuses explains why once", async () => {
  const context = await browser.newContext({
    viewport: { width: 1024, height: 800 },
    serviceWorkers: "block",
  });
  try {
    const page = await context.newPage();
    const state = fixtures();
    state.enableCreate = true;
    for (const pending of Object.values(state.gates)) pending.release();
    await installApi(page, state);
    // Access was taken away after the page read it.
    let refused = 0;
    await page.route(/\/(new-session-draft|sessions)(\?|$)/, async (route) => {
      if (route.request().method() === "GET") return await route.fallback();
      if (/\/sessions$/.test(new URL(route.request().url()).pathname)) refused += 1;
      const message = "Missing permission: sessions:create";
      await route.fulfill({
        status: 403,
        contentType: "application/json",
        headers: { "x-opengeni-api-contract": OPENGENI_API_CONTRACT_REVISION },
        body: JSON.stringify({ message, error: message }),
      });
    });
    await page.goto(`${base}/workspaces/${workspaceId}/sessions`);
    const box = page.locator("textarea:not([aria-hidden]):enabled");
    await box.fill("Draft the plan");
    const line = page.getByText(/don.t have permission|can.t send messages here/i);
    await line.first().waitFor();
    // Let the refused draft save settle, then send.
    await page.waitForTimeout(1_000);
    await box.press("Enter");
    await page.waitForTimeout(1_500);
    assert.ok(refused <= 1);
    assert.equal(await line.count(), 1);
  } finally {
    await context.close();
  }
}, 60_000);
