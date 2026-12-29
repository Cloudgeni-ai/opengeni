// apps/api/src/sandbox/fleet.ts — the FLEET service backing the fleet MCP tools
// (M7): list / attach / swap / run_on / provision over the heterogeneous fleet
// (the session's managed group box + the workspace's enrolled selfhosted machines).
//
// Each operation is workspace-scoped (the caller's grant) and, for the
// session-pointer mutations (attach/swap), session-scoped (the worker-signed
// sessionId claim). The swap is the epoch-fenced CAS `setActiveSandbox`: it bumps
// active_epoch + repoints active_sandbox_id, which the routing proxy reads on the
// NEXT tool call. Liveness for a selfhosted target is a real ControlRpc ping over
// the events bus (the subject IS the registry); a Modal box is "live" while its
// session group exists. `run_on` builds a one-off backend session and runs a
// single op WITHOUT touching the active pointer.

import type { VaultProviderRegistry } from "@opengeni/vaults";
import {
  environmentsEncryptionKeyBytes,
  resolveFirstPartyDelegationVerificationSecrets,
  type Settings,
} from "@opengeni/config";
import {
  agentCapabilityEnabled,
  type SandboxBackend,
  CONNECTED_COMMAND_CHILD_CLEANUP_NOTICE,
  isSecretReferenceError,
  machineAccessNeededMessage,
  machineTurnedOffMessage,
  type SecretResolver,
  VIRTUAL_WORKSPACE_ROOT,
} from "@opengeni/contracts";
import {
  authorizePersonalMachineForAttempt,
  computeHostHandingOff,
  getEnrollment,
  getSession,
  getLiveEnrollmentConnection,
  getSandbox,
  isPersonalMachineAccessRefusal,
  isPersonalMachineTurnedOffRefusal,
  listEnrollments,
  listSandboxes,
  meetingSummarySessionScope,
  nestedPostgresSqlState,
  readActiveSandbox,
  readLease,
  resolvePersonalMachineConnectionForAttempt,
  requireSession,
  setActiveSandbox,
  type ActiveSandboxSwapRefusal,
  type Database,
  type EnrollmentRecord,
  type SandboxRecord,
} from "@opengeni/db";
import type { EventBus } from "@opengeni/events";
import { HTTPException } from "hono/http-exception";
import { releaseAdmissionBlocksAfterAccessChange } from "../application/admission-release";
import {
  NatsControlRpc,
  NatsOpStreamTransport,
  credentialProfileNoteText,
  prepareSecretExec,
  resolveSecretLiteralText,
  runWithSecretCarry,
  SecretLeakGuard,
  secretLedgerKeyFor,
  type SecretLedgerKey,
  type SecretLeakGuardRunner,
  type SecretLedgerWriter,
  type CredentialEnvironment,
  type SecretExecCarry,
  selfhostedLiveness,
  SelfhostedSession,
  resolveConnectedMachineWorkspaceRoot,
  swapTargetEstablishability,
  withBoundedOutputText,
  type BackendUnresolvableCode,
  type ControlRpc,
  type NatsRequestConnection,
  type SelfhostedRelayConfig,
  type SelfhostedOpStreamDeps,
  type SelfhostedOperationAdmission,
  type SelfhostedOperationResourcePolicy,
  type SelfhostedSessionDeps,
} from "@opengeni/runtime/sandbox";
import { MCP_MAX_RESPONSE_BYTES } from "@opengeni/runtime/mcp-network";
import {
  RUN_ON_KEEP_OUTPUT_UNITS,
  RUN_ON_SHOWN_OUTPUT_TOKENS,
  runOnFileTooLarge,
} from "./run-on-output";
import { directRequestAbandonCommand, relayConfigFromSettings } from "./routing";
import { agentBackgroundCommandDeps } from "./agent-background-commands";
import { createSecretResolver } from "../domain/vaults/secret-resolver";
import { managedSessionGroupBackend, sessionGroupMachinePresentation } from "./runtime-settings";
import { errorMessage } from "@opengeni/contracts/values";

export type FleetServices = {
  db: Database;
  settings: Settings;
  bus?: EventBus;
  /** API-direct readiness owner for the session's home group. Production wires
   * this to the same viewer/provider verification + rematerialization path; core
   * tests may omit it when exercising pointer mechanics only. */
  ensureSessionGroupReady?: (ctx: FleetContext) => Promise<FleetReadinessHold>;
  /** Deliver wakes now when a move lets a waiting saved message start. */
  requestSessionWorkflowWakeDispatch?: () => Promise<void>;
};

export type FleetReadinessHold = {
  /** Release target liveness only after route publication settles. */
  release: () => Promise<void>;
};

export type FleetContext = {
  accountId: string;
  workspaceId: string;
  subjectId?: string;
  /** Only an explicit human move request may consent for the running turn. */
  consentToCurrentTurn?: boolean;
  /** Exact live attempt for command custody, independent of personal-machine
   * access authority or whether a human initiated this turn. */
  commandAttempt?: { turnId: string; attemptId: string; executionGeneration: number };
  attemptAuthority?: {
    turnId: string;
    attemptId: string;
    executionGeneration: number;
    initiatingHumanSubjectId: string;
  };
  /** The calling session (the pointer the attach/swap mutates + whose group box
   *  is the default fleet member). */
  sessionId: string;
  /** The session's durable home-compute policy. */
  sessionBackend: SandboxBackend;
  /** The session's own group sandbox id (the lease group). */
  sessionGroupId: string;
};

/**
 * Build a session-scoped {@link FleetContext}: load the session (workspace-
 * scoped) and project its group backend/id. A backend:none session has no home
 * box, but it may still discover, run on, and attach an owned Connected Machine.
 * Shared
 * by the worker-signed MCP fleet tools and the user-authenticated swap REST
 * route so both resolve the SAME context (no drift). The `accountId`/`workspaceId`/
 * `sessionId` come from the trusted grant/route; the backend + group id come from
 * the session row.
 */
export async function buildFleetContextForSession(
  deps: { db: Database },
  ctx: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    subjectId?: string;
    attemptAuthority?: FleetContext["attemptAuthority"];
    commandAttempt?: FleetContext["commandAttempt"];
  },
): Promise<FleetContext> {
  const session = await requireSession(deps.db, ctx.workspaceId, ctx.sessionId);
  return {
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    ...(ctx.subjectId ? { subjectId: ctx.subjectId } : {}),
    ...(ctx.attemptAuthority ? { attemptAuthority: ctx.attemptAuthority } : {}),
    ...(ctx.commandAttempt ? { commandAttempt: ctx.commandAttempt } : {}),
    sessionId: ctx.sessionId,
    sessionBackend: session.sandboxBackend,
    sessionGroupId: session.sandboxGroupId,
  };
}

/** The dominant liveness of a fleet member, surfaced to the dock + the agent. */
export type FleetLiveness = "online" | "reconnecting" | "offline";
export type FleetOperationAvailability = "ready" | "wakeable" | "recovering" | "unavailable";

/**
 * A fleet member as the agent + the dock see it (the M8b/M9 UI seam — the
 * `sandboxes_list` response entry the dock renders). STABLE shape: the dock keys
 * on `id`, renders `name`/`kind`/`liveness`, and marks `active`. The session's own
 * managed group box is a synthetic entry with `id: groupId`, its actual
 * provisioned backend kind, and a null `enrollmentId`; an enrolled machine
 * carries its sandbox + enrollment ids.
 */
export type FleetSandboxEntry = {
  /** The sandbox id used as the attach/swap/run_on `target`. For the session's
   *  own group box this is the group id (a null active pointer == this box). */
  id: string;
  kind: Exclude<SandboxBackend, "none">;
  name: string;
  liveness: FleetLiveness;
  /** True for the session's currently-active sandbox (the routing target). */
  active: boolean;
  /** True for the session's own group box (the default/home sandbox). */
  isSessionGroup: boolean;
  enrollmentId: string | null;
  /** Whether this target can be attached/swapped to right now (live + addressable). */
  attachable: boolean;
  /** Whether an ordinary shell/files operation can use this target. This is
   * deliberately separate from `attachable`: an idle managed home sandbox can
   * be wakeable even while its holderless lease is cold/draining and therefore
   * not an already-live swap target. */
  operationAvailability: FleetOperationAvailability;
  /** Compute only, and only while it holds: its host is handing it off to
   * another host, so it cannot start commands for a short while
   * (`operationAvailability` is then `recovering`). */
  hostBusy?: "handing_off";
  /** Selfhosted only: whether whole-machine + screen-control consent is acked. */
  consented?: boolean;
  /** Selfhosted only: whether a display (real/Xvfb) is present. */
  hasDisplay?: boolean;
  lastSeenAt?: string | null;
  /** Latest retained update proof; no command text or page contents. */
  agentVersion?: string | null;
  agentUpdate?: {
    status: string;
    targetVersion: string;
    errorCode: string | null;
    requestedAt: string;
    updatedAt: string;
    waitingForMs: number | null;
    blockers: Array<{ kind: string; count: number }>;
  } | null;
  /** Orthogonal truth dimensions. `liveness` is only their conservative UI
   * projection and is never evidence for a specific dimension. */
  providerStatus: "not_created" | "creating" | "exists" | "missing" | "unknown";
  leaseLiveness: "cold" | "warming" | "warm" | "draining" | null;
  routeStatus: "attached" | "detached";
  archiveStatus: "none" | "available" | "unverified" | "invalid";
  restoreStatus:
    | "not_required"
    | "pending"
    | "restoring"
    | "verifying"
    | "ready"
    | "degraded"
    | "unrecoverable";
  workspaceStatus: "unknown" | "not_ready" | "ready" | "degraded" | "unrecoverable";
  leaseEpoch: number | null;
  routeEpoch: number;
  /** Numeric/boolean persistence truth only. Archive locations, content hashes,
   * provider identities, and storage handles are intentionally not projected. */
  workspaceGeneration: number | null;
  archiveGeneration: number | null;
  archiveComplete: boolean;
};

