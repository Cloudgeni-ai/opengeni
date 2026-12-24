import type { BrowserActionReceipt } from "@opengeni/contracts";
import { type InteractionTransport, OpenGeniApiError } from "@opengeni/sdk";
import type { z } from "zod";
import { add } from "../add-tool";
import { onTab } from "../browser-calls";
import type { InteractionToolContext } from "../context";
import { filterDiscoveredSessions } from "../discovery";
import { withSessionHint } from "../missing-sessions";
import { BrowserRecordingOutput } from "../schemas/browser-pages";
import { BrowserRecordInput } from "../schemas/browser-transfers";

/** The open browser of this chat, other than the one already tried, that
 * holds this recording, or null. Asks each with a read; stops nothing. */
async function recordingBrowser(
  tools: InteractionToolContext,
  recordingId: string,
  tried: string,
): Promise<string | null> {
  const { getBrowserRecording } = tools.input.transport;
  if (!getBrowserRecording) return null;
  const open = await tools.input.transport
    .listBrowserSessions(tools.input.workspaceId, {
      associatedSessionId: tools.input.sessionId,
      includeTerminal: false,
    })
    .then(({ sessions }) =>
      filterDiscoveredSessions(sessions, tools.input.sessionId, "current_session", false),
    )
    .catch(() => []);
  const candidates = open
    .filter((session) => session.id !== tried)
    .sort((left, right) => right.lastUsedAt.localeCompare(left.lastUsedAt));
  for (const session of candidates) {
    try {
      const recording = await getBrowserRecording.call(
        tools.input.transport,
        tools.input.workspaceId,
        session.id,
        recordingId,
      );
      if (recording.recordingId === recordingId) return session.id;
    } catch {
      // Not this browser's.
    }
  }
  return null;
}

/** Records a browser and saves the video. */
export function addBrowserRecordTool(tools: InteractionToolContext): void {
  add(tools, {
    name: "browser_record",
    codemodePath: ["interaction", "browser", "record"],
    title: "Record browser video",
    description:
      "Record a browser flow as a video, for proof of work or a demo. operation=start records the tab and follows the tabs you act on, open or select; frames are captured only when the page changes, so waiting costs nothing. Work normally, then operation=stop with the returned recordingId. Stop saves an MP4 in the workspace (default recordings/browser-<time>.mp4) with a .actions.json log beside it giving the time of each action, and returns the video's artifactId: show it with ![what it shows](artifact:<artifactId>). For edits such as cutting idle parts, speeding up, captions or narration, use ffmpeg (or install another tool), take timings from the action log, then publish the result with sandbox_file_publish. One recording per browser at a time, up to 30 minutes. Requires sessions:control and files:upload.",
    input: BrowserRecordInput,
    output: BrowserRecordingOutput,
    readOnly: false,
    idempotent: false,
    execute: async (value, context) => {
      const { startBrowserRecording, saveBrowserRecording } = tools.input.transport;
      if (!startBrowserRecording || !saveBrowserRecording) {
        throw new Error("browser recording is unavailable here");
      }
      if (value.operation === "start") {
        return await onTab(
          tools,
          value,
          context,
          "report",
          async ({ browserSessionId, targetId }) =>
            await startBrowserRecording.call(
              tools.input.transport,
              tools.input.workspaceId,
              browserSessionId,
              targetId,
            ),
        );
      }
      const browser = await tools.currentTab.session(value.browserSessionId);
      const save = async (browserSessionId: string) =>
        await saveBrowserRecording.call(
          tools.input.transport,
          tools.input.workspaceId,
          browserSessionId,
          value.recordingId!,
          {
            operationId: context.operationId,
            ...(value.destinationPath ? { destinationPath: value.destinationPath } : {}),
          },
        );
      let response: Awaited<ReturnType<typeof save>>;
      try {
        response = await withSessionHint(
          tools,
          "BrowserSession",
          value.browserSessionId,
          "current",
          async () => await save(browser.browserSessionId),
        );
      } catch (error) {
        // A stop without a browser goes to the one this chat used last, which
        // need not be the one recording: the agent may have switched browsers
        // since it started. The recording ID names one recording, so find the
        // browser of this chat that holds it.
        const owner =
          browser.implicit && error instanceof OpenGeniApiError && error.status === 404
            ? await recordingBrowser(tools, value.recordingId!, browser.browserSessionId)
            : null;
        if (owner === null) throw error;
        tools.currentTab.use(owner);
        response = await save(owner);
      }
      if (response.recording.recordingId !== value.recordingId) {
        throw new Error("Browser recording save returned another recording");
      }
      return response;
    },
  });
}

/**
 * The browser's own receipt for an action whose answer was lost: what it
 * recorded once the action settled, read for as long as the action itself
 * may run. Null when nothing was recorded under the ID, or no settled
 * receipt could be read in that time; the lost answer then stands.
 */
export async function recordedBrowserReceipt(
  transport: InteractionTransport,
  workspaceId: string,
  browserSessionId: string,
  operationId: string,
  deadlineMs: number,
): Promise<z.infer<typeof BrowserActionReceipt> | null> {
  const deadline = Date.now() + deadlineMs;
  let pause = 250;
  for (;;) {
    try {
      const receipt = await transport.getBrowserActionReceipt(
        workspaceId,
        browserSessionId,
        operationId,
      );
      if (
        receipt.state === "completed" ||
        receipt.state === "failed" ||
        receipt.state === "outcome_unknown"
      )
        return receipt;
    } catch (error) {
      // Nothing recorded: the action may not have reached the browser, or
      // may still be about to. Either way its outcome stays unknown.
      if (error instanceof OpenGeniApiError && error.status === 404) return null;
    }
    if (Date.now() + pause > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, pause));
    pause = Math.min(pause * 2, 2_000);
  }
}
