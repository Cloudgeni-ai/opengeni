import {
  SESSION_EVENT_DURABLE_FANOUT_CAPABILITY_VERSION,
  type SessionEventDurableFanoutCapability,
} from "./durable-fanout";
export {
  SESSION_EVENT_DURABLE_FANOUT_CAPABILITY_VERSION,
  requireSessionEventDurableFanoutCapability,
  type SessionEventDurableFanoutCapability,
} from "./durable-fanout";
import {
  boundSessionEvent,
  boundWorkspaceControlEvent,
  sessionEventJsonBytes,
  sessionEventPayloadTruncation,
  type SessionBusMessage,
  type SessionEvent,
  type SessionEventBoundarySurface,
  type WorkspaceControlEvent,
} from "@opengeni/contracts";
import {
  appendSessionEvents,
  appendSessionEventsForTurnAttempt,
  sessionSubject,
  type AppendEventInput,
  type CanonicalTurnStartupMilestoneReceipt,
  type Database,
  type SessionEventAppendObserver,
  type SessionEventMutationInput,
} from "@opengeni/db";
import {
  connect,
  headers as natsHeaders,
  JSONCodec,
  type ConnectionOptions,
  type Msg,
  type NatsConnection,
  type Subscription,
  type Status,
} from "nats";
import { connectNats } from "./connect-nats";
import { recoveringRequest } from "./recovering-request";
import { createClusterRouteWatch, type ClusterInfo } from "./cluster-routes";
import { CONTROL_SIGNATURE_HEADER, type ControlRequestSigner } from "./control-signature";
import { errorMessage } from "@opengeni/contracts/values";

const codec = JSONCodec<SessionBusMessage | SessionEvent | WorkspaceControlEvent>();

export type EventLogger = {
  debug?: (message: string, attributes?: Record<string, unknown>) => void;
  warn?: (message: string, attributes?: Record<string, unknown>) => void;
};

export type EventBusOptions = {
  logger?: EventLogger;
  /** Test/host transport seam; production defaults to the nats.js connector. */
  connect?: typeof connect;
  /**
   * Metrics seam: called once for every subscription that ends without being
   * unsubscribed (see {@link natsSubscriptionTerminationCounter}). A throwing
   * sink is ignored.
   */
  onSubscriptionTerminated?: (termination: NatsSubscriptionTermination) => void;
  /**
   * Metrics seam: called once for every live message a session-event or
   * workspace-control subscription could not deliver (see
   * {@link natsSubscriptionMessageDropCounter}). A throwing sink is ignored.
   */
  onSubscriptionMessageDropped?: (drop: NatsSubscriptionMessageDrop) => void;
  /**
   * Metrics seam: called once for every recovery signal the bus sends its
   * subscribers (see {@link natsRecoveryCounter}). A throwing sink is ignored.
   */
  onRecovery?: (recovery: NatsRecovery) => void;
  /**
   * Metrics seam: the number of servers the connected NATS server advertises
   * (1 when it is not clustered), reported on connect and on every change
   * (see {@link natsClusterServersGauge}). A throwing sink is ignored.
   */
  onClusterServers?: (servers: number) => void;
  /**
   * How many servers the NATS cluster runs (OPENGENI_NATS_CLUSTER_SIZE), so a
   * process that starts or reconnects while routes are missing still catches
   * up periodically. Unset, the bus expects the most servers it has seen.
   */
  clusterSize?: number;
  /**
   * Test seam for how long a cluster route change settles before it signals
   * recovery; production uses {@link NATS_ROUTE_RECOVERY_SETTLE_MS}.
   */
  routeRecoverySettleMs?: number;
  /** Test seam for {@link NATS_PARTITION_RECOVERY_MS}. */
  partitionRecoveryMs?: number;
  /** Test seam for the recovery jitter, in [0, 1); production uses Math.random. */
  random?: () => number;
  /** Test seam for the responder resubscribe backoff; production uses {@link natsResubscribeDelayMs}. */
  resubscribeDelayMs?: (attempt: number) => number;
  /**
   * Signs Connected Machine control requests (control-signature.ts). Every
   * request this bus sends to an agent control subject carries the signature
   * header; other requests are unchanged. Omitted when the deployment has no
   * control signing key.
   */
  controlRequestSigner?: Pick<ControlRequestSigner, "sign">;
};

const silentLogger: Required<EventLogger> = {
  debug: () => {},
  warn: () => {},
};

export {
  SESSION_EVENT_COALESCED_TEXT_TARGET_BYTES,
  coalesceSessionEventDeltas,
  coalesceSessionEventDeltasWithCoverage,
  reasoningDeltaSeparator,
  canMergeReasoningDelta,
  type CoalescedSessionEventPage,
} from "./coalesce";

/**
 * Reconnect + keepalive defaults applied to EVERY long-lived NATS connection
 * this package opens (the event bus AND the standalone auth-callout responder).
 *
 * The production outage these guard against: an in-cluster NATS broker pod
 * restart. nats.js's stock policy gives up after ~10 attempts (~20s) and the
 * client goes permanently CONNECTION_CLOSED — which takes the whole control
 * plane down with it: every session-create publishes events to NATS, and the
 * API-hosted auth-callout responder dies so BYO agents get "authorization
 * violation". Recovery then required a MANUAL api+worker restart. With these
 * options the client retries forever and auto-recovers the moment the broker
 * returns. Factored into one source of truth so the call sites never drift.
 *
 *  - `reconnect` + `maxReconnectAttempts: -1` — never give up (infinite retry).
 *  - `ignoreAuthErrorAbort` - nats.js otherwise stops reconnecting for good
 *    after the same auth error twice in a row, which is exactly what a broker
 *    or auth-callout responder restart produces for a few seconds.
 *  - `reconnectTimeWait` (2s base) + `reconnectJitter`/`reconnectJitterTLS`
 *    (up to 1s) — a fleet of api/worker pods doesn't thundering-herd the broker
 *    on recovery.
 *  - `waitOnFirstConnect` — a broker briefly unavailable at boot must not
 *    hard-fail the process; the client keeps trying instead of throwing.
 *  - `pingInterval`/`maxPingOut` — promptly detect a silently-dead socket so the
 *    reconnect machinery actually engages instead of hanging on a zombie.
 */
const RECONNECT_OPTIONS = {
  reconnect: true,
  maxReconnectAttempts: -1,
  ignoreAuthErrorAbort: true,
  reconnectTimeWait: 2_000,
  reconnectJitter: 1_000,
  reconnectJitterTLS: 1_000,
  waitOnFirstConnect: true,
  pingInterval: 20_000,
  maxPingOut: 3,
} satisfies ConnectionOptions;

/**
 * The single source of truth for a long-lived connection's resilience: merge the
 * reconnect/keepalive defaults UNDER the caller's connection options (servers +
 * optional auth/name). Every long-lived `connect()` in this package goes through
 * here so the two call sites can never diverge.
 */
function withReconnectDefaults(options: ConnectionOptions): ConnectionOptions {
  return { ...RECONNECT_OPTIONS, ...options };
}

/** How long a best-effort publish waits on `flush()` before giving up (see `publish`). */
const PUBLISH_FLUSH_TIMEOUT_MS = 2_000;

/** Comfortably below NATS Core's common 1 MiB max_payload default. */
export const SESSION_EVENT_NATS_MESSAGE_MAX_BYTES = 512 * 1024;
/** Payload is <=64 KiB; the larger envelope leaves deterministic wire headroom. */
export const SESSION_EVENT_SSE_FRAME_MAX_BYTES = 96 * 1024;
/** Independent count+byte envelope for one durable HTTP replay response. */
export const SESSION_EVENT_HTTP_PAGE_MAX_BYTES = 1024 * 1024;
/** Workspace invalidations are one compact event, never a broker evidence blob. */
export const WORKSPACE_CONTROL_NATS_MESSAGE_MAX_BYTES = 32 * 1024;
/** Count+byte envelope for one workspace-control REST replay page. */
export const WORKSPACE_CONTROL_HTTP_PAGE_MAX_BYTES = 1024 * 1024;

/**
 * Await `nc.flush()` but never longer than `timeoutMs`. With infinite reconnect a
 * `flush()` issued while the broker is down does NOT reject — it pends until the
 * broker returns, which can be minutes. Racing it against a timer keeps a long
 * outage from stalling an in-flight turn; the published message stays buffered
 * and is delivered on reconnect regardless. A flush rejection (connection fully
 * CLOSED) is swallowed here so the timeout race never leaks an unhandled
 * rejection — the caller's publish path is what logs the drop.
 */
