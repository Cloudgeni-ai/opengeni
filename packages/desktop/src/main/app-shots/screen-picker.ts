// The screen picker: the page lists the windows and screens with a small
// picture of each, the person clicks one, and its picture comes back to the
// page (during a meeting, to add at that moment). The app's own windows are
// never listed, and its window stays where it is, so a window behind it can
// be picked too.
//
// Pictures come from Electron's desktopCapturer on every platform. On macOS
// a picked window goes through the app-shot capture instead (./mac.ts), so
// it carries the window's app, its text and a browser's page address, as
// the shortcut's capture does.

import type {
  DesktopAppShot,
  DesktopAppShotResult,
  DesktopPlatform,
  DesktopScreenSource,
  DesktopScreenSourcesResult,
} from "../../contract";
import type { MacListedWindow } from "./mac";
import { AppShotError, type CapturedWindow } from "./platform";

/** What the picker needs of Electron's `NativeImage`. */
export interface PickerImage {
  isEmpty(): boolean;
  toPNG(): Uint8Array;
  toJPEG(quality: number): Uint8Array;
}

/** What the picker needs of Electron's `DesktopCapturerSource`. */
export interface PickerSource {
  id: string;
  name: string;
  display_id: string;
  thumbnail: PickerImage;
  appIcon: PickerImage | null;
}

export interface ScreenPickerDeps {
  platform: DesktopPlatform;
  /** Electron's `desktopCapturer.getSources`. */
  getSources(options: {
    types: ("window" | "screen")[];
    thumbnailSize: { width: number; height: number };
    fetchWindowIcons?: boolean;
  }): Promise<PickerSource[]>;
  /** The screens, as Electron's `screen.getAllDisplays` gives them. */
  displays(): {
    id: number;
    label?: string;
    size: { width: number; height: number };
    scaleFactor: number;
  }[];
  /** The media source ids of the app's own windows, which are left out. */
  ownSourceIds(): readonly string[];
  /** macOS: the permission check, the window list and the app-shot capture. */
  mac?: {
    permissions(): Promise<{ id: string; granted: boolean }[]>;
    listWindows(): Promise<MacListedWindow[]>;
    capture(options: { windowId: number }): Promise<CapturedWindow>;
    playCaptureSound(): void;
  } | null;
  now?: () => Date;
  log?: (message: string, error?: unknown) => void;
}

/** The size of the pictures in the list: room for two columns of a dialog at twice the pixels. */
export const PICKER_THUMBNAIL_SIZE = { width: 480, height: 300 } as const;
const THUMBNAIL_JPEG_QUALITY = 78;
const SOURCE_ID = /^(window|screen):[0-9A-Za-z_-]+(?::[0-9A-Za-z_-]+)?$/u;

