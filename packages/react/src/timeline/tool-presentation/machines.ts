import type { OpenGeniText } from "../../messages/runtime";
import { parseToolArgs, unwrapMcpOutput } from "../parsers";
import { mcpToolLeaf } from "../tool-display-name";
import type { ToolCallItem } from "../types";
import { runOnTargetName } from "./coordination";
import { mcpRowPresentation } from "./mcp-rows";
import { genericToolIconKind } from "./step-icons";
import type { ToolRowPresentation } from "./types";

/**
 * Finding machines, moving onto one and back, and using its screen, said the
 * way a person would describe it: "Looked at the screen", "Typed “hello”".
 */
export function machinePresentation(t: OpenGeniText, item: ToolCallItem): ToolRowPresentation {
  const leaf = mcpToolLeaf(item.name);
  const args = parseToolArgs(item.arguments);
  const action = leaf === "computer_act" ? computerActAction(args) : null;
  const preview = (action && computerActPreview(action)) ?? null;
  // A step that didn't work says so in words; the error itself stays one click
  // away in the row body instead of leaking a raw API payload into the preview.
  const failed =
    item.status !== "running" &&
    item.status !== "cancelled" &&
    (item.status === "failed" || unwrapMcpOutput(item.output).isError);
  return mcpRowPresentation(t, item, {
    tool: "machine",
    icon: genericToolIconKind(item.name),
    title: failed ? machineFailureTitle(t, leaf) : machineTitle(t, leaf, args, action, item.output),
    runningPreview: preview,
    runningFallback: t("timeline.toolPresentation.running"),
    settledPreview: preview,
    settledFallback: t("timeline.toolPresentation.done"),
    plainRunningPreview: true,
    quietError: true,
  });
}

function machineFailureTitle(t: OpenGeniText, leaf: string): string {
  switch (leaf) {
    case "sandboxes_list":
      return t("timeline.toolPresentation.couldNotLookForMachines");
    case "sandbox_swap":
      return t("timeline.toolPresentation.couldNotMoveToTheMachine");
    case "computer_open":
      return t("timeline.toolPresentation.couldNotOpenTheScreen");
    default:
      return t("timeline.toolPresentation.couldNotUseTheScreen");
  }
}

/** Direct screen-driver steps, named by what they did on the screen. */
function cuaTitle(t: OpenGeniText, leaf: string): string {
  if (/^cua_(get_|list_|verify_|parse_|zoom$)/.test(leaf)) {
    return t("timeline.toolPresentation.lookedAtTheScreen");
  }
  if (/^cua_(click|double_click|right_click)$/.test(leaf)) {
    return t("timeline.toolPresentation.clickedOnTheScreen");
  }
  if (/^cua_(type_text|press_key|hotkey)$/.test(leaf)) {
    return t("timeline.toolPresentation.typedOnTheKeyboard");
  }
  return t("timeline.toolPresentation.usedTheScreen");
}

type ComputerActAction = { type?: unknown; value?: unknown; locator?: unknown };

function computerActAction(args: Record<string, unknown>): ComputerActAction | null {
  const action = args.action;
  return action && typeof action === "object" ? (action as ComputerActAction) : null;
}

function machineTitle(
  t: OpenGeniText,
  leaf: string,
  args: Record<string, unknown>,
  action: ComputerActAction | null,
  output: unknown,
): string {
  switch (leaf) {
    case "sandboxes_list":
      return t("timeline.toolPresentation.lookedForMachines");
    case "interaction_discover":
      return t("timeline.toolPresentation.lookedForScreens");
    case "sandbox_swap": {
      if (args.target === "session") return t("timeline.toolPresentation.movedBack");
      const targetName = runOnTargetName(output);
      return targetName
        ? t("timeline.toolPresentation.movedToTargetname", { targetName })
        : t("timeline.toolPresentation.movedToAMachine");
    }
    case "computer_open":
      return t("timeline.toolPresentation.openedTheScreen");
    case "computer_act":
      return action?.type === "pointer"
        ? t("timeline.toolPresentation.clickedOnTheScreen")
        : action?.type === "keyboard"
          ? t("timeline.toolPresentation.typedOnTheKeyboard")
          : t("timeline.toolPresentation.usedTheScreen");
    default:
      return leaf.startsWith("cua_")
        ? cuaTitle(t, leaf)
        : t("timeline.toolPresentation.lookedAtTheScreen");
  }
}

/** What a screen action typed or chose, when it says so: “hello”, “Save”. */
function computerActPreview(action: ComputerActAction): string | undefined {
  const locator =
    action.locator && typeof action.locator === "object"
      ? (action.locator as { name?: unknown; text?: unknown })
      : undefined;
  const named =
    typeof locator?.name === "string"
      ? locator.name
      : typeof locator?.text === "string"
        ? locator.text
        : undefined;
  const shown = (
    action.type === "keyboard" && typeof action.value === "string" ? action.value : named
  )?.trim();
  if (!shown) return undefined;
  return `\u201c${shown.length > 60 ? `${shown.slice(0, 59)}…` : shown}\u201d`;
}
