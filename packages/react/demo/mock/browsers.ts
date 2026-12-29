import type {
  AuthRun,
  AuthRunMutationResponse,
  BrowserActionReceipt,
  BrowserActionRequest,
  BrowserClipboard,
  BrowserDiagnosticBatch,
  BrowserDiagnosticsOptions,
  BrowserDownload,
  BrowserDownloadListResponse,
  BrowserDownloadSaveRequest,
  BrowserDownloadSaveResponse,
  BrowserIdentity,
  BrowserObservation,
  BrowserOpenTargetRequest,
  BrowserSession,
  BrowserSessionAttachment,
  BrowserSessionAttachmentRequest,
  BrowserSessionHeartbeatResponse,
  BrowserSessionLifecycleRequest,
  BrowserSessionListResponse,
  BrowserSessionMutationResponse,
  BrowserTargetListResponse,
  CreateBrowserSessionRequest,
  PublishBrowserRevisionRequest,
  PublishBrowserRevisionResponse,
  StartAuthRunRequest,
} from "@opengeni/sdk";
import {
  ACCOUNT_ID,
  WORKSPACE_ID,
  browserLifecycleReceipt,
  demoUuid,
  fabricateBrowserClipboard,
  fabricateBrowserObservation,
  fabricateBrowserRevision,
  fabricateBrowserSession,
  fabricateBrowserTarget,
  requireDemoBrowserController,
  updateDemoClipboard,
} from "./fixtures";
import { DemoSignIns } from "./sign-ins";

/** Browsers the demo agent uses. @internal */
export class DemoBrowsers extends DemoSignIns {
  async startBrowserAuthRun(
    _workspaceId: string,
    browserSessionId: string,
    request: StartAuthRunRequest,
  ): Promise<AuthRunMutationResponse> {
    const session = await this.getBrowserSession(WORKSPACE_ID, browserSessionId);
    const now = new Date().toISOString();
    const run: AuthRun = {
      id: demoUuid(),
      accountId: ACCOUNT_ID,
      workspaceId: WORKSPACE_ID,
      siteAuthConnectionId: request.siteAuthConnectionId,
      browserSessionId,
      targetId: request.targetId,
      controllerGeneration: requireDemoBrowserController(session).controllerGeneration,
      targetGeneration: request.expectedTargetGeneration,
      documentGeneration: request.expectedDocumentGeneration,
      purpose: request.purpose ?? "authenticate",
      methodId: request.methodId ?? null,
      authorityId: request.authorityId ?? null,
      state: "discovering",
      choices: [],
      externalAction: null,
      interventionId: null,
      verifiedUrl: null,
      failureCode: null,
      version: 1,
      operationId: request.operationId,
      createdBySubjectId: "agent:demo",
      createdAt: now,
      updatedAt: now,
      settledAt: null,
    };
    this.authRuns.set(run.id, run);
    return { run, operationId: request.operationId, replayed: false };
  }

  async listBrowserSessions(): Promise<BrowserSessionListResponse> {
    return {
      revision: this.browserRevision,
      sessions: [...this.browserSessions.values()],
    };
  }

  /** Frame metadata source for the deterministic demo transport. Not part of
   *  SessionClientLike; production frames come from browserd. */
  demoBrowserFrameTarget(browserSessionId: string, targetId: string) {
    const target = (this.browserTargets.get(browserSessionId) ?? []).find(
      (candidate) => candidate.id === targetId,
    );
    return target ? { ...target, demoViewport: this.browserViewports.get(target.id) } : null;
  }

  async getBrowserSession(_workspaceId: string, browserSessionId: string): Promise<BrowserSession> {
    const session = this.browserSessions.get(browserSessionId);
    if (!session) throw new Error("BrowserSession not found");
    return session;
  }

  async readBrowserClipboard(
    _workspaceId: string,
    browserSessionId: string,
  ): Promise<BrowserClipboard> {
    const clipboard = this.browserClipboards.get(browserSessionId);
    if (!clipboard) throw new Error("Browser clipboard not found");
    return { ...clipboard };
  }

  async listBrowserDownloads(
    _workspaceId: string,
    browserSessionId: string,
  ): Promise<BrowserDownloadListResponse> {
    const session = await this.getBrowserSession(WORKSPACE_ID, browserSessionId);
    return {
      browserSessionId,
      controllerGeneration: requireDemoBrowserController(session).controllerGeneration,
      downloads: [...(this.browserDownloads.get(browserSessionId) ?? [])],
    };
  }