/** The window number in a macOS window's media source id (`window:<number>:0`). */
export function macWindowNumber(sourceId: string): number | null {
  const match = /^window:(\d+):/u.exec(sourceId);
  const value = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function jpegDataUrl(image: PickerImage): string {
  return `data:image/jpeg;base64,${Buffer.from(image.toJPEG(THUMBNAIL_JPEG_QUALITY)).toString("base64")}`;
}

function pngDataUrl(image: PickerImage): string {
  return `data:image/png;base64,${Buffer.from(image.toPNG()).toString("base64")}`;
}

export class ScreenPicker {
  constructor(private readonly deps: ScreenPickerDeps) {}

  async sources(): Promise<DesktopScreenSourcesResult> {
    try {
      await this.requireScreenRecording();
      const [sources, macWindows] = await Promise.all([
        this.deps.getSources({
          types: ["window", "screen"],
          thumbnailSize: PICKER_THUMBNAIL_SIZE,
          fetchWindowIcons: true,
        }),
        this.deps.mac
          ? this.deps.mac.listWindows().catch((caught: unknown) => {
              this.deps.log?.("screen picker window list failed", caught);
              return null;
            })
          : Promise.resolve(null),
      ]);
      const own = new Set(this.deps.ownSourceIds());
      // macOS: in the window list's order (in front first), with each
      // window's app; the list leaves out background helpers' windows.
      const listed = macWindows
        ? new Map(macWindows.map((window, index) => [window.windowId, { ...window, index }]))
        : null;
      const windows: (DesktopScreenSource & { order: number })[] = [];
      const screens: DesktopScreenSource[] = [];
      sources.forEach((source, index) => {
        if (own.has(source.id) || !SOURCE_ID.test(source.id)) return;
        if (source.id.startsWith("screen:")) {
          screens.push({
            id: source.id,
            kind: "screen",
            name: this.screenName(source, screens.length),
            thumbnail: jpegDataUrl(source.thumbnail),
          });
          return;
        }
        if (source.thumbnail.isEmpty()) return;
        const number = listed ? macWindowNumber(source.id) : null;
        const entry = number !== null ? listed?.get(number) : undefined;
        if (listed && !entry) return;
        windows.push({
          id: source.id,
          kind: "window",
          name: source.name,
          ...(entry?.app ? { app: entry.app } : {}),
          thumbnail: jpegDataUrl(source.thumbnail),
          ...(source.appIcon && !source.appIcon.isEmpty()
            ? { appIcon: pngDataUrl(source.appIcon) }
            : {}),
          order: entry ? entry.index : index,
        });
      });
      windows.sort((a, b) => a.order - b.order);
      return {
        ok: true,
        sources: [...windows.map(({ order: _order, ...window }) => window), ...screens],
      };
    } catch (caught) {
      return this.failure(caught, "Couldn't list the windows and screens.");
    }
  }

  async capture(sourceId: unknown): Promise<DesktopAppShotResult> {
    const capturedAt = (this.deps.now?.() ?? new Date()).toISOString();
    try {
      if (typeof sourceId !== "string" || !SOURCE_ID.test(sourceId)) {
        throw new AppShotError("failed", "Pick a window or screen.");
      }
      await this.requireScreenRecording();
      if (this.deps.ownSourceIds().includes(sourceId)) {
        throw new AppShotError("failed", "Pick a window or screen.");
      }
      const mac = this.deps.mac;
      const windowNumber = mac ? macWindowNumber(sourceId) : null;
      if (mac && windowNumber !== null) {
        const window = await mac.capture({ windowId: windowNumber });
        return { ok: true, shot: this.shot(window, capturedAt) };
      }
      return { ok: true, shot: await this.captureSource(sourceId, capturedAt) };
    } catch (caught) {
      return this.failure(caught, "Couldn't take the picture.");
    }
  }

  /**
   * A full-size picture through desktopCapturer. Electron fits every source
   * into one size, keeping its shape: the largest screen's pixels in each
   * direction leave a screen, or a window on it, at its own pixels.
   */
  private async captureSource(sourceId: string, capturedAt: string): Promise<DesktopAppShot> {
    const screen = sourceId.startsWith("screen:");
    const thumbnailSize = { width: 1920, height: 1080 };
    for (const display of this.deps.displays()) {
      thumbnailSize.width = Math.max(
        thumbnailSize.width,
        Math.round(display.size.width * display.scaleFactor),
      );
      thumbnailSize.height = Math.max(
        thumbnailSize.height,
        Math.round(display.size.height * display.scaleFactor),
      );
    }
    const sources = await this.deps.getSources({
      types: [screen ? "screen" : "window"],
      thumbnailSize,
    });
    const source = sources.find((candidate) => candidate.id === sourceId);
    if (!source || source.thumbnail.isEmpty()) {
      throw new AppShotError(
        "no_window",
        screen ? "That screen isn't connected anymore." : "That window has closed.",
      );
    }
    const image = source.thumbnail.toPNG();
    if (image.byteLength === 0) throw new AppShotError("failed", "Couldn't take the picture.");
    this.deps.mac?.playCaptureSound();
    const index = screen ? sources.findIndex((candidate) => candidate.id === sourceId) : 0;
    return {
      image: new Uint8Array(image),
      mimeType: "image/png",
      app: "",
      title: screen ? this.screenName(source, index) : source.name,
      capturedAt,
      platform: this.deps.platform,
    };
  }

  private shot(window: CapturedWindow, capturedAt: string): DesktopAppShot {
    return {
      image: window.image,
      mimeType: "image/png",
      app: window.app,
      ...(window.bundleId ? { bundleId: window.bundleId } : {}),
      title: window.title,
      capturedAt,
      platform: this.deps.platform,
      ...(window.text ? { text: window.text } : {}),
      ...(window.textTruncated ? { textTruncated: true } : {}),
      ...(window.window ? { window: window.window } : {}),
      ...(window.browser ? { browser: window.browser } : {}),
    };
  }

  /** The screen's name as the system gives it, else "Screen 2". */
  private screenName(source: PickerSource, index: number): string {
    const display = this.deps.displays().find((entry) => String(entry.id) === source.display_id);
    const label = display?.label?.trim();
    if (label) return label;
    return source.name && !/^(entire screen|screen \d+)$/iu.test(source.name)
      ? source.name
      : `Screen ${index + 1}`;
  }

  private async requireScreenRecording(): Promise<void> {
    const mac = this.deps.mac;
    if (!mac) return;
    const permissions = await mac.permissions();
    if (!permissions.find((permission) => permission.id === "screenRecording")?.granted) {
      throw new AppShotError(
        "permission",
        "Allow Screen Recording to take screenshots.",
        "screenRecording",
      );
    }
  }

  private failure(caught: unknown, fallback: string): Extract<DesktopAppShotResult, { ok: false }> {
    if (!(caught instanceof AppShotError)) this.deps.log?.("screen picker failed", caught);
    const error = caught instanceof AppShotError ? caught : new AppShotError("failed", fallback);
    return {
      ok: false,
      code: error.code,
      message: error.message,
      ...(error.permission ? { permission: error.permission } : {}),
    };
  }
}