/** Public update projection omits connection credentials and authority coordinates. */
export function fleetAgentProgress(
  enrollment: Pick<EnrollmentRecord, "agentVersion" | "agentUpdate">,
  now = Date.now(),
): Pick<FleetSandboxEntry, "agentVersion" | "agentUpdate"> {
  const update = enrollment.agentUpdate;
  return {
    agentVersion: enrollment.agentVersion,
    agentUpdate: update
      ? {
          status: update.status,
          targetVersion: update.targetVersion,
          errorCode: update.errorCode,
          requestedAt: update.requestedAt,
          updatedAt: update.updatedAt,
          waitingForMs:
            update.status === "waiting_for_idle"
              ? Math.max(0, now - Date.parse(update.requestedAt))
              : null,
          blockers: update.blockers ?? [],
        }
      : null,
  };
}

export type FleetListResult = {
  /** The session's currently-active sandbox id, or null == the group box. */
  activeSandboxId: string | null;
  activeEpoch: number;
  sandboxes: FleetSandboxEntry[];
};

/** A swap/attach outcome the tool returns. On a rejection, `code` carries the
 *  typed reason (issue #341 typed diagnostics) alongside the human `reason`. */
export type FleetSwapResult = {
  swapped: boolean;
  activeSandboxId: string | null;
  activeEpoch: number;
  /**
   * The workspace root commands and file tools use after a successful swap.
   * The model's filesystem layout block changes only at the next turn, so a
   * swap within a turn tells it the new root here.
   */
  workspaceRoot?: string;
  reason?: string;
  code?:
    | BackendUnresolvableCode
    | "invalid_working_directory"
    | "concurrent_swap"
    | PersonalMachineRefusalCode
    | "recovery_in_progress"
    | "recovery_degraded"
    | "recovery_unrecoverable";
};

/** The typed code and plain reason for a swap the pointer write refused. */
function swapRefusal(refusal: ActiveSandboxSwapRefusal): {
  code: NonNullable<FleetSwapResult["code"]>;
  reason: string;
} {
  switch (refusal) {
    case "not_permitted":
      return {
        code: "personal_machine_not_permitted",
        reason: "This machine is not available to this chat.",
      };
    case "target_unavailable":
      return {
        code: "stale_pointer",
        reason: "This machine is no longer connected to the workspace.",
      };
    case "chat_unavailable":
      return { code: "stale_pointer", reason: "This chat no longer exists." };
    case "epoch_changed":
      return {
        code: "concurrent_swap",
        reason: "The chat was moved by another request at the same time. Try again.",
      };
  }
}

export type PersonalMachineRefusalCode =
  | "personal_machine_permission_required"
  | "personal_machine_not_permitted"
  | "machine_access_required";

const ASK_TO_ALLOW_MACHINE =
  "To ask them, call capability_authorization_request once with capabilityId api:connected-machine: the card it posts lets them allow it, so do not describe buttons or steps.";

/**
 * Plain refusal for a personal ("Only me") Connected Machine that the database
 * admission (`authorize_session_attempt_personal_machine`) turned down. The
 * function raises SQLSTATE 42501 for policy refusals and P0002 when a required
 * owner, authority or enrollment row is not current. The check right before
 * the machine is used (`assert_session_attempt_personal_machine`) can still
 * find this turn's approval used up, revoked or expired; that is
 * `machine_access_required`, named after the machine when known. When the
 * machine is turned off in this workspace, either says so. Anything else
 * is a real failure and stays an error. The raw database error is never shown.
 */
export function personalMachineRefusal(
  error: unknown,
  machineName?: string | null,
): { code: PersonalMachineRefusalCode; reason: string } | null {
  const admission = personalMachineAdmissionRefusal(error);
  const turnedOff = isPersonalMachineTurnedOffRefusal(error);
  // Admission's "requires explicit grant" has its own setup card. Otherwise the
  // exact pre-use refusal wins, even when one statement ran both checks.
  if (admission?.code === "personal_machine_permission_required") {
    return turnedOff
      ? {
          code: admission.code,
          reason: `${machineTurnedOffMessage(machineName)} ${ASK_TO_ALLOW_MACHINE}`,
        }
      : admission;
  }
  if (!isPersonalMachineAccessRefusal(error)) return admission;
  if (turnedOff) {
    return {
      code: "machine_access_required",
      reason:
        `${machineTurnedOffMessage(machineName)} ` +
        "Trying again won't help during this turn. Keep working where you are, and tell the person.",
    };
  }
  return {
    code: "machine_access_required",
    reason:
      `${machineAccessNeededMessage(machineName)} ` +
      "This turn's approval for it ended, or the turn lost access to it another way, so trying again won't help during this turn. Keep working where you are, and tell the person that the machine's owner can allow it for this chat.",
  };
}

function personalMachineAdmissionRefusal(
  error: unknown,
): { code: PersonalMachineRefusalCode; reason: string } | null {
  const sqlState = nestedPostgresSqlState(error);
  if (sqlState !== "42501" && sqlState !== "P0002") return null;
  const messages: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    messages.push(current.message);
    current = current.cause;
  }
  const text = messages.join("\n");
  if (!text.includes("authorize_session_attempt_personal_machine")) return null;
  if (sqlState === "42501" && text.includes("requires explicit grant")) {
    return {
      code: "personal_machine_permission_required",
      reason:
        "This is a personal (Only me) machine, and its owner has not turned it on for agents in this workspace. " +
        ASK_TO_ALLOW_MACHINE,
    };
  }
  if (
    text.includes("only the personal machine owner may use it") ||
    text.includes("not the frozen initiating human")
  ) {
    return {
      code: "personal_machine_not_permitted",
      reason:
        "This is a personal (Only me) machine. Only its owner can use it, in turns the owner started.",
    };
  }
  if (text.includes("lacks target workspace access")) {
    return {
      code: "personal_machine_not_permitted",
      reason:
        "This is a personal (Only me) machine, and its owner does not have access to this workspace.",
    };
  }
  if (text.includes("requires exact current attempt authority")) {
    return {
      code: "personal_machine_not_permitted",
      reason:
        "This turn is no longer the chat's current turn, so it cannot use the personal machine.",
    };
  }
  if (sqlState === "P0002") {
    return {
      code: "personal_machine_not_permitted",
      reason:
        "This personal machine's connection or its owner's access is no longer current. The owner can reconnect it.",
    };
  }
  return {
    code: "personal_machine_not_permitted",
    reason: "This personal (Only me) machine cannot be used from this chat.",
  };
}

const PROBE_TIMEOUT_MS = 5_000;

function controlRpc(bus: EventBus | undefined): ControlRpc {
  return new NatsControlRpc(async (): Promise<NatsRequestConnection | null> => {
    if (!bus) {
      return null;
    }
    return bus.getRequestConnection();
  });
}

/** Probe an enrolled machine's liveness: a real ControlRpc ping (the subject IS
 *  the registry), mapped through `selfhostedLiveness` (the enrollment row's
 *  status/consent/display + lastSeenAt disambiguate a probe-miss into
 *  reconnecting vs offline). A revoked/never-seen enrollment is offline without a
 *  probe. */