  async getBrowserDownload(
    _workspaceId: string,
    browserSessionId: string,
    downloadId: string,
  ): Promise<BrowserDownload> {
    const download = (this.browserDownloads.get(browserSessionId) ?? []).find(
      (candidate) => candidate.id === downloadId,
    );
    if (!download) throw new Error("BrowserDownload not found");
    return download;
  }

  async saveBrowserDownload(
    _workspaceId: string,
    browserSessionId: string,
    downloadId: string,
    request: BrowserDownloadSaveRequest,
  ): Promise<BrowserDownloadSaveResponse> {
    const download = await this.getBrowserDownload(WORKSPACE_ID, browserSessionId, downloadId);
    if (download.status !== "completed") throw new Error("BrowserDownload is not complete");
    return {
      download,
      destinationPath: request.destinationPath,
      fileId: demoUuid(),
      operationId: request.operationId,
      replayed: false,
    };
  }

  async createBrowserSession(
    _workspaceId: string,
    request: CreateBrowserSessionRequest,
  ): Promise<BrowserSessionMutationResponse> {
    const id = demoUuid();
    const identity = request.identityId
      ? await this.getBrowserIdentity(WORKSPACE_ID, request.identityId)
      : null;
    const session = fabricateBrowserSession(request.sessionId, {
      id,
      name: request.name ?? "New browser",
      headless: request.headless ?? true,
      identityId: identity?.id ?? null,
      baseRevisionId: request.baseRevisionId ?? identity?.defaultRevisionId ?? null,
      networkRouteId: request.networkRouteId ?? null,
      linkedComputerSessionId: request.linkedComputerSessionId ?? null,
    });
    const target = fabricateBrowserTarget(id, {
      id: demoUuid(),
      url: request.initialUrl ?? "about:blank",
      title: request.initialUrl ? "New page" : "New tab",
    });
    this.browserSessions.set(id, session);
    this.browserTargets.set(id, [target]);
    this.browserDownloads.set(id, []);
    this.browserClipboards.set(
      id,
      fabricateBrowserClipboard(id, session.controller?.controllerGeneration),
    );
    this.browserRevision += 1;
    return {
      session,
      operation: browserLifecycleReceipt(request.operationId, id, "create"),
    };
  }

  async listBrowserTargets(
    _workspaceId: string,
    browserSessionId: string,
  ): Promise<BrowserTargetListResponse> {
    const session = await this.getBrowserSession(WORKSPACE_ID, browserSessionId);
    return {
      browserSessionId,
      controllerGeneration: session.controller?.controllerGeneration ?? "demo-controller-1",
      targets: [...(this.browserTargets.get(browserSessionId) ?? [])],
    };
  }

  async openBrowserTarget(
    _workspaceId: string,
    browserSessionId: string,
    request: BrowserOpenTargetRequest = {},
  ): Promise<BrowserObservation> {
    const targets = (this.browserTargets.get(browserSessionId) ?? []).map((target) => ({
      ...target,
      selected: false,
    }));
    const target = fabricateBrowserTarget(browserSessionId, {
      id: demoUuid(),
      url: request.url ?? "about:blank",
      title: request.url ? "New page" : "New tab",
    });
    targets.push(target);
    this.browserTargets.set(browserSessionId, targets);
    return await this.observeBrowserTarget(WORKSPACE_ID, browserSessionId, target.id);
  }

  async selectBrowserTarget(
    _workspaceId: string,
    browserSessionId: string,
    targetId: string,
  ): Promise<BrowserObservation> {
    const targets = (this.browserTargets.get(browserSessionId) ?? []).map((target) => {
      return { ...target, selected: target.id === targetId };
    });
    const selected = targets.find((target) => target.selected);
    if (!selected) throw new Error("Browser target not found");
    this.browserTargets.set(browserSessionId, targets);
    return await this.observeBrowserTarget(WORKSPACE_ID, browserSessionId, selected.id);
  }

  async closeBrowserTarget(
    _workspaceId: string,
    browserSessionId: string,
    targetId: string,
  ): Promise<BrowserTargetListResponse> {
    const remaining = (this.browserTargets.get(browserSessionId) ?? []).filter(
      (target) => target.id !== targetId,
    );
    if (remaining.length > 0 && !remaining.some((target) => target.selected)) {
      remaining[0] = { ...remaining[0]!, selected: true };
    }
    this.browserTargets.set(browserSessionId, remaining);
    return await this.listBrowserTargets(WORKSPACE_ID, browserSessionId);
  }

