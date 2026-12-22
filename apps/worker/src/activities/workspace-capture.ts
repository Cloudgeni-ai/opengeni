// Workbench v2 — turn-end workspace capture.
//
// The universal spine that makes the session workspace paint instantly on cold /
// offline reads: at TURN END, while the box is still guaranteed live and the
// turn's lease pins the refcount (the reaper cannot drain), we probe the box's
// CHANGED files directly off the un-proxied Channel-A session — per-repo git
// status + diff, after-images of the touched files, and a pruned tree index —
// serialize a manifest, PUT it + the after-image blobs to object storage, and
// insert an epoch-fenced `workspace_captures` row. The read path (M2/M3) serves
// this when the machine is cold/offline; a warm box always wins (capture is a
// labelled cache, never a replacement).
//
// SAFETY INVARIANTS (non-negotiable — see):
//   • This module NEVER calls close()/terminate()/kill() on the session handle.
//     session.close() == terminate() on Modal and would kill the user's box.
//     Only the reaper terminates. We drop references, nothing more.
//   • The whole capture is time-capped (120s) and best-effort: ANY failure logs
//     "workspace capture failed — turn outcome unaffected" and returns; nothing
//     throws past captureWorkspaceRevision.
//   • The DB write is fenced on the exact attempt, accepted control requests,
//     and lease epoch — a cancelled attempt or superseded lease writes zero rows
//     (insertWorkspaceCapture).
//   • F9 storage ordering: blobs + manifest are PUT and the row is committed
//     BEFORE any GC delete runs.
//
// It is deliberately an EXTERNAL module with a SINGLE call-site line in
// agent-turn.ts's finally (the accepted design tradeoff — do not grow the turn
// activity). The emitted `workspace.revision.captured` event is ANNOUNCE-ONLY
// (metadata, never content) and must never gain a rendered timeline item.

import { createHash } from "node:crypto";
import type { Settings } from "@opengeni/config";
import type { Database } from "@opengeni/db";
import {
  deleteWorkspaceCaptureRows,
  insertFailedWorkspaceCapture,
  insertWorkspaceCapture,
  latestWorkspaceCapture,
  planWorkspaceCaptureGc,
} from "@opengeni/db";
import type { ObjectStorage } from "@opengeni/storage";
import type { Observability } from "@opengeni/observability";
// The un-agent-loop leaf. Constructing the Channel-A service over the un-proxied
// setupBoxSession here (NOT the routing veneer) guarantees a mid-turn
// sandbox_swap can never re-route capture execs onto a user's machine — the same
// reason the snapshot uses setupBoxSession.
import {
  SandboxChannelAService,
  type ChannelASession,
  type HostPressure,
  type PrivateGitIndex,
  type PrivateGitIndexReport,
  type PrivateGitIndexSkipReason,
  type RepositoryDiscoveryDegradedReason,
} from "@opengeni/runtime/sandbox";
import type {
  FsTreeNode,
  GitFileStatus,
  GitFileStatusCode,
  SessionEvent,
  WorkspaceCaptureFile,
  WorkspaceCaptureDegradedReason,
  WorkspaceCaptureManifest,
  WorkspaceCaptureRepo,
  WorkspaceCaptureStats,
} from "@opengeni/contracts";
import { WORKSPACE_CAPTURE_MANIFEST_MAX_BYTES } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";

// ─── Guards & constants for pathological cases; configurable ─────
// Production Modal captures of the acceptance workspace normally take ~30s:
// repository diff framing deliberately trades provider round-trips for bounded
// output and symlink-safe reads. Sixty seconds gave that healthy path only a 2x
// margin and repeatedly timed it out under ordinary provider variance. The turn
// holder keeps the exact lease pinned for this whole window.
export const CAPTURE_TIMEOUT_MS = 120_000;
// A capture that finishes without error but takes at least this long logs its
// result and phase timings, the threshold at which turn finalization reports a
// slow capture.
export const CAPTURE_SLOW_LOG_MS = 30_000;
export const PER_FILE_CONTENT_GUARD_BYTES = 5 * 1024 * 1024; // after-image; over → tooLarge marker
export const PER_FILE_DIFF_GUARD_BYTES = 10 * 1024 * 1024; // per-file diff; over → truncated marker
export const WHOLE_CAPTURE_GUARD_BYTES = 200 * 1024 * 1024; // total → skip, fall back to live
export const KEEP_LATEST_REVISIONS = 10;
// Directories listed as collapsed nodes in the tree index but NEVER descended
// (their contents live on the machine — the Files tab wakes to expand them).
//
// Two classes:
//  • BUILD/DEP residue — huge, machine-resident, never review content.
//  • DESKTOP/SYSTEM residue (the Modal desktop-box fix): on a desktop image the
//    workspace root IS $HOME, and XFCE/dbus/etc. CONTINUOUSLY rewrite dotfiles
//    under ~/.config/xfce4, ~/.cache, ~/.dbus, … A tree walk that descends into
//    them (a) wastes the round-trip budget on churn no user is reviewing and
//    (b) races files that VANISH mid-walk. These are never workspace content, so
//    collapse them at the source. Legit hidden entries a user DOES author
//    (.gitignore, .env, .github, .vscode, .devcontainer) are deliberately NOT
//    here — they stay fully visible.
export const RESIDUE_DIRS: readonly string[] = [
  // build/dep residue
  "node_modules",
  ".git",
  // Platform credential/helper state. The workspace root can be $HOME, so this
  // directory may sit inside a root repository; it must never enter a revision.
  ".opengeni",
  "dist",
  "build",
  "target",
  ".venv",
  "__pycache__",
  ".next",
  // desktop/system residue (never workspace content; churned by the desktop stack)
  ".config",
  ".cache",
  ".local",
  ".dbus",
  ".gnupg",
  ".ssh",
  ".mozilla",
  ".xfce4",
  ".pki",
  ".gvfs",
  ".dbus-keyrings",
  ".Xauthority",
  ".ICEauthority",
];
const RESIDUE_DIR_SET: ReadonlySet<string> = new Set(RESIDUE_DIRS);

/** Every capture sub-read and write that is timed. Fixed names only: they reach
 * logs verbatim, so no path, ref, file content or provider text can enter. */
export const CAPTURE_PHASES = [
  "open_read_session",
  "load_previous_capture",
  "repository_discovery",
  "private_index",
  "git_status",
  "working_diff",
  "branch_diff",
  "file_read",
  "content_upload",
  "tree_index",
  "manifest_upload",
  "database_commit",
  "garbage_collection",
] as const;
export type CapturePhase = (typeof CAPTURE_PHASES)[number];

/** How a capture that did not throw ended: the bounded
 * `opengeni_workspace_capture_total{result}` label it counted. */
export type CaptureResult =
  | "ok"
  | "degraded_repository_discovery"
  | "degraded_repository_read"
  | "skipped_empty"
  | "guard_tripped"
  | "superseded";

/**
 * Content-free wall time per capture phase: durations and call counts only.
 * Concurrent phases (the working and branch diffs) overlap, so their times are
 * not additive. A phase still running when the summary is taken (for example at
 * the capture deadline) reports its elapsed time so far and is marked running,
 * which is what identifies the read that held the capture. A phase that ran
 * more than once also reports its longest single call, which tells one stalled
 * read apart from many slow ones.
 */
export class CapturePhaseTimings {
  private readonly phases = new Map<
    CapturePhase,
    { completedMs: number; maxMs: number; calls: number; running: Set<number> }
  >();
  private nextCall = 0;
  private readonly startedAt = new Map<number, number>();

  constructor(private readonly now: () => number = () => performance.now()) {}

