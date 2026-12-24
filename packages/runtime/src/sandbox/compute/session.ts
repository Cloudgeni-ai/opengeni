// A compute sandbox: a managed microVM run by Opengeni compute whose
// provider session is the Connected Machine agent running inside it.
//
// Lifecycle is a managed sandbox's (lease, group, workspace setup, persistence
// fallback), transport is the agent's (op-stream exec, files, Git, PTY,
// desktop frames, browser control, ports over the relay). The agent holds no
// credential: its host keeps one link to Opengeni's agent gateway and carries
// the agent's NATS traffic, so a request to a sleeping sandbox reaches its host,
// which wakes it. Only when no host serves the sandbox (its host was lost, or
// it moved and is not yet adopted) does a request find no responder; the
// session then asks the control service to wake the sandbox, which places and adopts
// it, and resends the request under its replay identity until the agent
// answers. Opengeni never tears a compute sandbox down for idleness; it is
// deleted (and its enrollment revoked) only when its group ends: its chats
// are deleted, or every one of them is archived.

import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import {
  Manifest,
  Permissions,
  SandboxArchiveError,
  SandboxConfigurationError,
  SandboxProviderError,
  SandboxUnsupportedFeatureError,
  normalizeRelativePath,
  normalizeSandboxClientCreateArgs,
  resolveSandboxArchiveLimits,
  type Entry,
  type MaterializeEntryArgs,
  type SandboxArchiveLimits,
  type SandboxClientCreateArgs,
  type SandboxClientResumeOptions,
  type WorkspaceArchiveData,
  type WorkspaceArchiveOptions,
} from "@openai/agents/sandbox";
import {
  deserializeManifest,
  mergeManifestDelta,
  mergeManifestEntryDelta,
  mergeMaterializedEnvironment,
  rehydratePersistedEnvironmentForRuntime,
  serializeManifestRecord,
  serializeRuntimeEnvironmentForPersistence,
  shellQuote,
  toUint8Array,
} from "@openai/agents-core/sandbox/internal";
import { ErrorCode, type ControlRequest, type ControlResponse } from "@opengeni/agent-proto";
import { SandboxConfigError, SandboxExactResumeInstanceUnavailableError } from "../errors";
import {
  WORKSPACE_RESTORE_BACKUP_PREFIX,
  WORKSPACE_RESTORE_SCRATCH_GLOBS,
  WORKSPACE_RESTORE_STAGING_PREFIX,
  workspaceTarExcludeArgs,
} from "../workspace-tar-excludes";
import { archiveRestoreScript } from "../workspace-restore-script";
import {
  COMPUTE_WAKE_TIMEOUT_SECONDS_DETAIL_KEY,
  CONNECTION_REPLACED_DETAIL_KEY,
  NEVER_SENT_DETAIL_KEY,
  RESPONDER_WAIT_EXHAUSTED_DETAIL_KEY,
  SelfhostedControlError,
  connectionReplacedAgentError,
  offlineControlResponse,
  subjectFor,
  type ControlRpc,
  type UnresponsiveAgentRecovery,
} from "../selfhosted/control-rpc";
import { SELFHOSTED_FILE_CHUNK_BYTES } from "../selfhosted/file-transfer";
import { SelfhostedSession } from "../selfhosted/session";
import {
  type SelfhostedRelayConfig,
  type SelfhostedSessionDeps,
} from "../selfhosted/session/types";
import {
  ComputeControlError,
  ComputeControlClient,
  isComputeSandboxGone,
  isComputeTemplateGone,
  markComputeRefusedSize,
  type ComputeCreateRequest,
  type ComputeSandboxView,
  type ComputeWokenView,
} from "./control";
import { COMPUTE_METADATA, UNSEEN_CREATE_SETTLE_MS } from "./orphans";
import type { ComputeAgentConnection, ComputeAgentPlane } from "./plane";

export const COMPUTE_WORKSPACE_ROOT = "/workspace";
export const COMPUTE_STATE_VERSION = 1;
const COMPUTE_PRIVATE_ROOT = "/tmp/opengeni-private";
/** The least time between two control service wakes of one sandbox while a request
 * keeps finding no responder. */
const WAKE_INTERVAL_MS = 5_000;

/** Match compute-control's CREATE_WAIT for fetching a disk from the store.
 * One ceiling from the original wake, even if the host stays in fetch. */
const DISK_FETCH_WAIT_MS = 9 * 60_000;

/** Who a compute sandbox belongs to. Required to create one: its agent's
 * enrollment is bound to this lease. */
export interface ComputeCreateIdentity {
  accountId: string;
  workspaceId: string;
  sandboxGroupId: string;
}

/** The persisted provider state of one compute box. */
export interface ComputeSessionState {
  stateVersion: typeof COMPUTE_STATE_VERSION;
  sandboxId: string;
  enrollmentId: string;
  /** Workspace the enrollment (and agent subject) lives in. */
  workspaceId: string;
  accountId: string;
  sandboxGroupId: string;
  /** The control service create request id (idempotency key and orphan GC tag). */
  requestId: string;
  image: string | null;
  manifest: Manifest;
  environment: Record<string, string>;
  workspacePersistence: "tar";
  workspaceReady: boolean;
  /** Set when the sandbox was created at the large shape. A box keeps the
   * size it was created with; absent means standard. */
  sandboxSize?: "large";
  /** A large box's processors and memory as created, which its warm time is
   * priced from (sandboxShapeWarmRateFactor), whatever the settings say later. */
  sandboxShape?: { vcpus: number; memoryMib: number };
}

/** The live `state` a compute session exposes: the agent session's slice
 * (agentId = enrollment id, instanceId = compute sandbox id) plus the persisted
 * provider state the lease serializes. */
export type ComputeLiveState = ComputeSessionState & {
  agentId: string;
  instanceId: string;
};

/** Per-turn deps a worker turn binds onto an established compute session so
 * its commands are journaled, adoptable, metered and fenced like any agent
 * session. */
export type ComputeTurnDeps = Pick<
  SelfhostedSessionDeps,
  | "terminalScopeId"
  | "adoptBackgroundCommand"
  | "abandonCommand"
  | "retainInternalJob"
  | "settleBackgroundCommand"
  | "captureBackgroundCommandOutput"
  | "onOp"
  | "transientExecEnvironment"
> & {
  opJournal?: NonNullable<SelfhostedSessionDeps["opStream"]>["journal"];
  /** What the turn does about this box when its agent leaves a command's
   *  start unanswered for the op stream's bound: typically restart it, at most
   *  once per turn. Absent: nothing is done, and the command fails as offline. */
  recoverUnresponsiveAgent?: (
    machine: UnresponsiveComputeMachine,
  ) => Promise<UnresponsiveAgentRecovery>;
};

/** The box a turn's `recoverUnresponsiveAgent` acts on. */
export type UnresponsiveComputeMachine = {
  /** Whether the box's agent answers one ping now, without waking it. */
  agentAnswers(): Promise<boolean>;
  /** Ask the control service to wake the box now, and wait until its agent
   *  answers: a box asleep on a host with no room for it never wakes for a
   *  request alone, and the control service moves it to a host with room
   *  (compute ADR 38). `answering` once its agent answers; `restarted` when
   *  the wake booted the box afresh, so its programs ended as in a restart;
   *  null when it does not answer in time (a box the wake found running has
   *  a hung agent, and gets only a short while). */
  wakeAgent?(): Promise<"answering" | "restarted" | null>;
  /** Boot the box afresh from its disk (files kept, programs ended). */
  restartMachine(): Promise<void>;
};

/** How long a command whose box's agent stopped answering waits for the
 *  box's recovery (a check, a wake, a restart) before it fails; the recovery
 *  goes on. */
export const UNRESPONSIVE_RECOVERY_MS = 60_000;

/** How long one box recovery at most holds later ones back. */
const UNRESPONSIVE_RECOVERY_HOLD_MS = 10 * 60_000;

/** How long the control service gets for one wake of an unresponsive box.
 *  It answers once the box runs, or after its own bound (`wake_within`, 60 s
 *  by default) when no host has room. One attempt: a wake it gave up on is
 *  not asked again, and the box is restarted instead. */
const UNRESPONSIVE_WAKE_MS = 70_000;

/** A wake that took its host less than this (µs) found the box running: a
 *  ping that went unanswered there means its agent hangs. */
const RUNNING_BOX_WAKE_US = 1_000_000;

/** How long the agent of a box the wake found running gets to answer before
 *  the box is restarted. A woken or moved box gets the whole ready bound. */
const RUNNING_BOX_ANSWER_MS = 10_000;

/** How long one ping of the agent may hold a wait for it. */
const PROBE_BOUND_MS = 10_000;

/** How long at most a connection a restart ended is kept out of use while
 *  its record still names it. A restart forgets the box's memory, so the
 *  agent behind it never answers again; the bound only keeps a gate whose
 *  box never came back from refusing it forever. */
const RETIRED_CONNECTION_MS = 10 * 60_000;

/** After a restart call that failed unclearly (a `503`, a lost answer), how
 *  long from that failure its connection stays out of use for anything that
 *  starts something, before an agent answering a ping there may have it
 *  back. The call fails on this side after at most 120 s, while the control
 *  service may still be restarting the box: one of its host calls takes up
 *  to 120 s for an in-place restart or 300 s for a hand-off (`RESTART_WAIT`,
 *  `HAND_OFF_WAIT`), and the host may finish its step a little later. A
 *  restart made in that time ends the agent, so a later answer shows the box
 *  was not restarted. */