  async observeBrowserTarget(
    _workspaceId: string,
    browserSessionId: string,
    targetId: string,
  ): Promise<BrowserObservation> {
    const target = (this.browserTargets.get(browserSessionId) ?? []).find(
      (candidate) => candidate.id === targetId,
    );
    if (!target) throw new Error("Browser target not found");
    return fabricateBrowserObservation(
      target,
      this.browserDownloads.get(browserSessionId)?.length ?? 0,
    );
  }

  async actInBrowser(
    _workspaceId: string,
    browserSessionId: string,
    request: BrowserActionRequest,
  ): Promise<BrowserActionReceipt> {
    const targets = this.browserTargets.get(browserSessionId) ?? [];
    const current = targets.find((target) => target.id === request.targetId);
    if (!current) throw new Error("Browser target not found");
    const actions = request.action.type === "batch" ? request.action.actions : [request.action];
    let target = current;
    for (const action of actions) {
      if (action.type === "navigate") {
        target = {
          ...target,
          title: new URL(action.url).hostname || "New page",
          url: action.url,
          documentGeneration: `demo-document-${this.browserRevision + 1}`,
        };
      } else if (action.type === "viewport") {
        this.browserViewports.set(target.id, { width: action.width, height: action.height });
      } else if (action.type === "viewport_reset") {
        this.browserViewports.delete(target.id);
      } else if (action.type === "clipboard") {
        const currentClipboard =
          this.browserClipboards.get(browserSessionId) ??
          fabricateBrowserClipboard(browserSessionId, target.controllerGeneration);
        if (action.operation === "write" && action.text !== undefined) {
          this.browserClipboards.set(
            browserSessionId,
            updateDemoClipboard(currentClipboard, action.text, "write", target.id),
          );
        } else if (action.operation === "clear") {
          this.browserClipboards.set(
            browserSessionId,
            updateDemoClipboard(currentClipboard, "", "clear", target.id),
          );
        } else if (action.operation === "copy") {
          this.browserClipboards.set(
            browserSessionId,
            updateDemoClipboard(currentClipboard, "Demo browser selection", "copy", target.id),
          );
        } else if (action.operation === "paste" && action.text !== undefined) {
          this.browserClipboards.set(
            browserSessionId,
            updateDemoClipboard(currentClipboard, action.text, "paste", target.id),
          );
        }
      }
    }
    this.browserTargets.set(
      browserSessionId,
      targets.map((candidate) => (candidate.id === target.id ? target : candidate)),
    );
    const now = new Date().toISOString();
    return {
      protocolVersion: 1,
      operationId: request.operationId,
      browserSessionId,
      controllerGeneration: target.controllerGeneration,
      targetId: target.id,
      state: "completed",
      dispatchedAt: now,
      settledAt: now,
      observation: fabricateBrowserObservation(
        target,
        this.browserDownloads.get(browserSessionId)?.length ?? 0,
      ),
      error: null,
    };
  }

  async getBrowserActionReceipt(): Promise<BrowserActionReceipt> {
    throw new Error("The scripted browser has no unsettled operations.");
  }

  async listBrowserDiagnostics(
    _workspaceId: string,
    browserSessionId: string,
    targetId: string,
    _options: BrowserDiagnosticsOptions = {},
  ): Promise<BrowserDiagnosticBatch> {
    const session = await this.getBrowserSession(WORKSPACE_ID, browserSessionId);
    const controller = requireDemoBrowserController(session);
    const target = (this.browserTargets.get(browserSessionId) ?? []).find(
      (candidate) => candidate.id === targetId,
    );
    return {
      browserSessionId,
      controllerGeneration: controller.controllerGeneration,
      targetId,
      targetGeneration: target?.targetGeneration ?? "demo-target-1",
      entries: [],
      cursor: 0,
      truncated: false,
    };
  }

  async attachBrowserSession(
    _workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionAttachmentRequest,
  ): Promise<BrowserSessionAttachment> {
    const session = await this.getBrowserSession(WORKSPACE_ID, browserSessionId);
    const controller = requireDemoBrowserController(session);
    return {
      browserSessionId,
      controllerGeneration: controller.controllerGeneration,
      targetId: request.targetId,
      stream: {
        kind: "direct_websocket",
        url: `wss://browser.invalid/${browserSessionId}/${request.targetId}`,
        protocols: ["opengeni.browser.v1", "opengeni.auth.demo-only"],
      },
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    };
  }