  async time<T>(phase: CapturePhase, run: () => Promise<T>): Promise<T> {
    let entry = this.phases.get(phase);
    if (!entry) {
      entry = { completedMs: 0, maxMs: 0, calls: 0, running: new Set() };
      this.phases.set(phase, entry);
    }
    const call = this.nextCall++;
    const started = this.now();
    entry.calls += 1;
    entry.running.add(call);
    this.startedAt.set(call, started);
    try {
      return await run();
    } finally {
      entry.running.delete(call);
      this.startedAt.delete(call);
      const elapsed = Math.max(0, this.now() - started);
      entry.completedMs += elapsed;
      entry.maxMs = Math.max(entry.maxMs, elapsed);
    }
  }

  /** e.g. `git_status=812ms,working_diff=119180ms(running),file_read=5300ms/42max2100ms`. */
  summary(): string {
    const now = this.now();
    const parts: string[] = [];
    for (const phase of CAPTURE_PHASES) {
      const entry = this.phases.get(phase);
      if (!entry) continue;
      let ms = entry.completedMs;
      let maxMs = entry.maxMs;
      for (const call of entry.running) {
        const elapsed = Math.max(0, now - (this.startedAt.get(call) ?? now));
        ms += elapsed;
        maxMs = Math.max(maxMs, elapsed);
      }
      parts.push(
        `${phase}=${Math.round(ms)}ms${
          entry.calls > 1 ? `/${entry.calls}max${Math.round(maxMs)}ms` : ""
        }${entry.running.size > 0 ? "(running)" : ""}`,
      );
    }
    return parts.length > 0 ? parts.join(",") : "none";
  }
}

type CaptureRepositoryDiagnostics = {
  index: "private" | "user" | PrivateGitIndexSkipReason;
  report: PrivateGitIndexReport | null;
  cleanup: "ok" | "failed" | "pending" | "none";
};

/** Repositories listed on one log line: the first ones plus the slowest of the
 * rest, so a workspace with hundreds of repositories keeps the line small. */
const SUMMARY_FIRST_REPOSITORIES = 8;
const SUMMARY_SLOWEST_REPOSITORIES = 8;

function statusMs(repository: CaptureRepositoryDiagnostics): number {
  const report = repository.report;
  if (!report) return 0;
  return (
    (report.statusReadMs ?? 0) +
    (report.statusRefreshMs ?? 0) +
    (report.statusWorktreesMs ?? 0) +
    (report.statusIndexMs ?? 0) +
    (report.statusUntrackedMs ?? 0)
  );
}

/**
 * Content-free facts that separate why a capture was slow: the box's load when
 * the capture started, why discovery was incomplete, and per repository (by
 * position, never by path) Git's own timings for index read, index refresh,
 * worktree and untracked scans, plus tracked and untracked counts. Only numbers
 * and fixed labels reach the log line.
 */
export class CaptureDiagnostics {
  hostPressure: HostPressure | null = null;
  discovery: RepositoryDiscoveryDegradedReason | "ok" | "pending" = "pending";
  private readonly repositories: CaptureRepositoryDiagnostics[] = [];

  repository(): CaptureRepositoryDiagnostics {
    const entry: CaptureRepositoryDiagnostics = { index: "user", report: null, cleanup: "none" };
    this.repositories.push(entry);
    return entry;
  }

  /** e.g. `host[cpuSome10=1.5,load1=3.2] discovery=ok repo1[index=private,tracked=80000,...]`. */
  summary(): string {
    const parts: string[] = [];
    const host = this.hostPressure
      ? Object.entries(this.hostPressure)
          .filter((entry): entry is [string, number] => typeof entry[1] === "number")
          .map(([key, value]) => `${key}=${Math.round(value * 100) / 100}`)
      : [];
    parts.push(`host[${host.length > 0 ? host.join(",") : "unavailable"}]`);
    parts.push(`discovery=${this.discovery}`);
    const listed = new Set<number>();
    this.repositories.forEach((_, position) => {
      if (position < SUMMARY_FIRST_REPOSITORIES) listed.add(position);
    });
    this.repositories
      .map((repository, position) => ({ position, ms: statusMs(repository) }))
      .filter((entry) => !listed.has(entry.position))
      .sort((a, b) => b.ms - a.ms)
      .slice(0, SUMMARY_SLOWEST_REPOSITORIES)
      .forEach((entry) => listed.add(entry.position));
    this.repositories.forEach((repository, position) => {
      if (!listed.has(position)) return;
      const fields = [`index=${repository.index}`];
      const report = repository.report;
      if (report) {
        const count = (key: string, value: number | null) => {
          if (value !== null) fields.push(`${key}=${value}`);
        };
        const ms = (key: string, value: number | null) => {
          if (value !== null) fields.push(`${key}=${value}ms`);
        };
        count("tracked", report.trackedFiles);
        count("changed", report.changedFiles);
        count("untracked", report.untrackedFiles);
        ms("statusRead", report.statusReadMs);
        ms("statusRefresh", report.statusRefreshMs);
        ms("statusWorktrees", report.statusWorktreesMs);
        ms("statusIndex", report.statusIndexMs);
        ms("statusUntracked", report.statusUntrackedMs);
        if (report.statusIndexWritten !== null) {
          fields.push(`statusIndexWritten=${report.statusIndexWritten ? 1 : 0}`);
        }
      }
      if (repository.cleanup !== "none") fields.push(`cleanup=${repository.cleanup}`);
      parts.push(`repo${position + 1}[${fields.join(",")}]`);
    });
    if (this.repositories.length > listed.size) {
      parts.push(`repos+${this.repositories.length - listed.size}more`);
    }
    return parts.join(" ");
  }

  /** The summary as a log-line suffix; empty before discovery ran, so early failures keep their old shape. */
  suffix(): string {
    return this.discovery === "pending" ? "" : ` ${this.summary()}`;
  }
}

/**
 * True when a workspace-relative FILE path lives INSIDE a residue dir — i.e. a
 * residue dir is one of its ANCESTOR segments (not the leaf), so the file is
 * churn/machine content never worth an after-image. `.config/xfce4/xfconf/…` and
 * `.config/mimeapps.list` → true; a root FILE literally named `.config` (a user
 * config the seed edits) → false (single segment, no residue ancestor); and
 * `.github/x.yml`, `.gitignore` → false (`.github`/`.gitignore` are not residue).
 * Matches the tree-BFS collapse (which collapses residue DIR nodes) so the
 * Changes tab and the tree agree on what is workspace content.
 */
export function isUnderResidueDir(wsPath: string): boolean {
  const segments = wsPath.split("/");
  // Check ancestors only (every segment except the leaf): the leaf is the file
  // itself; a residue-named file at the root is still legitimate content.
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (seg && RESIDUE_DIR_SET.has(seg)) return true;
  }
  return false;
}

/**
 * The box is being torn down under us (Modal reclaim / reaper drain / terminate)
 * — NOT a single file vanishing. Every subsequent op will fail too, so the
 * capture must ABORT (throw) rather than skip-and-continue, so it never commits a
 * bogus empty/partial revision for a dead box. Matched loosely so a provider
 * wording tweak still classifies. (The real fix for this is keeping the box
 * pinned through the capture window — sandbox-resume / agent-turn lease
 * heartbeat; this classifier only guarantees we fail HONESTLY if it still races.)
 */
export function isBoxExitingError(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  return (
    msg.includes("container exiting") ||
    msg.includes("container is exiting") ||
    msg.includes("container exited") ||
    msg.includes("sandbox has been terminated") ||
    msg.includes("sandbox is not running") ||
    msg.includes("sandbox has terminated") ||
    msg.includes("task has exited")
  );
}

/** Marker thrown when the box died mid-capture — aborts cleanly (no partial row). */
export class BoxExitingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BoxExitingError";
  }
}

/** Re-throw as a BoxExitingError when the box is gone; otherwise return null so
 *  the caller SKIPS this single entry (a vanished/unreadable file) and continues.
 *  One churning file must never kill the capture; a dead box must never yield a
 *  bogus revision. */
