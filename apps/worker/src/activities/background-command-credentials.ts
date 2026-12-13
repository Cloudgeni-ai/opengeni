import type { SandboxBackend } from "@opengeni/contracts";
import type { Settings } from "@opengeni/config";
import {
  getSession,
  getSessionRootId,
  getSessionTurn,
  readLease,
  sessionTurnStartedAfter,
  withSandboxLeaseWriteFence,
  type Database,
  type LeaseSnapshot,
} from "@opengeni/db";
import { sessionHasRunningBackgroundCommandOnBox } from "@opengeni/db/session-background-commands";
import {
  clearRunCredentialsForAttempt,
  createSandboxClientForBackend,
  deserializeSandboxSessionStateEnvelope,
  isProviderSandboxNotFoundError,
  materializeBackgroundRunCredentials,
  normalizeRunCredentialsResolution,
  resumeExactSandboxSession,
  sandboxBackendForSdkBackendId,
  sandboxProviderInstanceIdFromEnvelope,
  type NormalizedRunCredentialMaterial,
  type RunCredentialCommandSession,
} from "@opengeni/runtime/sandbox";
import type {
  BackgroundCommandCredentialsState,
  BackgroundCommandCredentialsStep,
  BackgroundCommandCredentialsTarget,
} from "../background-command-credentials-contract";
import { CLOUD_IDENTITY_KEEP_MARGIN_MS, withinDeadline } from "./cloud-identity-resolver";
import {
  backgroundCloudIdentityMaterial,
  buildRunCredentialsRequest,
  sessionCloudIdentityResolvers,
  type BackgroundCloudIdentityMaterial,
  type SessionCloudIdentityResolver,
} from "./run-credentials";
import type { ControlActivityServices } from "./types";

/**
 * Background commands still running after their turn keep the attempt's
 * renewable cloud identity files (Azure, GCP), renewed with the same
 * resolution the turn used, until no background command of the session runs
 * on that box any more. Then, or when the identities are removed, the files
 * are withdrawn. A successor attempt's generation always wins: every write
 * is a compare-and-set on the box (materializeBackgroundRunCredentials).
 */

/** How often the renewal checks that a background command still runs. */
export const BACKGROUND_CREDENTIAL_CHECK_INTERVAL_MS = 2 * 60_000;
/** Retry while the box is being captured or rotated. */
const BUSY_BOX_RETRY_MS = 30_000;
/** When no resolver names a time, renew again after this long. */
const DEFAULT_RENEWAL_MS = 5 * 60_000;
const MIN_SLEEP_MS = 5_000;
const RESUME_TIMEOUT_MS = 60_000;
/** One write or removal on the box, while the lease is held. */
const BOX_WRITE_TIMEOUT_MS = 60_000;

const EMPTY_MATERIAL: NormalizedRunCredentialMaterial = {
  environment: {},
  files: [],
  fileEnvironment: {},
  expiresAt: null,
  authNeeded: [],
};

export type BackgroundCommandCredentialDeps = {
  db: Database;
  settings: Settings;
  now?: () => number;
  hasRunningCommand?: typeof sessionHasRunningBackgroundCommandOnBox;
  readLease?: (
    db: Database,
    workspaceId: string,
    sandboxGroupId: string,
  ) => Promise<LeaseSnapshot | null>;
  /** Holds the lease while writing (withSandboxLeaseWriteFence). */
  fence?: typeof withSandboxLeaseWriteFence;
  resolvers?: typeof sessionCloudIdentityResolvers;
  laterTurnStarted?: typeof sessionTurnStartedAfter;
  resumeBox?: (
    settings: Settings,
    lease: LeaseSnapshot,
  ) => Promise<RunCredentialCommandSession | null>;
  write?: typeof materializeBackgroundRunCredentials;
  clear?: typeof clearRunCredentialsForAttempt;
  loadSession?: typeof getSession;
  loadTurn?: typeof getSessionTurn;
  loadRootSessionId?: typeof getSessionRootId;
};

/** Until when written material is usable: its expiry less the keep margin. */
export function backgroundCredentialsUsableUntil(
  material: NormalizedRunCredentialMaterial,
): string | null {
  return material.expiresAt
    ? new Date(material.expiresAt.getTime() - CLOUD_IDENTITY_KEEP_MARGIN_MS).toISOString()
    : null;
}