async function probeEnrollment(
  services: FleetServices,
  workspaceId: string,
  enrollment: EnrollmentRecord,
  liveConnection: EnrollmentRecord | null = enrollment,
): Promise<{
  liveness: FleetLiveness;
  consented: boolean;
  hasDisplay: boolean;
}> {
  const { settings, bus } = services;
  let probeResponded = false;
  if (liveConnection?.connectionInstanceId) {
    const session = new SelfhostedSession({
      workspaceId,
      agentId: enrollment.id,
      connectionInstanceId: liveConnection.connectionInstanceId,
      // Ping does not touch the filesystem. Use the reported root when present;
      // older agents can still answer liveness before they reconnect and report it.
      workspaceRoot: enrollment.workspaceRoot ?? "/",
      controlRpc: controlRpc(bus),
      relay: relayConfigFromSettings(settings),
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    try {
      probeResponded = await session.ping();
    } catch {
      probeResponded = false;
    }
  }
  const state = selfhostedLiveness({
    enrollment: {
      status: enrollment.status,
      exposure: enrollment.exposure,
      allowScreenControl: enrollment.allowScreenControl,
      hasDisplay: enrollment.hasDisplay,
      lastSeenAt: enrollment.lastSeenAt,
      wentOfflineAt: enrollment.wentOfflineAt,
      wentOfflineReason: enrollment.wentOfflineReason,
    },
    probeResponded,
  });
  return {
    liveness: state.state,
    consented: state.consented,
    hasDisplay: state.hasDisplay,
  };
}

/**
 * List the fleet: the session's own group box when it has one (a synthetic
 * entry) + the workspace's first-class selfhosted sandboxes (each probed for
 * liveness), each with an `active` marker derived from the session's active
 * pointer. A backend:none session and a machine-home session on a deployment
 * without a managed provider have no synthetic group entry; a null pointer then
 * means no compute is attached.
 */
export async function listFleet(
  services: FleetServices,
  ctx: FleetContext,
): Promise<FleetListResult> {
  const { db } = services;
  const resourceAccess = ctx.subjectId
    ? {
        accountId: ctx.accountId,
        workspaceId: ctx.workspaceId,
        subjectId: ctx.subjectId,
      }
    : ctx.workspaceId;
  const pointer = (await readActiveSandbox(db, ctx.workspaceId, ctx.sessionId)) ?? {
    activeSandboxId: null,
    activeEpoch: 0,
  };

  const entries: FleetSandboxEntry[] = [];
  const groupBackend = managedSessionGroupBackend(
    services.settings.sandboxBackend,
    ctx.sessionBackend,
  );

  if (groupBackend) {
    // The session's own group box (the default/home sandbox; null active pointer ==
    // this box). A session/group row is not provider existence. Online requires a
    // warm lease, observed provider existence, and verified workspace readiness.
    const groupActive = pointer.activeSandboxId === null;
    const groupLease = await readLease(db, ctx.workspaceId, ctx.sessionGroupId);
    // A warm lease is no proof it can start commands: a host handing it off
    // refuses to wake it for a while.
    const groupHandingOff = computeHostHandingOff(groupLease);
    const groupOnline = Boolean(
      groupLease?.liveness === "warm" &&
      groupLease.recovery.provider.status === "exists" &&
      groupLease.recovery.workspace.status === "ready" &&
      !groupHandingOff,
    );
    const groupRecovering = Boolean(
      groupLease &&
      (groupHandingOff ||
        groupLease.liveness === "warming" ||
        groupLease.recovery.restore.status === "pending" ||
        groupLease.recovery.restore.status === "restoring" ||
        groupLease.recovery.restore.status === "verifying"),
    );
    const groupRecoveryUnavailable = Boolean(
      groupLease &&
      (groupLease.recovery.restore.status === "degraded" ||
        groupLease.recovery.restore.status === "unrecoverable" ||
        groupLease.recovery.workspace.status === "degraded" ||
        groupLease.recovery.workspace.status === "unrecoverable"),
    );
    const groupOperationAvailability: FleetOperationAvailability = groupOnline
      ? "ready"
      : groupRecoveryUnavailable
        ? "unavailable"
        : groupRecovering
          ? "recovering"
          : "wakeable";
    const presentation = sessionGroupMachinePresentation(groupBackend);
    entries.push({
      id: ctx.sessionGroupId,
      kind: presentation.kind,
      name: presentation.name,
      liveness: groupOnline ? "online" : groupRecovering ? "reconnecting" : "offline",
      active: groupActive,
      isSessionGroup: true,
      enrollmentId: null,
      attachable: groupOnline,
      operationAvailability: groupOperationAvailability,
      ...(groupHandingOff ? { hostBusy: "handing_off" as const } : {}),
      providerStatus: groupLease?.recovery.provider.status ?? "not_created",
      leaseLiveness: groupLease?.liveness ?? null,
      routeStatus: groupActive ? "attached" : "detached",
      archiveStatus: groupLease?.recovery.archive.status ?? "none",
      restoreStatus: groupLease?.recovery.restore.status ?? "not_required",
      workspaceStatus: groupLease?.recovery.workspace.status ?? "unknown",
      leaseEpoch: groupLease?.leaseEpoch ?? null,
      routeEpoch: pointer.activeEpoch,
      workspaceGeneration: groupLease?.workspaceGeneration ?? null,
      archiveGeneration: groupLease?.archiveGeneration ?? null,
      archiveComplete: groupLease?.archiveComplete ?? false,
    });
  }

  // The workspace's first-class selfhosted sandboxes (enrolled machines). Probe
  // each for liveness; a missing enrollment is offline.
  const legacySandboxes = await listSandboxes(db, ctx.workspaceId);
  const enrollments = await listEnrollments(
    db,
    ctx.subjectId
      ? {
          accountId: ctx.accountId,
          workspaceId: ctx.workspaceId,
          subjectId: ctx.subjectId,
        }
      : ctx.workspaceId,
    { status: "active" },
  );
  const enrollmentById = new Map(enrollments.map((enrollment) => [enrollment.id, enrollment]));
  const scopedSandboxes: SandboxRecord[] = enrollments.flatMap((enrollment) =>
    enrollment.sandboxId
      ? [
          {
            id: enrollment.sandboxId,
            accountId: enrollment.accountId,
            workspaceId: enrollment.workspaceId,
            kind: "selfhosted" as const,
            name: enrollment.sandboxName ?? `${enrollment.os} machine`,
            enrollmentId: enrollment.id,
            createdAt: enrollment.createdAt,
            updatedAt: enrollment.updatedAt,
          },
        ]
      : [],
  );
  const sandboxes = [
    ...legacySandboxes.filter(
      (sandbox) => !scopedSandboxes.some((scoped) => scoped.id === sandbox.id),
    ),
    ...scopedSandboxes,
  ];
  // One running agent can serve several enrollments of the same computer, for
  // example its owner's personal (Only me) enrollment and the same computer
  // shared with this workspace. They share the agent's live connection
  // instance. They are one computer, so they are listed once.
  const machines = new Map<string, { index: number; shared: boolean }>();
  for (const sandbox of sandboxes) {
    if (sandbox.kind !== "selfhosted" || !sandbox.enrollmentId) {
      continue;
    }
    const enrollment =
      enrollmentById.get(sandbox.enrollmentId) ??
      (await getEnrollment(db, resourceAccess, sandbox.enrollmentId));
    if (!enrollment || enrollment.status !== "active") {
      // Revoked enrollments remain durable audit/history records, but they are
      // intentionally absent from the normal attach/run picker.
      continue;
    }
    const liveConnection = await getLiveEnrollmentConnection(
      db,
      resourceAccess,
      sandbox.enrollmentId,
    );
    const probe = enrollment
      ? await probeEnrollment(services, sandbox.workspaceId, enrollment, liveConnection)
      : {
          liveness: "offline" as FleetLiveness,
          consented: false,
          hasDisplay: false,
        };
    const entry: FleetSandboxEntry = {
      id: sandbox.id,
      kind: "selfhosted",
      name: sandbox.name,
      liveness: probe.liveness,
      active: pointer.activeSandboxId === sandbox.id,
      isSessionGroup: false,
      enrollmentId: sandbox.enrollmentId,
      attachable: probe.liveness === "online",
      operationAvailability:
        probe.liveness === "online"
          ? "ready"
          : probe.liveness === "reconnecting"
            ? "recovering"
            : "unavailable",
      consented: probe.consented,
      hasDisplay: probe.hasDisplay,
      lastSeenAt: enrollment?.lastSeenAt ?? null,
      ...fleetAgentProgress(enrollment),
      providerStatus:
        probe.liveness === "online"
          ? "exists"
          : probe.liveness === "reconnecting"
            ? "unknown"
            : "missing",
      leaseLiveness: null,
      routeStatus: pointer.activeSandboxId === sandbox.id ? "attached" : "detached",
      archiveStatus: "none",
      restoreStatus: "not_required",
      workspaceStatus: probe.liveness === "online" ? "ready" : "not_ready",
      leaseEpoch: null,
      routeEpoch: pointer.activeEpoch,
      workspaceGeneration: null,
      archiveGeneration: null,
      archiveComplete: false,
    };
    const shared = enrollment.scope !== "user";
    const instance = liveConnection?.connectionInstanceId ?? null;
    const twin = instance ? machines.get(instance) : undefined;
    if (!instance || !twin) {
      if (instance) machines.set(instance, { index: entries.length, shared });
      entries.push(entry);
      continue;
    }
    // Keep the entry the chat is already on; otherwise the shared enrollment,
    // which the chat can use without its owner allowing each chat.
    const kept = entries[twin.index]!;
    if (kept.active || (!entry.active && (twin.shared || !shared))) continue;
    entries[twin.index] = entry;
    machines.set(instance, { index: twin.index, shared });
  }

  return {
    activeSandboxId: pointer.activeSandboxId,
    activeEpoch: pointer.activeEpoch,
    sandboxes: entries,
  };
}

/**
 * What an agent reading `sandboxes_list` should know about the person's
 * computers at that moment. It travels in the tool result, where it never
 * changes text an earlier request already sent.
 */
export function fleetAgentNotice(fleet: FleetListResult): string {
  const computers = fleet.sandboxes.filter((entry) => !entry.isSessionGroup);
  const offline = computers.filter((entry) => entry.liveness !== "online");
  const offer =
    "before answering, call capability_authorization_request once with capabilityId api:connected-machine so they can connect it. They then see what to do, so do not describe buttons, commands or install steps.";
  const unlisted = `If the computer the person means is not in this list, it is not connected: ${offer}`;
  if (computers.length === 0) return `None of the person's computers is connected. ${unlisted}`;
  // A listed personal computer may still need its owner's permission for this
  // chat. Trying it is the way to ask: that refusal shows the owner a card.
  const allow =
    "A listed computer may still need its owner to allow this chat: just use it, and if it is not allowed yet, the chat shows the owner a card to allow it.";
  if (offline.length === 0) return `${unlisted} ${allow}`;
  const names = offline.map((entry) => entry.name).join(", ");
  return `${names} ${offline.length === 1 ? "is" : "are"} not online and cannot be used until ${offline.length === 1 ? "it reconnects" : "they reconnect"}. If the person needs ${offline.length === 1 ? "it" : "one of them"} or a computer not in this list, ${offer} ${allow}`;
}

type FleetResourceContext = Pick<FleetContext, "accountId" | "workspaceId" | "subjectId">;

type ResolvedNamedSandboxTarget =
  | { ok: true; targetSandboxId: string; workspaceRoot?: string; name?: string }
  | {
      ok: false;
      reason: string;
      code: BackendUnresolvableCode;
      /** The machine's name, when it is a known Connected Machine that is not connected. */
      offlineMachineName?: string;
    };

/** Resolve one named sandbox, independent of any existing session pointer. */
async function resolveNamedSandboxTarget(
  services: FleetServices,
  ctx: FleetResourceContext,
  target: string,
): Promise<ResolvedNamedSandboxTarget> {
  const sandbox = await getSandbox(
    services.db,
    ctx.subjectId
      ? {
          accountId: ctx.accountId,
          workspaceId: ctx.workspaceId,
          subjectId: ctx.subjectId,
        }
      : ctx.workspaceId,
    target,
  );
  if (!sandbox) {
    return {
      ok: false,
      reason: `sandbox ${target} not found in this workspace`,
      code: "stale_pointer",
    };
  }
  // ESTABLISHER-CAPABILITY GATE (issue #341 invariant A): a target must be
  // establishable by a turn's routing context BEFORE the epoch-fenced CAS commits
  // the pointer, or a "successful" swap strands every following op on a backend no
  // turn can resume. `swapTargetEstablishability` is the SAME predicate the turn
  // resolver consults, so admission and establishment never disagree. Any sandbox
  // reaching here is NOT the session's own group box (handled above), so a Modal
  // sibling is rejected pre-commit rather than admitted-then-stranded.
  const establishable = swapTargetEstablishability({
    kind: sandbox.kind,
    isSessionGroup: false,
  });
  if (!establishable.ok) {
    return {
      ok: false,
      reason: establishable.reason,
      code: establishable.code,
    };
  }
  let targetWorkspaceRoot: string | undefined;
  if (sandbox.kind === "selfhosted") {
    if (!sandbox.enrollmentId) {
      return {
        ok: false,
        reason: `selfhosted sandbox ${target} has no enrollment`,
        code: "offline_enrollment",
      };
    }
    const enrollmentAccess = ctx.subjectId
      ? {
          accountId: ctx.accountId,
          workspaceId: ctx.workspaceId,
          subjectId: ctx.subjectId,
        }
      : sandbox.workspaceId;
    const enrollment = await getLiveEnrollmentConnection(
      services.db,
      enrollmentAccess,
      sandbox.enrollmentId,
    );
    if (!enrollment) {
      // No live connection: either the machine is still enrolled and merely
      // not connected right now (asleep, shut down, network gone), or its
      // enrollment is gone. Only the second is "not found".
      const known = await getEnrollment(services.db, enrollmentAccess, sandbox.enrollmentId);
      if (known?.status === "active") {
        return {
          ok: false,
          reason: `Connected Machine "${sandbox.name}" (sandbox ${target}) is offline; it can be used again once it reconnects`,
          code: "offline_enrollment",
          offlineMachineName: sandbox.name,
        };
      }
      return {
        ok: false,
        reason: `enrollment for sandbox ${target} not found`,
        code: "stale_pointer",
      };
    }
    if (!enrollment.workspaceRoot) {
      return {
        ok: false,
        reason: `sandbox ${target} has not reported an absolute workspace root; reconnect it with a current agent`,
        code: "workspace_root_unavailable",
      };
    }
    targetWorkspaceRoot = enrollment.workspaceRoot;
    const probe = await probeEnrollment(services, sandbox.workspaceId, enrollment, enrollment);
    if (probe.liveness !== "online") {
      return {
        ok: false,
        reason: `sandbox ${target} is ${probe.liveness}; cannot attach to a non-online machine`,
        code: "offline_enrollment",
        offlineMachineName: sandbox.name,
      };
    }
  }
  return {
    ok: true,
    targetSandboxId: sandbox.id,
    name: sandbox.name,
    ...(targetWorkspaceRoot ? { workspaceRoot: targetWorkspaceRoot } : {}),
  };
}

export type CreateTimeSandboxTargetPreflight =
  | { ok: true; targetSandboxId: string; workingDir: string | null }
  | {
      ok: false;
      reason: string;
      code: BackendUnresolvableCode | "invalid_working_directory";
      /** Set when the target is a known Connected Machine that is not connected. */
      offlineMachineName?: string;
    };

/**
 * Validate a named create-time machine target before any session row exists.
 * The caller still commits the pointer with `setActiveSandbox` inside the
 * session-create transaction, which rechecks durable ownership/enrollment
 * authority and closes the remove/revoke race without holding database locks
 * across the liveness probe.
 */
export async function preflightCreateTimeSandboxTarget(
  services: FleetServices,
  ctx: FleetResourceContext,
  target: string,
  workingDir: string | null,
): Promise<CreateTimeSandboxTargetPreflight> {
  const resolved = await resolveNamedSandboxTarget(services, ctx, target);
  if (!resolved.ok) return resolved;
  if (!resolved.workspaceRoot) {
    return {
      ok: true,
      targetSandboxId: resolved.targetSandboxId,
      workingDir,
    };
  }
  try {
    return {
      ok: true,
      targetSandboxId: resolved.targetSandboxId,
      workingDir:
        resolveConnectedMachineWorkspaceRoot(resolved.workspaceRoot, workingDir) ??
        resolved.workspaceRoot,
    };
  } catch (error) {
    return {
      ok: false,
      reason: errorMessage(error),
      code: "invalid_working_directory",
    };
  }
}

/** Resolve a swap target id → the value `setActiveSandbox` writes. The session's
 *  own group id maps to NULL (the default pointer); a first-class sandbox id is
 *  validated (workspace ownership + liveness) and written verbatim. */
async function resolveTarget(
  services: FleetServices,
  ctx: FleetContext,
  target: string,
): Promise<
  | { ok: true; targetSandboxId: string | null; workspaceRoot?: string; name?: string }
  | { ok: false; reason: string; code: BackendUnresolvableCode }
> {
  // The session's own group box → the default pointer (null).
  if (target === ctx.sessionGroupId || target === "session" || target === "default") {
    if (!managedSessionGroupBackend(services.settings.sandboxBackend, ctx.sessionBackend)) {
      return {
        ok: false,
        reason:
          // Staying on the current machine is a fine end state, so say so
          // instead of naming a sandbox that does not exist.
          (ctx.sessionBackend === "none"
            ? "This session has no managed sandbox of its own, so there is nothing to swap back to."
            : "This deployment has no managed session sandbox, so there is nothing to swap back to.") +
          " Keep working on the current machine, or swap to another machine's sandboxes_list id.",
        code: "unsupported_backend_context",
      };
    }
    return { ok: true, targetSandboxId: null };
  }
  return await resolveNamedSandboxTarget(services, ctx, target);
}

/**
 * THE SWAP (and attach — identical mechanic). Validate the target's ownership +
 * liveness, then repoint the session via the epoch-fenced CAS `setActiveSandbox`:
 * read the current epoch, then CAS on it. A concurrent double-swap lets exactly
 * one win; the loser re-reads + may retry. The bumped epoch fences any in-flight
 * op cached against the old pointer, which then retries against the new active
 * sandbox (the routing proxy's fenced-retry role).
 */
export async function swapActiveSandbox(
  services: FleetServices,
  ctx: FleetContext,
  target: string,
  // The session's working directory to seed alongside the pointer (create-time
  // machine targeting). OMITTED ⇒ the column is left unchanged (a live swap/attach
  // never touches it); threaded straight into the epoch-fenced setActiveSandbox CAS.
  workingDir?: string | null,
): Promise<FleetSwapResult> {
  // A built-in meeting-summary chat never gets a machine (docs/recordings.md,
  // "Built-in summary"); the database refuses the same change.
  if (
    await meetingSummarySessionScope(services.db, {
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
    })
  ) {
    throw new HTTPException(409, { message: "A meeting notes chat keeps only its meeting tools." });
  }
  const resolved = await resolveTarget(services, ctx, target);
  if (!resolved.ok) {
    const pointer = (await readActiveSandbox(services.db, ctx.workspaceId, ctx.sessionId)) ?? {
      activeSandboxId: null,
      activeEpoch: 0,
    };
    // Fail BEFORE the CAS: the pointer + epoch are read back unchanged and echoed,
    // so an unestablishable target never mutates the session's routing state.
    return {
      swapped: false,
      activeSandboxId: pointer.activeSandboxId,
      activeEpoch: pointer.activeEpoch,
      reason: resolved.reason,
      code: resolved.code,
    };
  }

  let readinessHold: FleetReadinessHold | undefined;
  if (resolved.targetSandboxId === null && services.ensureSessionGroupReady) {
    try {
      readinessHold = await services.ensureSessionGroupReady(ctx);
    } catch (error) {
      // An explicit refusal (e.g. the session's Sandbox Environment is not
      // available to this caller) is not a recovery state; surface it as is.
      if (error instanceof HTTPException && error.status === 403) throw error;
      const lease = await readLease(services.db, ctx.workspaceId, ctx.sessionGroupId);
      const restore = lease?.recovery.restore.status;
      const code =
        restore === "degraded"
          ? ("recovery_degraded" as const)
          : restore === "unrecoverable"
            ? ("recovery_unrecoverable" as const)
            : ("recovery_in_progress" as const);
      const pointer = (await readActiveSandbox(services.db, ctx.workspaceId, ctx.sessionId)) ?? {
        activeSandboxId: null,
        activeEpoch: 0,
        workingDir: null,
      };
      return {
        swapped: false,
        activeSandboxId: pointer.activeSandboxId,
        activeEpoch: pointer.activeEpoch,
        reason:
          error instanceof Error
            ? error.message
            : "session sandbox did not reach verified readiness",
        code,
      };
    }
  }

  try {
    // Read the current epoch, then CAS on it (the fence). One retry on a lost race
    // (a concurrent swap bumped the epoch between read and write).
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const pointer = (await readActiveSandbox(services.db, ctx.workspaceId, ctx.sessionId)) ?? {
        activeSandboxId: null,
        activeEpoch: 0,
        workingDir: null,
      };
      let effectiveWorkingDir = workingDir;
      if (resolved.workspaceRoot) {
        try {
          effectiveWorkingDir = resolveConnectedMachineWorkspaceRoot(
            resolved.workspaceRoot,
            workingDir === undefined && pointer.activeSandboxId === resolved.targetSandboxId
              ? pointer.workingDir
              : workingDir,
          );
        } catch (error) {
          return {
            swapped: false,
            activeSandboxId: pointer.activeSandboxId,
            activeEpoch: pointer.activeEpoch,
            reason: errorMessage(error),
            code: "invalid_working_directory",
          };
        }
      }
      // Even a same-target attach advances active_epoch. It is a repair/fence
      // request, not a no-op acknowledgment: any cached stale route is invalidated
      // only after target readiness has been proved above.
      let result: Awaited<ReturnType<typeof setActiveSandbox>>;
      try {
        result = await setActiveSandbox(services.db, {
          accountId: ctx.accountId,
          workspaceId: ctx.workspaceId,
          sessionId: ctx.sessionId,
          targetSandboxId: resolved.targetSandboxId,
          expectedEpoch: pointer.activeEpoch,
          consentToCurrentTurn: ctx.consentToCurrentTurn === true,
          ...(ctx.subjectId ? { subjectId: ctx.subjectId } : {}),
          ...(ctx.attemptAuthority ? { personalMachineAttempt: ctx.attemptAuthority } : {}),
          ...(resolved.workspaceRoot !== undefined
            ? { workingDir: effectiveWorkingDir ?? resolved.workspaceRoot }
            : workingDir !== undefined
              ? { workingDir }
              : {}),
        });
      } catch (error) {
        // The admission refusal rolled the whole CAS transaction back, so the
        // pointer read above is still current.
        const refusal = personalMachineRefusal(error, resolved.name);
        if (!refusal) throw error;
        return {
          swapped: false,
          activeSandboxId: pointer.activeSandboxId,
          activeEpoch: pointer.activeEpoch,
          ...refusal,
        };
      }
      if (result.swapped && result.pointer) {
        // A saved message may have been waiting for a machine its sender may
        // use. An agent moving its own running turn has nothing waiting.
        if (!ctx.attemptAuthority) {
          await releaseAdmissionBlocksAfterAccessChange(
            {
              db: services.db,
              requestSessionWorkflowWakeDispatch: services.requestSessionWorkflowWakeDispatch,
            },
            {
              accountId: ctx.accountId,
              workspaceId: ctx.workspaceId,
              change: "machine",
              sessionIds: [ctx.sessionId],
            },
          );
        }
        return {
          swapped: true,
          activeSandboxId: result.pointer.activeSandboxId,
          activeEpoch: result.pointer.activeEpoch,
          ...(resolved.targetSandboxId === null
            ? { workspaceRoot: VIRTUAL_WORKSPACE_ROOT }
            : resolved.workspaceRoot
              ? { workspaceRoot: effectiveWorkingDir ?? resolved.workspaceRoot }
              : {}),
        };
      }
      // Only a lost epoch race is worth re-reading and retrying; every other
      // refusal is a decision about the chat or the target and is final.
      if (result.refusal !== undefined && result.refusal !== "epoch_changed") {
        return {
          swapped: false,
          activeSandboxId: pointer.activeSandboxId,
          activeEpoch: pointer.activeEpoch,
          ...swapRefusal(result.refusal),
        };
      }
    }
    const pointer = (await readActiveSandbox(services.db, ctx.workspaceId, ctx.sessionId)) ?? {
      activeSandboxId: null,
      activeEpoch: 0,
    };
    return {
      swapped: false,
      activeSandboxId: pointer.activeSandboxId,
      activeEpoch: pointer.activeEpoch,
      ...swapRefusal("epoch_changed"),
    };
  } finally {
    // Do not let a cleanup failure turn an already-committed route CAS into a
    // false failure. Viewer holders are TTL-bounded and will be reaped if this
    // best-effort explicit release cannot complete.
    await readinessHold?.release().catch(() => undefined);
  }
}

export type RunOnOp =
  | { kind: "exec"; cmd: string; workdir?: string }
  | { kind: "read"; path: string }
  | { kind: "write"; path: string; content: string };

export type RunOnResult = {
  target: string;
  kind: string;
  ok: boolean;
  /** Display name of the target sandbox when known (from the sandboxes row). */
  targetName?: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  /** Exec only: whether the machine killed the child at its process deadline. */
  timedOut?: boolean;
  /** Exec only: the effective clamped process deadline enforced by the machine. */
  deadlineMs?: number;
  content?: string;
  bytesWritten?: number;
  reason?: string;
  /** Typed refusal for a personal (Only me) machine this attempt may not use. */
  code?: PersonalMachineRefusalCode;
  notice?: string;
  /** Exec only: credential profile variables that were skipped and why (never values). */
  credentialProfileNote?: string;
  /** Exec only: why gh was blocked for this command. */
  githubNote?: string;
  /** Present only after the session command ledger accepted a running exec. */
  commandId?: string;
  state?: "running";
};

/** Why gh failed in a `run_on` command with Your GitHub on an older connector. */
export const GH_BLOCKED_ON_OLDER_CONNECTOR =
  "gh is blocked in this command (GH_TOKEN and GH_CONFIG_DIR are replaced): this machine's Opengeni connector is too old for gh to act as the person through Your GitHub. Update the connector there to use gh.";

export type RunOnSelfhostedMachine = {
  /** Session-owned commands may yield into the existing durable ledger.
   * Direct callers without these hooks retain terminal semantics. */
  backgroundCommands?: Pick<
    SelfhostedSessionDeps,
    "adoptBackgroundCommand" | "captureBackgroundCommandOutput" | "settleBackgroundCommand"
  >;
  /** Observation wait, not an execution deadline. Omit for the runtime default. */
  yieldTimeMs?: number;
  abandonCommand?: SelfhostedSessionDeps["abandonCommand"];
  workspaceId: string;
  agentId: string;
  /** Exact live daemon pinned for this operation. */
  connectionInstanceId: string;
  workspaceRoot: string;
  controlRpc: ControlRpc;
  relay: SelfhostedRelayConfig;
  /** Short request/reply deadline for read/write and other control operations. */
  controlTimeoutMs: number;
  /** Longer agent-side process deadline for exec. */
  execTimeoutMs: number;
  /** Streaming transport required when execTimeoutMs is 0 (unbounded). */
  opStream?: SelfhostedOpStreamDeps;
  operationResourcePolicy?: SelfhostedOperationResourcePolicy;
  operationResourcePolicySupported?: boolean;
  operationCpuQuotaSupported?: boolean;
  /** Last-boundary authority/connection resolver invoked before every physical
   * provider operation. */
  resolveOperationAdmission?: () => Promise<SelfhostedOperationAdmission | null>;
  /**
   * Exact-attempt values for this one child process. Never persisted on the
   * enrollment or machine. The caller may supply these only after authenticating
   * the active attempt that owns the one-off operation.
   */
  transientExecEnvironment?: Readonly<Record<string, string>>;
  /**
   * Whether the machine ran the gh proxy when the target resolved. A runner
   * without it that takes over before dispatch then gets gh that fails
   * instead of using the machine's login.
   */
  githubGatewayProxySupported?: boolean;
  /**
   * The calling attempt's secret resolver (W1, DL-9). exec splices
   * `{{secret:…}}` / `{{secretfile:…}}` in the machine's dialect and delivers
   * values in ExecRequest.env; write resolves its content; read resolves
   * nothing. Absent: references pass through literally.
   */
  secretResolver?: SecretResolver | null;
  /**
   * Key of the secret leak guard's ledger on the machine (docs/secrets.md,
   * "Keeping values out of commits"). Omitted, a key of this process is used.
   */
  secretLedgerKey?: SecretLedgerKey;
  /**
   * The calling session's credential profile: exec receives its variables
   * in ExecRequest.env (below the command's own assignments). Absent: none.
   */
  credentials?: CredentialEnvironment | null;
};

/**
 * The secret resolver for a `run_on` call made by an exact agent attempt (the
 * MCP claims). Gated by the session's `secrets` capability (default on).
 */
export async function createRunOnSecretResolver(
  services: Pick<FleetServices, "db" | "settings">,
  attempt: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    attemptId: string;
    executionGeneration: number;
  },
  /** Connected vaults (1Password, host) for the attempt's acting human. */
  providersForSubject?: (subjectId: string | null) => VaultProviderRegistry,
): Promise<SecretResolver> {
  const session = await getSession(services.db, attempt.workspaceId, attempt.sessionId);
  return createSecretResolver(
    { db: services.db, encryptionKey: environmentsEncryptionKeyBytes(services.settings) ?? null },
    { kind: "attempt", ...attempt },
    {
      capabilityEnabled: session?.agent
        ? agentCapabilityEnabled(session.agent.capabilities, "secrets")
        : true,
      ...(providersForSubject ? { providersForSubject } : {}),
    },
  );
}

