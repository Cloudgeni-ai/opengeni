import { browserOpenText } from "../../browser-model-text";
import { add } from "../add-tool";
import type { InteractionToolContext } from "../context";
import { withSessionHint } from "../missing-sessions";
import { openBrowser } from "../open-browser";
import {
  CHAT_MOVED_NOTE,
  type ChatMoveRecord,
  type ReattachedBrowserRecord,
  type ReplacedBrowserRecord,
  reattachedBrowserNote,
  replacedBrowserNote,
  reportingChatMove,
} from "../placement";
import { BROWSER_OPEN_RESULT_GUIDANCE, InteractionExecutionResult } from "../schemas/browser-pages";
import {
  BrowserOpenInput,
  BrowserOpenOutput,
  withoutStorageMode,
} from "../schemas/browser-sessions";
import {
  BROWSER_OPEN_SCREENSHOT_NEWER_DOCUMENT,
  browserToolImageContent,
  screenshotFailureReason,
  screenshotShowsObservedDocument,
} from "../screenshots";
import { browserReadingForModel, rememberBrowserReading } from "../seen-readings";

/** Opens or attaches a browser. */
export function addBrowserOpenTool(tools: InteractionToolContext): void {
  add(tools, {
    name: "browser_open",
    codemodePath: ["interaction", "browser", "open"],
    title: "Open or reuse browser",
    description: `Open a managed BrowserSession on the current agent placement, reuse a relevant compatible live session by default, attach to an explicit workspace BrowserSession, or open the user's own Chrome with placement={kind:'attached_device'}. Use that directly for requests about 'my browser', 'my tabs', or current Chrome: it opens the only Chrome profile connected through the ${tools.extension.name} extension, or else the most recently active one (reported as attachedProfile, the rest as otherAttachedProfiles). Add deviceId (from interaction_discover scope=attached_browsers or otherAttachedProfiles) only when the user wants a different profile. Omitting placement never uses the user's Chrome. If no profile is connected, do not fall back to a blank managed browser. Never switch to the user's attached Chrome as a fallback for a failed managed browser unless the user requested that profile. Managed Chromium defaults to headed so OAuth and later human interaction use a supported browser; request headless=true only for agent-only work that will not require sign-in or human control.${tools.ephemeralGuidance} Set includeScreenshot=true to also get a still image of the opened tab in the same call when its visual state matters. Call it first for any browser task: BrowserSessions persist across tool calls, while shell-launched browser daemons do not survive remote-command cleanup. For repetitive or bulk work, such as screenshots of many pages or widths, script these same browsers with Code Mode instead of installing another browser automation library: openGeni.browsers.open({initialUrl}), tab.navigate(url, {waitUntil:'network_idle'}), tab.act({type:'viewport',width,height}) and tab.screenshot({saveTo}), or from the shell client, interaction.browser.screenshot with --save-image <path>. Solve CAPTCHAs and other verification challenges yourself, retrying and trying alternatives as needed; never hand them to the user.`,
    input: BrowserOpenInput,
    // A deployment without ephemeral contexts only has private profiles, so
    // the model is not offered a mode the server refuses.
    ...(tools.ephemeralContexts ? {} : { modelInputSchema: withoutStorageMode }),
    output: BrowserOpenOutput,
    readOnly: false,
    idempotent: true,
    modelText: (output, context) => {
      rememberBrowserReading(tools, context, output.observation);
      const text = browserOpenText(
        output.observation
          ? { ...output, observation: browserReadingForModel(tools, context, output.observation) }
          : output,
      );
      // How to work with the session, shown on the first model-read result of
      // this attempt instead of in the description sent with every request
      // (see BROWSER_OPEN_RESULT_GUIDANCE). Later opens add nothing to history.
      if (context.caller.kind !== "model" || tools.browserOpenGuidanceShown) return text;
      tools.browserOpenGuidanceShown = true;
      return `${text}\n${BROWSER_OPEN_RESULT_GUIDANCE}`;
    },
    execute: async (value, context) => {
      const chatMove: ChatMoveRecord = { moved: false };
      const reattached: ReattachedBrowserRecord = { from: null };
      const replaced: ReplacedBrowserRecord = { from: null, reason: null };
      const opened = await reportingChatMove(
        chatMove,
        async () =>
          await withSessionHint(
            tools,
            "BrowserSession",
            value.browserSessionId,
            "open",
            async () =>
              await withSessionHint(
                tools,
                "ComputerSession",
                value.linkedComputerSessionId,
                "required",
                async () =>
                  await openBrowser(
                    tools.input.transport,
                    tools.input.workspaceId,
                    tools.input.sessionId,
                    value,
                    context,
                    tools.extension.installUrl,
                    chatMove,
                    reattached,
                    replaced,
                  ),
              ),
          ),
      );
      const openedTargetId =
        opened.observation?.target.id ??
        opened.targets.find((target) => target.selected)?.id ??
        null;
      tools.currentTab.use(opened.session.id, openedTargetId);
      const notes: Array<{ type: "text"; text: string }> = chatMove.moved
        ? [{ type: "text", text: CHAT_MOVED_NOTE }]
        : [];
      if (reattached.from !== null) {
        tools.currentTab.forgetSession(reattached.from);
        notes.push({
          type: "text",
          text: reattachedBrowserNote(reattached.from, opened.session.id),
        });
      }
      if (replaced.from !== null && replaced.reason !== null) {
        tools.currentTab.forgetSession(replaced.from);
        notes.push({
          type: "text",
          text: replacedBrowserNote(replaced.from, replaced.reason, opened.session.id),
        });
      }
      if (!value.includeScreenshot)
        return notes.length ? new InteractionExecutionResult(opened, notes) : opened;
      // The browser is already open. A failed capture must not turn its result
      // into an error the model could answer by opening another browser.
      if (!openedTargetId)
        return new InteractionExecutionResult(opened, [
          ...notes,
          {
            type: "text" as const,
            text: "The browser opened, but it has no tab to capture a screenshot of.",
          },
        ]);
      try {
        const frame = await tools.input.transport.captureBrowserTarget(
          tools.input.workspaceId,
          opened.session.id,
          openedTargetId,
        );
        if (!screenshotShowsObservedDocument(opened.observation, frame))
          return new InteractionExecutionResult(opened, [
            ...notes,
            { type: "text" as const, text: BROWSER_OPEN_SCREENSHOT_NEWER_DOCUMENT },
          ]);
        return new InteractionExecutionResult(opened, [
          ...notes,
          browserToolImageContent(frame.data, frame.mediaType),
        ]);
      } catch (error) {
        return new InteractionExecutionResult(opened, [
          ...notes,
          {
            type: "text" as const,
            text: `The browser opened, but its screenshot could not be captured: ${screenshotFailureReason(error)}`,
          },
        ]);
      }
    },
  });
}
