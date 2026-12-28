import type {
  AuthRun,
  BrowserClipboard,
  BrowserDownload,
  BrowserIdentity,
  BrowserRevision,
  BrowserSession,
  BrowserTarget,
  ClientConfig,
  ComposerDraft,
  ComputerSession,
  ComputerTarget,
  CreateSessionRequest,
  InteractionIntervention,
  NetworkRoute,
  SaveComposerDraftRequest,
  ScheduledTask,
  SendMessageInput,
  Session,
  SessionControlResponse,
  SessionEvent,
  SessionGoal,
  SessionHumanInputRequest,
  SessionLineageResponse,
  SessionListResponse,
  SessionQueueMutationResponse,
  SessionQueueSnapshot,
  SessionStatus,
  SessionTurn,
  SiteAuthConnection,
  SteerMessageResult,
  StreamSessionEventsOptions,
  SubmitComposerDraftRequest,
  SubmitComposerDraftResponse,
  SubmitHumanInputResponseRequest,
  UpdateSessionGoalRequest,
  UpdateSessionMcpApprovalPolicyRequest,
  UpdateSessionMcpApprovalPolicyResponse,
  UpdateSessionPinRequest,
  UpdateSessionRequest,
  WorkspaceRealtimeModelCatalogResponse,
} from "@opengeni/sdk";
import {
  CLIENT_CONFIG,
  DEMO_BROWSER_IDENTITY_ID,
  DEMO_BROWSER_SESSION_ID,
  DEMO_COMPUTER_SCREEN_ID,
  DEMO_COMPUTER_SESSION_ID,
  DEMO_HUMAN_INPUT_REQUEST_ID,
  FLEET,
  MANAGER_SESSION_ID,
  SCHEDULED_TASKS,
  WORKER_SESSION_ID,
  WORKSPACE_ID,
  demoUuid,
  fabricateBrowserClipboard,
  fabricateBrowserDownload,
  fabricateBrowserIdentity,
  fabricateBrowserSession,
  fabricateBrowserTarget,
  fabricateComputerSession,
  fabricateComputerTarget,
  fabricateGoal,
  fabricateHumanInputRequest,
  fabricateTurn,
} from "./fixtures";
import { SessionBus, runOpsChannelScript, streamText } from "./ops-channel";

/** Chats: messages, the queue, drafts, goals and questions for the person. @internal */
export class DemoSessions {
  private buses = new Map<string, SessionBus>();
  private queueVersions = new Map<string, number>();
  private pausedSessions = new Set<string>();
  private drafts = new Map<string, ComposerDraft>();
  private scripted = false;
  private managerScript: Promise<void> | null = null;
  private responseQueues = new Map<string, Promise<void>>();
  protected networkRouteRevision = 1;
  protected networkRoutes = new Map<string, NetworkRoute>();
  protected siteAuthRevision = 1;
  protected siteAuthConnections = new Map<string, SiteAuthConnection>();
  protected authRuns = new Map<string, AuthRun>();
  protected interventions = new Map<string, InteractionIntervention>();
  private humanInputRequests = new Map<string, SessionHumanInputRequest>([
    [DEMO_HUMAN_INPUT_REQUEST_ID, fabricateHumanInputRequest()],
  ]);
  protected browserRevision = 1;
  protected browserIdentities = new Map<string, BrowserIdentity>([
    [DEMO_BROWSER_IDENTITY_ID, fabricateBrowserIdentity()],
  ]);
  protected browserIdentityRevisions = new Map<string, BrowserRevision[]>([
    [DEMO_BROWSER_IDENTITY_ID, []],
  ]);
  protected browserSessions = new Map<string, BrowserSession>([
    [DEMO_BROWSER_SESSION_ID, fabricateBrowserSession(MANAGER_SESSION_ID)],
  ]);
  protected browserTargets = new Map<string, BrowserTarget[]>([
    [DEMO_BROWSER_SESSION_ID, [fabricateBrowserTarget(DEMO_BROWSER_SESSION_ID)]],
  ]);
  protected browserViewports = new Map<string, { width: number; height: number }>();
  protected browserDownloads = new Map<string, BrowserDownload[]>([
    [DEMO_BROWSER_SESSION_ID, [fabricateBrowserDownload(DEMO_BROWSER_SESSION_ID)]],
  ]);
  protected browserClipboards = new Map<string, BrowserClipboard>([
    [DEMO_BROWSER_SESSION_ID, fabricateBrowserClipboard(DEMO_BROWSER_SESSION_ID)],
  ]);
  protected computerRevision = 1;
  protected computerSessions = new Map<string, ComputerSession>([
    [DEMO_COMPUTER_SESSION_ID, fabricateComputerSession(MANAGER_SESSION_ID)],
  ]);
  protected computerTargets = new Map<string, ComputerTarget[]>([
    [
      DEMO_COMPUTER_SESSION_ID,
      [
        fabricateComputerTarget(DEMO_COMPUTER_SESSION_ID),
        fabricateComputerTarget(DEMO_COMPUTER_SESSION_ID, {
          id: DEMO_COMPUTER_SCREEN_ID,
          targetGeneration: "demo-screen-1",
          kind: "screen",
          applicationId: null,
          processId: null,
          title: "Agent desktop",
          bounds: { x: 0, y: 0, width: 1_280, height: 720 },
          focused: false,
        }),
      ],
    ],
  ]);

