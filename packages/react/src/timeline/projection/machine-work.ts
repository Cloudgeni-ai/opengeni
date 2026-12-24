import type { SessionEvent } from "@opengeni/sdk";
import { presentFailure } from "../../lib/format";
import type { SandboxItem, StartupPhase, StartupPhaseItem, TimelineItem } from "../types";
import {
  type TimelineBuild,
  closeStreamingTail,
  recordStartupFailureDetail,
  settleStartupPhase,
} from "./build-state";
import { finiteNumberOrNull, stringOrEmpty } from "@opengeni/contracts/values";

/** Folders a reduced-save notice lists by path; a longer list names kinds. */
const SAVED_WITHOUT_FOLDERS_SHOWN = 20;

/** Work on the turn's machine. */
export function onSandboxOperation(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  const name = typeof payload.name === "string" ? payload.name : "sandbox";
  const status = event.type.endsWith(".failed")
    ? payload.expectedTransition === true
      ? "cancelled"
      : "failed"
    : event.type.endsWith(".completed")
      ? "complete"
      : "running";
  const origin =
    payload.origin === "created" || payload.origin === "restored" || payload.origin === "resumed"
      ? payload.origin
      : null;
  const startupPhase = startupPhaseForSandboxOperation(name);
  if (startupPhase) {
    closeStreamingTail(timeline);
    settleStartupPhase(
      timeline,
      startupPhase,
      status,
      finiteNumberOrNull(payload.durationMs),
      origin,
      0,
      undefined,
      undefined,
      status === "cancelled"
        ? (startupLifecycleWaitReason(payload) ??
            (payload.failureCode === "rotation_in_progress" ? "rotation_in_progress" : undefined))
        : undefined,
    );
    recordStartupFailureDetail(timeline, startupPhase, payload);
    return;
  }
  // Routine per-turn platform plumbing that runs before EVERY turn to
  // guarantee box contents survive a re-warm — NOT the agent redoing work:
  //   - repository-clone: idempotent clone check + off-manifest token re-seed;
  //   - file-resource-download: idempotent `if [ ! -f ] then curl` (skips
  //     when the attached file is already on the box — see
  //     sandboxFileDownloadCommand), so an uploaded image is not re-fetched;
  //     the operation still emits every turn even when it does nothing.
  // Rendering either every turn reads as churn. Only FAILURES surface, and
  // they surface loudly — the failed event below creates its own item even
  // without a started row.
  //   - optional-repository-access: the worker's per-turn report of an
  //     automatically attached repository that sat the turn out, reported
  //     like a skipped optional clone (event payload + log, no row).
  if (
    (name === "repository-clone" ||
      name === "file-resource-download" ||
      name === "optional-repository-access") &&
    status !== "failed"
  ) {
    return;
  }
  const existing = findOpenSandbox(timeline.items, name);
  if (existing && status !== "running") {
    existing.status = status;
    if (origin) existing.origin = origin;
    const message = presentFailure(
      timeline.t,
      payload,
      timeline.options.showPurchasePrompts,
    ).reason;
    if (message) {
      existing.output = existing.output ? `${existing.output}\n${message}` : message;
    }
    return;
  }
  if (!existing) {
    closeStreamingTail(timeline);
    timeline.items.push({
      kind: "sandbox",
      id: event.id,
      turnId,
      name,
      command: typeof payload.command === "string" ? payload.command : null,
      output:
        presentFailure(timeline.t, payload, timeline.options.showPurchasePrompts).reason ?? "",
      origin,
      status,
      occurredAt: event.occurredAt,
    });
  }
}

/** A request to the model. */
export function onModelRequest(timeline: TimelineBuild, payload: Record<string, unknown>): void {
  const requestPhase = typeof payload.phase === "string" ? payload.phase : null;
  const status =
    requestPhase === "started"
      ? "running"
      : requestPhase === "first_byte" || requestPhase === "first_event"
        ? "complete"
        : requestPhase === "failed" || requestPhase === "timed_out"
          ? "failed"
          : null;
  if (status) {
    if (status === "running") closeStreamingTail(timeline);
    settleStartupPhase(
      timeline,
      "provider_first_byte",
      status,
      status === "running" ? null : finiteNumberOrNull(payload.durationMs),
      null,
      status === "running" ? 2 : 1,
    );
    recordStartupFailureDetail(timeline, "provider_first_byte", payload);
  }
}

/** Output of a command on the machine. */
export function onSandboxOutput(timeline: TimelineBuild, payload: Record<string, unknown>): void {
  // `chunk` is the canonical wire field; text/output are legacy shapes.
  const text =
    typeof payload.chunk === "string"
      ? payload.chunk
      : typeof payload.text === "string"
        ? payload.text
        : typeof payload.output === "string"
          ? payload.output
          : "";
  if (!text) {
    return;
  }
  // Attach to the named operation when the payload carries one;
  // otherwise the latest running operation is the best available owner.
  const open =
    (typeof payload.name === "string"
      ? findOpenSandbox(timeline.items, payload.name)
      : undefined) ??
    [...timeline.items]
      .reverse()
      .find((item): item is SandboxItem => item.kind === "sandbox" && item.status === "running");
  if (open) {
    open.output += text;
  }
}