export type RunOnOptions = {
  /**
   * Exact-attempt values for the one child process. A function is called only
   * once the target resolved to a machine, before anything is sent to it; if
   * it throws, the operation is not run and the error propagates.
   */
  transientExecEnvironment?:
    | Readonly<Record<string, string>>
    | (() => Promise<Readonly<Record<string, string>> | undefined>);
  secretResolver?: SecretResolver | null;
  credentials?: CredentialEnvironment | null;
};

function runOnOperationAdmission(
  services: Pick<FleetServices, "settings" | "bus">,
  enrollment: EnrollmentRecord | null,
): SelfhostedOperationAdmission | null {
  if (!enrollment?.connectionInstanceId || !enrollment.workspaceRoot) return null;
  const opStream =
    enrollment.opStream === true && services.bus?.getOpStreamConnection
      ? {
          transport: new NatsOpStreamTransport(
            async () => services.bus?.getOpStreamConnection?.() ?? null,
          ),
        }
      : undefined;
  return {
    workspaceId: enrollment.workspaceId,
    connectionInstanceId: enrollment.connectionInstanceId,
    workspaceRoot: enrollment.workspaceRoot,
    ...(opStream ? { opStream } : {}),
    operationResourcePolicy: enrollment.operationPolicy,
    operationResourcePolicySupported: enrollment.agentCapabilities.operationResourcePolicy === true,
    operationCpuQuotaSupported: enrollment.agentCapabilities.operationCpuQuota === true,
    transactionalFsWriteSupported: enrollment.agentCapabilities.transactionalFsWrite === true,
    transactionalFsWriteMachineSupported:
      enrollment.agentCapabilities.transactionalFsWriteMachine === true,
    browserControlHttpSupported: enrollment.agentCapabilities.browserControlHttp === true,
    fileFetchSupported: enrollment.agentCapabilities.fileFetch === true,
    fileSendSupported: enrollment.agentCapabilities.fileSend === true,
    runAsSupported: enrollment.agentCapabilities.runAs === true,
    githubGatewayProxySupported: enrollment.agentCapabilities.githubGatewayProxy === true,
  };
}

