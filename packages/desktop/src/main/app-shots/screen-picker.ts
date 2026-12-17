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
  /**
   * Takes the app's own windows off the screen while a screen's picture is
   * taken, so the picture shows the screen behind them and not the picker;
   * gives back how to put them back.
   */
  stepAside?: () => Promise<() => void>;
  /** macOS: the permission check, the window list and the app-shot capture. */
  mac?: {
    permissions(): Promise<{ id: string; granted: boolean }[]>;
    listWindows(): Promise<MacListedWindow[]>;
    capture(options: { windowId: number }): Promise<CapturedWindow>;
    playCaptureSound(): void;
  } | null;
  /**
   * macOS: ask for Screen Recording (the system prompt, or its list in
   * System Settings once asked); call `changed()` when the answer changes.
   */
  requestPermission?: () => Promise<void>;
  now?: () => Date;
  log?: (message: string, error?: unknown) => void;
}

/** The size of the pictures in the list: room for two columns of a dialog at twice the pixels. */
export const PICKER_THUMBNAIL_SIZE = { width: 480, height: 300 } as const;
const THUMBNAIL_JPEG_QUALITY = 78;
const SOURCE_ID = /^(window|screen):[0-9A-Za-z_-]+(?::[0-9A-Za-z_-]+)?$/u;

/** "screen" or "window" for a log line, never the id the caller sent. */
function sourceKind(sourceId: unknown): string {
  return typeof sourceId === "string" && SOURCE_ID.test(sourceId)
    ? (sourceId.split(":")[0] ?? "source")
    : "an unknown source";
}

/** The window number in a macOS window's media source id (`window:<number>:0`). */
export function macWindowNumber(sourceId: string): number | null {
  const match = /^window:(\d+):/u.exec(sourceId);
  const value = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** The picture as a JPEG data URL, or null when the system gave none. */
function jpegDataUrl(image: PickerImage): string | null {
  if (image.isEmpty()) return null;
  const bytes = image.toJPEG(THUMBNAIL_JPEG_QUALITY);
  return bytes.byteLength > 0
    ? `data:image/jpeg;base64,${Buffer.from(bytes).toString("base64")}`
    : null;
}

function pngDataUrl(image: PickerImage): string {
  return `data:image/png;base64,${Buffer.from(image.toPNG()).toString("base64")}`;
}

/** What stepping aside needs of Electron's `BrowserWindow`. */
export interface SteppingWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  getOpacity(): number;
  setOpacity(opacity: number): void;
  hide(): void;
  show(): void;
}

/** Long enough for the system to draw the screen without the windows. */
export const STEP_ASIDE_SETTLE_MS = 150;

/**
 * Takes the app's visible windows off the screen and gives back how to put
 * them back. On macOS and Windows they turn see-through, which keeps their
 * place and focus; Linux can't do that, so there they hide and come back.
 */
export async function stepAside(
  windows: readonly SteppingWindow[],
  platform: DesktopPlatform,
  settleMs = STEP_ASIDE_SETTLE_MS,
): Promise<() => void> {
  const shown = windows
    .filter((window) => !window.isDestroyed() && window.isVisible())
    .map((window) => ({ window, opacity: window.getOpacity() }));
  if (shown.length === 0) return () => undefined;
  const seeThrough = platform !== "linux";
  for (const { window } of shown) {
    if (seeThrough) window.setOpacity(0);
    else window.hide();
  }
  await new Promise((resolve) => setTimeout(resolve, settleMs));
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    for (const { window, opacity } of shown) {
      if (window.isDestroyed()) continue;
      if (seeThrough) window.setOpacity(opacity);
      else window.show();
    }
  };
}

export class ScreenPicker {
  private readonly listeners = new Set<() => void>();

  constructor(private readonly deps: ScreenPickerDeps) {}

  /** Ask for Screen Recording where the system needs it; nothing elsewhere. */
  async requestPermission(): Promise<void> {
    await this.deps.requestPermission?.();
  }

