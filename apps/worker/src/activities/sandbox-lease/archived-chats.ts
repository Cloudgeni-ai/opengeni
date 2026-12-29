import { errorMessage } from "@opengeni/contracts/values";
import {
  appendSessionEventToSandboxGroup,
  forgetColdSandboxOfArchivedChats,
  listColdSandboxesOfArchivedChats,
} from "@opengeni/db";
import type { ControlActivityServices as ActivityServices } from "../types";

/** Time one pass may spend forgetting archived chats' cold sandboxes. */
const ARCHIVED_CHAT_SANDBOX_SWEEP_BUDGET_MS = 10_000;

const ARCHIVED_CHAT_SANDBOX_SWEEP_PAGE = 100;

/**
 * A stopped sandbox of a backend other than compute (a Modal or Docker box
 * kept as its saved workspace) is kept for the chats that work in it. Once
 * they are all archived (see `forgetColdSandboxOfArchivedChats`) it is
 * forgotten, as deleting those chats does, and the checkpoint GC that runs
 * next deletes its provider snapshots. A compute sandbox is ended by the
 * compute orphan sweep under the same rule. The chats are told on their
 * timeline, and the model on its next turn if one is restored
 * (`sandbox.box.terminated` with `drainReason: "group_end"`). Bounded by
 * time; a pass walks the inventory once in key order.
 */
export async function forgetColdSandboxesOfArchivedChats(
  db: ActivityServices["db"],
  observability: ActivityServices["observability"],
  options: { budgetMs?: number; pageSize?: number; now?: () => number } = {},
): Promise<{ examined: number; forgotten: number; failed: number }> {
  const result = { examined: 0, forgotten: 0, failed: 0 };
  const now = options.now ?? Date.now;
  const deadline = now() + (options.budgetMs ?? ARCHIVED_CHAT_SANDBOX_SWEEP_BUDGET_MS);
  const pageSize = options.pageSize ?? ARCHIVED_CHAT_SANDBOX_SWEEP_PAGE;
  let after: { workspaceId: string; sandboxGroupId: string } | null = null;
  while (now() < deadline) {
    const page = await listColdSandboxesOfArchivedChats(db, { after, limit: pageSize });
    for (const candidate of page) {
      if (now() >= deadline) break;
      result.examined += 1;
      after = candidate;
      try {
        if (!(await forgetColdSandboxOfArchivedChats(db, candidate))) continue;
      } catch (error) {
        result.failed += 1;
        observability.warn("sandbox reaper: forgetting an archived chats' sandbox failed", {
          workspaceId: candidate.workspaceId,
          sandboxGroupId: candidate.sandboxGroupId,
          error: errorMessage(error),
        });
        continue;
      }
      result.forgotten += 1;
      observability.info("sandbox reaper: forgot the stopped sandbox of archived chats", {
        workspaceId: candidate.workspaceId,
        sandboxGroupId: candidate.sandboxGroupId,
      });
      // Best-effort: the chats' record of it never affects the outcome.
      try {
        await appendSessionEventToSandboxGroup(
          db,
          candidate.workspaceId,
          candidate.sandboxGroupId,
          {
            type: "sandbox.box.terminated",
            payload: {
              actor: "reaper",
              persisted: false,
              archiveRevision: null,
              instanceId: null,
              providerMissingBeforeCapture: false,
              drainReason: "group_end",
              providerStopped: true,
            },
          },
        );
      } catch (error) {
        observability.warn("sandbox reaper: archived chats' sandbox event write failed", {
          workspaceId: candidate.workspaceId,
          sandboxGroupId: candidate.sandboxGroupId,
          error: errorMessage(error),
        });
      }
    }
    if (page.length < pageSize) break;
  }
  if (result.examined > 0) {
    observability.info("sandbox reaper: archived chats' sandbox sweep completed", result);
  }
  return result;
}
