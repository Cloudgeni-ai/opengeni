import {
  BrowserClipboard,
  BrowserDiagnosticBatch,
  type BrowserDownloadSaveResponse,
  BrowserDownloadSaveToolResult,
  browserDownloadSaveProgressMessage,
} from "@opengeni/contracts";
import { add } from "../add-tool";
import { onTab } from "../browser-calls";
import type { InteractionToolContext } from "../context";
import { withSessionHint } from "../missing-sessions";
import { BrowserClipboardInput, BrowserDebugInput } from "../schemas/browser-actions";
import { BrowserDownloadsOutput } from "../schemas/browser-pages";
import {
  BROWSER_DOWNLOAD_SAVE_STEP_MARGIN_MS,
  BROWSER_DOWNLOAD_SAVE_STEP_WAIT_MS,
  BROWSER_DOWNLOAD_SAVE_TOOL_WAIT_MS,
  BrowserDownloadSaveInput,
  BrowserDownloadsInput,
} from "../schemas/browser-transfers";

/** Clipboard, diagnostics and downloads of a browser. */
export function addBrowserDataTools(tools: InteractionToolContext): void {
  add(tools, {
    name: "browser_clipboard",
    codemodePath: ["interaction", "browser", "clipboard"],
    title: "Read browser clipboard",
    description:
      "Read the bounded private clipboard of one exact BrowserSession. This never reads the connected machine or host OS clipboard. Use browser_act with a clipboard action to write, clear, copy, or paste.",
    input: BrowserClipboardInput,
    output: BrowserClipboard,
    readOnly: true,
    idempotent: true,
    execute: async (value) =>
      await withSessionHint(
        tools,
        "BrowserSession",
        value.browserSessionId,
        "required",
        async () =>
          await tools.input.transport.readBrowserClipboard(
            tools.input.workspaceId,
            value.browserSessionId,
          ),
      ),
  });

  add(tools, {
    name: "browser_debug",
    codemodePath: ["interaction", "browser", "debug"],
    title: "Inspect browser diagnostics",
    description:
      'Read bounded console errors, page errors, failed requests, and downloads for one exact browser tab. Include "request" in kinds to also list the tab\'s finished page, fetch and XHR requests with method, URL and status.',
    input: BrowserDebugInput,
    output: BrowserDiagnosticBatch,
    readOnly: true,
    idempotent: true,
    // Diagnostics belong to the tab from before a resume, which is gone.
    execute: async (value, context) =>
      await onTab(
        tools,
        value,
        context,
        "report",
        async ({ browserSessionId, targetId }) =>
          await tools.input.transport.listBrowserDiagnostics(
            tools.input.workspaceId,
            browserSessionId,
            targetId,
            {
              ...(value.kinds ? { kinds: value.kinds } : {}),
              ...(value.after !== undefined ? { after: value.after } : {}),
              ...(value.limit !== undefined ? { limit: value.limit } : {}),
            },
          ),
      ),
  });

  add(tools, {
    name: "browser_downloads",
    codemodePath: ["interaction", "browser", "downloads"],
    title: "Inspect browser downloads",
    description:
      "List browser-produced files or get one exact download by id. Metadata identifies completed bytes and their SHA-256; diagnostics alone do not expose a download id or file bytes. Use browser_download_save to materialize a completed download in its source session's workspace. In attached Chrome the person's own file also stays in their downloads folder. Lightpanda has no downloads.",
    input: BrowserDownloadsInput,
    output: BrowserDownloadsOutput,
    readOnly: true,
    idempotent: true,
    execute: async (value) =>
      await withSessionHint(
        tools,
        "BrowserSession",
        value.browserSessionId,
        "required",
        async () => {
          if (value.operation === "get") {
            const download = await tools.input.transport.getBrowserDownload(
              tools.input.workspaceId,
              value.browserSessionId,
              value.downloadId!,
            );
            if (
              download.browserSessionId !== value.browserSessionId ||
              download.id !== value.downloadId
            ) {
              throw new Error("Browser download belongs to another resource");
            }
            return download;
          }
          const response = await tools.input.transport.listBrowserDownloads(
            tools.input.workspaceId,
            value.browserSessionId,
          );
          // Downloads kept from before a suspension keep the controller generation
          // that fetched them, so only the browser binding must match.
          if (
            response.browserSessionId !== value.browserSessionId ||
            response.downloads.some(
              (download) => download.browserSessionId !== value.browserSessionId,
            )
          ) {
            throw new Error("Browser downloads belong to another session binding");
          }
          return response;
        },
      ),
  });

  add(tools, {
    name: "browser_download_save",
    codemodePath: ["interaction", "browser", "downloadSave"],
    title: "Save browser download to workspace",
    description:
      "Save one exact completed browser download to a portable relative path in the browser's source session workspace. Missing folders on that path are created. Requires sessions:control and files:upload. Returns the materialized destinationPath, fileId and integrity metadata; read the saved bytes with ordinary workspace file tools. A large download that is still moving after a while returns its progress and a message instead; calling again with the same arguments while the save runs joins it. Existing files are protected unless overwrite=true. The attempt operation id fences retries; uncertain outcomes must reconcile that same operation.",
    input: BrowserDownloadSaveInput,
    output: BrowserDownloadSaveToolResult,
    readOnly: false,
    idempotent: true,
    execute: async (value, context) =>
      await withSessionHint(
        tools,
        "BrowserSession",
        value.browserSessionId,
        "required",
        async () => {
          const checked = (response: BrowserDownloadSaveResponse, operationId: string) => {
            if (
              response.download.browserSessionId !== value.browserSessionId ||
              response.download.id !== value.downloadId ||
              response.operationId !== operationId ||
              response.destinationPath !== value.destinationPath
            ) {
              throw new Error("Browser download save returned another operation binding");
            }
            return response;
          };
          const request = {
            destinationPath: value.destinationPath,
            overwrite: value.overwrite,
          };
          const step = tools.input.transport.saveBrowserDownloadStep?.bind(tools.input.transport);
          if (!step) {
            // A narrower transport without bounded steps waits for the end.
            const response = await tools.input.transport.saveBrowserDownload(
              tools.input.workspaceId,
              value.browserSessionId,
              value.downloadId,
              { operationId: context.operationId, ...request },
            );
            return checked(response, context.operationId);
          }
          // Follow the save in bounded steps, like sandbox_file_publish: a
          // save that is still moving after this returns its progress, and the
          // next call with the same arguments joins the same save (the server
          // finds it by its request) instead of starting a second one.
          // The tool returns by its bound: each step waits on the server only
          // as long as the time left allows (less a margin for the rest of the
          // step), no step starts without that margin to spare, and a step
          // that still overruns is abandoned at the bound with the progress
          // already seen (the save itself keeps running and is joined next).
          const deadline = Date.now() + BROWSER_DOWNLOAD_SAVE_TOOL_WAIT_MS;
          let operationId = context.operationId;
          type SeenProgress = {
            state?: "uploading" | "importing";
            downloadId: string;
            transferredBytes?: number | undefined;
            sizeBytes?: number | undefined;
          };
          const progress = (result: SeenProgress) => ({
            ...(result.state ? { state: result.state } : {}),
            operationId,
            downloadId: result.downloadId,
            ...(result.transferredBytes !== undefined
              ? { transferredBytes: result.transferredBytes }
              : {}),
            ...(result.sizeBytes !== undefined ? { sizeBytes: result.sizeBytes } : {}),
            message: browserDownloadSaveProgressMessage(result),
          });
          let last: SeenProgress | null = null;
          for (let first = true; ; first = false) {
            const remaining = deadline - Date.now();
            if (!first && last && remaining < BROWSER_DOWNLOAD_SAVE_STEP_MARGIN_MS)
              return progress(last);
            const bound = new AbortController();
            const timer = setTimeout(() => bound.abort(), Math.max(0, remaining));
            let result: Awaited<ReturnType<typeof step>>;
            try {
              result = await step(
                tools.input.workspaceId,
                value.browserSessionId,
                value.downloadId,
                { operationId, ...request },
                {
                  joinRunning: true,
                  waitMs: Math.max(
                    0,
                    Math.min(
                      BROWSER_DOWNLOAD_SAVE_STEP_WAIT_MS,
                      remaining - BROWSER_DOWNLOAD_SAVE_STEP_MARGIN_MS,
                    ),
                  ),
                  signal: context.signal
                    ? AbortSignal.any([context.signal, bound.signal])
                    : bound.signal,
                },
              );
            } catch (error) {
              if (!bound.signal.aborted || context.signal?.aborted) throw error;
              return progress(last ?? { downloadId: value.downloadId });
            } finally {
              clearTimeout(timer);
            }
            if (!first && result.operationId !== operationId) {
              throw new Error("Browser download save returned another operation binding");
            }
            operationId = result.operationId;
            if (!("state" in result)) return checked(result, operationId);
            last = result;
            if (Date.now() + result.retryAfterMs + BROWSER_DOWNLOAD_SAVE_STEP_MARGIN_MS >= deadline)
              return progress(result);
            await new Promise((resolve) => setTimeout(resolve, result.retryAfterMs));
            context.signal?.throwIfAborted();
          }
        },
      ),
  });
}