  bus(sessionId: string): SessionBus {
    let bus = this.buses.get(sessionId);
    if (!bus) {
      bus = new SessionBus(sessionId);
      this.buses.set(sessionId, bus);
    }
    return bus;
  }

  async getClientConfig(): Promise<ClientConfig> {
    return CLIENT_CONFIG;
  }

  async getWorkspaceModelCatalog(_workspaceId: string) {
    return {
      models: (CLIENT_CONFIG.models ?? []).map((model) => ({
        ...model,
        credentialReadiness: {
          status: "ready" as const,
          reason: null,
          basis: "configuration" as const,
          checkedAt: null,
        },
        policyAllowed: true,
        availability: {
          status: "available" as const,
          selectable: true,
          reason: null,
          checkedAt: null,
        },
      })),
    };
  }

  async getWorkspaceRealtimeModelCatalog(
    _workspaceId: string,
  ): Promise<WorkspaceRealtimeModelCatalogResponse> {
    return {
      models: [
        {
          id: "opengeni-gateway/openai/gpt-realtime-2.1",
          label: "GPT Realtime 2.1",
          provider: "OpenGeni",
          description: "Best overall voice intelligence",
          available: true,
          unavailableReason: null,
          recommended: true,
        },
        {
          id: "gpt-live-1-boulder-alpha",
          label: "Codex Live",
          provider: "Connected Codex",
          description: "Deep session integration",
          available: true,
          unavailableReason: null,
          recommended: false,
        },
        {
          id: "workspace-gateway/openai/gpt-realtime-mini",
          label: "GPT Realtime Mini",
          provider: "Your Gateway",
          description: "Faster, lighter live voice",
          available: true,
          unavailableReason: null,
          recommended: false,
        },
        {
          id: "workspace-elevenlabs/eleven_realtime_v1_max",
          label: "Eleven Realtime v1 max",
          provider: "Your ElevenLabs",
          description: "Reasons before replying; best at handing off work",
          available: true,
          unavailableReason: null,
          recommended: false,
          languages: ["de", "en", "es", "fr", "no", "pt", "pt-br", "sv"],
        },
      ],
    };
  }

  async createSession(
    _workspaceId: string,
    request: CreateSessionRequest,
  ): Promise<Session & { initialTurnId: string | null }> {
    const sessionId = request.requestedSessionId ?? demoUuid();
    const bus = this.bus(sessionId);
    bus.setStatus("idle");
    return {
      ...this.fabricateSession(sessionId, "idle", "Realtime-first demo session"),
      createIdempotencyKey: request.idempotencyKey ?? null,
      initialTurnId: null,
    };
  }

