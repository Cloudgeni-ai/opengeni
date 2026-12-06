import type { ChatClient } from "@opengeni/sdk";
import type {
  LatencyMode,
  ReasoningEffort,
  SessionEvent,
  SessionTurn,
  SessionModelAccountChoiceResponse,
} from "@opengeni/sdk";
import { useCallback, useEffect, useRef } from "react";
import { useOpenGeni, type ClientOverride } from "../session-context";
import {
  projectionReadThrough,
  usePolledValue,
  useSessionEventTrigger,
  type SessionEventFeedOptions,
} from "./internal";

/** Refresh when a turn actually admits — not on composer picker / queue-only changes. */
export function isLastStartedTurnPolicyEvent(event: Pick<SessionEvent, "type">): boolean {
  return event.type === "turn.started";
}

export type LastStartedTurnPolicy = {
  model: string;
  reasoningEffort: ReasoningEffort;
  latencyMode: LatencyMode;
  turnId: string;
};

export type UseLastStartedTurnPolicyOptions = ClientOverride<ChatClient> &
  SessionEventFeedOptions & {
    pollIntervalMs?: number | undefined;
    /** Project the last lease-backed serving model without changing the accepted policy. */
    includeServingModel?: boolean | undefined;
  };

export type UseLastStartedTurnPolicyResult = {
  /** Null until some turn has durably emitted `turn.started`. */
  policy: LastStartedTurnPolicy | null;
  loading: boolean;
  error: Error | null;
  refresh: () => Promise<void>;
};

function policyFromTurn(turn: SessionTurn | null | undefined): LastStartedTurnPolicy | null {
  if (!turn) return null;
  return {
    model: turn.model,
    reasoningEffort: turn.reasoningEffort,
    latencyMode: turn.latencyMode,
    turnId: turn.id,
  };
}

/** Never project an earlier turn's selection onto newly admitted work. */
export function withServingModel(
  policy: LastStartedTurnPolicy | null,
  serving: SessionModelAccountChoiceResponse["serving"],
): LastStartedTurnPolicy | null {
  if (!policy || !serving || serving.turnId !== policy.turnId) return policy;
  return {
    turnId: policy.turnId,
    model: serving.modelId,
    reasoningEffort: serving.reasoningEffort,
    latencyMode: serving.latencyMode,
  };
}

/**
 * True when re-reading after `event` would return `shown` unchanged: a
 * turn.started for the turn already shown as newest, or (with the serving
 * model) the account selection that serves it, whose model, effort and latency
 * are what the read projected. Any other event reads again.
 */
export function eventAlreadyShown(
  event: Pick<SessionEvent, "type" | "turnId" | "payload">,
  shown: LastStartedTurnPolicy | null | undefined,
  includeServingModel: boolean,
): boolean {
  if (!shown || !event.turnId || event.turnId !== shown.turnId) return false;
  if (isLastStartedTurnPolicyEvent(event)) return true;
  if (!includeServingModel || event.type !== "subscription.account.selected") return false;
  const payload = event.payload as Record<string, unknown> | null | undefined;
  return (
    payload?.modelId === shown.model &&
    payload.reasoningEffort === shown.reasoningEffort &&
    payload.latencyMode === shown.latencyMode
  );
}

/**
 * Reads the newest admitted turn's policy and, when asked, the serving model.
 * A cancelled read (session switch, unmount, superseded refresh) never issues
 * or returns the model-account read: its answer belongs to a query nobody
 * shows any more.
 */
export async function loadLastStartedTurnPolicy(
  client: Pick<ChatClient, "listTurns"> & Partial<Pick<ChatClient, "getSessionModelAccount">>,
  workspaceId: string,
  sessionId: string,
  includeServingModel: boolean,
  signal?: AbortSignal,
): Promise<LastStartedTurnPolicy | null> {
  const turns = await client.listTurns(workspaceId, sessionId, {
    latestStarted: true,
    signal,
  });
  const policy = policyFromTurn(turns[0]);
  if (!includeServingModel || !policy || !client.getSessionModelAccount) return policy;
  signal?.throwIfAborted();
  const choice = await client.getSessionModelAccount(workspaceId, sessionId);
  signal?.throwIfAborted();
  return withServingModel(policy, choice.serving);
}

/**
 * Model·effort·latency of the newest admitted turn (`turn.started`). This is
 * historical runtime truth for the session header — not the composer next-turn
 * picker and not the frozen session creation defaults.
 */
export function useLastStartedTurnPolicy(
  sessionId: string | null | undefined,
  options: UseLastStartedTurnPolicyOptions = {},
): UseLastStartedTurnPolicyResult {
  const { client, workspaceId, registerSessionReconciler } = useOpenGeni(options);
  const enabled = (options.enabled ?? true) && Boolean(sessionId);
  const includeServingModel = options.includeServingModel === true;
  // Reads in progress and the newest finished read's result. An event is
  // compared with that result only while no read is in progress: one in flight
  // may have seen a later selection, which the event could be undoing.
  const readsRef = useRef<{
    inFlight: number;
    last: { query: string; policy: LastStartedTurnPolicy | null } | null;
  }>({ inFlight: 0, last: null });
  const query = `${workspaceId}\u0000${sessionId ?? ""}\u0000${includeServingModel}`;

  const load = useCallback(
    async (signal?: AbortSignal): Promise<LastStartedTurnPolicy | null> => {
      if (!sessionId) return null;
      const reads = readsRef.current;
      reads.inFlight += 1;
      try {
        // A cancelled read throws here and is never recorded as the last result.
        const policy = await loadLastStartedTurnPolicy(
          client,
          workspaceId,
          sessionId,
          includeServingModel,
          signal,
        );
        reads.last = { query, policy };
        return policy;
      } finally {
        reads.inFlight -= 1;
      }
    },
    [client, workspaceId, sessionId, includeServingModel, query],
  );

  const { data, loading, error, refresh } = usePolledValue(load, {
    pollIntervalMs: options.pollIntervalMs,
    enabled,
  });

  useEffect(() => {
    if (!sessionId || !enabled) return;
    return registerSessionReconciler(sessionId, "last-started-turn-policy", refresh);
  }, [enabled, refresh, registerSessionReconciler, sessionId]);

  // Shared-feed only: the session header lives outside the route event log and
  // must not open a second SSE. Without `events`, rely on the initial fetch +
  // optional poll / reconciler. Pause/resume controls do not change the last
  // admitted turn; its own turn.started event supplies that invalidation.
  // The feed's historical tail arrives while the first read is in flight: it
  // waits for that read, and an event the read already shows (the newest
  // turn's turn.started, or the account selection serving it) changes
  // nothing, so it does not read again.
  useSessionEventTrigger(
    client,
    workspaceId,
    sessionId,
    (event) =>
      isLastStartedTurnPolicyEvent(event) ||
      (includeServingModel &&
        (event.type === "subscription.account.selected" ||
          event.type === "subscription.account.switched")),
    (event) => {
      const reads = readsRef.current;
      const settled =
        reads.inFlight === 0 && reads.last?.query === query ? reads.last.policy : null;
      if (!eventAlreadyShown(event, settled, includeServingModel)) void refresh();
    },
    {
      events: options.events,
      enabled: enabled && options.events !== undefined,
      readThrough: projectionReadThrough(data, loading),
    },
  );

  return {
    policy: enabled ? data : null,
    loading,
    error,
    refresh,
  };
}
