// apps/api/src/sandbox/metrics-ingestion.ts — the M10 metrics INGESTION consumer
// + the connect-Hello DISPLAY-REFRESH consumer. The
// enrolled agent piggybacks a `MetricsSample` on its ~5s heartbeat (an
// `AgentEvent` published one-way on the exact process events subject) and publishes a
// `Hello` (its live self-description) on the exact process hello subject on every connect
// /reconnect. This module owns the two agent→control-plane inbound consumers:
//
//   `agent.*.*.connection.*.events` (heartbeat) →
//     1. touchEnrollmentLastSeen  — the liveness cursor (online/reconnecting/offline
//        derivation + the M3 probe disambiguation).
//     2. ingestMachineMetricsSample — UPSERT machine_metrics_latest (the "now" row)
//        + APPEND a machine_metrics_series row downsampled to ~1/min.
//     A GOING-OFFLINE event is not a metrics point — liveness flips via the lease/
//     probe path; we skip it here (no-op).
//
//   `agent.*.*.connection.*.hello` (connect) →
//     refreshEnrollmentDisplay — reconcile `enrollments.has_display` to the LIVE
//     capability the Hello reports. `has_display` was previously FROZEN at the
//     enroll-time offer snapshot; a machine that GAINS a display later (a Mac that
//     grants Screen Recording, a box whose Xvfb starts) or LOSES one never
//     re-surfaced. Consuming the Hello's `capabilities.desktop` / `display` makes
//     `has_display` track reality (both directions), which the desktop-capability
//     gate (packages/runtime capabilities.ts) keys off.
//     refreshEnrollmentOpStream — reconcile `enrollments.op_stream` to the LIVE
//     runner capability the Hello reports. Exec is unavailable unless the runner
//     advertises the streaming engine.
//
// Both consumers are BEST-EFFORT and fail-soft: a decode/DB error for one message
// is logged + swallowed (the bus subscription already swallows handler throws) so
// a metrics blip / a display-refresh write failure never tears down the consumer,
// back-pressures the agent, or breaks its connect. Event ingestion drains the NATS
// subscription immediately into exact-subject queues: different runner connections
// progress concurrently, one runner's ordering is preserved, and consecutive queued
// heartbeats collapse latest-wins. A delayed heartbeat backlog therefore cannot keep
// renewing a dead runner's short connection lease one stale message at a time.

import {
  adoptEnrollmentAgentUpdate,
  clearEnrollmentWentOffline,
  disconnectAttachedBrowserDevices,
  advanceEnrollmentAgentUpdate,
  enrollmentMacPermissionCapabilities,
  enrollmentMacPermissions,
  getEnrollment,
  getLiveEnrollmentConnection,
  ingestMachineMetricsSample,
  reconcileAttachedBrowserInventory,
  recordQuietMachineReport,
  releaseEnrollmentConnection,
  renewEnrollmentConnection,
  sessionsWithActiveOpOnEnrollment,
  setEnrollmentDisplayState,
  setEnrollmentAgentRuntime,
  setEnrollmentOpStreamState,
  type AppendEventInput,
  type Database,
  type EnrollmentMacPermissions,
  type EnrollmentRecord,
  type MachineMetricsSample,
  type QuietMachineReport,
} from "@opengeni/db";
import {
  AttachedBrowserConnectionEnd as AttachedBrowserConnectionEndContract,
  AttachedBrowserInventorySnapshot as AttachedBrowserInventoryContract,
  MachineUpdateBlocker,
  type AttachedBrowserInventorySnapshot as AttachedBrowserInventoryContractValue,
  type AttachedBrowserConnectionEnd as AttachedBrowserConnectionEndValue,
} from "@opengeni/contracts";
import { appendAndPublishEvents, type EventBus } from "@opengeni/events";
import type { Observability } from "@opengeni/observability";
import type { SessionWorkflowClient } from "@opengeni/core";
import {
  connectedCommandFailureReason,
  normalizeConnectedMachineWorkspaceRoot,
} from "@opengeni/runtime/sandbox";
import { UPDATE_POSTPONED_FOR_ANOTHER_UPDATE, type AutomaticAgentUpdater } from "./agent-update";
import { compareAgentVersions } from "./machines";
import type { ComputeDiskGrowth } from "./compute-disk-growth";
import {
  AgentEvent,
  AgentUpdateStage,
  Arch,
  AttachedBrowserConnectionEndReason as WireConnectionEndReason,
  GoingOfflineReason,
  Hello,
  Os,
  goingOfflineReasonToJSON,
  type AttachedBrowserConnectionEnd as WireAttachedBrowserConnectionEnd,
  type AttachedBrowserInventorySnapshot as WireAttachedBrowserInventorySnapshot,
  type Heartbeat,
  type MetricsSample,
} from "@opengeni/agent-proto";
import { AGENT_CONNECTION_LEASE_MS } from "./connection-authority";
import { reconcileScreenControlOnHello } from "./screen-control";
import { ingestConnectedCommandCompletion } from "./command-completion";
import {
  createConnectedCommandCompletionLocator,
  type ConnectedCommandCompletionLocator,
} from "./completion-locator";
import { answerOperationInventory } from "./operation-inventory";
import { errorMessage } from "@opengeni/contracts/values";

/** The wildcard subject the agent event plane publishes heartbeats on. */
export const AGENT_EVENTS_SUBJECT = "agent.*.*.connection.*.events";

/** The wildcard subject the agent publishes its connect Hello on. */
export const AGENT_HELLO_SUBJECT = "agent.*.*.connection.*.hello";

/** An update operation id (a UUID), checked before it reaches the database. */
const UPDATE_OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type QueuedAgentEvent = {
  payload: Uint8Array;
  subject: string;
  heartbeat: boolean;
};

type AgentEventQueueState = {
  scheduled: boolean;
  pending: QueuedAgentEvent[];
};

type ScheduledAgentEventQueue = {
  subject: string;
  state: AgentEventQueueState;
};

export type AgentEventIngestionScheduler = {
  enqueue: (payload: Uint8Array, subject: string) => void;
  whenIdle: () => Promise<void>;
  close: () => void;
};

function payloadIsHeartbeat(payload: Uint8Array): boolean {
  try {
    return AgentEvent.decode(payload).event?.$case === "heartbeat";
  } catch {
    // Preserve the normal decoder/logging path for malformed events. They are
    // barriers rather than heartbeat-coalescing candidates.
    return false;
  }
}