async function flushWithTimeout(nc: NatsConnection, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([nc.flush().catch(() => undefined), timeout]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Flush a durable outbox publication and reject unless the NATS server confirms
 * the write within the bounded wait. A timeout can still leave the original
 * bytes buffered for reconnect, so callers must remain duplicate-safe when they
 * retry the durable obligation.
 */
async function flushConfirmedWithTimeout(nc: NatsConnection, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`NATS publish confirmation timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  try {
    await Promise.race([nc.flush(), timeout]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Drain a long-lived connection's status async-iterator to the log so a future
 * broker outage is OBSERVABLE (disconnect → reconnecting → reconnect → update).
 * Fire-and-forget for the connection's lifetime; the loop ends when the
 * connection closes. `label` distinguishes the event-bus connection from the
 * auth-callout responder in the logs.
 */
function logConnectionStatus(
  nc: NatsConnection,
  label: string,
  logger: EventLogger = silentLogger,
  onStatus?: (type: string, status: Status) => void,
): void {
  void (async () => {
    try {
      for await (const status of nc.status()) {
        onStatus?.(status.type, status);
        // A route update's data lists server addresses; log only the type.
        const attributes =
          status.type === "update"
            ? { label, status: status.type }
            : { label, status: status.type, data: status.data };
        if (isWarnNatsStatus(status.type)) {
          (logger.warn ?? silentLogger.warn)("NATS connection status", attributes);
        } else {
          (logger.debug ?? silentLogger.debug)("NATS connection status", attributes);
        }
      }
    } catch {
      // The status iterator simply ends when the connection closes; never let it
      // throw out of this background loop.
    }
  })();
}

function isWarnNatsStatus(type: string): boolean {
  return type === "disconnect" || type === "error" || type === "staleConnection";
}

/** Closed, content-free description of a subscription failure for logs. */
function subscriptionFailureAttributes(error: unknown): Record<string, unknown> {
  if (!error || typeof error !== "object") return { errorType: typeof error };
  try {
    const candidate = error as { name?: unknown; code?: unknown };
    return {
      errorName: typeof candidate.name === "string" ? candidate.name.slice(0, 64) : "unknown",
      ...(typeof candidate.code === "string" ? { errorCode: candidate.code.slice(0, 64) } : {}),
    };
  } catch {
    return { errorName: "unknown" };
  }
}

/**
 * Closed label set for {@link NatsSubscriptionTermination}. Each value names one
 * subscription role this package owns; no subject, tenant, or payload
 * dimension is ever admitted, so a metric sink can use them as labels.
 */
export const NATS_SUBSCRIPTION_KINDS = [
  "session_events",
  "workspace_control",
  "request_responder",
  "agent_events",
  "auth_callout",
] as const;
export type NatsSubscriptionKind = (typeof NATS_SUBSCRIPTION_KINDS)[number];

/**
 * What happens after an unexpected end: a per-consumer subscription tells its
 * consumer (`consumer_reconnect`, e.g. session SSE fails retryably and the
 * client replays from Postgres), a process-lifetime responder resubscribes with
 * bounded backoff (`resubscribe`), and a consumer that registered no hook only
 * relies on its own durable re-read (`none`).
 */
export const NATS_SUBSCRIPTION_RECOVERIES = ["consumer_reconnect", "resubscribe", "none"] as const;
export type NatsSubscriptionRecovery = (typeof NATS_SUBSCRIPTION_RECOVERIES)[number];

export type NatsSubscriptionTermination = {
  kind: NatsSubscriptionKind;
  recovery: NatsSubscriptionRecovery;
};

/** Prometheus counter name for {@link natsSubscriptionTerminationCounter}. */
export const NATS_SUBSCRIPTION_TERMINATIONS_METRIC =
  "opengeni_nats_subscription_terminations_total";

/**
 * Adapt a counter sink (the API/worker `Observability`) into the
 * `onSubscriptionTerminated` hook. Labels are the closed kind/recovery sets.
 */
export function natsSubscriptionTerminationCounter(sink: {
  incrementCounter(input: { name: string; help?: string; labels?: Record<string, string> }): void;
}): (termination: NatsSubscriptionTermination) => void {
  return ({ kind, recovery }) => {
    sink.incrementCounter({
      name: NATS_SUBSCRIPTION_TERMINATIONS_METRIC,
      help: "NATS subscriptions that ended without being unsubscribed, by subscription kind and recovery path.",
      labels: { kind, recovery },
    });
  };
}

/**
 * Where a subscription failed to handle one message (closed label set):
 *
 *  - `decode`: the message was not the JSON shape this subscription carries.
 *  - `size_limit`: the event could not be bounded to its size limit.
 *  - `consumer`: the consumer's own handler failed.
 */
export const NATS_SUBSCRIPTION_MESSAGE_DROP_REASONS = ["decode", "size_limit", "consumer"] as const;
export type NatsSubscriptionMessageDropReason =
  (typeof NATS_SUBSCRIPTION_MESSAGE_DROP_REASONS)[number];

export type NatsSubscriptionMessageDrop = {
  kind: NatsSubscriptionKind;
  reason: NatsSubscriptionMessageDropReason;
};

/**
 * Prometheus counter name for {@link natsSubscriptionMessageDropCounter}. The
 * responders and agent-event ingestion handle their own handler failures, so
 * those are not counted here.
 */
export const NATS_SUBSCRIPTION_MESSAGES_DROPPED_METRIC =
  "opengeni_nats_subscription_messages_dropped_total";

/**
 * Adapt a counter sink (the API/worker `Observability`) into the
 * `onSubscriptionMessageDropped` hook. Labels are the closed kind/reason sets.
 */
export function natsSubscriptionMessageDropCounter(sink: {
  incrementCounter(input: { name: string; help?: string; labels?: Record<string, string> }): void;
}): (drop: NatsSubscriptionMessageDrop) => void {
  return ({ kind, reason }) => {
    sink.incrementCounter({
      name: NATS_SUBSCRIPTION_MESSAGES_DROPPED_METRIC,
      help: "Live session-event and workspace-control NATS messages a subscription could not deliver, by subscription kind and failed step.",
      labels: { kind, reason },
    });
  };
}

/** Names the step that failed for {@link pumpSubscription}; the cause is only described, never logged. */
class SubscriptionMessageError extends Error {
  constructor(
    readonly reason: NatsSubscriptionMessageDropReason,
    override readonly cause: unknown,
  ) {
    super("NATS subscription message could not be handled");
  }
}

function decodedObject<T extends object>(value: T): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("NATS message is not an event");
  }
  return value;
}

function subscriptionMessageStep<T>(reason: NatsSubscriptionMessageDropReason, run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw new SubscriptionMessageError(reason, error);
  }
}

/**
 * Why the bus told its subscribers to recover (closed label set):
 *
 *  - `reconnect`: this process's own connection came back after a disconnect.
 *  - `route_change`: the NATS server this process is connected to lost or
 *    regained a route to another server in its cluster. Core NATS drops the
 *    cross-server messages of a broken route without disconnecting any client,
 *    so this is the only sign that live delivery between processes on
 *    different servers had a gap.
 *  - `partition`: a periodic catch-up while that server is still missing
 *    routes to peers it advertised before (see {@link NATS_PARTITION_RECOVERY_MS}).
 */
export const NATS_RECOVERY_CAUSES = ["reconnect", "route_change", "partition"] as const;
export type NatsRecoveryCause = (typeof NATS_RECOVERY_CAUSES)[number];
export type NatsRecovery = { cause: NatsRecoveryCause };

/** Prometheus counter name for {@link natsRecoveryCounter}. */
export const NATS_RECOVERIES_METRIC = "opengeni_nats_recoveries_total";

/** Prometheus gauge name for {@link natsClusterServersGauge}. */
export const NATS_CLUSTER_SERVERS_METRIC = "opengeni_nats_cluster_servers";

/**
 * How long a cluster route change settles before the bus signals recovery.
 * A server announces a new route to its clients right after it sends its own
 * subscription interest over it, but the peer applies that interest a moment
 * later; catching up after the settle covers anything published before then.
 * The same applies to a reconnect in a cluster: the new server passes the
 * client's subscriptions to its peers asynchronously, so a settled catch-up
 * follows the immediate one. Every change gets a catch-up at least this long
 * after it, plus up to as long again of per-process jitter so the clients of
 * one server don't all read Postgres at once. A route that keeps flapping
 * doubles the wait per window, up to 16 times.
 */
export const NATS_ROUTE_RECOVERY_SETTLE_MS = 1_000;

/**
 * While the connected server advertises fewer servers than the cluster size
 * (or than this process has seen it advertise), routes to peers are missing
 * and messages to and from them are dropped for as long as that lasts. The bus
 * then catches up every 1-2 times this interval (jittered) until the peers
 * return, backing off to 8 times it while the shortfall lasts. Without a
 * configured cluster size it gives up after 40 catch-ups.
 */
export const NATS_PARTITION_RECOVERY_MS = 15_000;

/**
 * Adapt a counter sink (the API/worker `Observability`) into the `onRecovery`
 * hook. The only label is the closed cause set.
 */
export function natsRecoveryCounter(sink: {
  incrementCounter(input: { name: string; help?: string; labels?: Record<string, string> }): void;
}): (recovery: NatsRecovery) => void {
  return ({ cause }) => {
    sink.incrementCounter({
      name: NATS_RECOVERIES_METRIC,
      help: "Durable catch-ups the NATS event bus started for its subscribers, by cause (a reconnect's settled follow-up counts with the reconnect).",
      labels: { cause },
    });
  };
}

/**
 * Adapt a gauge sink (the API/worker `Observability`) into the
 * `onClusterServers` hook. With the three-server overlay, a value below 3 for
 * more than a few minutes means a route between servers is down.
 */
export function natsClusterServersGauge(sink: {
  setGauge(input: {
    name: string;
    help?: string;
    labels?: Record<string, string>;
    value: number;
  }): void;
}): (servers: number) => void {
  return (servers) => {
    sink.setGauge({
      name: NATS_CLUSTER_SERVERS_METRIC,
      help: "Servers the NATS server this process is connected to advertises (1 when not clustered); fewer than the cluster size means missing routes.",
      value: servers,
    });
  };
}

/** Per-subscription consumer options for {@link EventBus.subscribe}. */
export type BusSubscriptionOptions = {
  /**
   * Called at most once when the live transport subscription ends while the
   * consumer still holds it (a broker-side error such as a permissions
   * violation, or an iterator end the consumer did not request). Live events
   * stop after this call, so the consumer must reconcile from Postgres: session
   * and workspace-control SSE fail the stream retryably and the client
   * reconnects and replays. Never called after the returned unsubscribe runs or
   * while the bus itself is closing.
   */
  onTerminated?: (error: unknown) => void;
};

/** Bounded resubscribe backoff for process-lifetime responders: 1 s doubling to 30 s, plus up to 1 s jitter. */
export function natsResubscribeDelayMs(
  attempt: number,
  random: () => number = Math.random,
): number {
  const exponent = Number.isFinite(attempt) ? Math.min(Math.max(0, Math.trunc(attempt) - 1), 5) : 0;
  const sample = random();
  const unit = Number.isFinite(sample) ? Math.min(Math.max(sample, 0), 1 - Number.EPSILON) : 0;
  return Math.min(30_000, 1_000 * 2 ** exponent) + Math.floor(unit * 1_000);
}

type SubscriptionContext = {
  label: string;
  kind: NatsSubscriptionKind;
  subject: string;
  queue?: string;
  logger?: EventLogger | undefined;
  onSubscriptionTerminated?: ((termination: NatsSubscriptionTermination) => void) | undefined;
  onSubscriptionMessageDropped?: ((drop: NatsSubscriptionMessageDrop) => void) | undefined;
};

type SubscriptionEnd = { error: unknown } | { error?: undefined };

/**
 * Pump one subscription for its lifetime from a detached loop. The loop must
 * never reject: the API's fatal process boundary exits on any unhandled
 * rejection, so a single broker-side subscription error (a permissions
 * violation delivered to this subscription, a malformed payload, a throwing
 * consumer) used to take down every request and SSE stream on the pod. A
 * per-message failure is isolated so one poison message cannot end delivery.
 * The end of the iterator, with or without an error, is reported to `onEnded`
 * so the owner can decide whether it was requested (unsubscribe, bus close) or
 * must be surfaced: consumers reconcile from Postgres and process-lifetime
 * responders resubscribe (see {@link subscribeWithTermination} and
 * {@link subscribeWithResubscribe}). Logs never carry message payloads.
 */
function pumpSubscription<T>(
  subscription: AsyncIterable<T>,
  context: SubscriptionContext,
  onMessage: (message: T) => void | Promise<void>,
  onEnded: (end: SubscriptionEnd) => void,
): void {
  const warn = context.logger?.warn ?? silentLogger.warn;
  void (async () => {
    let end: SubscriptionEnd = {};
    try {
      for await (const message of subscription) {
        try {
          await onMessage(message);
        } catch (error) {
          const step = error instanceof SubscriptionMessageError ? error : null;
          const reason = step?.reason ?? "consumer";
          try {
            warn("NATS subscription message dropped", {
              label: context.label,
              subject: context.subject,
              subscriptionKind: context.kind,
              reason,
              ...subscriptionFailureAttributes(step ? step.cause : error),
            });
          } catch {
            // Logging must never end delivery.
          }
          try {
            context.onSubscriptionMessageDropped?.({ kind: context.kind, reason });
          } catch {
            // A metrics sink must never end delivery.
          }
        }
      }
    } catch (error) {
      end = { error };
    }
    try {
      onEnded(end);
    } catch {
      // A termination observer must never escape the detached loop.
    }
  })();
}

/** Log + count one unexpected subscription end. Never throws. */
function reportSubscriptionTermination(
  context: SubscriptionContext,
  recovery: NatsSubscriptionRecovery,
  end: SubscriptionEnd,
): void {
  try {
    (context.logger?.warn ?? silentLogger.warn)(
      "error" in end && end.error !== undefined
        ? "NATS subscription ended with an error"
        : "NATS subscription ended unexpectedly",
      {
        label: context.label,
        subject: context.subject,
        recovery,
        ...("error" in end && end.error !== undefined
          ? subscriptionFailureAttributes(end.error)
          : {}),
      },
    );
  } catch {
    // Logging must never escape the detached loop.
  }
  try {
    context.onSubscriptionTerminated?.({ kind: context.kind, recovery });
  } catch {
    // A metrics sink must never escape the detached loop.
  }
}

function connectionShuttingDown(nc: NatsConnection): boolean {
  return nc.isClosed() || nc.isDraining();
}

/**
 * A per-consumer subscription (one SSE stream, one MCP wait). An end that the
 * consumer did not request is logged, counted, and handed to the consumer's
 * `onTerminated` exactly once so it can reconcile from Postgres instead of
 * silently receiving nothing while its heartbeats continue.
 */
function subscribeWithTermination(
  nc: NatsConnection,
  context: SubscriptionContext,
  onMessage: (message: Msg) => void | Promise<void>,
  options: BusSubscriptionOptions | undefined,
): () => void {
  const sub: Subscription = nc.subscribe(context.subject);
  let released = false;
  const onTerminated = options?.onTerminated;
  pumpSubscription(sub, context, onMessage, (end) => {
    if (released || connectionShuttingDown(nc)) return;
    reportSubscriptionTermination(context, onTerminated ? "consumer_reconnect" : "none", end);
    try {
      onTerminated?.("error" in end ? end.error : undefined);
    } catch {
      // The consumer hook must never escape the detached loop.
    }
  });
  return () => {
    released = true;
    sub.unsubscribe();
  };
}

/**
 * A process-lifetime responder (auth callout, Codemode requests, agent-event
 * ingestion). Nothing else would ever re-create it, so an unexpected end is
 * logged, counted, and followed by a resubscribe after bounded backoff; the
 * backoff resets once the new subscription delivers a message. The initial
 * subscribe still throws synchronously to the caller. Resubscribing stops for
 * good when the owner unsubscribes or the connection closes or drains.
 */
function subscribeWithResubscribe(
  nc: NatsConnection,
  context: SubscriptionContext,
  onMessage: (message: Msg) => void | Promise<void>,
  resubscribeDelayMs: (attempt: number) => number = natsResubscribeDelayMs,
): () => void {
  let stopped = false;
  let current: Subscription | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let consecutiveFailures = 0;
  const pump = (sub: Subscription) => {
    current = sub;
    pumpSubscription(
      sub,
      context,
      async (message: Msg) => {
        consecutiveFailures = 0;
        await onMessage(message);
      },
      (end) => {
        if (current === sub) current = null;
        if (stopped || connectionShuttingDown(nc)) return;
        reportSubscriptionTermination(context, "resubscribe", end);
        schedule();
      },
    );
  };
  const schedule = () => {
    if (stopped || connectionShuttingDown(nc)) return;
    consecutiveFailures += 1;
    let delayMs = 30_000;
    try {
      delayMs = resubscribeDelayMs(consecutiveFailures);
    } catch {
      // Keep the bounded default.
    }
    timer = setTimeout(() => {
      timer = null;
      if (stopped || connectionShuttingDown(nc)) return;
      let sub: Subscription;
      try {
        sub = nc.subscribe(context.subject, context.queue ? { queue: context.queue } : undefined);
      } catch (error) {
        reportSubscriptionTermination(context, "resubscribe", { error });
        schedule();
        return;
      }
      pump(sub);
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
  };
  pump(nc.subscribe(context.subject, context.queue ? { queue: context.queue } : undefined));
  return () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const sub = current;
    current = null;
    sub?.unsubscribe();
  };
}

export {
  AGENT_RESPONSE_TTL_MS,
  agentResponseTtlMs,
  decodeAuthRequest,
  mintAuthResponse,
  mintUserJwt,
  parseAgentConnectionName,
  workspaceAgentPermissions,
  type DecodedAuthRequest,
  type MintAuthResponseInput,
  type MintUserJwtInput,
  type NatsPermission,
  type NatsPermissions,
  type NatsResponsePermission,
} from "./nats-jwt";

export {
  NATS_COMPONENT_PERMISSIONS,
  legacyControlPermissions,
  renderNatsAuthCalloutConfig,
  renderNatsStaticUser,
  type NatsAuthCalloutConfigInput,
  type NatsComponent,
  type NatsStaticUser,
  type NatsSubjectPermissions,
} from "./nats-permissions";

export {
  CONTROL_SIGNATURE_HEADER,
  controlSignatureMessage,
  controlVerificationKey,
  createControlRequestSigner,
  isAgentControlDelivery,
  verifyControlSignature,
  type ControlRequestSigner,
} from "./control-signature";

// Re-export the raw NATS primitives a consumer needs to open a direct connection or
// generate nkeys (the auth-callout responder's standalone connection, the
// agent-simulating integration tests). This keeps `nats` an internal dependency of
// this leaf — callers in the bun workspace reach it through @opengeni/events rather
// than depending on `nats` directly.
export { connectNats } from "./connect-nats";
export { connect, nkeys, type NatsConnection } from "nats";

/**
 * A raw request/reply reply — just the response bytes. Mirrors the subset of the
 * NATS `Msg` shape a binary request/reply caller needs (`NatsControlRpc` consumes
 * exactly this). Kept minimal so the events package does not leak the `nats` `Msg`
 * type into the agent-loop-free runtime leaf.
 *
 * `resent` when a resending request published its delivery more than once,
 * so an answer may be to any copy. A connection that resends and passes
 * request headers on must set it: without it, an answer reads as one to the
 * only copy sent.
 */
export type RequestReply = {
  data: Uint8Array;
  headers?: { get(name: string): string };
  resent?: boolean;
};

/**
 * The minimal request/reply connection the selfhosted control plane consumes
 * (structurally identical to `@opengeni/runtime`'s `NatsRequestConnection`). The
 * API/worker hand this accessor to `NatsControlRpc` so the control transport rides
 * the SAME managed NATS connection the event bus already owns — a NATS connection
 * natively supports both pub/sub and request/reply, so there is NEVER a second
 * connection.
 */
export interface RequestConnection {
  supportsHeaders?: boolean;
  request(
    subject: string,
    payload: Uint8Array,
    /** resendOn opts into identical redelivery on that subject's notifications
     * and local reconnect. Only safe reads or journaled deliveries may opt in.
     * `headers` go with the request and every resend of it. */
    opts: { timeout: number; resendOn?: string; headers?: Record<string, string> },
  ): Promise<RequestReply>;
}

/**
 * The raw subscribe/publish surface the selfhosted OP-STREAM transport consumes
 * (structurally identical to `@opengeni/runtime`'s `NatsOpStreamConnection`):
 * a plain subscription for the runner's fire-and-forget op frames
 * (the exact process generation's `.op.<op_id>`) and a plain publish for acks
 * (that same generation's `.ack`). Same managed connection as everything else — a NATS
 * connection natively supports all of it; there is NEVER a second connection.
 */
export interface OpStreamConnection {
  subscribe(subject: string): AsyncIterable<{ data: Uint8Array }> & { unsubscribe(): void };
  publish(subject: string, payload: Uint8Array): void;
  /** Subscription/publish barrier used before reading durable authority. */
  flush?(): Promise<void>;
  /** Existing shared-bus reconnect notification; returns listener cleanup. */
  subscribeReconnect?(listener: () => void): () => void;
}

/**
 * A handler answering a request/reply on a subscribed subject: given the request
 * bytes (+ the concrete subject the message landed on, for exact-process RPC
 * style wildcard routing), return the response bytes to reply with. A thrown error
 * leaves the request unanswered (the caller's request times out / sees no
 * responder), which the control plane maps to `agent_offline` / reconnecting.
 */
export type RequestHandler = (
  request: Uint8Array,
  subject: string,
  headers?: { get(name: string): string },
) => Promise<Uint8Array> | Uint8Array;

export type EventBus = {
  /**
   * Mandatory paired recovery contract for durable session-event publication.
   * API and worker instances sharing one broker must expose the same semantics.
   */
  sessionEventDurableFanout: SessionEventDurableFanoutCapability;
  /**
   * Publish a session-event batch. Embedding implementations without the
   * optional publishConfirmed capability must resolve only after their
   * transport has accepted the batch and reject transport failures so durable
   * outbox callers can retry safely. Ordinary live-fanout callers remain
   * best-effort because they catch failures around this contract.
   */
  publish: (workspaceId: string, sessionId: string, events: SessionEvent[]) => Promise<void>;
  /**
   * Publish an already-durable batch and reject unless the transport confirms
   * acceptance with a stronger provider-specific acknowledgement. Optional for
   * embedding-host buses; durable fanout reconcilers fall back to the required
   * publish promise when this capability is unavailable.
   */
  publishConfirmed?: (
    workspaceId: string,
    sessionId: string,
    events: SessionEvent[],
  ) => Promise<void>;
  /**
   * Live session-event fanout. `options.onTerminated` reports a transport
   * subscription that ended while still held; implementations whose
   * subscriptions can end on their own should call it so the consumer
   * reconciles from Postgres. Buses that never end a held subscription may
   * ignore it.
   */
  subscribe: (
    workspaceId: string,
    sessionId: string,
    onEvents: (events: SessionEvent[]) => void | Promise<void>,
    options?: BusSubscriptionOptions,
  ) => Promise<() => void>;
  /** Best-effort live invalidation; the event is already durable in Postgres. */
  publishWorkspaceControl: (workspaceId: string, event: WorkspaceControlEvent) => Promise<void>;
  /** One workspace subscription fans a control change to every open descendant view. */
  subscribeWorkspaceControl: (
    workspaceId: string,
    onEvent: (event: WorkspaceControlEvent) => void | Promise<void>,
    options?: BusSubscriptionOptions,
  ) => Promise<() => void>;
  /**
   * Issue a binary request/reply on a subject over the bus's NATS connection
   * (the selfhosted control plane's exact claimed process subject). A new usage of what was
   * a one-way bus — same connection, native NATS request/reply. Rejects on a
   * no-responder (NATS 503) or a request timeout; the caller (`NatsControlRpc`)
   * maps those to `agent_offline` / `agent_reconnecting`, never a NotFound.
   */
  request: (
    subject: string,
    payload: Uint8Array,
    opts: { timeoutMs: number },
  ) => Promise<RequestReply>;
  /**
   * Subscribe-and-reply on a subject (the responder side — the enrolled agent, or
   * a test stand-in for it): for every request on `subject`, call `handler` and
   * `respond` with its bytes over the SAME connection. Returns an unsubscribe fn.
   * A subject may be a NATS wildcard (e.g. `agent.*.*.connection.*.rpc`).
   */
  subscribeRequests: (subject: string, handler: RequestHandler) => () => void;
  /**
   * Subscribe to the agent EVENT plane (the one-way fire-and-forget heartbeats +
   * going-offline the agent PUBLISHES on its exact process `.events`, NOT a
   * request/reply). The M10 metrics-ingestion consumer subscribes the wildcard
   * `agent.*.*.connection.*.events` and gets each raw payload plus its concrete
   * subject (so it can extract `<ws>`/`<id>`/`<instance>`). Returns an
   * unsubscribe fn. Decoding the AgentEvent is the caller's concern (this leaf
   * does not depend on `@opengeni/agent-proto`).
   * An optional queue distributes each delivery to one member of that group;
   * omitting it preserves broadcast delivery to every subscriber.
   */
  subscribeAgentEvents: (
    subject: string,
    handler: (payload: Uint8Array, subject: string) => void | Promise<void>,
    options?: { queue?: string },
  ) => () => void;
  /**
   * The `RequestConnection` accessor the selfhosted `NatsControlRpc` consumes —
   * the SAME managed connection (pub/sub + request/reply share it). The control
   * plane injects this so the transport never opens a second connection.
   */
  getRequestConnection: () => RequestConnection;
  /**
   * The `OpStreamConnection` accessor the selfhosted op-stream transport
   * consumes (`NatsOpStreamTransport`) — the same managed connection again.
   * Optional so bus test doubles that never exercise op-stream stay valid.
   */
  getOpStreamConnection?: () => OpStreamConnection;
  isConnected?: () => boolean;
  /**
   * How long the bus has been continuously disconnected from its broker, in
   * milliseconds: 0 while connected, Infinity once closed. Optional for
   * embedding buses; readiness that tolerates a reconnect window uses it.
   */
  disconnectedForMs?: () => number;
  close: () => Promise<void>;
};

/**
 * Connect the event bus + control-plane request/reply over ONE managed NATS
 * connection. `auth` is the component's own NATS login (M-AUTH): when the
 * server runs with auth_callout, the API or worker authenticates as a static
 * account user limited to its own subjects (nats-permissions.ts), such as the
 * agent RPC subjects it requests and its own reply inboxes. When `auth`
 * is omitted the connection is anonymous (local dev / a NATS without auth_callout)
 * — the existing behavior, unchanged.
 */
export async function createNatsEventBus(
  natsUrl: string,
  auth?: { user: string; pass: string },
  options: EventBusOptions = {},
): Promise<EventBus> {
  const connectOptions: ConnectionOptions = { servers: natsUrl };
  if (auth) {
    connectOptions.user = auth.user;
    connectOptions.pass = auth.pass;
  }
  const nc = await connectNats(withReconnectDefaults(connectOptions), options.connect);
  const warn = options.logger?.warn ?? silentLogger.warn;
  let disconnectedSince: number | null = null;
  let closing = false;
  // One generation counter for every recovery signal: SSE streams, op-stream
  // re-attach and resending requests all catch up from durable state once per
  // generation, whatever the cause.
  let recoveryGeneration = 0;
  const reconnectSubscribers = new Set<(generation: number) => void>();
  const requestObservers = new Set<(status: Status) => void>();
  const requestRecoveries = new Set<() => void>();
  // `counted` is false for the settled follow-up of a recovery already counted.
  const signalRecovery = (cause: NatsRecoveryCause, counted = true) => {
    if (closing) return;
    recoveryGeneration += 1;
    for (const subscriber of reconnectSubscribers) {
      try {
        subscriber(recoveryGeneration);
      } catch (error) {
        warn("NATS recovery observer failed", {
          label: "event-bus",
          cause,
          recoveryGeneration,
          error: errorMessage(error),
        });
      }
    }
    for (const resend of requestRecoveries) {
      try {
        resend();
      } catch {
        // A resend failure settles its own request.
      }
    }
    if (!counted) return;
    try {
      options.onRecovery?.({ cause });
    } catch {
      // A metrics sink must never affect recovery.
    }
  };
  const routes = createClusterRouteWatch({
    info: () => nc.info as ClusterInfo,
    signal: signalRecovery,
    warn: (message, attributes) => warn(message, attributes),
    debug: (message, attributes) =>
      (options.logger?.debug ?? silentLogger.debug)(message, attributes),
    onClusterServers: (servers) => {
      try {
        options.onClusterServers?.(servers);
      } catch {
        // A metrics sink must never affect recovery.
      }
    },
    clusterSize: options.clusterSize,
    settleMs: options.routeRecoverySettleMs ?? NATS_ROUTE_RECOVERY_SETTLE_MS,
    partitionRecoveryMs: options.partitionRecoveryMs ?? NATS_PARTITION_RECOVERY_MS,
    random: options.random ?? Math.random,
  });
  logConnectionStatus(nc, "event-bus", options.logger, (type, status) => {
    for (const observer of requestObservers) observer(status);
    // An "error" status (for example one subscription's permissions violation)
    // leaves the connection up; only these mean it is down.
    if (type === "disconnect" || type === "reconnecting" || type === "staleConnection") {
      disconnectedSince ??= Date.now();
      routes.disconnected();
    } else if (type === "connect" || type === "reconnect") {
      disconnectedSince = null;
    }
    if (type === "reconnect") {
      routes.reconnected();
    } else if (type === "update" && disconnectedSince === null) {
      // While this client reconnects, the new server's list is not a route
      // change: the reconnect's own catch-up and settled follow-up cover it.
      routes.infoUpdated();
    }
  });
  const signedHeaders = (
    subject: string,
    payload: Uint8Array,
    headers: Record<string, string> | undefined,
  ): Record<string, string> | undefined => {
    const signature = options.controlRequestSigner?.sign(subject, payload);
    return signature ? { ...headers, [CONTROL_SIGNATURE_HEADER]: signature } : headers;
  };
  const requestConnection: RequestConnection = {
    supportsHeaders: true,
    request: async (subject, payload, opts) => {
      const headers = signedHeaders(subject, payload, opts.headers);
      return opts.resendOn
        ? recoveringRequest(
            nc,
            subject,
            payload,
            { ...opts, ...(headers ? { headers } : {}) },
            {
              statuses: (observer) => {
                requestObservers.add(observer);
                return () => requestObservers.delete(observer);
              },
              recoveries: (resend) => {
                requestRecoveries.add(resend);
                return () => requestRecoveries.delete(resend);
              },
            },
          )
        : requestReply(nc, subject, payload, opts.timeout, headers);
    },
  };
  const opStreamConnection: OpStreamConnection = {
    subscribe: (subject) => nc.subscribe(subject),
    publish: (subject, payload) => {
      nc.publish(subject, payload);
    },
    flush: () => nc.flush(),
    subscribeReconnect: (listener) => {
      reconnectSubscribers.add(listener);
      return () => reconnectSubscribers.delete(listener);
    },
  };
  const publishSessionEvents = (
    workspaceId: string,
    sessionId: string,
    events: SessionEvent[],
  ): void => {
    const batches = sessionEventBatchesByBytes(workspaceId, sessionId, events);
    for (const batch of batches) {
      nc.publish(
        sessionSubject(workspaceId, sessionId),
        codec.encode({ workspaceId, sessionId, events: batch }),
      );
    }
    if (batches.length > 1) {
      (options.logger?.debug ?? silentLogger.debug)("NATS session event batch chunked", {
        workspaceId,
        sessionId,
        eventCount: events.length,
        batchCount: batches.length,
        maxMessageBytes: SESSION_EVENT_NATS_MESSAGE_MAX_BYTES,
      });
    }
    observeEventBoundaries(batches.flat(), options.logger);
  };
  return {
    sessionEventDurableFanout: {
      version: SESSION_EVENT_DURABLE_FANOUT_CAPABILITY_VERSION,
      subscribeRecovery: (onRecovery) => {
        reconnectSubscribers.add(onRecovery);
        return () => reconnectSubscribers.delete(onRecovery);
      },
    },
    publish: async (workspaceId, sessionId, events) => {
      if (events.length === 0) {
        return;
      }
      // Best-effort LIVE fan-out. These events are ALREADY durably appended to
      // the DB before we get here (they carry a DB-assigned `sequence`), and
      // every consumer reconciles from that durable log — the server SSE stream
      // replays + gap-backfills via `listSessionEvents`, and the SDK client
      // reconnects and replays from the durable events endpoint. So a publish
      // that fails during a broker blip only delays LIVE delivery (healed by the
      // next successful publish's gap-backfill, or a stream reconnect); it must
      // never throw the in-flight turn to death.
      try {
        publishSessionEvents(workspaceId, sessionId, events);
      } catch (error) {
        // `publish()` throws synchronously only when the connection is fully
        // CLOSED (with infinite reconnect, effectively never outside shutdown).
        (options.logger?.warn ?? silentLogger.warn)(
          "NATS live publish dropped; events are durable in the DB and reconcile on stream replay",
          {
            workspaceId,
            sessionId,
            error: errorMessage(error),
          },
        );
        return;
      }
      await flushWithTimeout(nc, PUBLISH_FLUSH_TIMEOUT_MS);
    },
    publishConfirmed: async (workspaceId, sessionId, events) => {
      if (events.length === 0) {
        return;
      }
      publishSessionEvents(workspaceId, sessionId, events);
      await flushConfirmedWithTimeout(nc, PUBLISH_FLUSH_TIMEOUT_MS);
    },
    subscribe: async (workspaceId, sessionId, onEvents, subscriptionOptions) =>
      subscribeSession(nc, workspaceId, sessionId, onEvents, options, subscriptionOptions),
    publishWorkspaceControl: async (workspaceId, event) => {
      try {
        const encoded = workspaceControlEventNatsPayload(event);
        nc.publish(workspaceControlSubject(workspaceId), encoded);
      } catch (error) {
        (options.logger?.warn ?? silentLogger.warn)(
          "NATS workspace-control invalidation dropped; clients reconcile from Postgres",
          {
            workspaceId,
            revision: event.revision,
            error: errorMessage(error),
          },
        );
        return;
      }
      await flushWithTimeout(nc, PUBLISH_FLUSH_TIMEOUT_MS);
    },
    subscribeWorkspaceControl: async (workspaceId, onEvent, subscriptionOptions) =>
      subscribeWithTermination(
        nc,
        {
          label: "workspace-control",
          kind: "workspace_control",
          subject: workspaceControlSubject(workspaceId),
          logger: options.logger,
          onSubscriptionTerminated: options.onSubscriptionTerminated,
          onSubscriptionMessageDropped: options.onSubscriptionMessageDropped,
        },
        async (msg: Msg) => {
          const decoded = subscriptionMessageStep("decode", () =>
            decodedObject(codec.decode(msg.data) as WorkspaceControlEvent),
          );
          const event = subscriptionMessageStep("size_limit", () =>
            boundWorkspaceControlEvent(decoded, { surface: "nats_legacy_guard" }),
          );
          await onEvent(event);
        },
        subscriptionOptions,
      ),
    request: async (subject, payload, opts) =>
      requestReply(
        nc,
        subject,
        payload,
        opts.timeoutMs,
        signedHeaders(subject, payload, undefined),
      ),
    subscribeRequests: (subject, handler) => subscribeRequests(nc, subject, handler, options),
    subscribeAgentEvents: (subject, handler, subscriptionOptions) =>
      subscribeAgentEvents(nc, subject, handler, options, subscriptionOptions),
    getRequestConnection: () => requestConnection,
    getOpStreamConnection: () => opStreamConnection,
    isConnected: () => disconnectedSince === null && !nc.isClosed() && !nc.isDraining(),
    disconnectedForMs: () => {
      if (nc.isClosed() || nc.isDraining()) return Number.POSITIVE_INFINITY;
      return disconnectedSince === null ? 0 : Math.max(0, Date.now() - disconnectedSince);
    },
    close: async () => {
      closing = true;
      routes.close();
      reconnectSubscribers.clear();
      requestRecoveries.clear();
      await nc.drain();
    },
  };
}

/**
 * A standalone NATS connection answering request/reply on ONE subject — the
 * transport primitive the auth-callout responder uses. It is DELIBERATELY a
 * SEPARATE connection from the event bus: the callout responder authenticates as
 * the callout account's `auth_users` user (a username/password or token in the
 * `AUTH` account), which is a DIFFERENT identity from the control-plane's
 * privileged account that the event bus + `NatsControlRpc` ride. One connection
 * per identity; never multiplex the two.
 *
 * `request`/`reply` here is the RAW NATS request/reply (`$SYS.REQ.USER.AUTH`): the
 * server publishes an authorization request with a reply inbox; the handler returns
 * the signed authorization-response bytes which we `respond` on that inbox.
 */
export interface ResponderConnection {
  /** Subscribe-and-reply on `subject`; returns an async close that drains. */
  close: () => Promise<void>;
}

/** Connection auth for a standalone NATS connection (the callout responder). */
export type NatsConnectAuth =
  | { kind: "user-password"; user: string; pass: string }
  | { kind: "token"; token: string }
  | { kind: "anonymous" };

/**
 * Open a standalone NATS connection and subscribe `subject`, replying to every
 * request with `handler(requestBytes, subject)`. Used by the auth-callout
 * responder to serve `$SYS.REQ.USER.AUTH` as the callout auth user. Returns a
 * handle whose `close()` drains the connection. A handler that throws leaves the
 * request UNANSWERED — for auth-callout that means the server denies the
 * connection on its own timeout, which is the correct fail-closed behavior (a
 * responder bug must never accidentally grant access).
 */
export async function createResponderConnection(
  natsUrl: string,
  auth: NatsConnectAuth,
  subject: string,
  handler: RequestHandler,
  options: {
    name?: string;
    logger?: EventLogger;
    connect?: typeof connect;
    onSubscriptionTerminated?: (termination: NatsSubscriptionTermination) => void;
    onSubscriptionMessageDropped?: (drop: NatsSubscriptionMessageDrop) => void;
    resubscribeDelayMs?: (attempt: number) => number;
  } = {},
): Promise<ResponderConnection> {
  const connectOptions: ConnectionOptions = { servers: natsUrl };
  if (options.name) {
    connectOptions.name = options.name;
  }
  if (auth.kind === "user-password") {
    connectOptions.user = auth.user;
    connectOptions.pass = auth.pass;
  } else if (auth.kind === "token") {
    connectOptions.token = auth.token;
  }
  const nc = await connectNats(withReconnectDefaults(connectOptions), options.connect);
  logConnectionStatus(
    nc,
    options.name ? `auth-callout:${options.name}` : "auth-callout",
    options.logger,
  );
  // A dead callout subscription would deny every Connected Machine connect
  // while the API pod still looks healthy, so an unexpected end resubscribes.
  const unsubscribe = subscribeWithResubscribe(
    nc,
    {
      label: options.name ? `auth-callout:${options.name}` : "auth-callout",
      kind: "auth_callout",
      subject,
      logger: options.logger,
      onSubscriptionTerminated: options.onSubscriptionTerminated,
      onSubscriptionMessageDropped: options.onSubscriptionMessageDropped,
    },
    async (msg: Msg) => {
      if (!msg.reply) {
        return;
      }
      try {
        const reply = await handler(msg.data, msg.subject, msg.headers);
        msg.respond(reply);
      } catch {
        // Leave UNANSWERED — fail-closed. The server denies the connect attempt
        // on its callout timeout; a responder error never grants access.
      }
    },
    options.resubscribeDelayMs,
  );
  return {
    close: async () => {
      unsubscribe();
      await nc.drain();
    },
  };
}

/** One NATS message as the agent gateway carries it over a host's link. */
export type AgentLinkNatsMessage = {
  subject: string;
  reply?: string;
  headers?: Array<[string, string]>;
  data: Uint8Array;
};

/**
 * The NATS connection the compute agent gateway bridges every sandbox agent's
 * traffic through: plain subscribe and publish, with reply subjects and
 * headers, on the API's own NATS login. The gateway itself
 * enforces each agent's subject permissions before it calls these.
 */
export interface AgentLinkNats {
  /** The server's max_payload. */
  maxPayload(): number;
  subscribe(
    subject: string,
    queue: string | undefined,
    onMessage: (message: AgentLinkNatsMessage) => void,
  ): () => void;
  publish(
    subject: string,
    data: Uint8Array,
    options?: { reply?: string; headers?: Array<[string, string]> },
  ): void;
  close(): Promise<void>;
}

export async function createAgentLinkNatsConnection(
  natsUrl: string,
  auth: { user: string; pass: string } | undefined,
  options: { name?: string; logger?: EventLogger; connect?: typeof connect } = {},
): Promise<AgentLinkNats> {
  const connectOptions: ConnectionOptions = {
    servers: natsUrl,
    name: options.name ?? "opengeni-agent-gateway",
  };
  if (auth) {
    connectOptions.user = auth.user;
    connectOptions.pass = auth.pass;
  }
  const nc = await connectNats(withReconnectDefaults(connectOptions), options.connect);
  logConnectionStatus(nc, "agent-gateway", options.logger);
  return {
    maxPayload: () => nc.info?.max_payload ?? 1024 * 1024,
    subscribe: (subject, queue, onMessage) => {
      const subscription = nc.subscribe(subject, {
        ...(queue ? { queue } : {}),
        callback: (error, msg) => {
          if (error) return;
          const pairs: Array<[string, string]> = [];
          if (msg.headers) {
            for (const key of msg.headers.keys()) {
              for (const value of msg.headers.values(key)) pairs.push([key, value]);
            }
          }
          onMessage({
            subject: msg.subject,
            ...(msg.reply ? { reply: msg.reply } : {}),
            ...(pairs.length > 0 ? { headers: pairs } : {}),
            data: msg.data,
          });
        },
      });
      return () => {
        try {
          subscription.unsubscribe();
        } catch {
          // A closed connection has no subscription left to end.
        }
      };
    },
    publish: (subject, data, publishOptions = {}) => {
      let hdrs: ReturnType<typeof natsHeaders> | undefined;
      if (publishOptions.headers && publishOptions.headers.length > 0) {
        hdrs = natsHeaders();
        for (const [key, value] of publishOptions.headers) hdrs.append(key, value);
      }
      nc.publish(subject, data, {
        ...(publishOptions.reply ? { reply: publishOptions.reply } : {}),
        ...(hdrs ? { headers: hdrs } : {}),
      });
    },
    close: async () => {
      await nc.drain();
    },
  };
}

/**
 * Optional timing seam for {@link appendAndPublishEvents}: `onAppend` fires after
 * the durable DB write, `onPublish` after the best-effort live fan-out (on both
 * success AND failure of the publish, so a broker blip still records its latency).
 * Kept as a plain callback so the events package takes no dependency on the
 * observability package; the worker wires it to Prometheus histograms.
 */
export type AppendPublishObserver = {
  onAppend?: (info: { durationSeconds: number; count: number }) => void;
  onAppendPhase?: SessionEventAppendObserver["onPhase"];
  onPublish?: (info: { durationSeconds: number; count: number }) => void;
};

export type AppendPublishOptions = AppendPublishObserver & {
  /** Test/host persistence seam; production uses the database implementation. */
  appendSessionEvents?: typeof appendSessionEvents;
};

/**
 * Invoke a phase-timing callback with the elapsed seconds since `startedAt` and the
 * event count, swallowing any throw so a metrics sink can never break the
 * append/publish path. Exported for direct unit testing: the wider test suite
 * installs a process-global `mock.module("@opengeni/events")` that stubs
 * `appendAndPublishEvents` (spreading the real module for everything else), so the
 * observer wiring can only be exercised through a helper that survives that mock.
 */
export function observeSince(
  fn: ((info: { durationSeconds: number; count: number }) => void) | undefined,
  startedAt: number,
  count: number,
): void {
  if (!fn) {
    return;
  }
  try {
    fn({
      durationSeconds: Math.max(0, (performance.now() - startedAt) / 1000),
      count,
    });
  } catch {
    // Metrics emission must never affect the append/publish path.
  }
}

export async function appendAndPublishEvents(
  db: Database,
  bus: EventBus,
  workspaceId: string,
  sessionId: string,
  events: AppendEventInput[],
  options: AppendPublishOptions = {},
): Promise<SessionEvent[]> {
  const appendStartedAt = performance.now();
  const appended = await (options.appendSessionEvents ?? appendSessionEvents)(
    db,
    workspaceId,
    sessionId,
    events,
  );
  observeSince(options.onAppend, appendStartedAt, appended.length);
  await publishDurableSessionEvents(bus, workspaceId, sessionId, appended, options);
  return appended;
}

/**
 * Best-effort live fanout for events another DB helper already committed in
 * the same transaction as related durable state. This must never append again.
 */
export async function publishDurableSessionEvents(
  bus: EventBus,
  workspaceId: string,
  sessionId: string,
  appended: SessionEvent[],
  observe?: AppendPublishObserver,
): Promise<void> {
  if (appended.length === 0) {
    return;
  }
  // The committed DB events are the durable system of record; this publish is only a
  // best-effort LIVE fan-out. Guard it so NO EventBus implementation can throw an
  // in-flight agent turn to death on a transient NATS disconnect — consumers
  // reconcile any missed live events from the durable log via the events/stream
  // endpoint (DB replay + gap-backfill). The managed `createNatsEventBus` bus
  // already swallows internally, so this catch is the belt-and-suspenders guard
  // for any other bus impl (and a fully CLOSED connection during shutdown).
  const publishStartedAt = performance.now();
  try {
    await bus.publish(workspaceId, sessionId, appended);
  } catch {
    console.warn("[events] live publish failed; durable events reconcile on stream replay", {
      errorClass: "EventPublishOperationError",
      errorCode: "session_event_live_publish_failed",
      origin: "events",
      eventCount: appended.length,
    });
  }
  observeSince(observe?.onPublish, publishStartedAt, appended.length);
}

/**
 * Best-effort live fanout of already durable events that may belong to several
 * sessions of a workspace, such as the commands a lost sandbox ended. Durable
 * catch-up remains the source of truth, so failures are only reported.
 */
export async function publishDurableEventsBySession(
  bus: Pick<EventBus, "publish"> | null | undefined,
  workspaceId: string,
  events: readonly SessionEvent[] | undefined,
  onError: (error: unknown) => void = () => undefined,
): Promise<void> {
  if (!bus || !events?.length) return;
  for (const sessionId of new Set(events.map((event) => event.sessionId))) {
    await bus
      .publish(
        workspaceId,
        sessionId,
        events.filter((event) => event.sessionId === sessionId),
      )
      .catch(onError);
  }
}

/** Best-effort fanout for a workspace-control event already committed in PostgreSQL. */
export async function publishDurableWorkspaceControlEvent(
  bus: EventBus,
  workspaceId: string,
  event: WorkspaceControlEvent,
): Promise<void> {
  try {
    await bus.publishWorkspaceControl(workspaceId, event);
  } catch {
    console.warn(
      "[events] workspace-control live publish failed; durable event reconciles on stream replay",
      {
        errorClass: "EventPublishOperationError",
        errorCode: "workspace_control_live_publish_failed",
        origin: "events",
      },
    );
  }
}

export async function appendAndPublishTurnEventsFenced(
  db: Database,
  bus: EventBus,
  workspaceId: string,
  sessionId: string,
  turnId: string,
  executionGeneration: number,
  attemptId: string,
  events: AppendEventInput[],
  observe?: AppendPublishObserver,
  mutate?: SessionEventMutationInput,
): Promise<{
  events: SessionEvent[];
  accepted: boolean;
  canonicalStartupMilestones: CanonicalTurnStartupMilestoneReceipt[];
}> {
  const appendStartedAt = performance.now();
  const result = await appendSessionEventsForTurnAttempt(
    db,
    workspaceId,
    sessionId,
    turnId,
    executionGeneration,
    attemptId,
    events,
    observe?.onAppendPhase ? { onPhase: observe.onAppendPhase } : undefined,
    mutate,
  );
  observeSince(observe?.onAppend, appendStartedAt, result.events.length);
  if (result.events.length === 0) return result;
  const publishStartedAt = performance.now();
  try {
    await bus.publish(workspaceId, sessionId, result.events);
  } catch {
    console.warn("[events] live fenced publish failed; events remain durable", {
      errorClass: "EventPublishOperationError",
      errorCode: "fenced_event_live_publish_failed",
      origin: "events",
      eventCount: result.events.length,
    });
  }
  observeSince(observe?.onPublish, publishStartedAt, result.events.length);
  return result;
}

function subscribeSession(
  nc: NatsConnection,
  workspaceId: string,
  sessionId: string,
  onEvents: (events: SessionEvent[]) => void | Promise<void>,
  busOptions: EventBusOptions,
  subscriptionOptions: BusSubscriptionOptions | undefined,
): () => void {
  return subscribeWithTermination(
    nc,
    {
      label: "session-events",
      kind: "session_events",
      subject: sessionSubject(workspaceId, sessionId),
      logger: busOptions.logger,
      onSubscriptionTerminated: busOptions.onSubscriptionTerminated,
      onSubscriptionMessageDropped: busOptions.onSubscriptionMessageDropped,
    },
    async (msg: Msg) => {
      const decoded = subscriptionMessageStep("decode", () => {
        const message = codec.decode(msg.data) as SessionBusMessage | SessionEvent;
        const events = "events" in message ? message.events : [message];
        // Also rejects anything that is not a list.
        events.forEach(decodedObject);
        return events;
      });
      // The publisher bounded these already; only what it did not is cut here.
      const events = subscriptionMessageStep("size_limit", () =>
        decoded.map((event) =>
          boundSessionEvent(event, { surface: "nats_legacy_guard", keepAlreadyBounded: true }),
        ),
      );
      await onEvents(events);
    },
    subscriptionOptions,
  );
}

/**
 * A binary request/reply over the managed connection. Returns ONLY the reply
 * bytes (the `RequestReply` shape) — the request/reply error semantics (a
 * no-responder NATS 503, a request timeout) propagate as the rejected promise so
 * the caller owns the mapping. The reply is delivered via the connection's
 * built-in mux inbox; no extra subscription is created here.
 */
async function requestReply(
  nc: NatsConnection,
  subject: string,
  payload: Uint8Array,
  timeout: number,
  requestHeaders?: Record<string, string>,
): Promise<RequestReply> {
  let sent: ReturnType<typeof natsHeaders> | undefined;
  for (const [name, value] of Object.entries(requestHeaders ?? {})) {
    sent ??= natsHeaders();
    sent.set(name, value);
  }
  const msg: Msg = await nc.request(subject, payload, {
    timeout,
    ...(sent ? { headers: sent } : {}),
  });
  return { data: msg.data, ...(msg.headers ? { headers: msg.headers } : {}) };
}

/**
 * Subscribe to `subject` and reply to every request with the handler's bytes,
 * over the SAME connection. The responder side of request/reply: each delivered
 * `Msg` carries a `reply` inbox; `msg.respond(bytes)` publishes the answer there.
 * A handler that throws (or a message with no `reply` subject) is left unanswered
 * — the requester then sees a timeout, never a malformed reply.
 */
function subscribeRequests(
  nc: NatsConnection,
  subject: string,
  handler: RequestHandler,
  busOptions: EventBusOptions,
): () => void {
  return subscribeWithResubscribe(
    nc,
    {
      label: "request-responder",
      kind: "request_responder",
      subject,
      logger: busOptions.logger,
      onSubscriptionTerminated: busOptions.onSubscriptionTerminated,
      onSubscriptionMessageDropped: busOptions.onSubscriptionMessageDropped,
    },
    async (msg: Msg) => {
      // A request always carries a reply inbox; a plain publish to this subject
      // (no reply) is ignored - request/reply is the only contract here.
      if (!msg.reply) {
        return;
      }
      try {
        const reply = await handler(msg.data, msg.subject);
        msg.respond(reply);
      } catch {
        // Leave the request unanswered: the requester's request times out, which
        // the selfhosted control plane reads as a transient blip (reconnecting),
        // never a malformed reply. The responder stays subscribed for the next op.
      }
    },
    busOptions.resubscribeDelayMs,
  );
}

/**
 * Subscribe to the one-way agent event plane: deliver each published payload (the
 * agent's `AgentEvent` heartbeat / going-offline, NOT a request/reply) to the
 * handler with its concrete subject. A plain `nc.subscribe` (no reply); a handler
 * that throws is swallowed so one bad event never tears down the subscription
 * (ingestion is best-effort — a metrics gap is never fatal).
 */
function subscribeAgentEvents(
  nc: NatsConnection,
  subject: string,
  handler: (payload: Uint8Array, subject: string) => void | Promise<void>,
  busOptions: EventBusOptions,
  subscriptionOptions?: { queue?: string },
): () => void {
  return subscribeWithResubscribe(
    nc,
    {
      label: "agent-events",
      kind: "agent_events",
      subject,
      ...(subscriptionOptions?.queue ? { queue: subscriptionOptions.queue } : {}),
      logger: busOptions.logger,
      onSubscriptionTerminated: busOptions.onSubscriptionTerminated,
      onSubscriptionMessageDropped: busOptions.onSubscriptionMessageDropped,
    },
    async (msg: Msg) => {
      try {
        await handler(msg.data, msg.subject);
      } catch {
        // Swallow: best-effort ingestion. The subscription stays live for the
        // next event.
      }
    },
    busOptions.resubscribeDelayMs,
  );
}

export function formatSse<T extends { sequence: number; type: string }>(
  event: T,
  idSequence = event.sequence,
): string {
  const trustedId =
    Number.isSafeInteger(idSequence) && idSequence >= event.sequence ? idSequence : event.sequence;
  // Legacy type strings may not be legal SSE field values. Keep the canonical
  // event unchanged in JSON; only the transport dispatch name needs a fallback.
  const dispatchType = /[\r\n]/u.test(event.type) ? "session.event.envelope_omitted" : event.type;
  return [
    `id: ${trustedId}`,
    `event: ${dispatchType}`,
    `data: ${JSON.stringify(event)}`,
    "",
    "",
  ].join("\n");
}

/** Canonical one-event NATS payload with an exact broker byte assertion. */
export function workspaceControlEventNatsPayload(event: WorkspaceControlEvent): Uint8Array {
  const bounded = boundWorkspaceControlEvent(event, {
    surface: "nats_legacy_guard",
  });
  const encoded = codec.encode(bounded);
  if (encoded.byteLength > WORKSPACE_CONTROL_NATS_MESSAGE_MAX_BYTES) {
    throw new RangeError(
      `Workspace-control event cannot fit in the NATS envelope (${encoded.byteLength} > ${WORKSPACE_CONTROL_NATS_MESSAGE_MAX_BYTES} bytes)`,
    );
  }
  return encoded;
}

/** Defensively bounds current and historical workspace invalidations per frame. */
export function formatWorkspaceControlEventSse(event: WorkspaceControlEvent): string {
  const bounded = boundWorkspaceControlEvent(event, {
    surface: "sse_legacy_guard",
  });
  const formatted = formatSse(bounded);
  const bytes = new TextEncoder().encode(formatted).byteLength;
  if (bytes > SESSION_EVENT_SSE_FRAME_MAX_BYTES) {
    throw new RangeError(
      `Bounded workspace-control SSE frame exceeds its envelope (${bytes} > ${SESSION_EVENT_SSE_FRAME_MAX_BYTES} bytes)`,
    );
  }
  return formatted;
}

/**
 * Cursor-only control frame. A reader that may not see some session-scope
 * control events (another person's private chat) still needs to advance past
 * them, or a finite batch made only of hidden events would be re-read forever.
 * It carries no session, action or actor.
 */
export function formatWorkspaceControlCursorSse(workspaceId: string, sequence: number): string {
  return formatSse({ type: "workspace.control.cursor", workspaceId, sequence });
}

/** Serialize exact durable content; the SSE queue backpressures whole frames. */
export function formatSessionEventSse(
  event: SessionEvent,
  coveredThrough = event.sequence,
): string {
  // Session content is not a diagnostic preview. Page replay and coalescing
  // bound accumulation without rewriting an individual durable event.
  return formatSse(event, coveredThrough);
}

/**
 * Split an already-durable batch by exact encoded NATS bytes. Each event is
 * defensively normalized first so historical oversized rows cannot exceed the
 * broker envelope. Sequence and ordering are unchanged across chunks.
 */
export function sessionEventBatchesByBytes(
  workspaceId: string,
  sessionId: string,
  events: readonly SessionEvent[],
  maxBytes = SESSION_EVENT_NATS_MESSAGE_MAX_BYTES,
): SessionEvent[][] {
  const bounded = events.map((event) => boundSessionEventForSurface(event, "nats_legacy_guard"));
  const batches: SessionEvent[][] = [];
  let current: SessionEvent[] = [];
  for (const event of bounded) {
    const candidate = [...current, event];
    const encodedBytes = codec.encode({
      workspaceId,
      sessionId,
      events: candidate,
    }).byteLength;
    if (current.length > 0 && encodedBytes > maxBytes) {
      batches.push(current);
      current = [event];
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) batches.push(current);
  for (const batch of batches) {
    const encodedBytes = codec.encode({
      workspaceId,
      sessionId,
      events: batch,
    }).byteLength;
    if (encodedBytes > maxBytes) {
      throw new RangeError(
        `Session event cannot fit in the configured NATS envelope (${encodedBytes} > ${maxBytes} bytes)`,
      );
    }
  }
  return batches;
}

/** Select whole HTTP events; one oversized event travels alone with its cursor. */
export function boundSessionEventHttpPage(
  events: readonly SessionEvent[],
  options: {
    direction: "after" | "before";
    maxBytes?: number;
    /** Bounded previews are opt-in for diagnostic consumers, never chat. */
    eventProjection?: "bounded" | "exact";
    /** Out-of-band raw coverage for events synthesized by trusted coalescing. */
    coveredThroughBySequence?: ReadonlyMap<number, number>;
  },
): {
  events: SessionEvent[];
  truncated: boolean;
  nextSequence: number | null;
  bytes: number;
} {
  const maxBytes = options.maxBytes ?? SESSION_EVENT_HTTP_PAGE_MAX_BYTES;
  const selected: SessionEvent[] = [];
  let bytes = 2; // []
  const projected =
    options.eventProjection !== "bounded"
      ? [...events]
      : events.map((event) => boundSessionEventForSurface(event, "http_projection"));
  const candidates = options.direction === "after" ? projected : [...projected].reverse();
  for (const event of candidates) {
    const eventBytes = sessionEventJsonBytes(event);
    const separator = selected.length === 0 ? 0 : 1;
    if (selected.length > 0 && bytes + separator + eventBytes > maxBytes) break;
    selected.push(event);
    bytes += separator + eventBytes;
  }
  if (options.direction === "before") selected.reverse();
  if (projected.length > 0 && selected.length === 0) {
    throw new RangeError(
      `A bounded session event cannot fit in the configured HTTP page envelope (${maxBytes} bytes)`,
    );
  }
  const truncated = selected.length < projected.length;
  const edge = options.direction === "after" ? selected.at(-1) : selected[0];
  return {
    events: selected,
    truncated,
    nextSequence:
      edge === undefined
        ? null
        : options.direction === "after"
          ? Math.max(
              edge.sequence,
              options.coveredThroughBySequence?.get(edge.sequence) ?? edge.sequence,
            )
          : edge.sequence,
    bytes,
  };
}

/** Return one count+byte-bounded workspace-control page and resume cursor. */
export function boundWorkspaceControlHttpPage(
  events: readonly WorkspaceControlEvent[],
  maxBytes = WORKSPACE_CONTROL_HTTP_PAGE_MAX_BYTES,
): {
  events: WorkspaceControlEvent[];
  truncated: boolean;
  nextSequence: number | null;
  bytes: number;
} {
  const projected = events.map((event) =>
    boundWorkspaceControlEvent(event, { surface: "http_projection" }),
  );
  const selected: WorkspaceControlEvent[] = [];
  let bytes = 2; // []
  for (const event of projected) {
    const eventBytes = sessionEventJsonBytes(event);
    const separator = selected.length === 0 ? 0 : 1;
    if (bytes + separator + eventBytes > maxBytes) break;
    selected.push(event);
    bytes += separator + eventBytes;
  }
  if (projected.length > 0 && selected.length === 0) {
    throw new RangeError(
      `A bounded workspace-control event cannot fit in the HTTP page envelope (${maxBytes} bytes)`,
    );
  }
  return {
    events: selected,
    truncated: selected.length < projected.length,
    nextSequence: selected.at(-1)?.sequence ?? null,
    bytes,
  };
}

function boundSessionEventForSurface(
  event: SessionEvent,
  surface: SessionEventBoundarySurface,
): SessionEvent {
  return boundSessionEvent(event, { surface });
}

function observeEventBoundaries(events: readonly SessionEvent[], logger?: EventLogger): void {
  for (const event of events) {
    const boundary = sessionEventPayloadTruncation(event.payload);
    if (!boundary) continue;
    (logger?.debug ?? silentLogger.debug)("Session event payload is a bounded audit preview", {
      eventType: event.type,
      surface: boundary.surface,
      reason: boundary.reason,
      originalBytes: boundary.originalBytes,
      deliveredBytes: boundary.deliveredBytes,
      estimatedOriginalTokens: boundary.estimatedOriginalTokens,
      estimatedDeliveredTokens: boundary.estimatedDeliveredTokens,
      fullEvidenceAvailable: boundary.fullEvidence.available,
      retainedOutputKind: boundary.fullEvidence.available ? boundary.fullEvidence.kind : null,
    });
  }
}

function workspaceControlSubject(workspaceId: string): string {
  return `workspaces.${workspaceId}.control`;
}
