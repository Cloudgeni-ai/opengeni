import { isConnectedMachineOutcomeUnknownOutput } from "@opengeni/sdk";
import type { OpenGeniText } from "../messages/runtime";
import { redactDeep, signedValuesDeep } from "./credential-redaction";
import { invokedToolCall } from "./invoked-tool";
import { retainedToolResultImages } from "./parsers";
import { rawTypeOf } from "./registry";
import { mcpToolLeaf } from "./tool-display-name";
import { execPresentation, writeStdinPresentation } from "./tool-presentation/commands";
import { askPresentation, runOnPresentation } from "./tool-presentation/coordination";
import { docsSearchPresentation } from "./tool-presentation/docs-search";
import { genericToolRow } from "./tool-presentation/generic";
import { machinePresentation } from "./tool-presentation/machines";
import { applyPatchPresentation } from "./tool-presentation/patches";
import { PRESENTERS_BY_NAME, PRESENTERS_BY_RAW_TYPE } from "./tool-presentation/presenters";
import { sessionTitlePresentation } from "./tool-presentation/session-title";
import { textPreview } from "./tool-presentation/text";
import { toolSearchPresentation } from "./tool-presentation/tool-search";
import type {
  PresentedToolKind,
  ToolBody,
  ToolPresentationContext,
  ToolRowPresentation,
} from "./tool-presentation/types";
import { webSearchPresentation } from "./tool-presentation/web-search";
import { toolStepLabel, toolStepPhase } from "./tool-steps";
import type { ToolCallItem } from "./types";

export * from "./tool-presentation/commands";
export * from "./tool-presentation/coordination";
export * from "./tool-presentation/docs-search";
export {
  genericToolPresentation,
  callUserPreview,
  callStepPhase,
} from "./tool-presentation/generic";
export * from "./tool-presentation/machines";
export * from "./tool-presentation/patches";
export * from "./tool-presentation/session-title";
export * from "./tool-presentation/skills";
export * from "./tool-presentation/step-icons";
export { withComputePreview, truncatePreview, readableToolError } from "./tool-presentation/text";
export * from "./tool-presentation/tool-search";
export * from "./tool-presentation/types";
export * from "./tool-presentation/web-search";

/**
 * A row reduced to what a person needs: the plain step, its status and any
 * human-readable result. Commands, arguments, output, diffs and JSON are left
 * out, and a row with nothing human left to show does not expand.
 */
export function plainToolRow(
  t: OpenGeniText,
  item: ToolCallItem,
  row: ToolRowPresentation,
  context: Pick<ToolPresentationContext, "computeLabel"> = {},
): ToolRowPresentation {
  const { detailPreview: _detailPreview, titleMono: _titleMono, ...rest } = row;
  const plain: ToolRowPresentation = { ...rest, body: plainBody(row.body) };
  if (row.detailPreview) delete plain.preview;
  if (row.tool === "exec" || row.tool === "write_stdin") {
    const failed =
      row.iconTone === "failed" || row.chip?.tone === "bad" || item.status === "failed";
    // Plain rows name no files, links or tools taken from the command itself.
    plain.title = toolStepLabel(t, "runCommand", failed ? "running" : toolStepPhase(item.status));
    if (isConnectedMachineOutcomeUnknownOutput(item.output)) {
      // The call has ended, but its effects remain unknown. Keep that verdict
      // in the chip, with the explanation available without raw command output.
      return {
        ...plain,
        title: toolStepLabel(t, "runCommand", "done"),
        body: { kind: "note", tone: "error", text: t("toolActionReview.itMayHaveRunCheck") },
      };
    }
    const computeLabel = context.computeLabel ?? null;
    if (computeLabel) plain.preview = textPreview(computeLabel, row.running);
    else delete plain.preview;
    if (row.chip?.tone === "bad") plain.chip = { tone: "bad", text: t("timeline.chip.failed") };
    else delete plain.chip;
  } else if (row.tool === "apply_patch") {
    delete plain.preview;
  }
  return plain;
}

function plainBody(body: ToolBody): ToolBody {
  switch (body.kind) {
    case "term":
    case "patch":
      return { kind: "none" };
    case "payloads":
      return body.note ? { kind: "note", text: body.note } : { kind: "none" };
    case "listing": {
      // Mono entries are wire names (disclosed tools); plain rows keep readable hits only.
      const entries = body.entries.filter((entry) => !entry.mono);
      return entries.length ? { ...body, entries, blocks: [] } : { kind: "none" };
    }
    default:
      return body;
  }
}

/**
 * Resolve the shared presenter for a call with the web registry's precedence
 * (raw.type, exact name, MCP leaf). Tools whose web renderer is richer than the
 * shared model (computer use, media, knowledge receipts, …) resolve to
 * `generic`; non-DOM renderers may layer their own presenters on top.
 */