const UNCLEAR_RESTART_GRACE_MS = 6 * 60_000;

/** Requests that start or change nothing, so reaching an agent a failed
 *  restart may have ended loses nothing: a ping, and cancelling, reading,
 *  attaching to or releasing an operation. */
const SAFE_TO_REPEAT_ON_UNVERIFIED = new Set([
  "ping",
  "opCancel",
  "opQuery",
  "opAttach",
  "opRelease",
  "fsRead",
  "fsList",
  "fsStat",
  "metrics",
]);

/** A refusal that proves the control service restarted nothing. Any other
 *  failure (`503 unavailable`, a lost answer, a transport error) may follow a
 *  restart that was made. */
function restartRefused(error: unknown): boolean {
  return (
    error instanceof ComputeControlError &&
    (error.kind === "busy" ||
      error.kind === "invalid" ||
      error.kind === "not_found" ||
      error.kind === "unauthorized" ||
      error.kind === "no_capacity")
  );
}

/** `work`'s result, or undefined once `ms` passed first. */
async function withinMs<T>(ms: number, work: () => Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([work(), bound]);
  } finally {
    clearTimeout(timer);
  }
}

function agentOfflineError(
  message: string,
  detail?: Record<string, string>,
): SelfhostedControlError {
  return new SelfhostedControlError({
    message,
    code: ErrorCode.ERROR_CODE_AGENT_OFFLINE,
    reason: "agent_offline",
    retryable: false,
    agentOffline: true,
    ...(detail ? { detail } : {}),
  });
}

function isNoResponder(response: ControlResponse): boolean {
  return (
    response.error?.code === ErrorCode.ERROR_CODE_AGENT_OFFLINE &&
    response.error.detail?.[NEVER_SENT_DETAIL_KEY] === "1" &&
    // A request whose agent connection was replaced is answered, not resent.
    response.error.detail?.[CONNECTION_REPLACED_DETAIL_KEY] !== "1" &&
    // The transport already woke and waited its whole window for this exact
    // process; another round would only wait it again.
    response.error.detail?.[RESPONDER_WAIT_EXHAUSTED_DETAIL_KEY] !== "1"
  );
}

/** One `ComputeWakeGate.retire`, in one of three states: its restart call is
 *  under way (neither `restarted` nor `verifyFromMs`), the restart was made
 *  (`restarted`), or it failed (`verifyFromMs`: from then on the connection
 *  is used again once its agent answers a ping; never before, and never
 *  after a restart that was made). */
export type ComputeConnectionRetirement = {
  readonly instanceId: string;
  readonly untilMs: number;
  readonly verifyFromMs: number | null;
  readonly restarted: boolean;
};

export interface ComputeWakeGateDeps {
  control: Pick<ComputeControlClient, "wake"> & Partial<Pick<ComputeControlClient, "fetchingDisk">>;
  sandboxId: string;
  enrollmentId: string;
  /** The size the box was created at; a wake's `no_capacity` is marked with it. */
  sandboxSize?: "standard" | "large";
  resolveConnection: () => Promise<ComputeAgentConnection | null>;
  /** One raw liveness probe against an exact connection. */
  probe: (connection: ComputeAgentConnection) => Promise<boolean>;
  readyTimeoutMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Reaches a compute sandbox's agent. Normally the gateway holds the agent's
 * session, asleep or not, and the agent's connection resolves at once. When it
 * does not (no host serves the sandbox, or its VM ended with no memory kept, so
 * its agent is gone), the gate asks the control service to wake the sandbox,
 * which places and adopts or boots it, and waits until the agent's session
 * opens and the agent answers. Single flight: concurrent operations share one
 * recovery.
 */
export class ComputeWakeGate {
  private inflight: Promise<ComputeAgentConnection> | null = null;
  private unresponsiveRecovery: Promise<UnresponsiveAgentRecovery> | null = null;
  /** The connection whose agent this gate's restart ended, while the
   *  connection record may still name it (until the new agent connects). */
  private retired: ComputeConnectionRetirement | null = null;
  private lastWakeAtMs = Number.NEGATIVE_INFINITY;
  private wakeInFlight: Promise<void> | null = null;
  /** The one ping that decides whether a failed restart's connection is
   *  used again, shared by concurrent admissions. */
  private verifying: {
    retirement: ComputeConnectionRetirement;
    answer: Promise<boolean>;
  } | null = null;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: ComputeWakeGateDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  get readyTimeoutMs(): number {
    return this.deps.readyTimeoutMs;
  }

  /** Whether a recovery of the box's unresponsive agent is under way. */
  recovering(): boolean {
    return this.unresponsiveRecovery !== null;
  }

  /** The agent's live connection as recorded now, or null; never wakes. */
  async current(): Promise<ComputeAgentConnection | null> {
    return await this.deps.resolveConnection();
  }

  /** The agent's live connection, recovering the sandbox when none is open.
   *  An operation never starts on a box whose recovery is under way, nor on
   *  a connection whose agent a restart ended: it waits for the recovery to
   *  settle (the recovery owns waking and restarting the box), then for the
   *  agent the box comes back with. */
  async admit(): Promise<ComputeAgentConnection> {
    const recovering = this.unresponsiveRecovery;
    if (recovering) {
      // Bounded by the hold after which a recovery no longer holds others back.
      await withinMs(UNRESPONSIVE_RECOVERY_HOLD_MS, async () => {
        await recovering.catch(() => undefined);
      });
    }
    const connection = await this.deps.resolveConnection();
    if (connection) {
      const retired = this.retirementOf(connection);
      if (!retired) return connection;
      if (this.verifiable(retired) && (await this.verify(retired, connection))) {
        this.endRetirement(retired);
        return connection;
      }
    }
    return await this.recover();
  }

  private verify(
    retirement: ComputeConnectionRetirement,
    connection: ComputeAgentConnection,
  ): Promise<boolean> {
    const shared = this.verifying;
    if (shared && shared.retirement === retirement) return shared.answer;
    const answer = this.answers(connection, this.now() + PROBE_BOUND_MS).finally(() => {
      if (this.verifying?.answer === answer) this.verifying = null;
    });
    this.verifying = { retirement, answer };
    return answer;
  }

  /** Keep the connection `instanceId` out of every admission: a restart of
   *  the box is ending the agent behind it, and anything sent to it would
   *  be lost with an unknown outcome. Admissions wait for the box's next
   *  agent instead. */
  retire(instanceId: string): ComputeConnectionRetirement {
    const retirement = {
      instanceId,
      untilMs: this.now() + RETIRED_CONNECTION_MS,
      verifyFromMs: null,
      restarted: false,
    };
    this.retired = retirement;
    return retirement;
  }

  /** The restart this `retire` was for was made: its agent is gone. */
  markRestarted(retirement: ComputeConnectionRetirement): void {
    if (this.retired === retirement) this.retired = { ...retirement, restarted: true };
  }

  /** After a restart call that failed, let exactly this `retire`'s
   *  connection back in once its agent answers a ping, `afterMs` from now on.
   *  A failure does not prove the agent lives (an earlier pass of the restart
   *  may have ended it), and an ended agent never answers. */
  verifyBeforeUse(retirement: ComputeConnectionRetirement, afterMs = 0): void {
    if (this.retired === retirement) {
      const verifyFromMs = this.now() + afterMs;
      // The bound never ends the retirement before its ping check may.
      this.retired = {
        ...retirement,
        verifyFromMs,
        untilMs: Math.max(retirement.untilMs, verifyFromMs + RETIRED_CONNECTION_MS),
      };
    }
  }

  private verifiable(retirement: ComputeConnectionRetirement): boolean {
    return retirement.verifyFromMs !== null && this.now() >= retirement.verifyFromMs;
  }

  /** The connection a restart ended, while it is kept out of use. */
  retiredInstance(): string | null {
    const retired = this.retired;
    if (!retired) return null;
    if (this.now() >= retired.untilMs) {
      this.retired = null;
      return null;
    }
    return retired.instanceId;
  }

  /** The answer to `req` to `subject` when it is withheld from a connection
   *  a restart ended, is ending or may have ended; null when it is sent.
   *  - A request that starts or changes something is withheld until an
   *    admission's ping lets the connection back in, and answered as never
   *    sent to a replaced connection: an operation start is admitted again
   *    on the agent that answers.
   *  - A request safe to repeat (a ping, a cancel, reading an operation) is
   *    answered as a transient offline blip while the restart call is under
   *    way, as never sent to a replaced connection once the restart was
   *    made (its agent is gone), and still sent after a restart that failed.
   */
  withheld(subject: string, req: ControlRequest): ControlResponse | null {
    if (!addressesConnection(subject, this.retiredInstance())) return null;
    const retired = this.retired;
    if (!retired) return null;
    if (retired.restarted || !SAFE_TO_REPEAT_ON_UNVERIFIED.has(req.op?.$case ?? "")) {
      return endedConnectionResponse(req.requestId);
    }
    return retired.verifyFromMs === null ? offlineControlResponse(req.requestId, true) : null;
  }

