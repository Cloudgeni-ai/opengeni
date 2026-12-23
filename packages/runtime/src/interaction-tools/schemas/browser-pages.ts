import {
  type AttemptToolResult as AttemptToolResultValue,
  BrowserActionNote,
  BrowserActionReceipt,
  BrowserActionResolvedTarget,
  BrowserDialog,
  BrowserDomReadLocator,
  BrowserDomReadResponse,
  BrowserDomReadSelector,
  BrowserDomSafeAttribute,
  BrowserDownload,
  BrowserDownloadListResponse,
  BrowserObservation,
  BrowserRecordingSaveResponse,
  BrowserRecordingSummary,
  InteractionDiagnosticSummary,
  InteractionError,
  InteractionOperationState,
  InteractionRect,
  type InteractionSemanticNode,
  RetainedArtifactReferenceSchema,
} from "@opengeni/contracts";
import { z } from "zod";

export class InteractionExecutionResult<T> {
  constructor(
    readonly output: T,
    readonly additionalContent: AttemptToolResultValue["content"],
  ) {}
}

export const BROWSER_AGENT_MAX_NODES = 60;

/**
 * How to work with an open BrowserSession. It follows the first browser_open
 * result the model reads in an attempt, so it arrives when a browser is in use
 * instead of riding in the entry tool's description on every request of every
 * session. What the model must know before opening (placement, headed or
 * headless, storage, Code Mode for bulk work, CAPTCHAs) stays in the
 * description.
 */
export const BROWSER_OPEN_RESULT_GUIDANCE =
  "Act on the outline's elements directly instead of observing again; browser_observe, browser_act, browser_screenshot and browser_tabs work on this session. A new attached session opens a dedicated tab.";

export const BROWSER_AGENT_MAX_NODE_BYTES = 12_000;

export const BROWSER_AGENT_MAX_FIELD_LENGTH = 180;

export const BROWSER_AGENT_MAX_OMITTED_REGIONS = 4;

/** The focused or acted-on element is shown with its nearest enclosing group
 * (a toolbar, form section, row or card) up to this many elements. */
export const BROWSER_AGENT_FOCUS_GROUP_MAX_NODES = 24;

const BROWSER_READ_MAX_NODES = 80;

// A base64 image is journaled inside a 16 MiB Code Mode result. Leave room
// for JSON framing, metadata, and other content instead of failing after capture.
export const BROWSER_TOOL_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

export const BrowserAgentNode = z
  .object({
    ref: z.string().max(512),
    role: z.string().max(256),
    depth: z.number().int().nonnegative(),
    name: z.string().max(BROWSER_AGENT_MAX_FIELD_LENGTH).optional(),
    description: z.string().max(BROWSER_AGENT_MAX_FIELD_LENGTH).optional(),
    value: z
      .union([
        z.string().max(BROWSER_AGENT_MAX_FIELD_LENGTH),
        z.object({ redacted: z.literal(true), reason: z.string().max(32) }).strict(),
      ])
      .optional(),
    // Omitted when empty: most nodes have no states or actions, and repeating
    // empty arrays on every node only costs the model tokens.
    states: z.array(z.string().max(BROWSER_AGENT_MAX_FIELD_LENGTH)).min(1).max(6).optional(),
    actions: z.array(z.string().max(BROWSER_AGENT_MAX_FIELD_LENGTH)).min(1).max(6).optional(),
    // The full length of a name, description or value clipped above, so the
    // model knows how much it is not seeing.
    nameChars: z.number().int().positive().optional(),
    descriptionChars: z.number().int().positive().optional(),
    valueChars: z.number().int().positive().optional(),
  })
  .strict();

/** The model-facing view keeps only what a next call can use: what is on the
 * page, the refs to act on, the fences an action may pass, and explicit budget
 * omissions. Zero counts and constant limits are left out. */
const BrowserAgentView = z
  .object({
    sourceKind: z.enum(["snapshot", "diff", "none"]),
    nodes: z.array(BrowserAgentNode).max(BROWSER_AGENT_MAX_NODES),
    omittedNodeCount: z.number().int().positive().optional(),
    /** Where the left-out elements are, largest first, so the model knows
     * which part of the page a fuller read would add. */
    omittedRegions: z
      .array(
        z
          .object({
            role: z.string().max(256),
            name: z.string().max(BROWSER_AGENT_MAX_FIELD_LENGTH).optional(),
            count: z.number().int().positive(),
          })
          .strict(),
      )
      .min(1)
      .max(BROWSER_AGENT_MAX_OMITTED_REGIONS)
      .optional(),
    removedRefCount: z.number().int().positive().optional(),
    clippedFieldCount: z.number().int().positive().optional(),
    /** The page was too large to read whole: at least this many elements
     * were left unread (the outline keeps its structure and what is on
     * screen). */
    unreadNodeCount: z.number().int().positive().optional(),
  })
  .strict();

