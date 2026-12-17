// `@opengeni/desktop/screen-picker`: the meeting screen picker for any
// Electron app that shows Opengeni's meetings. "Add image" while recording
// then lists the windows and screens with a small picture of each, and a
// click adds that screenshot to the meeting at that moment.
//
//   const picker = createScreenPicker();
//   handleScreenPickerIpc({ ipcMain, picker, allow: (event) => assertYourWebApp(event) });
//
// The page's preload calls `exposeScreenPicker()` from
// `@opengeni/desktop/preload/screen-picker`. The Opengeni desktop shell uses
// the same picker and handler on its own bridge.

import { app, BaseWindow, desktopCapturer, screen, shell } from "electron";

import type { DesktopPlatform } from "../contract";
import { MacAppShots } from "./app-shots/mac";
import { ScreenPicker, stepAside } from "./app-shots/screen-picker";
import { AppShotSettingsStore } from "./app-shots/settings";

export { handleScreenPickerIpc } from "./app-shots/screen-picker-ipc";
export {
  PICKER_THUMBNAIL_SIZE,
  ScreenPicker,
  stepAside,
  type PickerImage,
  type PickerSource,
  type ScreenPickerDeps,
  type SteppingWindow,
} from "./app-shots/screen-picker";

/**
 * Every window of the app. An app that builds a window from a `BaseWindow`
 * and `WebContentsView`s is left out of `BrowserWindow.getAllWindows()`, which
 * lists only `BrowserWindow`s; `BaseWindow.getAllWindows()` lists both.
 */
export function appWindows(): BaseWindow[] {
  return BaseWindow.getAllWindows();
}

export interface CreateScreenPickerOptions {
  /**
   * Where the app remembers that it asked for Screen Recording once (macOS
   * shows its prompt only the first time; after that the picker opens System
   * Settings). The app's data folder by default.
   */
  dataDir?: string;
  /**
   * The media source ids of the app's own windows, which are never listed
   * or captured. Every window of the app (`appWindows()`) by default.
   */
  ownSourceIds?: () => readonly string[];
  /**
   * Takes the app's own windows off the screen while a whole screen's picture
   * is taken and gives back how to put them back. By default every visible
   * window of the app turns see-through (hides on Linux) for a moment.
   */
  stepAside?: () => Promise<() => void>;
  log?: (message: string, error?: unknown) => void;
}

function desktopPlatform(platform: NodeJS.Platform = process.platform): DesktopPlatform {
  return platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux";
}

/**
 * The screen picker wired to Electron. The app's own windows are never
 * listed and step aside while a whole screen's picture is taken. On macOS a
 * picked window carries its app, its text and a browser's page address, and
 * the picker asks for Screen Recording when it isn't allowed yet. Call it
 * once the app is ready.
 */
export function createScreenPicker(options: CreateScreenPickerOptions = {}): ScreenPicker {
  const platform = desktopPlatform();
  const log =
    options.log ?? ((message: string, caught?: unknown) => console.warn(message, caught ?? ""));
  const store = new AppShotSettingsStore(
    options.dataDir ?? app.getPath("userData"),
    process.platform,
  );
  let picker: ScreenPicker | null = null;
  const mac =
    process.platform === "darwin"
      ? new MacAppShots({
          ownPid: process.pid,
          openSystemSettings: (url) => void shell.openExternal(url),
          guide: () => undefined,
          requested: () => store.requested(),
          markRequested: (id) => store.markRequested(id),
          onPermissionsChange: () => picker?.changed(),
        })
      : null;
  picker = new ScreenPicker({
    platform,
    getSources: (sourceOptions) => desktopCapturer.getSources(sourceOptions),
    displays: () => screen.getAllDisplays(),
    ownSourceIds:
      options.ownSourceIds ?? (() => appWindows().map((window) => window.getMediaSourceId())),
    stepAside: options.stepAside ?? (() => stepAside(appWindows(), platform)),
    mac,
    ...(mac ? { requestPermission: () => mac.requestPermission("screenRecording") } : {}),
    log,
  });
  return picker;
}
