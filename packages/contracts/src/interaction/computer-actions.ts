import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { resolvedTargetRole, resolvedTargetText } from "./browser-actions";
import { ComputerObservation } from "./computer-sessions";
import {
  INTERACTION_MAX_ACTIONS_PER_BATCH,
  INTERACTION_MAX_CLIPBOARD_BYTES,
  INTERACTION_PROTOCOL_VERSION,
} from "./constants";
import { InteractionError } from "./errors";
import {
  InteractionActor,
  InteractionOperationState,
  boundedOpaqueId,
  opaqueGeneration,
} from "./primitives";
import { InteractionSecretValues } from "./secret-values";

/** Provider-neutral locator for native accessibility trees. Native automation
 * identifiers are intentionally distinct from DOM selectors/test ids: AX,
 * AT-SPI, and UIA adapters resolve them inside the exact observed target. */
export const ComputerLocator = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("ref"), ref: boundedOpaqueId }).strict(),
    z
      .object({
        kind: z.literal("role"),
        role: z.string().min(1).max(256),
        name: z.string().max(8_192).optional(),
        exact: primitives.optionalBoolean,
      })
      .strict(),
    z
      .object({
        kind: z.literal("label"),
        text: z.string().min(1).max(8_192),
        exact: primitives.optionalBoolean,
      })
      .strict(),
    z
      .object({
        kind: z.literal("text"),
        text: z.string().min(1).max(8_192),
        exact: primitives.optionalBoolean,
      })
      .strict(),
    z
      .object({
        kind: z.literal("identifier"),
        value: z.string().min(1).max(2_048),
      })
      .strict(),
  ]),
);

export type ComputerLocator = z.infer<typeof ComputerLocator>;

/** Module-private: ComputerAction keeps these variants inline in the public
 * API surface; the batch reuses them. */
const ComputerSemanticAction = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("semantic"),
      locator: ComputerLocator,
      action: z.enum([
        "invoke",
        "focus",
        "set_value",
        "increment",
        "decrement",
        "select",
        "deselect",
        "expand",
        "collapse",
        "show_menu",
        "scroll_into_view",
      ]),
      value: z
        .union([z.string().max(1_000_000), z.number().finite(), primitives.boolean])
        .optional(),
    })
    .strict()
    .superRefine((action, context) => {
      if ((action.action === "set_value") !== (action.value !== undefined)) {
        context.addIssue({
          code: "custom",
          path: ["value"],
          message: "value is required exactly for set_value",
        });
      }
    }),
);

const ComputerKeyboardAction = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("keyboard"),
      action: z.enum(["type", "press"]),
      value: z.string().max(1_000_000),
    })
    .strict(),
);

export const ComputerAction = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("type", [
    ComputerSemanticAction,
    z
      .object({
        type: z.literal("pointer"),
        frameId: opaqueGeneration,
        action: z.enum(["click", "double_click", "move", "scroll", "drag"]),
        x: z.number().finite(),
        y: z.number().finite(),
        endX: z.number().finite().optional(),
        endY: z.number().finite().optional(),
        deltaX: z.number().finite().optional(),
        deltaY: z.number().finite().optional(),
        button: z.enum(["left", "right", "middle"]).optional(),
        clickCount: z.union([z.literal(1), z.literal(2)]).optional(),
        continuationOfOperationId: primitives.optionalUuid,
      })
      .strict()
      .superRefine((action, context) => {
        const hasEnd = action.endX !== undefined || action.endY !== undefined;
        const hasDelta = action.deltaX !== undefined || action.deltaY !== undefined;
        if (action.action !== "click" && action.clickCount !== undefined) {
          context.addIssue({
            code: "custom",
            message: "pointer clickCount requires click",
          });
        }
        if ((action.clickCount === 2) !== (action.continuationOfOperationId !== undefined)) {
          context.addIssue({
            code: "custom",
            path: ["continuationOfOperationId"],
            message:
              'clickCount 2 and continuationOfOperationId go together: continuationOfOperationId names the earlier click that clickCount 2 turns into a double-click; to double-click in one action, use action "double_click" instead',
          });
        }
        if (action.action === "drag" && (action.endX === undefined || action.endY === undefined)) {
          context.addIssue({
            code: "custom",
            message: "pointer drag requires endX and endY",
          });
        }
        if (action.action !== "drag" && hasEnd) {
          context.addIssue({
            code: "custom",
            message: "pointer end coordinates require drag",
          });
        }
        if (
          action.action === "scroll" &&
          action.deltaX === undefined &&
          action.deltaY === undefined
        ) {
          context.addIssue({
            code: "custom",
            message: "pointer scroll requires a delta",
          });
        }
        if (action.action !== "scroll" && hasDelta) {
          context.addIssue({
            code: "custom",
            message: "pointer deltas require scroll",
          });
        }
      }),
    ComputerKeyboardAction,
    z
      .object({
        type: z.literal("clipboard"),
        operation: z.enum(["write", "clear", "copy", "paste"]),
        text: primitives.string
          .max(INTERACTION_MAX_CLIPBOARD_BYTES)
          .refine(
            (value) =>
              new TextEncoder().encode(value).byteLength <= INTERACTION_MAX_CLIPBOARD_BYTES,
            { message: "computer clipboard text exceeds its UTF-8 byte envelope" },
          )
          .optional(),
      })
      .strict()
      .superRefine((action, context) => {
        if ((action.operation === "write") !== (action.text !== undefined)) {
          context.addIssue({
            code: "custom",
            path: ["text"],
            message: "computer clipboard text is required exactly for write",
          });
        }
      }),
    z.object({ type: z.literal("focus"), targetId: boundedOpaqueId }).strict(),
    z
      .object({
        type: z.literal("launch"),
        applicationId: z.string().min(1).max(1_024),
      })
      .strict(),
  ]),
);

