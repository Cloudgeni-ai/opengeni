import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { BrowserObservation } from "./browser-sessions";
import {
  INTERACTION_MAX_ACTIONS_PER_BATCH,
  INTERACTION_MAX_CLIPBOARD_BYTES,
  INTERACTION_MAX_RESOLVED_ACTION_TARGETS,
  INTERACTION_MAX_RESOLVED_TARGET_TEXT,
  INTERACTION_MAX_WORKSPACE_FILES_PER_COMMAND,
  INTERACTION_PROTOCOL_VERSION,
} from "./constants";
import { InteractionError } from "./errors";
import {
  InteractionActor,
  InteractionOperationState,
  boundedOpaqueId,
  boundedUrl,
  opaqueGeneration,
} from "./primitives";
import { InteractionSecretValues } from "./secret-values";

export const BrowserLocator = /* @__PURE__ */ defineSchema(() =>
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
    // exact: the whole accessible name, ignoring case and spacing, as for
    // role. A label is always matched on its whole name.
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
        kind: z.literal("placeholder"),
        text: z.string().min(1).max(8_192),
      })
      .strict(),
    z.object({ kind: z.literal("test_id"), value: z.string().min(1).max(2_048) }).strict(),
    z.object({ kind: z.literal("css"), selector: z.string().min(1).max(8_192) }).strict(),
  ]),
);

export type BrowserLocator = z.infer<typeof BrowserLocator>;

/** Cheap causal state for a target. This is intentionally independent of an
 * accessibility observation, which can require a full tree for every frame. */
export const BrowserTargetState = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targetId: boundedOpaqueId,
      targetGeneration: opaqueGeneration,
      documentGeneration: opaqueGeneration.nullable(),
      frameId: opaqueGeneration.nullable(),
    })
    .strict(),
);

export type BrowserTargetState = z.infer<typeof BrowserTargetState>;

/** Web-platform permissions which a browser can set for the exact top-level
 * origin currently fenced by a BrowserActionCommand (attached Chrome: camera,
 * microphone, geolocation and notifications only). Names remain
 * provider-neutral; drivers map them to their native permission descriptors. */
export const BrowserPermission = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "geolocation",
    "notifications",
    "camera",
    "microphone",
    "midi",
    "midi_sysex",
    "sensors",
    "idle_detection",
    "local_fonts",
    "window_management",
  ]),
);

export type BrowserPermission = z.infer<typeof BrowserPermission>;

export const BrowserPermissionSetting = /* @__PURE__ */ defineSchema(() =>
  z.enum(["granted", "denied", "prompt"]),
);

export type BrowserPermissionSetting = z.infer<typeof BrowserPermissionSetting>;

/**
 * The longest one browser wait action may wait. The attached-browser bridge
 * answers each request within two minutes, so a longer wait is several waits.
 */
export const BROWSER_WAIT_MAX_MS = 120_000;

