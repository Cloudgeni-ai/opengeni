import type {
  ComputerActionReceipt,
  ComputerActionRequest,
  ComputerClipboard,
  ComputerObservation,
  ComputerSession,
  ComputerSessionAttachment,
  ComputerSessionAttachmentRequest,
  ComputerSessionHeartbeatResponse,
  ComputerSessionLifecycleRequest,
  ComputerSessionListResponse,
  ComputerSessionMutationResponse,
  ComputerTarget,
  ComputerTargetListResponse,
  CreateComputerSessionRequest,
} from "@opengeni/sdk";
import { DemoBrowsers } from "./browsers";
import {
  WORKSPACE_ID,
  computerLifecycleReceipt,
  demoUuid,
  fabricateComputerObservation,
  fabricateComputerSession,
  fabricateComputerTarget,
  requireDemoComputerController,
} from "./fixtures";

/** Desktops the demo agent uses. @internal */
export class DemoComputers extends DemoBrowsers {
  async listComputerSessions(): Promise<ComputerSessionListResponse> {
    return {
      revision: this.computerRevision,
      sessions: [...this.computerSessions.values()],
    };
  }

  /** Frame metadata source for the deterministic Computer demo transport. */
  demoComputerFrameTarget(computerSessionId: string, targetId: string): ComputerTarget | null {
    const target = (this.computerTargets.get(computerSessionId) ?? []).find(
      (candidate) => candidate.id === targetId,
    );
    return target ? { ...target } : null;
  }

  async getComputerSession(
    _workspaceId: string,
    computerSessionId: string,
  ): Promise<ComputerSession> {
    const session = this.computerSessions.get(computerSessionId);
    if (!session) throw new Error("ComputerSession not found");
    return session;
  }

  async readComputerClipboard(
    _workspaceId: string,
    computerSessionId: string,
  ): Promise<ComputerClipboard> {
    const session = await this.getComputerSession(WORKSPACE_ID, computerSessionId);
    return {
      computerSessionId,
      controllerGeneration: requireDemoComputerController(session).controllerGeneration,
      text: "Demo computer clipboard",
      truncated: false,
      observedAt: new Date().toISOString(),
    };
  }

  async createComputerSession(
    _workspaceId: string,
    request: CreateComputerSessionRequest,
  ): Promise<ComputerSessionMutationResponse> {
    const id = demoUuid();
    const session = fabricateComputerSession(request.sessionId, {
      id,
      name: request.name ?? "Computer",
      ...(request.placement ? { placement: request.placement } : {}),
    });
    const window = fabricateComputerTarget(id, { id: demoUuid() });
    const screen = fabricateComputerTarget(id, {
      id: demoUuid(),
      targetGeneration: `demo-screen-${demoUuid()}`,
      kind: "screen",
      applicationId: null,
      processId: null,
      title: "Agent desktop",
      bounds: { x: 0, y: 0, width: 1_280, height: 720 },
      focused: false,
    });
    this.computerSessions.set(id, session);
    this.computerTargets.set(id, [window, screen]);
    this.computerRevision += 1;
    return {
      session,
      operation: computerLifecycleReceipt(request.operationId, id, "create"),
    };
  }

  async listComputerTargets(
    _workspaceId: string,
    computerSessionId: string,
  ): Promise<ComputerTargetListResponse> {
    const session = await this.getComputerSession(WORKSPACE_ID, computerSessionId);
    const controller = requireDemoComputerController(session);
    return {
      computerSessionId,
      controllerGeneration: controller.controllerGeneration,
      targets: [...(this.computerTargets.get(computerSessionId) ?? [])],
    };
  }

  async observeComputerTarget(
    _workspaceId: string,
    computerSessionId: string,
    targetId: string,
  ): Promise<ComputerObservation> {
    const target = (this.computerTargets.get(computerSessionId) ?? []).find(
      (candidate) => candidate.id === targetId,
    );
    if (!target) throw new Error("Computer target not found");
    return fabricateComputerObservation(target);
  }

  async actInComputer(
    _workspaceId: string,
    computerSessionId: string,
    request: ComputerActionRequest,
  ): Promise<ComputerActionReceipt> {
    let targets = this.computerTargets.get(computerSessionId) ?? [];
    let target = targets.find((candidate) => candidate.id === request.targetId) ?? null;
    if (!target) throw new Error("Computer target not found");
    if (request.action.type === "focus") {
      const focusId = request.action.targetId;
      targets = targets.map((candidate) => ({
        ...candidate,
        focused: candidate.id === focusId,
      }));
      target = targets.find((candidate) => candidate.id === focusId) ?? target;
    } else if (request.action.type === "launch") {
      target = fabricateComputerTarget(computerSessionId, {
        id: demoUuid(),
        targetGeneration: `demo-window-${demoUuid()}`,
        applicationId: request.action.applicationId,
        title: request.action.applicationId,
      });
      targets = [...targets.map((candidate) => ({ ...candidate, focused: false })), target];
    }
    this.computerTargets.set(computerSessionId, targets);
    const now = new Date().toISOString();
    return {
      protocolVersion: 1,
      operationId: request.operationId,
      computerSessionId,
      controllerGeneration: target.controllerGeneration,
      targetId: target.id,
      state: "completed",
      dispatchedAt: now,
      settledAt: now,
      observation: fabricateComputerObservation(target),
      error: null,
    };
  }

  async getComputerActionReceipt(): Promise<ComputerActionReceipt> {
    throw new Error("The scripted computer has no unsettled operations.");
  }

  async attachComputerSession(
    _workspaceId: string,
    computerSessionId: string,
    request: ComputerSessionAttachmentRequest,
  ): Promise<ComputerSessionAttachment> {
    const session = await this.getComputerSession(WORKSPACE_ID, computerSessionId);
    const controller = requireDemoComputerController(session);
    return {
      computerSessionId,
      controllerGeneration: controller.controllerGeneration,
      targetId: request.targetId,
      stream: {
        kind: "direct_websocket",
        url: `wss://computer.invalid/${computerSessionId}/${request.targetId}`,
        protocols: ["opengeni.computer.v1", "opengeni.auth.demo-only"],
      },
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    };
  }

  async heartbeatComputerSession(
    _workspaceId: string,
    computerSessionId: string,
  ): Promise<ComputerSessionHeartbeatResponse> {
    const session = await this.getComputerSession(WORKSPACE_ID, computerSessionId);
    const controller = requireDemoComputerController(session);
    return {
      computerSessionId,
      controllerGeneration: controller.controllerGeneration,
      alive: true,
    };
  }

  async endComputerSession(
    _workspaceId: string,
    computerSessionId: string,
    request: ComputerSessionLifecycleRequest,
  ): Promise<ComputerSessionMutationResponse> {
    const current = await this.getComputerSession(WORKSPACE_ID, computerSessionId);
    const session: ComputerSession = {
      ...current,
      lifecycle: "ended",
      lastUsedAt: new Date().toISOString(),
    };
    this.computerSessions.set(computerSessionId, session);
    this.computerRevision += 1;
    return {
      session,
      operation: computerLifecycleReceipt(request.operationId, computerSessionId, "end"),
    };
  }
}
