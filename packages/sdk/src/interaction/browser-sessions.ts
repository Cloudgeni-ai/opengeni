import type {
  BrowserDomReadRequest,
  BrowserDomReadResponse,
  BrowserTargetState,
} from "@opengeni/contracts";
import { browserSessionStorageMode } from "@opengeni/contracts/browser-storage";
import type { InteractionSessionListOptions, OpenGeniRequestOptions } from "../client";
import type {
  PublishBrowserRevisionRequest,
  PublishBrowserRevisionResponse,
} from "./browser-identity-types";
import type {
  BrowserActionReceipt,
  BrowserActionRequest,
  BrowserClipboard,
  BrowserDiagnosticBatch,
  BrowserDownload,
  BrowserDownloadListResponse,
  BrowserDownloadSaveResponse,
  BrowserObservation,
  BrowserSession,
  BrowserSessionAttachment,
  BrowserSessionAttachmentRequest,
  BrowserSessionHeartbeatResponse,
  BrowserSessionLifecycleRequest,
  BrowserSessionListResponse,
  BrowserSessionMutationResponse,
  BrowserTargetListResponse,
  CreateBrowserSessionRequest,
} from "./browser-types";
import type { BrowserFrame, BrowserScreenshotOptions } from "./frames";
import { BrowserAuthRunCollection } from "./sign-ins";
import type {
  BrowserDiagnosticsOptions,
  BrowserDownloadSaveOptions,
  BrowserInteractionTransport,
  CurrentOrOpenBrowserOptions,
} from "./transport";

export class BrowserSessionCollection {
  constructor(private readonly transport: BrowserInteractionTransport) {}

  async list(
    workspaceId: string,
    options: OpenGeniRequestOptions | InteractionSessionListOptions = {},
  ): Promise<BrowserSessionListResponse> {
    return await this.transport.listBrowserSessions(workspaceId, options);
  }

  session(workspaceId: string, browserSessionId: string): BrowserSessionResource {
    return new BrowserSessionResource(this.transport, workspaceId, browserSessionId);
  }

  async open(
    workspaceId: string,
    request: CreateBrowserSessionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionResource> {
    const response = await this.transport.createBrowserSession(workspaceId, request, options);
    return this.session(workspaceId, response.session.id);
  }

  async currentOrOpen(options: CurrentOrOpenBrowserOptions): Promise<BrowserSessionResource> {
    const requestOptions = options.signal ? { signal: options.signal } : {};
    const listed = await this.list(options.workspaceId, requestOptions);
    const current = newestRelevantBrowser(
      listed.sessions.filter(
        (session) =>
          browserSessionStorageMode(session) === (options.storageMode ?? "private_profile"),
      ),
      options.associationSessionId,
    );
    if (current) {
      const resource = this.session(options.workspaceId, current.id);
      if (current.lifecycle === "suspended") {
        await resource.resume(
          { operationId: options.operationId ?? crypto.randomUUID() },
          requestOptions,
        );
      }
      return resource;
    }
    return await this.open(
      options.workspaceId,
      {
        operationId: options.operationId ?? crypto.randomUUID(),
        sessionId: options.associationSessionId,
        ...(options.name !== undefined ? { name: options.name } : {}),
        ...(options.initialUrl !== undefined ? { initialUrl: options.initialUrl } : {}),
        ...(options.headless !== undefined ? { headless: options.headless } : {}),
        ...(options.storageMode !== undefined ? { storageMode: options.storageMode } : {}),
        ...(options.placement !== undefined ? { placement: options.placement } : {}),
        ...(options.identityId !== undefined ? { identityId: options.identityId } : {}),
        ...(options.baseRevisionId !== undefined ? { baseRevisionId: options.baseRevisionId } : {}),
        ...(options.networkRouteId !== undefined ? { networkRouteId: options.networkRouteId } : {}),
        ...(options.linkedComputerSessionId !== undefined
          ? { linkedComputerSessionId: options.linkedComputerSessionId }
          : {}),
      },
      requestOptions,
    );
  }
}

export class BrowserSessionResource {
  readonly auth: BrowserAuthRunCollection;
  readonly clipboard: BrowserClipboardResource;
  readonly downloads: BrowserDownloadCollection;
  readonly tabs: BrowserTargetCollection;
  /** Alias for hosts that prefer the protocol term. */
  readonly targets: BrowserTargetCollection;

  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly id: string,
  ) {
    this.auth = new BrowserAuthRunCollection(transport, workspaceId, id);
    this.clipboard = new BrowserClipboardResource(transport, workspaceId, id);
    this.downloads = new BrowserDownloadCollection(transport, workspaceId, id);
    this.tabs = new BrowserTargetCollection(transport, workspaceId, id);
    this.targets = this.tabs;
  }