function hasSecretFileReference(carry: SecretExecCarry): boolean {
  return carry.tokens.some(
    (token) => token.type === "reference" && token.reference.kind === "secretfile",
  );
}

/**
 * Execute the one-off machine operation once the workspace/enrollment lookup has
 * succeeded. Kept separate from {@link runOnSandbox} so the command/deadline
 * contract is deterministic against an in-memory ControlRpc without weakening
 * the production ownership lookup or requiring a real machine.
 */
export async function executeRunOnSelfhostedMachine(
  machine: RunOnSelfhostedMachine,
  target: string,
  op: RunOnOp,
): Promise<RunOnResult> {
  let commandRetained = false;
  const session = new SelfhostedSession({
    workspaceId: machine.workspaceId,
    agentId: machine.agentId,
    connectionInstanceId: machine.connectionInstanceId,
    workspaceRoot: machine.workspaceRoot,
    controlRpc: machine.controlRpc,
    relay: machine.relay,
    timeoutMs: machine.controlTimeoutMs,
    execTimeoutMs: machine.execTimeoutMs,
    ...(machine.abandonCommand ? { abandonCommand: machine.abandonCommand } : {}),
    ...machine.backgroundCommands,
    ...(machine.backgroundCommands?.adoptBackgroundCommand
      ? {
          adoptBackgroundCommand: async (command) => {
            const adopted = await machine.backgroundCommands!.adoptBackgroundCommand!(command);
            commandRetained = true;
            return adopted;
          },
          settleBackgroundCommand: async (command) => {
            await machine.backgroundCommands?.settleBackgroundCommand?.(command);
            if (command.outcome === "exited") {
              await session.clearSecretFilesForAttempt().catch(() => undefined);
            }
          },
        }
      : {}),
    ...(machine.operationResourcePolicy !== undefined
      ? { operationResourcePolicy: machine.operationResourcePolicy }
      : {}),
    ...(machine.operationResourcePolicySupported !== undefined
      ? {
          operationResourcePolicySupported: machine.operationResourcePolicySupported,
        }
      : {}),
    ...(machine.operationCpuQuotaSupported !== undefined
      ? { operationCpuQuotaSupported: machine.operationCpuQuotaSupported }
      : {}),
    ...(machine.resolveOperationAdmission !== undefined
      ? { resolveOperationAdmission: machine.resolveOperationAdmission }
      : {}),
    ...(machine.transientExecEnvironment !== undefined
      ? { transientExecEnvironment: () => machine.transientExecEnvironment! }
      : {}),
    ...(machine.githubGatewayProxySupported === true ? { githubGatewayProxySupported: true } : {}),
    // Nothing told the agent gh uses this machine's own login, so with Your
    // GitHub gh acts as the person here or not at all.
    githubGatewayRequired: true,
    ...(machine.opStream !== undefined ? { opStream: machine.opStream } : {}),
  });

  const secretUse = { surface: "run_on" as const, toolName: "run_on", destination: target };
  // Values delivered to the machine join its secret ledger, and a git commit
  // or push carrying one is refused (docs/secrets.md). The helper is POSIX
  // shell, so a Windows machine is not checked.
  const leakGuard = machine.secretResolver
    ? new SecretLeakGuard(
        machine.secretLedgerKey ?? secretLedgerKeyFor(null),
        machine.secretResolver.principal.workspaceId,
      )
    : null;
  const secretResolver =
    leakGuard && machine.secretResolver
      ? leakGuard.wrapResolver(machine.secretResolver)
      : (machine.secretResolver ?? null);
  const guardRunner: SecretLeakGuardRunner | null =
    leakGuard && session.describeShellDialect() === "posix"
      ? async ({ cmd, workdir }) => {
          const result = await session.exec({
            cmd,
            shell: "/bin/sh",
            ...(workdir ? { workdir } : {}),
          });
          return { stdout: result.stdout, exitCode: result.exitCode };
        }
      : null;
  const ledgerWriter: SecretLedgerWriter | null = leakGuard
    ? async (file) => {
        await session.writePlacementPrivate({ ...file, createParents: true });
      }
    : null;
  try {
    if (op.kind === "exec") {
      const deadlineMs = session.effectiveExecDeadlineMs;
      const refusal = await leakGuard?.check(op.cmd, guardRunner, op.workdir);
      if (refusal) {
        return {
          target,
          kind: "exec",
          ok: false,
          reason: refusal,
          deadlineMs,
        };
      }
      // Resolve before dispatch (all-or-nothing); the machine adapter splices
      // in its own dialect from the in-memory carry. `op.cmd` keeps references.
      const prepared = await prepareSecretExec(op.cmd, {
        resolver: secretResolver,
        dialect: null,
        use: secretUse,
        credentials: machine.credentials ?? null,
      });
      let res: Awaited<ReturnType<typeof session.exec>> | undefined;
      try {
        res = await runWithSecretCarry(prepared?.carry ?? null, () =>
          session.execWithYield(
            {
              cmd: prepared?.text ?? op.cmd,
              ...(op.workdir ? { workdir: op.workdir } : {}),
              ...(machine.yieldTimeMs !== undefined ? { yieldTimeMs: machine.yieldTimeMs } : {}),
            },
            RUN_ON_KEEP_OUTPUT_UNITS,
          ),
        );
      } finally {
        // Retained work still owns its private files. Only a terminal one-off
        // or an observed terminal settlement may clean them up here.
        if (!commandRetained && prepared?.carry && hasSecretFileReference(prepared.carry)) {
          await session.clearSecretFilesForAttempt().catch(() => undefined);
        }
        // After the command, so the ledger write never delays or precedes it.
        await leakGuard?.flush(ledgerWriter);
      }
      // Read after dispatch: the machine may add a delivery note to the same list.
      const profileNote = credentialProfileNoteText(prepared?.notes);
      const credentialProfileNote = profileNote ? { credentialProfileNote: profileNote } : {};
      const githubNote = res.ghWithoutProxy ? { githubNote: GH_BLOCKED_ON_OLDER_CONNECTOR } : {};
      const { stdout, stderr } = withBoundedOutputText(res, RUN_ON_SHOWN_OUTPUT_TOKENS);
      if (res.backgroundCommandId) {
        return {
          target,
          kind: "exec",
          ok: true,
          state: "running",
          commandId: res.backgroundCommandId,
          stdout,
          stderr,
          exitCode: null,
          timedOut: false,
          deadlineMs,
          notice:
            "Command is still running. Use command_read or command_wait with this commandId; do not restart it.",
          ...credentialProfileNote,
          ...githubNote,
        };
      }
      const timedOut = res.timedOut === true;
      const hasTerminalExit = res.exitCode !== null;
      return {
        target,
        kind: "exec",
        // `ok` means the one-off operation reached a terminal response. Preserve
        // the established non-zero-exit behavior, but never claim success when
        // the machine killed the child or returned no terminal exit proof.
        ok: !timedOut && hasTerminalExit,
        stdout,
        stderr,
        exitCode: res.exitCode,
        timedOut,
        deadlineMs,
        ...(timedOut
          ? {
              // A command on someone's computer often stalls on a permission
              // prompt or dialog that only the person at its screen can see.
              reason: `command exceeded the ${deadlineMs} ms execution deadline. If someone uses this computer, it may be waiting on a permission prompt or dialog on their screen: ask them to check before retrying.`,
            }
          : !hasTerminalExit
            ? { reason: "machine returned no terminal exit code" }
            : {}),
        ...(res.backgroundChildrenStopped
          ? { notice: CONNECTED_COMMAND_CHILD_CLEANUP_NOTICE }
          : {}),
        ...credentialProfileNote,
        ...githubNote,
      };
    }
    if (op.kind === "read") {
      // One byte more than a result can hold tells that the file is too large.
      const bytes = await session.readFile({
        path: op.path,
        maxBytes: MCP_MAX_RESPONSE_BYTES + 1,
      });
      if (bytes.byteLength > MCP_MAX_RESPONSE_BYTES) return runOnFileTooLarge(target);
      return {
        target,
        kind: "read",
        ok: true,
        content: new TextDecoder().decode(bytes),
      };
    }
    const bytesWritten = await session.writeFile({
      path: op.path,
      content: await resolveSecretLiteralText(op.content, {
        resolver: secretResolver,
        use: { ...secretUse, surface: "file_write" },
      }),
    });
    await leakGuard?.flush(ledgerWriter);
    return { target, kind: "write", ok: true, bytesWritten };
  } catch (error) {
    // Nothing was dispatched. Let the MCP boundary preserve the canonical
    // secret error envelope and its missing/approval cards, as the gateway did.
    if (isSecretReferenceError(error)) throw error;
    const reason = errorMessage(error);
    return {
      target,
      kind: op.kind,
      ok: false,
      reason,
      // A transport failure is not evidence that the process itself timed out,
      // so leave `timedOut` absent while still reporting the enforced deadline.
      ...(op.kind === "exec" ? { deadlineMs: session.effectiveExecDeadlineMs } : {}),
    };
  } finally {
    // This one-off has no turn journal. Once its result has been accepted by
    // this call, final-ack any settled stream so the runner can immediately
    // release replay/output retention instead of waiting for TTL cleanup.
    await session.finalizeOpStreamOps().catch(() => undefined);
  }
}

