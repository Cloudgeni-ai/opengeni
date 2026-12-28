import { ComputerClipboard, ComputerSessionMutationResponse } from "@opengeni/contracts";
import {
  computerActionText,
  computerObservationDiff,
  computerReadingUnchanged,
} from "../../computer-model-text";
import { computerActModelInputSchema } from "../../interaction-tool-json-schema";
import { add } from "../add-tool";
import { actInComputerBatch, supportsActionBatches } from "../computer-batches";
import { onComputer, onComputerWindow } from "../computer-calls";
import type { InteractionToolContext } from "../context";
import { withSessionHint } from "../missing-sessions";
import {
  ComputerActInput,
  ComputerActOutput,
  ComputerClipboardInput,
  ComputerLifecycleInput,
  type ResolvedComputerActInput,
} from "../schemas/computers";
import { rememberComputerReading, seenComputerKey } from "../seen-readings";

/** Clipboard, actions and the life of a computer. */
export function addComputerActTools(tools: InteractionToolContext): void {
  add(tools, {
    name: "computer_clipboard",
    codemodePath: ["interaction", "computer", "clipboard"],
    title: "Read computer clipboard",
    description:
      "Read the bounded native OS clipboard for one exact ComputerSession graphical seat. This may be shared by ComputerSessions on the same physical login seat and is never the BrowserSession private clipboard. Use computer_act clipboard actions to write, clear, copy, or paste.",
    input: ComputerClipboardInput,
    output: ComputerClipboard,
    readOnly: true,
    idempotent: true,
    execute: async (value) =>
      await onComputer(
        tools,
        value.computerSessionId,
        async ({ computerSessionId }) =>
          await tools.input.transport.readComputerClipboard(
            tools.input.workspaceId,
            computerSessionId,
          ),
      ),
  });

  add(tools, {
    name: "computer_act",
    codemodePath: ["interaction", "computer", "act"],
    title: "Act in app or window",
    description:
      "Perform one action in an exact ComputerSession target. Prefer semantic actions from computer_observe: on macOS they can invoke controls and set values without foregrounding the app. Pointer, keyboard, target focus, screen actions, and clipboard paste use the physical graphical seat and may change the user's foreground app; use them only when foreground control is explicitly intended. For pointer actions, set action.frameId from the observed frame and use coordinates in the returned screenshot's pixels; do not scale them to target.bounds. A pixel frame fence applies only to pointer actions; semantic actions use the observation fence even if a frame ID is supplied. Supplying the target generation and relevant action fence preserves the exact observation without refreshing it. Omit fences to use a fresh observation automatically. Keyboard type, set_value and clipboard write text may contain {{secret:…}} references, typed at dispatch and never shown to you. When you already know several steps in the same target, such as pressing a run of buttons or filling known fields, send them in one call with action={type:'batch',actions:[...]} (semantic and keyboard actions): they run in order, stop at the first failure, and return the target's state after the last one. A later action may name, by role and name instead of ref (\"button:Save\"), an element that an earlier one brings up, such as the next page or a form that is still loading; on macOS and in Linux sandboxes it waits up to 10 seconds for it to appear and enable. set_value true or false on a checkbox or switch leaves it in that state and presses it only when needed, so a batch can set one without reading it first. So when you repeat a procedure for many records, do each record in one batch; once one record has worked, you can instead loop over the rest in one Code Mode program that sends the same batches with interaction.computer.act and stops at the first one that does not complete. Pause for new state only when the next step depends on what you will see. A device simulator or emulator window (an iOS Simulator device, an Android emulator) takes pointer, scroll and keyboard input unreliably, even when the action completes; drive such a device with its own tools (simctl or idb, adb) when they are available, and use computer_observe on its window to see it. Returns the durable causal receipt.",
    input: ComputerActInput,
    output: ComputerActOutput,
    readOnly: false,
    idempotent: true,
    modelInputSchema: computerActModelInputSchema,
    modelText: (receipt, context) => {
      const observation = receipt.observation;
      if (!observation || context.caller.kind !== "model") return computerActionText(receipt);
      const base = tools.computerSeen.get(seenComputerKey(observation));
      rememberComputerReading(tools, observation);
      const shown = base ? computerObservationDiff(base, observation) : null;
      if (shown) return computerActionText({ ...receipt, observation: shown });
      // A reading that stopped early cannot be shown as a diff, but it can
      // still read the same as the one before.
      return computerActionText(
        base && receipt.unconfirmedInput && computerReadingUnchanged(base, observation)
          ? { ...receipt, readsAsBefore: true as const }
          : receipt,
      );
    },
    execute: async (requested, context) =>
      await onComputerWindow(
        tools,
        requested,
        async (window) => {
          const value: ResolvedComputerActInput = {
            ...requested,
            computerSessionId: window.computerSessionId,
            targetId: window.targetId,
          };
          const action = value.action;
          if (action.type === "batch") {
            return await actInComputerBatch(
              tools.input.transport,
              tools.input.workspaceId,
              value,
              action.actions,
              context.operationId,
              () => supportsActionBatches(tools, value.computerSessionId),
            );
          }
          // A launch acts on no window's contents, and an action that names the
          // observation it was read from has its content fence already: both need
          // only the target's generation, which the target list gives without
          // reading the window again (a fresh read would retire the refs the
          // caller holds). A target missing from the list is read below, which
          // explains why.
          const listedGeneration =
            action.type !== "launch" &&
            (action.type === "pointer" || value.expectedObservationId == null)
              ? undefined
              : (value.expectedTargetGeneration ??
                (
                  await tools.input.transport.listComputerTargets(
                    tools.input.workspaceId,
                    value.computerSessionId,
                  )
                ).targets.find((target) => target.id === value.targetId)?.targetGeneration);
          if (listedGeneration !== undefined) {
            return await tools.input.transport.actInComputer(
              tools.input.workspaceId,
              value.computerSessionId,
              {
                operationId: context.operationId,
                targetId: value.targetId,
                expectedTargetGeneration: listedGeneration,
                expectedObservationId: value.expectedObservationId ?? null,
                expectedFrameId: null,
                action,
              },
            );
          }
          const current =
            value.expectedTargetGeneration !== undefined &&
            (action.type === "pointer"
              ? (value.expectedFrameId ?? action.frameId) != null
              : value.expectedObservationId != null)
              ? null
              : await tools.input.transport.observeComputerTarget(
                  tools.input.workspaceId,
                  value.computerSessionId,
                  value.targetId,
                );
          return await tools.input.transport.actInComputer(
            tools.input.workspaceId,
            value.computerSessionId,
            {
              operationId: context.operationId,
              targetId: value.targetId,
              expectedTargetGeneration:
                value.expectedTargetGeneration ?? current!.target.targetGeneration,
              expectedObservationId:
                value.expectedObservationId === undefined
                  ? (current?.observationId ?? null)
                  : value.expectedObservationId,
              expectedFrameId:
                action.type === "pointer"
                  ? value.expectedFrameId === undefined
                    ? action.frameId
                    : value.expectedFrameId
                  : null,
              action,
            },
          );
        },
        // The window an action opened, when the receipt says so: a batch
        // says it only when its last action completed.
        (receipt) =>
          "steps" in receipt && receipt.steps.at(-1)?.state !== "completed"
            ? null
            : receipt.observation?.target.id,
      ),
  });

  add(tools, {
    name: "computer_lifecycle",
    codemodePath: ["interaction", "computer", "lifecycle"],
    title: "End computer",
    description:
      "End one ComputerSession through its durable exactly-once lifecycle journal. A ComputerSession hosting a live linked browser cannot be ended first.",
    input: ComputerLifecycleInput,
    output: ComputerSessionMutationResponse,
    readOnly: false,
    idempotent: true,
    execute: async (value, context) =>
      await withSessionHint(
        tools,
        "ComputerSession",
        value.computerSessionId,
        "required",
        async () => {
          const ended = await tools.input.transport.endComputerSession(
            tools.input.workspaceId,
            value.computerSessionId,
            { operationId: context.operationId },
          );
          tools.currentComputer.forgetSession(value.computerSessionId);
          return ended;
        },
      ),
  });
}