function classifyCaptureEntryError(error: unknown): BoxExitingError | null {
  if (isBoxExitingError(error)) {
    return new BoxExitingError(errorMessage(error));
  }
  return null;
}
const TREE_MAX_ENTRIES = 20_000; // whole-tree node cap (truncate beyond)
const TREE_MAX_DEPTH = 600; // pathological nesting cap; still one remote round-trip

// The capture row and announcement are committed together by @opengeni/db. This
// callback performs only best-effort live fanout of those already-durable events.
export type CaptureEventPublisher = (events: SessionEvent[]) => Promise<void>;

export type CaptureWorkspaceRevisionInput = {
  db: Database;
  objectStorage: ObjectStorage | null;
  settings: Settings;
  publish: CaptureEventPublisher | null;
  /** The un-proxied setupBoxSession (NOT the routing veneer). */
  session: ChannelASession;
  /**
   * Reopen the exact live provider instance as a fresh, non-owning read handle.
   * Modal sessions keep mutable exec-process bookkeeping; reusing the handle
   * that just drove model tools can strand a later capture command behind stale
   * provider state. The lease still owns the box. Capture drops this handle
   * without calling close(), which would terminate Modal's sandbox.
   */
  openReadSession?: () => Promise<ChannelASession>;
  leaseEpoch: number;
  sandboxGroupId: string;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  observability: Observability;
  /**
   * The owning turn activity's cancellation signal. Pause/Steer must preempt
   * review-cache housekeeping immediately; correctness still comes from the
   * activity plus the capture's transaction-level attempt/control/lease fences.
   */
  signal?: AbortSignal;
  /** Test-only: override keep-latest-N GC threshold (default 10). */
  keepLatest?: number;
};

type CaptureRepositoryReadResult =
  | {
      complete: true;
      status: Awaited<ReturnType<SandboxChannelAService["gitStatus"]>>;
      diff: Awaited<ReturnType<SandboxChannelAService["gitDiff"]>>;
      branchDiff?: Awaited<ReturnType<SandboxChannelAService["gitDiff"]>> | undefined;
    }
  | { complete: false; degradedReason: "repository_read_unavailable" };

type ResumableCaptureClient = {
  resume?: (state: unknown) => Promise<unknown>;
};

type StatefulCaptureSession = ChannelASession & {
  state?: unknown;
};

function captureSessionInstanceId(session: unknown): string | null {
  const state =
    session && typeof session === "object"
      ? (session as { state?: Record<string, unknown> }).state
      : undefined;
  if (!state || typeof state !== "object") return null;
  for (const value of [
    state.sandboxId,
    state.instanceId,
    state.id,
    state.hostId,
    state.containerId,
    state.workspaceRootPath,
  ]) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

/**
 * Reattach a clean SDK handle to the exact already-live Modal sandbox. Modal's
 * resume contract is a pure from-id reattach. Other providers keep the original
 * session because their generic resume contract may restore or replace a dead
 * instance, which capture does not own.
 */
export async function openFreshWorkspaceCaptureSession(input: {
  backendId: string;
  client: unknown;
  session: ChannelASession;
  expectedInstanceId: string;
}): Promise<ChannelASession> {
  if (input.backendId !== "modal") {
    return input.session;
  }
  const client = input.client as ResumableCaptureClient;
  const state = (input.session as StatefulCaptureSession).state;
  if (typeof client.resume !== "function" || state === undefined) {
    return input.session;
  }
  // The lease—not this temporary reader—owns provider teardown. Preserve the
  // exact state while explicitly removing close/terminate authority from
  // providers (Modal) that encode it in the resumed state.
  const readState =
    state !== null && typeof state === "object" ? { ...state, ownsSandbox: false } : state;
  const reopened = await client.resume(readState);
  const actualInstanceId = captureSessionInstanceId(reopened);
  if (input.expectedInstanceId.length > 0 && actualInstanceId !== input.expectedInstanceId) {
    throw new Error(
      `workspace capture reopened provider instance ${actualInstanceId ?? "unknown"}, expected ${input.expectedInstanceId}`,
    );
  }
  return reopened as ChannelASession;
}

type CaptureRepositoryReader = Pick<SandboxChannelAService, "gitStatus" | "gitDiff"> &
  Partial<Pick<SandboxChannelAService, "openPrivateGitIndex" | "closePrivateGitIndex">>;

/** One discovered repository is all-or-nothing capture authority. A provider
 * transport failure must never be represented as an authoritative empty diff.
 *
 * Status and both diffs read one private copy of the repository's index:
 * status refreshes it once and the diffs reuse that refresh, even while another
 * Git process holds the user's index lock (which would otherwise make every
 * diff refresh the whole repository again). The user's index and lock are only
 * read. The copy is removed on every path, including a cancelled or timed-out
 * capture, once the reads that use it have settled. */
export async function readCaptureRepository(
  svc: CaptureRepositoryReader,
  root: string,
  timings: CapturePhaseTimings = new CapturePhaseTimings(),
  diagnostics: CaptureDiagnostics = new CaptureDiagnostics(),
): Promise<CaptureRepositoryReadResult> {
  const repository = diagnostics.repository();
  let privateIndex: PrivateGitIndex | null = null;
  const { openPrivateGitIndex, closePrivateGitIndex } = svc;
  if (openPrivateGitIndex && closePrivateGitIndex) {
    try {
      const opened = await timings.time("private_index", () => openPrivateGitIndex.call(svc, root));
      privateIndex = opened.index;
      repository.index = opened.index ? "private" : opened.skipped;
    } catch (error) {
      const boxExiting = classifyCaptureEntryError(error);
      if (boxExiting) throw boxExiting;
      // Reading the user's index is the previous, still correct behavior.
      repository.index = "open_failed";
    }
  }
  if (privateIndex) repository.cleanup = "pending";
  try {
    return await readCaptureRepositoryWith(svc, root, timings, { privateIndex });
  } finally {
    if (privateIndex && closePrivateGitIndex) {
      const index = privateIndex;
      const closed = await timings
        .time("private_index", () => closePrivateGitIndex.call(svc, index))
        .catch(() => null);
      repository.cleanup = closed ? "ok" : "failed";
      repository.report = closed?.report ?? null;
    }
  }
}

async function readCaptureRepositoryWith(
  svc: CaptureRepositoryReader,
  root: string,
  timings: CapturePhaseTimings,
  options: { privateIndex: PrivateGitIndex | null },
): Promise<CaptureRepositoryReadResult> {
  let status: Awaited<ReturnType<SandboxChannelAService["gitStatus"]>>;
  try {
    status = await timings.time("git_status", () => svc.gitStatus({ path: root }, options));
  } catch (error) {
    const boxExiting = classifyCaptureEntryError(error);
    if (boxExiting) throw boxExiting;
    return { complete: false, degradedReason: "repository_read_unavailable" };
  }
  if (!status.isRepo) {
    return { complete: false, degradedReason: "repository_read_unavailable" };
  }
  try {
    const workingRequest = timings.time("working_diff", () =>
      svc.gitDiff(
        {
          path: root,
          staged: false,
          includeUntracked: true,
          fromRef: "HEAD",
          mergeBase: false,
          pathspec: [],
          contextLines: 3,
          maxBytesPerFile: PER_FILE_DIFF_GUARD_BYTES,
        },
        options,
      ),
    );
    // Branch capture is additive. A repository without origin/HEAD must not
    // degrade the authoritative working-tree capture.
    //
    // Untracked files are read once, by the working-tree diff. Their entries
    // depend only on the working tree, the pathspec and the per-file bound, never
    // on the diff range, and both requests use the same pathspec and bound. The
    // branch view therefore reuses them instead of re-reading every untracked
    // file (up to the combined-snapshot limit, then file by file) a second time.
    const branchRequest = Promise.resolve()
      .then(() =>
        timings.time("branch_diff", () =>
          svc.gitDiff(
            {
              path: root,
              staged: false,
              includeUntracked: false,
              fromRef: "origin/HEAD",
              // The branch's own changes, like a pull request. A plain diff against
              // origin/HEAD also lists every later change on the default branch
              // (reversed) once the checkout falls behind it.
              mergeBase: true,
              pathspec: [],
              contextLines: 3,
              maxBytesPerFile: PER_FILE_DIFF_GUARD_BYTES,
            },
            options,
          ),
        ),
      )
      .then((value) => value)
      .catch(() => null);
    // Both reads own provider commands and retained output. A failed working
    // tree must not release capture ownership while its branch sibling is
    // still collecting output or cleaning its private spool.
    const [workingResult, branchResult] = await Promise.allSettled([workingRequest, branchRequest]);
    if (workingResult.status === "rejected") throw workingResult.reason;
    const diff = workingResult.value;
    const trackedBranchDiff = branchResult.status === "fulfilled" ? branchResult.value : null;
    // Same shape the branch read returned with untracked files included: its
    // tracked entries, then the untracked entries in the order Git listed them.
    // Tracked entries never carry the `untracked` status.
    const branchDiff = trackedBranchDiff
      ? {
          ...trackedBranchDiff,
          files: [
            ...trackedBranchDiff.files.filter((file) => file.status !== "untracked"),
            ...diff.files.filter((file) => file.status === "untracked"),
          ],
        }
      : null;
    return {
      complete: true,
      status,
      diff,
      ...(branchDiff ? { branchDiff } : {}),
    };
  } catch (error) {
    const boxExiting = classifyCaptureEntryError(error);
    if (boxExiting) throw boxExiting;
    return { complete: false, degradedReason: "repository_read_unavailable" };
  }
}

let loggedStorageNullOnce = false;

/** Review work may use idle time, but must yield to the next turn. Poll durable
 * queue state rather than relying on best-effort event delivery. The capture
 * already fences every continuation on this signal; no replacement writer is
 * admitted until its caller returns. */
export async function captureWhileIdle(input: {
  hasPendingWork: () => Promise<boolean>;
  capture: (signal: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  /** Told when `hasPendingWork` throws; the capture then stops. */
  onCheckError?: (error: unknown) => void;
}): Promise<{ yielded: boolean }> {
  if (input.signal?.aborted) return { yielded: false };
  const controller = new AbortController();
  const signal = input.signal
    ? AbortSignal.any([input.signal, controller.signal])
    : controller.signal;
  let checking = false;
  let stopped = false;
  let yielded = false;
  const check = async (): Promise<void> => {
    if (checking || stopped || signal.aborted) return;
    checking = true;
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        const pending = await Promise.race([
          input.hasPendingWork(),
          new Promise<boolean>((resolve) => {
            onAbort = () => resolve(true);
            signal.addEventListener("abort", onAbort, { once: true });
            timer = setTimeout(() => resolve(true), 1_000);
          }),
        ]);
        if (pending && !stopped) {
          yielded = true;
          controller.abort();
        }
      } finally {
        clearTimeout(timer);
        if (onAbort) signal.removeEventListener("abort", onAbort);
      }
    } catch (error) {
      // A failed queue read is not permission to delay accepted user work.
      input.onCheckError?.(error);
      if (!stopped) {
        yielded = true;
        controller.abort();
      }
    } finally {
      checking = false;
    }
  };
  await check();
  if (signal.aborted) return { yielded };
  const timer = setInterval(() => void check(), 250);
  timer.unref?.();
  try {
    await input.capture(signal);
  } finally {
    stopped = true;
    clearInterval(timer);
    controller.abort();
  }
  return { yielded };
}