/**
 * Drain agent events without making every Connected Machine wait behind one
 * deployment-wide serial DB queue. Within this consumer, each exact process subject retains FIFO order;
 * separate subjects drain concurrently. Consecutive pending heartbeats for one
 * subject are latest-wins because they are point-in-time liveness/metrics samples,
 * while GoingOffline and update-progress events remain ordered barriers. Exit
 * collectors use a separate exact-operation lane: draining retained output must
 * not hold that machine's heartbeats or unrelated command completions hostage.
 * Operation inventory pages share that lane, in their own FIFO queue per
 * runner process, because answering one can collect retained output too.
 */
export function createAgentEventIngestionScheduler(
  handler: (payload: Uint8Array, subject: string) => void | Promise<void>,
  options: { maxConcurrentSubjects?: number; onHeartbeatCoalesced?: () => void } = {},
): AgentEventIngestionScheduler {
  // Data-plane collectors must never consume heartbeat/control admission. Both
  // lanes reuse the existing concurrency discipline, with independent capacity.
  const control = createAgentEventIngestionLane(handler, options);
  const completions = createAgentEventIngestionLane(handler, options);
  return {
    enqueue(payload, subject) {
      let completion = false;
      try {
        const kind = AgentEvent.decode(payload).event?.$case;
        completion = kind === "operationCompleted" || kind === "operationInventory";
      } catch {
        /* The control handler owns malformed-event diagnostics. */
      }
      (completion ? completions : control).enqueue(payload, subject);
    },
    async whenIdle() {
      await Promise.all([control.whenIdle(), completions.whenIdle()]);
    },
    close() {
      control.close();
      completions.close();
    },
  };
}

function createAgentEventIngestionLane(
  handler: (payload: Uint8Array, subject: string) => void | Promise<void>,
  options: { maxConcurrentSubjects?: number; onHeartbeatCoalesced?: () => void } = {},
): AgentEventIngestionScheduler {
  const maxConcurrentSubjects = options.maxConcurrentSubjects ?? 32;
  if (!Number.isSafeInteger(maxConcurrentSubjects) || maxConcurrentSubjects <= 0) {
    throw new RangeError("maxConcurrentSubjects must be a positive safe integer");
  }

  const states = new Map<string, AgentEventQueueState>();
  const readySubjects: ScheduledAgentEventQueue[] = [];
  const idleWaiters = new Set<() => void>();
  let accepting = true;
  let activeSubjects = 0;

  const resolveIdleWaiters = (): void => {
    if (states.size !== 0) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  };

  async function drain(subject: string, state: AgentEventQueueState): Promise<void> {
    while (true) {
      const event = state.pending.shift();
      if (!event) break;
      try {
        await handler(event.payload, event.subject);
      } catch {
        // Agent-event ingestion is best-effort. One bad event must not strand the
        // exact-subject queue or prevent later heartbeats from restoring liveness.
      }
    }

    activeSubjects -= 1;
    state.scheduled = false;
    if (state.pending.length > 0) {
      schedule(subject, state);
    } else {
      if (states.get(subject) === state) states.delete(subject);
      resolveIdleWaiters();
    }
    pump();
  }

  function pump(): void {
    while (activeSubjects < maxConcurrentSubjects) {
      const next = readySubjects.shift();
      if (!next) return;
      if (states.get(next.subject) !== next.state || !next.state.scheduled) continue;
      activeSubjects += 1;
      void drain(next.subject, next.state);
    }
  }

  function schedule(subject: string, state: AgentEventQueueState): void {
    if (state.scheduled) return;
    state.scheduled = true;
    readySubjects.push({ subject, state });
    pump();
  }

  return {
    enqueue(payload, subject) {
      if (!accepting) return;
      const heartbeat = payloadIsHeartbeat(payload);
      let queueKey = subject;
      let completion = false;
      try {
        const event = AgentEvent.decode(payload).event;
        if (event?.$case === "operationCompleted") {
          completion = true;
          queueKey = `${subject}:operation:${event.operationCompleted.opId}`;
        } else if (event?.$case === "operationInventory") {
          // Every page is answered, in order: never coalesced.
          queueKey = `${subject}:inventory`;
        }
      } catch {
        /* The handler owns malformed payload diagnostics. */
      }
      let state = states.get(queueKey);
      if (!state) {
        state = { scheduled: false, pending: [] };
        states.set(queueKey, state);
      }

      const queued = { payload, subject, heartbeat };
      const lastIndex = state.pending.length - 1;
      if (lastIndex >= 0 && (completion || (heartbeat && state.pending[lastIndex]!.heartbeat))) {
        state.pending[lastIndex] = queued;
        if (heartbeat) options.onHeartbeatCoalesced?.();
      } else {
        state.pending.push(queued);
      }

      schedule(queueKey, state);
    },
    async whenIdle() {
      if (states.size === 0) return;
      await new Promise<void>((resolve) => idleWaiters.add(resolve));
    },
    close() {
      accepting = false;
      for (const state of states.values()) {
        state.pending.length = 0;
      }
      resolveIdleWaiters();
    },
  };
}

/**
 * Parse `agent.<ws>.<id>.connection.<instance>.<tail>` into its exact authority,
 * expected tail token. Returns null for a subject that does not match the shape
 * (defensive — the subscription pattern already constrains it).
 */
function parseAgentSubject(
  subject: string,
  tail: "events" | "hello",
): { workspaceId: string; agentId: string; connectionInstanceId: string } | null {
  const parts = subject.split(".");
  if (
    parts.length !== 6 ||
    parts[0] !== "agent" ||
    parts[3] !== "connection" ||
    !parts[4] ||
    parts[5] !== tail
  ) {
    return null;
  }
  return {
    workspaceId: parts[1]!,
    agentId: parts[2]!,
    connectionInstanceId: parts[4]!,
  };
}

/** Parse the exact process events subject (heartbeat plane). */
export function parseAgentEventSubject(
  subject: string,
): { workspaceId: string; agentId: string; connectionInstanceId: string } | null {
  return parseAgentSubject(subject, "events");
}

/** Parse the exact process hello subject (connect plane). */
export function parseAgentHelloSubject(
  subject: string,
): { workspaceId: string; agentId: string; connectionInstanceId: string } | null {
  return parseAgentSubject(subject, "hello");
}

/**
 * Project a wire `MetricsSample` (proto, ms-stamped, GPU as a repeated list) to
 * the DB `MachineMetricsSample`. The proto byte/count fields are protobuf-encoded
 * as decimal strings (uint64) on the TS side (ts-proto `string`); coerce to
 * numbers. The DB carries a single `gpuUtilPercent` + `gpuMemUsedBytes`/Total —
 * we take the FIRST GPU (the dashboard surfaces the primary accelerator); absent
 * GPUs stay null (the not-reported contract). A zero on a non-GPU field is the
 * agent's "not reported" (we keep it null-friendly via `nullIfZero` only for the
 * GPU plane; cpu/mem/disk 0 is a legitimate reading the dashboard shows as 0).
 */
