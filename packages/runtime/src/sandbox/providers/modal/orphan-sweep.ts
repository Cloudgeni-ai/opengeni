import type { Settings } from "@opengeni/config";
import { type ModalSandboxAttribution, modalSandboxAttributionTags } from "./attribution";
import { isModalNotFoundError } from "./exec-errors";
import { type ModalClientLike, createModalClient } from "./module";
import { confirmModalTermination } from "./session-policy";

const MODAL_ORPHAN_SWEEP_LIMIT = 50;

// A provider box is invisible to the lease until Modal create + manifest
// materialization returns and the creation callback records its instance id.
// Production baseline (2026-07-15, all 8 turn workers): 155/155 completed creates
// finished under 10s (154 under 2.5s). Two minutes is a 12x observed-max buffer,
// while avoiding the former 30-minute retention of boxes abandoned by a rolling
// worker restart. The live-instance guard below remains authoritative: once a box
// is recorded by any lease, age and missing/stale tags can never terminate it.
const MODAL_UNATTRIBUTED_ORPHAN_GRACE_MS = 2 * 60_000;

export type LiveModalSandboxLeaseAttribution = ModalSandboxAttribution & {
  instanceId: string | null;
  liveness?: string;
};

export type ModalOrphanSweepTermination = {
  sandboxId: string;
  reason: "stale_attribution" | "unattributed";
  tags: Record<string, string>;
};

export type ModalOrphanSweepResult = {
  examined: number;
  terminated: ModalOrphanSweepTermination[];
  skipped: number;
  /**
   * Provider/lease reconciliation observed by this pass, judged against the
   * live-lease snapshot passed in (read before the listing). `unterminated`
   * holds orphan candidates still running after the pass (termination skipped,
   * postponed, or failed); `missingLiveLeaseInstanceIds` names live-lease
   * instances absent from the listing. Both can include a lease transition that
   * raced the listing, so a caller re-reads durable ownership before reporting
   * them. Only meaningful when `complete` (the whole app listing was read; the
   * termination budget can cut a pass short).
   */
  inventory: {
    complete: boolean;
    running: number;
    unterminated: ModalOrphanSweepTermination[];
    missingLiveLeaseInstanceIds: string[];
  };
};

export type RevalidateModalOrphanTermination = (
  candidate: ModalOrphanSweepTermination,
) => Promise<boolean>;

type ModalSandboxInfo = {
  id: string;
  createdAt?: number;
  tags?: Array<{ tagName?: string; tagValue?: string }>;
};

type ModalCpListClient = ModalClientLike & {
  cpClient: {
    sandboxList(input: {
      appId?: string;
      beforeTimestamp?: number;
      environmentName?: string;
      includeFinished?: boolean;
      tags?: Array<{ tagName: string; tagValue: string }>;
    }): Promise<{ sandboxes?: ModalSandboxInfo[] }>;
  };
};

function tagsFromInfo(info: ModalSandboxInfo): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const tag of info.tags ?? []) {
    if (typeof tag.tagName === "string" && typeof tag.tagValue === "string") {
      tags[tag.tagName] = tag.tagValue;
    }
  }
  return tags;
}

function sandboxCreatedAtMs(info: ModalSandboxInfo): number | null {
  if (
    typeof info.createdAt !== "number" ||
    !Number.isFinite(info.createdAt) ||
    info.createdAt <= 0
  ) {
    return null;
  }
  // Modal protobuf timestamps in this SDK are seconds as doubles.
  return info.createdAt < 10_000_000_000
    ? Math.floor(info.createdAt * 1000)
    : Math.floor(info.createdAt);
}

function attributionKey(
  input: Pick<ModalSandboxAttribution, "leaseId" | "workspaceId" | "sandboxGroupId">,
): string {
  return `${input.workspaceId}:${input.sandboxGroupId}:${input.leaseId}`;
}

/**
 * Whether the deployment's Modal app has any unfinished sandbox: the first
 * page of exactly the listing the orphan sweep walks. When it has none, the
 * sweep has nothing to terminate or attribute, and its inventory is empty. A
 * missing app is an empty inventory, as in the sweep.
 */
