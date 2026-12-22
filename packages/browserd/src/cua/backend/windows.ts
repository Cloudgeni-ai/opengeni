import type { ComputerLocator, InteractionSemanticNodeValue } from "@opengeni/contracts";
import { randomUUID } from "node:crypto";
import {
  ComputerBackendError,
  type ComputerBackendErrorCode,
  type ComputerBackendObservation,
  type ComputerBackendTarget,
} from "../../computer-backend";
import type { MacWindowPresence } from "../macos-windows";
import { locate } from "../projection";
import { type ListedWindow, callDesktop, workWindows } from "../wire";
import { type LaunchedApp, appIdentity, reportNames } from "./launching";
import { NO_FOCUSED_TEXT_INPUT } from "./limits";
import { CuaNativeSession } from "./native-session";
import { isCuaWorkerApp, parkedWindowsWindow } from "./parked-windows";
import type { Target } from "./types";

/** An untitled window with a side shorter than this is a strip attached to
 * another window (Chrome's status bubble is 22 px tall, an Android
 * emulator's toolbar 54 px wide), never the window in front. */
const UNTITLED_STRIP_MAX_SIDE = 100;

/** How long a key press macOS did not confirm, which left its window as it
 * was, waits for a window its app opens, and how often it lists windows
 * meanwhile. A shortcut CUA runs as a menu command (cmd+n) opens its window
 * only after the command returns. */
const KEY_WINDOW_WAIT_MS = 600;

const KEY_WINDOW_POLL_MS = 150;

/** Which apps and windows are open, and why one cannot be read or typed into. @internal */
export class CuaWindows extends CuaNativeSession {
  targets(): Promise<ComputerBackendTarget[]> {
    return this.run(async () => {
      await this.assertOnScreen(true);
      const targets = await this.discover();
      const personInputSecondsAgo = this.recentPersonInput();
      return personInputSecondsAgo === undefined
        ? targets
        : targets.map((target) => ({ ...target, personInputSecondsAgo }));
    });
  }

  protected async discover(): Promise<ComputerBackendTarget[]> {
    const { data } = await callDesktop(this.runtime, "list_windows", {});
    const macos = this.identity.platform === "macos";
    const listed = workWindows(data);
    const windows = [...listed, ...(await this.namedWindowsListed(listed))].filter(
      (window) =>
        // Another CUA worker's cursor overlay (another computer session, or
        // another agent on this desktop) spans the screen above every app. It
        // is never a window a person or an agent works in, and CUA refuses to
        // read or act on its own process.
        !isCuaWorkerApp(window.app_name) &&
        // macOS keeps windows ordered out that no person ever sees, on no
        // Space at all: a headless browser's page windows (the browser from
        // browser_open among them), a closed popover kept for reuse.
        !(macos && window.is_on_screen === false && window.space_ids === null),
    );
    const presences = await this.offScreenPresences(windows);
    // The frontmost ordinary window is the one the person has in front: CUA
    // reports stacking, not keyboard focus. Windows' listing also stacks
    // cloaked and always-on-top windows as ordinary ones, so it marks none.
    // An untitled strip stacked above its app's window is part of that
    // window, not one a person works in: Chrome's link status bubble, an
    // emulator's side toolbar.
    let front: { id: string; z: number } | null = null;
    for (const window of this.identity.platform === "windows" ? [] : windows) {
      const id = `cua:window:${window.pid}:${window.window_id}`;
      if (
        typeof window.z_index !== "number" ||
        (window.layer ?? 0) !== 0 ||
        presences.has(id) ||
        // Minimized, hidden or unmapped on every platform.
        window.is_on_screen === false ||
        (!window.title.trim() &&
          Math.min(window.bounds.width, window.bounds.height) < UNTITLED_STRIP_MAX_SIDE)
      )
        continue;
      if (!front || window.z_index > front.z) front = { id, z: window.z_index };
    }
    const live = new Set<string>();
    for (const window of windows) {
      const id = `cua:window:${window.pid}:${window.window_id}`;
      const presence = presences.get(id);
      if (presence === "not_shown") continue;
      live.add(id);
      const old = this.targetsById.get(id);
      // Only macOS cannot read a window that is off screen; Windows and
      // Linux read minimized or covered windows through their trees.
      const onScreen = !macos || window.is_on_screen !== false;
      const restorable = presence === "minimized" || presence === "application_hidden";
      this.targetsById.set(id, {
        pid: window.pid,
        windowId: window.window_id,
        title: window.title,
        appName: window.app_name,
        onScreen,
        restorable,
        parked: this.identity.platform === "windows" && parkedWindowsWindow(window),
        native: {
          id,
          targetGeneration: old?.native.targetGeneration ?? randomUUID(),
          kind: "window",
          // The app that owns the window, as CUA names its process: the app's
          // name on macOS, the executable (notepad.exe) on Windows, the window
          // class (Gedit) on Linux.
          applicationId: appIdentity(window.app_name),
          processId: window.pid,
          title: window.title || window.app_name,
          bounds: window.bounds,
          focused: id === front?.id,
          ...(onScreen || restorable ? {} : { offScreen: true as const }),
        },
      });
    }
    for (const id of this.targetsById.keys())
      if (!live.has(id)) {
        this.targetsById.delete(id);
        this.observations.delete(id);
        for (const [frameId, frame] of this.frames)
          if (frame.targetId === id) this.frames.delete(frameId);
      }
    // A sheet that has gone away is no longer one that cannot be read: its
    // window closed, is kept off screen for reuse (AppKit keeps file panels),
    // or no longer lies within another window of its app.
    for (const id of this.unreadableSheets) {
      const target = this.targetsById.get(id);
      if (!target || !target.onScreen || !this.sheetHosts(target).length)
        this.unreadableSheets.delete(id);
    }
    return [...this.targetsById.values()].map((target) => target.native);
  }

