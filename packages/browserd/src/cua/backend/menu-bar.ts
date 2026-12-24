import type { InteractionSemanticNodeValue } from "@opengeni/contracts";
import { statSync } from "node:fs";
import { ComputerBackendError } from "../../computer-backend";
import type { MacConsoleState } from "../macos-windows";
import type { CuaDesktopRuntime, CuaFailure } from "../wire";
import type { SemanticAction } from "./named-steps";
import { unsupported } from "./reading";
import type { Operation } from "./types";

/** The step for an action on a macOS menu-bar item ("File", "View"), or null
 * for any other element. Pressing the item would open its menu, which in an
 * app in the background stays open out of sight and holds every click and
 * key the person sends that app until it closes. set_value with an item's
 * name ("Zoom In", or "Developer > JavaScript Console" in a submenu) chooses
 * that item from the menu bar without opening a menu; invoke and show_menu
 * open nothing and say so. */
export function menuBarStep(
  platform: "macos" | "windows" | "linux",
  args: Record<string, unknown>,
  node: InteractionSemanticNodeValue,
  action: SemanticAction,
): Operation | null {
  if (platform !== "macos" || node.role !== "AXMenuBarItem" || !node.name) return null;
  if (action.action === "set_value" && action.value !== undefined) {
    const items = String(action.value)
      .split(">")
      .map((segment) => segment.trim())
      .filter((segment) => segment !== "");
    if (items.length === 0 || items.length > 15)
      throw unsupported(
        `Name the item of the "${node.name}" menu to choose, such as "Zoom In", or "Submenu > Item" for an item in a submenu`,
      );
    return {
      name: "invoke_menu",
      args: { pid: args.pid, window_id: args.window_id, path: [node.name, ...items] },
    };
  }
  if (action.action === "invoke" || action.action === "show_menu")
    throw unsupported(
      `A menu opened from the menu bar stays open, out of sight when its app is in the background, and holds every click and key in that app until it closes, so the "${node.name}" menu was not opened: choose its item with set_value on ${node.ref} and the item's name as value, such as "Zoom In", or "Submenu > Item" for an item in a submenu. A name it does not have lists the items it has`,
    );
  return null;
}

/** CUA's refusal of a menu path, worded for set_value on a menu-bar item:
 * CUA names its own tool and counts path segments. Null when it is not one. */
export function menuRefusal(error: CuaFailure): ComputerBackendError | null {
  if (!error.message.includes("invoke_menu:")) return null;
  const message = error.message
    .replace(/^.*?invoke_menu:\s*/s, "")
    .replace(/^path segment \d+ /, "The item ")
    .replace(/path segment \d+ is/, "that item is");
  return new ComputerBackendError(error.code, `${message}; nothing was chosen`, false, false);
}

/** What a person must do before this login session's windows can be read or
 * clicked again. */
export const CONSOLE_UNAVAILABLE: Record<Exclude<MacConsoleState, "available">, string> = {
  locked:
    "This Mac's screen is locked, so nothing on it can be read or clicked. Ask a person to unlock it, then try again.",
  other_user:
    "Another user's session is on this Mac's screen, so nothing in this user's session can be read or clicked. Ask a person to switch back to this user, then try again.",
};

/** Whether another user owns the console device: the user who last logged in
 * at the console, or root at the login window. That is also the case while
 * this session is on screen and a second user is logged in in the background,
 * so it only says when the full check must decide (about 6 ms for the helper
 * there). Microseconds, unlike the full check. */
export function consoleHeldByAnotherUser(): boolean {
  try {
    return statSync("/dev/console").uid !== process.getuid?.();
  } catch {
    return false;
  }
}

/** Whether this CUA's run_steps can be told to stop at a stale element token
 * rather than act on a lookalike it finds again by role and label. */
export async function runStepsStopsAtStaleTokens(runtime: CuaDesktopRuntime): Promise<boolean> {
  if (!runtime.listToolsJson) return false;
  const { tools } = JSON.parse(await runtime.listToolsJson()) as {
    tools: { name: string; inputSchema?: { properties?: Record<string, unknown> } }[];
  };
  return tools.some(
    (tool) => tool.name === "run_steps" && tool.inputSchema?.properties?.refind_stale !== undefined,
  );
}