/** How a lost machine is brought back. */
export function onSandboxRecoverySelected(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
): void {
  if (payload.mode === "fresh_workspace" && typeof payload.text === "string")
    timeline.items.push({
      kind: "notice",
      id: event.id,
      tone: "input",
      text: payload.text,
      occurredAt: event.occurredAt,
    });
  else if (payload.mode === "checkpoint" && typeof payload.capturedAt === "string") {
    const capturedAt = new Date(payload.capturedAt);
    if (!Number.isNaN(capturedAt.getTime()))
      timeline.items.push({
        kind: "notice",
        id: event.id,
        tone: "input",
        text: timeline.t("timeline.projection.restoredFromOlderSave", {
          time: capturedAt.toLocaleString(timeline.t.locale, {
            dateStyle: "medium",
            timeStyle: "short",
          }),
        }),
        occurredAt: event.occurredAt,
      });
  }
}

/** A machine that was stopped. */
export function onBoxTerminated(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
): void {
  // Most shutdowns save the workspace and say nothing. Only a shutdown
  // that could not save it, or saved it without rebuildable folders,
  // is worth telling the person.
  if (payload.drainReason === "group_end") {
    // Deleted with nothing saved, because every chat of it was archived.
    timeline.items.push({
      kind: "notice",
      id: event.id,
      tone: "input",
      text: timeline.t("timeline.projection.sandboxDeletedWhileArchived"),
      occurredAt: event.occurredAt,
    });
  } else if (payload.captureAbandoned === true) {
    const unsavedSince =
      typeof payload.unsavedSince === "string" ? new Date(payload.unsavedSince) : null;
    timeline.items.push({
      kind: "notice",
      id: event.id,
      tone: "input",
      text:
        unsavedSince && !Number.isNaN(unsavedSince.getTime())
          ? timeline.t("timeline.projection.filesChangedAfterCouldNotBeSaved", {
              time: unsavedSince.toLocaleString(timeline.t.locale, {
                dateStyle: "medium",
                timeStyle: "short",
              }),
            })
          : timeline.t("timeline.projection.filesCouldNotBeSaved"),
      occurredAt: event.occurredAt,
    });
  } else if (
    payload.persisted === true &&
    Array.isArray(payload.omittedPaths) &&
    payload.omittedPaths.length > 0
  ) {
    const paths = payload.omittedPaths.filter(
      (path): path is string => typeof path === "string" && path.length > 0,
    );
    if (paths.length > 0)
      timeline.items.push({
        kind: "notice",
        id: event.id,
        tone: "input",
        // A long list would bury the notice: past a few folders, name
        // each kind once (node_modules, .venv, ...), a short list by
        // construction.
        text: timeline.t("timeline.projection.savedWithoutRebuildableFolders", {
          folders:
            paths.length > SAVED_WITHOUT_FOLDERS_SHOWN
              ? [...new Set(paths.map((path) => path.slice(path.lastIndexOf("/") + 1)))]
                  .slice(0, SAVED_WITHOUT_FOLDERS_SHOWN)
                  .join(", ")
              : paths.join(", "),
        }),
        occurredAt: event.occurredAt,
      });
  }
}

/** The turn attempt that startup steps of this event belong to. */
export function noteStartupAttempt(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  timeline.startupEvent = event;
  timeline.startupTurnId = turnId;
  timeline.startupAttemptId =
    (typeof event.turnAttemptId === "string" ? event.turnAttemptId : null) ??
    stringOrEmpty(payload.attemptId);
  timeline.startupRecoveryRevision = turnId
    ? (timeline.startupRecoveryRevisionByTurn.get(turnId) ?? 0)
    : 0;
}

function findOpenSandbox(items: TimelineItem[], name: string): SandboxItem | undefined {
  return [...items]
    .reverse()
    .find(
      (item): item is SandboxItem =>
        item.kind === "sandbox" && item.name === name && item.status === "running",
    );
}

function startupPhaseForSandboxOperation(name: string): StartupPhase | null {
  return SANDBOX_STARTUP_PHASES[name] ?? null;
}

export function startupPhaseFromPayload(value: unknown): StartupPhase | null {
  return typeof value === "string" && STARTUP_PHASES.has(value as StartupPhase)
    ? (value as StartupPhase)
    : null;
}

export function startupLifecycleWaitReason(
  payload: Record<string, unknown>,
): StartupPhaseItem["blockedReason"] {
  // The first model request waited for context compaction: an expected step
  // of preparation that reopens after compacting, never a failure.
  if (
    payload.expectedTransition === true &&
    payload.failureStage === "context_compaction" &&
    payload.failureCategory === "context_compaction" &&
    payload.failureCode === "compaction_required"
  ) {
    return "compaction_required";
  }
  if (
    payload.expectedTransition !== true ||
    payload.failureStage !== "lifecycle_wait" ||
    payload.failureCategory !== "drain_capture_wait"
  ) {
    return undefined;
  }
  const code = payload.failureCode;
  return code === "capture_in_progress" ||
    code === "rotation_in_progress" ||
    code === "provider_recovery_in_progress"
    ? code
    : undefined;
}

const SANDBOX_STARTUP_PHASES: Record<string, StartupPhase> = {
  "sandbox.provision": "sandbox",
  "repository-clone": "repository",
  "file-resource-download": "files",
};

const STARTUP_PHASES = new Set<StartupPhase>([
  "queue",
  "sandbox",
  "credential_resolution",
  "credential_mint",
  "credential_materialization",
  "client_publication",
  "client_readiness",
  "credential_seed",
  "credential_hooks",
  "artifact_runtime",
  "rig",
  "repository",
  "files",
  "tools",
  "history",
  "model_preparation",
  "provider_first_byte",
]);