/**
 * Turn-end entrypoint. Gates on the flag + configured object storage, races the
 * whole capture against a 120s cap, and swallows every failure ("turn outcome
 * unaffected"). Returns void — the caller awaits it (it self-caps) and moves on
 * to release() regardless.
 */
export async function captureWorkspaceRevision(
  input: CaptureWorkspaceRevisionInput,
): Promise<void> {
  const { observability } = input;
  const stage = { value: "preflight" };
  if (input.signal?.aborted) {
    observability.incrementCounter({
      name: "opengeni_workspace_capture_total",
      labels: { result: "cancelled" },
    });
    return;
  }
  if (!input.settings.workspaceCaptureEnabled) {
    return; // flag off → capture skipped; reads fall back to live/wake (status quo)
  }
  if (!input.objectStorage) {
    if (!loggedStorageNullOnce) {
      loggedStorageNullOnce = true;
      observability.info("workspace capture skipped — object storage not configured");
    }
    observability.incrementCounter({
      name: "opengeni_workspace_capture_total",
      labels: { result: "skipped_no_storage" },
    });
    return;
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  let rejectOwnerCancellation: ((reason?: unknown) => void) | undefined;
  const ownerCancelled = input.signal
    ? new Promise<never>((_resolve, reject) => {
        rejectOwnerCancellation = reject;
      })
    : new Promise<never>(() => undefined);
  const cancelFromOwner = (): void => {
    controller.abort(input.signal?.reason);
    rejectOwnerCancellation?.(
      input.signal?.reason ?? new Error("workspace capture cancelled by its owning activity"),
    );
  };
  input.signal?.addEventListener("abort", cancelFromOwner, { once: true });
  if (input.signal?.aborted) cancelFromOwner();
  observability.incrementGauge({
    name: "opengeni_workspace_captures_inflight",
    help: "Current workspace-capture operations still resident in this worker process.",
  });
  const ownership = { keys: new Set<string>(), retain: false };
  const timings = new CapturePhaseTimings();
  const diagnostics = new CaptureDiagnostics();
  // Set once the capture has been reported failed at its deadline. Its reads
  // keep running until they settle; Git's timings for the read that held the
  // capture are only known then, so they are reported in a second line.
  let reportedDeadline = false;
  const capture = runCapture(
    input,
    { ...input, objectStorage: input.objectStorage },
    startedAt,
    controller.signal,
    stage,
    ownership,
    timings,
    diagnostics,
  ).finally(async () => {
    if (reportedDeadline) {
      observability.info(
        `workspace capture reads settled after its deadline — durationMs=${Date.now() - startedAt} phases=${timings.summary()}${diagnostics.suffix()}`,
        {
          "opengeni.session_id": input.sessionId,
          "opengeni.turn_id": input.turnId ?? "",
        },
      );
    }
    // Cleanup follows physical write settlement, even after inference resumes.
    // Unique keys cannot belong to a successor capture.
    if (!ownership.retain && ownership.keys.size > 0) {
      await safeDelete(
        input.objectStorage!,
        [...ownership.keys],
        observability,
        new AbortController().signal,
      );
    }
    observability.incrementGauge({
      name: "opengeni_workspace_captures_inflight",
      help: "Current workspace-capture operations still resident in this worker process.",
      amount: -1,
    });
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      capture,
      ownerCancelled,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`workspace capture exceeded ${CAPTURE_TIMEOUT_MS}ms`));
        }, CAPTURE_TIMEOUT_MS);
      }),
    ]);
    const durationMs = Date.now() - startedAt;
    if (durationMs >= CAPTURE_SLOW_LOG_MS) {
      // Content-free: a bounded result, fixed phase names, durations and counts.
      observability.info(
        `workspace capture slow — result=${result} durationMs=${durationMs} phases=${timings.summary()}${diagnostics.suffix()}`,
        {
          "opengeni.session_id": input.sessionId,
          "opengeni.turn_id": input.turnId ?? "",
        },
      );
    }
  } catch (error) {
    if (input.signal?.aborted) {
      observability.incrementCounter({
        name: "opengeni_workspace_capture_total",
        labels: { result: "cancelled" },
      });
      return;
    }
    // The one and only place a capture failure surfaces — as a log line, never
    // an exception past this boundary (the turn already completed).
    // Public telemetry intentionally strips arbitrary error text and unknown
    // attributes. Keep the bounded stage/reason in the message so operators can
    // distinguish a deadline from provider loss without logging file contents,
    // credentials, paths, or upstream exception messages.
    const reason = controller.signal.aborted
      ? "deadline_exceeded"
      : isBoxExitingError(error)
        ? "sandbox_exited"
        : "operation_failed";
    if (reason === "deadline_exceeded") reportedDeadline = true;
    observability.warn(
      `workspace capture failed — stage=${stage.value} reason=${reason} durationMs=${Date.now() - startedAt} phases=${timings.summary()}${diagnostics.suffix()}; review cache not updated`,
      {
        "opengeni.session_id": input.sessionId,
        "opengeni.turn_id": input.turnId ?? "",
        "error.message": errorMessage(error),
        "workspace_capture.duration_ms": Date.now() - startedAt,
        "workspace_capture.stage": stage.value,
      },
    );
    observability.incrementCounter({
      name: "opengeni_workspace_capture_total",
      labels: { result: "failed" },
    });
  } finally {
    if (timer) clearTimeout(timer);
    input.signal?.removeEventListener("abort", cancelFromOwner);
    controller.abort();
  }
}