const browserActionVariants = [
  z.object({ type: z.literal("navigate"), url: boundedUrl }).strict(),
  z.object({ type: z.literal("history"), direction: z.enum(["back", "forward"]) }).strict(),
  z.object({ type: z.literal("activate") }).strict(),
  z
    .object({
      type: z.literal("viewport"),
      width: z.number().int().min(240).max(4_096),
      height: z.number().int().min(240).max(4_096),
      mobile: primitives.boolean,
      deviceScaleFactor: z.number().min(0.5).max(4).optional(),
      /** Fit a viewer panel without replacing an explicitly set viewport. */
      mode: z.literal("fit").optional(),
    })
    .strict(),
  /** Ends viewport emulation: the tab returns to the window's own size and scale. */
  z.object({ type: z.literal("viewport_reset") }).strict(),
  z
    .object({
      type: z.literal("click"),
      locator: BrowserLocator,
      button: z.enum(["left", "right", "middle"]).optional(),
    })
    .strict(),
  z.object({ type: z.literal("double_click"), locator: BrowserLocator }).strict(),
  z.object({ type: z.literal("hover"), locator: BrowserLocator }).strict(),
  z
    .object({
      type: z.literal("fill"),
      locator: BrowserLocator,
      value: z.string().max(1_000_000),
    })
    .strict(),
  z
    .object({
      type: z.literal("type"),
      locator: BrowserLocator.optional(),
      text: z.string().max(1_000_000),
      /** `insert` (default) inserts the text in one input event. `keys`
       * dispatches one key press per character, for split one-time-code boxes
       * and other pages that only listen for keydown. */
      mode: z.enum(["insert", "keys"]).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("press"),
      locator: BrowserLocator.optional(),
      key: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      type: z.literal("select"),
      locator: BrowserLocator,
      values: z.array(z.string().max(8_192)).min(1).max(100),
    })
    .strict(),
  z
    .object({
      type: z.literal("check"),
      locator: BrowserLocator,
      checked: primitives.boolean,
    })
    .strict(),
  z
    .object({
      type: z.literal("scroll"),
      locator: BrowserLocator.optional(),
      deltaX: z.number().finite(),
      deltaY: z.number().finite(),
    })
    .strict(),
  z
    .object({
      type: z.literal("drag"),
      from: BrowserLocator,
      to: BrowserLocator,
    })
    .strict(),
  z
    .object({
      type: z.literal("pointer"),
      action: z.enum(["click", "double_click", "move", "scroll", "drag"]),
      x: z.number().finite().nonnegative().max(1_000_000),
      y: z.number().finite().nonnegative().max(1_000_000),
      endX: z.number().finite().nonnegative().max(1_000_000).optional(),
      endY: z.number().finite().nonnegative().max(1_000_000).optional(),
      deltaX: z.number().finite().min(-1_000_000).max(1_000_000).optional(),
      deltaY: z.number().finite().min(-1_000_000).max(1_000_000).optional(),
      button: z.enum(["left", "right", "middle"]).optional(),
      clickCount: z.union([z.literal(1), z.literal(2)]).optional(),
    })
    .strict()
    .superRefine((action, context) => {
      const hasEnd = action.endX !== undefined || action.endY !== undefined;
      const hasDelta = action.deltaX !== undefined || action.deltaY !== undefined;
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
      if (action.action !== "click" && action.clickCount !== undefined) {
        context.addIssue({
          code: "custom",
          message: "pointer clickCount requires click",
        });
      }
    }),
  z
    .object({
      type: z.literal("handle_dialog"),
      response: z.enum(["accept", "dismiss"]),
      promptText: z.string().max(32_768).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("upload"),
      locator: BrowserLocator,
      workspaceFileIds: z.array(primitives.uuid).min(1).max(100),
    })
    .strict(),
  z
    .object({
      type: z.literal("clipboard"),
      operation: z.enum(["write", "clear", "copy", "paste"]),
      text: primitives.string
        .max(INTERACTION_MAX_CLIPBOARD_BYTES)
        .refine(
          (value) => new TextEncoder().encode(value).byteLength <= INTERACTION_MAX_CLIPBOARD_BYTES,
          { message: "browser clipboard text exceeds its UTF-8 byte envelope" },
        )
        .optional(),
      locator: BrowserLocator.optional(),
      content: z.enum(["selection", "value", "text"]).optional(),
    })
    .strict()
    .superRefine((action, context) => {
      if (action.operation === "write") {
        if (action.text === undefined) {
          context.addIssue({
            code: "custom",
            path: ["text"],
            message: "clipboard write requires text",
          });
        }
        if (action.locator !== undefined || action.content !== undefined) {
          context.addIssue({
            code: "custom",
            message: "clipboard write accepts only text",
          });
        }
        return;
      }
      if (action.operation === "clear") {
        if (
          action.text !== undefined ||
          action.locator !== undefined ||
          action.content !== undefined
        ) {
          context.addIssue({
            code: "custom",
            message: "clipboard clear accepts no payload",
          });
        }
        return;
      }
      if (action.operation === "copy") {
        if (action.text !== undefined) {
          context.addIssue({
            code: "custom",
            path: ["text"],
            message: "clipboard copy does not accept text",
          });
        }
        if (action.content !== undefined && action.content !== "selection" && !action.locator) {
          context.addIssue({
            code: "custom",
            path: ["locator"],
            message: "copying element value or text requires a locator",
          });
        }
        return;
      }
      if (action.content !== undefined) {
        context.addIssue({
          code: "custom",
          path: ["content"],
          message: "clipboard paste does not accept content",
        });
      }
    }),
  z
    .object({
      type: z.literal("permission"),
      permission: BrowserPermission,
      setting: BrowserPermissionSetting,
    })
    .strict(),
  z
    .object({
      type: z.literal("wait"),
      condition: z.enum(["load", "network_idle", "visible", "hidden"]),
      locator: BrowserLocator.optional(),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .max(BROWSER_WAIT_MAX_MS)
        .optional()
        .describe(
          "Up to 120000 (2 minutes); default 30000. To wait longer, for example while a person approves a sign-in on their phone, wait again.",
        ),
    })
    .strict(),
] as const;

export const BrowserAction = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("type", browserActionVariants),
);

