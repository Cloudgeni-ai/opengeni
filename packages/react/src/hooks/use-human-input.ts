import type { ChatClient } from "@opengeni/sdk";
import type {
  SessionEvent,
  SessionHumanInputRequest,
  SubmitHumanInputResponseRequest,
} from "@opengeni/sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  useEmbeddedHumanInputSession,
  type EmbeddedHumanInputClientOverride,
} from "../session-context";
import { isActionableHumanInputRequest } from "../human-input";
import { AnswerNotUsedError, answerNotUsedReason, typedAnswerText } from "../answer-not-used";
import { forgetSessionHumanInputDrafts, pruneHumanInputDrafts } from "../human-input-draft-store";
import { deniesRetainedView, useRetainedSessionView } from "./session-view-cache";
import {
  projectionReadThrough,
  useDebouncedCallback,
  useMutationRunner,
  usePolledValue,
  useSessionEventTrigger,
  type SessionEventFeedOptions,
} from "./internal";

/** Events that can create, settle, or invalidate an actionable request. */
export function isHumanInputEvent(event: Pick<SessionEvent, "type">): boolean {
  return (
    event.type === "session.humanInput.requested" ||
    event.type === "user.humanInputResponse" ||
    event.type === "turn.completed" ||
    event.type === "turn.failed" ||
    event.type === "turn.cancelled"
  );
}

export type UseHumanInputRequestsOptions = EmbeddedHumanInputClientOverride<ChatClient> &
  SessionEventFeedOptions & {
    /** Optional safety-net polling. Durable events drive refresh by default. */
    pollIntervalMs?: number | undefined;
  };

export type UseHumanInputRequestsResult = {
  requests: SessionHumanInputRequest[];
  loading: boolean;
  error: Error | null;
  refresh: () => Promise<void>;
  respond: (
    requestId: string,
    response: SubmitHumanInputResponseRequest,
  ) => Promise<SessionEvent | null>;
  respondingRequestId: string | null;
  mutationError: Error | null;
  clearMutationError: () => void;
};

/**
 * Authoritative structured-human-input hook. The server's pending-request
 * table is the read model; events only trigger reconciliation. This lets an
 * embedded host use the same primitive with a shared event feed or its own SDK
 * proxy without rebuilding request lifecycle logic.
 */