  /** Whether a restart is ending, or ended, the agent `subject` addresses:
   *  its call is under way or it was made. Nothing is resent there. */
  ended(subject: string): boolean {
    return (
      addressesConnection(subject, this.retiredInstance()) && this.retired?.verifyFromMs === null
    );
  }

  /** The retirement keeping `connection` out of use, if any. It ends (and is
   *  dropped here) once the record names another connection, since the
   *  retired one never comes back, or once its bound passed. */
  private retirementOf(connection: ComputeAgentConnection): ComputeConnectionRetirement | null {
    const retired = this.retired;
    if (!retired) return null;
    if (connection.connectionInstanceId !== retired.instanceId || this.now() >= retired.untilMs) {
      this.retired = null;
      return null;
    }
    return retired;
  }

  private endRetirement(retirement: ComputeConnectionRetirement): void {
    if (this.retired === retirement) this.retired = null;
  }

  /** Whether the agent on `connection` answers one ping, within the deadline
   *  and at most `PROBE_BOUND_MS`. */
  private async answers(connection: ComputeAgentConnection, deadline: number): Promise<boolean> {
    return (
      (await withinMs(
        Math.max(1, Math.min(PROBE_BOUND_MS, deadline - this.now())),
        async () => await this.deps.probe(connection),
      ).catch(() => false)) ?? false
    );
  }

  /** Wake the sandbox through the control service and wait until its agent answers. */
  async recover(): Promise<ComputeAgentConnection> {
    this.inflight ??= this.wakeAndWait().finally(() => {
      this.inflight = null;
    });
    return await this.inflight;
  }

  /** Ask the control service to wake the sandbox, at most once per interval
   *  and never while an earlier call is still in flight; a caller then
   *  returns at once, as a throttled one does, and waits for the agent. */
  async wake(): Promise<void> {
    if (this.wakeInFlight) return;
    if (this.now() - this.lastWakeAtMs < WAKE_INTERVAL_MS) return;
    this.lastWakeAtMs = this.now();
    const waking = (async () => {
      try {
        await this.deps.control.wake(this.deps.sandboxId);
      } catch (error) {
        if (isComputeSandboxGone(error)) {
          throw new SandboxExactResumeInstanceUnavailableError("compute", this.deps.sandboxId);
        }
        throw markComputeRefusedSize(error, this.deps.sandboxSize ?? "standard");
      }
    })().finally(() => {
      if (this.wakeInFlight === waking) this.wakeInFlight = null;
    });
    this.wakeInFlight = waking;
    return await waking;
  }

  /** One wake of a box whose agent stopped answering (see
   *  `UnresponsiveComputeMachine.wakeAgent`): a single control call within
   *  `UNRESPONSIVE_WAKE_MS`, then a wait for an answering agent, short when
   *  the wake found the box running. Every step is bounded, so the caller
   *  restarts the box in time when nothing answers. */
  async wakeUnresponsive(): Promise<"answering" | "restarted" | null> {
    const before = (await this.current().catch(() => null))?.connectionInstanceId ?? null;
    this.lastWakeAtMs = this.now();
    let woken: ComputeWokenView | undefined;
    try {
      woken = await withinMs(
        UNRESPONSIVE_WAKE_MS + 5_000,
        async () =>
          await this.deps.control.wake(this.deps.sandboxId, {
            timeoutMs: UNRESPONSIVE_WAKE_MS,
            maxAttempts: 1,
          }),
      );
    } catch {
      return null;
    }
    if (!woken) return null;
    const wasRunning = typeof woken.waited_us === "number" && woken.waited_us < RUNNING_BOX_WAKE_US;
    const windowMs = Math.min(
      wasRunning ? RUNNING_BOX_ANSWER_MS : this.deps.readyTimeoutMs,
      this.deps.readyTimeoutMs,
    );
    const deadline = this.now() + windowMs;
    const connection = await withinMs(
      windowMs,
      async () => await this.waitForAgent(deadline),
    ).catch(() => undefined);
    if (!connection) return null;
    // A box the wake booted (moved or started from its disk) came back with a
    // new agent: its programs ended, as in a restart.
    return !wasRunning && before !== null && connection.connectionInstanceId !== before
      ? "restarted"
      : "answering";
  }

  /** Runs `recover` for the box's agent that stopped answering, one at a
   *  time: the commands of the sessions sharing this gate (a session and the
   *  turns bound from it) that hit the bound together share one recovery and
   *  its outcome, so a turn restarts the box once, not once per command. A
   *  recovery that has not settled after `UNRESPONSIVE_RECOVERY_HOLD_MS` no
   *  longer holds later ones back (the turn's durable restart count still
   *  allows one restart per turn). */
  async recoverUnresponsiveOnce(
    recover: () => Promise<UnresponsiveAgentRecovery>,
  ): Promise<UnresponsiveAgentRecovery> {
    if (!this.unresponsiveRecovery) {
      const recovering = recover();
      this.unresponsiveRecovery = recovering;
      const release = () => {
        if (this.unresponsiveRecovery === recovering) this.unresponsiveRecovery = null;
      };
      const held = setTimeout(release, UNRESPONSIVE_RECOVERY_HOLD_MS);
      recovering.then(
        () => {
          clearTimeout(held);
          release();
        },
        () => {
          clearTimeout(held);
          release();
        },
      );
    }
    return await this.unresponsiveRecovery;
  }

  /** Wait until the agent answers on its current connection, without waking.
   *  A connection a restart ended never counts; one whose restart was
   *  refused counts once it answers. */
  async waitForAgent(deadline: number): Promise<ComputeAgentConnection> {
    return await this.waitForAnswer(deadline, deadline);
  }

  private async fetchingDisk(until: number): Promise<boolean> {
    const remaining = until - this.now();
    if (remaining <= 0 || !this.deps.control.fetchingDisk) return false;
    return await this.deps.control
      .fetchingDisk(
        this.deps.sandboxId,
        Math.min(this.deps.readyTimeoutMs, PROBE_BOUND_MS, remaining),
      )
      .catch(() => false);
  }

  private async waitForAnswer(
    deadline: number,
    fetchUntil: number,
  ): Promise<ComputeAgentConnection> {
    const started = deadline - this.deps.readyTimeoutMs;
    let delayMs = 100;
    for (;;) {
      const connection = await this.deps.resolveConnection();
      const retired = connection ? this.retirementOf(connection) : null;
      if (
        connection &&
        (!retired || this.verifiable(retired)) &&
        (await this.answers(connection, deadline))
      ) {
        if (retired) this.endRetirement(retired);
        return connection;
      }
      if (this.now() >= deadline) {
        // A disk-only wake has no agent until the host finishes fetching
        // the disk. The host continues the wake even when the control call
        // times out. Observe that same wake; never send another operation.
        if (!connection && (await this.fetchingDisk(fetchUntil))) {
          deadline = Math.min(fetchUntil, this.now() + this.deps.readyTimeoutMs);
          continue;
        }
        const seconds = Math.round((deadline - started) / 1000);
        throw agentOfflineError(
          `The agent of compute sandbox ${this.deps.sandboxId} did not answer within ${seconds}s.`,
          { [COMPUTE_WAKE_TIMEOUT_SECONDS_DETAIL_KEY]: String(seconds) },
        );
      }
      await this.sleep(Math.min(delayMs, Math.max(0, deadline - this.now())));
      delayMs = Math.min(2_000, delayMs * 2);
    }
  }