/**
 * Run one short command on a specific enrolled machine for an action a person
 * or agent took outside a session's routing (opening a macOS settings pane).
 * The caller has already authorized the actor for this enrollment; `access` is
 * the same scope the caller used to read it. `execTimeoutMs` bounds the command.
 */
export async function runOnEnrollmentDirect(
  services: Pick<FleetServices, "db" | "settings" | "bus">,
  input: {
    access: string | { accountId: string; workspaceId: string; subjectId: string };
    enrollmentId: string;
    /** Display label for results (machine name or sandbox id). */
    target: string;
    cmd: string;
    execTimeoutMs: number;
  },
): Promise<RunOnResult> {
  const live = await getLiveEnrollmentConnection(services.db, input.access, input.enrollmentId);
  if (!live || live.status !== "active" || !live.connectionInstanceId || !live.workspaceRoot) {
    return { target: input.target, kind: "exec", ok: false, reason: "machine is not connected" };
  }
  return await executeRunOnSelfhostedMachine(
    {
      workspaceId: live.workspaceId,
      agentId: input.enrollmentId,
      connectionInstanceId: live.connectionInstanceId,
      workspaceRoot: live.workspaceRoot,
      controlRpc: controlRpc(services.bus),
      relay: relayConfigFromSettings(services.settings),
      controlTimeoutMs: services.settings.sandboxSelfhostedControlTimeoutMs,
      execTimeoutMs: input.execTimeoutMs,
      operationResourcePolicy: live.operationPolicy,
      operationResourcePolicySupported: live.agentCapabilities.operationResourcePolicy === true,
      operationCpuQuotaSupported: live.agentCapabilities.operationCpuQuota === true,
      resolveOperationAdmission: async () => {
        try {
          return runOnOperationAdmission(
            services,
            await getLiveEnrollmentConnection(services.db, input.access, input.enrollmentId),
          );
        } catch {
          return null;
        }
      },
    },
    input.target,
    { kind: "exec", cmd: input.cmd },
  );
}