// The strongly-typed inner run (objectStorage proven non-null by the caller).
async function runCapture(
  input: CaptureWorkspaceRevisionInput,
  ctx: CaptureWorkspaceRevisionInput & { objectStorage: ObjectStorage },
  startedAt: number,
  signal: AbortSignal,
  stage: { value: string },
  ownership: { keys: Set<string>; retain: boolean },
  timings: CapturePhaseTimings,
  diagnostics: CaptureDiagnostics,
): Promise<CaptureResult> {
  const ownedKeys = ownership.keys;
  const { observability } = input;
  const storage = ctx.objectStorage;
  const keepN = input.keepLatest ?? KEEP_LATEST_REVISIONS;
  stage.value = "open_read_session";
  const openReadSession = input.openReadSession;
  const readSession = openReadSession
    ? await timings.time("open_read_session", openReadSession)
    : input.session;
  throwIfCaptureAborted(signal);
  // Reads only — no emitter (we publish the announce ourselves after commit).
  const svc = new SandboxChannelAService({
    session: readSession,
    leaseEpoch: input.leaseEpoch,
    signal,
  });

  // Resolve the previous revision before discovery so even a failed discovery
  // can commit a monotonic, explicit degraded marker. That marker becomes the
  // newest read result and prevents an older successful capture from being
  // mistaken for the current turn's authoritative workspace state.
  stage.value = "load_previous_capture";
  const prev = await timings.time("load_previous_capture", () =>
    latestWorkspaceCapture(input.db, input.workspaceId, input.sessionId),
  );
  throwIfCaptureAborted(signal);
  const revision = (prev?.revision ?? -1) + 1;

  // ── 1. per-repo status + diff, union the touched set ──────────────────────
  stage.value = "repository_discovery";
  const discovery = await timings.time("repository_discovery", () =>
    svc.detectReposDetailed({ hostPressure: true }),
  );
  diagnostics.hostPressure = discovery.hostPressure ?? null;
  diagnostics.discovery = discovery.complete
    ? "ok"
    : (discovery.degradedReason ?? "command_failed");
  throwIfCaptureAborted(signal);
  if (process.env.OPENGENI_TEST_SCENARIO === "sandbox") {
    console.log(
      `[sandbox-e2e] capture discovery complete=${discovery.complete} repos=${JSON.stringify(discovery.repos)} degraded=${discovery.degradedReason ?? "none"}`,
    );
  }
  if (!discovery.complete) {
    const reason = captureDegradedReason(discovery.degradedReason);
    return await timings.time("database_commit", () =>
      persistDegradedCapture(
        input,
        startedAt,
        signal,
        revision,
        reason,
        discovery.repos.length,
        () => `phases=${timings.summary()}${diagnostics.suffix()}`,
      ),
    );
  }
  const repoRoots = discovery.repos;
  const repos: WorkspaceCaptureRepo[] = [];
  // workspace-relative path → touched-file descriptor
  const touched = new Map<string, { status: GitFileStatusCode; deleted: boolean }>();
  let additions = 0;
  let deletions = 0;

  for (const root of repoRoots) {
    stage.value = "repository_read";
    throwIfCaptureAborted(signal);
    // Repository discovery defines the authoritative set. Once a root is in
    // that set, status/diff failure must degrade the entire revision rather than
    // publish a partial or false-empty change surface. Box death still aborts
    // through the outer best-effort boundary.
    const repository = await readCaptureRepository(svc, root, timings, diagnostics);
    throwIfCaptureAborted(signal);
    if (!repository.complete) {
      const degradedReason = repository.degradedReason;
      return await timings.time("database_commit", () =>
        persistDegradedCapture(
          input,
          startedAt,
          signal,
          revision,
          degradedReason,
          repoRoots.length,
          () => `phases=${timings.summary()}${diagnostics.suffix()}`,
        ),
      );
    }
    const { status, diff, branchDiff } = repository;
    // Drop residue churn from the review diff too. On a desktop box the seed's
    // `git add -A` in $HOME commits ~/.config/xfce4/* into HEAD, so `git diff HEAD`
    // lists the continuously-rewritten desktop dotfiles as changed — noise the
    // Changes tab must not show. The status/after-image loop already excludes them
    // (isUnderResidueDir); exclude them here so the diff surface agrees.
    const diffFiles = diff.files.filter((f) => !isUnderResidueDir(joinRepoPath(root, f.path)));
    // Also drop residue-only status entries below; status.files is filtered in the
    // touched loop (isUnderResidueDir), so `status: status.files` would still carry
    // residue rows — filter for a consistent captured status surface.
    const statusFiles = status.files.filter((f) => !isUnderResidueDir(joinRepoPath(root, f.path)));
    repos.push({
      root,
      head: status.head,
      headOid: status.headOid ?? null,
      detached: status.detached,
      upstream: status.upstream,
      ahead: status.ahead,
      behind: status.behind,
      status: statusFiles,
      diff: diffFiles,
      ...(branchDiff
        ? {
            branchDiff: branchDiff.files.filter(
              (f) => !isUnderResidueDir(joinRepoPath(root, f.path)),
            ),
          }
        : {}),
    });
    for (const f of diffFiles) {
      additions += f.additions;
      deletions += f.deletions;
    }
    for (const f of status.files) {
      const wsPath = joinRepoPath(root, f.path);
      // Skip desktop/system residue churn (~/.config/xfce4/…): on a desktop box
      // the workspace root is $HOME, so git reports the continuously-rewritten
      // XFCE/cache dotfiles as untracked. They are never review content — dropping
      // them here keeps the after-image loop off churn AND matches the tree BFS's
      // residue collapse (Changes tab and tree agree on what is workspace content).
      if (isUnderResidueDir(wsPath)) continue;
      touched.set(wsPath, {
        status: statusCodeOf(f),
        deleted: f.worktree === "deleted" || f.index === "deleted",
      });
    }
  }

  // Previous revision (for the empty-turn gate + revision assignment). The gate
  // itself fires AFTER the after-image loop, once the change fingerprint is known
  // (§10.1 / B3): uncommitted changes persist in the box across turns, so a
  // literal "skip when git status is clean" gate would re-capture an identical
  // dirty tree on every read-only turn. Instead we skip when the change surface
  // is byte-identical to the previous revision — "no new revision when nothing
  // changed" holds even with a persistently dirty tree, and content-addressed
  // blobs dedupe against the latest retained capture. This preserves empty-turn revision behavior
  // while correctly handling a persistently dirty tree.
  // ── 3. after-images of touched files (size-gated), content-addressed ───────
  const files: WorkspaceCaptureFile[] = [];
  const blobKeys = new Set<string>();
  const captureId = crypto.randomUUID();
  // A predecessor GC plan keeps the latest revision's refs. Never reuse refs
  // from older revisions: an already-issued delete may still target those.
  const retainedRefs = retainedCaptureBlobRefs(
    input.workspaceId,
    input.sessionId,
    prev?.blobKeys ?? [],
  );
  const storedKeys = new Set(retainedRefs.values());
  let totalBytes = 0;
  let tooLargeCount = 0;
  let binaryCount = 0;

  for (const [wsPath, info] of touched) {
    stage.value = "file_read";
    throwIfCaptureAborted(signal);
    if (info.deleted) {
      files.push({
        path: wsPath,
        status: "deleted",
        hash: null,
        baseHash: null,
        contentRef: null,
        sizeBytes: 0,
        isBinary: false,
        tooLarge: false,
        deleted: true,
      });
      continue;
    }
    // Always request base64 so we get raw bytes uniformly (text or binary) for
    // content-addressing. maxBytes caps the read at the 5MB guard; `truncated`
    // means the file is ≥5MB → we record a tooLarge marker (no content blob).
    //
    // Per-file resilience: a file the box reported as changed can VANISH or turn
    // unreadable between git-status and this read (fs churn, a follow-up mutation,
    // a race). That must NEVER abort the whole capture — skip the one entry and
    // keep the rest. A box-death error is different: it aborts (BoxExitingError),
    // because every remaining read would fail too and we must not commit a partial
    // revision for a dead box.
    let read: Awaited<ReturnType<typeof svc.fsRead>>;
    try {
      read = await timings.time("file_read", () =>
        svc.fsRead({
          path: wsPath,
          encoding: "base64",
          maxBytes: PER_FILE_CONTENT_GUARD_BYTES,
        }),
      );
      throwIfCaptureAborted(signal);
    } catch (error) {
      if (signal.aborted) throw error;
      const boxExiting = classifyCaptureEntryError(error);
      if (boxExiting) throw boxExiting;
      continue; // vanished/unreadable single file — omit it, capture continues
    }
    if (read.truncated) {
      tooLargeCount += 1;
      files.push({
        path: wsPath,
        status: info.status,
        hash: null,
        baseHash: null,
        contentRef: null,
        sizeBytes: read.sizeBytes,
        isBinary: read.isBinary,
        tooLarge: true,
        deleted: false,
      });
      continue;
    }
    const bytes = Buffer.from(read.content, "base64");
    const hash = sha256(bytes);
    const contentRef =
      retainedRefs.get(hash) ?? blobKey(input.workspaceId, input.sessionId, `${captureId}/${hash}`);
    if (read.isBinary) binaryCount += 1;
    if (!blobKeys.has(contentRef)) {
      totalBytes += bytes.byteLength;
      // Never publish a revision exceeding the whole-capture byte limit.
      if (totalBytes > WHOLE_CAPTURE_GUARD_BYTES) {
        observability.warn("workspace capture skipped — whole-capture guard tripped", {
          "opengeni.session_id": input.sessionId,
          "workspace_capture.total_bytes": totalBytes,
        });
        observability.incrementCounter({
          name: "opengeni_workspace_capture_total",
          labels: { result: "guard_tripped" },
        });
        return "guard_tripped";
      }
    }
    blobKeys.add(contentRef);
    if (!storedKeys.has(contentRef)) {
      stage.value = "content_upload";
      ownedKeys.add(contentRef);
      await timings.time("content_upload", () =>
        storage.putObject({
          key: contentRef,
          contentType: "application/octet-stream",
          body: bytes,
        }),
      );
      throwIfCaptureAborted(signal);
      storedKeys.add(contentRef);
    }
    files.push({
      // baseHash (git HEAD blob sha) is intentionally null in M1: the wake-on-edit
      // flush guard (M3/C2) compares live content against the after-image `hash`,
      // not the HEAD blob, so baseHash is not load-bearing yet. Populating it would
      // cost an extra per-file round-trip at turn end (latency risk #1). Deferred.
      path: wsPath,
      status: info.status,
      hash,
      baseHash: null,
      contentRef,
      sizeBytes: bytes.byteLength,
      isBinary: read.isBinary,
      tooLarge: false,
      deleted: false,
    });
  }

  // ── 4. empty-turn gate (B3) ───────────────────────────────
  // Skip when the change surface is byte-identical to the previous revision.
  // New writes use unique keys; reused refs belong to the latest retained revision.
  // An unchanged dirty turn therefore performs no object-storage writes.
  // Each file is read once and its exact bytes are hashed and uploaded together;
  // peak memory remains one guarded file rather than the entire workspace.
  const fingerprint = changeFingerprint(repos, files);
  if (prev && prev.stats.fingerprint === fingerprint) {
    observability.incrementCounter({
      name: "opengeni_workspace_capture_total",
      labels: { result: "skipped_empty" },
    });
    return "skipped_empty";
  }

  // ── 5. tree index (one bounded listing; residue dirs pruned at source) ─────
  stage.value = "tree_index";
  const tree = await timings.time("tree_index", () => buildTreeIndex(svc, startedAt, signal));
  throwIfCaptureAborted(signal);

  // ── 6. PUT blobs + manifest (F9: all writes BEFORE any delete) ─────────────
  // Key the manifest by the turn (one capture per turn) so the key is known
  // before commit. Unique capture namespaces make late deletes safe across workers.
  // The tree index travels inside the manifest (`treeIndex`), which is what every
  // reader uses, so no separate tree object is written. Rows from older releases
  // may still carry a tree_index_key; GC and account deletion keep removing those.
  const turnKey = `${input.turnId}/${captureId}`;
  const manifestKey = `workspace-captures/${input.workspaceId}/${input.sessionId}/manifests/${turnKey}.json`;

  // ── 7. serialize the exact uploaded after-images ──────────────────────────
  const capturedAt = new Date();
  const stats: WorkspaceCaptureStats = {
    repoCount: repos.length,
    fileCount: files.length,
    additions,
    deletions,
    totalBytes,
    tooLargeCount,
    binaryCount,
    treeEntryCount: tree.entryCount,
    treeTruncated: tree.truncated,
    durationMs: 0, // filled after tree/content writes, before manifest serialization
    fingerprint,
  };
  const manifest: WorkspaceCaptureManifest = {
    version: 1,
    revision,
    capturedAt: capturedAt.toISOString(),
    turnId: input.turnId,
    leaseEpoch: input.leaseEpoch,
    treeIndex: tree.root,
    treeTruncated: tree.truncated,
    repos,
    files,
    stats,
  };
  stats.durationMs = Date.now() - startedAt;
  const manifestBytes = serializeCaptureManifest(manifest);
  if (!manifestBytes) {
    // Even without diff hunks the manifest exceeds what readers can parse.
    // Never publish it; the workbench keeps reading the workspace live.
    observability.warn("workspace capture skipped — manifest guard tripped", {
      "opengeni.session_id": input.sessionId,
      "workspace_capture.repo_count": repos.length,
    });
    observability.incrementCounter({
      name: "opengeni_workspace_capture_total",
      labels: { result: "guard_tripped" },
    });
    return "guard_tripped";
  }
  stage.value = "manifest_upload";
  ownedKeys.add(manifestKey);
  await timings.time("manifest_upload", () =>
    storage.putObject({
      key: manifestKey,
      contentType: "application/json",
      body: manifestBytes,
    }),
  );
  throwIfCaptureAborted(signal);
  const sizeBytes = totalBytes + manifestBytes.byteLength;

  // ── 8. epoch-fenced insert (superseded lease → zero rows) ─────────────────
  stage.value = "database_commit";
  // A transport failure during commit has an unknown outcome: retain rather
  // than risk deleting a published review. A definite rejected commit is safe.
  ownership.retain = true;
  const inserted = await timings.time("database_commit", () =>
    insertWorkspaceCapture(input.db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      attemptId: input.attemptId,
      sandboxGroupId: input.sandboxGroupId,
      expectedEpoch: input.leaseEpoch,
      revision,
      manifestKey,
      blobKeys: [...blobKeys],
      sizeBytes,
      stats,
      capturedAt,
    }),
  );
  ownership.retain = inserted !== null;
  if (process.env.OPENGENI_TEST_SCENARIO === "sandbox") {
    console.log(
      `[sandbox-e2e] capture commit inserted=${Boolean(inserted)} revision=${revision} epoch=${input.leaseEpoch} group=${input.sandboxGroupId}`,
    );
  }
  throwIfCaptureAborted(signal);
  if (!inserted) {
    // Lease superseded/released between capture and commit. Best-effort clean up
    // the turn-keyed blobs we just PUT. The finalizer also cleans newly owned
    // content blobs, leaving reused refs untouched; never throw.
    observability.incrementCounter({
      name: "opengeni_workspace_capture_total",
      labels: { result: "superseded" },
    });
    await safeDelete(storage, [manifestKey], observability, signal);
    return "superseded";
  }

  if (input.publish) {
    await input.publish(inserted.events).catch(() => undefined);
  }

  // ── 9. inline keep-latest-N GC (best-effort; F9 — after the commit) ────────
  stage.value = "garbage_collection";
  let gcDeleted = 0;
  try {
    await timings.time("garbage_collection", async () => {
      throwIfCaptureAborted(signal);
      const plan = await planWorkspaceCaptureGc(input.db, {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        keepN,
      });
      throwIfCaptureAborted(signal);
      if (plan.evictedRowIds.length > 0) {
        await safeDelete(
          storage,
          [...plan.deleteBlobKeys, ...plan.deletePerRevisionKeys],
          observability,
          signal,
        );
        throwIfCaptureAborted(signal);
        gcDeleted = await deleteWorkspaceCaptureRows(input.db, {
          workspaceId: input.workspaceId,
          rowIds: plan.evictedRowIds,
        });
        throwIfCaptureAborted(signal);
        observability.incrementCounter({
          name: "opengeni_workspace_capture_gc_deletions_total",
          amount: gcDeleted,
        });
      }
    });
  } catch (gcError) {
    if (signal.aborted) throw gcError;
    // GC is storage hygiene — a failure never affects the just-committed capture.
    observability.warn("workspace capture GC failed — capture unaffected", {
      "opengeni.session_id": input.sessionId,
      "error.message": errorMessage(gcError),
    });
  }

  // ── 10. observe completion ────────────────────────────────────────────────
  recordWorkspaceCaptureCompleted(observability, Date.now() - startedAt);
  return "ok";
}