  private async wakeAndWait(): Promise<ComputeAgentConnection> {
    const started = this.now();
    const deadline = started + this.deps.readyTimeoutMs;
    const fetchUntil = started + DISK_FETCH_WAIT_MS;
    this.lastWakeAtMs = Number.NEGATIVE_INFINITY;
    // Join a wake already in flight, within this wait's deadline, so its
    // failure (a deleted sandbox) is this caller's too.
    const waking = this.wakeInFlight ?? this.wake();
    void waking.catch(() => {});
    try {
      await withinMs(Math.max(1, deadline - this.now()), async () => await waking);
    } catch (error) {
      // With a longer ready window the control service can run out of
      // attempts first. Only a confirmed fetch explains that unavailability.
      if (!(error instanceof ComputeControlError) || error.kind !== "unavailable") throw error;
      if (!(await this.fetchingDisk(fetchUntil))) throw error;
    }
    return await this.waitForAnswer(deadline, fetchUntil);
  }
}

const AGENT_CONNECTION_SUBJECT = /^agent\.[^.]+\.[^.]+\.connection\.([^.]+)\.rpc$/u;

/** Whether `subject` addresses exactly the connection `instance`. */
function addressesConnection(subject: string, instance: string | null): boolean {
  return instance !== null && AGENT_CONNECTION_SUBJECT.exec(subject)?.[1] === instance;
}

/** The answer to a request bound to a connection whose agent a restart
 *  ended: it reached no agent, and the session admits it again on the agent
 *  the box comes back with. */
function endedConnectionResponse(requestId: string): ControlResponse {
  return { requestId, error: connectionReplacedAgentError(true), result: undefined };
}

/**
 * The control transport of one compute sandbox. A request nobody received
 * means no host serves the sandbox; it wakes the sandbox through the control service
 * and resends the identical request, under the same request id (its replay
 * identity), until the agent answers or the ready deadline passes. When the
 * agent comes back on another connection the original no-responder answer is
 * returned, so the session re-admits the operation on the new connection.
 * A no-wake request always ends with its first answer instead.
 */
export class ComputeWakingControlRpc implements ControlRpc {
  constructor(
    private readonly inner: ControlRpc,
    private readonly gate: ComputeWakeGate,
    private readonly enrollmentId: string,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  async request(
    subject: string,
    req: ControlRequest,
    opts: Parameters<ControlRpc["request"]>[2],
  ): Promise<ControlResponse> {
    // Admitted before a restart ended its connection's agent: never sent there.
    const withheld = this.gate.withheld(subject, req);
    if (withheld) return withheld;
    let response = await this.inner.request(subject, req, opts);
    if (opts.noWake || !isNoResponder(response)) return response;
    const deadline = this.now() + this.gate.readyTimeoutMs;
    let delayMs = 200;
    while (isNoResponder(response) && this.now() < deadline) {
      // A request bound to a connection that is no longer the agent's live one
      // (or whose agent a restart ended) never wakes the sandbox: its agent is
      // gone, and the session admits the operation again on the live one.
      const withheldNow = this.gate.withheld(subject, req);
      if (withheldNow) return withheldNow;
      const live = await this.gate.current().catch(() => null);
      if (
        live &&
        subjectFor(live.workspaceId, this.enrollmentId, live.connectionInstanceId) !== subject
      ) {
        return response;
      }
      // Never delivered: safe to resend once a host serves the sandbox again.
      // A recovery under way owns waking the box; otherwise wake it, within
      // this request's deadline.
      if (!this.gate.recovering()) {
        await withinMs(Math.max(1, deadline - this.now()), async () => await this.gate.wake());
      }
      const connection = await withinMs(
        Math.max(1, deadline - this.now()),
        async () => await this.gate.admit(),
      ).catch(() => null);
      if (connection) {
        const current = subjectFor(
          connection.workspaceId,
          this.enrollmentId,
          connection.connectionInstanceId,
        );
        if (current !== subject) return response;
      }
      await this.sleep(Math.min(delayMs, Math.max(0, deadline - this.now())));
      delayMs = Math.min(2_000, delayMs * 2);
      // A restart may have ended this connection's agent meanwhile.
      const withheldLater = this.gate.withheld(subject, req);
      if (withheldLater) return withheldLater;
      response = await this.inner.request(subject, req, opts);
    }
    return response;
  }
}

const AGENT_RPC_SUBJECT = /^agent\.([^.]+)\.([^.]+)\.connection\.[^.]+\.rpc$/u;

/**
 * The no-responders handler of a transport that addresses an adopted
 * operation at its exact locator (its stop, its query), which may be in a
 * compute sandbox. A request no host received means no host serves the
 * sandbox: ask the control service to wake it (at most once per interval) and let the
 * transport retry the same delivery at the same subject, never at a successor
 * connection. An enrollment that is not a sandbox's (a Connected Machine)
 * keeps its ordinary offline retry. A deleted sandbox ends the retries. A
 * request bound to a connection that is no longer its enrollment's live one
 * never wakes anything and stops retrying: that agent is gone, and its
 * commands are settled by runner retirement instead.
 */
export function wakeComputeSandboxOnNoResponders(input: {
  control: Pick<ComputeControlClient, "wake">;
  /** The sandbox an enrollment runs in, or null for any other enrollment. */
  sandboxOf: (agent: { workspaceId: string; enrollmentId: string }) => Promise<string | null>;
  /** Whether the connection a subject names is still its enrollment's live
   * one, read from the record of truth on every call. An unknown answer
   * counts as current. */
  connectionCurrent: (subject: string) => Promise<boolean>;
  now?: () => number;
}): (subject: string) => Promise<boolean> {
  const now = input.now ?? Date.now;
  const sandboxes = new Map<string, Promise<string | null>>();
  const lastWakeAtMs = new Map<string, number>();
  return async (subject) => {
    const match = AGENT_RPC_SUBJECT.exec(subject);
    if (!match) return true;
    if (!(await input.connectionCurrent(subject).catch(() => true))) return false;
    const agent = { workspaceId: match[1]!, enrollmentId: match[2]! };
    const key = `${agent.workspaceId}.${agent.enrollmentId}`;
    let lookup = sandboxes.get(key);
    if (!lookup) {
      lookup = input.sandboxOf(agent);
      sandboxes.set(key, lookup);
      // Only an answer is kept; a failed lookup is asked again next time.
      const settled = lookup;
      void settled.catch(() => {
        if (sandboxes.get(key) === settled) sandboxes.delete(key);
      });
    }
    const sandboxId = await lookup.catch(() => null);
    if (!sandboxId) return true;
    const atMs = now();
    if (atMs - (lastWakeAtMs.get(sandboxId) ?? Number.NEGATIVE_INFINITY) < WAKE_INTERVAL_MS) {
      return true;
    }
    lastWakeAtMs.set(sandboxId, atMs);
    try {
      await input.control.wake(sandboxId);
    } catch (error) {
      // Its operations went with it; anything else is retried until the deadline.
      if (isComputeSandboxGone(error)) return false;
    }
    return true;
  };
}

export interface ComputeSessionDeps {
  state: ComputeLiveState;
  control: ComputeControlClient;
  plane: ComputeAgentPlane;
  relay: SelfhostedRelayConfig;
  readyTimeoutMs: number;
  controlTimeoutMs?: number;
  execTimeoutMs?: number;
  /** How long a command's start may go unanswered by the agent
   *  (`OP_START_UNANSWERED_MS` by default). */
  startUnansweredMs?: number;
  /** How long a command waits for the box's recovery after its agent left
   *  the start unanswered (`UNRESPONSIVE_RECOVERY_MS` by default). */
  unresponsiveRecoveryMs?: number;
  /** Shared by every session bound to the same box in this process. */
  gate?: ComputeWakeGate;
  turn?: ComputeTurnDeps;
  archiveLimits?: SandboxArchiveLimits | null;
}

function pingRequest(): ControlRequest {
  return {
    requestId: randomUUID(),
    epoch: 0,
    resourcePolicy: undefined,
    op: {
      $case: "ping",
      ping: {
        nonce: String(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER)),
        controlReplayWindowMs: "0",
      },
    },
  };
}

function workspacePath(path: string): string {
  const absolute = path.startsWith("/")
    ? posix.normalize(path)
    : posix.join(COMPUTE_WORKSPACE_ROOT, normalizeRelativePath(path));
  if (absolute !== COMPUTE_WORKSPACE_ROOT && !absolute.startsWith(`${COMPUTE_WORKSPACE_ROOT}/`)) {
    throw new SandboxConfigurationError(`compute manifest path escapes /workspace: ${path}`);
  }
  return absolute;
}

function assertSupportedManifest(manifest: Manifest): void {
  if (manifest.root !== COMPUTE_WORKSPACE_ROOT) {
    throw new SandboxConfigurationError(`Compute manifest root must be ${COMPUTE_WORKSPACE_ROOT}.`);
  }
  if (
    manifest.users.length > 0 ||
    manifest.groups.length > 0 ||
    manifest.extraPathGrants.length > 0
  ) {
    throw new SandboxUnsupportedFeatureError(
      "Compute sandboxes do not support manifest users, groups, or host path grants.",
    );
  }
}

export class ComputeSandboxSession extends SelfhostedSession {
  override readonly backendId = "compute" as const;
  declare readonly state: SelfhostedSession["state"] & ComputeLiveState;
  private readonly computeDeps: ComputeSessionDeps;
  readonly gate: ComputeWakeGate;
  /** One ping of an exact connection that never wakes the box. */
  private readonly pingWithoutWaking: (connection: ComputeAgentConnection) => Promise<boolean>;
  private readonly archiveLimits: SandboxArchiveLimits | null | undefined;

