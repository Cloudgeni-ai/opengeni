import type {
  CompactSessionContextResult,
  ComposerDraft,
  ContinueSessionWaitingWorkResponse,
  DeleteSessionQueueItemRequest,
  EditSessionQueueItemRequest,
  MoveSessionQueueItemRequest,
  SandboxRecoveryProjection,
  SandboxRecoveryRequest,
  SandboxRecoveryResponse,
  SaveComposerDraftRequest,
  SessionCommandReceipt,
  SessionControlResponse,
  SessionEvent,
  SessionPromptRouting,
  SessionQueueMutationResponse,
  SessionQueueSnapshot,
  SessionRetryRequest,
  SessionRetryResponse,
  SessionTurn,
  SteerSessionQueueItemRequest,
  SubmitComposerDraftRequest,
  SubmitComposerDraftResponse,
  WorkspaceInferenceControlResponse,
} from "../types";
import {
  rejectsMessageTimeZoneField,
  withMessageTimeZone,
  withoutMessageTimeZone,
} from "./message-time-zone";
import type { GetSessionOptions, OpenGeniRequestOptions } from "./options";
import { type SendMessageInput, assertNoMessageTools, sessionPath } from "./requests";
import { ScheduledTasksApi } from "./scheduled-tasks";

export type SteerMessageResult = {
  /** The accepted `user.message` event. */
  accepted: SessionEvent;
  /** The exact turn created for this message in the same server transaction. */
  turn: SessionTurn;
  /** Durable proof that this exact operation committed. */
  receipt: SessionCommandReceipt;
  /** Server-owned destination at admission time. */
  routing: SessionPromptRouting;
  /** Number of live attempts durably asked to stop by this atomic Steer. */
  interruptionCount: number;
  /**
   * The chat runs on another person's personal machine, so the message waits
   * for its owner instead of steering: the owner's next message brings it to
   * the agent, or it runs once the chat moves to a machine you may use. Older
   * servers omit it.
   */
  waitsForMachineOwner?: boolean | undefined;
  /** True when this response came from the command's immutable idempotency receipt. */
  replay: boolean;
};