export function presentedToolKind(item: ToolCallItem): PresentedToolKind {
  const rawType = rawTypeOf(item);
  if (rawType && PRESENTERS_BY_RAW_TYPE[rawType]) {
    return PRESENTERS_BY_RAW_TYPE[rawType];
  }
  const exact = PRESENTERS_BY_NAME[item.name];
  if (exact) {
    return exact;
  }
  const leaf = mcpToolLeaf(item.name);
  if (leaf !== item.name && PRESENTERS_BY_NAME[leaf]) {
    return PRESENTERS_BY_NAME[leaf];
  }
  if (leaf.startsWith("cua_")) {
    return "machine";
  }
  return "generic";
}

/** Presentations whose collapsed row reads correctly from an output preview. */
const PREVIEW_READABLE_KINDS: ReadonlySet<PresentedToolKind> = new Set([
  "exec",
  "write_stdin",
  "apply_patch",
  "generic",
]);

/**
 * Whether the shared presentation of `item` reads correctly while its output
 * is a bounded preview (`item.outputPreview`): long strings keep their head and
 * tail, so an exit code, a tail peek, a patch summary or an error snippet stay
 * right, and the body is shown only after the exact output is read. Every
 * other tool needs its exact output first. True for an exact output.
 */
export function presentsToolOutputPreview(item: ToolCallItem): boolean {
  if (!item.outputPreview) return true;
  if (item.outputPreview.shape !== "structured") return false;
  const shown = invokedToolCall(item);
  const kind = presentedToolKind(shown);
  if (!PREVIEW_READABLE_KINDS.has(kind)) return false;
  if (kind !== "generic") return true;
  // A generic row draws retained images from its result, and parses JSON
  // result text whole (an MCP `content[].text` included) for its error flag:
  // cut JSON would not parse.
  if (hasCutJsonText(shown.output, 0)) return false;
  return retainedToolResultImages(shown.output).images.length === 0;
}

const OUTPUT_PREVIEW_OMISSION = / characters omitted from this preview\]…\n/u;

function hasCutJsonText(value: unknown, depth: number): boolean {
  if (typeof value === "string") {
    return /^\s*[[{]/u.test(value) && OUTPUT_PREVIEW_OMISSION.test(value);
  }
  if (depth >= 4 || value === null || typeof value !== "object") return false;
  const children = Array.isArray(value) ? value : Object.values(value);
  return children.some((child) => hasCutJsonText(child, depth + 1));
}

export function toolRowPresentation(
  t: OpenGeniText,
  item: ToolCallItem,
  context: ToolPresentationContext = {},
): ToolRowPresentation {
  item = invokedToolCall(item);
  const row = presentedToolRow(t, item, context);
  const presented = context.details === "plain" ? plainToolRow(t, item, row, context) : row;
  const shown = item.awaitingApproval
    ? awaitingApprovalRow(t, presented)
    : item.approvalRejected
      ? rejectedApprovalRow(t, presented, item.approvalRejected === "automatic")
      : presented;
  return redactRow(shown, item);
}

/**
 * A signature, token or key never shows on a row, whichever tool produced it
 * and wherever the text puts it: every string the row shows (title, preview,
 * command, output, payloads) is redacted, including any credential value
 * found anywhere in the call's arguments or output.
 */
function redactRow(row: ToolRowPresentation, item: ToolCallItem): ToolRowPresentation {
  const values = signedValuesDeep([item.arguments, item.output, item.raw, row]);
  return redactDeep(row, values);
}

/** A call waiting for the person's approval has not run: say so, never "Done". */
function awaitingApprovalRow(t: OpenGeniText, row: ToolRowPresentation): ToolRowPresentation {
  return {
    ...row,
    iconTone: "accent",
    running: false,
    chip: undefined,
    failed: false,
    cancelled: false,
    detailPreview: false,
    preview: textPreview(t("timeline.toolRenderers.waitingForYourApproval")),
  };
}

/** A rejected call never ran: say so and by whom, never "Done" or "Interrupted". */
function rejectedApprovalRow(
  t: OpenGeniText,
  row: ToolRowPresentation,
  automatic: boolean,
): ToolRowPresentation {
  return {
    ...row,
    iconTone: "muted",
    running: false,
    chip: undefined,
    failed: false,
    cancelled: false,
    detailPreview: false,
    preview: textPreview(
      t(
        automatic
          ? "timeline.toolRenderers.declinedAutomatically"
          : "timeline.toolRenderers.youRejectedThis",
      ),
    ),
  };
}

function presentedToolRow(
  t: OpenGeniText,
  item: ToolCallItem,
  context: ToolPresentationContext,
): ToolRowPresentation {
  switch (presentedToolKind(item)) {
    case "exec":
      return execPresentation(t, item, context);
    case "write_stdin":
      return writeStdinPresentation(t, item);
    case "apply_patch":
      return applyPatchPresentation(t, item) ?? genericToolRow(t, item, context);
    case "web_search":
      return webSearchPresentation(t, item);
    case "ask":
      return askPresentation(t, item);
    case "run_on":
      return runOnPresentation(t, item);
    case "tool_search":
      return toolSearchPresentation(t, item);
    case "docs_search":
      return docsSearchPresentation(t, item);
    case "session_title":
      return sessionTitlePresentation(t, item);
    case "machine":
      return machinePresentation(t, item);
    default:
      return genericToolRow(t, item, context);
  }
}
