import { boundedProcessOutput } from "./process-commands";

export type MacosDisplayGeometry = {
  width: number;
  height: number;
  scale: number;
  insets: { left: number; right: number; top: number; bottom: number };
};

/** A common built-in MacBook display, used only when the window server
 * cannot be queried (for example, no logged-in GUI session). */
const FALLBACK_MACOS_DISPLAY: MacosDisplayGeometry = {
  width: 1512,
  height: 982,
  scale: 2,
  insets: { left: 0, right: 0, top: 38, bottom: 0 },
};

const MACOS_DISPLAY_SCRIPT =
  "ObjC.import('AppKit');var s=$.NSScreen.screens.objectAtIndex(0);var f=s.frame;var v=s.visibleFrame;" +
  "JSON.stringify({w:f.size.width,h:f.size.height,x:v.origin.x-f.origin.x,y:v.origin.y-f.origin.y," +
  "vw:v.size.width,vh:v.size.height,scale:s.backingScaleFactor})";

/** The primary display (the one with the menu bar) in points, with its Dock
 * and menu-bar insets. Cocoa's visible frame is measured from the bottom. */
export async function macosMainDisplay(): Promise<MacosDisplayGeometry> {
  const output = await boundedProcessOutput("/usr/bin/osascript", [
    "-l",
    "JavaScript",
    "-e",
    MACOS_DISPLAY_SCRIPT,
  ]);
  return parseMacosDisplayGeometry(output) ?? FALLBACK_MACOS_DISPLAY;
}

export function parseMacosDisplayGeometry(output: string): MacosDisplayGeometry | null {
  let value: unknown;
  try {
    value = JSON.parse(output.trim());
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const number = (key: string) => {
    const entry = record[key];
    return typeof entry === "number" && Number.isFinite(entry) ? Math.round(entry) : null;
  };
  const width = number("w");
  const height = number("h");
  const x = number("x");
  const y = number("y");
  const visibleWidth = number("vw");
  const visibleHeight = number("vh");
  const scale = record.scale;
  if (
    width === null ||
    height === null ||
    x === null ||
    y === null ||
    visibleWidth === null ||
    visibleHeight === null ||
    typeof scale !== "number" ||
    !(scale >= 1 && scale <= 4) ||
    width < 320 ||
    height < 240 ||
    width > 16_384 ||
    height > 16_384
  )
    return null;
  const insets = {
    left: x,
    right: width - x - visibleWidth,
    top: height - y - visibleHeight,
    bottom: y,
  };
  if (Object.values(insets).some((inset) => inset < 0 || inset > Math.min(width, height) / 2))
    return null;
  return { width, height, scale, insets };
}
