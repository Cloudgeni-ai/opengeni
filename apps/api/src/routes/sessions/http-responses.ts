import { UnsupportedLatencyModeError } from "@opengeni/config";
import {
  AgentConfigError,
  GitHubRepositoryUnavailableError,
  ModelPolicyRefusedError,
  ModelUnavailableError,
  type SessionAuthorizationOperation,
  SessionTargetMachineOfflineError,
} from "@opengeni/contracts";
import {
  OrgAgentSessionCreateError,
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  SessionSpawnDeniedError,
  SessionTenancyManagedHumanRequiredError,
  SessionTenancyPersistenceOutcomeUnknownError,
  SessionUsageLimitHttpError,
  sessionSpawnDenialEnvelope,
} from "@opengeni/core";
import {
  ChannelNotFoundError,
  NewSessionDraftConflictError,
  PersonalSessionInitiatorRequiredError,
  QueueCommandConflictError,
  SessionAgentNotFoundError,
  SessionAgentRequiresPrivateChatError,
  SessionCommandIdempotencyError,
  SessionControlConflictError,
  SessionCreateConnectionSelectionUnavailableError,
  type SessionForkPointRefusal,
  SessionTenancyAccessError,
  SessionTenancyConflictError,
  SessionTenancyInvalidRequestError,
  SessionTenancyNotActivatedError,
  SessionVisibilityWorkConflictError,
  StopNeedsConfirmationError,
  nestedPostgresSqlState,
} from "@opengeni/db";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { ZodError } from "zod";
import { ApiHttpError } from "../../http/api-error";
import { zodErrorFields } from "./projection";

/**
 * Map every mounted session-addressed HTTP path to the host-neutral operation
 * the embedding port authorizes. Returning null is deliberately fail-closed in
 * host-managed mode; standalone deployments never consult this classifier.
 */
