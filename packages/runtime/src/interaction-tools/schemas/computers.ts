import {
  ComputerAction,
  ComputerActionReceipt,
  ComputerObservation,
  ComputerSession,
  ComputerTarget,
  INTERACTION_MAX_ACTIONS_PER_BATCH,
  InteractionPlacement,
} from "@opengeni/contracts";
import { z } from "zod";
import { expandRefShorthand } from "../../browser-current-tab";

export const ComputerOpenInput = z
  .object({
    computerSessionId: z.string().uuid().optional(),
    mode: z.enum(["reuse_or_create", "new"]).optional(),
    name: z.string().trim().min(1).max(200).optional(),
    placement: InteractionPlacement.optional(),
    includeScreenshot: z.boolean().optional(),
    applicationId: z.string().trim().min(1).max(1_024).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.computerSessionId && value.mode === "new") {
      context.addIssue({
        code: "custom",
        path: ["mode"],
        message: "mode=new cannot target an existing ComputerSession",
      });
    }
    if (value.computerSessionId && value.placement) {
      context.addIssue({
        code: "custom",
        path: ["computerSessionId"],
        message: "an existing ComputerSession already has fixed placement",
      });
    }
  });

export const ComputerOpenOutput = z
  .object({
    session: ComputerSession,
    targets: z.array(ComputerTarget),
    /** The launch of `applicationId`: its receipt observes the app's window. */
    launch: ComputerActionReceipt.optional(),
    /** The window of `applicationId` that was already open, observed instead
     *  of launching the app again. */
    existing: ComputerObservation.optional(),
  })
  .strict();

const CurrentComputerSessionId = z
  .string()
  .uuid()
  .optional()
  .describe("Omit to use the computer you used last.");

const CurrentComputerTargetId = z
  .string()
  .min(1)
  .max(512)
  .optional()
  .describe("Omit to use the window you used last.");

export const ComputerTargetsInput = z
  .object({ computerSessionId: CurrentComputerSessionId })
  .strict();

export const ComputerObserveInput = z
  .object({
    computerSessionId: CurrentComputerSessionId,
    targetId: CurrentComputerTargetId.describe(
      "Omit to use the window you used last, or at first the focused window (the screen when none is).",
    ),
    region: z
      .object({
        x: z.number().finite().nonnegative(),
        y: z.number().finite().nonnegative(),
        width: z.number().finite().positive(),
        height: z.number().finite().positive(),
      })
      .strict()
      .optional()
      .describe(
        "Zoom: return only this rectangle of the target's last full screenshot (in that screenshot's pixels) at up to full resolution, to read small text and controls. It is its own frame: pointer x,y on it use the zoomed screenshot's pixels.",
      ),
  })
  .strict();

const ComputerFrameSize = z
  .object({ width: z.number().int().positive(), height: z.number().int().positive() })
  .strict();

const CapturedComputerFrame = z
  .object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    region: z
      .object({
        x: z.number().finite().nonnegative(),
        y: z.number().finite().nonnegative(),
        width: z.number().finite().positive(),
        height: z.number().finite().positive(),
      })
      .strict()
      .optional(),
    regionFrame: ComputerFrameSize.optional(),
  })
  .strict();

export const ComputerObserveOutput = ComputerObservation.extend({
  capturedFrame: CapturedComputerFrame.optional(),
}).strict();

export const ComputerClipboardInput = z
  .object({ computerSessionId: CurrentComputerSessionId })
  .strict();

/** Action types a computer_act batch runs. Each acts on the state the one
 * before it left; a pointer action needs the pixels of one exact screenshot,
 * so it is not batched. */
const COMPUTER_BATCH_ACTION_TYPES: ReadonlySet<ComputerAction["type"]> = new Set([
  "semantic",
  "keyboard",
]);

const ComputerActionBatch = z
  .object({
    type: z.literal("batch"),
    actions: z
      .array(ComputerAction)
      .min(1)
      .max(INTERACTION_MAX_ACTIONS_PER_BATCH)
      .superRefine((actions, context) => {
        actions.forEach((action, index) => {
          if (!COMPUTER_BATCH_ACTION_TYPES.has(action.type)) {
            context.addIssue({
              code: "custom",
              path: [index, "type"],
              message: `a batch runs semantic and keyboard actions; run a ${action.type} action on its own`,
            });
          }
        });
      }),
  })
  .strict();

export const ComputerActInput = z
  .object({
    computerSessionId: CurrentComputerSessionId,
    targetId: CurrentComputerTargetId,
    expectedTargetGeneration: z.string().min(1).max(256).optional(),
    expectedObservationId: ComputerObservation.shape.observationId.nullable().optional(),
    expectedFrameId: z.string().min(1).max(256).nullable().optional(),
    action: z.preprocess(
      (action) => withComputerActionTypes(expandRefShorthand(action)),
      z.union([ComputerAction, ComputerActionBatch]),
    ),
  })
  .strict();

/** A computer action may leave out its type where its fields say it: an
 * action with a locator is semantic, one with actions is a batch. */
function withComputerActionTypes(action: unknown): unknown {
  if (!action || typeof action !== "object" || Array.isArray(action)) return action;
  const record = action as Record<string, unknown>;
  const typed =
    record.type !== undefined
      ? record
      : "locator" in record
        ? { type: "semantic", ...record }
        : Array.isArray(record.actions)
          ? { type: "batch", ...record }
          : record;
  if (!Array.isArray(typed.actions)) return typed;
  return { ...typed, actions: typed.actions.map(withComputerActionTypes) };
}

/** computer_act input with the computer and window it resolved to. */
export type ResolvedComputerActInput = Omit<
  z.output<typeof ComputerActInput>,
  "computerSessionId" | "targetId"
> & { computerSessionId: string; targetId: string };

/** What a computer_act batch did: each action's settled operation, in order,
 * up to the first one that did not complete, and the latest observation of
 * the target. */
export const ComputerActionBatchReceipt = z
  .object({
    type: z.literal("batch"),
    targetId: z.string().min(1).max(512),
    actionCount: z.number().int().positive(),
    steps: z.array(
      z
        .object({
          operationId: z.string().uuid(),
          state: ComputerActionReceipt.shape.state,
          error: ComputerActionReceipt.shape.error,
        })
        .strict(),
    ),
    observation: ComputerObservation.nullable(),
    /** The observation was read before the action the batch stopped at, and
     * a fresh read after it failed. */
    observationPrecedesStop: z.boolean(),
    /** Actions that acted on an element of another role than the one named,
     * by their index in the batch. */
    roleStandIns: ComputerActionReceipt.shape.roleStandIns,
    /** An action of the batch delivered raw input (a key press, a click)
     * with nothing confirming that the app acted on it. */
    unconfirmedInput: ComputerActionReceipt.shape.unconfirmedInput,
    /** The weakest commit of the values the batch's actions wrote or typed,
     * when an app is not known to have taken one (see ComputerActionReceipt). */
    valueCommit: ComputerActionReceipt.shape.valueCommit,
  })
  .strict();

export const ComputerActOutput = z.union([ComputerActionReceipt, ComputerActionBatchReceipt]);

export const ComputerLifecycleInput = z
  .object({
    computerSessionId: z.string().uuid(),
    action: z.literal("end"),
  })
  .strict();