export function wireSampleToDbSample(wire: MetricsSample): MachineMetricsSample {
  const num = (v: string | number): number => (typeof v === "number" ? v : Number(v));
  const firstGpu = wire.gpus[0];
  return {
    cpuPercent: wire.cpuPercent,
    load1: wire.load1,
    load5: wire.load5,
    load15: wire.load15,
    memUsedBytes: num(wire.memUsedBytes),
    memTotalBytes: num(wire.memTotalBytes),
    diskUsedBytes: num(wire.diskUsedBytes),
    diskTotalBytes: num(wire.diskTotalBytes),
    gpuUtilPercent: firstGpu ? firstGpu.utilPercent : null,
    gpuMemUsedBytes: firstGpu ? num(firstGpu.memUsedBytes) : null,
    gpuMemTotalBytes: firstGpu ? num(firstGpu.memTotalBytes) : null,
    contention: wire.runQueue,
    // The sample carries its own wall-clock stamp (epoch ms); fall back to now on
    // a missing/zero stamp so a series row is never NULL-dated.
    sampledAt:
      wire.sampledAtMs && Number(wire.sampledAtMs) > 0
        ? new Date(Number(wire.sampledAtMs))
        : new Date(),
  };
}

/** Validate and project one wire inventory before it reaches durable browser
 *  discovery. Unknown enum values and unsafe uint64 counters reject the whole
 *  authoritative snapshot instead of partially disconnecting good endpoints. */
export function wireAttachedBrowserInventoryToContract(
  wire: WireAttachedBrowserInventorySnapshot,
): AttachedBrowserInventoryContractValue {
  return AttachedBrowserInventoryContract.parse({
    bridgeGeneration: wire.bridgeGeneration,
    revision: safeWireInteger(wire.revision, "browser inventory revision"),
    devices: wire.devices.map((device) => ({
      id: device.id,
      name: device.name,
      profileLabel: device.profileLabel.trim() || null,
      browserName: device.browserName,
      browserVersion: device.browserVersion,
      extensionVersion: device.extensionVersion,
      platform: wireBrowserPlatform(device.platform),
      architecture: wireBrowserArchitecture(device.arch),
      connectionGeneration: device.connectionGeneration,
      inventoryRevision: safeWireInteger(
        device.inventoryRevision,
        "attached browser inventory revision",
      ),
      tabCount: safeWireInteger(device.tabCount, "attached browser tab count"),
      capabilities: device.capabilities,
    })),
    connectionEnds: (wire.connectionEnds ?? []).flatMap(wireConnectionEndToContract),
  });
}

const WIRE_CONNECTION_END_REASONS = new Map<
  WireConnectionEndReason,
  AttachedBrowserConnectionEndValue["reason"]
>([
  [
    WireConnectionEndReason.ATTACHED_BROWSER_CONNECTION_END_REASON_BROWSER_CLOSED_PORT,
    "browser_closed_port",
  ],
  [
    WireConnectionEndReason.ATTACHED_BROWSER_CONNECTION_END_REASON_BROWSER_MESSAGE_INVALID,
    "browser_message_invalid",
  ],
  [
    WireConnectionEndReason.ATTACHED_BROWSER_CONNECTION_END_REASON_BROWSER_OUTPUT_FAILED,
    "browser_output_failed",
  ],
  [
    WireConnectionEndReason.ATTACHED_BROWSER_CONNECTION_END_REASON_NATIVE_HOST_LOST,
    "native_host_lost",
  ],
  [WireConnectionEndReason.ATTACHED_BROWSER_CONNECTION_END_REASON_AGENT_REJECTED, "agent_rejected"],
]);

/** Connection ends are diagnostics. One the contract cannot hold (a future
 *  reason, or the generation of a hello the bridge rejected as malformed) is
 *  dropped instead of rejecting the authoritative device inventory. */
function wireConnectionEndToContract(
  wire: WireAttachedBrowserConnectionEnd,
): AttachedBrowserConnectionEndValue[] {
  const reason = WIRE_CONNECTION_END_REASONS.get(wire.reason);
  const endedAtMs = Number(wire.endedAtUnixMs);
  if (!reason || !Number.isSafeInteger(endedAtMs) || endedAtMs <= 0) return [];
  const parsed = AttachedBrowserConnectionEndContract.safeParse({
    deviceId: wire.deviceId,
    connectionGeneration: wire.connectionGeneration,
    reason,
    detail: wire.detail.slice(0, 512) || null,
    endedAt: new Date(endedAtMs).toISOString(),
    connectedMs: Math.min(Number(wire.connectedMs) || 0, Number.MAX_SAFE_INTEGER),
  });
  return parsed.success ? [parsed.data] : [];
}

function safeWireInteger(value: string | number, label: string): number {
  let parsed: bigint;
  try {
    parsed = BigInt(value);
  } catch {
    throw new Error(`${label} is not an integer`);
  }
  if (parsed < 0n || parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`${label} is outside the safe integer range`);
  }
  return Number(parsed);
}

function wireBrowserPlatform(platform: Os): "linux" | "macos" | "windows" {
  switch (platform) {
    case Os.OS_LINUX:
      return "linux";
    case Os.OS_MACOS:
      return "macos";
    case Os.OS_WINDOWS:
      return "windows";
    default:
      throw new Error("attached browser platform is unspecified or unsupported");
  }
}

function wireBrowserArchitecture(architecture: Arch): "x64" | "arm64" {
  switch (architecture) {
    case Arch.ARCH_X86_64:
      return "x64";
    case Arch.ARCH_AARCH64:
      return "arm64";
    default:
      throw new Error("attached browser architecture is unspecified or unsupported");
  }
}

/**
 * Renew the connection a heartbeat came on and store what comes with it. The
 * usual heartbeat, whose browser inventory is empty and unchanged, takes one
 * statement. The renewal never depends on the rest: a part that can't be stored
 * that way, or an error in the shared statement, leaves the renewal by itself
 * and the parts to their own writes, which report what is wrong with them.
 */
