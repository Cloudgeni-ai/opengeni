import type { Target } from "./types";

/** How long a launch waits for the app's first window. A cold macOS launch
 * of a document app (TextEdit to its Open panel) can take several seconds;
 * there the launched process reliably owns its window. On Linux and Windows a
 * launch often hands off to a process that cannot be tied to it (D-Bus
 * activation, a single-instance app, a stub executable), so a longer wait
 * would mostly be spent on windows it can never find. */
export const MACOS_LAUNCH_WINDOW_WAIT_MS = 6_000;

/** How long a launched macOS app may show no window before it is reopened. */
export const MACOS_LAUNCH_REOPEN_AFTER_MS = 2_000;

export const LAUNCH_WINDOW_WAIT_MS = 1_000;

/** A packaged Windows app shows its window through a separate frame host,
 * seconds after the launch on a busy machine. */
export const WINDOWS_LAUNCH_WINDOW_WAIT_MS = 5_000;

export const LAUNCH_WINDOW_FAST_POLL_MS = 250;

export const LAUNCH_WINDOW_SLOW_POLL_MS = 500;

export function openedWindowsReport(text: string): string {
  const match = /(?:^|\n)🪟 Action opened new window\(s\): (.*)\.$/mu.exec(text);
  return match ? `${match[1]}; ` : "";
}

/** Whether CUA's report names a window: by its quoted title, or, untitled,
 * by its app. */
export function reportNames(report: string, target: Target): boolean {
  if (target.title) return report.includes(`"${target.title}"`);
  return report.split("; ").includes(target.appName);
}

/** A launched app's processes and the windows launch_app reported, which
 * have list_windows' shape. */
export type LaunchedApp = {
  pid: number | null;
  /** The process a Linux launch started the app through. */
  launcherPid: number | null;
  windows: { pid: number; window_id: number }[];
};

/** A reverse-DNS bundle identifier such as com.apple.TextEdit; anything else is an app name. */
const BUNDLE_ID = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/u;

/** A listed window's owning app as a target's application ID, or null when
 * CUA names none (or an implausibly long one). */
export function appIdentity(appName: string): string | null {
  const name = appName.trim();
  return name && name.length <= 1_024 ? name : null;
}

/** How CUA's launch_app names an app on each platform. */
export function launchArguments(
  platform: "macos" | "windows" | "linux",
  id: string,
): Record<string, string> {
  switch (platform) {
    case "macos": {
      // "TextEdit.app" names the app; a bundle identifier has more than one dot.
      const name = id.replace(/^([^./]+)\.app$/iu, "$1");
      return BUNDLE_ID.test(name) ? { bundle_id: name } : { name };
    }
    case "windows":
      // A full path runs that executable; a packaged app's AUMID
      // ({PackageFamilyName}!{AppId}) activates that app; a name is looked up
      // among the installed apps, then on PATH.
      if (/^(?:[A-Za-z]:[\\/]|\\\\)/u.test(id)) return { path: id };
      if (id.includes("!")) return { aumid: id };
      return { name: id };
    case "linux":
      // A name runs as a command, or matches an installed application.
      return { name: id };
  }
}
