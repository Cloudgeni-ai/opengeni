import type { ComputerTarget } from "@opengeni/contracts";

/** A target's name or ID compared without case or spaces. */
function appKey(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/gu, "");
}

/** An app name or ID as it is compared. A reverse-DNS ID (org.gnome.gedit)
 * keeps its full form as `id`, and only its last part as a plain name. Any
 * other value's plain names are the value as given, its file name without
 * path or extension (C:\\Windows\\notepad.exe, gedit.desktop) and a packaged
 * app's family name (Family_publisher!App). */
type AppNameForms = { id: string | null; names: Set<string> };

function appNameForms(value: string): AppNameForms {
  const names = new Set<string>();
  const add = (form: string | undefined) => {
    const key = form === undefined ? "" : appKey(form);
    if (key) names.add(key);
  };
  const file = value.trim().split(/[\\/]/u).at(-1) ?? "";
  const bare = file.replace(/\.(?:exe|app|desktop)$/iu, "");
  const family = bare.includes("!") ? bare.split("!")[0]!.replace(/_[a-z0-9]+$/iu, "") : bare;
  if (/^[^.\s]+(?:\.[^.\s]+){2,}$/u.test(family)) {
    add(family.split(".").at(-1));
    return { id: appKey(family), names };
  }
  add(value);
  add(file);
  add(bare);
  add(family);
  return { id: null, names };
}

/** Whether two app names or IDs name the same app: two reverse-DNS IDs only
 * in full, anything else by a shared plain name. */
function sameApp(wanted: AppNameForms, value: string): boolean {
  const other = appNameForms(value);
  if (wanted.id !== null && other.id !== null) return wanted.id === other.id;
  return [...other.names].some((name) => wanted.names.has(name));
}

/**
 * A listed window of `applicationId`, or null: a window whose app identity
 * names it, else a window of a listed app target that names it (by ID or
 * name), else a window with no app identity whose title is the app's name or
 * ends with it as a document window's does ("Untitled - Notepad"). The window
 * used last, then the focused one, is preferred. A window on another Space
 * cannot be read and is skipped.
 */
export function openComputerAppWindow(
  targets: readonly ComputerTarget[],
  applicationId: string,
): ComputerTarget | null {
  const wanted = appNameForms(applicationId);
  const names = (id: string | null) => id !== null && sameApp(wanted, id);
  const windows = targets.filter((target) => target.kind === "window" && !target.offScreen);
  const best = (found: readonly ComputerTarget[]) =>
    found.find((target) => target.current) ??
    found.find((target) => target.focused) ??
    found[0] ??
    null;
  const byId = windows.filter((target) => names(target.applicationId));
  if (byId.length > 0) return best(byId);
  const apps = new Set(
    targets
      .filter(
        (target) =>
          target.kind === "app" &&
          target.processId !== null &&
          (names(target.applicationId) || wanted.names.has(appKey(target.title))),
      )
      .map((target) => target.processId),
  );
  const byApp = windows.filter((target) => target.processId !== null && apps.has(target.processId));
  if (byApp.length > 0) return best(byApp);
  return best(
    windows.filter((target) => {
      if (target.applicationId !== null) return false;
      const title = appKey(target.title);
      return [...wanted.names].some(
        (form) =>
          title === form ||
          title.endsWith(`-${form}`) ||
          title.endsWith(`\u2013${form}`) ||
          title.endsWith(`\u2014${form}`),
      );
    }),
  );
}