async function storeHeartbeat(
  db: Database,
  observability: Observability | undefined,
  subject: string,
  ids: { workspaceId: string; agentId: string; connectionInstanceId: string },
  heartbeat: Heartbeat,
): Promise<QuietMachineReport> {
  const connection = {
    workspaceId: ids.workspaceId,
    enrollmentId: ids.agentId,
    connectionInstanceId: ids.connectionInstanceId,
    leaseMs: AGENT_CONNECTION_LEASE_MS,
  };
  const emptyInventory = emptyInventoryOf(heartbeat.attachedBrowserInventory);
  const sample = storableSampleOf(heartbeat.metrics);
  if (emptyInventory || sample) {
    try {
      return await recordQuietMachineReport(db, { ...connection, emptyInventory, sample });
    } catch (error) {
      observability?.warn?.("Failed to store a machine heartbeat at once; storing its parts", {
        subject,
        error: errorMessage(error),
      });
    }
  }
  const renewal = await renewEnrollmentConnection(db, connection);
  return { ...renewal, inventoryCurrent: false, metricsStored: false };
}

/** The inventory if it names no profile, attached or ended, and is valid. */
function emptyInventoryOf(
  wire: WireAttachedBrowserInventorySnapshot | undefined,
): { bridgeGeneration: string; revision: number } | null {
  if (!wire || wire.devices.length > 0 || (wire.connectionEnds ?? []).length > 0) return null;
  try {
    const { bridgeGeneration, revision } = wireAttachedBrowserInventoryToContract(wire);
    return { bridgeGeneration, revision };
  } catch {
    return null; // its own ingestion reports it
  }
}

function storableSampleOf(wire: MetricsSample | undefined): MachineMetricsSample | null {
  const sample = wire ? wireSampleToDbSample(wire) : null;
  return sample && Number.isFinite(sample.sampledAt.getTime()) ? sample : null;
}

async function ingestAttachedBrowserInventory(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    agentId: string;
    inventory: WireAttachedBrowserInventorySnapshot;
  },
): Promise<void> {
  await reconcileAttachedBrowserInventory(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    enrollmentId: input.agentId,
    snapshot: wireAttachedBrowserInventoryToContract(input.inventory),
  });
}

/**
 * Ingest the OPTIONAL metrics sample carried by an already-authorized heartbeat.
 * Connection renewal is deliberately owned by the outer event handler and runs
 * before optional telemetry/inventory work, so telemetry absence or failure can
 * never make a healthy runner lose authority.
 */
async function ingestHeartbeatMetrics(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    agentId: string;
    sample: MetricsSample;
  },
): Promise<{ ingested: boolean; seriesAppended: boolean }> {
  const sample = wireSampleToDbSample(input.sample);
  const result = await ingestMachineMetricsSample(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    enrollmentId: input.agentId,
    sample,
  });
  return { ingested: true, seriesAppended: result.seriesAppended };
}

/**
 * Fan out one or more machine-LINK session events to the sessions that had an
 * active op running on the machine when its control link changed (per
 * `sessionsWithActiveOpOnEnrollment`) — the announce-only failure-visibility
 * plane. Each session's events are stamped on its OWN active turn. No matching
 * session ⇒ nothing is emitted (an idle-machine blip must never spam idle /
 * historical sessions). Called best-effort inside the handlers' fail-soft blocks.
 *
 * Each session's emission is ISOLATED: one session's append failing (a
 * session-specific constraint like a sequence collision from a racing writer, a
 * transient write error) is logged with that sessionId and skipped, never
 * aborting the fan-out — one session's failure must never cost the OTHER matching
 * sessions their events. A partial fan-out stays visible per-session in the logs.
 */
async function fanOutMachineLinkEvents(
  db: Database,
  bus: EventBus,
  observability: Observability | undefined,
  workspaceId: string,
  enrollmentId: string,
  build: (activeTurnId: string) => AppendEventInput[],
): Promise<void> {
  const sessions = await sessionsWithActiveOpOnEnrollment(db, { workspaceId, enrollmentId });
  for (const session of sessions) {
    try {
      await appendAndPublishEvents(
        db,
        bus,
        workspaceId,
        session.sessionId,
        build(session.activeTurnId),
      );
    } catch (error) {
      observability?.warn?.("Failed to fan out a machine-link event to a session", {
        workspaceId,
        sessionId: session.sessionId,
        error: errorMessage(error),
      });
    }
  }
}

/**
 * Decode a raw `AgentEvent` payload + ingest it (the per-message handler). A
 * heartbeat carrying a metrics sample is ingested; a going-offline records the
 * machine-plane marker + fans out the link-plane session events. Decode failures
 * are reported + swallowed. `bus` (when present) enables the session-event
 * fan-out; the live consumer always supplies it, pure unit tests may omit it.
 */