/** The renewal state right after the turn handed its files over. */
export function initialBackgroundCredentialsState(
  target: BackgroundCommandCredentialsTarget,
  background: BackgroundCloudIdentityMaterial,
  now: number,
): BackgroundCommandCredentialsState {
  return {
    target,
    renewAt: new Date(background.renewAt?.getTime() ?? now).toISOString(),
    usableUntil: backgroundCredentialsUsableUntil(background.material),
    clouds: background.clouds,
    identities: background.identities,
  };
}

/** The box is being captured or rotated: nothing writes to it meanwhile. */
function leaseBusy(lease: LeaseSnapshot): boolean {
  return Boolean(lease.archiveCapture || lease.rotationRequestedAt);
}

function leaseNamesBox(lease: LeaseSnapshot | null, target: BackgroundCommandCredentialsTarget) {
  return (
    lease !== null &&
    lease.liveness === "warm" &&
    lease.sandboxGroupId === target.sandboxGroupId &&
    lease.leaseEpoch === target.leaseEpoch &&
    lease.instanceId === target.providerInstanceId &&
    lease.backend === target.providerBackend
  );
}

/** The exact live box a lease names, without ever creating or replacing one. */
export async function resumeLeaseBox(
  settings: Settings,
  lease: LeaseSnapshot,
): Promise<RunCredentialCommandSession | null> {
  const backend = lease.backend;
  const instanceId = lease.instanceId;
  if (
    !instanceId ||
    !lease.resumeState ||
    !lease.resumeBackendId ||
    sandboxBackendForSdkBackendId(lease.resumeBackendId) !== backend ||
    sandboxProviderInstanceIdFromEnvelope(lease.resumeState) !== instanceId
  ) {
    return null;
  }
  const client = createSandboxClientForBackend(backend as never, settings) as
    | { backendId: string; resume?: unknown }
    | undefined;
  if (!client?.resume || sandboxBackendForSdkBackendId(client.backendId) !== backend) return null;
  const envelope =
    (lease.resumeState as { sessionState?: unknown }).sessionState ?? lease.resumeState;
  try {
    const state = await deserializeSandboxSessionStateEnvelope(
      client as never,
      envelope,
      instanceId,
    );
    if (state === undefined) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resumed = await Promise.race([
      resumeExactSandboxSession(client, backend, state, instanceId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("sandbox resume for background credentials timed out")),
          RESUME_TIMEOUT_MS,
        );
      }),
    ]).finally(() => clearTimeout(timer));
    return resumed.session as RunCredentialCommandSession;
  } catch (error) {
    if (isProviderSandboxNotFoundError(client.backendId, error)) return null;
    throw error;
  }
}

/**
 * One step of the renewal: withdraw when nothing needs the files any more,
 * renew them when due, and say how long to wait for the next step.
 */