  /** Why each macOS window on the current Space that is not on screen is not
   * shown. A window on another Space is left as it is: reading it would mean
   * switching the person's screen to that Space. */
  private async offScreenPresences(
    windows: readonly ListedWindow[],
  ): Promise<Map<string, MacWindowPresence>> {
    const presences = new Map<string, MacWindowPresence>();
    if (!this.macWindows) return presences;
    const listed = new Set<string>();
    const asked: Array<{ id: string; window: ListedWindow }> = [];
    for (const window of windows) {
      const id = `cua:window:${window.pid}:${window.window_id}`;
      listed.add(id);
      if (window.is_on_screen !== false) this.neverShown.delete(id);
      else if (this.neverShown.has(id)) presences.set(id, "not_shown");
      else if (window.on_current_space === true) asked.push({ id, window });
    }
    for (const id of this.neverShown) if (!listed.has(id)) this.neverShown.delete(id);
    if (asked.length === 0) return presences;
    // Without an answer every window keeps its listing: off screen.
    const answers = await this.macWindows
      .presence(
        asked.map(({ window }) => ({
          processId: window.pid,
          title: window.title,
          bounds: window.bounds,
        })),
      )
      .catch(() => asked.map(() => "unknown" as const));
    asked.forEach(({ id }, index) => {
      const presence = answers[index]!;
      presences.set(id, presence);
      if (presence === "not_shown") this.neverShown.add(id);
    });
    return presences;
  }

  protected async target(targetId: string): Promise<Target> {
    const target = this.targetsById.get(targetId) ?? (await this.findTarget(targetId));
    if (!target)
      throw new ComputerBackendError(
        "target_not_found",
        "CUA window is no longer present",
        false,
        false,
      );
    return target;
  }

  /** A target the last listing does not have: the listing may predate the
   * window, or, on macOS, leave it out because it sits above the levels of an
   * app's working windows while CUA still reads it by its id. */
  private async findTarget(targetId: string): Promise<Target | undefined> {
    const named =
      this.identity.platform === "macos" && /^cua:window:\d{1,10}:\d{1,10}$/.test(targetId);
    if (named) this.namedWindows.add(targetId);
    await this.discover().catch(() => undefined);
    const target = this.targetsById.get(targetId);
    if (!target) this.namedWindows.delete(targetId);
    return target;
  }

  /** The windows in {@link namedWindows} that their app still lists, on any
   * level, beside the windows `listed` for every app. A window its app no
   * longer lists leaves the set. */
  private async namedWindowsListed(listed: readonly ListedWindow[]): Promise<ListedWindow[]> {
    const seen = new Set(listed.map((window) => `cua:window:${window.pid}:${window.window_id}`));
    const pids = new Set<number>();
    for (const id of this.namedWindows)
      if (seen.has(id)) this.namedWindows.delete(id);
      else pids.add(Number(id.split(":")[2]));
    const found: ListedWindow[] = [];
    for (const pid of pids) {
      const windows = await callDesktop(this.runtime, "list_windows", { pid })
        .then(({ data }) => workWindows(data))
        .catch(() => null);
      for (const id of this.namedWindows) {
        if (Number(id.split(":")[2]) !== pid) continue;
        const window = windows?.find((own) => `cua:window:${own.pid}:${own.window_id}` === id);
        if (window) found.push(window);
        else this.namedWindows.delete(id);
      }
    }
    return found;
  }

