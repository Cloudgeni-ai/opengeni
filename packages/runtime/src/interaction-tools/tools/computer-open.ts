import type { z } from "zod";
import { compactComputerImage } from "../../computer-image-encoding";
import {
  computerActionText,
  computerObservationText,
  computerOpenText,
} from "../../computer-model-text";
import { add } from "../add-tool";
import type { InteractionToolContext } from "../context";
import { withSessionHint } from "../missing-sessions";
import { launchMayHaveRunNote, launchOpenedComputerApp, openComputer } from "../open-computer";
import {
  PERSONAL_COMPUTERS_WAIT_MS,
  lookUpPersonalComputers,
  personalComputersNote,
  settledWithin,
  withReachableComputers,
} from "../personal-computers";
import { CHAT_MOVED_NOTE, type ChatMoveRecord, reportingChatMove } from "../placement";
import { InteractionExecutionResult } from "../schemas/browser-pages";
import { ComputerOpenInput, ComputerOpenOutput } from "../schemas/computers";
import { openedScreenshotTarget, screenshotFailureReason } from "../screenshots";
import { rememberComputerReading, rememberFullFrame } from "../seen-readings";

/** Opens or attaches a computer. */
export function addComputerOpenTool(tools: InteractionToolContext): void {
  add(tools, {
    name: "computer_open",
    codemodePath: ["interaction", "computer", "open"],
    title: "Open or reuse computer",
    description:
      "Open a ComputerSession on the current agent placement, reuse a relevant live session by default, or attach to an explicit workspace ComputerSession. To use another machine's screen, such as the person's own computer, pass placement {kind:'connected_machine',sandboxId} with a sandboxId from the machines that interaction_discover lists in its default scope; this chat then runs on that machine. Returns exact apps/windows/screens. Set includeScreenshot=true to also get a still image of the screen in the same call when its visual state matters. For a task about one app, pass applicationId (an app name, or on macOS its bundle ID such as com.apple.calculator) to launch or find it in the background and observe its window in the same call. Call it first for any computer task; computer_observe and computer_act then work on the session it returns. Read and operate other apps through them rather than scripting them with osascript, which makes macOS ask the person for permission and hangs the command. Solve CAPTCHAs and other verification challenges yourself, retrying and trying alternatives as needed; never hand them to the user.",
    input: ComputerOpenInput,
    output: ComputerOpenOutput,
    readOnly: false,
    idempotent: true,
    modelText: (output, context) => {
      const opened = computerOpenText(output);
      const existing = output.existing;
      if (existing) {
        if (context.caller.kind === "model") rememberComputerReading(tools, existing);
        // The listing above already says whether a person is using the
        // computer.
        const { personInputSecondsAgo: _said, ...target } = existing.target;
        return `${opened}\nNot launched: the app is already open in ${existing.target.id}; act on that target with the observation below.\n${computerObservationText({ ...existing, target })}`;
      }
      const launch = output.launch;
      if (!launch) return opened;
      if (launch.observation && context.caller.kind === "model")
        rememberComputerReading(tools, launch.observation);
      return `${opened}\n${computerActionText(launch)}`;
    },
    execute: async ({ includeScreenshot, applicationId, ...value }, context) => {
      const chatMove: ChatMoveRecord = { moved: false };
      // An open that names no computer and no machine lands on the chat's
      // current one, which may be its own cloud computer while the person
      // asked about theirs. Their online computers are read alongside, so
      // the result can name them; a failed or slow read names none.
      const personalComputers =
        !value.computerSessionId && !value.placement && !tools.personalComputersNamed
          ? lookUpPersonalComputers(tools)
          : undefined;
      let openResult: Awaited<ReturnType<typeof openComputer>>;
      try {
        openResult = await reportingChatMove(
          chatMove,
          async () =>
            await withSessionHint(
              tools,
              "ComputerSession",
              value.computerSessionId,
              "open",
              async () =>
                await openComputer(
                  tools.input.transport,
                  tools.input.workspaceId,
                  tools.input.sessionId,
                  value,
                  context,
                  chatMove,
                ),
            ),
        );
      } catch (error) {
        throw await withReachableComputers(error, value.placement, () =>
          lookUpPersonalComputers(tools),
        );
      }
      const { unavailable, ...opened } = openResult;
      tools.currentComputer.use(opened.session.id);
      // The computer is already open. A failed launch or capture must not turn
      // its result into an error the model could answer by opening another
      // computer: the result says what failed instead. A move of the chat to
      // this machine has already happened, so every result says so.
      const notes: Array<{ type: "text"; text: string }> = chatMove.moved
        ? [{ type: "text", text: CHAT_MOVED_NOTE }]
        : [];
      // Only an open on the chat's own computer waits for them, and only
      // briefly: naming them must never hold up or fail the open. The claim
      // comes before the wait, so parallel opens name them once.
      if (
        personalComputers &&
        !tools.personalComputersNamed &&
        opened.session.placement?.kind === "sandbox_group"
      ) {
        tools.personalComputersNamed = true;
        const computers = await settledWithin(personalComputers, PERSONAL_COMPUTERS_WAIT_MS);
        if (computers && computers.length > 0)
          notes.push({ type: "text", text: personalComputersNote(computers) });
        else tools.personalComputersNamed = false;
      }
      // Its screen is locked or shows another user's session: nothing on it
      // can be read, launched, captured or clicked, so say why and do nothing.
      if (unavailable)
        return new InteractionExecutionResult(opened, [
          ...notes,
          { type: "text" as const, text: unavailable },
        ]);
      let result: z.input<typeof ComputerOpenOutput> = opened;
      let appWindow: { id: string; targetGeneration: string } | null = null;
      if (applicationId) {
        const launched = await launchOpenedComputerApp(
          tools.input.transport,
          tools.input.workspaceId,
          opened,
          applicationId,
          context,
        );
        if ("existing" in launched) {
          result = { ...opened, existing: launched.existing };
          tools.currentComputer.use(opened.session.id, launched.existing.target.id);
          appWindow = launched.existing.target;
        } else if ("note" in launched) notes.push({ type: "text", text: launched.note });
        else {
          result = { ...opened, launch: launched.launch };
          const observed = launched.launch.observation?.target;
          if (launched.launch.state === "completed" && observed) {
            // Later reads and actions without a target start in the app.
            tools.currentComputer.use(opened.session.id, observed.id);
            if (observed.kind === "window") appWindow = observed;
          } else if (launched.launch.state === "completed") {
            notes.push({
              type: "text",
              text: `The computer opened and ${applicationId} started, but its window could not be read. Check computer_targets for its window.`,
            });
          } else if (launched.launch.state !== "failed") {
            notes.push({ type: "text", text: launchMayHaveRunNote(applicationId) });
          }
        }
      }
      if (!includeScreenshot)
        return notes.length ? new InteractionExecutionResult(result, notes) : result;
      // With a launched app, its window; otherwise the screen. A named app
      // with no observed window gets the screen only: another app's window
      // would pass for the app's.
      const target =
        appWindow ?? openedScreenshotTarget(opened.targets, { screenOnly: Boolean(applicationId) });
      if (!target)
        return new InteractionExecutionResult(result, [
          ...notes,
          {
            type: "text" as const,
            text: applicationId
              ? `No screenshot: no window of ${applicationId} was observed. Check computer_targets for its window.`
              : "The computer opened, but it has no screen or window to capture a screenshot of.",
          },
        ]);
      try {
        const frame = await tools.input.transport.captureComputerTarget(
          tools.input.workspaceId,
          opened.session.id,
          target.id,
        );
        // As in computer_observe: pixels of a target that changed since the
        // computer listed it would not match the targets the result names.
        if (frame.targetGeneration !== target.targetGeneration)
          return new InteractionExecutionResult(result, [
            ...notes,
            {
              type: "text" as const,
              text: "The computer opened, but its screen changed while it was captured; observe it for a current screenshot.",
            },
          ]);
        rememberFullFrame(tools, opened.session.id, target.id, frame);
        const image = await compactComputerImage(frame.data, frame.mediaType);
        return new InteractionExecutionResult(result, [
          ...notes,
          {
            type: "text" as const,
            text: `Screenshot of ${target.id}: frameId ${frame.frameId}, ${frame.width}x${frame.height} pixels; use these pixels for pointer coordinates.`,
          },
          {
            type: "image" as const,
            data: Buffer.from(image.data).toString("base64"),
            mimeType: image.mimeType,
          },
        ]);
      } catch (error) {
        return new InteractionExecutionResult(result, [
          ...notes,
          {
            type: "text" as const,
            text: `The computer opened, but its screenshot could not be captured: ${screenshotFailureReason(error)}`,
          },
        ]);
      }
    },
  });
}
