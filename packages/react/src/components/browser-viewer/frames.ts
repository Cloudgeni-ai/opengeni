import type { BrowserSession, BrowserTarget } from "@opengeni/sdk/interaction";
import type { BrowserFrameInputFence } from "../../hooks/use-browser-session";
import type { BrowserFrame } from "./address-bar";
import type { BrowserViewportFrame } from "./types";

export function paintCanvas(
  canvas: HTMLCanvasElement,
  image: CanvasImageSource,
  width: number,
  height: number,
): void {
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("Browser canvas is unavailable.");
  context.drawImage(image, 0, 0, width, height);
}

export function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("Browser frame image could not be decoded."));
    image.src = url;
  });
}

export function browserPoint(
  canvas: HTMLCanvasElement | null,
  frame: BrowserViewportFrame | null,
  clientX: number,
  clientY: number,
): { x: number; y: number } | null {
  if (!canvas || !frame) return null;
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const pixelX = ((clientX - rect.left) / rect.width) * frame.width;
  const pixelY = ((clientY - rect.top) / rect.height) * frame.height;
  return {
    x: Math.max(0, pixelX / frame.deviceScaleFactor),
    y: Math.max(0, pixelY / frame.deviceScaleFactor),
  };
}

export function frameMatchesSelectedTarget(
  frame: BrowserFrame | null,
  session: BrowserSession | null,
  target: BrowserTarget | null,
): frame is BrowserFrame {
  // The stream hook already validates the frame against the authenticated
  // attachment's controller generation. The separately-polled BrowserSession
  // can briefly carry the previous generation while an attachment is issued;
  // comparing against it here discarded valid frames and left the viewer on
  // "Connecting" indefinitely. Likewise the picture shows a newly loaded page
  // before the polled tab does; the picture is the truth of what is on screen,
  // and input against it is fenced by its own document generation.
  return Boolean(
    frame &&
    session &&
    target &&
    frame.browserSessionId === session.id &&
    frame.targetId === target.id &&
    frame.targetGeneration === target.targetGeneration,
  );
}

export function sameFrameFence(
  left: BrowserFrameInputFence,
  right: BrowserFrameInputFence,
): boolean {
  return sameBrowserDocument(left, right) && left.frameId === right.frameId;
}

/** The same tab of the same controller, whichever document it shows. */
export function sameBrowserTarget(
  left: BrowserFrameInputFence,
  right: BrowserFrameInputFence,
): boolean {
  return (
    left.browserSessionId === right.browserSessionId &&
    left.controllerGeneration === right.controllerGeneration &&
    left.targetId === right.targetId &&
    left.targetGeneration === right.targetGeneration
  );
}

export function sameBrowserDocument(
  left: BrowserFrameInputFence,
  right: BrowserFrameInputFence,
): boolean {
  return (
    left.browserSessionId === right.browserSessionId &&
    left.controllerGeneration === right.controllerGeneration &&
    left.targetId === right.targetId &&
    left.targetGeneration === right.targetGeneration &&
    left.documentGeneration === right.documentGeneration
  );
}

export function sameOptionalBrowserFrame(
  left: BrowserViewportFrame | null,
  right: BrowserViewportFrame | null,
): boolean {
  return left === null || right === null ? left === right : sameFrameFence(left, right);
}