export async function renewBackgroundCommandCredentialsStep(
  deps: BackgroundCommandCredentialDeps,
  state: BackgroundCommandCredentialsState,
): Promise<BackgroundCommandCredentialsStep> {
  const { db, settings } = deps;
  const target = state.target;
  const now = deps.now ?? Date.now;
  const loadLease = deps.readLease ?? readLease;
  const resume = deps.resumeBox ?? resumeLeaseBox;
  const fence = deps.fence ?? withSandboxLeaseWriteFence;
  const attempt = {
    sessionId: target.sessionId,
    attemptId: target.attemptId,
    executionGeneration: target.executionGeneration,
  };
  const busy = (): BackgroundCommandCredentialsStep => ({
    action: "continue",
    state,
    sleepMs: BUSY_BOX_RETRY_MS,
  });
  // One write or removal on the exact box. The lease is read first without a
  // lock (no resume while busy), then held shared while writing: a capture or
  // rotation that started meanwhile is seen here, and none can start until
  // the write is done. A write that outlives its bound releases the lease; it
  // only touches the run credential directory under /tmp, which captures of
  // these boxes never save (whole-machine snapshot boxes get no handoff).
  const onBox = async <T>(
    lease: LeaseSnapshot,
    write: (box: RunCredentialCommandSession) => Promise<T>,
  ): Promise<{ status: "done"; value: T } | { status: "busy" | "box_changed" | "box_gone" }> => {
    const box = await resume(settings, lease);
    if (!box) return { status: "box_gone" };
    const fenced = await fence(
      db,
      { workspaceId: target.workspaceId, sandboxGroupId: target.sandboxGroupId },
      async (locked) => {
        if (!leaseNamesBox(locked, target)) return { status: "box_changed" as const };
        if (leaseBusy(locked!)) return { status: "busy" as const };
        return {
          status: "done" as const,
          value: await withinDeadline(write(box), BOX_WRITE_TIMEOUT_MS),
        };
      },
    );
    return fenced.status === "locked" ? { status: "busy" } : fenced.value;
  };
  const withdraw = async (reason: string): Promise<BackgroundCommandCredentialsStep> => {
    const lease = await loadLease(db, target.workspaceId, target.sandboxGroupId);
    // A box the session no longer owns is never written; its files went with it.
    if (!leaseNamesBox(lease, target)) return { action: "stop", reason };
    // Nothing is removed while the box is captured or rotated: the removal is
    // tried again once that settles.
    if (leaseBusy(lease!)) return busy();
    const removed = await onBox(lease!, async (box) => {
      await (deps.clear ?? clearRunCredentialsForAttempt)(box, attempt);
    });
    if (removed.status === "busy") return busy();
    return { action: "stop", reason };
  };
  const running = await (deps.hasRunningCommand ?? sessionHasRunningBackgroundCommandOnBox)(db, {
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    sessionId: target.sessionId,
    sandboxGroupId: target.sandboxGroupId,
    leaseEpoch: target.leaseEpoch,
    providerInstanceId: target.providerInstanceId,
  });
  if (!running) return await withdraw("no_running_background_command");
  const sleep = (until: number, from = now()) =>
    Math.min(Math.max(until - from, MIN_SLEEP_MS), BACKGROUND_CREDENTIAL_CHECK_INTERVAL_MS);
  const renewAt = Date.parse(state.renewAt);
  const due = renewAt <= now();
  const waitForRenewal = (): BackgroundCommandCredentialsStep => ({
    action: "continue",
    state,
    sleepMs: sleep(renewAt),
  });
  const scope = {
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    sessionId: target.sessionId,
  };
  // The identities the turn handed over, without the AWS keys: a running
  // process keeps the environment it started with, and stays on the
  // identities it started with. Read at every check, so an identity that is
  // removed, paused or edited is withdrawn within a check, not only at the
  // next renewal. Once a later turn has started, the session's selection
  // decides: one that chose another identity of the cloud withdraws these
  // files even when that identity is paused and the turn wrote nothing.
  let found: SessionCloudIdentityResolver[];
  try {
    const followSelection = await (deps.laterTurnStarted ?? sessionTurnStartedAfter)(db, {
      workspaceId: target.workspaceId,
      sessionId: target.sessionId,
      turnId: target.turnId,
    });
    found = await (deps.resolvers ?? sessionCloudIdentityResolvers)(
      db,
      settings,
      scope,
      {},
      // State written before identities existed resolves as the turn did.
      state.identities
        ? { ...state.identities, ...(followSelection ? { followSelection } : {}) }
        : undefined,
    );
  } catch {
    if (!due) return waitForRenewal();
    // Unreadable is not removed: the files stay while usable and the read is
    // tried again shortly.
    const at = now();
    const usableUntil = state.usableUntil ? Date.parse(state.usableUntil) : null;
    const retry = at + MIN_SLEEP_MS * 12;
    const next = usableUntil !== null && usableUntil > at ? Math.min(retry, usableUntil) : retry;
    return {
      action: "continue",
      state: { ...state, renewAt: new Date(next).toISOString() },
      sleepMs: sleep(next, at),
    };
  }
  const resolvers = found.filter((cloud) => cloud.cloud !== "aws");
  if (resolvers.length === 0) return await withdraw("identities_removed");
  // A cloud whose identity went renews now, so its files go at once.
  const dropped = state.clouds.some((cloud) => !resolvers.some((entry) => entry.cloud === cloud));
  if (!due && !dropped) return waitForRenewal();

  const lease = await loadLease(db, target.workspaceId, target.sandboxGroupId);
  if (!leaseNamesBox(lease, target)) return { action: "stop", reason: "box_changed" };
  if (leaseBusy(lease!)) return busy();

  const [session, turn, rootSessionId] = await Promise.all([
    (deps.loadSession ?? getSession)(db, target.workspaceId, target.sessionId),
    (deps.loadTurn ?? getSessionTurn)(db, target.workspaceId, target.turnId),
    (deps.loadRootSessionId ?? getSessionRootId)(db, target.workspaceId, target.sessionId),
  ]);
  if (!session || !turn || !rootSessionId || session.sandboxGroupId !== target.sandboxGroupId) {
    return await withdraw("session_moved");
  }
  const request = buildRunCredentialsRequest({
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    session,
    turn,
    attemptId: target.attemptId,
    effectiveSandboxBackend: target.providerBackend as SandboxBackend,
    rootSessionId,
    purpose: "renewal",
    forceRefresh: true,
  });
  const results = await Promise.all(
    resolvers.map(async ({ cloud, binding: issued, resolver }) => {
      try {
        const resolution = await resolver(request, { scheduled: false });
        return {
          cloud,
          binding: issued(),
          status: resolution.status,
          material: normalizeRunCredentialsResolution(resolution, scope),
          renewAt: resolution.renewAt ? Date.parse(resolution.renewAt) : null,
        };
      } catch {
        return {
          cloud,
          binding: issued(),
          status: "auth_needed" as const,
          material: null,
          renewAt: now() + MIN_SLEEP_MS * 12,
        };
      }
    }),
  );
  const background = backgroundCloudIdentityMaterial(results);
  const failed = results.filter((result) => result.status === "auth_needed");
  if (!background && failed.length === 0) return await withdraw("identities_removed");
  const at = now();
  const removed = state.clouds.some(
    (cloud) =>
      !results.some((result) => result.cloud === cloud && result.status !== "not_applicable"),
  );
  const usableUntil = state.usableUntil ? Date.parse(state.usableUntil) : null;
  const failureRetry = Math.min(
    ...failed.map((result) => result.renewAt ?? at + DEFAULT_RENEWAL_MS),
    at + DEFAULT_RENEWAL_MS,
  );
  // As during a turn, a failed renewal keeps the files on the box while they
  // are usable and retries on its backoff; a removed identity goes at once.
  if (failed.length > 0 && !removed && usableUntil !== null && usableUntil > at) {
    const next = Math.min(failureRetry, usableUntil);
    return {
      action: "continue",
      state: { ...state, renewAt: new Date(next).toISOString() },
      sleepMs: sleep(next, at),
    };
  }
  // An empty generation withdraws the files and keeps the box's `live`
  // pointer with this attempt, so a later renewal can deliver them again.
  const material = background?.material ?? EMPTY_MATERIAL;
  // Written while the lease is held: a capture or rotation that started
  // while the identities renewed is seen, and none starts during the write.
  const written = await onBox(
    lease!,
    async (box) =>
      await (deps.write ?? materializeBackgroundRunCredentials)(box, material, attempt),
  );
  if (written.status === "busy") return busy();
  if (written.status !== "done") return { action: "stop", reason: written.status };
  if (written.value === "superseded") return { action: "stop", reason: "superseded" };
  const next = background?.renewAt?.getTime() ?? failureRetry;
  return {
    action: "continue",
    state: {
      target,
      renewAt: new Date(next).toISOString(),
      usableUntil: backgroundCredentialsUsableUntil(material),
      clouds: background?.clouds ?? [],
      // State written before identities existed binds to this renewal's.
      identities: state.identities ?? boundIdentities(resolvers),
    },
    sleepMs: sleep(next),
  };
}

function boundIdentities(
  resolvers: ReadonlyArray<{ cloud: "aws" | "azure" | "gcp"; binding: () => string | null }>,
): { azure?: string; gcp?: string } {
  const identities: { azure?: string; gcp?: string } = {};
  for (const { cloud, binding } of resolvers) {
    const bound = binding();
    if (cloud !== "aws" && bound) identities[cloud] = bound;
  }
  return identities;
}

export function createBackgroundCommandCredentialActivities(
  services: () => Promise<ControlActivityServices>,
) {
  return {
    async renewBackgroundCommandCredentials(
      state: BackgroundCommandCredentialsState,
    ): Promise<BackgroundCommandCredentialsStep> {
      const { db, settings } = await services();
      return await renewBackgroundCommandCredentialsStep({ db, settings }, state);
    },
  };
}
