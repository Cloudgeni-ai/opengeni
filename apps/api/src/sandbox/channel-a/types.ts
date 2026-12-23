import type { Settings } from "@opengeni/config";
import type { AccessGrant, Session } from "@opengeni/contracts";
import type { BackgroundCommandWakeSignal, ChannelAMachineAuthority } from "@opengeni/core";
import type { Database, EnrollmentRecord, LeaseSnapshot } from "@opengeni/db";
import type { EventBus } from "@opengeni/events";
import type { Observability } from "@opengeni/observability";
import type {
  ChannelASession,
  ControllerRequestTracker,
  RoutingSandboxSession,
  SandboxChannelAService,
} from "@opengeni/runtime/sandbox";
import type { ObjectStorage } from "@opengeni/storage";

export type ChannelAServices = {
  db: Database;
  settings: Settings;
  bus: EventBus;
  /** Restores a parked sandbox's workspace archive when this operation starts it
   * again; required so no route can forget it. */
  objectStorage: ObjectStorage | null | undefined;
  observability?: Observability | undefined;
  /** Wakes a session waiting on a background command a request settles.
   * Absent: the periodic wake dispatcher delivers the committed wake. */
  wakeSessionWorkflow?: BackgroundCommandWakeSignal | null | undefined;
};

export type ChannelAOperation =
  | "fs.list"
  | "fs.list-batch"
  | "fs.read"
  | "artifact.publish"
  | "fs.write"
  | "fs.delete"
  | "fs.move"
  | "fs.mkdir"
  | "git.status"
  | "git.diff"
  | "git.read-batch"
  | "git.log"
  | "git.show"
  | "terminal.exec"
  | "terminal.pty.open"
  | "terminal.pty.write"
  | "terminal.pty.resize"
  | "terminal.pty.close"
  | "browser.create"
  | "browser.resume"
  | "browser.suspend"
  | "browser.end"
  | "browser.read"
  | "browser.action"
  | "browser.control"
  | "browser.download.save"
  | "browser.recording.save"
  | "browser.attach"
  /** The control plane renewing an agent-held browser's idle hold. It has no
   * request grant: it reaches the controller as the person who most recently
   * started a turn of the holding session, with that person's own machine
   * access, and only keeps what already runs (see `channelAMachineAuthority`). */
  | "browser.hold"
  | "computer.create"
  | "computer.end"
  | "computer.read"
  | "computer.action"
  | "computer.control"
  | "computer.attach";

export type ChannelAContext = {
  accountId: string;
  workspaceId: string;
  session: Session;
  // The principal that drives the op (for emit attribution + pty opened_by).
  subjectId: string;
  /** The authenticated route grant, when one drives the op. It resolves the
   *  session's Sandbox Environment for an agent attempt as its initiating human. */
  grant?: AccessGrant | undefined;
  /** Cancel lifecycle waiting when the originating HTTP request disconnects. */
  waitSignal?: AbortSignal | undefined;
  /** Bounded route identity for metrics and safe operator diagnostics. */
  operation?: ChannelAOperation | undefined;
  /** The callback is an interaction-controller read or an exactly-once action.
   * A controller transport failure may therefore rebuild the exact fenced
   * provider handle and replay the request. Tab/lifecycle mutations that lack
   * a controller operation id must never opt into this recovery. */
  retryControllerTransport?: boolean | undefined;
  /** Ephemeral browser callbacks must never replay after an ambiguous result. */
  allowOperationReplay?: boolean | undefined;
  /** Exact existing interaction provider; may not spawn/rotate on image drift. */
  retainedInstanceId?: string | undefined;
  /** The callback addresses the session's own managed group box (a browser or
   * desktop placed there), not its current route. A machine-home session then
   * reaches that box even while it routes to a Connected Machine, exactly as
   * it does when no machine is selected. */
  managedHome?: boolean | undefined;
  /** The callback addresses this exact Connected Machine (the one a browser or
   * Desktop was started on), not the session's current route. It is reached
   * with the caller's own access, and the session's moves do not affect it. */
  machineSandboxId?: string | undefined;
};

export type ChannelAOperationFailureReason =
  | "request_cancelled"
  | "provider_read_busy"
  | "provider_unavailable"
  | "operation_deadline"
  | "lifecycle_conflict"
  | "request_rejected"
  | "unexpected";

export type ChannelAOperationFailureDiagnostic = {
  reason: ChannelAOperationFailureReason;
  status: number;
  errorCode:
    | "sandbox_channel_a_cancelled"
    | "sandbox_channel_a_provider_busy"
    | "sandbox_channel_a_provider_unavailable"
    | "sandbox_channel_a_lifecycle_conflict"
    | "sandbox_channel_a_operation_deadline"
    | "sandbox_channel_a_operation_failed";
};

// The live op surface handed to a route's callback: the service + the live lease
// (for the pty exec-session epoch fence + revision seeding).
export type ChannelAHandle = {
  service: SandboxChannelAService;
  /** Connected Machine homes deliberately have no cloud lease. Durable PTYs
   * require a real home-provider lease and reject this null case. */
  lease: LeaseSnapshot | null;
  /** Exact placement-home session established under this request's lease or
   * Connected Machine fence. Unlike routingSession, this never follows a later
   * active-sandbox pointer and is safe for placement-bound controllers. */
  homeSession: ChannelASession;
  routingSession: RoutingSandboxSession;
  /** Whose access this request uses to reach a Connected Machine: the person
   * who started an agent's turn, or the calling person. Routes that look up
   * the routed machine again must use it rather than the raw caller grant. */
  machineAuthority: () => Promise<ChannelAMachineAuthority>;
  /** For a machine-home request, the Connected Machine and live runner this
   * request was pinned to under `machineAuthority`. The routing session fails
   * rather than follow a changed pointer, so a route that resolved this same
   * sandbox can use it instead of looking the machine up again. */
  pinnedMachine: {
    sandboxId: string;
    sandboxWorkspaceId: string;
    enrollment: EnrollmentRecord;
  } | null;
  requestId: string;
  /** Keep this request's hard deadline at least this far away, for a bounded
   * step with its own longer limit (a browser state transfer). Never shortens
   * it. */
  extendDeadline: (minimumRemainingMs: number) => void;
  /** Run one Browser or Computer controller request for this request: refused
   * once it is stopped, and counted as in flight so its holder stays while
   * the controller may still be acting; each dispatch it makes is rechecked. */
  trackControllerRequest: ControllerRequestTracker;
  /** Same budget and checkpoints, with machine attribution for this controller's errors. */
  trackMachineControllerRequest: ControllerRequestTracker;
};