  constructor(deps: ComputeSessionDeps) {
    const { state, plane, control } = deps;
    const resolveConnection = () =>
      plane.resolveConnection({ workspaceId: state.workspaceId, enrollmentId: state.enrollmentId });
    const rawRpc = plane.controlRpc({
      // Nobody received the request: no host serves the sandbox. Wake it at
      // once (the gate throttles the control service calls) and let the transport retry
      // the same delivery, keeping its replay identity, until the agent is
      // back. A request bound to a connection that is no longer the live one
      // stops without waking anything: its agent is gone, and the operation is
      // admitted again on the live connection.
      onNoResponders: async (subject) => {
        // A restart is ending or ended this connection's agent: nothing to resend to.
        if (gate.ended(subject)) return false;
        const connection = await resolveConnection().catch(() => null);
        if (
          connection &&
          subjectFor(
            connection.workspaceId,
            state.enrollmentId,
            connection.connectionInstanceId,
          ) !== subject
        ) {
          return false;
        }
        if (!gate.recovering()) await gate.wake();
        return true;
      },
    });
    const gate =
      deps.gate ??
      new ComputeWakeGate({
        control,
        sandboxId: state.sandboxId,
        enrollmentId: state.enrollmentId,
        sandboxSize: computeSandboxSizeOf(state),
        resolveConnection,
        probe: async (connection) => {
          const res = await rawRpc.request(
            subjectFor(connection.workspaceId, state.enrollmentId, connection.connectionInstanceId),
            pingRequest(),
            { timeoutMs: 5_000 },
          );
          return !res.error && res.result?.$case === "ping";
        },
        readyTimeoutMs: deps.readyTimeoutMs,
      });
    const pingWithoutWaking = async (connection: ComputeAgentConnection): Promise<boolean> => {
      const res = await rawRpc.request(
        subjectFor(connection.workspaceId, state.enrollmentId, connection.connectionInstanceId),
        pingRequest(),
        { timeoutMs: 5_000, noWake: true },
      );
      return !res.error && res.result?.$case === "ping";
    };
    const transport = plane.opStreamTransport();
    const turn = deps.turn ?? {};
    const resolveOperationAdmission: NonNullable<
      SelfhostedSessionDeps["resolveOperationAdmission"]
    > = async (options) => {
      // An advisory request may use the current connection, never start a
      // recovery. The gate still withholds sends to a retired connection.
      const connection = options?.noWake ? await gate.current() : await gate.admit();
      if (!connection) return null;
      return {
        workspaceId: connection.workspaceId,
        connectionInstanceId: connection.connectionInstanceId,
        workspaceRoot: connection.workspaceRoot ?? COMPUTE_WORKSPACE_ROOT,
        ...(connection.opStream && transport
          ? {
              opStream: {
                transport,
                ...(turn.opJournal !== undefined ? { journal: turn.opJournal } : {}),
                // Every compute agent serves OpRelease and reports its
                // operation inventory; one that does not is refused when its
                // connection resolves.
                outputReleaseSupported: true,
                connectionGeneration: connection.connectionGeneration,
                ...(deps.startUnansweredMs !== undefined
                  ? { startUnansweredMs: deps.startUnansweredMs }
                  : {}),
              },
            }
          : {}),
        operationResourcePolicy: {
          memoryMaxBytes: null,
          memoryHighBytes: null,
          cpuMaxMillicores: null,
          revision: 0,
        },
        operationResourcePolicySupported: false,
        operationCpuQuotaSupported: false,
        transactionalFsWriteSupported: connection.transactionalFsWriteSupported,
        transactionalFsWriteMachineSupported: connection.transactionalFsWriteMachineSupported,
        browserControlHttpSupported: connection.browserControlHttpSupported,
        runAsSupported: connection.runAsSupported,
      };
    };
    super({
      workspaceId: state.workspaceId,
      agentId: state.enrollmentId,
      // Every operation re-resolves the live connection (resolveOperationAdmission);
      // this placeholder only satisfies the static subject shape.
      connectionInstanceId: "unresolved",
      controlRpc: new ComputeWakingControlRpc(rawRpc, gate, state.enrollmentId),
      relay: deps.relay,
      workspaceRoot: COMPUTE_WORKSPACE_ROOT,
      environment: state.environment,
      resolveOperationAdmission,
      // Without waking anything: while a request waits and after a failed
      // one, to tell a replaced connection (a new instance) from an unreachable
      // one.
      liveConnectionInstance: async () => (await resolveConnection())?.connectionInstanceId ?? null,
      ...(deps.controlTimeoutMs !== undefined ? { timeoutMs: deps.controlTimeoutMs } : {}),
      ...(deps.execTimeoutMs !== undefined ? { execTimeoutMs: deps.execTimeoutMs } : {}),
      // Machine-addressed (epoch 0): the sandbox's agent holds no session
      // route epoch, so a nonzero one would be invented and fence nothing.
      // Ownership is checked before each request is sent (see
      // docs/compute-backend.md, "Request epoch").
      ...(turn.terminalScopeId !== undefined ? { terminalScopeId: turn.terminalScopeId } : {}),
      ...(turn.adoptBackgroundCommand
        ? { adoptBackgroundCommand: turn.adoptBackgroundCommand }
        : {}),
      ...(turn.abandonCommand ? { abandonCommand: turn.abandonCommand } : {}),
      ...(turn.retainInternalJob ? { retainInternalJob: turn.retainInternalJob } : {}),
      ...(turn.settleBackgroundCommand
        ? { settleBackgroundCommand: turn.settleBackgroundCommand }
        : {}),
      ...(turn.captureBackgroundCommandOutput
        ? { captureBackgroundCommandOutput: turn.captureBackgroundCommandOutput }
        : {}),
      ...(turn.onOp ? { onOp: turn.onOp } : {}),
      ...(turn.transientExecEnvironment
        ? { transientExecEnvironment: turn.transientExecEnvironment }
        : {}),
    });
    // The SDK reads and writes `state` by reference; every session bound to
    // this box shares the one live state object.
    (this as unknown as { state: ComputeLiveState }).state = state;
    this.computeDeps = deps;
    this.gate = gate;
    this.pingWithoutWaking = pingWithoutWaking;
    this.archiveLimits = deps.archiveLimits;
  }

  get sandboxId(): string {
    return this.state.sandboxId;
  }

  /** The same box, bound with one turn's journal, adoption, metering and fence. */
  bindTurn(turn: ComputeTurnDeps): ComputeSandboxSession {
    return new ComputeSandboxSession({ ...this.computeDeps, gate: this.gate, turn });
  }

  /** Wait until the sandbox's agent answers, waking the sandbox through the
   * control service only if no host serves it. */
  async waitForAgent(): Promise<void> {
    await this.gate.admit();
  }

  /** Nothing to start: a request to a sleeping sandbox wakes it. */
  async start(): Promise<void> {}

  /** Whether the box's agent answers one ping on its live connection now,
   * within a short bound (10 s at most). One attempt that never wakes the box
   * and is never retried in the background. */
  async agentAnswers(): Promise<boolean> {
    return (
      (await withinMs(Math.min(10_000, this.gate.readyTimeoutMs), async () => {
        const connection = await this.gate.current().catch(() => null);
        return connection ? await this.pingWithoutWaking(connection).catch(() => false) : false;
      })) ?? false
    );
  }

  /** What the turn does about this box when its agent left a command's start
   *  unanswered: one recovery at a time for the box (see
   *  `ComputeWakeGate.recoverUnresponsiveOnce`), and the command waits for it
   *  at most `UNRESPONSIVE_RECOVERY_MS`; a recovery still going then is
   *  reported as `restarting` and goes on by itself. */
  protected override async recoverUnresponsiveAgent(): Promise<UnresponsiveAgentRecovery | null> {
    const recover = this.computeDeps.turn?.recoverUnresponsiveAgent;
    if (!recover) return null;
    const recovering = this.gate.recoverUnresponsiveOnce(
      async () =>
        await recover({
          agentAnswers: async () => await this.agentAnswers(),
          wakeAgent: async () => await this.gate.wakeUnresponsive().catch(() => null),
          restartMachine: async () => await this.restartMachine(),
        }),
    );
    // Settled even when nobody waits any longer.
    recovering.catch(() => undefined);
    return (
      (await withinMs(
        this.computeDeps.unresponsiveRecoveryMs ?? UNRESPONSIVE_RECOVERY_MS,
        async () => await recovering,
      )) ?? "restarting"
    );
  }

  /** Boot this box afresh from its disk (files kept, programs ended). Used
   * when its running system can no longer start programs; the next request
   * wakes it on a new agent connection. The connection recorded before the
   * restart is retired first: its agent ends with the restart, and until the
   * new agent connects its record still names it, so an operation admitted
   * meanwhile would be lost there with an unknown outcome. Once the restart
   * is made, that record is ended too, so every process (not only the
   * sessions sharing this gate) waits for the new agent. After a restart
   * call that failed, the connection is used again once its agent answers a
   * ping: at once after a refusal, after a grace after an unclear failure
   * (the restart may have been made, and then its agent never answers). The
   * call is made once: a second restart could end the agent the first one,
   * or a wake meanwhile, brought up. */
  async restartMachine(): Promise<void> {
    const before = await this.gate.current().catch(() => null);
    const retirement = before ? this.gate.retire(before.connectionInstanceId) : null;
    try {
      await this.computeDeps.control.restart(this.state.sandboxId);
      if (retirement) this.gate.markRestarted(retirement);
    } catch (error) {
      if (retirement) {
        this.gate.verifyBeforeUse(retirement, restartRefused(error) ? 0 : UNCLEAR_RESTART_GRACE_MS);
      }
      throw markComputeRefusedSize(error, computeSandboxSizeOf(this.state));
    }
    if (before) {
      await this.computeDeps.plane
        .releaseConnection?.({
          accountId: this.state.accountId,
          workspaceId: this.state.workspaceId,
          enrollmentId: this.state.enrollmentId,
          connectionInstanceId: before.connectionInstanceId,
        })
        .catch(() => undefined);
    }
  }

  async running(): Promise<boolean> {
    try {
      await this.computeDeps.control.get(this.state.sandboxId);
      return true;
    } catch (error) {
      if (isComputeSandboxGone(error)) return false;
      throw error;
    }
  }

  /** Delete the box and revoke its enrollment. Only the end of the box's group
   * calls this; idleness never does. */
  async delete(): Promise<void> {
    await deleteComputeBox(this.computeDeps.control, this.computeDeps.plane, this.state);
  }

  /** The box keeps running (and sleeping) after a session is dropped. */
  async close(): Promise<void> {}

  /** A compute sandbox's agent runs as root, so acting as its own account in
   * place of a requested user would silently elevate: refuse instead. */
  protected override get runAsRequired(): boolean {
    return true;
  }

