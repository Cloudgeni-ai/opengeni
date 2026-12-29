import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { electronStub, FakeBaseWindow } from "./electron-stub";

mock.module("electron", () => electronStub);

const { createScreenPicker } = await import("../src/main/screen-picker");

/** An app's main window built from a BaseWindow, not a BrowserWindow. */
class MainWindow extends FakeBaseWindow {
  opacity = 1;
  visible = true;
  getMediaSourceId(): string {
    return "window:42:0";
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  isVisible(): boolean {
    return this.visible;
  }
  getOpacity(): number {
    return this.opacity;
  }
  setOpacity(opacity: number): void {
    this.opacity = opacity;
  }
  hide(): void {
    this.visible = false;
  }
  show(): void {
    this.visible = true;
  }
}

const picture = (bytes: number[]) => ({
  isEmpty: () => bytes.length === 0,
  toPNG: () => new Uint8Array(bytes),
  toJPEG: () => new Uint8Array(bytes),
});

const realGetSources = electronStub.desktopCapturer.getSources;
const folders: string[] = [];
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");

// These tests are about which windows count as the app's own. On macOS the
// picker also asks the system for Screen Recording and its window list, which
// a test machine answers for itself, so they run as on Linux everywhere.
beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
});

afterEach(() => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  electronStub.desktopCapturer.getSources = realGetSources;
  for (const window of FakeBaseWindow.made) window.destroyed = true;
  FakeBaseWindow.made.length = 0;
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function subject() {
  const dataDir = mkdtempSync(join(tmpdir(), "screen-picker-windows-"));
  folders.push(dataDir);
  return createScreenPicker({ dataDir, log: () => undefined });
}

describe("the app's own windows by default", () => {
  test("a main window built from a BaseWindow is not listed or captured", async () => {
    expect(new MainWindow().isVisible()).toBe(true);
    electronStub.desktopCapturer.getSources = async () => [
      {
        id: "window:42:0",
        name: "The app",
        display_id: "",
        thumbnail: picture([1]),
        appIcon: null,
      },
      { id: "window:7:0", name: "Notes", display_id: "", thumbnail: picture([2]), appIcon: null },
    ];
    const result = await subject().sources("window");
    expect(result.ok && result.sources.map((source) => source.id)).toEqual(["window:7:0"]);
    const captured = await subject().capture("window:42:0");
    expect(captured.ok).toBe(false);
  });

  test("a main window built from a BaseWindow steps aside while a screen is captured", async () => {
    const main = new MainWindow();
    const shownDuringCapture: boolean[] = [];
    electronStub.desktopCapturer.getSources = async () => {
      shownDuringCapture.push(main.visible);
      return [
        {
          id: "screen:1:0",
          name: "Screen 1",
          display_id: "1",
          thumbnail: picture([3]),
          appIcon: null,
        },
      ];
    };
    const captured = await subject().capture("screen:1:0");
    expect(captured.ok).toBe(true);
    expect(shownDuringCapture).toEqual([false]);
    expect(main.visible).toBe(true);
    expect(main.opacity).toBe(1);
  });
});
