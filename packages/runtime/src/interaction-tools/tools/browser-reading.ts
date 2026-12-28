import type { BrowserObservation } from "@opengeni/contracts";
import { OpenGeniApiError } from "@opengeni/sdk";
import type { z } from "zod";
import { browserReadText, browserTabsText } from "../../browser-model-text";
import { add } from "../add-tool";
import { onBrowser, onTab } from "../browser-calls";
import type { InteractionToolContext } from "../context";
import { agentObservationText, agentTargetList, readBrowserObservation } from "../page-readings";
import { projectBrowserObservation } from "../page-view";
import { BrowserObserveInput, BrowserTabsOutput } from "../schemas/browser-actions";
import {
  BrowserAgentObservation,
  BrowserReadInput,
  BrowserReadToolOutput,
  BrowserScreenshotInput,
  BrowserScreenshotOutput,
  InteractionExecutionResult,
  screenshotNote,
} from "../schemas/browser-pages";
import { BrowserTabsInput } from "../schemas/browser-sessions";
import { BROWSER_DIALOG_NO_SCREENSHOT, browserToolImageContent } from "../screenshots";
import {
  browserReadingForModel,
  noteFailedRequests,
  rememberBrowserReading,
} from "../seen-readings";

/** Tabs, page readings and screenshots of a browser. */
export function addBrowserReadingTools(tools: InteractionToolContext): void {
  add(tools, {
    name: "browser_tabs",
    codemodePath: ["interaction", "browser", "tabs"],
    title: "Manage browser tabs",
    description:
      "List, open, logically select, or close tabs in one exact BrowserSession. Selection changes the BrowserSession's default target, not the visible desktop tab. New attached-Chrome tabs open in the background. Use browser_act activate only when foregrounding the owned tab is explicitly intended. Closing a tab does not release the browser process; use browser_lifecycle for session cleanup. Returns the authoritative complete tab list after the operation. Open/select also return the page outline. Act on its elements directly; observe again after later page changes.",
    input: BrowserTabsInput,
    output: BrowserTabsOutput,
    readOnly: false,
    idempotent: false,
    modelText: (output, context) => {
      rememberBrowserReading(tools, context, output.mutationObservation);
      return browserTabsText(
        output.mutationObservation
          ? {
              ...output,
              mutationObservation: browserReadingForModel(
                tools,
                context,
                output.mutationObservation,
              ),
            }
          : output,
      );
    },
    execute: async (value, context) =>
      await onBrowser(tools, value, context, async ({ browserSessionId }, progress) => {
        let mutationObservation: z.infer<typeof BrowserObservation> | undefined;
        if (value.operation === "open") {
          mutationObservation = await tools.input.transport.openBrowserTarget(
            tools.input.workspaceId,
            browserSessionId,
            { ...(value.url ? { url: value.url } : {}) },
          );
        } else if (value.operation === "select") {
          mutationObservation = await tools.input.transport.selectBrowserTarget(
            tools.input.workspaceId,
            browserSessionId,
            value.targetId,
          );
        } else if (value.operation === "close") {
          const closed = await tools.input.transport.closeBrowserTarget(
            tools.input.workspaceId,
            browserSessionId,
            value.targetId,
          );
          tools.currentTab.forgetTarget(browserSessionId, value.targetId);
          return agentTargetList(closed);
        }
        if (mutationObservation) progress.changed = true;
        const tabs = await tools.input.transport.listBrowserTargets(
          tools.input.workspaceId,
          browserSessionId,
        );
        if (mutationObservation) {
          tools.currentTab.use(browserSessionId, mutationObservation.target.id);
          return {
            ...agentTargetList(tabs),
            mutationObservation: projectBrowserObservation(mutationObservation, "compact"),
          };
        }
        return agentTargetList(tabs);
      }),
  });

  add(tools, {
    name: "browser_observe",
    codemodePath: ["interaction", "browser", "observe"],
    title: "Observe browser tab",
    description:
      "Read one tab's URL, title, viewport and accessibility outline: one line per element, role \"name\" [ref] value and states, indented by nesting. Locate an element by role and name, or by ref ({kind:'ref',ref}); refs are listed on controls and other actionable elements, not on text and layout lines. The default view is selective and says how many elements it left out; it is not a complete page tree. Set view=full for every element with its ref. Set includeScreenshot=true to add a current still image as tool image content; browser_screenshot is faster when only pixels are needed.",
    input: BrowserObserveInput,
    output: BrowserAgentObservation,
    readOnly: true,
    idempotent: true,
    modelText: (output, context) => {
      if ("agentView" in output) rememberBrowserReading(tools, context, output);
      // A complete view lists more than the model's last outline holds.
      else if (context.caller.kind === "model") tools.browserSeen.delete(output.target.id);
      return agentObservationText(browserReadingForModel(tools, context, output));
    },
    execute: async (value, context) =>
      await onTab(tools, value, context, "replay", async ({ browserSessionId, targetId }) => {
        const observationRequest = tools.input.transport.observeBrowserTarget(
          tools.input.workspaceId,
          browserSessionId,
          targetId,
        );
        if (!value.includeScreenshot)
          return await noteFailedRequests(
            tools,
            context,
            browserSessionId,
            projectBrowserObservation(await observationRequest, value.view ?? "compact"),
          );
        // These are independent reads. Settle both before returning an error so
        // the tool never leaves an outstanding capture behind after a failed read.
        const [observed, captured] = await Promise.allSettled([
          observationRequest,
          Promise.resolve().then(() =>
            tools.input.transport.captureBrowserTarget(
              tools.input.workspaceId,
              browserSessionId,
              targetId,
            ),
          ),
        ]);
        if (observed.status === "rejected") throw observed.reason;
        // A tab cannot be captured while a JavaScript dialog is open; the
        // observation names the dialog.
        if (captured.status === "rejected" && observed.value.dialog)
          return new InteractionExecutionResult(
            await noteFailedRequests(
              tools,
              context,
              browserSessionId,
              projectBrowserObservation(observed.value, value.view ?? "compact"),
            ),
            [{ type: "text" as const, text: BROWSER_DIALOG_NO_SCREENSHOT }],
          );
        if (captured.status === "rejected") throw captured.reason;
        let observation = observed.value;
        const frame = captured.value;
        if (
          observation.target.targetGeneration !== frame.targetGeneration ||
          observation.target.documentGeneration !== frame.documentGeneration
        ) {
          observation = await tools.input.transport.observeBrowserTarget(
            tools.input.workspaceId,
            browserSessionId,
            targetId,
          );
        }
        if (
          observation.target.targetGeneration !== frame.targetGeneration ||
          observation.target.documentGeneration !== frame.documentGeneration
        ) {
          throw new Error("browser target changed while its visual observation was captured");
        }
        return new InteractionExecutionResult(
          await noteFailedRequests(
            tools,
            context,
            browserSessionId,
            projectBrowserObservation(observation, value.view ?? "compact"),
          ),
          [browserToolImageContent(frame.data, frame.mediaType)],
        );
      }),
  });

  add(tools, {
    name: "browser_read",
    codemodePath: ["interaction", "browser", "read"],
    title: "Read focused browser content",
    description:
      "Search, count, or read a subtree from one tab's accessibility snapshot; filter by ref, role, name, accessibility text, state, or action, and scopeRef. AX mode refreshes the full tree internally and cannot return DOM attributes. Use mode=dom with a ref, CSS, test-id, or placeholder locator for bounded element text, a long field value, or allowlisted attributes, or a CSS selector for count. Content-matching role/label/text locators and CSS attribute/pseudo selectors are rejected for DOM reads to prevent secret-value probing. DOM reads use exact causal fences and only fixed, read-only browser-side projection; callers cannot supply JavaScript. Ref DOM locators refresh accessibility; CSS/test-id/placeholder locators avoid that scan.",
    input: BrowserReadInput,
    output: BrowserReadToolOutput,
    readOnly: true,
    idempotent: true,
    modelText: (output) =>
      output.source === "accessibility" ? browserReadText(output) : JSON.stringify(output),
    execute: async (value, context) =>
      await onTab(tools, value, context, "replay", async ({ browserSessionId, targetId }) => {
        if (value.mode === "dom") {
          const state =
            value.expectedTargetGeneration !== undefined &&
            value.expectedDocumentGeneration !== undefined &&
            value.expectedFrameId !== undefined
              ? null
              : await tools.input.transport.getBrowserTargetState(
                  tools.input.workspaceId,
                  browserSessionId,
                  targetId,
                );
          const fences = {
            expectedTargetGeneration: value.expectedTargetGeneration ?? state!.targetGeneration,
            expectedDocumentGeneration:
              value.expectedDocumentGeneration === undefined
                ? state!.documentGeneration
                : value.expectedDocumentGeneration,
            expectedFrameId:
              value.expectedFrameId === undefined ? state!.frameId : value.expectedFrameId,
          };
          const documentGeneration = fences.expectedDocumentGeneration;
          const frameId = fences.expectedFrameId;
          if (documentGeneration === null || frameId === null) {
            throw new OpenGeniApiError(409, "browser target has no inspectable document", {
              code: "document_unavailable",
              retryable: true,
            });
          }
          const inspectedFences = {
            expectedTargetGeneration: fences.expectedTargetGeneration,
            expectedDocumentGeneration: documentGeneration,
            expectedFrameId: frameId,
          };
          const dom = value.dom!;
          const request =
            dom.kind === "element"
              ? {
                  ...inspectedFences,
                  kind: "element" as const,
                  locator: dom.locator,
                  ...(dom.attributes ? { attributes: dom.attributes } : {}),
                  maxChars: dom.maxChars ?? 4_096,
                  ...(dom.offset ? { offset: dom.offset } : {}),
                }
              : { ...inspectedFences, kind: "count" as const, selector: dom.selector };
          const read = await tools.input.transport.readBrowserDom(
            tools.input.workspaceId,
            browserSessionId,
            targetId,
            request,
          );
          // Text and value take the character budget first, so the text or
          // value itself was cut only when they used (nearly) all of it; a
          // page can end one character early to keep a character whole.
          // Clipped attributes or options alone offer no next page.
          const textChars = read.text?.length ?? 0;
          const valueChars = read.value?.length ?? 0;
          const textCut =
            dom.kind === "element" &&
            read.truncated &&
            Math.max(textChars, valueChars) > 0 &&
            textChars + valueChars >= (dom.maxChars ?? 4_096) - 1;
          return {
            ...read,
            source: "dom" as const,
            ...(textCut ? { nextOffset: (dom.offset ?? 0) + Math.max(textChars, valueChars) } : {}),
          };
        }
        return readBrowserObservation(
          await tools.input.transport.observeBrowserTarget(
            tools.input.workspaceId,
            browserSessionId,
            targetId,
          ),
          value,
        );
      }),
  });

  add(tools, {
    name: "browser_screenshot",
    codemodePath: ["interaction", "browser", "screenshot"],
    title: "Capture browser screenshot",
    description:
      "Capture a current browser tab screenshot without reading its accessibility tree. The image is returned as tool image content, with small structured frame metadata. Set fullPage=true to capture the whole scrollable page when supported; large pages may take longer or exceed capture bounds. Set quality lower to reduce JPEG bytes if a large capture exceeds the Code Mode image limit. In Code Mode, tab.screenshot({saveTo}) or the shell client's --save-image <path> writes the image to a file, and Code Mode output names image files instead of carrying their pixels.",
    input: BrowserScreenshotInput,
    output: BrowserScreenshotOutput,
    readOnly: true,
    idempotent: true,
    execute: async (value, context) =>
      await onTab(tools, value, context, "replay", async ({ browserSessionId, targetId }) => {
        const frame = await tools.input.transport.captureBrowserTarget(
          tools.input.workspaceId,
          browserSessionId,
          targetId,
          {},
          {
            fullPage: value.fullPage ?? false,
            ...(value.quality ? { quality: value.quality } : {}),
          },
        );
        return new InteractionExecutionResult(
          {
            kind: "browser_screenshot" as const,
            browserSessionId: frame.browserSessionId,
            targetId: frame.targetId,
            frameId: frame.frameId,
            targetGeneration: frame.targetGeneration,
            documentGeneration: frame.documentGeneration,
            mediaType: frame.mediaType,
            width: frame.width,
            height: frame.height,
            deviceScaleFactor: frame.deviceScaleFactor,
            scrollX: frame.scrollX,
            scrollY: frame.scrollY,
            capturedAt: frame.capturedAt,
            fullPage: value.fullPage ?? false,
            ...screenshotNote(frame),
          },
          [browserToolImageContent(frame.data, frame.mediaType)],
        );
      }),
  });
}