export async function handleAgentEventPayload(
  db: Database,
  observability: Observability | undefined,
  payload: Uint8Array,
  subject: string,
  bus?: EventBus,
  agentUpdates?: AutomaticAgentUpdater | null,
  completionLocator?: ConnectedCommandCompletionLocator,
  wakeSessionWorkflow?: SessionWorkflowClient["wakeSessionWorkflow"],
  diskGrowth?: ComputeDiskGrowth | null,
): Promise<void> {
  const ids = parseAgentEventSubject(subject);
  if (!ids) {
    return;
  }
  let event: AgentEvent;
  try {
    event = AgentEvent.decode(payload);
  } catch (error) {
    observability?.warn?.("Failed to decode an agent event for metrics ingestion", {
      subject,
      error: errorMessage(error),
    });
    return;
  }
  if (event.event?.$case === "operationCompleted") {
    try {
      await ingestConnectedCommandCompletion(
        db,
        ids,
        event.event.operationCompleted,
        bus,
        undefined,
        undefined,
        completionLocator,
        wakeSessionWorkflow,
      );
    } catch (error) {
      observability?.warn?.("Failed to settle a Connected Machine completion event", {
        subject,
        reason: connectedCommandFailureReason(error),
        error: errorMessage(error),
      });
    }
    return;
  }
  if (event.event?.$case === "operationInventory") {
    try {
      await answerOperationInventory(
        db,
        ids,
        event.event.operationInventory,
        bus,
        observability,
        wakeSessionWorkflow ? { wakeSessionWorkflow } : undefined,
      );
    } catch (error) {
      // Unanswered, the runner repeats the page on its next tick.
      observability?.warn?.("Failed to answer a runner's operation inventory", {
        subject,
        error: errorMessage(error),
      });
    }
    return;
  }
  // A clean GoingOffline is the machine-plane's typed shutdown signal. Two things
  // happen, in this order:
  //   1. Record it ALWAYS on the machine plane (a Prometheus counter keyed by the
  //      typed reason) so a fleet operator can see clean stops / self-updates /
  //      host shutdowns. This fires unconditionally, independent of the DB.
  //   2. Stamp the enrollment's clean going-offline marker so the liveness
  //      derivation reads the machine OFFLINE immediately instead of waiting out
  //      the last_seen dead-detect window. Best-effort + fail-soft (like the rest
  //      of this module): an unknown enrollment is a no-op and a DB error is
  //      swallowed so a bad write never tears down the consumer. Deliberately does
  //      NOT touch last-seen (a shutdown must not look "more recently alive").
  if (event.event?.$case === "goingOffline") {
    const reason = goingOfflineReasonToJSON(event.event.goingOffline.reason);
    observability?.incrementCounter({
      name: "opengeni_machine_going_offline_total",
      help: "Total Connected Machine clean GoingOffline signals by typed reason.",
      labels: { reason },
    });
    try {
      const enrollment = await getEnrollment(db, ids.workspaceId, ids.agentId);
      if (enrollment) {
        const released = await releaseEnrollmentConnection(db, {
          accountId: enrollment.accountId,
          workspaceId: ids.workspaceId,
          enrollmentId: ids.agentId,
          connectionInstanceId: ids.connectionInstanceId,
          reason,
        });
        // A late goodbye from a superseded process is not the current machine
        // going offline. It must not disconnect browsers or fan out link loss.
        if (!released.released) return;
        try {
          await disconnectAttachedBrowserDevices(db, {
            accountId: enrollment.accountId,
            workspaceId: ids.workspaceId,
            enrollmentId: ids.agentId,
          });
        } catch (error) {
          observability?.warn?.("Failed to disconnect attached browsers with their machine", {
            subject,
            error: errorMessage(error),
          });
        }
        // Fan out the link-plane events to the sessions with an active op on this
        // machine: machine.link.lost (its control link is going away) for every
        // clean going-offline, PLUS machine.runner.restarted when the reason is a
        // self-update restart specifically (link.lost fires for it too; this
        // distinguishes a restart from a plain stop / host shutdown).
        if (bus) {
          const isSelfUpdate =
            event.event.goingOffline.reason === GoingOfflineReason.GOING_OFFLINE_REASON_UPDATE;
          await fanOutMachineLinkEvents(
            db,
            bus,
            observability,
            ids.workspaceId,
            ids.agentId,
            (activeTurnId) => {
              const events: AppendEventInput[] = [
                { type: "machine.link.lost", turnId: activeTurnId, payload: { reason } },
              ];
              if (isSelfUpdate) {
                events.push({
                  type: "machine.runner.restarted",
                  turnId: activeTurnId,
                  payload: {},
                });
              }
              return events;
            },
          );
        }
      }
    } catch (error) {
      observability?.warn?.("Failed to record a machine clean going-offline", {
        subject,
        error: errorMessage(error),
      });
    }
    return;
  }
  if (event.event?.$case === "agentUpdateProgress") {
    const enrollment = await getEnrollment(db, ids.workspaceId, ids.agentId).catch(() => null);
    if (!enrollment || enrollment.connectionInstanceId !== ids.connectionInstanceId) return;
    const progress = event.event.agentUpdateProgress;
    const status = (() => {
      switch (progress.stage) {
        case AgentUpdateStage.AGENT_UPDATE_STAGE_ACCEPTED:
          return "accepted" as const;
        case AgentUpdateStage.AGENT_UPDATE_STAGE_WAITING_FOR_IDLE:
          return "waiting_for_idle" as const;
        case AgentUpdateStage.AGENT_UPDATE_STAGE_DOWNLOADING:
          return "downloading" as const;
        case AgentUpdateStage.AGENT_UPDATE_STAGE_VERIFYING:
          return "verifying" as const;
        case AgentUpdateStage.AGENT_UPDATE_STAGE_APPLYING:
          return "applying" as const;
        case AgentUpdateStage.AGENT_UPDATE_STAGE_RESTARTING:
          return "restarting" as const;
        case AgentUpdateStage.AGENT_UPDATE_STAGE_FAILED:
          return "failed" as const;
        default:
          return null;
      }
    })();
    if (!status) return;
    // Enrollment viewers need not have access to every controller on this
    // physical host. Persist categories only, never private session identities.
    const blockerCounts = new Map<string, number>();
    for (const blocker of progress.blockers) {
      const parsed = MachineUpdateBlocker.safeParse(blocker);
      if (!parsed.success) continue;
      const kind =
        blockerCounts.has(parsed.data.kind) || blockerCounts.size < 32
          ? parsed.data.kind
          : "other_work";
      blockerCounts.set(
        kind,
        Math.min(0xffff_ffff, (blockerCounts.get(kind) ?? 0) + parsed.data.count),
      );
    }
    try {
      const blockers = [...blockerCounts].map(([kind, count]) => ({ kind, count }));
      const advanced = await advanceEnrollmentAgentUpdate(db, {
        accountId: enrollment.accountId,
        workspaceId: ids.workspaceId,
        enrollmentId: ids.agentId,
        connectionInstanceId: ids.connectionInstanceId,
        connectionGeneration: enrollment.connectionGeneration,
        operationId: progress.operationId,
        status,
        expectedBinarySha256: /^[0-9a-f]{64}$/.test(progress.expectedBinarySha256)
          ? progress.expectedBinarySha256
          : null,
        errorCode: progress.errorCode || null,
        blockers,
        retryable: progress.retryable,
        rolledBack: progress.rolledBack,
      });
      // An agent from before an enrollment could replace its own waiting
      // update refuses the replacement of an operation the server gave up as
      // lost, and keeps waiting with that one. Its progress makes it the
      // machine's update again rather than being discarded for good.
      const current = enrollment.agentUpdate;
      if (
        !advanced.updated &&
        status !== "failed" &&
        current?.status === "failed" &&
        current.errorCode === UPDATE_POSTPONED_FOR_ANOTHER_UPDATE &&
        current.operationId !== progress.operationId &&
        UPDATE_OPERATION_ID.test(progress.operationId) &&
        compareAgentVersions(progress.targetVersion, current.targetVersion) !== null
      ) {
        await adoptEnrollmentAgentUpdate(db, {
          accountId: enrollment.accountId,
          workspaceId: ids.workspaceId,
          enrollmentId: ids.agentId,
          connectionInstanceId: ids.connectionInstanceId,
          connectionGeneration: enrollment.connectionGeneration,
          expectedOperationId: current.operationId,
          postponedErrorCode: UPDATE_POSTPONED_FOR_ANOTHER_UPDATE,
          operationId: progress.operationId,
          targetVersion: progress.targetVersion,
          status,
          errorCode: progress.errorCode || null,
          blockers,
          retryable: progress.retryable,
        });
      }
    } catch (error) {
      observability?.warn?.("Failed to ingest a machine self-update progress event", {
        subject,
        error: errorMessage(error),
      });
    }
    return;
  }
  if (event.event?.$case !== "heartbeat") {
    return; // an unknown event kind → not a metrics point.
  }
  const heartbeat = event.event.heartbeat;
  let enrollment: EnrollmentRecord;
  let report: QuietMachineReport;
  try {
    report = await storeHeartbeat(db, observability, subject, ids, heartbeat);
    if (!report.renewed || !report.enrollment) return;
    enrollment = report.enrollment;
  } catch (error) {
    observability?.warn?.("Failed to renew a machine connection heartbeat", {
      subject,
      error: errorMessage(error),
    });
    return;
  }
  // A live machine behind its promoted build is asked to update; the decision
  // reads only this enrollment, and a request never blocks heartbeat ingestion.
  // A compute sandbox is one too: it keeps its disk for as long as it lives, so
  // the agent its image carried would otherwise run for good. A sandbox only
  // heartbeats while it runs, so one that sleeps updates when next woken. An
  // agent from before compute self-update refuses with a non-retryable
  // `update_unsupported`, asked once per promoted version.
  agentUpdates?.consider(enrollment);
  // A compute sandbox short of disk has it grown where it runs (compute ADR
  // 49); the ask never blocks ingestion and is debounced per sandbox.
  if (enrollment.kind === "sandbox" && diskGrowth) {
    try {
      diskGrowth.consider(enrollment, heartbeat);
    } catch (error) {
      observability?.warn?.("Failed to consider growing a compute sandbox's disk", {
        subject,
        error: errorMessage(error),
      });
    }
  }
  if (heartbeat.attachedBrowserInventory && !report.inventoryCurrent) {
    try {
      await ingestAttachedBrowserInventory(db, {
        accountId: enrollment.accountId,
        workspaceId: ids.workspaceId,
        agentId: ids.agentId,
        inventory: heartbeat.attachedBrowserInventory,
      });
    } catch (error) {
      observability?.warn?.("Failed to ingest an attached-browser inventory", {
        subject,
        error: errorMessage(error),
      });
    }
  }
  if (heartbeat.desktopStatus) {
    try {
      const status = heartbeat.desktopStatus;
      const available = status.available && !status.unavailableReason;
      const reason = status.unavailableReason || null;
      const macPermissions = status.macPermissions;
      const stored = enrollmentMacPermissions(enrollment.agentCapabilities);
      // The heartbeat already read the exact enrollment. Steady state adds no
      // extra query; the change path re-reads and fences its eventual write.
      if (
        enrollment.hasDisplay !== available ||
        (enrollment.desktopUnavailableReason ?? null) !== reason ||
        enrollment.agentCapabilities?.desktop !== available ||
        (macPermissions !== undefined &&
          (stored?.screenRecording !== macPermissions.screenRecording ||
            stored?.accessibility !== macPermissions.accessibility ||
            stored?.inputMonitoring !== macPermissions.inputMonitoring))
      ) {
        await refreshEnrollmentDisplay(db, {
          workspaceId: ids.workspaceId,
          agentId: ids.agentId,
          hasDisplay: available,
          desktopUnavailableReason: reason,
          runtimeDesktop: available,
          ...(macPermissions ? { macPermissions } : {}),
          connectionInstanceId: ids.connectionInstanceId,
        });
      }
    } catch (error) {
      observability?.warn?.("Failed to refresh a machine desktop heartbeat", {
        subject,
        error: errorMessage(error),
      });
    }
  }
  const metrics = heartbeat.metrics;
  if (!metrics || report.metricsStored) return;
  try {
    await ingestHeartbeatMetrics(db, {
      accountId: enrollment.accountId,
      workspaceId: ids.workspaceId,
      agentId: ids.agentId,
      sample: metrics,
    });
  } catch (error) {
    observability?.warn?.("Failed to ingest a machine metrics heartbeat", {
      subject,
      error: errorMessage(error),
    });
  }
}