  /** The window an action opened, such as a new document or a dialog: the
   * one window of the acted window's app not listed before the action that
   * CUA's report of the windows the action opened names. A window lying
   * within another window of its app is a sheet or part of a panel, read
   * through that window, so it never counts. Two candidates are never
   * guessed between. */
  protected async openedWindow(
    acted: Target,
    known: ReadonlySet<string>,
    report: string,
  ): Promise<string | null> {
    await this.discover();
    const opened = [...this.targetsById.entries()]
      .filter(
        ([id, target]) =>
          !known.has(id) &&
          target.pid === acted.pid &&
          reportNames(report, target) &&
          this.sheetHosts(target).length === 0,
      )
      .map(([id]) => id);
    return opened.length === 1 ? opened[0]! : null;
  }

  /** The window a key press opened when CUA did not report it: the one
   * window of the acted window's app, other than a sheet, that was not
   * listed before the press, looked for until KEY_WINDOW_WAIT_MS. Two
   * candidates are never guessed between. */
  protected async windowOpenedAfterKey(
    acted: Target,
    known: ReadonlySet<string>,
  ): Promise<string | null> {
    const deadline = Date.now() + KEY_WINDOW_WAIT_MS;
    for (;;) {
      await this.discover();
      const opened = [...this.targetsById.entries()]
        .filter(
          ([id, target]) =>
            !known.has(id) && target.pid === acted.pid && this.sheetHosts(target).length === 0,
        )
        .map(([id]) => id);
      if (opened.length === 1) return opened[0]!;
      if (opened.length > 1 || Date.now() + KEY_WINDOW_POLL_MS > deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, KEY_WINDOW_POLL_MS));
    }
  }

  /** Other windows of the same macOS app that a window lies within: where a
   * sheet (a Save panel, a Go to Folder prompt) it may be is attached. */
  protected sheetHosts(target: Target): Target[] {
    const inner = target.native.bounds;
    if (this.identity.platform !== "macos" || !inner) return [];
    return [...this.targetsById.values()].filter((other) => {
      const outer = other.native.bounds;
      return (
        other !== target &&
        other.pid === target.pid &&
        !!outer &&
        inner.x >= outer.x &&
        inner.y >= outer.y &&
        inner.x + inner.width <= outer.x + outer.width &&
        inner.y + inner.height <= outer.y + outer.height &&
        inner.width * inner.height < outer.width * outer.height
      );
    });
  }

  /** CUA's refusals of background input name CUA's own options (a foreground
   * delivery mode the caller does not have). Say what the caller can do. */
  protected keyboardRefusal(
    targetId: string,
    cuaCode: string | null | undefined,
    code: ComputerBackendErrorCode,
    observed: ComputerBackendObservation | undefined,
  ): ComputerBackendError | null {
    const target = this.targetsById.get(targetId);
    // Typing right after a click on the field is retried at that click's
    // point (see typeAtClick); this refusal is for typing without one.
    if (target && cuaCode === NO_FOCUSED_TEXT_INPUT)
      return new ComputerBackendError(
        code,
        "No text field in this window has the keyboard focus as far as its accessibility tree shows, so nothing was typed (keys sent anyway could act on the window instead). If the field is on screen but not in the tree, as in a Simulator device, click it with a pointer action and then type as the next action in this window; otherwise focus the field or set its value",
        false,
        false,
      );
    if (
      !target ||
      this.identity.platform !== "macos" ||
      (cuaCode !== "window_not_key" &&
        cuaCode !== "key_focus_unknown" &&
        cuaCode !== "window_not_main")
    )
      return null;
    // A shortcut goes to the app's main window, whichever window has focus.
    if (cuaCode === "window_not_main")
      return new ComputerBackendError(
        code,
        "Keys to this window could reach another of its app's windows, since an app's shortcuts go to its main window and this window could not be made main (when its app is the one in front, that would move the window the person is using), so none were sent: use this window's controls instead (set_value on a field, invoke on a button)",
        false,
        false,
      );
    // The app named no focused window, or did not answer in time: nothing
    // is known about where keys would go.
    if (cuaCode === "key_focus_unknown")
      return new ComputerBackendError(
        code,
        "Keys reach only the focused window of a background app, and the app did not say which of its windows has focus, so none were sent: observe this window and try again, or use its controls instead",
        false,
        false,
      );
    if (observed?.roots.some((node) => node.role === "AXSheet"))
      return new ComputerBackendError(
        code,
        "Keys cannot reach the sheet open in this window while its app is in the background, so none were sent. Use the sheet's controls from this window's observation instead: in a file dialog invoke a sidebar place or a folder to go into it and invoke a file to choose it; set_value on a text field, invoke on a button",
        false,
        false,
      );
    const others = [...this.targetsById.values()]
      .filter((other) => other !== target && other.pid === target.pid)
      .map((other) => other.native.id);
    // The focused window is one of the others; when every one of them has
    // already proven unreadable, acting on it is no way forward.
    if (others.length && others.every((id) => this.unreadableSheets.has(id)))
      return new ComputerBackendError(
        code,
        `Keys reach only the focused window of a background app, and that window (one of ${others
          .slice(0, 5)
          .join(
            ", ",
          )}) cannot be read through accessibility, so no keys were sent: use another way the app offers, or ask the person to finish it at the computer`,
        false,
        false,
      );
    return new ComputerBackendError(
      code,
      `Keys reach only the focused window of a background app, and another of its windows has focus${
        others.length ? ` (one of ${others.slice(0, 5).join(", ")})` : ""
      }, so none were sent: act on that window, or close it first`,
      false,
      false,
    );
  }

  /** CUA refuses input to an element outside the addressed window, and names
   * CUA's own tools and window numbers when it does. Say what the caller can
   * do instead:
   * - an element of a bubble or popover the window shows as its own takes
   *   accessibility actions (invoke, set_value) but no pointer or key input,
   *   which would land on the window under it;
   * - an item of a menu the app has open over the window takes invoke, and
   *   the control that opened the menu takes set_value, but pointer and key
   *   input would not reach the menu;
   * - an element of another window of the app is that window's to act on,
   *   pointed at only when it is a target the caller can observe;
   * - a window no longer on screen takes no input: an earlier action (often
   *   the one before it in a batch) closed or hid it, and the app's other
   *   windows are the ones to act on. */
  protected async elementWindowRefusal(
    targetId: string,
    cuaCode: string | null | undefined,
    code: ComputerBackendErrorCode,
    message: string,
  ): Promise<ComputerBackendError | null> {
    const target = this.targetsById.get(targetId);
    if (!target) return null;
    // CUA's wording names an input mode this tool does not offer. The
    // window's own focus action opens the way to the menu, so name it with
    // the window's target: the dropdown lists a focus action too, which only
    // moves the keyboard focus. Not where that focus would be refused (see
    // dispatchFocus): then set_value is the way.
    if (cuaCode === "select_menu_would_raise_window")
      return new ComputerBackendError(
        code,
        `Opening this dropdown's menu would bring its window in front of the person's window, so nothing was sent. Choose an option with set_value on its ref and the option's text${
          this.identity.platform === "macos" && this.recentPersonInput() === undefined
            ? `; to open the menu itself, first bring the window to the front with the action {type:'focus',targetId:'${targetId}'} (focus on the dropdown's ref only moves the keyboard focus), then invoke it again`
            : ""
        }`,
        false,
        false,
      );
    if (cuaCode === "popup_option_without_text")
      return new ComputerBackendError(
        code,
        "That option has no text to choose it by, and pressing it in the background can open its dropdown's menu, so nothing was sent. Choose an option with set_value on the dropdown's ref and the option's text",
        false,
        false,
      );
    if (cuaCode === "element_in_attached_window")
      return new ComputerBackendError(
        code,
        "That element is in a bubble or popover shown over this window, which takes only invoke and set_value on its ref; pointer and key input would land on the window under it, so none was sent",
        false,
        false,
      );
    if (cuaCode === "element_in_open_menu")
      return new ComputerBackendError(
        code,
        "That element is in a menu this app has open over this window, which takes only invoke on its ref, or set_value on the control that opened it; pointer and key input would not reach the menu, so none was sent",
        false,
        false,
      );
    // CUA sends background input only to a window accessibility shows, so
    // nothing that could reach another window of the app is sent.
    if (
      cuaCode === "off_space_or_ax_unresolved" &&
      target.onScreen &&
      this.axlessWindows.has(targetId)
    )
      return new ComputerBackendError(
        code,
        "This window is on screen but shows no accessibility elements, so input sent to it in the background could reach another window of its app, and none was sent: use the app or menu bar control that opened it, or ask the person to click it at the computer",
        false,
        false,
      );
    if (cuaCode === "off_space_or_ax_unresolved" || cuaCode === "window_not_on_screen")
      return new ComputerBackendError(
        code,
        "This window is no longer on screen (an earlier action closed or hid it, or it is on another Space), so nothing was sent to it: list the app's windows and act on one that is shown",
        false,
        false,
      );
    if (cuaCode !== "element_outside_target_window") return null;
    const owner = /belongs to window (\d{1,10})\b/.exec(message)?.[1];
    if (!owner) return null;
    const other = `cua:window:${target.pid}:${owner}`;
    await this.discover().catch(() => undefined);
    return new ComputerBackendError(
      code,
      this.targetsById.has(other)
        ? `That element is in another window of this app (${other}), not in ${targetId}, so nothing was done: observe ${other} and act on its refs there`
        : `That element is in another window of this app, not in ${targetId}, so nothing was done`,
      false,
      false,
    );
  }

  /** The targets of the launched app's windows, best first: `preferred` when
   * it is one of them, then the windows the launch reported, then the listed
   * windows of its process. On Linux the app
   * may run as a child of the launcher process CUA reports, so a window of a
   * descendant counts too. A window that cannot be tied to the launch is never
   * guessed. A window lying within another of the app's windows (part of a
   * panel, such as an Open panel's accessory view) comes after the windows it
   * lies in. */
  protected async launchedWindows(launched: LaunchedApp, preferred: string): Promise<string[]> {
    const ownsWindow = (processId: number | null): boolean => {
      if (processId === null) return false;
      if (processId === launched.pid || processId === launched.launcherPid) return true;
      if (launched.launcherPid === null) return false;
      // Walk up the window's process ancestry, at most a few generations.
      let current: number | null = processId;
      for (let depth = 0; depth < 16 && current !== null && current > 1; depth++) {
        current = this.parentPid(current);
        if (current === launched.launcherPid) return true;
      }
      return false;
    };
    const targets = await this.discover();
    const reported = launched.windows
      .map((window) => `cua:window:${window.pid}:${window.window_id}`)
      .filter((id) => this.targetsById.has(id));
    const owned = targets
      .filter((target) => ownsWindow(target.processId))
      .map((target) => target.id);
    const found = new Set([...reported, ...owned]);
    // A window parked off screen comes after every one that is shown.
    const shownFirst = [...found].sort(
      (left, right) =>
        Number(this.targetsById.get(left)!.parked) - Number(this.targetsById.get(right)!.parked),
    );
    const candidates = found.has(preferred)
      ? [preferred, ...shownFirst.filter((id) => id !== preferred)]
      : shownFirst;
    const inner = (id: string) => this.sheetHosts(this.targetsById.get(id)!).length > 0;
    return [...candidates.filter((id) => !inner(id)), ...candidates.filter((id) => inner(id))];
  }

  /** The element a locator names. A ref from an earlier observation of the
   * same window names the same element in the latest one only while the
   * window is unchanged: CUA honours only the tokens of its latest reading,
   * so when every element still reads the same, in the same order, the ref
   * acts through its element's current token. Otherwise it is refused. A ref
   * seen nowhere says which observation is current. */
  protected locateObserved(
    targetId: string,
    observed: ComputerBackendObservation,
    locator: ComputerLocator,
  ): InteractionSemanticNodeValue {
    try {
      return locate(observed.roots, locator);
    } catch (error) {
      if (
        locator.kind !== "ref" ||
        !(error instanceof ComputerBackendError) ||
        error.code !== "locator_not_found"
      ) {
        // A reading that stopped early lists only the elements it reached.
        if (
          locator.kind !== "ref" &&
          error instanceof ComputerBackendError &&
          error.code === "locator_not_found" &&
          observed.incomplete
        )
          throw new ComputerBackendError(
            "locator_not_found",
            `${error.message}; none matched, but the latest reading of this window stopped early, so the element may be beyond where it stopped: observe the window again, or use the screenshot`,
            false,
            false,
          );
        throw error;
      }
      const recent = this.recentObservations.get(targetId) ?? [];
      const latest = recent.at(-1);
      if (latest && latest !== observed) {
        const node = latest.roots.find((candidate) => candidate.ref === locator.ref);
        if (node) return node;
      }
      // Refs carry over between readings while their element stays, so a ref
      // only an earlier reading has names an element that changed or went.
      if (recent.some((earlier) => earlier.roots.some((node) => node.ref === locator.ref)))
        // Names no label: one could be a typed secret.
        throw new ComputerBackendError(
          "observation_stale",
          `CUA ref ${locator.ref} is from an earlier observation, and the window has changed since; use a ref from the latest observation (${latest!.observationId.split(":").pop()})`,
          false,
          false,
        );
      throw new ComputerBackendError(
        "locator_not_found",
        `CUA ref ${locator.ref} is not in a recent observation of this window; observe it again and use a ref from the latest observation (${observed.observationId.split(":").pop()})`,
        false,
        false,
      );
    }
  }
}