  /** A manifest applied as another user needs the live agent's `run_as`. */
  private async assertRunAsAvailable(runAs: string | undefined): Promise<void> {
    if (runAs && !(await this.liveRunAsSupported())) {
      throw new SandboxUnsupportedFeatureError(
        "This compute sandbox's agent does not support runAs.",
      );
    }
  }

  private async run(cmd: string, label: string, runAs?: string) {
    const result = await this.exec({ cmd, maxOutputTokens: 2_000, ...(runAs ? { runAs } : {}) });
    if (result.exitCode !== 0) {
      throw new SandboxProviderError(`Compute ${label} failed`, {
        sandboxId: this.state.sandboxId,
        exitCode: result.exitCode ?? null,
        stderr: result.stderr.slice(-1_000),
      });
    }
    return result;
  }

  private async writeChunked(path: string, bytes: Uint8Array, runAs?: string): Promise<void> {
    const asUser = runAs ? { runAs } : {};
    await this.writeFile({
      path,
      content: bytes.subarray(0, SELFHOSTED_FILE_CHUNK_BYTES),
      ...asUser,
    });
    for (
      let offset = SELFHOSTED_FILE_CHUNK_BYTES;
      offset < bytes.byteLength;
      offset += SELFHOSTED_FILE_CHUNK_BYTES
    ) {
      await this.writeFile({
        path,
        content: bytes.subarray(offset, offset + SELFHOSTED_FILE_CHUNK_BYTES),
        append: true,
        ...asUser,
      });
    }
  }

  private async applyPermissions(target: string, entry: Entry, runAs?: string): Promise<void> {
    if (entry.group !== undefined) {
      throw new SandboxUnsupportedFeatureError(
        "Compute sandboxes do not materialize named manifest groups.",
      );
    }
    if (entry.permissions === undefined) return;
    const mode = (new Permissions(entry.permissions).toMode() & 0o777).toString(8);
    await this.run(`chmod ${mode} -- ${shellQuote(target)}`, "permission change", runAs);
  }

  private async materialize(path: string, entry: Entry, runAs?: string): Promise<void> {
    const target = workspacePath(path);
    if (entry.type === "dir") {
      await this.run(`mkdir -p -- ${shellQuote(target)}`, "directory materialization", runAs);
      for (const [childPath, child] of Object.entries(entry.children ?? {})) {
        await this.materialize(posix.join(path, childPath), child, runAs);
      }
      await this.applyPermissions(target, entry, runAs);
      return;
    }
    if (entry.type === "file") {
      const content =
        typeof entry.content === "string" ? new TextEncoder().encode(entry.content) : entry.content;
      await this.writeChunked(target, content, runAs);
      await this.applyPermissions(target, entry, runAs);
      return;
    }
    if (entry.type === "git_repo") {
      const temp = `/tmp/opengeni-git-${randomUUID()}`;
      const subpath = entry.subpath ? normalizeRelativePath(entry.subpath) : null;
      const script = [
        "set -eu",
        `rm -rf -- ${shellQuote(temp)} ${shellQuote(target)}`,
        `mkdir -p -- ${shellQuote(posix.dirname(target))}`,
        `git clone --no-checkout --depth=1 ${shellQuote(entry.repo)} ${shellQuote(temp)}`,
        ...(entry.ref
          ? [
              `git -C ${shellQuote(temp)} fetch --depth=1 origin ${shellQuote(entry.ref)}`,
              `git -C ${shellQuote(temp)} checkout --detach FETCH_HEAD`,
            ]
          : [`git -C ${shellQuote(temp)} checkout --detach HEAD`]),
        subpath
          ? `mkdir -p -- ${shellQuote(target)} && cp -a -- ${shellQuote(`${temp}/${subpath}/.`)} ${shellQuote(target)}`
          : `mv -- ${shellQuote(temp)} ${shellQuote(target)}`,
        subpath ? `rm -rf -- ${shellQuote(temp)}` : ":",
      ].join("\n");
      await this.run(script, "git repository materialization", runAs);
      await this.applyPermissions(target, entry, runAs);
      return;
    }
    // Host-local sources (local_file, local_dir) and mounts would read the
    // Opengeni server's own filesystem; a remote box never receives them.
    throw new SandboxUnsupportedFeatureError(
      `Compute sandboxes do not support manifest entry type "${entry.type}".`,
    );
  }

  override async materializeEntry(args: MaterializeEntryArgs): Promise<void> {
    await this.assertRunAsAvailable(args.runAs);
    await this.materialize(args.path, args.entry, args.runAs);
    this.state.manifest = mergeManifestEntryDelta(this.state.manifest, args.path, args.entry);
  }

  async applyManifest(manifest: Manifest, runAs?: string): Promise<void> {
    await this.assertRunAsAvailable(runAs);
    assertSupportedManifest(manifest);
    for (const [path, entry] of Object.entries(manifest.entries)) {
      await this.materialize(path, entry, runAs);
    }
    const nextManifest = mergeManifestDelta(this.state.manifest, manifest);
    this.state.environment = await mergeMaterializedEnvironment(
      this.state.manifest,
      nextManifest,
      this.state.environment,
    );
    this.state.manifest = nextManifest;
  }

  private resolvedArchiveLimits(options?: WorkspaceArchiveOptions) {
    return resolveSandboxArchiveLimits(
      options?.archiveLimits === undefined ? this.archiveLimits : options.archiveLimits,
    );
  }

  /** Top-level globs this session's workspace archive leaves out beyond the
   * manifest's ephemeral paths. The workspace fingerprint reads the same list,
   * so what the archive skips and what verification covers never diverge. */
  workspaceArchiveExcludedGlobs(): readonly string[] {
    return WORKSPACE_RESTORE_SCRATCH_GLOBS;
  }

  /** A portable tar of /workspace. Compute persists the box itself; this
   * exists only to move a workspace to another backend. */
  async persistWorkspaceTar(): Promise<Uint8Array> {
    const archivePath = `${COMPUTE_PRIVATE_ROOT}/capture-${randomUUID()}.tar`;
    // The same anchored, escaped exclusions as the workspace fingerprint, so
    // a restore of this tar verifies; the restore's own staging and backup
    // folders are top-level globs.
    const excludeArgs = workspaceTarExcludeArgs(
      [...this.state.manifest.ephemeralPersistencePaths()],
      this.workspaceArchiveExcludedGlobs(),
    );
    const script = String.raw`set -eu
mkdir -p ${shellQuote(COMPUTE_PRIVATE_ROOT)}
cd ${shellQuote(COMPUTE_WORKSPACE_ROOT)}
if find . -xdev -mindepth 1 \( -type p -o -type b -o -type c \) -print -quit | grep -q .; then
  printf 'workspace contains a non-portable fifo or device\n' >&2
  exit 65
fi
tar ${excludeArgs.join(" ")} --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner --hard-dereference --format=gnu -cf ${shellQuote(archivePath)} .`;
    try {
      const result = await this.exec({ cmd: script, maxOutputTokens: 1_000 });
      if (result.exitCode !== 0) {
        throw new SandboxArchiveError("Compute workspace archive capture failed", {
          sandboxId: this.state.sandboxId,
          exitCode: result.exitCode ?? null,
        });
      }
      const bytes = await this.readFile({ path: archivePath });
      const limits = this.resolvedArchiveLimits();
      if (limits && limits.maxInputBytes !== null && bytes.byteLength > limits.maxInputBytes) {
        throw new SandboxArchiveError("Compute workspace archive exceeds maxInputBytes", {
          archiveBytes: bytes.byteLength,
          maxInputBytes: limits.maxInputBytes,
        });
      }
      return bytes;
    } finally {
      await this.exec({ cmd: `rm -f -- ${shellQuote(archivePath)}` }).catch(() => undefined);
    }
  }

  async persistWorkspace(): Promise<Uint8Array> {
    return await this.persistWorkspaceTar();
  }

  async hydrateWorkspace(
    data: WorkspaceArchiveData,
    options: WorkspaceArchiveOptions = {},
  ): Promise<void> {
    const bytes = await toUint8Array(data);
    const limits = this.resolvedArchiveLimits(options);
    if (limits && limits.maxInputBytes !== null && bytes.byteLength > limits.maxInputBytes) {
      throw new SandboxArchiveError("Compute workspace archive exceeds maxInputBytes", {
        archiveBytes: bytes.byteLength,
        maxInputBytes: limits.maxInputBytes,
      });
    }
    const archivePath = `${COMPUTE_PRIVATE_ROOT}/restore-${randomUUID()}.tar`;
    const stagingPath = `${COMPUTE_WORKSPACE_ROOT}/${WORKSPACE_RESTORE_STAGING_PREFIX}${randomUUID()}`;
    const backupPath = `${COMPUTE_WORKSPACE_ROOT}/${WORKSPACE_RESTORE_BACKUP_PREFIX}${randomUUID()}`;
    await this.run(`mkdir -p -- ${shellQuote(COMPUTE_PRIVATE_ROOT)}`, "archive staging");
    await this.writeChunked(archivePath, bytes);
    const excluded = [...this.state.manifest.ephemeralPersistencePaths()].sort().join("\n");
    const limitArg = (value: number | null | undefined) =>
      value === null || value === undefined ? "-1" : String(value);
    const command = [
      "python3",
      "-c",
      shellQuote(archiveRestoreScript()),
      shellQuote(archivePath),
      shellQuote(COMPUTE_WORKSPACE_ROOT),
      shellQuote(stagingPath),
      shellQuote(backupPath),
      shellQuote(limitArg(limits?.maxMembers)),
      shellQuote(limitArg(limits?.maxExtractedBytes)),
      shellQuote(excluded),
    ].join(" ");
    try {
      const result = await this.exec({ cmd: command, maxOutputTokens: 2_000 });
      if (result.exitCode !== 0) {
        throw new SandboxArchiveError("Compute workspace archive restore failed", {
          sandboxId: this.state.sandboxId,
          exitCode: result.exitCode ?? null,
          stderr: result.stderr.slice(-1_000),
        });
      }
      this.state.workspaceReady = true;
    } finally {
      await this.exec({
        cmd: `rm -rf -- ${shellQuote(archivePath)} ${shellQuote(stagingPath)} ${shellQuote(backupPath)}`,
      }).catch(() => undefined);
    }
  }