/**
 * Start the metrics-ingestion consumer: subscribe exact process events and ingest
 * every heartbeat. Gated by sandboxSelfhostedEnabled (the caller checks the flag;
 * a disabled deployment never starts the consumer). Returns the unsubscribe fn.
 */
export function startMetricsIngestion(deps: {
  db: Database;
  bus: EventBus;
  observability?: Observability;
  agentUpdates?: AutomaticAgentUpdater | null;
  /** Grows a compute sandbox's disk when its heartbeats say it is short. */
  diskGrowth?: ComputeDiskGrowth | null;
  /** Wakes a session waiting on a command this ingestion settles. */
  wakeSessionWorkflow?: SessionWorkflowClient["wakeSessionWorkflow"];
}): (() => void) & { whenIdle: () => Promise<void> } {
  const completionLocator = createConnectedCommandCompletionLocator(deps.db);
  const scheduler = createAgentEventIngestionScheduler(
    (payload, subject) =>
      handleAgentEventPayload(
        deps.db,
        deps.observability,
        payload,
        subject,
        deps.bus,
        deps.agentUpdates,
        completionLocator,
        deps.wakeSessionWorkflow,
        deps.diskGrowth,
      ),
    {
      onHeartbeatCoalesced: () =>
        deps.observability?.incrementCounter({
          name: "opengeni_machine_heartbeat_coalesced_total",
          help: "Connected Machine heartbeats collapsed while an exact runner event queue was busy.",
        }),
    },
  );
  // This handler persists shared state; running it in every API replica repeats
  // every lease, inventory and metrics write. Other agent-event subscribers keep
  // broadcast delivery. Exact-runner database fences still own authority.
  const unsubscribe = deps.bus.subscribeAgentEvents(
    AGENT_EVENTS_SUBJECT,
    (payload, subject) => scheduler.enqueue(payload, subject),
    { queue: "opengeni-agent-state-ingestion" },
  );
  return Object.assign(
    () => {
      unsubscribe();
      scheduler.close();
    },
    { whenIdle: scheduler.whenIdle },
  );
}

// ── Connect-Hello display refresh ─────────────────────────────────────────────

/**
 * The LIVE display presence the agent's Hello reports: a desktop framebuffer is
 * available (`capabilities.desktop`, which the agent sets true only when a display
 * probes AND it can stream it) OR a `Display` detail is present. An unset
 * Capabilities (or a headless machine) → false. This is what `has_display` should
 * track, replacing the enroll-time snapshot.
 */