/** An enrolled machine a `run_on` op may reach, with its live connection. */
export type RunOnMachine = {
  sandbox: SandboxRecord & { enrollmentId: string };
  enrollment: EnrollmentRecord & { connectionInstanceId: string; workspaceRoot: string };
};

export type RunOnMachineResolution =
  | { ok: true; machine: RunOnMachine }
  | { ok: false; reason: string; targetName?: string; code?: PersonalMachineRefusalCode };

/**
 * Whether this caller may reach `target` as a one-off, and its live connection:
 * the access check every `run_on` op makes, and every tool that reads a file
 * where a `run_on` exec's code runs. Only selfhosted targets qualify, and a
 * personal machine needs the exact admitted attempt's per-chat permission
 * (without being the active sandbox).
 */
export async function resolveRunOnMachine(
  services: Pick<FleetServices, "db">,
  ctx: FleetContext,
  target: string,
): Promise<RunOnMachineResolution> {
  const sandbox = await getSandbox(
    services.db,
    ctx.subjectId
      ? {
          accountId: ctx.accountId,
          workspaceId: ctx.workspaceId,
          subjectId: ctx.subjectId,
        }
      : ctx.workspaceId,
    target,
  );
  if (!sandbox) {
    return { ok: false, reason: `sandbox ${target} not found in this workspace` };
  }
  if (sandbox.kind !== "selfhosted" || !sandbox.enrollmentId) {
    return {
      targetName: sandbox.name,
      ok: false,
      reason: `run_on routes one-off ops to enrolled selfhosted machines; ${sandbox.kind} targets are reached via the active sandbox (swap to it first)`,
    };
  }
  if (sandbox.scope === "user") {
    if (!ctx.subjectId || !ctx.attemptAuthority) {
      return {
        targetName: sandbox.name,
        ok: false,
        reason: "personal Connected Machine use requires an exact admitted agent attempt",
      };
    }
    try {
      const authorized = await authorizePersonalMachineForAttempt(services.db, {
        accountId: ctx.accountId,
        workspaceId: ctx.workspaceId,
        subjectId: ctx.subjectId,
        sessionId: ctx.sessionId,
        turnId: ctx.attemptAuthority.turnId,
        attemptId: ctx.attemptAuthority.attemptId,
        executionGeneration: ctx.attemptAuthority.executionGeneration,
        enrollmentId: sandbox.enrollmentId,
        requireActiveSandbox: false,
      });
      if (!authorized) {
        return {
          targetName: sandbox.name,
          ok: false,
          reason: "personal Connected Machine authority was not admitted for this attempt",
        };
      }
    } catch (error) {
      const refusal = personalMachineRefusal(error, sandbox.name);
      return {
        targetName: sandbox.name,
        ok: false,
        reason:
          refusal?.reason ?? "personal Connected Machine authority is not live for this attempt",
        ...(refusal ? { code: refusal.code } : {}),
      };
    }
  }
  const enrollment = await getLiveEnrollmentConnection(
    services.db,
    ctx.subjectId
      ? {
          accountId: ctx.accountId,
          workspaceId: ctx.workspaceId,
          subjectId: ctx.subjectId,
        }
      : sandbox.workspaceId,
    sandbox.enrollmentId,
  );
  if (!enrollment || enrollment.status !== "active" || !enrollment.connectionInstanceId) {
    return {
      targetName: sandbox.name,
      ok: false,
      reason: `sandbox ${target} is not enrolled/active`,
    };
  }
  if (!enrollment.workspaceRoot) {
    return {
      targetName: sandbox.name,
      ok: false,
      reason: `sandbox ${target} has not reported an absolute workspace root; reconnect it with a current agent`,
    };
  }
  return {
    ok: true,
    machine: {
      sandbox: { ...sandbox, enrollmentId: sandbox.enrollmentId },
      enrollment: {
        ...enrollment,
        connectionInstanceId: enrollment.connectionInstanceId,
        workspaceRoot: enrollment.workspaceRoot,
      },
    },
  };
}

