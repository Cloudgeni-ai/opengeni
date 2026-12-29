import { readFileSync } from "node:fs";
import type { ListedWindow } from "../wire";

/** The app name CUA's worker process lists its own overlay windows under. */
const CUA_WORKER_APP = "cua-driver";

/** Whether a listed window belongs to a CUA worker. Windows lists apps by
 * their executable's file name, "cua-driver.exe". */
export function isCuaWorkerApp(appName: string | null | undefined): boolean {
  return appName?.replace(/\.exe$/i, "").toLowerCase() === CUA_WORKER_APP;
}

/** Windows parks a minimized window near (-32000, -32000); newer CUA also
 * reports it as not on screen. */
const WINDOWS_PARKED_COORDINATE = -30_000;

export function parkedWindowsWindow(window: ListedWindow): boolean {
  return (
    window.is_on_screen === false ||
    (window.bounds.x <= WINDOWS_PARKED_COORDINATE && window.bounds.y <= WINDOWS_PARKED_COORDINATE)
  );
}

/** A Linux process's parent from /proc, or null when it cannot be read. */
export function procParentPid(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name is in parentheses and may contain spaces or ")".
    const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    return Number.isInteger(parent) ? parent : null;
  } catch {
    return null;
  }
}