  async heartbeatBrowserSession(
    _workspaceId: string,
    browserSessionId: string,
  ): Promise<BrowserSessionHeartbeatResponse> {
    const session = await this.getBrowserSession(WORKSPACE_ID, browserSessionId);
    const controller = requireDemoBrowserController(session);
    return {
      browserSessionId,
      controllerGeneration: controller.controllerGeneration,
      alive: true,
    };
  }

  async publishBrowserRevision(
    _workspaceId: string,
    browserSessionId: string,
    request: PublishBrowserRevisionRequest,
  ): Promise<PublishBrowserRevisionResponse> {
    const session = await this.getBrowserSession(WORKSPACE_ID, browserSessionId);
    const identity = await this.getBrowserIdentity(WORKSPACE_ID, request.identityId);
    if (identity.headGeneration !== request.expectedHeadGeneration) {
      throw new Error("BrowserIdentity head changed");
    }
    const prior = this.browserIdentityRevisions.get(identity.id) ?? [];
    const revision = fabricateBrowserRevision(session, identity, prior.at(-1) ?? null);
    const advanceDefault = request.advanceDefault ?? true;
    const updated: BrowserIdentity = {
      ...identity,
      defaultRevisionId: advanceDefault ? revision.id : identity.defaultRevisionId,
      headGeneration: identity.headGeneration + (advanceDefault ? 1 : 0),
      revisionCount: identity.revisionCount + 1,
      version: identity.version + 1,
      updatedAt: new Date().toISOString(),
    };
    this.browserIdentityRevisions.set(identity.id, [...prior, revision]);
    this.browserIdentities.set(identity.id, updated);
    this.browserSessions.set(browserSessionId, {
      ...session,
      identityId: identity.id,
      baseRevisionId: revision.id,
      lastUsedAt: new Date().toISOString(),
    });
    this.browserRevision += 1;
    return {
      identity: updated,
      revision,
      outcome: advanceDefault ? "saved_as_default" : "saved_not_default",
      replayed: false,
    };
  }

  async suspendBrowserSession(
    _workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionLifecycleRequest,
  ): Promise<BrowserSessionMutationResponse> {
    const current = await this.getBrowserSession(WORKSPACE_ID, browserSessionId);
    const session: BrowserSession = {
      ...current,
      lifecycle: "suspended",
      controller: null,
      lastUsedAt: new Date().toISOString(),
      failureCode: null,
    };
    this.browserSessions.set(browserSessionId, session);
    this.browserRevision += 1;
    return {
      session,
      operation: browserLifecycleReceipt(request.operationId, browserSessionId, "suspend"),
    };
  }

  async resumeBrowserSession(
    _workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionLifecycleRequest,
  ): Promise<BrowserSessionMutationResponse> {
    const current = await this.getBrowserSession(WORKSPACE_ID, browserSessionId);
    const controllerGeneration = `demo-controller-${demoUuid()}`;
    const session: BrowserSession = {
      ...current,
      lifecycle: "active",
      controller: {
        controllerId: "opengeni-browserd",
        controllerGeneration,
        placementInstanceId: "demo-placement-1",
      },
      lastUsedAt: new Date().toISOString(),
      failureCode: null,
    };
    this.browserSessions.set(browserSessionId, session);
    this.browserTargets.set(
      browserSessionId,
      (this.browserTargets.get(browserSessionId) ?? []).map((target) => ({
        ...target,
        controllerGeneration,
      })),
    );
    this.browserDownloads.set(browserSessionId, []);
    this.browserClipboards.set(
      browserSessionId,
      fabricateBrowserClipboard(browserSessionId, controllerGeneration),
    );
    this.browserRevision += 1;
    return {
      session,
      operation: browserLifecycleReceipt(request.operationId, browserSessionId, "resume"),
    };
  }

  async endBrowserSession(
    _workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionLifecycleRequest,
  ): Promise<BrowserSessionMutationResponse> {
    const current = await this.getBrowserSession(WORKSPACE_ID, browserSessionId);
    const session = {
      ...current,
      lifecycle: "ended" as const,
      lastUsedAt: new Date().toISOString(),
    };
    this.browserSessions.set(browserSessionId, session);
    this.browserDownloads.delete(browserSessionId);
    this.browserClipboards.delete(browserSessionId);
    this.browserRevision += 1;
    return {
      session,
      operation: browserLifecycleReceipt(request.operationId, browserSessionId, "end"),
    };
  }
}