export function sessionAuthorizationOperationForHttp(
  method: string,
  pathname: string,
  sessionId: string,
): SessionAuthorizationOperation | null {
  const marker = `/sessions/${sessionId}`;
  const markerAt = pathname.indexOf(marker);
  if (markerAt < 0) return null;
  const suffix = pathname.slice(markerAt + marker.length);
  const verb = method.toUpperCase();

  if (suffix === "") {
    if (verb === "GET") return "session.read";
    if (verb === "PATCH") return "session.title.write";
    if (verb === "DELETE") return "session.delete";
    return null;
  }
  if (suffix === "/pin" && verb === "PUT") return "session.pin.write";
  if (suffix === "/attention" && verb === "PUT") return "session.attention.write";
  if (suffix === "/archive" && verb === "PUT") return "session.archive.write";
  if (suffix === "/retention" && verb === "PUT") return "session.retention.write";
  if (suffix === "/model-settings" && verb === "PUT") return "session.model.write";
  // Changes what the agent may ask and wait for, like its tools.
  if (suffix === "/unattended" && verb === "PUT") return "session.tool_policy.write";
  // Task usage limit: read with the session; change as a control write
  // (the route additionally admits only a person or the host server key).
  if (suffix === "/usage-limit") {
    if (verb === "GET") return "session.read";
    if (verb === "PUT") return "session.control";
    return null;
  }
  if (suffix === "/visibility" && verb === "PUT") return "session.visibility.write";
  // Owner-only preview of the same change: identical authority to making it.
  if (suffix === "/visibility/preview" && verb === "GET") return "session.visibility.write";
  if (suffix === "/forks" && verb === "POST") return "session.fork.create";
  // A read-only link anyone holding it can open: reading the state is a read,
  // creating, refreshing or stopping it is its own operation.
  if (suffix === "/share-link") {
    if (verb === "GET") return "session.read";
    if (verb === "PUT" || verb === "DELETE") return "session.share_link.write";
    return null;
  }
  // The Linked panel: reading it is a read; adding or removing a link is a
  // control write, like the agent's own link tools.
  if (suffix === "/links") {
    if (verb === "GET") return "session.read";
    if (verb === "POST") return "session.control";
    return null;
  }
  if (/^\/links\/[^/]+$/.test(suffix) && verb === "DELETE") return "session.control";
  // A linked pull request's details (files, commits, discussion, checks): a read.
  if (/^\/links\/[^/]+\/pull-request$/.test(suffix) && verb === "GET") return "session.read";
  if (suffix === "/channel" && verb === "PUT") return "session.channel.write";
  if (suffix === "/tool-policy" && verb === "PUT") return "session.tool_policy.write";
  // Stands in for the person's own next message, so it needs the same access.
  if (suffix === "/capability-continuations" && verb === "POST") return "session.append";
  if (suffix === "/agent" && verb === "PUT") return "session.tool_policy.write";
  // A guided agent setup kept on the chat: reading it is a read; changing it
  // or turning its agent on changes what the chat may use, like its tools.
  if (suffix === "/agent-setup") {
    if (verb === "GET") return "session.read";
    if (verb === "PUT") return "session.tool_policy.write";
    return null;
  }
  if (suffix === "/agent-setup/activate" && verb === "POST") return "session.tool_policy.write";
  if (suffix === "/skills" && verb === "PUT") return "session.tool_policy.write";
  if (suffix === "/resources/remove" && verb === "POST") return "session.resources.write";
  if (suffix === "/admin-access") {
    if (verb === "GET") return "session.read";
    if (verb === "PUT" || verb === "DELETE") return "session.tool_policy.write";
    return null;
  }
  if (suffix === "/workspace-access" && verb === "PUT") return "session.tool_policy.write";
  // Approves an action too, which the route checks as well.
  if (suffix === "/workspace-access/approvals" && verb === "POST") {
    return "session.tool_policy.write";
  }
  if (suffix === "/mcp-credentials/rotate" && verb === "POST")
    return "session.mcp.credentials.rotate";
  if (/^\/mcp-servers\/[^/]+\/approval-policy$/.test(suffix) && verb === "PATCH") {
    return "session.mcp.approval_policy.write";
  }
  if (suffix === "/lineage" && verb === "GET") return "session.lineage.read";
  if (suffix === "/background-commands" && verb === "GET") return "session.read";
  if (suffix === "/model-context" && verb === "GET") return "session.read";
  if (suffix === "/details" && verb === "GET") return "session.read";
  if (suffix === "/configuration" && verb === "GET") return "session.tool_policy.write";
  if (/^\/tool-reviews\/[^/]+(?:\/details)?$/.test(suffix) && verb === "GET") return "session.read";
  if (suffix === "/codex-accounts" && verb === "GET") return "session.read";
  if (/^\/background-commands\/[^/]+$/.test(suffix) && verb === "DELETE") {
    return "session.control";
  }
  if (suffix === "/codex-account" && verb === "POST") {
    return "session.model_account.write";
  }
  // The provider-neutral account choice (any provider) and the older
  // per-provider pin share one internal operation. Core adapts its name at the
  // host boundary according to the authorization port's explicit capability.
  if (suffix === "/model-account") {
    if (verb === "GET") return "session.read";
    if (verb === "PUT") return "session.model_account.write";
    return null;
  }
  // Preparing a connection in advance is part of starting a call.
  if (
    (suffix === "/realtime/webrtc" || suffix === "/realtime/webrtc/connections") &&
    verb === "POST"
  ) {
    return "session.realtime.start";
  }
  if (
    (suffix === "/realtime/websocket" ||
      suffix === "/realtime/gateway" ||
      suffix === "/realtime/supergrok") &&
    verb === "POST"
  ) {
    return "session.realtime.start";
  }
  if (suffix === "/realtime" && verb === "POST") {
    return "session.realtime.start";
  }
  if (/^\/realtime\/[^/]+\/heartbeat$/.test(suffix) && verb === "PATCH") {
    return "session.realtime.control";
  }
  if (/^\/realtime\/[^/]+\/sync$/.test(suffix) && verb === "POST") {
    return "session.realtime.control";
  }
  if (/^\/realtime\/[^/]+\/spoken-stop(?:\/ended)?$/.test(suffix) && verb === "POST") {
    return "session.realtime.control";
  }
  if (
    /^\/realtime\/[^/]+\/connections\/[^/]+\/(?:activate|release)$/.test(suffix) &&
    verb === "POST"
  ) {
    return "session.realtime.control";
  }
  // The call's recording for the chat's agent; only the call's owner creates it.
  if (/^\/realtime\/[^/]+\/recording$/.test(suffix) && verb === "POST") {
    return "session.realtime.control";
  }
  if (/^\/realtime\/[^/]+$/.test(suffix) && verb === "DELETE") {
    return "session.realtime.control";
  }
  if (suffix === "/goal") {
    return verb === "GET"
      ? "session.goal.read"
      : ["PATCH", "DELETE"].includes(verb)
        ? "session.goal.write"
        : null;
  }
  if (suffix === "/goal/revisions" && verb === "GET") return "session.goal.read";
  if (suffix === "/goal/revisions/page" && verb === "GET") return "session.goal.read";
  if (/^\/goal\/revisions\/[^/]+\/apply$/.test(suffix) && verb === "POST") {
    return "session.goal.write";
  }
  if (/^\/goal\/revisions\/[^/]+\/(reject|rollback)$/.test(suffix) && verb === "POST") {
    return "session.goal.write";
  }
  if (suffix === "/context/clear" || suffix === "/context/compact") {
    return verb === "POST" ? "session.context.write" : null;
  }
  if (suffix === "/events/stream" && verb === "GET") return "session.stream.read";
  if (suffix === "/tool-event-bindings" && verb === "POST") return "session.events.read";
  if (/^\/events\/[^/]+\/message-preview$/.test(suffix) && verb === "GET")
    return "session.events.read";
  if (suffix === "/events") {
    if (verb === "GET") return "session.events.read";
    if (verb === "POST") return "session.append";
    return null;
  }
  if (suffix === "/turns" && verb === "GET") return "session.turns.read";
  if (suffix === "/queue" && verb === "GET") return "session.queue.read";
  if (suffix.startsWith("/queue/") && verb === "POST") return "session.queue.control";
  if (suffix === "/composer-draft") {
    if (verb === "GET") return "session.composer.read";
    if (verb === "PUT") return "session.composer.write";
    return null;
  }
  // Same HTTP gate as POST /events. Delivery `steer` is re-authorized inside
  // acceptSessionUserMessageWithOutcome after the body is parsed.
  if (suffix === "/composer-draft/submit" && verb === "POST") return "session.append";
  if (suffix === "/control" && verb === "POST") return "session.control";
  if (suffix === "/retry" && verb === "POST") return "session.control";
  if (suffix === "/sandbox-recovery" && ["GET", "POST"].includes(verb)) return "session.control";
  // Same gate as POST /events: `add_or_send` needs only what a Send needs.
  // `steer` and `steer_or_send` are re-authorized as `session.steer` inside
  // acceptSessionUserMessageWithOutcome after the body is parsed.
  if (suffix === "/steer" && verb === "POST") return "session.append";
  if (suffix === "/human-input-requests" && verb === "GET") {
    return "session.human_input.read";
  }
  if (suffix.startsWith("/human-input-requests/") && verb === "GET") {
    return "session.human_input.read";
  }
  if (suffix === "/stream-capabilities" && verb === "GET") return "session.viewer.read";
  if (suffix === "/stream-capabilities/acknowledge" && verb === "POST") {
    return "session.stream.acknowledge";
  }
  if (suffix === "/viewers" && verb === "POST") return "session.viewer.control";
  if (suffix.startsWith("/viewers/") && ["POST", "DELETE"].includes(verb)) {
    return "session.viewer.control";
  }
  if (
    suffix === "/fs/list" ||
    suffix === "/fs/list-batch" ||
    suffix === "/fs/read" ||
    suffix === "/fs/read-workspace"
  ) {
    return verb === "POST" ? "session.files.read" : null;
  }
  if (suffix === "/artifacts/publish" && verb === "POST") return "session.files.write";
  if (suffix.startsWith("/artifact-associations/") && verb === "GET") return "session.read";
  if (["/fs/write", "/fs/delete", "/fs/move", "/fs/mkdir"].includes(suffix)) {
    return verb === "POST" ? "session.files.write" : null;
  }
  if (suffix.startsWith("/git/") && verb === "POST") return "session.git.read";
  if ((suffix === "/workspace/capture" || suffix === "/workspace/capture/file") && verb === "GET") {
    return "session.capture.read";
  }
  if (suffix === "/terminal/exec" && verb === "POST") return "session.terminal.control";
  if (suffix === "/terminal/pty" && verb === "POST") return "session.terminal.control";
  if (suffix.startsWith("/terminal/pty/") && verb === "POST") {
    return "session.terminal.control";
  }
  return null;
}

