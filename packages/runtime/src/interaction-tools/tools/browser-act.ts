import { type BrowserActionReceipt, browserActionDeadlineMs } from "@opengeni/contracts";
import type { z } from "zod";
import { browserActionText, browserObservationDiff } from "../../browser-model-text";
import { browserActModelInputSchema } from "../../interaction-tool-json-schema";
import { add } from "../add-tool";
import { onTab } from "../browser-calls";
import type { InteractionToolContext } from "../context";
import { isLostMutationResponse } from "../open-computer";
import { agentActionText, compactActionReceipt } from "../page-readings";
import { BrowserActInput, toDispatchedBrowserAction } from "../schemas/browser-actions";
import { BrowserAgentActionReceipt, InteractionExecutionResult } from "../schemas/browser-pages";
import {
  BROWSER_ACT_SCREENSHOT_NEWER_DOCUMENT,
  BROWSER_DIALOG_NO_SCREENSHOT,
  browserToolImageContent,
  screenshotFailureReason,
  screenshotShowsObservedDocument,
} from "../screenshots";
import {
  browserReadingForModel,
  noteFailedRequests,
  rememberBrowserReading,
} from "../seen-readings";
import { recordedBrowserReceipt } from "./browser-record";

function publishUploadPath(
  tools: InteractionToolContext,
  operationId: string,
  path: string,
): Promise<string> {
  const key = `${operationId}\u0000${path}`;
  let published = tools.publishedUploads.get(key);
  if (!published) {
    const transport = tools.input.transport;
    if (!transport.publishSandboxFileArtifact) {
      throw new Error(
        "upload by path is unavailable here; publish the file with sandbox_file_publish and pass its artifactId in workspaceFileIds",
      );
    }
    published = transport
      .publishSandboxFileArtifact(tools.input.workspaceId, tools.input.sessionId, { path })
      .then((receipt) => receipt.artifact.artifactId);
    published.catch(() => tools.publishedUploads.delete(key));
    tools.publishedUploads.set(key, published);
  }
  return published;
}