export type ComputerAction = z.infer<typeof ComputerAction>;

/** Semantic and keyboard actions run in order on one target as one
 * operation: each acts on the state the one before it left, the batch stops at
 * the first failure, and the receipt observes the target once, after the last
 * action. Pointer actions need one exact screenshot's pixels, so they are not
 * batched. Sent only to a session whose capabilities include actionBatches. */
export const ComputerActionBatch = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("batch"),
      actions: z
        .array(z.discriminatedUnion("type", [ComputerSemanticAction, ComputerKeyboardAction]))
        .min(1)
        .max(INTERACTION_MAX_ACTIONS_PER_BATCH),
    })
    .strict(),
);

export type ComputerActionBatch = z.infer<typeof ComputerActionBatch>;

/** What an action request may carry: any ComputerAction, or a batch. A named
 * superset of ComputerAction, so adding the batch is an additive request
 * change. */
export const ComputerActionRequestAction = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("type", [...ComputerAction.options, ComputerActionBatch]),
);

export type ComputerActionRequestAction = z.infer<typeof ComputerActionRequestAction>;

export const ComputerActionCommand = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      protocolVersion: z.literal(INTERACTION_PROTOCOL_VERSION),
      operationId: primitives.uuid,
      computerSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targetId: boundedOpaqueId,
      expectedTargetGeneration: opaqueGeneration,
      expectedObservationId: boundedOpaqueId.nullable(),
      expectedFrameId: opaqueGeneration.nullable(),
      actor: InteractionActor,
      action: z.union([ComputerAction, ComputerActionBatch]),
      /** Controller-private; see BrowserActionCommand.secretValues. */
      secretValues: InteractionSecretValues.optional(),
    })
    .strict()
    .superRefine((command, context) => {
      if (
        (command.action.type === "batch" ? command.action.actions : [command.action]).some(
          (action) => action.type === "semantic" && action.locator.kind === "ref",
        ) &&
        command.expectedObservationId === null
      ) {
        context.addIssue({
          code: "custom",
          path: ["expectedObservationId"],
          message: "semantic ref actions require expectedObservationId",
        });
      }
      if (command.action.type === "pointer") {
        if (command.action.continuationOfOperationId === command.operationId) {
          context.addIssue({
            code: "custom",
            path: ["action", "continuationOfOperationId"],
            message: "a click cannot continue its own operation",
          });
        }
        if (command.expectedFrameId !== command.action.frameId) {
          context.addIssue({
            code: "custom",
            path: ["expectedFrameId"],
            message: "pointer action frameId must match expectedFrameId",
          });
        }
      } else if (command.expectedFrameId !== null) {
        context.addIssue({
          code: "custom",
          path: ["expectedFrameId"],
          message: "expectedFrameId is only valid for pointer actions",
        });
      }
    }),
);

export type ComputerActionCommand = z.infer<typeof ComputerActionCommand>;

/** An action whose locator named a pressable control by role and name, when
 * nothing of that role had the name and the one control of a role pressed
 * alike (a button for a link, or a link for a button) with that exact name
 * was used instead. */
export const ComputerActionRoleStandIn = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      actionIndex: z
        .number()
        .int()
        .min(0)
        .max(INTERACTION_MAX_ACTIONS_PER_BATCH - 1),
      /** The role the locator named. */
      requestedRole: resolvedTargetRole,
      /** The role of the element used. */
      role: resolvedTargetRole,
      name: resolvedTargetText,
    })
    .strict(),
);

export type ComputerActionRoleStandIn = z.infer<typeof ComputerActionRoleStandIn>;