  async get(options: OpenGeniRequestOptions = {}): Promise<BrowserSession> {
    return await this.transport.getBrowserSession(this.workspaceId, this.id, options);
  }

  async observe(
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserObservation> {
    return await this.transport.observeBrowserTarget(this.workspaceId, this.id, targetId, options);
  }

  async targetState(
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserTargetState> {
    return await this.transport.getBrowserTargetState(this.workspaceId, this.id, targetId, options);
  }

  async readDom(
    targetId: string,
    request: BrowserDomReadRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserDomReadResponse> {
    return await this.transport.readBrowserDom(
      this.workspaceId,
      this.id,
      targetId,
      request,
      options,
    );
  }

  async capture(
    targetId: string,
    options: OpenGeniRequestOptions = {},
    captureOptions: BrowserScreenshotOptions = {},
  ): Promise<BrowserFrame> {
    return await this.transport.captureBrowserTarget(
      this.workspaceId,
      this.id,
      targetId,
      options,
      captureOptions,
    );
  }

  async screenshot(
    targetId: string,
    captureOptions: BrowserScreenshotOptions = {},
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserFrame> {
    return await this.capture(targetId, options, captureOptions);
  }

  async act(
    request: BrowserActionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserActionReceipt> {
    return await this.transport.actInBrowser(this.workspaceId, this.id, request, options);
  }

  async receipt(
    operationId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserActionReceipt> {
    return await this.transport.getBrowserActionReceipt(
      this.workspaceId,
      this.id,
      operationId,
      options,
    );
  }

  async diagnostics(
    targetId: string,
    options: BrowserDiagnosticsOptions = {},
  ): Promise<BrowserDiagnosticBatch> {
    return await this.transport.listBrowserDiagnostics(
      this.workspaceId,
      this.id,
      targetId,
      options,
    );
  }

  async attach(
    request: BrowserSessionAttachmentRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionAttachment> {
    return await this.transport.attachBrowserSession(this.workspaceId, this.id, request, options);
  }

  async heartbeat(options: OpenGeniRequestOptions = {}): Promise<BrowserSessionHeartbeatResponse> {
    return await this.transport.heartbeatBrowserSession(this.workspaceId, this.id, options);
  }

  async publishRevision(
    request: PublishBrowserRevisionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<PublishBrowserRevisionResponse> {
    return await this.transport.publishBrowserRevision(this.workspaceId, this.id, request, options);
  }

  async suspend(
    request: BrowserSessionLifecycleRequest = {
      operationId: crypto.randomUUID(),
    },
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionMutationResponse> {
    return await this.transport.suspendBrowserSession(this.workspaceId, this.id, request, options);
  }

  async resume(
    request: BrowserSessionLifecycleRequest = {
      operationId: crypto.randomUUID(),
    },
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionMutationResponse> {
    return await this.transport.resumeBrowserSession(this.workspaceId, this.id, request, options);
  }

  async end(
    request: BrowserSessionLifecycleRequest = {
      operationId: crypto.randomUUID(),
    },
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionMutationResponse> {
    return await this.transport.endBrowserSession(this.workspaceId, this.id, request, options);
  }
}

export class BrowserClipboardResource {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly browserSessionId: string,
  ) {}

  async read(options: OpenGeniRequestOptions = {}): Promise<BrowserClipboard> {
    const clipboard = await this.transport.readBrowserClipboard(
      this.workspaceId,
      this.browserSessionId,
      options,
    );
    if (clipboard.browserSessionId !== this.browserSessionId) {
      throw new Error("Browser clipboard belongs to another BrowserSession");
    }
    return clipboard;
  }
}

export class BrowserDownloadCollection {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly browserSessionId: string,
  ) {}

  async list(options: OpenGeniRequestOptions = {}): Promise<BrowserDownloadListResponse> {
    return await this.transport.listBrowserDownloads(
      this.workspaceId,
      this.browserSessionId,
      options,
    );
  }

  download(downloadId: string): BrowserDownloadResource {
    return new BrowserDownloadResource(
      this.transport,
      this.workspaceId,
      this.browserSessionId,
      downloadId,
    );
  }
}

export class BrowserDownloadResource {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly browserSessionId: string,
    readonly id: string,
  ) {}

  async get(options: OpenGeniRequestOptions = {}): Promise<BrowserDownload> {
    const download = await this.transport.getBrowserDownload(
      this.workspaceId,
      this.browserSessionId,
      this.id,
      options,
    );
    if (download.browserSessionId !== this.browserSessionId) {
      throw new Error("BrowserDownload belongs to another BrowserSession");
    }
    return download;
  }

  /** Publish this exact private browser download into the source session's
   * workspace. Pass an operationId when the caller needs retry identity across
   * process boundaries; otherwise one is generated for this call. */
  async saveToWorkspace(
    destinationPath: string,
    options: BrowserDownloadSaveOptions = {},
  ): Promise<BrowserDownloadSaveResponse> {
    const { operationId = crypto.randomUUID(), overwrite = false, ...requestOptions } = options;
    const response = await this.transport.saveBrowserDownload(
      this.workspaceId,
      this.browserSessionId,
      this.id,
      { operationId, destinationPath, overwrite },
      requestOptions,
    );
    if (
      response.download.id !== this.id ||
      response.download.browserSessionId !== this.browserSessionId
    ) {
      throw new Error("BrowserDownload save returned another resource");
    }
    return response;
  }
}

export class BrowserTargetCollection {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    private readonly workspaceId: string,
    private readonly browserSessionId: string,
  ) {}

  async list(options: OpenGeniRequestOptions = {}): Promise<BrowserTargetListResponse> {
    return await this.transport.listBrowserTargets(
      this.workspaceId,
      this.browserSessionId,
      options,
    );
  }

  async open(url?: string, options: OpenGeniRequestOptions = {}): Promise<BrowserObservation> {
    return await this.transport.openBrowserTarget(
      this.workspaceId,
      this.browserSessionId,
      url === undefined ? {} : { url },
      options,
    );
  }

  async select(
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserObservation> {
    return await this.transport.selectBrowserTarget(
      this.workspaceId,
      this.browserSessionId,
      targetId,
      options,
    );
  }

  async close(
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserTargetListResponse> {
    return await this.transport.closeBrowserTarget(
      this.workspaceId,
      this.browserSessionId,
      targetId,
      options,
    );
  }
}

function newestRelevantBrowser(
  sessions: readonly BrowserSession[],
  associationSessionId: string,
): BrowserSession | null {
  const live = sessions.filter(
    (session) =>
      !["ending", "ended", "failed", "lost"].includes(session.lifecycle) &&
      session.associations.some((association) => association.sessionId === associationSessionId),
  );
  live.sort(
    (left, right) =>
      browserRelevance(right, associationSessionId) - browserRelevance(left, associationSessionId),
  );
  return live[0] ?? null;
}

function browserRelevance(session: BrowserSession, associationSessionId: string): number {
  const association = session.associations
    .filter((item) => item.sessionId === associationSessionId)
    .map((item) => Date.parse(item.lastUsedAt))
    .filter(Number.isFinite)
    .reduce((best, timestamp) => Math.max(best, timestamp), 0);
  const used = Date.parse(session.lastUsedAt);
  return Math.max(association, Number.isFinite(used) ? used : 0);
}
