/** Native tools whose x,y (drag ends, zoom corners) are pixels of a window's
 * screenshot, unless the call is desktop-scoped. */
const WINDOW_PIXEL_TOOLS = new Set([
  "click",
  "double_click",
  "right_click",
  "drag",
  "type_text",
  "press_key",
  "hotkey",
  "scroll",
  "move_cursor",
  "zoom",
]);

const PIXEL_ARGUMENTS = ["x", "y", "from_x", "from_y", "to_x", "to_y", "x1", "y1", "x2", "y2"];

/** The windows a native call sends screenshot-pixel input to, a step of
 * run_steps included: its pid and window id (undefined when the call names
 * none, so any window of that pid may be meant). */
export function nativePixelWindows(
  tool: string,
  args: Record<string, unknown>,
): Array<{ pid: number; windowId: number | undefined }> {
  const windows: Array<{ pid: number; windowId: number | undefined }> = [];
  const visit = (
    name: unknown,
    values: Record<string, unknown>,
    outer: Record<string, unknown>,
  ) => {
    if (typeof name !== "string" || !WINDOW_PIXEL_TOOLS.has(name)) return;
    if (values.scope === "desktop" || values.coordinate_frame === "desktop") return;
    if (
      values.from_zoom !== true &&
      !PIXEL_ARGUMENTS.some((key) => typeof values[key] === "number")
    )
      return;
    const pid = typeof values.pid === "number" ? values.pid : outer.pid;
    const windowId = typeof values.window_id === "number" ? values.window_id : outer.window_id;
    if (typeof pid !== "number") return;
    windows.push({ pid, windowId: typeof windowId === "number" ? windowId : undefined });
  };
  if (tool !== "run_steps") {
    visit(tool, args, args);
    return windows;
  }
  for (const step of Array.isArray(args.steps) ? args.steps : []) {
    if (!step || typeof step !== "object") continue;
    const { tool: name, args: nested, ...flat } = step as Record<string, unknown>;
    visit(
      name,
      nested && typeof nested === "object" ? (nested as Record<string, unknown>) : flat,
      args,
    );
  }
  return windows;
}
