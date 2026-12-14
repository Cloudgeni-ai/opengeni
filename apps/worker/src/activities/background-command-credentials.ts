import type { SandboxBackend } from "@opengeni/contracts";
import type { Settings } from "@opengeni/config";
import {
  getSession,
  getSessionRootId,
  getSessionTurn,
  readLease,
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
  type RunCredentialKeptDirectory,
} from "@opengeni/runtime/sandbox";
import type {
  BackgroundCommandCredentialsState,
  BackgroundCommandCredentialsStep,
  BackgroundCommandCredentialsTarget,
} from "../background-command-credentials-contract";
import { CLOUD_IDENTITY_KEEP_MARGIN_MS } from "./cloud-identity-resolver";
import { cloudIdentityFileDirectory } from "./cloud-identity-run-credentials";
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
/**
 * The box kills one write or removal after this long, so the lease is held
 * until it has ended even when its outcome is unknown.
 */
export const BACKGROUND_CREDENTIAL_BOX_DEADLINE_SECONDS = 60;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
  /** Waits out an unknown outcome while the lease is held. */
  sleep?: (ms: number) => Promise<void>;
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

type Cloud = "azure" | "gcp";
type CloudTimes = { azure?: number; gcp?: number };

/**
 * Until when each cloud's files on the box are usable after a write that
 * started at `writeStartedAt`: written ones until their own expiry, carried
 * ones by what the box reported left; both less the keep margin.
 */
function cloudsUsableAfterWrite(
  written: BackgroundCloudIdentityMaterial | null,
  carried: ReadonlyArray<{ cloud: Cloud; remainingSeconds: number }>,
  writeStartedAt: number,
): CloudTimes {
  const usable: CloudTimes = {};
  for (const cloud of written?.clouds ?? []) {
    const expiresAt = written!.expiresAt?.[cloud] ?? written!.material.expiresAt;
    if (expiresAt) usable[cloud] = expiresAt.getTime() - CLOUD_IDENTITY_KEEP_MARGIN_MS;
  }
  for (const entry of carried) {
    usable[entry.cloud] =
      writeStartedAt + entry.remainingSeconds * 1_000 - CLOUD_IDENTITY_KEEP_MARGIN_MS;
  }
  return usable;
}

/** The state fields that say which clouds' files are on the box until when. */
function usableFields(
  clouds: readonly Cloud[],
  usable: CloudTimes,
): Pick<BackgroundCommandCredentialsState, "clouds" | "usableUntil" | "cloudsUsableUntil"> {
  const cloudsUsableUntil: { azure?: string; gcp?: string } = {};
  for (const cloud of clouds) {
    const until = usable[cloud];
    if (until !== undefined) cloudsUsableUntil[cloud] = new Date(until).toISOString();
  }
  const times = clouds.flatMap((cloud) => (usable[cloud] === undefined ? [] : [usable[cloud]!]));
  return {
    clouds: [...clouds],
    // The earliest, which state written before cloudsUsableUntil also reads.
    usableUntil: times.length ? new Date(Math.min(...times)).toISOString() : null,
    cloudsUsableUntil,
  };
}

/**
 * The renewal state right after the turn handed its files over: the clouds it
 * wrote, and those of `background.kept` the write carried over (`carried`).
 */