export function useHumanInputRequests(
  sessionId: string | null | undefined,
  options: UseHumanInputRequestsOptions = {},
): UseHumanInputRequestsResult {
  const { client, workspaceId, registerSessionReconciler } = useEmbeddedHumanInputSession(options);
  const enabled = (options.enabled ?? true) && Boolean(sessionId);
  const load = useCallback(async (): Promise<SessionHumanInputRequest[]> => {
    if (!sessionId) return [];
    const readStartedAt = Date.now();
    const requests = await client.listHumanInputRequests(workspaceId, sessionId, {
      status: "pending",
    });
    // Unsent answers belong only to requests that are still answerable here:
    // forget drafts for requests answered elsewhere, skipped, or expired.
    const now = Date.now();
    pruneHumanInputDrafts(
      workspaceId,
      sessionId,
      requests
        .filter((request) => isActionableHumanInputRequest(request, now))
        .map((request) => request.id),
      readStartedAt,
    );
    return requests;
  }, [client, sessionId, workspaceId]);
  const state = usePolledValue(load, {
    enabled,
    pollIntervalMs: options.pollIntervalMs,
  });
  const loadedRequests = state.data;
  const refreshRequests = state.refresh;
  // A person who may no longer see this session keeps none of its unsent answers.
  const readDenied = enabled && Boolean(sessionId) && deniesRetainedView(state.error);
  useEffect(() => {
    if (readDenied && sessionId) forgetSessionHumanInputDrafts(workspaceId, sessionId);
  }, [readDenied, sessionId, workspaceId]);
  const mutation = useMutationRunner(`${workspaceId}\u0000${sessionId ?? ""}`);
  const [respondingRequestId, setRespondingRequestId] = useState<string | null>(null);
  const [deadlineVersion, setDeadlineVersion] = useState(0);
  const respondingRequestRef = useRef<string | null>(null);
  // The last send that failed without a reply. It may have been saved, so the
  // same answer again keeps its id. It can hold a secret: drop it when done.
  const unconfirmedRef = useRef<{ requestId: string; content: string; id: string } | null>(null);

  useEffect(() => {
    respondingRequestRef.current = null;
    unconfirmedRef.current = null;
    setRespondingRequestId(null);
  }, [sessionId, workspaceId]);
  useEffect(() => {
    const unconfirmed = unconfirmedRef.current;
    if (
      unconfirmed &&
      loadedRequests &&
      respondingRequestRef.current === null &&
      !loadedRequests.some((request) => request.id === unconfirmed.requestId)
    ) {
      unconfirmedRef.current = null;
    }
  }, [loadedRequests]);
  useEffect(() => {
    if (!sessionId || !enabled) return;
    return registerSessionReconciler(sessionId, "human-input", state.refresh);
  }, [enabled, registerSessionReconciler, sessionId, state.refresh]);

  const scheduleRefresh = useDebouncedCallback(() => void state.refresh());
  useSessionEventTrigger(client, workspaceId, sessionId, isHumanInputEvent, scheduleRefresh, {
    enabled,
    ...(options.events !== undefined ? { events: options.events } : {}),
    readThrough: projectionReadThrough(state.data, state.loading),
    refresh: scheduleRefresh,
  });
  // Until the first read lands, show the questions pending when this
  // conversation was last left (only when the host retains reads).
  const retainedRequests = useRetainedSessionView(
    client,
    workspaceId,
    sessionId,
    "human-input",
    state.data,
    { enabled, discard: deniesRetainedView(state.error) },
  );

  useEffect(() => {
    const now = Date.now();
    const nextDeadline = (loadedRequests ?? []).reduce<number | null>((next, request) => {
      if (request.status !== "pending" || !request.expiresAt) return next;
      const deadline = Date.parse(request.expiresAt);
      if (!Number.isFinite(deadline) || deadline <= now) return next;
      return next === null ? deadline : Math.min(next, deadline);
    }, null);
    if (nextDeadline === null) return;
    const timer = globalThis.setTimeout(
      () => {
        setDeadlineVersion((current) => current + 1);
        void refreshRequests();
      },
      Math.min(2_147_483_647, Math.max(0, nextDeadline - now + 1)),
    );
    return () => globalThis.clearTimeout(timer);
  }, [loadedRequests, refreshRequests]);

  const respond = useCallback(
    async (
      requestId: string,
      response: SubmitHumanInputResponseRequest,
    ): Promise<SessionEvent | null> => {
      if (!sessionId || respondingRequestRef.current !== null) return null;
      respondingRequestRef.current = requestId;
      setRespondingRequestId(requestId);
      const content = JSON.stringify(response);
      const previous = unconfirmedRef.current;
      const attempt =
        previous?.requestId === requestId && previous.content === content
          ? previous
          : { requestId, content, id: globalThis.crypto.randomUUID() };
      unconfirmedRef.current = attempt;
      let settled = false;
      try {
        const event = await mutation.run(async () => {
          const accepted = await client.submitHumanInputResponse(
            workspaceId,
            sessionId,
            requestId,
            response,
            { clientEventId: attempt.id },
          );
          settled = true;
          if (unconfirmedRef.current === attempt) unconfirmedRef.current = null;
          const reason = answerNotUsedReason(accepted, response, attempt.id);
          if (reason) {
            const request = (loadedRequests ?? retainedRequests)?.find(
              (each) => each.id === requestId,
            );
            throw new AnswerNotUsedError(reason, typedAnswerText(request, response));
          }
          return accepted;
        });
        if (event || settled) await state.refresh();
        return event;
      } finally {
        if (respondingRequestRef.current === requestId) {
          respondingRequestRef.current = null;
          setRespondingRequestId(null);
        }
      }
    },
    [client, loadedRequests, mutation, retainedRequests, sessionId, state, workspaceId],
  );

  const now = Date.now();
  void deadlineVersion;
  return {
    requests: [...(state.data ?? retainedRequests ?? [])]
      .filter((request) => isActionableHumanInputRequest(request, now))
      .sort(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
      ),
    loading: state.loading && retainedRequests === null,
    error: state.error,
    refresh: state.refresh,
    respond,
    respondingRequestId,
    mutationError: mutation.mutationError,
    clearMutationError: mutation.clearMutationError,
  };
}
