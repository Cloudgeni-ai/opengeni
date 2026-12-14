import type { Database } from "@opengeni/db";
import { sessionHasRunningBackgroundCommandOnBox } from "@opengeni/db/session-background-commands";
import {
  ORCHESTRATOR_ACTIVATION_RECHECK_MS,
  OrchestratorWorkspaceStartsNotReadyError,
} from "@opengeni/orchestrator";
import {
  sandboxBackendForSdkBackendId,
  type NormalizedRunCredentialMaterial,
  type RunCredentialKeptDirectory,
} from "@opengeni/runtime/sandbox";
import type { BackgroundCommandCredentialsTarget } from "../../background-command-credentials-contract";
import {
  BACKGROUND_CREDENTIAL_BOX_DEADLINE_SECONDS,
  initialBackgroundCredentialsState,
} from "../background-command-credentials";
import type { BackgroundCloudIdentityMaterial } from "../run-credentials";
import type { StartBackgroundCommandCredentialRenewal } from "../types";
import { TURN_QUIESCENCE_WATCHDOG_MS } from "./quiescence";

/**
 * What a refused renewal start leaves of its finalization stage's watchdog
 * (TURN_QUIESCENCE_WATCHDOG_MS) for the last start and the removal after it.
 */
export const BACKGROUND_CREDENTIAL_START_WATCHDOG_MARGIN_MS = 60_000;

/**
 * How long a refused renewal start (OrchestratorWorkspaceStartsNotReadyError:
 * this process does not route the workspace's starts yet) keeps being
 * retried: until the workspace's starts are routed here, as long as
 * finalization can wait in its own stage (`onStartRefused`) without its
 * watchdog containing the worker. That is many activation rechecks
 * (ORCHESTRATOR_ACTIVATION_RECHECK_MS), so an engine start that fails once
 * or a few times and then opens still gets the renewal. Nothing else starts
 * the renewal later.
 */
export const BACKGROUND_CREDENTIAL_START_RETRY_BUDGET_MS =
  TURN_QUIESCENCE_WATCHDOG_MS - BACKGROUND_CREDENTIAL_START_WATCHDOG_MARGIN_MS;

// The wait covers more than a few activation rechecks, by construction.
if (BACKGROUND_CREDENTIAL_START_RETRY_BUDGET_MS < 4 * ORCHESTRATOR_ACTIVATION_RECHECK_MS) {
  throw new Error("The renewal start retry budget must cover several activation rechecks");
}

/** Waits doubling from 250 ms, at most 5 s each, adding up to `budgetMs`. */
export function backgroundCredentialStartRetryDelaysMs(
  budgetMs: number = BACKGROUND_CREDENTIAL_START_RETRY_BUDGET_MS,
): number[] {
  const delays: number[] = [];
  let total = 0;
  for (let next = 250; total < budgetMs; next *= 2) {
    const delay = Math.min(next, 5_000, budgetMs - total);
    delays.push(delay);
    total += delay;
  }
  return delays;
}

/** The waits between refused starts (BACKGROUND_CREDENTIAL_START_RETRY_BUDGET_MS in all). */
export const BACKGROUND_CREDENTIAL_START_RETRY_DELAYS_MS: readonly number[] =
  backgroundCredentialStartRetryDelaysMs();

/**
 * At turn end, hand this attempt's renewable cloud identity files (Azure,
 * GCP) over to the session's background commands still running on the box,
 * instead of removing them: write them as a background generation (no
 * `current` pointer, so new commands never start with them) and start the
 * renewal that keeps them until no background command runs there. True when
 * handed over; the caller then removes nothing else of this attempt's. False
 * (the caller removes the credentials, as before) when there is nothing to
 * hand over, nothing needs it, the box's snapshots save the whole machine
 * (`/tmp` included), a successor already owns the box's credentials, or any
 * step fails.
 */