  async getSession(_workspaceId: string, sessionId: string): Promise<Session> {
    return this.fabricateSession(
      sessionId,
      this.bus(sessionId).status,
      "Ops channel — manager session",
    );
  }

  async getSessionConfiguration(workspaceId: string, sessionId: string): Promise<Session> {
    const session = await this.getSession(workspaceId, sessionId);
    return { ...session, instructions: session.instructions ?? null, skills: session.skills ?? [] };
  }

  async getSessionLineage(
    _workspaceId: string,
    sessionId: string,
  ): Promise<SessionLineageResponse> {
    const children =
      sessionId === MANAGER_SESSION_ID
        ? [
            {
              session: this.fabricateSession(WORKER_SESSION_ID, "running", "Worker session"),
              children: [],
            },
          ]
        : [];
    return { ancestors: [], children, truncated: false };
  }

  async updateSession(
    _workspaceId: string,
    sessionId: string,
    request: UpdateSessionRequest,
  ): Promise<Session> {
    const session = this.fabricateSession(
      sessionId,
      this.bus(sessionId).status,
      "Ops channel — manager session",
    );
    return {
      ...session,
      ...(request.title !== undefined
        ? { title: request.title, titleSource: "user" as const }
        : {}),
      ...(request.description !== undefined ? { description: request.description || null } : {}),
      ...(request.avatar !== undefined ? { avatar: request.avatar } : {}),
    };
  }

  async updateSessionMcpApprovalPolicy(
    _workspaceId: string,
    _sessionId: string,
    serverId: string,
    request: UpdateSessionMcpApprovalPolicyRequest,
  ): Promise<UpdateSessionMcpApprovalPolicyResponse> {
    return {
      server: {
        id: serverId,
        name: serverId,
        url: "https://tools.example.test/mcp",
        headerNames: [],
        credentialVersion: 1,
        requireApproval: request.requireApproval,
        connectionRef: null,
      },
      effectiveFrom: "next_attempt",
    };
  }

  async updateSessionPin(
    _workspaceId: string,
    sessionId: string,
    request: UpdateSessionPinRequest,
  ): Promise<Session> {
    const session = this.fabricateSession(
      sessionId,
      this.bus(sessionId).status,
      "Ops channel — manager session",
    );
    return {
      ...session,
      pinned: request.pinned,
      pinnedAt: request.pinned ? new Date().toISOString() : null,
      pinVersion: request.pinned ? Math.max(1, (session.pinVersion ?? 0) + 1) : 0,
    };
  }

  async listSessions(): Promise<Session[]> {
    return FLEET.map((spec) =>
      this.fabricateSession(spec.id, spec.status, spec.title, spec.agoMinutes),
    );
  }

  async listSessionPage(): Promise<SessionListResponse> {
    return {
      pinned: [],
      pinnedTruncated: false,
      sessions: FLEET.map((spec) =>
        this.fabricateSession(spec.id, spec.status, spec.title, spec.agoMinutes),
      ),
      nextCursor: null,
    };
  }

  async listEvents(
    _workspaceId: string,
    sessionId: string,
    options: { after?: number; before?: number; limit?: number } = {},
  ): Promise<SessionEvent[]> {
    const after = options.after ?? 0;
    const limit = options.limit ?? 500;
    let events = this.bus(sessionId).events.filter((event) => event.sequence > after);
    if (options.before !== undefined) {
      const before = options.before;
      events = events.filter((event) => event.sequence < before);
      return events.slice(-limit);
    }
    return events.slice(0, limit);
  }

  async listScheduledTasks(): Promise<ScheduledTask[]> {
    return SCHEDULED_TASKS;
  }