/** Count one committed logical capture and observe its end-to-end duration. */
export function recordWorkspaceCaptureCompleted(
  observability: Pick<Observability, "incrementCounter" | "observeHistogram">,
  durationMs: number,
): void {
  observability.incrementCounter({
    name: "opengeni_workspace_capture_total",
    labels: { result: "ok" },
  });
  // Distinct from the physical `opengeni_workspace_capture_duration_seconds`
  // {backend,outcome} histogram the runtime hook records in this same
  // registry: one name cannot carry two label sets.
  observability.observeHistogram({
    name: "opengeni_workspace_capture_revision_duration_seconds",
    help: "Turn-end logical workspace revision capture duration for committed revisions.",
    value: durationMs / 1000,
  });
}

// ── helpers ──────────────────────────────────────────────────────────────────

function captureDegradedReason(
  reason: RepositoryDiscoveryDegradedReason | null,
): WorkspaceCaptureDegradedReason {
  switch (reason) {
    case "command_timed_out":
      return "repository_discovery_timed_out";
    case "result_limit_exceeded":
      return "repository_discovery_result_limit_exceeded";
    case "command_failed":
    default:
      return "repository_discovery_command_failed";
  }
}

async function persistDegradedCapture(
  input: CaptureWorkspaceRevisionInput,
  startedAt: number,
  signal: AbortSignal,
  revision: number,
  reason: WorkspaceCaptureDegradedReason,
  discoveredRepoCount: number,
  describe: () => string,
): Promise<CaptureResult> {
  const capturedAt = new Date();
  const stats = {
    degradedReason: reason,
    discoveredRepoCount,
    durationMs: Date.now() - startedAt,
  };
  const inserted = await insertFailedWorkspaceCapture(input.db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    attemptId: input.attemptId,
    sandboxGroupId: input.sandboxGroupId,
    expectedEpoch: input.leaseEpoch,
    revision,
    stats,
    capturedAt,
  });
  throwIfCaptureAborted(signal);
  if (!inserted) {
    input.observability.incrementCounter({
      name: "opengeni_workspace_capture_total",
      labels: { result: "superseded" },
    });
    return "superseded";
  }
  const discoveryFailure = reason.startsWith("repository_discovery_");
  const result = discoveryFailure ? "degraded_repository_discovery" : "degraded_repository_read";
  // Public telemetry keeps the message but drops unknown attributes, so the
  // bounded reason and the content-free diagnostics travel in the message.
  input.observability.warn(
    `${
      discoveryFailure
        ? "workspace capture degraded — repository discovery incomplete"
        : "workspace capture degraded — repository read incomplete"
    } — reason=${reason} repos=${discoveredRepoCount} durationMs=${Date.now() - startedAt} ${describe()}`,
    {
      "opengeni.session_id": input.sessionId,
      "opengeni.turn_id": input.turnId ?? "",
      "workspace_capture.degraded_reason": reason,
      "workspace_capture.discovered_repo_count": discoveredRepoCount,
    },
  );
  input.observability.incrementCounter({
    name: "opengeni_workspace_capture_total",
    labels: { result },
  });
  if (input.publish) {
    await input.publish(inserted.events).catch(() => undefined);
  }
  return result;
}

function throwIfCaptureAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new Error("workspace capture cancelled after its deadline");
  }
}

function statusCodeOf(f: GitFileStatus): GitFileStatusCode {
  return f.worktree ?? f.index ?? "modified";
}

/**
 * sha256 over the CHANGE SURFACE only — per-file (path, status, hash, deleted,
 * tooLarge), exact HEAD identity, the working diff summary, and exact committed
 * branch changes.
 * Deliberately excludes the tree index and file mtimes (which drift without a
 * real change) so two turns that leave the workspace in the same state produce
 * the same fingerprint (the empty-turn gate). Order-independent (sorted).
 */
export function changeFingerprint(
  repos: WorkspaceCaptureRepo[],
  files: WorkspaceCaptureFile[],
): string {
  const fileParts = files
    .map((f) => `${f.path}|${f.status}|${f.hash ?? ""}|${f.deleted ? 1 : 0}|${f.tooLarge ? 1 : 0}`)
    .sort();
  const branchDiffPart = (diff: WorkspaceCaptureRepo["diff"][number]): string =>
    JSON.stringify([
      diff.path,
      diff.oldPath,
      diff.status,
      diff.isBinary,
      diff.isImage,
      diff.additions,
      diff.deletions,
      diff.truncated,
      diff.hunks.map((hunk) => [
        hunk.oldStart,
        hunk.oldLines,
        hunk.newStart,
        hunk.newLines,
        hunk.header,
        hunk.lines.map((line) => [line.type, line.oldNo, line.newNo, line.text]),
      ]),
    ]);
  const repoParts = repos
    .map((repo) => {
      const workingDiff = repo.diff
        .map(
          (diff) =>
            `${diff.path}:${diff.status}:${diff.additions}:${diff.deletions}:${diff.truncated ? 1 : 0}`,
        )
        .sort();
      const branchDiff =
        repo.branchDiff === undefined ? null : repo.branchDiff.map(branchDiffPart).sort();
      return JSON.stringify([
        repo.root,
        repo.head,
        repo.headOid ?? null,
        repo.ahead,
        workingDiff,
        branchDiff,
      ]);
    })
    .sort();
  return sha256(utf8(JSON.stringify({ files: fileParts, repos: repoParts })));
}