export function helloReportsDisplay(hello: Hello): boolean {
  const caps = hello.capabilities;
  if (!caps) {
    return false;
  }
  // A CAPTURE-BLOCKED display is NOT a usable display: a Mac reports a display but
  // withholds `desktop` and sets `desktopUnavailableReason` when Screen Recording
  // (TCC) is not granted. Treating it as "has display" is exactly how the 0.1.3
  // incident hid — the machine claimed a desktop it could not capture, so it was
  // offered for computer-use and the model saw a blank. Gate it out here (the single
  // source of truth for `has_display`, consumed by both the machine state and the
  // capability negotiation). The `display`-present fallback is preserved for every
  // other case (e.g. a relay-less agent that reports a display but not `desktop`).
  if (caps.desktopUnavailableReason) {
    return false;
  }
  return caps.desktop === true || caps.display != null;
}

/**
 * The human, actionable reason a display is present but UNUSABLE (macOS Screen
 * Recording / TCC not granted), or null when capture is permitted / the machine is
 * headless. Normalizes the proto's non-optional "" empty string to null so the DB
 * carries a clean tri-state (a real reason vs. no reason) — the Machines dashboard
 * shows "display: capture not granted" only when this is non-null.
 */
export function helloDesktopUnavailableReason(hello: Hello): string | null {
  const reason = hello.capabilities?.desktopUnavailableReason;
  return reason ? reason : null;
}

/** Whether the runner's current Hello advertises the op-stream engine. */
export function helloReportsOpStream(hello: Hello): boolean {
  return hello.capabilities?.opStream === true;
}

export function helloRuntimeCapabilities(hello: Hello): Record<string, boolean> {
  const caps = hello.capabilities;
  // Absence is an older-agent/unknown signal, not a fabricated set of false claims.
  // Keep the durable cursor empty so reconnects from legacy agents remain a
  // no-op and future capability additions do not get silently fabricated.
  if (!caps) return {};
  return {
    exec: caps.exec === true,
    filesystem: caps.filesystem === true,
    git: caps.git === true,
    pty: caps.pty === true,
    desktop: caps.desktop === true,
    opStream: caps.opStream === true,
    browserBridge: caps.browserBridge === true,
    operationResourcePolicy: caps.operationResourcePolicy === true,
    operationCpuQuota: caps.operationCpuQuota === true,
    transactionalFsWrite: caps.transactionalFsWrite === true,
    transactionalFsWriteMachine: caps.transactionalFsWriteMachine === true,
    credentialRenew: caps.credentialRenew === true,
    browserControlHttp: caps.browserControlHttp === true,
    fileFetch: caps.fileFetch === true,
    fileSend: caps.fileSend === true,
    runAs: caps.runAs === true,
    opRelease: caps.opRelease === true,
    githubGatewayProxy: caps.githubGatewayProxy === true,
    ...(caps.appManagedUpdate === true ? { appManagedUpdate: true } : {}),
    screenControl: caps.consentedScreenControl === true,
    ...(caps.macPermissions ? enrollmentMacPermissionCapabilities(caps.macPermissions) : {}),
  };
}

function helloCompletedUpdate(hello: Hello): {
  operationId: string;
  targetVersion: string;
  binarySha256: string;
} | null {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      hello.completedUpdateOperationId,
    ) ||
    !/^(?:v)?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(hello.completedUpdateTargetVersion) ||
    !/^[0-9a-f]{64}$/.test(hello.completedUpdateBinarySha256)
  ) {
    return null;
  }
  return {
    operationId: hello.completedUpdateOperationId,
    targetVersion: hello.completedUpdateTargetVersion,
    binarySha256: hello.completedUpdateBinarySha256,
  };
}

/**
 * Reconcile `enrollments.has_display` (+ the capture-blocked reason) to what a Hello
 * reports. Resolves the enrollment (the accountId is the RLS principal + the
 * existence check + the current values). A no-change Hello short-circuits BEFORE
 * issuing any write (and the DB writer is itself change-guarded on BOTH fields as a
 * backstop), so a steady state never churns. An unknown/cross-workspace agentId is a
 * no-op.
 */
export async function refreshEnrollmentDisplay(
  db: Database,
  input: {
    workspaceId: string;
    agentId: string;
    hasDisplay: boolean;
    desktopUnavailableReason?: string | null;
    runtimeDesktop?: boolean;
    macPermissions?: EnrollmentMacPermissions;
    connectionInstanceId?: string;
  },
): Promise<{ updated: boolean }> {
  const desktopUnavailableReason = input.desktopUnavailableReason ?? null;
  const enrollment = await getEnrollment(db, input.workspaceId, input.agentId);
  if (!enrollment) {
    return { updated: false };
  }
  if (
    enrollment.hasDisplay === input.hasDisplay &&
    (enrollment.desktopUnavailableReason ?? null) === desktopUnavailableReason &&
    (input.runtimeDesktop === undefined ||
      enrollment.agentCapabilities?.desktop === input.runtimeDesktop) &&
    (input.macPermissions === undefined ||
      JSON.stringify(enrollmentMacPermissions(enrollment.agentCapabilities)) ===
        JSON.stringify({
          screenRecording: input.macPermissions.screenRecording,
          accessibility: input.macPermissions.accessibility,
          inputMonitoring: input.macPermissions.inputMonitoring,
        }))
  ) {
    // Both fields unchanged — do not even issue the UPDATE (no churn on a
    // steady-state Hello).
    return { updated: false };
  }
  return await setEnrollmentDisplayState(db, {
    accountId: enrollment.accountId,
    workspaceId: input.workspaceId,
    enrollmentId: input.agentId,
    hasDisplay: input.hasDisplay,
    desktopUnavailableReason,
    ...(input.runtimeDesktop !== undefined ? { runtimeDesktop: input.runtimeDesktop } : {}),
    ...(input.macPermissions ? { macPermissions: input.macPermissions } : {}),
    ...(input.connectionInstanceId ? { connectionInstanceId: input.connectionInstanceId } : {}),
  });
}

/**
 * Reconcile `enrollments.op_stream` to what a Hello reports. Resolves the
 * enrollment first so the accountId remains the RLS principal and so a no-change
 * Hello short-circuits BEFORE issuing any write (the DB writer is itself
 * change-guarded as a backstop). An unknown/cross-workspace agentId is a no-op.
 */
