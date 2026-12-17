// The meeting screen picker, in a preload script. The Opengeni desktop shell
// puts it on its bridge; any other Electron app that shows Opengeni's
// meetings defines it on its own with exposeScreenPicker(), and answers it in
// the main process with handleScreenPickerIpc() from
// `@opengeni/desktop/screen-picker`. Works in sandboxed preloads.

import { contextBridge, ipcRenderer, type IpcRenderer } from "electron";

import {
  DESKTOP_IPC,
  DESKTOP_SCREEN_PICKER_GLOBAL,
  type DesktopAppShotResult,
  type DesktopScreenPicker,
  type DesktopScreenSourcesResult,
} from "../contract";

/** The picker's calls, sent to the main process over `ipc`. */
export function screenPickerBridge(ipc: IpcRenderer = ipcRenderer): DesktopScreenPicker {
  return {
    sources: (kind) =>
      ipc.invoke(DESKTOP_IPC.screenPickerSources, kind) as Promise<DesktopScreenSourcesResult>,
    capture: (sourceId) =>
      ipc.invoke(DESKTOP_IPC.screenPickerCapture, sourceId) as Promise<DesktopAppShotResult>,
    requestPermission: async () => {
      await ipc.invoke(DESKTOP_IPC.screenPickerRequestPermission);
    },
    onChange: (listener) => {
      const handler = () => listener();
      ipc.on(DESKTOP_IPC.screenPickerChanged, handler);
      return () => {
        ipc.removeListener(DESKTOP_IPC.screenPickerChanged, handler);
      };
    },
  };
}

/**
 * Define `window.opengeniScreenPicker`, which the Opengeni meeting recorder
 * uses for "Add image": a list of the windows and screens to add a
 * screenshot of, instead of only choosing a file. Call it only on your web
 * app's origin.
 */
export function exposeScreenPicker(): void {
  contextBridge.exposeInMainWorld(DESKTOP_SCREEN_PICKER_GLOBAL, screenPickerBridge());
}
