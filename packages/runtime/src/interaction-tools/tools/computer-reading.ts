import { ComputerTargetListResponse } from "@opengeni/contracts";
import { OpenGeniApiError } from "@opengeni/sdk";
import { compactComputerImage } from "../../computer-image-encoding";
import {
  computerObservationDiff,
  computerObservationText,
  computerTargetsText,
} from "../../computer-model-text";
import { add } from "../add-tool";
import { onComputer, onComputerWindow } from "../computer-calls";
import type { InteractionToolContext } from "../context";
import { InteractionExecutionResult } from "../schemas/browser-pages";
import {
  ComputerObserveInput,
  ComputerObserveOutput,
  ComputerTargetsInput,
} from "../schemas/computers";
import {
  fullFrameKey,
  rememberComputerReading,
  rememberFullFrame,
  seenComputerKey,
} from "../seen-readings";
import { apiErrorReason } from "../tool-errors";

/** Windows and screens of a computer. */
export function addComputerReadingTools(tools: InteractionToolContext): void {
  add(tools, {
    name: "computer_targets",
    codemodePath: ["interaction", "computer", "targets"],
    title: "List computer apps and windows",
    description:
      "List the current app, window, and screen targets for one exact ComputerSession without changing focus.",
    input: ComputerTargetsInput,
    output: ComputerTargetListResponse,
    readOnly: true,
    idempotent: true,
    modelText: (output) => computerTargetsText(output.targets),
    execute: async (value) =>
      await onComputer(
        tools,
        value.computerSessionId,
        async ({ computerSessionId }) =>
          await tools.input.transport.listComputerTargets(
            tools.input.workspaceId,
            computerSessionId,
          ),
      ),
  });

  add(tools, {
    name: "computer_observe",
    codemodePath: ["interaction", "computer", "observe"],
    title: "Observe app or window",
    description:
      "Read one ComputerSession app/window/screen target, causal generation, semantic accessibility tree, focus, frame identity, and a bounded current screenshot without taking control. capturedFrame gives the screenshot's exact pixel dimensions; use those pixels for pointer coordinates, not the target's native bounds or an image-preview size. An app target may return only its accessibility tree; observe one of its windows or the screen for pixels. In Code Mode, computer.targets.use(targetId).screenshot({saveTo}) or the shell client's --save-image <path> writes the screenshot to a file.",
    input: ComputerObserveInput,
    output: ComputerObserveOutput,
    readOnly: true,
    idempotent: true,
    modelText: (output, context) => {
      // A zoom is about pixels: its elements are shown as what changed since
      // the last reading, like an action's receipt.
      const base =
        context.caller.kind === "model" && output.capturedFrame?.region
          ? tools.computerSeen.get(seenComputerKey(output))
          : undefined;
      if (context.caller.kind === "model") rememberComputerReading(tools, output);
      const shown = (base && computerObservationDiff(base, output)) || output;
      // A window without a frame carries why beside this text.
      return output.capturedFrame || output.target.kind !== "app"
        ? computerObservationText(shown)
        : `${computerObservationText(shown)}\nNo screenshot of an app target; observe one of its windows or the screen for pixels.`;
    },
    execute: async (requested) =>
      await onComputerWindow(
        tools,
        requested,
        async (value) => {
          // The tree and the pixels are independent reads of the same target;
          // a generation mismatch below re-reads the tree once. An app target
          // spans several windows, so most adapters cannot photograph it; its
          // tree is then the whole observation instead of a failed read.
          const regionFrame = requested.region
            ? tools.fullFrameSizes.get(fullFrameKey(value.computerSessionId, value.targetId))
            : undefined;
          const capture = tools.input.transport
            .captureComputerTarget(
              tools.input.workspaceId,
              value.computerSessionId,
              value.targetId,
              {},
              requested.region
                ? { region: requested.region, ...(regionFrame ? { regionFrame } : {}) }
                : {},
            )
            .then(
              (frame) => ({ frame, error: null as unknown }),
              (error: unknown) => ({ frame: null, error }),
            );
          let observation = await tools.input.transport.observeComputerTarget(
            tools.input.workspaceId,
            value.computerSessionId,
            value.targetId,
          );
          const { frame, error } = await capture;
          if (frame === null) {
            if (observation.target.kind === "app") return observation;
            // The elements were read and only the picture was refused, for a
            // reason the API states (a sheet sticking out past its window,
            // say): the elements are still worth returning, with why there is
            // no screenshot. An outage or an unknown outcome still fails.
            if (error instanceof OpenGeniApiError && !error.outcomeUnknown && error.status < 500)
              return new InteractionExecutionResult(observation, [
                { type: "text", text: `No screenshot: ${apiErrorReason(error)}` },
              ]);
            throw error;
          }
          if (observation.target.targetGeneration !== frame.targetGeneration) {
            observation = await tools.input.transport.observeComputerTarget(
              tools.input.workspaceId,
              value.computerSessionId,
              value.targetId,
            );
          }
          if (observation.target.targetGeneration !== frame.targetGeneration) {
            throw new Error("computer target changed while its visual observation was captured");
          }
          rememberFullFrame(tools, value.computerSessionId, value.targetId, frame);
          // A server without zoom ignores the region and returns the full
          // screenshot; say so instead of presenting it as the zoom.
          const notZoomed = requested.region !== undefined && frame.region === undefined;
          const image = await compactComputerImage(frame.data, frame.mediaType);
          return new InteractionExecutionResult(
            {
              ...observation,
              frameId: frame.frameId,
              capturedFrame: {
                width: frame.width,
                height: frame.height,
                ...(frame.region ? { region: frame.region } : {}),
                ...(frame.region && frame.regionFrame ? { regionFrame: frame.regionFrame } : {}),
              },
            },
            [
              ...(notZoomed
                ? [
                    {
                      type: "text" as const,
                      text: "Not zoomed: this server does not support region, so this is the full screenshot of the target.",
                    },
                  ]
                : []),
              {
                type: "image",
                data: Buffer.from(image.data).toString("base64"),
                mimeType: image.mimeType,
              },
            ],
          );
        },
        () => null,
        true,
      ),
  });
}