/**
 * Run a ONE-OFF op against a SPECIFIC target WITHOUT changing the active pointer
 * (the design `run_on`). Only selfhosted targets are routable as a one-off here
 * (a Modal target is the session's group box, reached via the normal Channel-A /
 * turn path — `run_on` is for reaching a NON-active enrolled machine without
 * swapping). The op is fenced under the target's enrollment, addressed to its
 * agent subject; an offline machine surfaces a clear reason, never a wrong-box
 * landing.
 */
export async function runOnSandbox(
  services: FleetServices,
  ctx: FleetContext,
  target: string,
  op: RunOnOp,
  options: RunOnOptions = {},
): Promise<RunOnResult> {
  const resolved = await resolveRunOnMachine(services, ctx, target);
  if (!resolved.ok) {
    return {
      target,
      ...(resolved.targetName !== undefined ? { targetName: resolved.targetName } : {}),
      kind: op.kind,
      ok: false,
      reason: resolved.reason,
      ...(resolved.code !== undefined ? { code: resolved.code } : {}),
    };
  }
  const { sandbox, enrollment } = resolved.machine;
  const transientExecEnvironment =
    typeof options.transientExecEnvironment === "function"
      ? await options.transientExecEnvironment()
      : options.transientExecEnvironment;
  const resolveOperationAdmission = async (): Promise<SelfhostedOperationAdmission | null> => {
    try {
      const current =
        sandbox.scope === "user" && ctx.subjectId && ctx.attemptAuthority
          ? await resolvePersonalMachineConnectionForAttempt(services.db, {
              accountId: ctx.accountId,
              workspaceId: ctx.workspaceId,
              subjectId: ctx.subjectId,
              sessionId: ctx.sessionId,
              turnId: ctx.attemptAuthority.turnId,
              attemptId: ctx.attemptAuthority.attemptId,
              executionGeneration: ctx.attemptAuthority.executionGeneration,
              enrollmentId: sandbox.enrollmentId!,
              requireActiveSandbox: false,
            })
          : await getLiveEnrollmentConnection(
              services.db,
              ctx.subjectId
                ? {
                    accountId: ctx.accountId,
                    workspaceId: ctx.workspaceId,
                    subjectId: ctx.subjectId,
                  }
                : sandbox.workspaceId,
              sandbox.enrollmentId!,
            );
      return runOnOperationAdmission(services, current);
    } catch {
      return null;
    }
  };

  const result = await executeRunOnSelfhostedMachine(
    {
      workspaceId: sandbox.workspaceId,
      agentId: sandbox.enrollmentId,
      connectionInstanceId: enrollment.connectionInstanceId,
      workspaceRoot: enrollment.workspaceRoot,
      controlRpc: controlRpc(services.bus),
      relay: relayConfigFromSettings(services.settings),
      controlTimeoutMs: services.settings.sandboxSelfhostedControlTimeoutMs,
      execTimeoutMs: services.settings.sandboxSelfhostedExecTimeoutMs,
      ...(ctx.commandAttempt
        ? {
            backgroundCommands: agentBackgroundCommandDeps(services.db, services.bus, {
              accountId: ctx.accountId,
              workspaceId: ctx.workspaceId,
              sessionId: ctx.sessionId,
              backgroundCommandAttempt: ctx.commandAttempt,
            }),
          }
        : { abandonCommand: directRequestAbandonCommand(services.db, ctx) }),
      operationResourcePolicy: enrollment.operationPolicy,
      operationResourcePolicySupported:
        enrollment.agentCapabilities.operationResourcePolicy === true,
      operationCpuQuotaSupported: enrollment.agentCapabilities.operationCpuQuota === true,
      resolveOperationAdmission,
      ...(transientExecEnvironment !== undefined ? { transientExecEnvironment } : {}),
      githubGatewayProxySupported: enrollment.agentCapabilities.githubGatewayProxy === true,
      ...(options.secretResolver ? { secretResolver: options.secretResolver } : {}),
      ...(options.secretResolver
        ? {
            secretLedgerKey: secretLedgerKeyFor(
              resolveFirstPartyDelegationVerificationSecrets(services.settings),
            ),
          }
        : {}),
      ...(options.credentials ? { credentials: options.credentials } : {}),
      ...(enrollment.opStream === true && services.bus?.getOpStreamConnection
        ? {
            opStream: {
              transport: new NatsOpStreamTransport(
                async () => services.bus?.getOpStreamConnection?.() ?? null,
              ),
              ...(enrollment.agentCapabilities.opRelease === true
                ? { outputReleaseSupported: true }
                : {}),
              connectionGeneration: String(enrollment.connectionGeneration),
            },
          }
        : {}),
    },
    target,
    op,
  );
  return { ...result, targetName: sandbox.name };
}

/** What an agent or operator reads when the deployment cannot name its own address. */
export const CONNECTED_MACHINE_BASE_URL_UNSET_MESSAGE =
  "This deployment has no public address configured, so it cannot build a Connected Machine install command. Ask the operator to set OPENGENI_PUBLIC_BASE_URL to the address machines reach this deployment at (for example https://opengeni.example.com). A person can still connect a machine from the Connected Machine card in the web app, which uses the address in their browser.";

/**
 * The address the install and enrollment commands the server builds point at:
 * the configured public base URL, or an error naming the setting. There is no
 * fallback. These commands are built in MCP tool calls, whose request arrives
 * on a worker or sandbox route (often an in-cluster name a person's machine
 * cannot reach), and the hosted service's address would enroll a self-hosted
 * deployment's machine there. The install scripts themselves are served to the
 * machine that asks, so `apps/api/src/routes/install.ts` uses that request's
 * own address instead.
 */
export function connectedMachineCommandBaseUrl(settings: Pick<Settings, "publicBaseUrl">): string {
  const base = settings.publicBaseUrl?.replace(/\/+$/, "");
  if (!base) throw new Error(CONNECTED_MACHINE_BASE_URL_UNSET_MESSAGE);
  return base;
}

export type ProvisionResult =
  | {
      kind: "selfhosted";
      instructions: string;
      installCommandUnix: string;
      installCommandWindows: string;
      verificationUri: string;
      note: string;
    }
  | { kind: "modal"; sandbox: SandboxRecord; note: string };

/**
 * Provision a new fleet member.
 *   - selfhosted → return the device-flow enrollment instructions (the agent
 *     surfaces them to a HUMAN, who installs the agent + enrolls — the agent
 *     cannot click the loud whole-machine consent itself).
 *   - modal → create a first-class named modal `sandboxes` record (a swap target).
 *     NOTE: the Modal BOX is materialized lazily when first swapped-to (Modal
 * lifecycle is owned by the lease — unchanged per).
 */
export async function provisionSandbox(
  services: FleetServices,
  ctx: FleetContext,
  input: { kind: "selfhosted" | "modal"; name?: string },
): Promise<ProvisionResult> {
  if (input.kind === "selfhosted") {
    const base = connectedMachineCommandBaseUrl(services.settings);
    const unixEnvironment = `OPENGENI_API_URL=${base} OPENGENI_WORKSPACE_ID=${ctx.workspaceId}`;
    const windowsEnvironment = `$env:OPENGENI_API_URL='${base}'; $env:OPENGENI_WORKSPACE_ID='${ctx.workspaceId}';`;
    return {
      kind: "selfhosted",
      instructions:
        "Share one of these deployment-specific commands with a human operator. It installs the Opengeni agent and starts `opengeni-agent connect` for this exact deployment and workspace; do not run a second bare `connect`. Complete the device-flow at the verification URL (the loud whole-machine + screen-control consent), and the machine then appears here as an attachable selfhosted sandbox. Existing connections to other Opengeni workspaces or deployments are preserved.",
      // Install from THIS control plane's origin (not a hardcoded public CDN): the
      // served install script is rewritten to pull the per-SHA agent baked into
      // this exact deployment (see apps/api/src/routes/install.ts), so a deployed
      // env is self-contained and a private/air-gapped one works with no public DNS.
      installCommandUnix: `curl -fsSL ${base}/install.sh | ${unixEnvironment} sh`,
      installCommandWindows: `${windowsEnvironment} irm ${base}/install.ps1 | iex`,
      verificationUri: `${base}/device`,
      note: "Whole-machine access requires explicit human consent in the device-flow web page; the agent cannot self-consent.",
    };
  }
  // modal: create a first-class named modal sandbox record. NOTE: a session cannot
  // yet be swapped onto a second Modal box — cross-group Modal routing is not built,
  // so `sandbox_swap` to this id is rejected (unsupported_backend_context). The
  // response says so plainly rather than implying an attach that does not work.
  const { createSandbox } = await import("@opengeni/db");
  const sandbox = await createSandbox(services.db, {
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    kind: "modal",
    name: input.name?.trim() || "modal-box",
  });
  return {
    kind: "modal",
    sandbox,
    note: "A named Modal sandbox record was created, but it is NOT yet attachable as a swap target: routing a session onto a second Modal box is not supported yet, so a sandbox_swap to this id is rejected. Use the session's own box (the default) or attach a Connected Machine instead.",
  };
}