export type BrowserAction = z.infer<typeof BrowserAction>;

export const BrowserActionBatch = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("batch"),
      actions: z.array(BrowserAction).min(1).max(INTERACTION_MAX_ACTIONS_PER_BATCH),
      /** Revalidate the original document before each action; never follow navigation. */
      fenceEachAction: z.literal(true).optional(),
    })
    .strict()
    .superRefine((batch, context) => {
      const fileIds = new Set(
        batch.actions.flatMap((action) =>
          action.type === "upload" ? action.workspaceFileIds : [],
        ),
      );
      if (fileIds.size > INTERACTION_MAX_WORKSPACE_FILES_PER_COMMAND) {
        context.addIssue({
          code: "custom",
          path: ["actions"],
          message: "browser action references too many workspace files",
        });
      }
    }),
);

export type BrowserActionBatch = z.infer<typeof BrowserActionBatch>;

export const BrowserActionCommand = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      protocolVersion: z.literal(INTERACTION_PROTOCOL_VERSION),
      operationId: primitives.uuid,
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targetId: boundedOpaqueId,
      expectedTargetGeneration: opaqueGeneration,
      expectedDocumentGeneration: opaqueGeneration.nullable(),
      expectedFrameId: opaqueGeneration.nullable(),
      actor: InteractionActor,
      /** Human live-control surfaces already receive the resulting pixels. They
       * may omit the expensive semantic snapshot; agent actions keep it. The
       * negotiated input mode only observes a focused native dropdown after a
       * pointer click, and otherwise returns no observation. */
      observationMode: z.enum(["full", "none", "input"]).optional(),
      action: z.union([BrowserAction, BrowserActionBatch]),
      /** Controller-private plaintext for `{{secret:…}}` references in the
       * action, keyed by `referenceKey`. Never part of a public request, the
       * command digest, the operation journal, a receipt or a log. */
      secretValues: InteractionSecretValues.optional(),
    })
    .strict(),
);

export type BrowserActionCommand = z.infer<typeof BrowserActionCommand>;

/** Human/API action request. The API supplies resource/controller/actor fields
 * from authenticated durable authority before dispatching the canonical
 * BrowserActionCommand to the placement. */
export const BrowserActionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      targetId: boundedOpaqueId,
      // Omitted fences mean "the target's current state at dispatch": the API
      // reads them from the live controller in the same request.
      expectedTargetGeneration: opaqueGeneration.optional(),
      expectedDocumentGeneration: opaqueGeneration.nullable().optional(),
      expectedFrameId: opaqueGeneration.nullable().optional(),
      observationMode: z.enum(["full", "none", "input"]).default("full"),
      action: z.union([BrowserAction, BrowserActionBatch]),
    })
    .strict(),
);

export type BrowserActionRequest = z.infer<typeof BrowserActionRequest>;

/**
 * The longest a browser is kept after its last use while an agent session
 * using it is still working (a turn in progress) or deliberately waits (an
 * armed input wait). A browser normally stops after a few unused minutes;
 * such a session keeps it, page state and all, until it stops working and
 * waiting (a wait ends at its deadline) or this long after the browser's last
 * use, whichever comes first. Anchoring the cap on the last use means a long
 * turn or repeated waits cannot keep a browser nobody uses.
 */
export const BROWSER_WAIT_HOLD_MAX_MS = 60 * 60_000;

export const resolvedTargetRole = /* @__PURE__ */ defineSchema(() => z.string().min(1).max(64));

export const resolvedTargetText = /* @__PURE__ */ defineSchema(() =>
  primitives.nonEmptyString.max(INTERACTION_MAX_RESOLVED_TARGET_TEXT),
);

/** The element one locator of an action resolved to, captured before input.
 * `container` is the nearest dialog, landmark, menu or toolbar around it, so a
 * reader can tell a dialog's "Close" from a page header's "Close". */
export const BrowserActionResolvedTarget = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      actionIndex: z
        .number()
        .int()
        .min(0)
        .max(INTERACTION_MAX_ACTIONS_PER_BATCH - 1),
      ref: boundedOpaqueId.nullable(),
      role: resolvedTargetRole,
      name: resolvedTargetText.nullable(),
      container: z
        .object({
          role: resolvedTargetRole,
          name: resolvedTargetText.nullable(),
        })
        .strict()
        .nullable(),
    })
    .strict(),
);

export type BrowserActionResolvedTarget = z.infer<typeof BrowserActionResolvedTarget>;

/** Query parameter by which a caller asks a browser controller to include
 * `targets` in an action receipt. Controllers that predate the field ignore it,
 * and callers that do not send it receive receipts without the field. */
