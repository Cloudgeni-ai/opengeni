import {
  BrowserAction,
  BrowserActionBatch,
  BrowserLocator,
  INTERACTION_MAX_ACTIONS_PER_BATCH,
  INTERACTION_MAX_WORKSPACE_FILES_PER_COMMAND,
} from "@opengeni/contracts";
import { z } from "zod";
import { BROWSER_LOCATOR_KIND_WORDS, expandRefShorthand } from "../../browser-current-tab";
import {
  AgentBrowserTarget,
  CompactBrowserObservation,
  CurrentBrowserSessionId,
  CurrentBrowserTargetId,
} from "./browser-pages";

export const BrowserTabsOutput = z
  .object({
    browserSessionId: z.string().uuid(),
    targets: z.array(AgentBrowserTarget),
    mutationObservation: CompactBrowserObservation.optional(),
  })
  .strict();

export const BrowserObserveInput = z
  .object({
    browserSessionId: CurrentBrowserSessionId,
    targetId: CurrentBrowserTargetId,
    view: z.enum(["compact", "full"]).optional(),
    includeScreenshot: z.boolean().optional(),
  })
  .strict();

/**
 * An upload that names files in this session's workspace instead of workspace
 * File IDs. The tool publishes each path exactly as sandbox_file_publish does
 * and dispatches the ordinary upload with the resulting IDs, so a file the
 * agent just wrote needs no separate publish call.
 */
const BrowserUploadPathsAction = z
  .object({
    type: z.literal("upload"),
    locator: BrowserLocator,
    paths: z
      .array(z.string().min(1).max(4_096))
      .min(1)
      .max(INTERACTION_MAX_WORKSPACE_FILES_PER_COMMAND),
  })
  .strict();

/** navigate may name a load state to wait for; the tool dispatches it as the
 * navigation followed by an ordinary wait action. */
const AgentBrowserNavigateAction = z
  .object({
    type: z.literal("navigate"),
    url: z.string().min(1).max(8_192),
    waitUntil: z.enum(["load", "network_idle"]).optional(),
  })
  .strict();

/** viewport defaults to desktop layout without touch emulation. */
const AgentBrowserViewportAction = z
  .object({
    type: z.literal("viewport"),
    width: z.number().int().min(240).max(4_096),
    height: z.number().int().min(240).max(4_096),
    mobile: z.boolean().optional(),
    deviceScaleFactor: z.number().min(0.5).max(4).optional(),
  })
  .strict();

const AgentBrowserAction = z.union([
  AgentBrowserNavigateAction,
  AgentBrowserViewportAction,
  ...BrowserAction.options.filter(
    (option) => option.shape.type.value !== "navigate" && option.shape.type.value !== "viewport",
  ),
  BrowserUploadPathsAction,
]);

type AgentBrowserAction = z.infer<typeof AgentBrowserAction>;

const AgentBrowserActionBatch = z
  .object({
    type: z.literal("batch"),
    actions: z.array(AgentBrowserAction).min(1).max(INTERACTION_MAX_ACTIONS_PER_BATCH),
    fenceEachAction: z.literal(true).optional(),
  })
  .strict();

type AgentBrowserActionBatch = z.infer<typeof AgentBrowserActionBatch>;

/** Return the dispatched action: upload paths published once as File IDs, a
 * viewport's omitted `mobile` as desktop, and a navigate's `waitUntil` as the
 * navigation followed by a wait for that load state. */
export async function toDispatchedBrowserAction(
  action: AgentBrowserAction | AgentBrowserActionBatch,
  publish: (path: string) => Promise<string>,
): Promise<BrowserAction | BrowserActionBatch> {
  const resolve = async (item: AgentBrowserAction): Promise<BrowserAction[]> => {
    if (item.type === "navigate") {
      const navigate = BrowserAction.parse({ type: "navigate", url: item.url });
      const waitUntil = "waitUntil" in item ? item.waitUntil : undefined;
      if (!waitUntil) return [navigate];
      return [navigate, { type: "wait", condition: waitUntil }];
    }
    if (item.type === "viewport") {
      return [BrowserAction.parse({ ...item, mobile: item.mobile ?? false })];
    }
    if (item.type !== "upload" || !("paths" in item)) return [item as BrowserAction];
    const workspaceFileIds: string[] = [];
    for (const path of item.paths) workspaceFileIds.push(await publish(path));
    return [{ type: "upload", locator: item.locator, workspaceFileIds }];
  };
  if (action.type !== "batch") {
    const resolved = await resolve(action);
    return resolved.length === 1
      ? resolved[0]!
      : BrowserActionBatch.parse({ type: "batch", actions: resolved });
  }
  const actions: BrowserAction[] = [];
  for (const item of action.actions) actions.push(...(await resolve(item)));
  if (actions.length > INTERACTION_MAX_ACTIONS_PER_BATCH) {
    throw new Error(
      `a batch runs at most ${INTERACTION_MAX_ACTIONS_PER_BATCH} actions, and each navigate with waitUntil counts as two; split the batch`,
    );
  }
  return BrowserActionBatch.parse({ ...action, actions });
}

export const BrowserActInput = z
  .object({
    browserSessionId: CurrentBrowserSessionId,
    targetId: CurrentBrowserTargetId,
    expectedTargetGeneration: z.string().min(1).max(256).optional(),
    expectedDocumentGeneration: z.string().min(1).max(256).nullable().optional(),
    expectedFrameId: z.string().min(1).max(256).nullable().optional(),
    view: z.enum(["compact", "full", "none"]).optional(),
    includeScreenshot: z.boolean().optional(),
    action: z.preprocess(
      (action) => expandRefShorthand(action, BROWSER_LOCATOR_KIND_WORDS),
      z.union([AgentBrowserAction, AgentBrowserActionBatch]),
    ),
  })
  .strict();

export const BrowserClipboardInput = z.object({ browserSessionId: z.string().uuid() }).strict();

export const BrowserDebugInput = z
  .object({
    browserSessionId: CurrentBrowserSessionId,
    targetId: CurrentBrowserTargetId,
    kinds: z
      .array(z.enum(["console", "page_error", "failed_request", "download", "request"]))
      .max(5)
      .optional(),
    after: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(1_000).optional(),
  })
  .strict();