/** Query parameter by which a caller asks a computer controller to include
 * `roleStandIns` in an action receipt. Controllers that predate the field
 * ignore it, and callers that do not send it receive receipts without it. */
export const COMPUTER_ACTION_RECEIPT_STAND_INS_PARAMETER = "receiptRoleStandIns";

/** Query parameter by which a caller asks a computer controller to include
 * `unconfirmedInput` in an action receipt, on the same terms as
 * {@link COMPUTER_ACTION_RECEIPT_STAND_INS_PARAMETER}. */
export const COMPUTER_ACTION_RECEIPT_UNCONFIRMED_INPUT_PARAMETER = "receiptUnconfirmedInput";

/** Query parameter by which a caller asks a computer controller to include
 * `valueCommit` in an action receipt, on the same terms as
 * {@link COMPUTER_ACTION_RECEIPT_STAND_INS_PARAMETER}. */
export const COMPUTER_ACTION_RECEIPT_VALUE_COMMIT_PARAMETER = "receiptValueCommit";

export const ComputerActionReceipt = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      protocolVersion: z.literal(INTERACTION_PROTOCOL_VERSION),
      operationId: primitives.uuid,
      computerSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targetId: boundedOpaqueId,
      state: InteractionOperationState,
      dispatchedAt: primitives.string.datetime({ offset: true }).nullable(),
      settledAt: primitives.string.datetime({ offset: true }).nullable(),
      observation: ComputerObservation.nullable(),
      error: InteractionError.nullable(),
      /** Actions that acted on an element of another role than the one named,
       * in dispatch order. Present only when the controller supports it and the
       * caller asked for it; never persisted in the controller's operation
       * journal, so an idempotent replay omits it. */
      roleStandIns: z
        .array(ComputerActionRoleStandIn)
        .max(INTERACTION_MAX_ACTIONS_PER_BATCH)
        .optional(),
      /** The action sent raw input (a click or a key press) that its driver
       * reported as delivered without any confirmation that the app acted on
       * it. Present only when the controller supports it and the caller asked
       * for it; never persisted in the controller's operation journal. */
      unconfirmedInput: z.literal(true).optional(),
      /** The action wrote a value or typed text that its driver could not
       * confirm the app took: "not_committed" when the edit could not be
       * ended or the app replaced the value when it ended, "unproven" when
       * nothing but the field reading the value back shows the app took it.
       * The weaker of its writes'; absent when every write was confirmed or
       * the driver said nothing. Present only when the controller supports it
       * and the caller asked for it; never persisted in the controller's
       * operation journal. */
      valueCommit: z.enum(["not_committed", "unproven"]).optional(),
    })
    .strict()
    .superRefine((receipt, context) => {
      if (receipt.state === "completed" && (receipt.error !== null || receipt.settledAt === null)) {
        context.addIssue({
          code: "custom",
          message: "completed receipt must settle without error",
        });
      }
      if (
        (receipt.state === "failed" || receipt.state === "outcome_unknown") &&
        (receipt.error === null || receipt.settledAt === null)
      ) {
        context.addIssue({
          code: "custom",
          message: "terminal error receipt requires error and time",
        });
      }
      if (receipt.state === "dispatched" && receipt.dispatchedAt === null) {
        context.addIssue({
          code: "custom",
          message: "dispatched receipt requires dispatch time",
        });
      }
    }),
);

export type ComputerActionReceipt = z.infer<typeof ComputerActionReceipt>;

/** Human/API action request. Authenticated durable authority supplies the
 * resource, controller and actor fences before controller dispatch. */
export const ComputerActionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      targetId: boundedOpaqueId,
      expectedTargetGeneration: opaqueGeneration,
      expectedObservationId: boundedOpaqueId.nullable(),
      expectedFrameId: opaqueGeneration.nullable(),
      action: ComputerActionRequestAction,
    })
    .strict()
    .superRefine((request, context) => {
      if (
        (request.action.type === "batch" ? request.action.actions : [request.action]).some(
          (action) => action.type === "semantic" && action.locator.kind === "ref",
        ) &&
        request.expectedObservationId === null
      ) {
        context.addIssue({
          code: "custom",
          path: ["expectedObservationId"],
          message: "semantic ref actions require expectedObservationId",
        });
      }
      if (request.action.type === "pointer") {
        if (request.expectedFrameId !== request.action.frameId) {
          context.addIssue({
            code: "custom",
            path: ["expectedFrameId"],
            message: "pointer action frameId must match expectedFrameId",
          });
        }
      } else if (request.expectedFrameId !== null) {
        context.addIssue({
          code: "custom",
          path: ["expectedFrameId"],
          message: "expectedFrameId is only valid for pointer actions",
        });
      }
    }),
);

export type ComputerActionRequest = z.infer<typeof ComputerActionRequest>;