  async sendMessage(
    _workspaceId: string,
    sessionId: string,
    message: string | { text: string },
  ): Promise<SessionEvent> {
    const bus = this.bus(sessionId);
    const text = typeof message === "string" ? message : message.text;
    // The managed API accepts the message and clears the matching durable
    // composer draft atomically. Mirror that ordering before publishing the
    // user.message invalidation so a reconciliation read cannot resurrect the
    // just-submitted text and leave the Send action enabled.
    const currentDraft = await this.getComposerDraft(_workspaceId, sessionId);
    this.drafts.set(sessionId, {
      ...currentDraft,
      revision: currentDraft.revision + 1,
      text: "",
      resources: [],
      annotations: [],
      sourceTurnId: null,
      sourceTurnVersion: null,
      updatedAt: new Date().toISOString(),
    });
    const event = bus.append("user.message", { text });
    this.queueResponse(bus, text);
    return event;
  }

  async pauseSession(_workspaceId: string, sessionId: string): Promise<SessionControlResponse> {
    const bus = this.bus(sessionId);
    bus.append("session.control.paused", {});
    this.pausedSessions.add(sessionId);
    return this.controlResponse(sessionId, "pause");
  }

  async resumeSession(_workspaceId: string, sessionId: string): Promise<SessionControlResponse> {
    const bus = this.bus(sessionId);
    bus.append("session.control.resumed", {});
    bus.setStatus("idle");
    this.pausedSessions.delete(sessionId);
    return this.controlResponse(sessionId, "resume");
  }

  streamEvents(
    _workspaceId: string,
    sessionId: string,
    options: StreamSessionEventsOptions = {},
  ): AsyncGenerator<SessionEvent, void, void> {
    options.onStateChange?.("connecting");
    const bus = this.bus(sessionId);
    if (sessionId === MANAGER_SESSION_ID && !this.scripted) {
      this.scripted = true;
      const script = runOpsChannelScript(bus);
      this.managerScript = script;
      void script.then(
        () => {
          if (this.managerScript === script) this.managerScript = null;
        },
        () => {
          if (this.managerScript === script) this.managerScript = null;
        },
      );
    }
    options.onStateChange?.("live");
    return bus.stream(options.after ?? 0, options.signal);
  }

  // --- Turn queue (in-memory, drives the queue UI in the demo) ---------------

  private turns = new Map<string, SessionTurn[]>();

  private sessionTurns(sessionId: string): SessionTurn[] {
    let turns = this.turns.get(sessionId);
    if (!turns) {
      turns = [
        fabricateTurn(sessionId, 1, "Summarize the staging rollout status for the changelog"),
        fabricateTurn(sessionId, 2, "Open a PR bumping the api service base image"),
      ];
      this.turns.set(sessionId, turns);
    }
    return turns;
  }

  async listTurns(_workspaceId: string, sessionId: string): Promise<SessionTurn[]> {
    return [...this.sessionTurns(sessionId)];
  }

  async getQueue(_workspaceId: string, sessionId: string): Promise<SessionQueueSnapshot> {
    return this.queueSnapshot(sessionId);
  }

  async deleteQueueItem(
    _workspaceId: string,
    sessionId: string,
    turnId: string,
  ): Promise<SessionQueueMutationResponse> {
    const turns = this.sessionTurns(sessionId);
    const turn = turns.find(
      (candidate) => candidate.id === turnId && candidate.status === "queued",
    );
    if (!turn) throw new Error(`queued turn not found: ${turnId}`);
    turn.status = "cancelled";
    turn.version += 1;
    this.bus(sessionId).append("turn.cancelled", { turnId }, turnId);
    return this.queueMutation(sessionId);
  }

  async moveQueueItem(
    _workspaceId: string,
    sessionId: string,
    turnId: string,
    request: { beforeTurnId: string | null },
  ): Promise<SessionQueueMutationResponse> {
    const turns = this.sessionTurns(sessionId).filter((turn) => turn.status === "queued");
    const moving = turns.find((turn) => turn.id === turnId);
    if (!moving) throw new Error("queued turn not found");
    const ordered = turns.filter((turn) => turn.id !== turnId);
    const index =
      request.beforeTurnId === null
        ? ordered.length
        : ordered.findIndex((turn) => turn.id === request.beforeTurnId);
    ordered.splice(Math.max(0, index), 0, moving);
    ordered.forEach((turn, position) => (turn.position = position + 1));
    this.turns.set(sessionId, ordered);
    return this.queueMutation(sessionId, "queue.move", turnId);
  }

