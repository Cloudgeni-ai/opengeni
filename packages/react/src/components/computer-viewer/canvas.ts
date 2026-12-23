import type { ComputerFrame } from "@opengeni/sdk/interaction";
import type { KeyboardEvent } from "react";

export function paintCanvas(
  canvas: HTMLCanvasElement,
  image: CanvasImageSource,
  width: number,
  height: number,
): void {
  const dimensionsChanged = canvas.width !== width || canvas.height !== height;
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("Desktop canvas is unavailable.");
  context.drawImage(image, 0, 0, width, height);
  if (dimensionsChanged) fitComputerCanvas(canvas);
}

export function fitComputerCanvas(canvas: HTMLCanvasElement): void {
  const viewport = canvas.parentElement;
  if (!viewport || canvas.width <= 0 || canvas.height <= 0) return;
  const scale = Math.min(
    viewport.clientWidth / canvas.width,
    viewport.clientHeight / canvas.height,
  );
  // Hidden docks retain their previous fit until their content box is visible.
  if (!Number.isFinite(scale) || scale <= 0) return;
  canvas.style.width = `${canvas.width * scale}px`;
  canvas.style.height = `${canvas.height * scale}px`;
}

export function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("Desktop frame image could not be decoded."));
    image.src = url;
  });
}

export function computerPoint(
  canvas: HTMLCanvasElement | null,
  frame: ComputerFrame,
  clientX: number,
  clientY: number,
): { x: number; y: number } | null {
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  return {
    x: Math.max(0, Math.min(frame.width - 1, ((clientX - rect.left) / rect.width) * frame.width)),
    y: Math.max(0, Math.min(frame.height - 1, ((clientY - rect.top) / rect.height) * frame.height)),
  };
}

export function computerKey(
  event: Pick<
    KeyboardEvent<HTMLTextAreaElement>,
    "altKey" | "ctrlKey" | "key" | "metaKey" | "shiftKey"
  >,
): string | null {
  if (["Alt", "AltGraph", "Control", "Meta", "Shift"].includes(event.key)) return null;
  const special = new Set([
    "Enter",
    "Tab",
    "Escape",
    "Backspace",
    "Delete",
    "ArrowUp",
    "ArrowDown",
    "ArrowLeft",
    "ArrowRight",
    "Home",
    "End",
    "PageUp",
    "PageDown",
  ]);
  const modified = event.altKey || event.ctrlKey || event.metaKey;
  if (!modified && !special.has(event.key)) return null;
  const parts: string[] = [];
  if (event.ctrlKey) parts.push("Control");
  if (event.altKey) parts.push("Alt");
  if (event.metaKey) parts.push("Meta");
  if (event.shiftKey) parts.push("Shift");
  parts.push(event.key === " " ? "Space" : event.key);
  return parts.join("+");
}