export function sessionAuthorizationHttpError(error: unknown): HTTPException {
  if (error instanceof SessionAuthorizationDeniedError) {
    return new HTTPException(404, { message: "session not found" });
  }
  if (error instanceof SessionAuthorizationUnavailableError) {
    return new HTTPException(503, {
      message: "session authorization is unavailable",
    });
  }
  if (error instanceof HTTPException) return error;
  throw error;
}

const SESSION_FORK_POINT_REFUSAL_MESSAGES: Record<SessionForkPointRefusal, string> = {
  message_unavailable:
    "Only your messages and the agent's replies can be fork points. Choose one of those, or fork the whole session.",
  boundary_not_retained:
    "This message can't be matched to a point in the conversation the agent saw, so it can't be a fork point. Choose a nearby message, or fork the whole session.",
  history_compacted:
    "The conversation up to this message was compacted, so it can't be copied as it was then. Choose a more recent message, or fork the whole session.",
  unfinished_tool_exchange:
    "The agent was still waiting for a tool result at this message. Choose a later message, or fork the whole session.",
};

export function sessionTenancyHttpError(error: unknown): Error {
  if (error instanceof SessionAgentRequiresPrivateChatError) {
    return new ApiHttpError(409, {
      code: "conflict",
      message: error.message,
      retryable: false,
      details: { code: "agent_requires_private_chat" },
    });
  }
  if (error instanceof SessionTenancyManagedHumanRequiredError) {
    return new ApiHttpError(403, {
      code: "forbidden",
      message: "Session tenancy mutations require the owning managed-human session.",
      retryable: false,
    });
  }
  if (
    error instanceof SessionTenancyNotActivatedError ||
    nestedPostgresSqlState(error) === "P0793"
  ) {
    return new ApiHttpError(409, {
      code: "conflict",
      message: "Only-me chats are not enabled for this organization.",
      retryable: false,
      details: { reason: "not_activated" },
    });
  }
  if (error instanceof SessionTenancyConflictError) {
    return new ApiHttpError(409, {
      code: error.reason === "operation_reuse" ? "idempotency_conflict" : "conflict",
      message:
        error.reason === "not_quiescent"
          ? "The session must be fully quiescent before this change."
          : error.reason === "authority_epoch"
            ? "The session authority changed before this operation committed."
            : "The idempotency key was already used with different input.",
      retryable: false,
      details: {
        reason: error.reason,
        ...(error.blocker ? { blocker: error.blocker } : {}),
      },
    });
  }
  if (error instanceof SessionVisibilityWorkConflictError) {
    return new ApiHttpError(409, {
      code: "conflict",
      message:
        error.reason === "active_work"
          ? "The chat has work in progress. Send stopActiveWork to stop it and make the change."
          : "The chat's work is still stopping. Retry with the same idempotency key.",
      retryable: error.reason === "stopping_active_work",
      details: {
        reason: error.reason,
        runningTurnCount: error.work.runningTurnCount,
        queuedTurnCount: error.work.queuedTurnCount,
        activeGoal: error.work.activeGoal,
        liveVoice: error.work.liveVoice,
        otherPeoplePendingUpdateCount: error.work.otherPeoplePendingUpdateCount,
        otherPeopleAccountChoiceCount: error.work.otherPeopleAccountChoiceCount,
      },
    });
  }
  if (
    error instanceof SessionTenancyAccessError ||
    error instanceof SessionAuthorizationDeniedError
  ) {
    return new ApiHttpError(404, {
      code: "not_found",
      message: "Session not found.",
      retryable: false,
    });
  }
  if (error instanceof SessionTenancyInvalidRequestError) {
    if (error.forkPointRefusal) {
      return new ApiHttpError(422, {
        code: "validation_failed",
        message: SESSION_FORK_POINT_REFUSAL_MESSAGES[error.forkPointRefusal],
        retryable: false,
        details: { reason: `fork_point_${error.forkPointRefusal}` },
      });
    }
    return new ApiHttpError(422, {
      code: "validation_failed",
      message: "Invalid session tenancy request.",
      retryable: false,
    });
  }
  if (error instanceof SessionTenancyPersistenceOutcomeUnknownError) {
    return new ApiHttpError(503, {
      code: "upstream_unavailable",
      message:
        "The session tenancy mutation outcome is unknown. Retry with the same idempotency key.",
      retryable: true,
      outcomeUnknown: true,
    });
  }
  if (error instanceof SessionAuthorizationUnavailableError) {
    return sessionAuthorizationHttpError(error);
  }
  return error instanceof Error ? error : new Error("Unknown session tenancy error");
}