export const BROWSER_ACTION_RECEIPT_TARGETS_PARAMETER = "receiptTargets";

/** Query parameter by which a caller tells a browser controller it can take
 * a created session with no observation (`observation: null`): one that
 * continued in the person's own browser with no tab of its own. Controllers
 * that predate it ignore it; callers that do not send it get a new tab. */
export const BROWSER_SESSION_NO_OBSERVATION_PARAMETER = "acceptsNoObservation";

/** Something an action did that its completed state alone does not say. A
 * `network_busy` note is a network_idle wait on a page that loaded but whose
 * network never went quiet (it keeps polling or holds requests open): the wait
 * ended at its timeout and the action still completed; or one that ended
 * without waiting for requests still unanswered after a long-poll cutoff. An
 * `observation_unavailable` note is on a completed action after which the
 * page could not be read, so its receipt carries no observation although one
 * was asked for. `message` says which in plain words. */
export const BrowserActionNote = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      actionIndex: z
        .number()
        .int()
        .min(0)
        .max(INTERACTION_MAX_ACTIONS_PER_BATCH - 1),
      kind: z.enum(["network_busy", "observation_unavailable"]),
      message: primitives.nonEmptyString.max(1_024),
    })
    .strict(),
);

export type BrowserActionNote = z.infer<typeof BrowserActionNote>;

/** Query parameter by which a caller asks a browser controller to include
 * `notes` in an action receipt. Controllers that predate the field ignore it,
 * and callers that do not send it receive receipts without the field. Its
 * value is the newest note version the caller parses (see
 * BROWSER_ACTION_NOTE_KIND_VERSIONS). */
export const BROWSER_ACTION_RECEIPT_NOTES_PARAMETER = "receiptNotes";

/** The receipt-notes version that introduced each note kind. A controller
 * returns a note only to a caller that asked with at least that version,
 * because receipts are parsed strictly and an older caller would reject a
 * kind it does not know. */
export const BROWSER_ACTION_NOTE_KIND_VERSIONS = {
  network_busy: 1,
  observation_unavailable: 2,
} as const satisfies Record<BrowserActionNote["kind"], number>;

/** The newest receipt-notes version; callers send it as the value of
 * BROWSER_ACTION_RECEIPT_NOTES_PARAMETER. */
export const BROWSER_ACTION_RECEIPT_NOTES_VERSION = 2;

/** Query parameter (value "1") by which a caller asks a browser controller
 * for BrowserObservation.notice on the observation it returns: from an
 * observation, a tab selection, or an action's receipt. A notice is given
 * once, to the first caller that asks, so only the agent's own tools ask; a
 * person's viewer and other readers neither receive nor use one up.
 * Controllers that predate the field ignore the parameter, and callers that
 * do not send it never receive the field. */
export const BROWSER_OBSERVATION_NOTICES_PARAMETER = "notices";

/** Query parameter (value "1") by which a caller asks a browser controller to
 * include the operator-only `failureReason` (see InteractionFailureReason) in
 * an action receipt it returns. It is not part of BrowserActionReceipt: the
 * caller removes it before parsing the receipt and never passes it on.
 * Controllers that predate it ignore the parameter, and callers that do not
 * send it never receive the field. */
export const BROWSER_ACTION_RECEIPT_FAILURE_REASON_PARAMETER = "receiptFailureReason";

export const BrowserActionReceipt = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      protocolVersion: z.literal(INTERACTION_PROTOCOL_VERSION),
      operationId: primitives.uuid,
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targetId: boundedOpaqueId,
      state: InteractionOperationState,
      dispatchedAt: primitives.string.datetime({ offset: true }).nullable(),
      settledAt: primitives.string.datetime({ offset: true }).nullable(),
      observation: BrowserObservation.nullable(),
      error: InteractionError.nullable(),
      /** Elements resolved by locators, in dispatch order. Present only when the
       * controller supports it and the caller asked for it; never persisted in
       * the controller's operation journal, so an idempotent replay omits it. */
      targets: z
        .array(BrowserActionResolvedTarget)
        .max(INTERACTION_MAX_RESOLVED_ACTION_TARGETS)
        .optional(),
      /** Per-action notes, in dispatch order (see BrowserActionNote). Present
       * only when the controller supports it and the caller asked for it;
       * never persisted in the controller's operation journal. */
      notes: z.array(BrowserActionNote).max(INTERACTION_MAX_ACTIONS_PER_BATCH).optional(),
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

export type BrowserActionReceipt = z.infer<typeof BrowserActionReceipt>;