export async function handOffCloudIdentitiesToBackgroundCommands(input: {
  db: Database;
  start: StartBackgroundCommandCredentialRenewal | null | undefined;
  background: (() => BackgroundCloudIdentityMaterial | null) | null | undefined;
  /** The exact box and attempt generation, or null without one. */
  target:
    | (Omit<BackgroundCommandCredentialsTarget, "providerBackend"> & {
        sdkBackendId: string;
        /** The provider's session state, which says how the box is saved. */
        sessionState?: unknown;
      })
    | null;
  /**
   * Writes the background generation on the box under the attempt's fences,
   * carrying `keepLiveDirectories` over while enough time is left and telling
   * `onKept` which were. The box ends the write at `boxDeadlineSeconds`; a box
   * that can't (no `timeout`) refuses it, so the files are removed as before,
   * never left where later renewals and removals can't reach them.
   */
  write: (
    material: NormalizedRunCredentialMaterial,
    options: {
      keepLiveDirectories: string[];
      onKept: (kept: RunCredentialKeptDirectory[]) => void;
      boxDeadlineSeconds: number;
    },
  ) => Promise<"written" | "superseded">;
  onFailure?: (stage: "lookup" | "write" | "start", error: unknown) => void;
  /**
   * Once, when a start was refused and the handoff waits for the
   * workspace's starts to be routed here (finalization's own stage).
   */
  onStartRefused?: () => void;
  hasRunningCommand?: typeof sessionHasRunningBackgroundCommandOnBox;
  now?: () => number;
  /** Waits between refused starts (BACKGROUND_CREDENTIAL_START_RETRY_DELAYS_MS). */
  startRetryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}): Promise<boolean> {
  if (!input.start || !input.background || !input.target) return false;
  const { sdkBackendId, sessionState, ...box } = input.target;
  const providerBackend = sandboxBackendForSdkBackendId(sdkBackendId);
  // Connected Machines own their credentials.
  if (!providerBackend || providerBackend === "selfhosted") return false;
  // A snapshot of such a box would keep the files past the turn.
  if (boxSnapshotsWholeMachine(sessionState)) return false;
  const background = input.background();
  if (!background) return false;
  try {
    const running = await (input.hasRunningCommand ?? sessionHasRunningBackgroundCommandOnBox)(
      input.db,
      {
        accountId: box.accountId,
        workspaceId: box.workspaceId,
        sessionId: box.sessionId,
        sandboxGroupId: box.sandboxGroupId,
        leaseEpoch: box.leaseEpoch,
        providerInstanceId: box.providerInstanceId,
      },
    );
    if (!running) return false;
  } catch (error) {
    input.onFailure?.("lookup", error);
    return false;
  }
  let carried: RunCredentialKeptDirectory[] = [];
  // What the box reports left is measured after this.
  const writeStartedAt = (input.now ?? Date.now)();
  try {
    const written = await input.write(background.material, {
      keepLiveDirectories: (background.kept ?? []).map((kept) => kept.directory),
      onKept: (kept) => {
        carried = kept;
      },
      boxDeadlineSeconds: BACKGROUND_CREDENTIAL_BOX_DEADLINE_SECONDS,
    });
    if (written === "superseded") return false;
  } catch (error) {
    input.onFailure?.("write", error);
    return false;
  }
  const state = initialBackgroundCredentialsState(
    { ...box, providerBackend },
    background,
    writeStartedAt,
    carried,
  );
  // Nothing was written or carried over: the caller removes the generation.
  if (state.clouds.length === 0) return false;
  const delays = input.startRetryDelaysMs ?? BACKGROUND_CREDENTIAL_START_RETRY_DELAYS_MS;
  const sleep = input.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt += 1) {
    try {
      await input.start(state);
      return true;
    } catch (error) {
      // Refused until this process routes the workspace's starts: retry, bounded.
      if (error instanceof OrchestratorWorkspaceStartsNotReadyError && attempt < delays.length) {
        if (attempt === 0) input.onStartRefused?.();
        await sleep(delays[attempt]!);
        continue;
      }
      input.onFailure?.("start", error);
      return false;
    }
  }
}

/**
 * Whether the box's provider snapshots the whole machine, `/tmp` included
 * (Modal `snapshot_filesystem`, E2B `snapshot`), rather than the workspace.
 */
export function boxSnapshotsWholeMachine(sessionState: unknown): boolean {
  const persistence =
    sessionState !== null && typeof sessionState === "object"
      ? (sessionState as { workspacePersistence?: unknown }).workspacePersistence
      : undefined;
  return persistence === "snapshot_filesystem" || persistence === "snapshot";
}