/** A tab as the model needs it: identity, page, selection and the generations
 * an action or human request may pass as fences. Timestamps stay out. */
export const AgentBrowserTarget = z
  .object({
    id: z.string().max(512),
    kind: z.enum(["page", "popup", "background_page", "worker"]),
    title: z.string().max(4_096),
    url: z.string().max(16_384),
    selected: z.boolean(),
    controllerGeneration: z.string().max(256),
    targetGeneration: z.string().max(256),
    documentGeneration: z.string().max(256).nullable(),
  })
  .strict();

export const CompactBrowserObservation = z
  .object({
    target: AgentBrowserTarget,
    frameId: z.string().max(256).optional(),
    viewport: z
      .object({
        width: z.number().int().positive(),
        height: z.number().int().positive(),
        deviceScaleFactor: z.number().positive().optional(),
        maxTouchPoints: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    focusedRef: z.string().max(512).optional(),
    changedRegions: z.array(InteractionRect).min(1).optional(),
    diagnostics: InteractionDiagnosticSummary.optional(),
    dialog: BrowserDialog.optional(),
    screenshot: RetainedArtifactReferenceSchema.optional(),
    notice: z.string().min(1).max(1_024).optional(),
    agentView: BrowserAgentView,
  })
  .strict();

export const BrowserAgentObservation = z.union([BrowserObservation, CompactBrowserObservation]);

export const CompactBrowserActionReceipt = z
  .object({
    targetId: z.string().max(512),
    state: InteractionOperationState,
    error: InteractionError.optional(),
    targets: z.array(BrowserActionResolvedTarget).optional(),
    notes: z.array(BrowserActionNote).optional(),
    observation: CompactBrowserObservation.optional(),
  })
  .strict();

export const BrowserAgentActionReceipt = z.union([
  BrowserActionReceipt,
  CompactBrowserActionReceipt,
]);

// Module constants so their JSON Schema conversion is cached per process.
export const BrowserDownloadsOutput = z.union([BrowserDownloadListResponse, BrowserDownload]);

export const BrowserRecordingOutput = z.union([
  BrowserRecordingSummary,
  BrowserRecordingSaveResponse,
]);

/** Browser tools default to the browser and tab the agent used last. */
export const CurrentBrowserSessionId = z
  .string()
  .uuid()
  .optional()
  .describe("Omit to use the browser you used last.");

export const CurrentBrowserTargetId = z
  .string()
  .min(1)
  .max(512)
  .optional()
  .describe("Omit to use the tab you used last.");

export const BrowserScreenshotInput = z
  .object({
    browserSessionId: CurrentBrowserSessionId,
    targetId: CurrentBrowserTargetId,
    fullPage: z.boolean().optional(),
    quality: z.number().int().min(1).max(100).optional(),
  })
  .strict();

// Shown only on a full-page capture that could not keep every scrollbar's
// space; static, so it never changes text already sent.
const INEXACT_SCROLLBARS_NOTE =
  "Some scrollbars could not be kept for this full-page capture, so content beside them may be offset by up to a scrollbar's width.";

// Shown only on a full-page capture of a page that scrolls content inside its
// own areas (an app's main pane, a table), which the document's size and so
// the image leave out.
function hiddenScrolledContentNote(hidden: number): string {
  return `This image leaves out content that scrolls inside the page's own areas: one holds ${hidden} CSS px below what it shows. To capture it, scroll within that area and take more screenshots, or, if the area grows with the window, set the viewport ${hidden} px taller and capture again.`;
}

export function screenshotNote(frame: {
  inexactScrollbars?: true;
  hiddenScrolledHeight?: number;
}): {
  note?: string;
} {
  const notes = [
    ...(frame.hiddenScrolledHeight ? [hiddenScrolledContentNote(frame.hiddenScrolledHeight)] : []),
    ...(frame.inexactScrollbars ? [INEXACT_SCROLLBARS_NOTE] : []),
  ];
  return notes.length > 0 ? { note: notes.join(" ") } : {};
}

export const BrowserScreenshotOutput = z
  .object({
    kind: z.literal("browser_screenshot"),
    browserSessionId: z.string().uuid(),
    targetId: z.string(),
    frameId: z.string(),
    targetGeneration: z.string(),
    documentGeneration: z.string(),
    mediaType: z.enum(["image/jpeg", "image/png"]),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    deviceScaleFactor: z.number().positive(),
    scrollX: z.number(),
    scrollY: z.number(),
    capturedAt: z.string(),
    fullPage: z.boolean(),
    note: z.string().optional(),
  })
  .strict();

export const BrowserReadInput = z
  .object({
    browserSessionId: CurrentBrowserSessionId,
    targetId: CurrentBrowserTargetId,
    mode: z.enum(["matches", "count", "subtree", "dom"]).optional(),
    dom: z
      .discriminatedUnion("kind", [
        z
          .object({
            kind: z.literal("element"),
            locator: BrowserDomReadLocator,
            attributes: z.array(BrowserDomSafeAttribute).max(6).optional(),
            maxChars: z.number().int().min(1).max(32_768).optional(),
            offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
          })
          .strict(),
        z
          .object({
            kind: z.literal("count"),
            selector: BrowserDomReadSelector,
          })
          .strict(),
      ])
      .optional(),
    expectedTargetGeneration: z.string().min(1).max(256).optional(),
    expectedDocumentGeneration: z.string().min(1).max(256).nullable().optional(),
    expectedFrameId: z.string().min(1).max(256).nullable().optional(),
    ref: z.string().min(1).max(512).optional(),
    scopeRef: z.string().min(1).max(512).optional(),
    role: z.string().min(1).max(256).optional(),
    nameContains: z.string().min(1).max(512).optional(),
    textContains: z.string().min(1).max(512).optional(),
    state: z.string().min(1).max(128).optional(),
    action: z.string().min(1).max(128).optional(),
    limit: z.number().int().min(1).max(BROWSER_READ_MAX_NODES).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.mode === "subtree" && !value.ref) {
      context.addIssue({ code: "custom", path: ["ref"], message: "subtree requires a ref" });
    }
    if ((value.mode === "dom") !== (value.dom !== undefined)) {
      context.addIssue({
        code: "custom",
        path: ["dom"],
        message: "dom query is required only with mode=dom",
      });
    }
    if (
      value.mode === "dom" &&
      [
        value.ref,
        value.scopeRef,
        value.role,
        value.nameContains,
        value.textContains,
        value.state,
        value.action,
        value.limit,
      ].some((field) => field !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        path: ["mode"],
        message: "accessibility filters cannot be combined with a DOM query",
      });
    }
    if (
      value.mode !== "dom" &&
      [
        value.expectedTargetGeneration,
        value.expectedDocumentGeneration,
        value.expectedFrameId,
      ].some((field) => field !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        path: ["mode"],
        message: "DOM generation fences require mode=dom",
      });
    }
  });