/** Join a repo-root-relative path onto its workspace-relative repo root. */
export function joinRepoPath(repoRoot: string, repoRelPath: string): string {
  if (!repoRoot || repoRoot === "" || repoRoot === ".") return repoRelPath;
  return `${repoRoot.replace(/\/+$/, "")}/${repoRelPath}`;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function utf8(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

/**
 * Serialize a manifest within the published manifest bound. Diff hunks are the
 * only unbounded part of a manifest (many repositories, each with thousands of
 * changed files), so when the whole manifest would exceed `maxBytes` the largest
 * hunk lists are shed — branch comparisons before the working tree — and their
 * entries kept as `truncated` (paths, status and line counts stay; the review
 * opens that file live). Returns null when even the hunk-free manifest does not
 * fit; the caller then skips the revision like the other whole-capture guards.
 *
 * Costs are measured per hunk list so an oversized manifest is never
 * serialized as one string.
 */
export function serializeCaptureManifest(
  manifest: WorkspaceCaptureManifest,
  maxBytes: number = WORKSPACE_CAPTURE_MANIFEST_MAX_BYTES,
): Uint8Array | null {
  type Candidate = { repo: number; branch: boolean; index: number; cost: number };
  const candidates: Candidate[] = [];
  let hunkBytes = 0;
  const shed = (entries: WorkspaceCaptureRepo["diff"]) =>
    entries.map((entry) => (entry.hunks.length === 0 ? entry : { ...entry, hunks: [] }));
  const skeleton: WorkspaceCaptureManifest = {
    ...manifest,
    repos: manifest.repos.map((repo, repoIndex) => {
      for (const [branch, entries] of [
        [false, repo.diff],
        [true, repo.branchDiff ?? []],
      ] as const) {
        entries.forEach((entry, index) => {
          if (entry.hunks.length === 0) return;
          // `"hunks":[...]` versus `"hunks":[]`: the brackets stay either way.
          const cost = utf8(JSON.stringify(entry.hunks)).byteLength - 2;
          hunkBytes += cost;
          candidates.push({ repo: repoIndex, branch, index, cost });
        });
      }
      return {
        ...repo,
        diff: shed(repo.diff),
        ...(repo.branchDiff ? { branchDiff: shed(repo.branchDiff) } : {}),
      };
    }),
  };
  if (candidates.length === 0) {
    const bytes = utf8(JSON.stringify(manifest));
    return bytes.byteLength <= maxBytes ? bytes : null;
  }
  const skeletonBytes = utf8(JSON.stringify(skeleton)).byteLength;
  if (skeletonBytes > maxBytes) return null;
  let excess = skeletonBytes + hunkBytes - maxBytes;
  if (excess <= 0) return utf8(JSON.stringify(manifest));
  candidates.sort(
    (a, b) =>
      Number(b.branch) - Number(a.branch) ||
      b.cost - a.cost ||
      a.repo - b.repo ||
      a.index - b.index,
  );
  const dropped = new Set<string>();
  for (const candidate of candidates) {
    if (excess <= 0) break;
    dropped.add(`${candidate.repo}:${candidate.branch ? "b" : "w"}:${candidate.index}`);
    excess -= candidate.cost;
  }
  const bound = (repoIndex: number, branch: boolean, entries: WorkspaceCaptureRepo["diff"]) =>
    entries.map((entry, index) =>
      dropped.has(`${repoIndex}:${branch ? "b" : "w"}:${index}`)
        ? { ...entry, hunks: [], truncated: true }
        : entry,
    );
  const bytes = utf8(
    JSON.stringify({
      ...manifest,
      repos: manifest.repos.map((repo, repoIndex) => ({
        ...repo,
        diff: bound(repoIndex, false, repo.diff),
        ...(repo.branchDiff ? { branchDiff: bound(repoIndex, true, repo.branchDiff) } : {}),
      })),
    }),
  );
  return bytes.byteLength <= maxBytes ? bytes : null;
}

/** Content-addressed after-image blob key, optionally in a unique capture namespace. */
export function blobKey(workspaceId: string, sessionId: string, sha256Hex: string): string {
  return `workspace-captures/${workspaceId}/${sessionId}/blobs/${sha256Hex}`;
}

/** Only pass the latest retained revision's keys: older refs may be under deletion. */
export function retainedCaptureBlobRefs(
  workspaceId: string,
  sessionId: string,
  latestKeys: string[],
): Map<string, string> {
  const prefix = blobKey(workspaceId, sessionId, "");
  const refs = new Map<string, string>();
  for (const key of latestKeys) {
    if (!key.startsWith(prefix)) continue;
    const match = /^(?:[0-9a-f-]{36}\/)?([0-9a-f]{64})$/.exec(key.slice(prefix.length));
    if (match?.[1]) refs.set(match[1], key);
  }
  return refs;
}

async function safeDelete(
  storage: ObjectStorage,
  keys: string[],
  observability: Observability,
  signal: AbortSignal,
): Promise<void> {
  for (const key of keys) {
    throwIfCaptureAborted(signal);
    await storage.deleteObject(key).catch((error) => {
      observability.warn("workspace capture blob delete failed (orphan left; capture unaffected)", {
        "storage.key": key,
        "error.message": errorMessage(error),
      });
    });
  }
}

/**
 * Build the workspace tree index in ONE remote filesystem round-trip. Channel-A
 * prunes residue directories inside `find` while still emitting their collapsed
 * node, so node_modules cannot consume the authored-file budget. The former
 * serial per-directory BFS took 55.8 seconds for a 4,522-entry production tree
 * and blocked Steer cancellation. This path is bounded by entry count, nesting
 * depth, the outer capture deadline, and the owning activity's cancellation.
 */
async function buildTreeIndex(
  svc: SandboxChannelAService,
  startedAt: number,
  signal: AbortSignal,
): Promise<{ root: FsTreeNode; entryCount: number; truncated: boolean }> {
  throwIfCaptureAborted(signal);
  if (Date.now() - startedAt > CAPTURE_TIMEOUT_MS - 5_000) {
    throw new Error("workspace capture tree index reached its deadline before listing");
  }
  let listing: Awaited<ReturnType<typeof svc.fsListPruned>>;
  try {
    listing = await svc.fsListPruned(
      {
        path: "",
        depth: TREE_MAX_DEPTH,
        maxEntries: TREE_MAX_ENTRIES,
        includeHidden: true,
      },
      RESIDUE_DIRS,
    );
    throwIfCaptureAborted(signal);
  } catch (error) {
    if (isBoxExitingError(error)) {
      throw new BoxExitingError(errorMessage(error));
    }
    throw error;
  }

  let entryCount = 0;
  let depthTruncated = false;
  const stack = [...(listing.root.children ?? [])];
  while (stack.length > 0) {
    const node = stack.pop()!;
    entryCount += 1;
    if (node.type !== "dir") continue;
    if (RESIDUE_DIR_SET.has(node.name)) {
      node.truncated = true;
      node.children = [];
      continue;
    }
    if (node.path.split("/").length >= TREE_MAX_DEPTH) {
      node.truncated = true;
      depthTruncated = true;
      continue;
    }
    stack.push(...(node.children ?? []));
  }
  return {
    root: listing.root,
    entryCount,
    truncated: listing.truncated || depthTruncated,
  };
}