  async editQueueItem(
    _workspaceId: string,
    sessionId: string,
    turnId: string,
  ): Promise<SessionQueueMutationResponse> {
    const turn = this.sessionTurns(sessionId).find((candidate) => candidate.id === turnId);
    if (!turn) throw new Error("queued turn not found");
    turn.status = "withdrawn_for_edit";
    const draft: ComposerDraft = {
      revision: 1,
      text: turn.prompt,
      resources: turn.resources,
      model: turn.model,
      reasoningEffort: turn.reasoningEffort,
      latencyMode: "standard",
      sourceTurnId: turn.id,
      sourceTurnVersion: turn.version,
      updatedAt: new Date().toISOString(),
    };
    this.drafts.set(sessionId, draft);
    return { ...this.queueMutation(sessionId, "queue.edit", turnId), draft };
  }

  async steerQueueItem(
    _workspaceId: string,
    sessionId: string,
    turnId: string,
  ): Promise<SessionQueueMutationResponse> {
    const turns = this.sessionTurns(sessionId);
    const index = turns.findIndex((turn) => turn.id === turnId);
    if (index < 0) throw new Error("queued turn not found");
    const [turn] = turns.splice(index, 1);
    turns.unshift(turn!);
    turns.forEach((candidate, position) => (candidate.position = position + 1));
    this.pausedSessions.delete(sessionId);
    return this.queueMutation(sessionId, "queue.steer", turnId);
  }

  async getComposerDraft(_workspaceId: string, sessionId: string): Promise<ComposerDraft> {
    return (
      this.drafts.get(sessionId) ?? {
        revision: 0,
        text: "",
        resources: [],
        model: "gpt-5.2",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sourceTurnId: null,
        sourceTurnVersion: null,
        updatedAt: null,
      }
    );
  }

  async saveComposerDraft(
    _workspaceId: string,
    sessionId: string,
    request: SaveComposerDraftRequest,
  ): Promise<ComposerDraft> {
    const current = await this.getComposerDraft(_workspaceId, sessionId);
    const { expectedRevision: _revision, ...content } = request;
    const draft: ComposerDraft = {
      ...content,
      // Like the API: a save without a policy keeps the current settings.
      model: request.model ?? current.model,
      reasoningEffort: request.reasoningEffort ?? current.reasoningEffort,
      latencyMode: request.latencyMode ?? current.latencyMode,
      revision: current.revision + 1,
      sourceTurnId: null,
      sourceTurnVersion: null,
      updatedAt: new Date().toISOString(),
    };
    this.drafts.set(sessionId, draft);
    return draft;
  }

  async submitComposerDraft(
    workspaceId: string,
    sessionId: string,
    request: SubmitComposerDraftRequest,
  ): Promise<SubmitComposerDraftResponse> {
    const current = await this.getComposerDraft(workspaceId, sessionId);
    if (current.revision !== request.expectedDraftRevision) {
      throw new Error("Composer draft changed");
    }
    const message: SendMessageInput = {
      text: request.text,
      annotations: request.annotations ?? [],
      resources: request.resources,
      model: request.model,
      reasoningEffort: request.reasoningEffort,
      latencyMode: request.latencyMode,
      clientEventId: request.clientEventId,
      expectedDraftRevision: request.expectedDraftRevision,
      ...(request.controlEtag ? { controlEtag: request.controlEtag } : {}),
      ...(request.modelContext ? { modelContext: request.modelContext } : {}),
      ...(request.mcpCredentialUpdates
        ? { mcpCredentialUpdates: request.mcpCredentialUpdates }
        : {}),
    };
    const result =
      request.delivery === "steer"
        ? await this.steerMessage(workspaceId, sessionId, message)
        : await (async () => {
            const accepted = await this.sendMessage(workspaceId, sessionId, message);
            const turn = fabricateTurn(sessionId, 1, request.text);
            turn.triggerEventId = accepted.id;
            return {
              accepted,
              turn,
              receipt: this.receipt("prompt.submit", turn.id),
              routing: "accepted_for_execution" as const,
              interruptionCount: 0,
              replay: false,
            };
          })();
    return {
      ...result,
      draft: await this.getComposerDraft(workspaceId, sessionId),
    };
  }

