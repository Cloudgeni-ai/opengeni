// The one owner of compute sandboxes nothing durable names any more.
//
// The control service is the inventory: every sandbox Opengeni creates carries its
// deployment's gateway, workspace, sandbox group and enrollment in its metadata.
// A sandbox whose enrollment is no longer the live box of its group (a create
// whose answer was lost, a cleanup that failed, a worker that crashed between
// create and commit, a workspace deleted with everything in it) has its
// enrollment revoked and is deleted here. Nothing on this path messages its agent,
// so the sweep never wakes or keeps awake a sleeping sandbox.
//
// A sandbox Opengeni's records still name can have no use left either: every
// chat that works in it is archived. The sweep asks for the end of such a
// sandbox's group, and the lease's own drain then deletes it as it does when
// its chats are deleted.

import type { ComputeControlClient, ComputeSandboxView } from "./control";

/**
 * How long a create the control service has never seen may still arrive there, and how
 * long a new sandbox may wait for its create to commit. Nothing younger is
 * treated as abandoned.
 */
export const UNSEEN_CREATE_SETTLE_MS = 10 * 60_000;

/** The metadata a compute create stamps on its sandbox. */
export const COMPUTE_METADATA = {
  gateway: "opengeni_gateway",
  workspaceId: "opengeni_workspace_id",
  sandboxGroupId: "opengeni_sandbox_group_id",
  enrollmentId: "opengeni_enrollment_id",
} as const;

/** The Opengeni identity of one compute sandbox, from its create's metadata. */
export type ComputeSandboxIdentity = {
  sandboxId: string;
  workspaceId: string;
  sandboxGroupId: string;
  enrollmentId: string;
};

/** Deletions per sweep, so one pass stays short; the next pass continues. */
export const COMPUTE_ORPHAN_SWEEP_LIMIT = 50;