/** Queue, drafts, pause and resume, retries and context controls of a session. @internal */
export class SessionControlApi extends ScheduledTasksApi {
  /**
   * As the owner of the personal machine a chat runs on, let the agent
   * continue with other people's waiting results (see
   * `SessionMachineAccess.waitingWork`) under your own authority. Resume the
   * blocked chat afterwards so it runs.
   */
  async continueSessionWaitingWork(
    workspaceId: string,
    sessionId: string,
  ): Promise<ContinueSessionWaitingWorkResponse> {
    return await this.requestJson<ContinueSessionWaitingWorkResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/waiting-work/continue`,
      {},
    );
  }

  async pauseSession(
    workspaceId: string,
    sessionId: string,
    options: {
      reason?: string;
      clientEventId?: string;
      expectedControlEtag?: string;
    } = {},
  ): Promise<SessionControlResponse> {
    return await this.controlSession(workspaceId, sessionId, {
      action: "pause",
      clientEventId: options.clientEventId ?? crypto.randomUUID(),
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.expectedControlEtag ? { expectedControlEtag: options.expectedControlEtag } : {}),
    });
  }

  /**
   * Stop what the session and the sessions it started are doing now. The
   * running response ends as stopped, questions and approvals close, an
   * active goal pauses and queued messages return to the composer of whoever
   * sent them.
   * The session is not paused: nothing starts again until a new message.
   *
   * With `expectOnlyReply`, it stops only when all it would end is the
   * session's own reply. If sub-sessions are working or background commands
   * run in the session or its sub-sessions, nothing stops and it throws an
   * `OpenGeniApiError` with status 409, code `stop_needs_confirmation` and
   * `details.subSessionCount` / `details.backgroundCommandCount`; read them
   * with `stopNeedsConfirmation`.
   */
  async stopSession(
    workspaceId: string,
    sessionId: string,
    options: { reason?: string; clientEventId?: string; expectOnlyReply?: boolean } = {},
  ): Promise<SessionControlResponse> {
    // The same control route; controlSession's own signature stays unchanged.
    return await this.requestSessionCommand<SessionControlResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/control`,
      {
        action: "stop",
        clientEventId: options.clientEventId ?? crypto.randomUUID(),
        ...(options.reason ? { reason: options.reason } : {}),
        ...(options.expectOnlyReply === true ? { expectOnlyReply: true } : {}),
      },
    );
  }

  /**
   * Read the session's prompt queue. Concurrent reads share one request; pass
   * `fresh` after a change you observed so the read starts no earlier than
   * this call instead of joining an older one still in flight.
   */
  async getQueue(
    workspaceId: string,
    sessionId: string,
    options: GetSessionOptions = {},
  ): Promise<SessionQueueSnapshot> {
    const path = `${sessionPath(workspaceId, sessionId)}/queue`;
    return await this.sharedRead(
      path,
      () => this.requestSessionCommand<SessionQueueSnapshot>("GET", path),
      options,
    );
  }

  async moveQueueItem(
    workspaceId: string,
    sessionId: string,
    turnId: string,
    request: MoveSessionQueueItemRequest,
  ): Promise<SessionQueueMutationResponse> {
    return await this.requestSessionCommand<SessionQueueMutationResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/queue/${turnId}/move`,
      request,
    );
  }

  async editQueueItem(
    workspaceId: string,
    sessionId: string,
    turnId: string,
    request: EditSessionQueueItemRequest,
  ): Promise<SessionQueueMutationResponse> {
    return await this.requestSessionCommand<SessionQueueMutationResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/queue/${turnId}/edit`,
      request,
    );
  }

  async steerQueueItem(
    workspaceId: string,
    sessionId: string,
    turnId: string,
    request: SteerSessionQueueItemRequest,
  ): Promise<SessionQueueMutationResponse> {
    return await this.requestSessionCommand<SessionQueueMutationResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/queue/${turnId}/steer`,
      request,
    );
  }

  async deleteQueueItem(
    workspaceId: string,
    sessionId: string,
    turnId: string,
    request: DeleteSessionQueueItemRequest,
  ): Promise<SessionQueueMutationResponse> {
    return await this.requestSessionCommand<SessionQueueMutationResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/queue/${turnId}/delete`,
      request,
    );
  }

  async getComposerDraft(
    workspaceId: string,
    sessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComposerDraft> {
    return await this.requestSessionCommand<ComposerDraft>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/composer-draft`,
      undefined,
      options,
    );
  }

  async saveComposerDraft(
    workspaceId: string,
    sessionId: string,
    request: SaveComposerDraftRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComposerDraft> {
    return await this.requestSessionCommand<ComposerDraft>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/composer-draft`,
      request,
      options,
    );
  }

  async submitComposerDraft(
    workspaceId: string,
    sessionId: string,
    request: SubmitComposerDraftRequest,
  ): Promise<SubmitComposerDraftResponse> {
    return await this.requestSessionCommand<SubmitComposerDraftResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/composer-draft/submit`,
      withMessageTimeZone(request, this.options.messageTimeZone).body,
    );
  }

  /** Inspect bounded checkpoint recovery eligibility without changing session state. */
  async getSandboxRecovery(
    workspaceId: string,
    sessionId: string,
  ): Promise<SandboxRecoveryProjection> {
    return this.requestJson("GET", `${sessionPath(workspaceId, sessionId)}/sandbox-recovery`);
  }

  /** Restore only the explicitly selected checkpoint; never retry a command. */
  async recoverSandbox(
    workspaceId: string,
    sessionId: string,
    request: SandboxRecoveryRequest,
  ): Promise<SandboxRecoveryResponse> {
    return this.requestSessionCommand(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/sandbox-recovery`,
      request,
    );
  }

  /** Retry the exact failed turn. Keep clientEventId unchanged on transport retries. */
  async retrySession(
    workspaceId: string,
    sessionId: string,
    request: SessionRetryRequest,
  ): Promise<SessionRetryResponse> {
    return await this.requestSessionCommand<SessionRetryResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/retry`,
      request,
    );
  }

  async controlSession(
    workspaceId: string,
    sessionId: string,
    request: {
      action: "pause" | "resume" | "cancel";
      reason?: string;
      clientEventId: string;
      expectedControlEtag?: string;
    },
  ): Promise<SessionControlResponse> {
    return await this.requestSessionCommand<SessionControlResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/control`,
      request,
    );
  }

  async resumeSession(
    workspaceId: string,
    sessionId: string,
    options: {
      reason?: string;
      clientEventId?: string;
      expectedControlEtag?: string;
    } = {},
  ): Promise<SessionControlResponse> {
    return await this.controlSession(workspaceId, sessionId, {
      action: "resume",
      clientEventId: options.clientEventId ?? crypto.randomUUID(),
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.expectedControlEtag ? { expectedControlEtag: options.expectedControlEtag } : {}),
    });
  }

  /**
   * Terminally cancel a session subtree. Unlike pause, cancellation drains
   * queued work and permanently fences new prompts for the session and every
   * descendant.
   */
  async cancelSession(
    workspaceId: string,
    sessionId: string,
    options: {
      reason?: string;
      clientEventId?: string;
      expectedControlEtag?: string;
    } = {},
  ): Promise<SessionControlResponse> {
    return await this.controlSession(workspaceId, sessionId, {
      action: "cancel",
      clientEventId: options.clientEventId ?? crypto.randomUUID(),
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.expectedControlEtag ? { expectedControlEtag: options.expectedControlEtag } : {}),
    });
  }

  async setWorkspacePauseTimer(
    workspaceId: string,
    request: import("../types").WorkspacePauseTimerRequest,
  ): Promise<{ ok: boolean }> {
    return await this.requestJson("POST", `/v1/workspaces/${workspaceId}/pause-timer`, request);
  }

  async setWorkspaceInferenceState(
    workspaceId: string,
    request: {
      action: "pause" | "resume";
      reason?: string;
      clientEventId: string;
      expectedRevision?: number;
    },
  ): Promise<WorkspaceInferenceControlResponse> {
    return await this.requestJson<WorkspaceInferenceControlResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/inference-control`,
      request,
    );
  }

  /**
   * Steer: atomically put this prompt at the head and supersede the current
   * inference. The client performs one request and renders server order.
   *
   * `options.delivery: "steer_or_send"` lets the server decide atomically
   * with the session's turn state: it steers while a turn runs (or is about
   * to start) and otherwise sends, so the message reaches a running turn
   * however stale your view of the session is. The response's `routing` says
   * which: `accepted_for_steering` for a Steer, otherwise a Send. Servers
   * older than this option reject it with a 422 that names `delivery`.
   *
   * `options.delivery: "add_or_send"` adds the message to the running turn
   * without replacing it: that turn reads it at its next model step, after
   * the step in flight, and keeps its pending approvals and questions. It
   * needs only Send's permission and is never a Steer. The response's `turn`
   * is the message's own turn: when the running turn reads it, that turn ends
   * `superseded` with `targetTurnId` (and `metadata.addToTurnId`) naming the
   * running turn, whose answer covers the message; otherwise (no turn
   * running, another sender's or settings' turn, or the turn ended first) it
   * runs as its own turn, exactly like a Send. Servers older than this
   * option reject it with a 422 that names `delivery`; send it with
   * `sendMessage` then.
   */
  async steerMessage(
    workspaceId: string,
    sessionId: string,
    message: string | SendMessageInput,
    options: { delivery?: "steer" | "steer_or_send" | "add_or_send" | undefined } = {},
  ): Promise<SteerMessageResult> {
    const text = typeof message === "string" ? { text: message } : message;
    assertNoMessageTools(text);
    const input = options.delivery === undefined ? text : { ...text, delivery: options.delivery };
    const path = `${sessionPath(workspaceId, sessionId)}/steer`;
    const { body, automatic } = withMessageTimeZone(input, this.options.messageTimeZone);
    try {
      return await this.requestSessionCommand<SteerMessageResult>("POST", path, body);
    } catch (error) {
      if (!automatic || !rejectsMessageTimeZoneField(error)) throw error;
      return await this.requestSessionCommand<SteerMessageResult>(
        "POST",
        path,
        withoutMessageTimeZone(body),
      );
    }
  }

  /**
   * Clear the session's conversation context. Destructive and audit-preserving:
   * the server supersedes (never deletes) the live history and emits a
   * `session.context.cleared` event. Refused (409) while a turn is in flight or
   * awaiting action. `confirm:true` is sent so an accidental call cannot wipe
   * context — the destructive intent is explicit on the wire.
   */
  async clearSessionContext(workspaceId: string, sessionId: string): Promise<void> {
    await this.requestVoid("POST", `${sessionPath(workspaceId, sessionId)}/context/clear`, {
      confirm: true,
    });
  }

  /** Request one durable portable compaction at the next safe model boundary. */
  async compactSessionContext(
    workspaceId: string,
    sessionId: string,
  ): Promise<CompactSessionContextResult> {
    return await this.requestJson<CompactSessionContextResult>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/context/compact`,
      {},
    );
  }
}
