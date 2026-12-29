import { BrowserDownloadSaveRequest, BrowserRecordingSaveRequest } from "@opengeni/contracts";
import { z } from "zod";
import { CurrentBrowserSessionId, CurrentBrowserTargetId } from "./browser-pages";

export const TERMINAL_LIFECYCLES = new Set(["ended", "failed"]);

export const BrowserDownloadsInput = z
  .object({
    browserSessionId: z.string().uuid(),
    operation: z.enum(["list", "get"]).default("list"),
    downloadId: z.string().uuid().optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if ((value.operation === "get") !== (value.downloadId !== undefined)) {
      context.addIssue({
        code: "custom",
        path: ["downloadId"],
        message: "downloadId is required only for operation=get",
      });
    }
  });

/** How long browser_download_save follows a save before it returns its
 * progress, as sandbox_file_publish does; each step of the save answers
 * within about a minute and a half. */
export const BROWSER_DOWNLOAD_SAVE_TOOL_WAIT_MS = 150_000;

/** The most one step of a save may wait on the server (both of its legs). */
export const BROWSER_DOWNLOAD_SAVE_STEP_WAIT_MS = 90_000;

/** What a step takes beyond its wait (starting a leg, the database, the
 * network): a step is only started with at least this much time to spare,
 * and waits that much less than the time left. */
export const BROWSER_DOWNLOAD_SAVE_STEP_MARGIN_MS = 20_000;

export const BrowserDownloadSaveInput = BrowserDownloadSaveRequest.omit({ operationId: true })
  .extend({ browserSessionId: z.string().uuid(), downloadId: z.string().uuid() })
  .strict();

export const BrowserRecordInput = z
  .object({
    operation: z.enum(["start", "stop"]),
    browserSessionId: CurrentBrowserSessionId,
    targetId: CurrentBrowserTargetId.describe(
      "start only: the tab to record first. Omit to use the tab you used last.",
    ),
    recordingId: z.string().uuid().optional().describe("stop only: the id start returned."),
    destinationPath: BrowserRecordingSaveRequest.shape.destinationPath.describe(
      "stop only: workspace-relative .mp4 path. Defaults to recordings/browser-<time>.mp4.",
    ),
  })
  .strict()
  .superRefine((value, context) => {
    if ((value.operation === "stop") !== (value.recordingId !== undefined)) {
      context.addIssue({
        code: "custom",
        path: ["recordingId"],
        message: "recordingId is required only for operation=stop",
      });
    }
    if (value.operation === "start" && value.destinationPath !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["destinationPath"],
        message: "destinationPath is set on operation=stop",
      });
    }
  });