export async function refreshEnrollmentOpStream(
  db: Database,
  input: {
    workspaceId: string;
    agentId: string;
    opStream: boolean;
    connectionInstanceId?: string;
  },
): Promise<{ updated: boolean }> {
  const enrollment = await getEnrollment(db, input.workspaceId, input.agentId);
  if (!enrollment) {
    return { updated: false };
  }
  if (enrollment.opStream === input.opStream) {
    // The capability is unchanged — do not even issue the UPDATE (no churn on a
    // steady-state Hello).
    return { updated: false };
  }
  return await setEnrollmentOpStreamState(db, {
    accountId: enrollment.accountId,
    workspaceId: input.workspaceId,
    enrollmentId: input.agentId,
    opStream: input.opStream,
    ...(input.connectionInstanceId ? { connectionInstanceId: input.connectionInstanceId } : {}),
  });
}

/**
 * Decode a raw `Hello` payload + refresh the enrollment's display cursor + clear
 * any pending clean going-offline marker and, when the reconnect actually cleared
 * one, fan out machine.link.restored to the sessions with an active op on the
 * machine (the per-message handler for the hello plane). Decode failures + write
 * failures are reported + swallowed — a Hello must NEVER break the agent's connect.
 * `bus` (when present) enables the link.restored fan-out.
 */
export async function handleHelloPayload(
  db: Database,
  observability: Observability | undefined,
  payload: Uint8Array,
  subject: string,
  bus?: EventBus,
): Promise<void> {
  const ids = parseAgentHelloSubject(subject);
  if (!ids) {
    return;
  }
  let hello: Hello;
  try {
    hello = Hello.decode(payload);
  } catch (error) {
    observability?.warn?.("Failed to decode an agent Hello for display refresh", {
      subject,
      error: errorMessage(error),
    });
    return;
  }
  const authority = await getLiveEnrollmentConnection(db, ids.workspaceId, ids.agentId).catch(
    () => null,
  );
  if (!authority || authority.connectionInstanceId !== ids.connectionInstanceId) {
    observability?.warn?.("Ignored a Hello from a superseded runner instance", {
      workspaceId: ids.workspaceId,
      agentId: ids.agentId,
    });
    return;
  }
  // Every compute sandbox agent serves OpRelease; there is no older release
  // path for compute. An image built with an older agent is a version error,
  // and the sandbox's operations are refused until the image is rebuilt.
  if (authority.kind === "sandbox" && hello.capabilities?.opRelease !== true) {
    observability?.error?.(
      "A compute sandbox agent does not support releasing command output (capabilities.op_release); rebuild the sandbox image with the agent from this Opengeni release or later",
      {
        workspaceId: ids.workspaceId,
        agentId: ids.agentId,
        agentVersion: hello.agentVersion.trim() || "unknown",
      },
    );
  }
  let workspaceRoot: string | undefined;
  if (hello.workspaceRoot.length > 0) {
    try {
      workspaceRoot = normalizeConnectedMachineWorkspaceRoot(hello.workspaceRoot, authority.os);
    } catch (error) {
      observability?.warn?.("Ignored an invalid Connected Machine workspace root", {
        workspaceId: ids.workspaceId,
        agentId: ids.agentId,
        error: errorMessage(error),
      });
    }
  }
  try {
    await refreshEnrollmentDisplay(db, {
      workspaceId: ids.workspaceId,
      agentId: ids.agentId,
      hasDisplay: helloReportsDisplay(hello),
      desktopUnavailableReason: helloDesktopUnavailableReason(hello),
      connectionInstanceId: ids.connectionInstanceId,
    });
    await refreshEnrollmentOpStream(db, {
      workspaceId: ids.workspaceId,
      agentId: ids.agentId,
      opStream: helloReportsOpStream(hello),
      connectionInstanceId: ids.connectionInstanceId,
    });
    await setEnrollmentAgentRuntime(db, {
      accountId: authority.accountId,
      workspaceId: ids.workspaceId,
      enrollmentId: ids.agentId,
      connectionInstanceId: ids.connectionInstanceId,
      agentVersion: hello.agentVersion.trim() || null,
      binarySha256: /^[0-9a-f]{64}$/.test(hello.binarySha256) ? hello.binarySha256 : null,
      updateChannel:
        hello.updateChannel === "stable" || hello.updateChannel === "beta"
          ? hello.updateChannel
          : null,
      capabilities: helloRuntimeCapabilities(hello),
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
      completedUpdate: helloCompletedUpdate(hello),
    });
  } catch (error) {
    observability?.warn?.("Failed to refresh an enrollment's capabilities from a Hello", {
      subject,
      error: errorMessage(error),
    });
  }
  // Screen control allowed while this machine was offline (or before its agent
  // could renew on request) applies now. Detached: it waits for the agent to
  // subscribe and must not hold up Hello ingestion.
  void reconcileScreenControlOnHello(
    { bus, observability },
    {
      authority,
      hello,
      target: {
        workspaceId: ids.workspaceId,
        enrollmentId: ids.agentId,
        connectionInstanceId: ids.connectionInstanceId,
      },
    },
  );
  // A reconnect Hello re-announces the machine, so any pending clean going-offline
  // marker no longer holds — clear it so the liveness derivation stops reading the
  // machine offline. Best-effort + fail-soft, and change-guarded in the DB (a
  // steady-state Hello with no marker writes nothing), so this never breaks the
  // agent's connect and never churns. When a marker was ACTUALLY cleared (the
  // machine had been reported link.lost), fan out machine.link.restored to the
  // sessions with an active op on it — a restored only ever pairs a prior lost, so
  // a routine connect Hello (no marker) emits nothing.
  try {
    const { cleared } = await clearEnrollmentWentOffline(db, {
      accountId: authority.accountId,
      workspaceId: ids.workspaceId,
      enrollmentId: ids.agentId,
      connectionInstanceId: ids.connectionInstanceId,
    });
    if (cleared && bus) {
      await fanOutMachineLinkEvents(
        db,
        bus,
        observability,
        ids.workspaceId,
        ids.agentId,
        (activeTurnId) => [{ type: "machine.link.restored", turnId: activeTurnId, payload: {} }],
      );
    }
  } catch (error) {
    observability?.warn?.("Failed to clear a machine going-offline marker on a Hello", {
      subject,
      error: errorMessage(error),
    });
  }
}

/**
 * Start the Hello display-refresh consumer: subscribe exact process hellos and
 * reconcile `has_display` to the live capability the agent reports on every
 * connect. Gated by sandboxSelfhostedEnabled (the caller checks the flag). Returns
 * the unsubscribe fn.
 */
export function startHelloIngestion(deps: {
  db: Database;
  bus: EventBus;
  observability?: Observability;
}): () => void {
  return deps.bus.subscribeAgentEvents(
    AGENT_HELLO_SUBJECT,
    (payload, subject) =>
      handleHelloPayload(deps.db, deps.observability, payload, subject, deps.bus),
    { queue: "opengeni-agent-state-ingestion" },
  );
}