/** Acts on a page. */
export function addBrowserActTool(tools: InteractionToolContext): void {
  add(tools, {
    name: "browser_act",
    codemodePath: ["interaction", "browser", "act"],
    title: "Act in browser tab",
    description:
      "Perform one semantic-first browser action or bounded batch. Prefer action={type:'batch',actions:[...],fenceEachAction:true} for predictable edits in the same observed document, such as filling known form fields before one authorized submit. Pause for new page state, a dialog, or a decision instead of batching steps that depend on an unseen result. Role, label, text, placeholder, test id and CSS locators wait up to 10 s for their element to appear, and input actions wait while it is disabled, so a known sequence across page changes (open a record, open its edit form, fill it, save) can run as one batch without fenceEachAction; use those locators there, because a ref only names an element you have already seen. When a procedure repeats for many records, do the first step by step, then run the rest together: as many whole records per batch as fit in its 32 actions, each record ending with a wait (condition 'visible', timeoutMs 10000) for what its successful save shows so that a failed record stops the batch, or one Code Mode loop over all of them that checks each result. Reuse a page observation, when present, from browser_open, tab open/select or a prior action; observe only when none is present or it lacks needed content. Observe again after page changes or when needed content was omitted. If an action reports outcome_unknown, inspect the outcome and do not replay the batch. Use navigate with waitUntil ('load' or 'network_idle') to wait for the page before acting or capturing it. Use viewport to set page width and height (mobile:true adds mobile layout and touch emulation), then check the measured viewport in the returned observation; emulation does not prove physical mobile-browser behavior. viewport_reset returns the tab to its window's own size and scale. Use history back/forward for tab navigation; keypress shortcuts are page input and may not navigate browser history. A press key is one character or a key name (Enter, Tab, Escape, Backspace, Delete, Insert, Home, End, PageUp, PageDown, ArrowUp/Down/Left/Right, Space, F1-F24), optionally prefixed by Ctrl+, Alt+, Shift+, Meta+ or Mod+. The explicit activate action foregrounds the target in the user's desktop browser; use only when that is intended. Permission actions set a web permission for this tab's exact current top-level origin; in the person's own Chrome, only camera, microphone, geolocation and notifications, in a tab this session opened, once they allow it. The default receipt includes the page outline after the action, in the browser_observe format; after your first reading of a page it lists only the elements that changed since your last reading of it, and the refs you hold stay valid. Set view=full for every element, or view=none when no post-action outline is needed; browser_observe always returns the whole outline. Set includeScreenshot=true to also get a still image of the tab after the action, in the same call, when the page's visual state matters. An upload action takes paths of files in this session's workspace, or workspace File IDs such as a sandbox_file_publish artifactId. Text in fill, type and clipboard write may contain {{secret:…}} references; the value (or the current TOTP code for /otp) is typed at dispatch and never shown to you. Use type with mode:'keys' for split one-time-code boxes or inputs that ignore pasted text.",
    input: BrowserActInput,
    modelInputSchema: browserActModelInputSchema,
    output: BrowserAgentActionReceipt,
    readOnly: false,
    idempotent: true,
    modelText: (receipt, context) => {
      if (context.caller.kind !== "model") return agentActionText(receipt);
      if ("protocolVersion" in receipt) {
        tools.browserSeen.delete(receipt.targetId);
        return agentActionText(receipt);
      }
      const observation = receipt.observation;
      if (!observation) return agentActionText(receipt);
      const base = tools.browserSeen.get(observation.target.id);
      rememberBrowserReading(tools, context, observation);
      const shown = base ? browserObservationDiff(base, observation) : null;
      return browserActionText({
        ...receipt,
        observation: browserReadingForModel(tools, context, shown ?? observation),
      });
    },
    // An action never runs on a page that reloaded since the agent saw it.
    execute: async (value, context) =>
      await onTab(tools, value, context, "report", async ({ browserSessionId, targetId }) => {
        const action = await toDispatchedBrowserAction(value.action, (path) =>
          publishUploadPath(tools, context.operationId, path),
        );
        // Omitted fences are resolved by the API from the live target in the same
        // request, so acting on the current document costs one round trip.
        const request = {
          operationId: context.operationId,
          targetId,
          ...(value.expectedTargetGeneration === undefined
            ? {}
            : { expectedTargetGeneration: value.expectedTargetGeneration }),
          ...(value.expectedDocumentGeneration === undefined
            ? {}
            : { expectedDocumentGeneration: value.expectedDocumentGeneration }),
          ...(value.expectedFrameId === undefined
            ? {}
            : { expectedFrameId: value.expectedFrameId }),
          ...(value.view === "none" ? { observationMode: "none" as const } : {}),
          action,
        };
        let receipt: z.infer<typeof BrowserActionReceipt>;
        try {
          receipt = await tools.input.transport.actInBrowser(
            tools.input.workspaceId,
            browserSessionId,
            request,
          );
        } catch (error) {
          // The request reached the API, but its answer was lost on the way
          // back. The browser records each action under its operation ID, so
          // read what it did rather than report a network error for an action
          // that may well have completed.
          const recorded = isLostMutationResponse(error)
            ? await recordedBrowserReceipt(
                tools.input.transport,
                tools.input.workspaceId,
                browserSessionId,
                context.operationId,
                browserActionDeadlineMs(action),
              )
            : null;
          if (!recorded) throw error;
          receipt = recorded;
        }
        const projected = value.view === "full" ? receipt : compactActionReceipt(receipt);
        if (!("protocolVersion" in projected) && projected.observation)
          await noteFailedRequests(tools, context, browserSessionId, projected.observation);
        if (!value.includeScreenshot) return projected;
        // A tab cannot be captured while a JavaScript dialog is open; the
        // receipt already names the dialog.
        if (receipt.observation?.dialog)
          return new InteractionExecutionResult(projected, [
            { type: "text" as const, text: BROWSER_DIALOG_NO_SCREENSHOT },
          ]);
        // The action has already run. A failed capture must not turn its
        // receipt into an error the model could answer by replaying the action.
        try {
          const frame = await tools.input.transport.captureBrowserTarget(
            tools.input.workspaceId,
            browserSessionId,
            targetId,
          );
          if (!screenshotShowsObservedDocument(receipt.observation, frame))
            return new InteractionExecutionResult(projected, [
              { type: "text" as const, text: BROWSER_ACT_SCREENSHOT_NEWER_DOCUMENT },
            ]);
          return new InteractionExecutionResult(projected, [
            browserToolImageContent(frame.data, frame.mediaType),
          ]);
        } catch (error) {
          return new InteractionExecutionResult(projected, [
            {
              type: "text" as const,
              text: `The action ran, but its screenshot could not be captured: ${screenshotFailureReason(error)}`,
            },
          ]);
        }
      }),
  });
}
