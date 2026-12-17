// The main-process side of the screen picker: answers the page's calls
// (`@opengeni/desktop/preload/screen-picker`, or the Opengeni desktop shell's
// own bridge) and tells the pages that asked when Screen Recording changes.

import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";

import { DESKTOP_IPC } from "../../contract";
import type { ScreenPicker } from "./screen-picker";

/**
 * Answer the screen picker's calls with this picker. `allow` throws for a
 * sender that may not use it, such as a page on another origin or a subframe.
 */
export function handleScreenPickerIpc(input: {
  ipcMain: Pick<IpcMain, "handle">;
  picker: ScreenPicker;
  allow(event: IpcMainInvokeEvent): void;
}): void {
  const { ipcMain, picker, allow } = input;
  const pages = new Set<WebContents>();
  const watch = (page: WebContents) => {
    if (pages.has(page)) return;
    pages.add(page);
    page.once("destroyed", () => pages.delete(page));
  };
  picker.onChange(() => {
    for (const page of pages) {
      if (page.isDestroyed()) pages.delete(page);
      else page.send(DESKTOP_IPC.screenPickerChanged);
    }
  });
  const handle = (channel: string, run: (arg: unknown) => unknown) => {
    ipcMain.handle(channel, (event, arg: unknown) => {
      allow(event);
      watch(event.sender);
      return run(arg);
    });
  };
  handle(DESKTOP_IPC.screenPickerSources, (kind) =>
    picker.sources(kind === "window" || kind === "screen" ? kind : undefined),
  );
  handle(DESKTOP_IPC.screenPickerCapture, (sourceId) => picker.capture(sourceId));
  handle(DESKTOP_IPC.screenPickerRequestPermission, () => picker.requestPermission());
}
