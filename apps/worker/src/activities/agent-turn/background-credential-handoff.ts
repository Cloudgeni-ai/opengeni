import type { Database } from "@opengeni/db";
import { sessionHasRunningBackgroundCommandOnBox } from "@opengeni/db/session-background-commands";
import {
  sandboxBackendForSdkBackendId,
  type NormalizedRunCredentialMaterial,
} from "@opengeni/runtime/sandbox";
import type { BackgroundCommandCredentialsTarget } from "../../background-command-credentials-contract";
import {
  initialBackgroundCredentialsState,
  type KeptOnBox,
} from "../background-command-credentials";
import type { BackgroundCloudIdentityMaterial } from "../run-credentials";
import type { StartBackgroundCommandCredentialRenewal } from "../types";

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
   * carrying `keepLiveDirectories` over while young enough and telling
   * `onKept` which were.
   */
  write: (
    material: NormalizedRunCredentialMaterial,
    keep: { keepLiveDirectories: string[]; onKept: (kept: KeptOnBox[]) => void },
  ) => Promise<"written" | "superseded">;
  onFailure?: (stage: "lookup" | "write" | "start", error: unknown) => void;
  hasRunningCommand?: typeof sessionHasRunningBackgroundCommandOnBox;
  now?: () => number;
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
  let carried: KeptOnBox[] = [];
  try {
    const written = await input.write(background.material, {
      keepLiveDirectories: (background.kept ?? []).map((kept) => kept.directory),
      onKept: (kept) => {
        carried = kept;
      },
    });
    if (written === "superseded") return false;
  } catch (error) {
    input.onFailure?.("write", error);
    return false;
  }
  const state = initialBackgroundCredentialsState(
    { ...box, providerBackend },
    background,
    (input.now ?? Date.now)(),
    carried,
  );
  // Nothing was written or carried over: the caller removes the generation.
  if (state.clouds.length === 0) return false;
  try {
    await input.start(state);
    return true;
  } catch (error) {
    input.onFailure?.("start", error);
    return false;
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