  async setWorkspaceInferenceState() {
    return {
      receipt: this.receipt("workspace.control", null),
      state: "active" as const,
      revision: 1,
      interruptionCount: 0,
      wakeCount: 0,
    };
  }

  private queueSnapshot(sessionId: string): SessionQueueSnapshot {
    return {
      version: this.queueVersions.get(sessionId) ?? 0,
      effectiveControl: this.effectiveControl(sessionId),
      activePersonalConnections: [],
      stoppingPreviousAttempt: false,
      items: this.sessionTurns(sessionId).filter((turn) => turn.status === "queued"),
      pendingInputs: [],
      pendingInputAttachment: null,
    };
  }

  private queueMutation(
    sessionId: string,
    action = "queue.delete",
    turnId: string | null = null,
  ): SessionQueueMutationResponse {
    this.queueVersions.set(sessionId, (this.queueVersions.get(sessionId) ?? 0) + 1);
    return {
      receipt: this.receipt(action, turnId),
      snapshot: this.queueSnapshot(sessionId),
    };
  }

  private receipt(action: string, turnId: string | null) {
    return {
      id: demoUuid(),
      action,
      operationKey: demoUuid(),
      targetSessionId: MANAGER_SESSION_ID,
      targetTurnId: turnId,
      appliedControlRevision: 1,
      appliedQueueVersion: 1,
      appliedTurnVersion: 1,
      appliedDraftRevision: null,
      createdAt: new Date().toISOString(),
    };
  }

  private effectiveControl(sessionId: string) {
    const paused = this.pausedSessions.has(sessionId);
    return {
      state: paused ? ("paused" as const) : ("active" as const),
      controlVersion: paused ? 1 : 0,
      controlEtag: `demo-${sessionId}-${paused}`,
      directState: paused ? ("paused" as const) : ("active" as const),
      primaryBlocker: paused
        ? {
            kind: "session" as const,
            sessionId,
            displayName: "Paused here",
            actor: "demo operator",
            reason: null,
            changedAt: new Date().toISOString(),
            revision: 1,
          }
        : null,
      additionalBlockerCount: 0,
      blockers: paused
        ? [
            {
              kind: "session" as const,
              sessionId,
              displayName: "Paused here",
              actor: "demo operator",
              reason: null,
              changedAt: new Date().toISOString(),
              revision: 1,
            },
          ]
        : [],
      resumeOptions: paused
        ? [
            {
              scope: "selected" as const,
              targetId: sessionId,
              selectedStateAfter: "active" as const,
              impactCopy: "This workstream can run.",
            },
          ]
        : [],
      override: null,
      settlement: null,
    };
  }

  private controlResponse(sessionId: string, action: string): SessionControlResponse {
    return {
      receipt: this.receipt(`session.${action}`, null),
      effectiveControl: this.effectiveControl(sessionId),
      interruptionCount: 0,
      wakeCount: 0,
      cancelledSessionCount: 0,
      cancelledTurnCount: 0,
    };
  }

  async steerMessage(
    workspaceId: string,
    sessionId: string,
    message: string | SendMessageInput,
  ): Promise<SteerMessageResult> {
    const accepted = await this.sendMessage(workspaceId, sessionId, message);
    const prompt = typeof message === "string" ? message : message.text;
    const turns = this.sessionTurns(sessionId);
    for (const queued of turns) {
      if (queued.status === "queued") queued.position += 1;
    }
    const turn = fabricateTurn(sessionId, 1, prompt);
    turn.triggerEventId = accepted.id;
    turns.unshift(turn);
    return {
      accepted,
      turn: { ...turn },
      receipt: this.receipt("prompt.submit", turn.id),
      routing: "accepted_for_steering",
      interruptionCount: 0,
      replay: false,
    };
  }