  override async serializeSessionState(): Promise<never> {
    throw new Error(
      "compute sessions serialize through ComputeSandboxClient.serializeSessionState",
    );
  }
}

export async function deleteComputeBox(
  control: Pick<ComputeControlClient, "delete">,
  plane: Pick<ComputeAgentPlane, "revokeEnrollment">,
  state: Pick<ComputeSessionState, "sandboxId" | "workspaceId" | "enrollmentId">,
): Promise<void> {
  await control.delete(state.sandboxId);
  await plane.revokeEnrollment({
    workspaceId: state.workspaceId,
    enrollmentId: state.enrollmentId,
  });
}

/**
 * Undo a create whose sandbox nothing durable names: delete the sandbox its
 * request made, if any, then revoke the enrollment it would run under.
 *
 * The control service request id of a compute create is its enrollment id, and the
 * enrollment is written before the create is sent. It is revoked only once
 * the control service proves no sandbox exists or can still appear for that request.
 * Returns whether the enrollment was revoked; false (or a thrown error) leaves
 * the sandbox, if one appears, to the orphan sweep (./orphans.ts), and an
 * enrollment that never gets a sandbox to the worker's stale-enrollment revoke.
 */
export async function discardComputeCreate(
  control: Pick<ComputeControlClient, "lookupRequest" | "delete">,
  plane: Pick<ComputeAgentPlane, "revokeEnrollment">,
  input: { workspaceId: string; enrollmentId: string; createdAtMs: number },
  nowMs: number = Date.now(),
): Promise<boolean> {
  const found = await control.lookupRequest(input.enrollmentId);
  if (found.state === "live") {
    await control.delete(found.sandbox.id);
  } else if (found.state === "none" && nowMs - input.createdAtMs < UNSEEN_CREATE_SETTLE_MS) {
    return false;
  }
  await plane.revokeEnrollment({
    workspaceId: input.workspaceId,
    enrollmentId: input.enrollmentId,
  });
  return true;
}

/** The resources a compute create asks the control service for. */
export type ComputeCreateShape = {
  vcpus: number;
  memoryMib: number;
  memoryRequestMib?: number;
  cpuRequestMillis?: number;
  /** How long a new sandbox's disk is; omitted, its image's length. */
  diskMib?: number;
};

/** A large create the control service refused or could not place: the box is
 * created at the standard shape instead. */
function largeShapeUnavailable(error: unknown): boolean {
  return (
    error instanceof ComputeControlError &&
    (error.kind === "no_capacity" || error.kind === "invalid")
  );
}

/** The size a compute box was created at, from its live or persisted state:
 * "large" only for a box created at the large shape. */
export function computeSandboxSizeOf(state: unknown): "standard" | "large" {
  return state !== null &&
    typeof state === "object" &&
    (state as { sandboxSize?: unknown }).sandboxSize === "large"
    ? "large"
    : "standard";
}

/** A large compute box's processors and memory as created, from its live or
 * persisted state; null for a standard box or a state that predates them. */
export function computeSandboxShapeOf(state: unknown): { vcpus: number; memoryMib: number } | null {
  if (computeSandboxSizeOf(state) !== "large") return null;
  const shape = (state as { sandboxShape?: unknown }).sandboxShape;
  if (shape === null || typeof shape !== "object") return null;
  const { vcpus, memoryMib } = shape as { vcpus?: unknown; memoryMib?: unknown };
  return typeof vcpus === "number" && vcpus > 0 && typeof memoryMib === "number" && memoryMib > 0
    ? { vcpus, memoryMib }
    : null;
}

export interface ComputeSandboxClientOptions {
  control: ComputeControlClient;
  /** Resolved lazily: the registry builds clients before the host installs it. */
  plane: () => ComputeAgentPlane;
  relay: SelfhostedRelayConfig;
  /** This deployment's gateway URL. Every sandbox it creates is tagged with
   * it, so the orphan sweep only ever considers this deployment's sandboxes. */
  gateway: string;
  image: string | null;
  /** A team template to boot new sandboxes from instead of `image`: a
   * verified, prebuilt Sandbox Environment (its setup already ran on that
   * disk). A create whose template is gone boots `image` instead, and the
   * environment's setup then runs as it would without one. */
  template?: string | null;
  vcpus: number;
  memoryMib: number;
  memoryRequestMib?: number;
  cpuRequestMillis?: number;
  /** How long a new sandbox's disk is; omitted, its image's length. */
  diskMib?: number;
  /** Set when the shape above is the large size a session asked for: the
   * standard shape a create falls back to when the control service refuses
   * the large one or has no host with room for it (with the large disk when
   * that is longer: computeSandboxFallbackShape). */
  standardShape?: ComputeCreateShape;
  /** Start the agent with its own virtual desktop (the desktop image). */
  desktop: boolean;
  readyTimeoutMs: number;
  controlTimeoutMs?: number;
  execTimeoutMs?: number;
  /** See `ComputeSessionDeps.startUnansweredMs`. */
  startUnansweredMs?: number;
  /** See `ComputeSessionDeps.unresponsiveRecoveryMs`. */
  unresponsiveRecoveryMs?: number;
  environment?: Record<string, string>;
}

function parseStateString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new SandboxConfigError("compute", `persisted compute state has no ${field}`);
  }
  return value;
}

export class ComputeSandboxClient {
  readonly backendId = "compute" as const;
  readonly supportsDefaultOptions = false;
  private readonly options: ComputeSandboxClientOptions;

  constructor(options: ComputeSandboxClientOptions) {
    this.options = { ...options, environment: { ...(options.environment ?? {}) } };
  }

  private session(state: ComputeLiveState, archiveLimits?: SandboxArchiveLimits | null) {
    return new ComputeSandboxSession({
      state,
      control: this.options.control,
      plane: this.options.plane(),
      relay: this.options.relay,
      readyTimeoutMs: this.options.readyTimeoutMs,
      ...(this.options.controlTimeoutMs !== undefined
        ? { controlTimeoutMs: this.options.controlTimeoutMs }
        : {}),
      ...(this.options.execTimeoutMs !== undefined
        ? { execTimeoutMs: this.options.execTimeoutMs }
        : {}),
      ...(this.options.startUnansweredMs !== undefined
        ? { startUnansweredMs: this.options.startUnansweredMs }
        : {}),
      ...(this.options.unresponsiveRecoveryMs !== undefined
        ? { unresponsiveRecoveryMs: this.options.unresponsiveRecoveryMs }
        : {}),
      ...(archiveLimits !== undefined ? { archiveLimits } : {}),
    });
  }

  /**
   * Create one sandbox: make its agent's enrollment, ask the control service for the
   * sandbox with an init naming that agent (idempotent by request id, retried
   * with the same id and body), then wait until the host has opened the
   * agent's session at the gateway and the agent answers. The lease identity
   * arrives as `opengeniCreateIdentity` in the second argument.
   *
   * The request id is the enrollment id, and the enrollment is written before
   * the create is sent. The sandbox carries its deployment, workspace, group
   * and enrollment in its metadata, so one whose cleanup never finished is
   * found and removed by the orphan sweep from the control service's own inventory.
   */
  async create(
    args?: SandboxClientCreateArgs,
    options?: Record<string, unknown> & { opengeniCreateIdentity?: ComputeCreateIdentity },
  ): Promise<ComputeSandboxSession> {
    const identity = options?.opengeniCreateIdentity;
    if (!identity) {
      throw new SandboxConfigError(
        "compute",
        "creating a compute sandbox needs its lease identity (account, workspace, sandbox group)",
      );
    }
    const { opengeniCreateIdentity: _identity, ...manifestOptions } = options;
    const normalized = normalizeSandboxClientCreateArgs(args as never, manifestOptions);
    if (normalized.snapshot) {
      throw new SandboxUnsupportedFeatureError(
        "Compute sandboxes restore workspaces from portable archives only.",
      );
    }
    const manifest = normalized.manifest;
    assertSupportedManifest(manifest);
    const environment = {
      ...(this.options.environment ?? {}),
      ...(await manifest.resolveEnvironment()),
    };
    const plane = this.options.plane();
    const { view, enrollmentId, large } = await this.createSized(identity, environment);
    const state: ComputeLiveState = {
      stateVersion: COMPUTE_STATE_VERSION,
      sandboxId: view.id,
      enrollmentId,
      workspaceId: identity.workspaceId,
      accountId: identity.accountId,
      sandboxGroupId: identity.sandboxGroupId,
      requestId: enrollmentId,
      image: view.image || this.options.image,
      manifest,
      environment,
      workspacePersistence: "tar",
      workspaceReady: false,
      ...(large
        ? {
            sandboxSize: "large" as const,
            sandboxShape: { vcpus: this.options.vcpus, memoryMib: this.options.memoryMib },
          }
        : {}),
      agentId: enrollmentId,
      instanceId: view.id,
    };
    const session = this.session(state, normalized.archiveLimits);
    try {
      await session.gate.waitForAgent(Date.now() + this.options.readyTimeoutMs);
      if (Object.keys(manifest.entries).length > 0) {
        for (const [path, entry] of Object.entries(manifest.entries)) {
          await session.materializeEntry({ path, entry });
        }
      }
    } catch (error) {
      // Nothing durable names this sandbox yet: do not leave it behind. A
      // failed delete leaves it to the orphan sweep.
      await deleteComputeBox(this.options.control, plane, state).catch(() => undefined);
      throw error;
    }
    return session;
  }

