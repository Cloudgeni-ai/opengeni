import { errorMessage } from "@opengeni/contracts/values";
import { settleBrowserDownloadSaveFromImport } from "@opengeni/db";
import {
  type ConnectedMachineBackgroundCommandClaim,
  readWorkspaceTransferCommandOutput,
} from "@opengeni/db/session-background-commands";
import {
  type WorkspaceTransferReceipt,
  parseWorkspaceTransferReceipts,
  workspaceTransferDirectory,
  workspaceTransferRemoveScript,
  workspaceTransferSettleScript,
} from "@opengeni/runtime/sandbox";
import { recordRetainedProcessReconciliation } from "../../observability-metrics/retained-processes";
import type { ControlActivityServices as ActivityServices } from "../types";
import { type RetainedProcessProbeSession, withRetainedProcessProbeTimeout } from "./probe-session";
import type { WorkspaceTransferSettler } from "./types";

/**
 * When the settled connected command is an internal workspace transfer job,
 * finish what the receipt it printed reports, through the same settlement a
 * request reading the job uses. Its directory on the machine is left to the
 * next request that reads it (the job already removed its signed
 * configuration and partial file); the reaper runs nothing on a person's own
 * machine. Best effort: a failure is logged and the save stays for a read.
 */
export async function settleConnectedWorkspaceTransfer(
  db: ActivityServices["db"],
  observability: ActivityServices["observability"],
  claim: Pick<
    ConnectedMachineBackgroundCommandClaim,
    "accountId" | "workspaceId" | "sessionId" | "commandId"
  >,
  settle: WorkspaceTransferSettler = workspaceTransferSaveSettler(
    db,
    observability,
    claim.workspaceId,
  ),
): Promise<void> {
  try {
    const output = await readWorkspaceTransferCommandOutput(db, {
      accountId: claim.accountId,
      workspaceId: claim.workspaceId,
      sessionId: claim.sessionId,
      commandId: claim.commandId,
    });
    if (output === null) return;
    // Only whole lines: a receipt line whose end has not arrived is no receipt.
    const receipts = parseWorkspaceTransferReceipts(output.slice(0, output.lastIndexOf("\n") + 1));
    if (receipts.length > 0) await settle(receipts);
  } catch (error) {
    observability.warn("sandbox reaper: connected workspace transfer settlement failed", {
      commandId: claim.commandId,
      error: errorMessage(error),
    });
  }
}

/**
 * Finishes the browser download saves that finished transfer jobs report,
 * through the same settlement a request that reads the job's result uses, so
 * a save nobody read does not stay dispatched. Returns the operation ids
 * whose job is settled (completed, or recorded as not matching its receipt)
 * and may be removed from the box; a receipt that belongs to no save is left
 * for the request that reads it.
 */
export function workspaceTransferSaveSettler(
  db: ActivityServices["db"],
  observability: ActivityServices["observability"],
  workspaceId: string,
): WorkspaceTransferSettler {
  return async (receipts) => {
    const settled: string[] = [];
    for (const receipt of receipts) {
      try {
        const result = await settleBrowserDownloadSaveFromImport(db, {
          workspaceId,
          operationId: receipt.operationId,
          receipt: {
            destinationPathSha256: receipt.destinationPathSha256,
            sizeBytes: receipt.sizeBytes,
            sha256: receipt.sha256,
          },
        });
        if (result.kind !== "not_a_dispatched_save") settled.push(receipt.operationId);
        recordRetainedProcessReconciliation(observability, `workspace_transfer_${result.kind}`);
      } catch (error) {
        observability.warn("sandbox reaper: workspace transfer receipt settlement failed", {
          operationId: receipt.operationId,
          error: errorMessage(error),
        });
      }
    }
    return settled;
  };
}

/** How long the in-box transfer sweep (and its follow-up removal) may take. */
const WORKSPACE_TRANSFER_SWEEP_YIELD_MS = 30_000;

/**
 * Run the transfer settle script on a box whose `workspace_transfer` process
 * just ended. It prints the receipt of each finished job and removes, after
 * proving each job's shell is gone, what jobs killed outright left behind (a
 * signed configuration, a partial file); running jobs are left alone. Each
 * receipt goes to `settle`, and the jobs it settled are then removed.
 * `partialPath` is the partial file the settled process's import recorded
 * with its custody: it is removed if that job is gone together with its
 * directory (the box lost its private directory). Best effort: any failure
 * leaves the jobs to the next settlement, the next launch's sweep or a later
 * read.
 */
export async function sweepWorkspaceTransferJobs(
  session: Pick<RetainedProcessProbeSession, "execCommand">,
  settle: WorkspaceTransferSettler,
  partialPath?: string | null,
): Promise<{ receipts: WorkspaceTransferReceipt[]; removed: string[] }> {
  const none = { receipts: [], removed: [] };
  if (typeof session.execCommand !== "function") return none;
  const run = (cmd: string) =>
    withRetainedProcessProbeTimeout(
      session.execCommand!({
        cmd,
        tty: false,
        yieldTimeMs: WORKSPACE_TRANSFER_SWEEP_YIELD_MS,
        maxOutputTokens: 16_000,
      }),
      WORKSPACE_TRANSFER_SWEEP_YIELD_MS + 5_000,
    );
  let receipts: WorkspaceTransferReceipt[];
  try {
    const output = await run(workspaceTransferSettleScript({ partialPath }));
    receipts = typeof output === "string" ? parseWorkspaceTransferReceipts(output) : [];
  } catch {
    return none;
  }
  if (receipts.length === 0) return { receipts, removed: [] };
  let removed: string[] = [];
  try {
    removed = await settle(receipts);
    if (removed.length > 0)
      await run(
        workspaceTransferRemoveScript(
          removed.map((operationId) => workspaceTransferDirectory("import", operationId)),
        ),
      );
  } catch {
    // The receipts stay in the box for the next settlement or read.
  }
  return { receipts, removed };
}