  // --- Goal -------------------------------------------------------------------

  private goals = new Map<string, SessionGoal>();

  async getGoal(_workspaceId: string, sessionId: string): Promise<SessionGoal> {
    let goal = this.goals.get(sessionId);
    if (!goal) {
      goal = fabricateGoal(sessionId);
      this.goals.set(sessionId, goal);
    }
    return { ...goal };
  }

  async updateGoal(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionGoalRequest,
  ): Promise<SessionGoal> {
    const goal = await this.getGoal(workspaceId, sessionId);
    if ("status" in request) {
      goal.status = request.status;
      goal.rationale = request.rationale ?? goal.rationale;
      goal.pausedReason = request.status === "paused" ? "api" : null;
    } else {
      goal.status = "active";
      goal.text = request.text;
      goal.successCriteria = request.successCriteria ?? goal.successCriteria;
      goal.mutationPolicy = request.mutationPolicy ?? goal.mutationPolicy;
      goal.objectiveRevision += 1;
      goal.rationale = null;
      goal.pausedReason = null;
    }
    goal.updatedAt = new Date().toISOString();
    this.goals.set(sessionId, goal);
    this.bus(sessionId).append(
      "status" in request
        ? request.status === "paused"
          ? "goal.paused"
          : "goal.resumed"
        : "goal.updated",
      { goalId: goal.id },
    );
    return { ...goal };
  }

  async deleteGoal(_workspaceId: string, sessionId: string): Promise<void> {
    const goal = this.goals.get(sessionId);
    this.goals.delete(sessionId);
    if (goal) {
      this.bus(sessionId).append("goal.cleared", { goalId: goal.id });
    }
  }

  async clearSessionContext(_workspaceId: string, sessionId: string): Promise<void> {
    this.bus(sessionId).append("session.context.cleared", { clearedBy: "api" });
  }

  async compactSessionContext(
    _workspaceId: string,
    sessionId: string,
  ): Promise<{ status: "completed" | "noop"; message: string }> {
    this.bus(sessionId).append("session.context.compaction.started", {
      trigger: "operator",
      estimatedTokensBefore: 120_000,
    });
    this.bus(sessionId).append("session.context.compacted", {
      trigger: "operator",
      estimatedTokensBefore: 120_000,
      estimatedTokensAfter: 24_000,
    });
    return { status: "completed", message: "Context compacted." };
  }

  async sendApprovalDecision(
    _workspaceId: string,
    sessionId: string,
    decision: {
      approvalId: string;
      decision: "approve" | "reject";
      message?: string;
    },
  ): Promise<SessionEvent> {
    return this.bus(sessionId).append("user.approvalDecision", decision);
  }

  async listHumanInputRequests(
    _workspaceId: string,
    sessionId: string,
  ): Promise<SessionHumanInputRequest[]> {
    return [...this.humanInputRequests.values()].filter(
      (request) => request.sessionId === sessionId && request.status === "pending",
    );
  }

  async getHumanInputRequest(
    _workspaceId: string,
    sessionId: string,
    requestId: string,
  ): Promise<SessionHumanInputRequest> {
    const request = this.humanInputRequests.get(requestId);
    if (request?.sessionId === sessionId) return request;
    throw new Error(`No demo human-input request ${requestId}`);
  }

  async submitHumanInputResponse(
    _workspaceId: string,
    sessionId: string,
    requestId: string,
    response: SubmitHumanInputResponseRequest,
  ): Promise<SessionEvent> {
    const request = this.humanInputRequests.get(requestId);
    if (!request || request.sessionId !== sessionId || request.status !== "pending") {
      throw new Error(`No pending demo human-input request ${requestId}`);
    }
    const now = new Date().toISOString();
    this.humanInputRequests.set(requestId, {
      ...request,
      status: response.outcome === "answered" ? "answered" : "skipped",
      response,
      respondedBy: "demo:user",
      respondedAt: now,
      updatedAt: now,
    });
    return this.bus(sessionId).append("user.humanInputResponse", { requestId, response });
  }