export const BrowserReadOutput = z
  .object({
    browserSessionId: z.string().uuid(),
    targetId: z.string(),
    observationId: z.string(),
    targetGeneration: z.string(),
    documentGeneration: z.string().nullable(),
    frameId: z.string().nullable(),
    source: z.literal("accessibility"),
    mode: z.enum(["matches", "count", "subtree"]),
    scopeFound: z.boolean(),
    nodes: z.array(BrowserAgentNode).max(BROWSER_READ_MAX_NODES),
    totalMatches: z.number().int().nonnegative(),
    omittedMatches: z.number().int().nonnegative(),
    clippedFieldCount: z.number().int().nonnegative(),
    maxNodeBytes: z.number().int().positive(),
  })
  .strict();

const BrowserDomAgentReadOutput = BrowserDomReadResponse.safeExtend({
  source: z.literal("dom"),
  /** On a truncated element read, the offset that reads on from where this
   * read stopped. */
  nextOffset: z.number().int().positive().optional(),
});

export const BrowserReadToolOutput = z.discriminatedUnion("source", [
  BrowserReadOutput,
  BrowserDomAgentReadOutput,
]);

export type BrowserSemanticNodeValue = z.infer<typeof InteractionSemanticNode>;

export type FlatBrowserNode = {
  node: BrowserSemanticNodeValue;
  depth: number;
  index: number;
  withinScope: boolean;
  parentName?: string;
};