export type ComputeOrphanSweepResult = {
  examined: number;
  deleted: ComputeSandboxIdentity[];
  /** Named sandboxes whose group's end was asked for (see `endIfUnused`). */
  ended: ComputeSandboxIdentity[];
  failed: number;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function identityOf(view: ComputeSandboxView): ComputeSandboxIdentity | null {
  const workspaceId = view.metadata?.[COMPUTE_METADATA.workspaceId];
  const sandboxGroupId = view.metadata?.[COMPUTE_METADATA.sandboxGroupId];
  const enrollmentId = view.metadata?.[COMPUTE_METADATA.enrollmentId];
  // Opengeni names everything with UUIDs; anything else is not its sandbox.
  if (![workspaceId, sandboxGroupId, enrollmentId].every((id) => id && UUID.test(id))) {
    return null;
  }
  if (!workspaceId || !sandboxGroupId || !enrollmentId) return null;
  // The agent the sandbox runs is the enrollment its create named.
  if (view.agent && (view.agent.agent !== enrollmentId || view.agent.workspace !== workspaceId)) {
    return null;
  }
  return { sandboxId: view.id, workspaceId, sandboxGroupId, enrollmentId };
}

/** Orphans handled at once, so one stalled delete never holds up the rest. */
export const COMPUTE_ORPHAN_SWEEP_CONCURRENCY = 8;

/** Sandboxes of one workspace one batch read (`inUse`) asks about at most. */
export const COMPUTE_ORPHAN_SWEEP_BATCH = 200;

/** How long a candidate whose cleanup failed sits out, doubling per failure. */
export const COMPUTE_ORPHAN_RETRY_BASE_MS = 10 * 60_000;
export const COMPUTE_ORPHAN_RETRY_MAX_MS = 60 * 60_000;

/**
 * What one sweeper carries from pass to pass, so every listed sandbox is
 * reached in turn: each pass resumes after the last candidate the previous one
 * reached (wrapping around), and a candidate whose cleanup failed sits out a
 * growing interval instead of using up the next pass. Kept in memory; a fresh
 * sweeper simply starts at the oldest sandbox.
 */
export type ComputeOrphanSweepProgress = {
  cursor: string | undefined;
  failures: Map<string, { count: number; retryAtMs: number }>;
};

export function createComputeOrphanSweepProgress(): ComputeOrphanSweepProgress {
  return { cursor: undefined, failures: new Map() };
}

/** A stable traversal order: oldest first, the sandbox id breaking ties. */
function traversalKey(view: Pick<ComputeSandboxView, "id" | "created_ms">): string {
  return `${String(Math.max(0, Math.floor(view.created_ms))).padStart(16, "0")}:${view.id}`;
}

/** `ordered` (sorted by key) resumed after `cursor`, wrapping around. */
function resumedAfter<T extends { key: string }>(ordered: T[], cursor: string | undefined): T[] {
  const resumeAt = cursor === undefined ? 0 : ordered.findIndex((entry) => entry.key > cursor);
  return resumeAt <= 0 ? ordered : [...ordered.slice(resumeAt), ...ordered.slice(0, resumeAt)];
}

/** Sit `id` out for a growing interval after a failed cleanup. */
function deferFailed(progress: ComputeOrphanSweepProgress, id: string, nowMs: number): void {
  const count = (progress.failures.get(id)?.count ?? 0) + 1;
  const delay = Math.min(
    COMPUTE_ORPHAN_RETRY_MAX_MS,
    COMPUTE_ORPHAN_RETRY_BASE_MS * 2 ** Math.min(count - 1, 16),
  );
  progress.failures.set(id, { count, retryAtMs: nowMs + delay });
}

/** Wait for `work`, or end as soon as `signal` aborts. */
async function untilStopped<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return await work;
  work.catch(() => {});
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => {
      const error = new Error("The compute orphan sweep was stopped.");
      // Callers that log only an error's name still say what happened.
      error.name = "ComputeOrphanSweepStopped";
      reject(error);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  stopped.catch(() => {});
  try {
    return await Promise.race([work, stopped]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** Sandboxes of one workspace asked about together, once one of them is reached. */
type InUseBatch = {
  identities: ComputeSandboxIdentity[];
  /** Null when the read failed: nothing is known, so each is checked exactly. */
  answer?: Promise<ReadonlySet<string> | null>;
};

/** `candidates` in batches of one workspace each, in traversal order. */
function inUseBatches(
  candidates: readonly { identity: ComputeSandboxIdentity }[],
): Map<string, InUseBatch> {
  const bySandbox = new Map<string, InUseBatch>();
  const open = new Map<string, InUseBatch>();
  for (const { identity } of candidates) {
    let batch = open.get(identity.workspaceId);
    if (!batch || batch.identities.length >= COMPUTE_ORPHAN_SWEEP_BATCH) {
      batch = { identities: [] };
      open.set(identity.workspaceId, batch);
    }
    batch.identities.push(identity);
    bySandbox.set(identity.sandboxId, batch);
  }
  return bySandbox;
}

/**
 * Delete every sandbox of this deployment that nothing durable names. Its
 * enrollment is revoked first and the sandbox deleted after, so the control service's
 * listing keeps the cleanup owned until both are done: a failed revoke leaves
 * everything for the next sweep, and a failed delete leaves a listed sandbox
 * whose revoked enrollment no longer names it. Enrollments whose sandbox is
 * already gone are not seen here; the worker's stale-enrollment reconcile
 * revokes those.
 *
 * `named` decides from Opengeni's own records (the enrollment is active and its
 * group's lease holds this box, or a creator is still working on the group). A
 * sandbox younger than the settle window is left alone, because its create may
 * not have committed yet. With `inUse`, most sandboxes are passed over on one
 * read per batch of their workspace's instead. That read only ever
 * leaves a sandbox alone until the next pass: whatever it does not vouch for,
 * and every sandbox of a batch whose read failed, gets the exact checks just
 * before anything is done to it. Orphans are handled a few at a time; once
 * `signal` aborts (the caller's budget or cancellation) no new one starts and
 * the checks and requests in flight are abandoned at once. Failures are counted
 * and, with `progress`, sit out a while so the candidates behind them are
 * reached.
 */
export async function sweepComputeOrphans(input: {
  control: Pick<ComputeControlClient, "list" | "delete">;
  /** This deployment's gateway URL, stamped on every sandbox it creates. */
  gateway: string;
  /**
   * Which of these sandboxes (one workspace's, at most COMPUTE_ORPHAN_SWEEP_BATCH
   * of them) the records name and a chat still uses, by id: those `named`
   * answers true for and `endIfUnused` would leave alone.
   */
  inUse?(
    workspaceId: string,
    identities: readonly ComputeSandboxIdentity[],
  ): Promise<Iterable<string>>;
  named(identity: ComputeSandboxIdentity): Promise<boolean>;
  /**
   * Asked of every sandbox the records still name: end its group when nothing
   * uses the sandbox any more (every chat of it is archived). True when the
   * end was asked for now; the lease's drain then deletes the sandbox and
   * revokes its enrollment, so the sweep itself deletes nothing here.
   */
  endIfUnused?(identity: ComputeSandboxIdentity): Promise<boolean>;
  revokeEnrollment(input: { workspaceId: string; enrollmentId: string }): Promise<void>;
  nowMs?: number;
  maxDeletions?: number;
  concurrency?: number;
  /** Stops the sweep: no new orphan starts after it aborts. Pass the same
   * signal to the control service client so the requests in flight end too. */
  signal?: AbortSignal;
  /** Carried between passes by one sweeper (see ComputeOrphanSweepProgress). */
  progress?: ComputeOrphanSweepProgress;
}): Promise<ComputeOrphanSweepResult> {
  const nowMs = input.nowMs ?? Date.now();
  const maxDeletions = input.maxDeletions ?? COMPUTE_ORPHAN_SWEEP_LIMIT;
  const concurrency = Math.max(1, input.concurrency ?? COMPUTE_ORPHAN_SWEEP_CONCURRENCY);
  const signal = input.signal;
  const progress = input.progress;
  const result: ComputeOrphanSweepResult = { examined: 0, deleted: [], ended: [], failed: 0 };
  if (signal?.aborted) return result;
  const views = await untilStopped(
    input.control.list({ [COMPUTE_METADATA.gateway]: input.gateway }),
    signal,
  );
  const ordered: { key: string; identity: ComputeSandboxIdentity }[] = [];
  const listed = new Set<string>();
  for (const view of views) {
    const identity = identityOf(view);
    if (!identity) continue;
    result.examined += 1;
    listed.add(identity.sandboxId);
    if (nowMs - view.created_ms < UNSEEN_CREATE_SETTLE_MS) continue;
    const failure = progress?.failures.get(identity.sandboxId);
    if (failure && failure.retryAtMs > nowMs) continue;
    ordered.push({ key: traversalKey(view), identity });
  }
  if (progress) {
    // A sandbox the control service no longer lists needs nothing more.
    for (const sandboxId of progress.failures.keys()) {
      if (!listed.has(sandboxId)) progress.failures.delete(sandboxId);
    }
  }
  ordered.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  // Resume after the last candidate the previous pass reached, wrapping around.
  const candidates = resumedAfter(ordered, progress?.cursor);
  const { inUse } = input;
  const batches = inUse ? inUseBatches(candidates) : undefined;
  const knownInUse = async (identity: ComputeSandboxIdentity): Promise<boolean> => {
    const batch = batches?.get(identity.sandboxId);
    if (!batch || !inUse) return false;
    batch.answer ??= inUse(identity.workspaceId, batch.identities).then(
      (ids) => new Set(ids),
      () => null,
    );
    return (await untilStopped(batch.answer, signal))?.has(identity.sandboxId) ?? false;
  };
  const recordFailure = (sandboxId: string): void => {
    result.failed += 1;
    if (progress) deferFailed(progress, sandboxId, nowMs);
  };
  let next = 0;
  let started = 0;
  const work = async (): Promise<void> => {
    while (next < candidates.length && started < maxDeletions && !input.signal?.aborted) {
      const { key, identity } = candidates[next]!;
      next += 1;
      if (progress) progress.cursor = key;
      try {
        if (await knownInUse(identity)) {
          progress?.failures.delete(identity.sandboxId);
          continue;
        }
        if (signal?.aborted) return;
        if (await untilStopped(input.named(identity), signal)) {
          if (
            input.endIfUnused &&
            !signal?.aborted &&
            (await untilStopped(input.endIfUnused(identity), signal))
          ) {
            result.ended.push(identity);
          }
          progress?.failures.delete(identity.sandboxId);
          continue;
        }
        if (signal?.aborted) return;
        started += 1;
        await untilStopped(
          input.revokeEnrollment({
            workspaceId: identity.workspaceId,
            enrollmentId: identity.enrollmentId,
          }),
          signal,
        );
        await input.control.delete(identity.sandboxId);
        result.deleted.push(identity);
        progress?.failures.delete(identity.sandboxId);
      } catch {
        // A stopped sweep did not fail this candidate; the next pass retries it.
        if (signal?.aborted) return;
        recordFailure(identity.sandboxId);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, work));
  return result;
}

export type StaleComputeEnrollment = { workspaceId: string; enrollmentId: string };

/** One page of the stale inventory, in enrollment-id order. */
export type StaleComputeEnrollmentPage = {
  candidates: StaleComputeEnrollment[];
  /** The inventory may go on past this page. */
  more: boolean;
};

/**
 * Revoke the compute sandbox enrollments Opengeni's own records show are stale
 * (their sandbox is already gone, so no listing from the control service names them; see the
 * database's stale inventory). The inventory is read a page at a time in
 * enrollment-id order. With `progress` (its own, keyed by enrollment) each
 * pass reads the page after the last enrollment the previous one reached, and
 * starts again at the beginning after the last page; a failed revoke sits out
 * a while. However many enrollments keep failing, every other one is reached
 * within a few passes, and one whose workspace stays locked never keeps the
 * others waiting. Enrollments are revoked a few at a time; give each `revoke`
 * its own short deadline so a stuck one fails, rather than holding a slot
 * until `signal` stops the whole pass. Once `signal` aborts no new revoke
 * starts.
 */
export async function reconcileStaleComputeEnrollments(input: {
  /** The page after `after` (from the start when undefined). */
  list(after: string | undefined): Promise<StaleComputeEnrollmentPage>;
  /** True when it revoked the enrollment, false when it no longer qualifies. */
  revoke(candidate: StaleComputeEnrollment): Promise<boolean>;
  nowMs?: number;
  concurrency?: number;
  signal?: AbortSignal;
  progress?: ComputeOrphanSweepProgress;
}): Promise<{ examined: number; revoked: StaleComputeEnrollment[]; failed: number }> {
  const nowMs = input.nowMs ?? Date.now();
  const concurrency = Math.max(1, input.concurrency ?? COMPUTE_ORPHAN_SWEEP_CONCURRENCY);
  const { signal, progress } = input;
  const result = { examined: 0, revoked: [] as StaleComputeEnrollment[], failed: 0 };
  if (signal?.aborted) return result;
  let after = progress?.cursor;
  let page = await untilStopped(input.list(after), signal);
  if (page.candidates.length === 0 && after !== undefined) {
    // The previous pass reached the end: start again at the beginning.
    after = undefined;
    page = await untilStopped(input.list(undefined), signal);
  }
  const listed = page.candidates;
  result.examined = listed.length;
  const last = listed.at(-1)?.enrollmentId;
  if (progress) {
    // Forget the failures of enrollments this page shows are no longer stale.
    const ids = new Set(listed.map((candidate) => candidate.enrollmentId));
    const covered = (id: string): boolean =>
      (after === undefined || id > after) && (!page.more || (last !== undefined && id <= last));
    for (const id of progress.failures.keys()) {
      if (covered(id) && !ids.has(id)) progress.failures.delete(id);
    }
  }
  let next = 0;
  const work = async (): Promise<void> => {
    while (next < listed.length && !input.signal?.aborted) {
      const candidate = listed[next]!;
      next += 1;
      if (progress) progress.cursor = candidate.enrollmentId;
      const failure = progress?.failures.get(candidate.enrollmentId);
      if (failure && failure.retryAtMs > nowMs) continue;
      try {
        if (await untilStopped(input.revoke(candidate), signal)) result.revoked.push(candidate);
        progress?.failures.delete(candidate.enrollmentId);
      } catch {
        // A stopped pass did not fail this enrollment; the next pass retries it.
        if (signal?.aborted) return;
        result.failed += 1;
        if (progress) deferFailed(progress, candidate.enrollmentId, nowMs);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, listed.length) }, work));
  // The whole page was reached: the next pass reads the page after it, or the
  // first page again once this was the last.
  if (progress && next >= listed.length && !signal?.aborted) {
    progress.cursor = page.more ? last : undefined;
  }
  return result;
}