export function sessionCreateErrorResponse(c: Context, error: unknown): Response {
  if (error instanceof OrgAgentSessionCreateError) {
    // An organization agent the create named, in this route's envelope:
    // `details.code` is one of ORG_AGENT_ERROR_CODES.
    return c.json(
      {
        code: error.httpStatus === 403 ? "SESSION_CREATE_FORBIDDEN" : "SESSION_CREATE_REJECTED",
        message: error.message,
        details: { code: error.code },
      },
      error.httpStatus,
    );
  }
  if (error instanceof SessionUsageLimitHttpError) {
    // a create-time usage limit the caller may not set (agents and
    // children) or that this server does not accept yet (producer flag off).
    return c.json(
      {
        code: error.status === 403 ? "SESSION_CREATE_FORBIDDEN" : "SESSION_CREATE_REJECTED",
        message: error.message,
        details: { code: error.code },
      },
      error.status as 403 | 404 | 409 | 422 | 503,
    );
  }
  if (error instanceof UnsupportedLatencyModeError) {
    return c.json(
      {
        code: "SESSION_CREATE_REJECTED",
        message: error.message,
        details: {
          code: error.code,
          modelId: error.modelId,
          latencyMode: error.latencyMode,
          allowedLatencyModes: [...error.allowedLatencyModes],
        },
      },
      422,
    );
  }
  if (error instanceof SessionCreateConnectionSelectionUnavailableError) {
    return c.json({ code: error.code, message: error.message, retryable: false }, 409);
  }
  if (error instanceof SessionTenancyManagedHumanRequiredError) {
    return c.json(
      {
        code: "SESSION_CREATE_FORBIDDEN",
        message: "Only managed-account users can create an Only-me session.",
      },
      403,
    );
  }
  if (
    error instanceof SessionTenancyNotActivatedError ||
    nestedPostgresSqlState(error) === "P0793"
  ) {
    return c.json(
      {
        code: "SESSION_TENANCY_NOT_ACTIVATED",
        message: "Private sessions are not enabled for this organization.",
      },
      409,
    );
  }
  if (error instanceof SessionAgentNotFoundError) {
    return c.json(
      {
        code: "SESSION_CREATE_REJECTED",
        message: error.message,
        details: {
          code:
            error.reason === "requires_private_chat"
              ? "agent_requires_private_chat"
              : error.reason === "child_chat"
                ? "agent_child_chat"
                : "agent_not_found",
        },
      },
      422,
    );
  }
  if (error instanceof ChannelNotFoundError) {
    // Covers the create-vs-channel-delete race the pre-validation cannot: the
    // insert's FK rejection surfaces as the same 422 an unknown id gets.
    return c.json({ code: "SESSION_CREATE_REJECTED", message: error.message }, 422);
  }
  if (error instanceof SessionSpawnDeniedError) {
    return c.json(
      sessionSpawnDenialEnvelope(error),
      error.denial.code === "nested_agent_depth_override_forbidden" ? 403 : 409,
    );
  }
  if (error instanceof ZodError) {
    return c.json(
      {
        code: "INVALID_SESSION_CREATE_REQUEST",
        message: `Invalid session create request: ${zodErrorFields(error)} failed schema validation`,
      },
      422,
    );
  }
  if (
    error instanceof HTTPException &&
    error.status === 409 &&
    error.cause instanceof NewSessionDraftConflictError
  ) {
    return c.json(
      {
        code: "NEW_SESSION_DRAFT_CONFLICT",
        message: error.cause.message,
        currentRevision: error.cause.currentRevision,
      },
      409,
    );
  }
  if (
    error instanceof HTTPException &&
    error.status === 422 &&
    error.cause instanceof AgentConfigError
  ) {
    // Typed agent-configuration failure: the specific code is details.code.
    return c.json(
      {
        code: "SESSION_CREATE_REJECTED",
        message: error.message,
        details: {
          code: error.cause.code,
          ...(error.cause.capability ? { capability: error.cause.capability } : {}),
        },
      },
      422,
    );
  }
  if (
    error instanceof HTTPException &&
    error.status === 422 &&
    error.cause instanceof ModelUnavailableError
  ) {
    // Typed like every other route's refusal, so the composer can say the
    // model is unavailable instead of "check your input".
    return c.json(
      {
        code: "SESSION_CREATE_REJECTED",
        message: error.message,
        details: { code: error.cause.code, modelId: error.cause.modelId },
      },
      422,
    );
  }
  if (
    error instanceof HTTPException &&
    error.status === 422 &&
    error.cause instanceof ModelPolicyRefusedError
  ) {
    return c.json(
      {
        code: "SESSION_CREATE_REJECTED",
        message: error.message,
        details: {
          code: error.cause.code,
          modelId: error.cause.modelId,
          reason: error.cause.reason,
        },
      },
      422,
    );
  }
  if (
    error instanceof HTTPException &&
    error.status === 422 &&
    error.cause instanceof GitHubRepositoryUnavailableError
  ) {
    return c.json(
      {
        code: "SESSION_CREATE_REJECTED",
        message: error.message,
        details: { code: error.cause.code, repositories: [...error.cause.repositories] },
      },
      422,
    );
  }
  if (
    error instanceof HTTPException &&
    error.status === 422 &&
    error.cause instanceof SessionTargetMachineOfflineError
  ) {
    // The new chat's machine is known but not connected: name it, so the
    // composer can say which machine to reconnect or replace.
    return c.json(
      {
        code: "SESSION_CREATE_REJECTED",
        message: error.message,
        details: {
          code: error.cause.code,
          sandboxId: error.cause.sandboxId,
          machineName: error.cause.machineName,
        },
      },
      422,
    );
  }
  if (error instanceof HTTPException && error.status === 422) {
    return c.json(
      {
        code: "SESSION_CREATE_REJECTED",
        message: error.message,
      },
      422,
    );
  }
  if (error instanceof HTTPException && error.status === 409) {
    return c.json(
      {
        code: "SESSION_CREATE_CONFLICT",
        message: error.message,
      },
      409,
    );
  }
  throw error;
}

export function commandConflictResponse(c: Context, error: unknown): Response {
  if (error instanceof QueueCommandConflictError) {
    return c.json({ code: error.code, message: error.message, current: error.current }, 409);
  }
  if (error instanceof SessionControlConflictError) {
    return c.json({ code: error.code, message: error.message }, 409);
  }
  if (error instanceof StopNeedsConfirmationError) {
    return c.json(
      {
        code: error.code,
        message: error.message,
        details: {
          subSessionCount: error.subSessionCount,
          backgroundCommandCount: error.backgroundCommandCount,
        },
      },
      409,
    );
  }
  if (error instanceof SessionCommandIdempotencyError) {
    return c.json({ code: error.code, message: error.message }, 409);
  }
  if (error instanceof PersonalSessionInitiatorRequiredError) {
    return c.json({ code: error.code, message: error.message }, 403);
  }
  throw error;
}