export function initialBackgroundCredentialsState(
  target: BackgroundCommandCredentialsTarget,
  background: BackgroundCloudIdentityMaterial,
  writeStartedAt: number,
  carried: readonly RunCredentialKeptDirectory[] = [],
): BackgroundCommandCredentialsState {
  const kept = (background.kept ?? []).flatMap((entry) => {
    const box = carried.find((reported) => reported.directory === entry.directory);
    return box && !background.clouds.includes(entry.cloud)
      ? [{ ...entry, remainingSeconds: box.remainingSeconds }]
      : [];
  });
  const identities = { ...background.identities };
  for (const entry of kept) identities[entry.cloud] = entry.binding;
  const usable = cloudsUsableAfterWrite(background, kept, writeStartedAt);
  const fields = usableFields([...background.clouds, ...kept.map((entry) => entry.cloud)], usable);
  const keptUntil = kept.map((entry) => usable[entry.cloud]!);
  return {
    target,
    // Carried-over files are checked again before they are no longer usable.
    renewAt: new Date(
      Math.min(background.renewAt?.getTime() ?? writeStartedAt, ...keptUntil),
    ).toISOString(),
    ...fields,
    identities,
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
  // the command has ended. The box kills the command at its deadline, so a
  // failure or lost answer keeps the lease until that deadline has passed.
  const onBox = async <T>(
    lease: LeaseSnapshot,
    write: (box: RunCredentialCommandSession, boxDeadlineSeconds: number) => Promise<T>,
  ): Promise<{ status: "done"; value: T } | { status: "busy" | "box_changed" | "box_gone" }> => {
    const box = await resume(settings, lease);
    if (!box) return { status: "box_gone" };
    const fenced = await fence(
      db,
      {
        workspaceId: target.workspaceId,
        sandboxGroupId: target.sandboxGroupId,
        // Longer than a command and its deadline wait together.
        idleTimeoutMs: 4 * BACKGROUND_CREDENTIAL_BOX_DEADLINE_SECONDS * 1_000,
      },
      async (locked) => {
        if (!leaseNamesBox(locked, target)) return { status: "box_changed" as const };
        if (leaseBusy(locked!)) return { status: "busy" as const };
        try {
          return {
            status: "done" as const,
            value: await write(box, BACKGROUND_CREDENTIAL_BOX_DEADLINE_SECONDS),
          };
        } catch (error) {
          await (deps.sleep ?? defaultSleep)(BACKGROUND_CREDENTIAL_BOX_DEADLINE_SECONDS * 1_000);
          throw error;
        }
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
    const removed = await onBox(lease!, async (box, boxDeadlineSeconds) => {
      await (deps.clear ?? clearRunCredentialsForAttempt)(box, { ...attempt, boxDeadlineSeconds });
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
  // removed, paused or edited to another principal is withdrawn within a
  // check, not only at the next renewal. A later turn that uses another
  // identity of the cloud, or none, replaces or removes these files itself.
  let found: SessionCloudIdentityResolver[];
  try {
    found = await (deps.resolvers ?? sessionCloudIdentityResolvers)(
      db,
      settings,
      scope,
      {},
      state.identities,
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
  const failureRetry = Math.min(
    ...failed.map((result) => result.renewAt ?? at + DEFAULT_RENEWAL_MS),
    at + DEFAULT_RENEWAL_MS,
  );
  // Each cloud's files are usable until their own cutoff (state written
  // before per-cloud cutoffs has one for all).
  const usableOf = (cloud: Cloud): number | null => {
    const until = state.cloudsUsableUntil?.[cloud] ?? state.usableUntil;
    return until ? Date.parse(until) : null;
  };
  // As during a turn, a cloud whose renewal failed keeps its files on the box
  // while they are usable and retries on its backoff; a removed identity's
  // files go at once, and so do those past their own cutoff.
  const keepable = failed.filter(
    (result): result is typeof result & { cloud: Cloud; binding: string } =>
      result.cloud !== "aws" &&
      result.binding !== null &&
      state.clouds.includes(result.cloud) &&
      !background?.clouds.includes(result.cloud) &&
      (usableOf(result.cloud) ?? 0) > at,
  );
  // Nothing renewed and nothing to remove: the files stay as they are.
  if (!background && !removed && keepable.length === failed.length) {
    const next = Math.min(failureRetry, ...keepable.map((result) => usableOf(result.cloud)!));
    return {
      action: "continue",
      state: { ...state, renewAt: new Date(next).toISOString() },
      sleepMs: sleep(next, at),
    };
  }
  // An empty generation withdraws the files and keeps the box's `live`
  // pointer with this attempt, so a later renewal can deliver them again.
  const material = background?.material ?? EMPTY_MATERIAL;
  const keepLiveDirectories = keepable.map((result) =>
    cloudIdentityFileDirectory(result.cloud, result.binding),
  );
  let carried: RunCredentialKeptDirectory[] = [];
  // What the box reports left is measured after this.
  const writeStartedAt = now();
  // Written while the lease is held: a capture or rotation that started
  // while the identities renewed is seen, and none starts during the write.
  const written = await onBox(
    lease!,
    async (box, boxDeadlineSeconds) =>
      await (deps.write ?? materializeBackgroundRunCredentials)(box, material, {
        ...attempt,
        boxDeadlineSeconds,
        ...(keepLiveDirectories.length > 0
          ? {
              keepLiveDirectories,
              // The renewal checks again by each cloud's cutoff, so files
              // usable until then (the keep margin left) stay.
              keepLiveMinRemainingSeconds: CLOUD_IDENTITY_KEEP_MARGIN_MS / 1_000,
              onKept: (reported: RunCredentialKeptDirectory[]) => {
                carried = reported;
              },
            }
          : {}),
      }),
  );
  if (written.status === "busy") return busy();
  if (written.status !== "done") return { action: "stop", reason: written.status };
  if (written.value === "superseded") return { action: "stop", reason: "superseded" };
  // Only what the box actually carried over (enough time left) is kept.
  const keptOnBox = keepable.flatMap((result) => {
    const box = carried.find(
      (reported) => reported.directory === cloudIdentityFileDirectory(result.cloud, result.binding),
    );
    return box ? [{ cloud: result.cloud, remainingSeconds: box.remainingSeconds }] : [];
  });
  const usable = cloudsUsableAfterWrite(background, keptOnBox, writeStartedAt);
  // Kept files are never kept past the cutoff they already had.
  for (const { cloud } of keptOnBox) usable[cloud] = Math.min(usable[cloud]!, usableOf(cloud)!);
  const next = Math.min(
    background?.renewAt?.getTime() ?? failureRetry,
    ...keptOnBox.map(({ cloud }) => usable[cloud]!),
  );
  return {
    action: "continue",
    state: {
      target,
      renewAt: new Date(next).toISOString(),
      ...usableFields(
        [...(background?.clouds ?? []), ...keptOnBox.map(({ cloud }) => cloud)],
        usable,
      ),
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

/**
 * Remove the files a turn handed over from the exact box now, as the renewal
 * does when it ends: for a renewal that never started. A box the session no
 * longer owns is left alone (its files went with it). While the box is
 * captured or rotated the removal waits once for that to settle; a box
 * still busy then throws, and the files stay until they expire.
 */
export async function withdrawBackgroundCommandCredentials(
  deps: BackgroundCommandCredentialDeps,
  state: BackgroundCommandCredentialsState,
): Promise<void> {
  const removal = { ...deps, hasRunningCommand: async () => false };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const step = await renewBackgroundCommandCredentialsStep(removal, state);
    if (step.action === "stop") return;
    if (attempt === 0) await (deps.sleep ?? defaultSleep)(step.sleepMs);
  }
  throw new Error("The box stayed busy, so the background credential files were not removed");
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
