import type { ComputerNativeCallRequest, ComputerNativeReceipt } from "@opengeni/contracts";
import type { InteractionSessionListOptions, OpenGeniRequestOptions } from "../client";
import type {
  ComputerActionReceipt,
  ComputerActionRequest,
  ComputerClipboard,
  ComputerObservation,
  ComputerSession,
  ComputerSessionAttachment,
  ComputerSessionAttachmentRequest,
  ComputerSessionHeartbeatResponse,
  ComputerSessionInputPosture,
  ComputerSessionLifecycleRequest,
  ComputerSessionListResponse,
  ComputerSessionMutationResponse,
  ComputerTargetListResponse,
  CreateComputerSessionRequest,
} from "./computer-types";
import type { ComputerFrame, ComputerScreenshotOptions } from "./frames";
import type { BrowserInteractionTransport, CurrentOrOpenComputerOptions } from "./transport";

export class ComputerSessionCollection {
  constructor(private readonly transport: BrowserInteractionTransport) {}

  async list(
    workspaceId: string,
    options: OpenGeniRequestOptions | InteractionSessionListOptions = {},
  ): Promise<ComputerSessionListResponse> {
    return await this.transport.listComputerSessions(workspaceId, options);
  }

  session(workspaceId: string, computerSessionId: string): ComputerSessionResource {
    return new ComputerSessionResource(this.transport, workspaceId, computerSessionId);
  }

  async open(
    workspaceId: string,
    request: CreateComputerSessionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerSessionResource> {
    const response = await this.transport.createComputerSession(workspaceId, request, options);
    return this.session(workspaceId, response.session.id);
  }

  async currentOrOpen(options: CurrentOrOpenComputerOptions): Promise<ComputerSessionResource> {
    const requestOptions = options.signal ? { signal: options.signal } : {};
    const listed = await this.list(options.workspaceId, requestOptions);
    const current = newestRelevantComputer(listed.sessions, options.associationSessionId);
    if (current) {
      return this.session(options.workspaceId, current.id);
    }
    return await this.open(
      options.workspaceId,
      {
        operationId: options.operationId ?? crypto.randomUUID(),
        sessionId: options.associationSessionId,
        ...(options.name !== undefined ? { name: options.name } : {}),
        ...(options.placement !== undefined ? { placement: options.placement } : {}),
      },
      requestOptions,
    );
  }
}

export class ComputerSessionResource {
  readonly targets: ComputerTargetCollection;
  /** Native application/window targets are also the public app collection. */
  readonly apps: ComputerTargetCollection;
  readonly clipboard: ComputerClipboardResource;

  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly id: string,
  ) {
    this.targets = new ComputerTargetCollection(transport, workspaceId, id);
    this.apps = this.targets;
    this.clipboard = new ComputerClipboardResource(transport, workspaceId, id);
  }

  async get(options: OpenGeniRequestOptions = {}): Promise<ComputerSession> {
    return await this.transport.getComputerSession(this.workspaceId, this.id, options);
  }

  async observe(
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerObservation> {
    return await this.transport.observeComputerTarget(this.workspaceId, this.id, targetId, options);
  }

  async capture(
    targetId: string,
    options: OpenGeniRequestOptions = {},
    captureOptions: ComputerScreenshotOptions = {},
  ): Promise<ComputerFrame> {
    return await this.transport.captureComputerTarget(
      this.workspaceId,
      this.id,
      targetId,
      options,
      captureOptions,
    );
  }

  async callNativeTool(
    request: ComputerNativeCallRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerNativeReceipt> {
    if (!this.transport.callNativeComputerTool)
      throw new Error("Native CUA tools require a current interaction transport");
    return await this.transport.callNativeComputerTool(this.workspaceId, this.id, request, options);
  }

  async act(
    request: ComputerActionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerActionReceipt> {
    return await this.transport.actInComputer(this.workspaceId, this.id, request, options);
  }

  async nativeReceipt(
    operationId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerNativeReceipt> {
    if (!this.transport.getNativeComputerToolReceipt)
      throw new Error("Native CUA receipts require a current interaction transport");
    return await this.transport.getNativeComputerToolReceipt(
      this.workspaceId,
      this.id,
      operationId,
      options,
    );
  }

  async receipt(
    operationId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerActionReceipt> {
    return await this.transport.getComputerActionReceipt(
      this.workspaceId,
      this.id,
      operationId,
      options,
    );
  }

  async attach(
    request: ComputerSessionAttachmentRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerSessionAttachment> {
    return await this.transport.attachComputerSession(this.workspaceId, this.id, request, options);
  }

  async inputPosture(options: OpenGeniRequestOptions = {}): Promise<ComputerSessionInputPosture> {
    if (!this.transport.getComputerInputPosture) {
      throw new Error("Computer input posture requires a current interaction transport.");
    }
    return await this.transport.getComputerInputPosture(this.workspaceId, this.id, options);
  }

  async heartbeat(options: OpenGeniRequestOptions = {}): Promise<ComputerSessionHeartbeatResponse> {
    return await this.transport.heartbeatComputerSession(this.workspaceId, this.id, options);
  }

  async end(
    request: ComputerSessionLifecycleRequest = { operationId: crypto.randomUUID() },
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerSessionMutationResponse> {
    return await this.transport.endComputerSession(this.workspaceId, this.id, request, options);
  }
}

export class ComputerClipboardResource {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly computerSessionId: string,
  ) {}

  async read(options: OpenGeniRequestOptions = {}): Promise<ComputerClipboard> {
    const clipboard = await this.transport.readComputerClipboard(
      this.workspaceId,
      this.computerSessionId,
      options,
    );
    if (clipboard.computerSessionId !== this.computerSessionId) {
      throw new Error("Computer clipboard belongs to another ComputerSession");
    }
    return clipboard;
  }
}

export class ComputerTargetCollection {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    private readonly workspaceId: string,
    private readonly computerSessionId: string,
  ) {}

  async list(options: OpenGeniRequestOptions = {}): Promise<ComputerTargetListResponse> {
    return await this.transport.listComputerTargets(
      this.workspaceId,
      this.computerSessionId,
      options,
    );
  }
}

function newestRelevantComputer(
  sessions: readonly ComputerSession[],
  associationSessionId: string,
): ComputerSession | null {
  const live = sessions.filter(
    (session) =>
      ["starting", "active", "restoring"].includes(session.lifecycle) &&
      session.associations.some((association) => association.sessionId === associationSessionId),
  );
  live.sort(
    (left, right) =>
      computerRelevance(right, associationSessionId) -
      computerRelevance(left, associationSessionId),
  );
  return live[0] ?? null;
}

function computerRelevance(session: ComputerSession, associationSessionId: string): number {
  const association = session.associations
    .filter((item) => item.sessionId === associationSessionId)
    .map((item) => Date.parse(item.lastUsedAt))
    .filter(Number.isFinite)
    .reduce((best, timestamp) => Math.max(best, timestamp), 0);
  const used = Date.parse(session.lastUsedAt);
  return Math.max(association, Number.isFinite(used) ? used : 0);
}