  /** Create at the configured shape. A large shape the control service
   * refuses or cannot place falls back to the standard one: a session that
   * asked for more never goes without a sandbox. Each attempt is a new
   * enrollment and request id, so no request id is reused with another body. */
  private async createSized(
    identity: ComputeCreateIdentity,
    environment: Record<string, string>,
  ): Promise<{ view: ComputeSandboxView; enrollmentId: string; large: boolean }> {
    const standard = this.options.standardShape;
    if (!standard) {
      return { ...(await this.createShaped(identity, environment, this.options)), large: false };
    }
    try {
      return { ...(await this.createShaped(identity, environment, this.options)), large: true };
    } catch (error) {
      if (!largeShapeUnavailable(error)) throw error;
    }
    return { ...(await this.createShaped(identity, environment, standard)), large: false };
  }

  private async createShaped(
    identity: ComputeCreateIdentity,
    environment: Record<string, string>,
    shape: ComputeCreateShape,
  ): Promise<{ view: ComputeSandboxView; enrollmentId: string }> {
    const template = this.options.template ?? null;
    try {
      return await this.createSandbox(identity, environment, template, shape);
    } catch (error) {
      // A template is only an optimization: one deleted since it was chosen
      // boots the plain image, whose environment setup then runs as usual.
      if (!template || !isComputeTemplateGone(error)) throw error;
      return await this.createSandbox(identity, environment, null, shape);
    }
  }

  /** Make one enrollment and ask the control service for its sandbox, from
   * `template` when given, else from the image. A failed create is undone
   * before the error is thrown. */
  private async createSandbox(
    identity: ComputeCreateIdentity,
    environment: Record<string, string>,
    template: string | null,
    shape: ComputeCreateShape,
  ): Promise<{ view: ComputeSandboxView; enrollmentId: string }> {
    const plane = this.options.plane();
    const enrollmentId = randomUUID();
    const requestId = enrollmentId;
    await plane.createEnrollment({
      accountId: identity.accountId,
      workspaceId: identity.workspaceId,
      enrollmentId,
      sandboxGroupId: identity.sandboxGroupId,
      hasDisplay: this.options.desktop,
      workspaceRoot: COMPUTE_WORKSPACE_ROOT,
    });
    const body: ComputeCreateRequest = {
      request_id: requestId,
      ...(template ? { template } : this.options.image ? { image: this.options.image } : {}),
      vcpus: shape.vcpus,
      memory_mib: shape.memoryMib,
      ...(shape.memoryRequestMib !== undefined
        ? { memory_request_mib: shape.memoryRequestMib }
        : {}),
      ...(shape.cpuRequestMillis !== undefined
        ? { cpu_request_millis: shape.cpuRequestMillis }
        : {}),
      ...(shape.diskMib !== undefined ? { disk_mib: shape.diskMib } : {}),
      metadata: {
        [COMPUTE_METADATA.gateway]: this.options.gateway,
        [COMPUTE_METADATA.workspaceId]: identity.workspaceId,
        [COMPUTE_METADATA.sandboxGroupId]: identity.sandboxGroupId,
        [COMPUTE_METADATA.enrollmentId]: enrollmentId,
      },
      init: {
        env_vars: environment,
        default_user: "root",
        default_workdir: COMPUTE_WORKSPACE_ROOT,
        agent: {
          workspace_id: identity.workspaceId,
          agent_id: enrollmentId,
          workspace_root: COMPUTE_WORKSPACE_ROOT,
          desktop: this.options.desktop,
        },
      },
    };
    try {
      return { view: await this.options.control.create(body), enrollmentId };
    } catch (error) {
      // The create may have taken effect without its answer reaching us. If
      // the control service cannot yet prove there is no sandbox, the orphan sweep
      // finishes the cleanup.
      await discardComputeCreate(this.options.control, plane, {
        workspaceId: identity.workspaceId,
        enrollmentId,
        createdAtMs: Date.now(),
      }).catch(() => false);
      throw error;
    }
  }

  async resume(
    state: ComputeSessionState,
    options: SandboxClientResumeOptions = {},
  ): Promise<ComputeSandboxSession> {
    return await this.resumeExact(state, options);
  }

  /** Re-address the same box. It may be asleep: the first operation wakes it. */
  async resumeExact(
    state: ComputeSessionState,
    options: SandboxClientResumeOptions = {},
  ): Promise<ComputeSandboxSession> {
    try {
      await this.options.control.get(state.sandboxId);
    } catch (error) {
      if (isComputeSandboxGone(error)) {
        throw new SandboxExactResumeInstanceUnavailableError("compute", state.sandboxId);
      }
      throw error;
    }
    const live: ComputeLiveState = {
      ...state,
      agentId: state.enrollmentId,
      instanceId: state.sandboxId,
    };
    return this.session(live, options.archiveLimits);
  }

  /** Delete the sandbox, then revoke its enrollment. A failure throws with
   * the enrollment still active, so the caller's retry (or the orphan sweep)
   * finishes it. Any other sandbox of the group is the orphan sweep's. */
  async delete(state: ComputeSessionState): Promise<void> {
    await deleteComputeBox(this.options.control, this.options.plane(), state);
  }

  async canPersistOwnedSessionState(): Promise<boolean> {
    return true;
  }

  async canReusePreservedOwnedSession(): Promise<boolean> {
    return false;
  }

  async serializeSessionState(state: ComputeSessionState): Promise<Record<string, unknown>> {
    return {
      stateVersion: COMPUTE_STATE_VERSION,
      sandboxId: state.sandboxId,
      enrollmentId: state.enrollmentId,
      workspaceId: state.workspaceId,
      accountId: state.accountId,
      sandboxGroupId: state.sandboxGroupId,
      requestId: state.requestId,
      image: state.image,
      manifest: serializeManifestRecord(state.manifest),
      environment: serializeRuntimeEnvironmentForPersistence(state.manifest, state.environment),
      workspacePersistence: "tar",
      workspaceReady: state.workspaceReady,
      ...(state.sandboxSize === "large" ? { sandboxSize: "large" } : {}),
      ...(state.sandboxSize === "large" && state.sandboxShape
        ? { sandboxShape: { ...state.sandboxShape } }
        : {}),
    };
  }

  async deserializeSessionState(value: Record<string, unknown>): Promise<ComputeSessionState> {
    if (value.stateVersion !== COMPUTE_STATE_VERSION) {
      throw new SandboxConfigError(
        "compute",
        `unsupported persisted compute state version: ${String(value.stateVersion)}`,
      );
    }
    const manifest = deserializeManifest(
      value.manifest && typeof value.manifest === "object" && !Array.isArray(value.manifest)
        ? (value.manifest as Record<string, unknown>)
        : undefined,
    );
    if (manifest.root !== COMPUTE_WORKSPACE_ROOT) {
      throw new SandboxConfigError(
        "compute",
        `persisted manifest root must be ${COMPUTE_WORKSPACE_ROOT}`,
      );
    }
    return {
      stateVersion: COMPUTE_STATE_VERSION,
      sandboxId: parseStateString(value.sandboxId, "sandboxId"),
      enrollmentId: parseStateString(value.enrollmentId, "enrollmentId"),
      workspaceId: parseStateString(value.workspaceId, "workspaceId"),
      accountId: parseStateString(value.accountId, "accountId"),
      sandboxGroupId: parseStateString(value.sandboxGroupId, "sandboxGroupId"),
      requestId: parseStateString(value.requestId, "requestId"),
      image: typeof value.image === "string" ? value.image : null,
      manifest,
      environment: await rehydratePersistedEnvironmentForRuntime(
        manifest,
        value.environment &&
          typeof value.environment === "object" &&
          !Array.isArray(value.environment)
          ? (value.environment as Record<string, string>)
          : undefined,
        this.options.environment,
      ),
      workspacePersistence: "tar",
      workspaceReady: value.workspaceReady === true,
      ...(value.sandboxSize === "large" ? { sandboxSize: "large" as const } : {}),
      ...(computeSandboxShapeOf(value) ? { sandboxShape: computeSandboxShapeOf(value)! } : {}),
    };
  }
}