  /** Screen Recording was allowed or taken away, so the lists can load again. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Tell the listeners the permissions changed. */
  changed(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (caught) {
        this.deps.log?.("screen picker change listener failed", caught);
      }
    }
  }

  /** Both kinds, or only the one `kind` names. */
  async sources(kind?: DesktopScreenSource["kind"]): Promise<DesktopScreenSourcesResult> {
    try {
      await this.requireScreenRecording();
      const wantWindows = kind !== "screen";
      const [sources, macWindows] = await Promise.all([
        this.deps.getSources({
          types: kind ? [kind] : ["window", "screen"],
          thumbnailSize: PICKER_THUMBNAIL_SIZE,
          ...(wantWindows ? { fetchWindowIcons: true } : {}),
        }),
        this.deps.mac && wantWindows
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
      const kept = sources.filter((source) => {
        if (own.has(source.id) || !SOURCE_ID.test(source.id)) return false;
        if (source.id.startsWith("screen:") || !listed) return true;
        const number = macWindowNumber(source.id);
        return number !== null && listed.has(number);
      });
      const pictures = new Map(kept.map((source) => [source.id, jpegDataUrl(source.thumbnail)]));
      // The system now and then gives an empty picture of a screen, or of a
      // window macOS lists as on screen, mostly just after the app starts:
      // ask once more for those. Elsewhere a window without a picture is
      // minimized, and is left out below.
      const missing = kept.filter(
        (source) =>
          pictures.get(source.id) === null && (source.id.startsWith("screen:") || listed !== null),
      );
      if (missing.length > 0) {
        const types = (["window", "screen"] as const).filter((type) =>
          missing.some((source) => source.id.startsWith(`${type}:`)),
        );
        const again = await this.deps
          .getSources({ types: [...types], thumbnailSize: PICKER_THUMBNAIL_SIZE })
          .catch((caught: unknown) => {
            this.deps.log?.("screen picker pictures failed", caught);
            return [];
          });
        for (const source of again) {
          if (pictures.get(source.id) === null) {
            pictures.set(source.id, jpegDataUrl(source.thumbnail));
          }
        }
      }
      const windows: (DesktopScreenSource & { order: number })[] = [];
      const screens: DesktopScreenSource[] = [];
      kept.forEach((source, index) => {
        const thumbnail = pictures.get(source.id) ?? null;
        if (source.id.startsWith("screen:")) {
          screens.push({
            id: source.id,
            kind: "screen",
            name: this.screenName(source, screens.length),
            ...(thumbnail ? { thumbnail } : {}),
          });
          return;
        }
        if (!thumbnail && !listed) return;
        const number = listed ? macWindowNumber(source.id) : null;
        const entry = number !== null ? listed?.get(number) : undefined;
        windows.push({
          id: source.id,
          kind: "window",
          name: source.name,
          ...(entry?.app ? { app: entry.app } : {}),
          ...(thumbnail ? { thumbnail } : {}),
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
    const started = Date.now();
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
      // Every failed picture is logged, the expected ones too, so a pick
      // that added nothing can be traced afterwards.
      if (caught instanceof AppShotError) {
        this.deps.log?.(
          `screen picker capture failed: ${caught.code} for ${sourceKind(sourceId)} after ${
            Date.now() - started
          } ms`,
          caught.message,
        );
      }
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
    // The system now and then gives no picture, or an empty one, while it is
    // busy with the picker's own list: ask once more before saying the
    // source has gone.
    let sources: PickerSource[] = [];
    let source: PickerSource | undefined;
    for (let attempt = 0; attempt < 2 && !source; attempt += 1) {
      if (attempt > 0) this.deps.log?.("screen picker capture got no picture, asking again");
      sources = await this.pictures(screen, thumbnailSize);
      source = sources.find(
        (candidate) => candidate.id === sourceId && !candidate.thumbnail.isEmpty(),
      );
    }
    if (!source) {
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

  /**
   * Full-size pictures of every screen, or every window. A screen's picture
   * would show the app's own window, with the picker and its small pictures
   * in it: the app steps aside for it.
   */
  private async pictures(
    screen: boolean,
    thumbnailSize: { width: number; height: number },
  ): Promise<PickerSource[]> {
    const restore = screen && this.deps.stepAside ? await this.deps.stepAside() : null;
    try {
      return await this.deps.getSources({ types: [screen ? "screen" : "window"], thumbnailSize });
    } finally {
      restore?.();
    }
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