export async function modalAppHasRunningSandboxes(
  settings: Settings,
  options: { client?: ModalClientLike } = {},
): Promise<boolean> {
  const ownedClient = options.client ? null : await createModalClient(settings);
  const modal = (options.client ?? ownedClient)! as ModalCpListClient;
  try {
    let appId: string | undefined;
    try {
      appId = (
        await modal.apps.fromName(settings.modalAppName, {
          createIfMissing: false,
          ...(settings.modalEnvironment ? { environment: settings.modalEnvironment } : {}),
        })
      ).appId;
    } catch (error) {
      if (isModalNotFoundError(error)) return false;
      throw error;
    }
    if (!appId) return false;
    const response = await modal.cpClient.sandboxList({
      appId,
      includeFinished: false,
      ...(settings.modalEnvironment ? { environmentName: settings.modalEnvironment } : {}),
      tags: [],
    });
    return (response.sandboxes ?? []).length > 0;
  } finally {
    ownedClient?.close();
  }
}

export async function sweepModalOrphanSandboxes(
  settings: Settings,
  liveLeases: LiveModalSandboxLeaseAttribution[],
  options: {
    now?: Date;
    maxTerminations?: number;
    unattributedGraceMs?: number;
    client?: ModalClientLike;
    /** Re-read durable ownership immediately before provider termination. A
     * false result or callback failure skips the destructive action. */
    revalidateTermination?: RevalidateModalOrphanTermination;
  } = {},
): Promise<ModalOrphanSweepResult> {
  const nowMs = options.now?.getTime() ?? Date.now();
  const maxTerminations = options.maxTerminations ?? MODAL_ORPHAN_SWEEP_LIMIT;
  const unattributedGraceMs = options.unattributedGraceMs ?? MODAL_UNATTRIBUTED_ORPHAN_GRACE_MS;
  const liveByAttribution = new Map(liveLeases.map((lease) => [attributionKey(lease), lease]));
  // LIVE-INSTANCE GUARD: a box that any live lease's envelope points at is NEVER
  // an orphan, whatever its tags say. Tags are best-effort attribution (setTags
  // is a separate call after create and can fail or lag); the lease envelope is
  // the source of truth the turn path actually resumes by. Judging by tags alone
  // terminated a LIVE box mid-turn at exactly creation+30min (staging session
  // e644e8a8, 2026-07-06) — the box's unpushed work was unrecoverable because
  // nothing outside the reaper drain persists /workspace.
  const liveByInstanceId = new Map(
    liveLeases
      .filter((lease) => lease.instanceId)
      .map((lease) => [lease.instanceId as string, lease]),
  );
  const ownedClient = options.client ? null : await createModalClient(settings);
  const modal = (options.client ?? ownedClient)! as ModalCpListClient;
  try {
    let app: Awaited<ReturnType<typeof modal.apps.fromName>>;
    try {
      app = await modal.apps.fromName(settings.modalAppName, {
        createIfMissing: false,
        ...(settings.modalEnvironment ? { environment: settings.modalEnvironment } : {}),
      });
    } catch (error) {
      // A new deployment has no Modal app until its first sandbox is created.
      // That is an empty provider inventory, not a failed orphan sweep.
      if (isModalNotFoundError(error)) {
        return emptyModalOrphanSweepResult(liveLeases);
      }
      throw error;
    }
    const appId = app.appId;
    if (!appId) {
      return emptyModalOrphanSweepResult(liveLeases);
    }

    let examined = 0;
    let skipped = 0;
    const unterminated: ModalOrphanSweepTermination[] = [];
    let complete = false;
    const seenInstanceIds = new Set<string>();
    const terminated: ModalOrphanSweepTermination[] = [];
    let beforeTimestamp: number | undefined;
    while (terminated.length < maxTerminations) {
      const response = await modal.cpClient.sandboxList({
        appId,
        ...(beforeTimestamp !== undefined ? { beforeTimestamp } : {}),
        includeFinished: false,
        ...(settings.modalEnvironment ? { environmentName: settings.modalEnvironment } : {}),
        tags: [],
      });
      const sandboxes = response.sandboxes ?? [];
      if (sandboxes.length === 0) {
        complete = true;
        break;
      }
      for (const info of sandboxes) {
        examined += 1;
        if (info.id) {
          seenInstanceIds.add(info.id);
        }
        const tags = tagsFromInfo(info);
        const leaseId = tags.opengeni_lease_id;
        const workspaceId = tags.opengeni_workspace_id;
        const sandboxGroupId = tags.opengeni_sandbox_group_id;
        const liveByInstance = info.id ? liveByInstanceId.get(info.id) : undefined;
        if (liveByInstance) {
          // Live-instance guard (see above): a live lease resumes this exact box
          // by id — hard-skip it, and HEAL its attribution tags when they are
          // missing/stale so it stops looking sweep-eligible. Best-effort: a
          // failed re-tag must never fail the sweep (the guard, not the tags,
          // is what protects the box now).
          if (
            leaseId !== liveByInstance.leaseId ||
            workspaceId !== liveByInstance.workspaceId ||
            sandboxGroupId !== liveByInstance.sandboxGroupId
          ) {
            try {
              const sandbox = await modal.sandboxes.fromId(info.id);
              await sandbox.setTags(
                modalSandboxAttributionTags({
                  leaseId: liveByInstance.leaseId,
                  workspaceId: liveByInstance.workspaceId,
                  sandboxGroupId: liveByInstance.sandboxGroupId,
                }),
              );
            } catch {
              // Tag healing is opportunistic; the instance guard already
              // protects this box on every future sweep pass.
            }
          }
          skipped += 1;
          continue;
        }
        let reason: ModalOrphanSweepTermination["reason"] | null = null;
        if (leaseId && workspaceId && sandboxGroupId) {
          const live = liveByAttribution.get(
            attributionKey({ leaseId, workspaceId, sandboxGroupId }),
          );
          if (!live || (live.instanceId && live.instanceId !== info.id)) {
            reason = "stale_attribution";
          }
        } else {
          const createdAtMs = sandboxCreatedAtMs(info);
          if (createdAtMs !== null && nowMs - createdAtMs >= unattributedGraceMs) {
            reason = "unattributed";
          }
        }

        if (!reason) {
          skipped += 1;
          continue;
        }
        const candidate = { sandboxId: info.id, reason, tags };
        let sandbox: Awaited<ReturnType<typeof modal.sandboxes.fromId>>;
        try {
          sandbox = await modal.sandboxes.fromId(info.id);
        } catch {
          skipped += 1;
          unterminated.push(candidate);
          continue;
        }
        if (options.revalidateTermination) {
          try {
            if (!(await options.revalidateTermination(candidate))) {
              skipped += 1;
              unterminated.push(candidate);
              continue;
            }
          } catch {
            // Destructive provider cleanup fails closed when the fresh durable
            // ownership read is unavailable or otherwise inconclusive.
            skipped += 1;
            unterminated.push(candidate);
            continue;
          }
        }
        try {
          await confirmModalTermination(sandbox.terminate.bind(sandbox));
          terminated.push(candidate);
        } catch {
          skipped += 1;
          unterminated.push(candidate);
        }
        if (terminated.length >= maxTerminations) {
          break;
        }
      }
      beforeTimestamp = sandboxes[sandboxes.length - 1]?.createdAt;
      if (beforeTimestamp === undefined) {
        complete = true;
        break;
      }
    }
    return {
      examined,
      terminated,
      skipped,
      inventory: {
        complete,
        running: examined,
        unterminated,
        // The live-lease snapshot was read before the listing began, so an
        // instance id it names already existed and a complete listing of
        // running boxes contains it unless that box has stopped.
        missingLiveLeaseInstanceIds: complete
          ? liveLeases.flatMap((lease) =>
              lease.instanceId && !seenInstanceIds.has(lease.instanceId) ? [lease.instanceId] : [],
            )
          : [],
      },
    };
  } finally {
    ownedClient?.close();
  }
}

function emptyModalOrphanSweepResult(
  liveLeases: LiveModalSandboxLeaseAttribution[],
): ModalOrphanSweepResult {
  return {
    examined: 0,
    terminated: [],
    skipped: 0,
    inventory: {
      complete: true,
      running: 0,
      unterminated: [],
      missingLiveLeaseInstanceIds: liveLeases.flatMap((lease) =>
        lease.instanceId ? [lease.instanceId] : [],
      ),
    },
  };
}