  // Sessions are fabricated per read, so moves must persist here or the rail's
  // post-move refresh would visibly snap the row back to the inbox.
  protected sessionChannelOverrides = new Map<string, string | null>();

  /** Keep the scripted narrative and interactive turns ordered per session. */
  private queueResponse(bus: SessionBus, text: string): void {
    const previous = this.responseQueues.get(bus.sessionId) ?? Promise.resolve();
    const script = bus.sessionId === MANAGER_SESSION_ID ? this.managerScript : null;
    const queued = previous
      .catch(() => undefined)
      .then(async () => {
        await script?.catch(() => undefined);
        await this.respond(bus, text);
      });
    this.responseQueues.set(bus.sessionId, queued);
    void queued.then(
      () => {
        if (this.responseQueues.get(bus.sessionId) === queued) {
          this.responseQueues.delete(bus.sessionId);
        }
      },
      () => {
        if (this.responseQueues.get(bus.sessionId) === queued) {
          this.responseQueues.delete(bus.sessionId);
        }
      },
    );
  }

  /** Canned manager acknowledgment for anything typed into the composer. */
  private async respond(bus: SessionBus, text: string): Promise<void> {
    bus.setStatus("running");
    const turnId = `turn-${Date.now()}`;
    await streamText(
      bus,
      turnId,
      `Got it — "${text.trim().slice(0, 80)}". I'll fold that into the current plan and report back here.`,
    );
    bus.append("turn.completed", {}, turnId);
    bus.setStatus("idle");
  }

  private fabricateSession(
    sessionId: string,
    status: SessionStatus,
    title: string,
    agoMinutes = 0,
  ): Session {
    const updatedAt = new Date(Date.now() - agoMinutes * 60_000).toISOString();
    return {
      id: sessionId,
      workspaceId: WORKSPACE_ID,
      accountId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      status,
      initialMessage: title,
      title: null,
      titleSource: null,
      instructions: null,
      policyRole: null,
      resources: [],
      skills: [],
      tools: [],
      toolPolicy: { mode: "explicit", inheritedFromSessionId: null },
      toolPolicyVersion: 1,
      metadata: { title },
      createdBy: { kind: "subject", subjectId: "user:demo" },
      createdByContext: {},
      model: "gpt-5.2",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "modal",
      workingDir: null,
      sandboxOs: "linux",
      sandboxGroupId: sessionId,
      activeSandboxId: null,
      activeEpoch: 0,
      rigId: null,
      rigVersionId: null,
      channelId: this.sessionChannelOverrides.get(sessionId) ?? null,
      firstPartyMcpPermissions: null,
      firstPartyMcpTools: [],
      mcpServers: [],
      parentSessionId: sessionId === WORKER_SESSION_ID ? MANAGER_SESSION_ID : null,
      rootSessionId: sessionId === WORKER_SESSION_ID ? MANAGER_SESSION_ID : sessionId,
      nestedAgentDepth: sessionId === WORKER_SESSION_ID ? 1 : 0,
      maxNestedAgentDepthOverride: null,
      effectiveMaxNestedAgentDepth: 3,
      nestedAgentDepthPolicySource: "default",
      nestedAgentDepthPolicySessionId: null,
      createIdempotencyKey: null,
      temporalWorkflowId: null,
      activeTurnId: null,
      queueVersion: 0,
      queueHeadPosition: 0,
      queueTailPosition: 0,
      effectiveControl: this.effectiveControl(sessionId),
      lastSequence: this.bus(sessionId).events.length,
      codexCompactionMode: "portable",
      pinned: false,
      pinnedAt: null,
      pinVersion: 0,
      createdAt: updatedAt,
      updatedAt,
    };
  }
}
