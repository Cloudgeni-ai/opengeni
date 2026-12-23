import type { PresentationPosition, Slide } from "@opengeni/artifact-tool/reference";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { type OpenGeniText, useOpenGeniText } from "../../../messages/runtime";
import { resolveColor } from "./draw-basics";
import { type CanvasImageEntry, drawObject } from "./draw-object";
import type { DraftPosition } from "./editor-core";
import { type DisplayObject, listSlideObjects } from "./objects";

export const CANVAS_OVERSCAN_PX = 96;

const MAX_CANVAS_EDGE = 8_192;

const MAX_CANVAS_PIXELS = 16_000_000;

export function SlideThumbnail({
  slide,
  width,
  height,
  paintRevision,
}: {
  slide: Slide;
  width: number;
  height: number;
  paintRevision: string;
}) {
  const t = useOpenGeniText();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imageCacheRef = useRef(new Map<string, CanvasImageEntry>());
  const [paintEpoch, setPaintEpoch] = useState(0);
  useLayoutEffect(() => {
    const imageCache = imageCacheRef.current;
    return () => disposeCanvasImageCache(imageCache);
  }, []);
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    const displayWidth = 112;
    const scale = displayWidth / width;
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.fillStyle = resolveColor(slide.background.fill);
    context.fillRect(0, 0, width, height);
    const objects = listSlideObjects(slide);
    const usedImageSources = new Set<string>();
    for (const entry of objects) {
      drawObject(
        t,
        context,
        entry,
        entry.object.position,
        imageCacheRef.current,
        () => setPaintEpoch((value) => value + 1),
        { left: 0, top: 0, width, height },
        scale,
        usedImageSources,
      );
    }
    disposeUnusedCanvasImages(imageCacheRef.current, usedImageSources);
  }, [height, paintEpoch, paintRevision, slide, width, t]);
  return <canvas ref={canvasRef} aria-hidden className="block size-full" />;
}

/**
 * One whole slide painted at `width` CSS pixels, at the screen's pixel
 * density, with the editor's own painter (the slide viewer's page).
 */
export function PresentationSlideCanvas({
  slide,
  slideSize,
  width,
}: {
  slide: Slide;
  slideSize: Readonly<{ width: number; height: number }>;
  width: number;
}) {
  const t = useOpenGeniText();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imageCacheRef = useRef(new Map<string, CanvasImageEntry>());
  const [paintEpoch, setPaintEpoch] = useState(0);
  const objects = useMemo(() => listSlideObjects(slide), [slide]);
  useLayoutEffect(() => {
    const imageCache = imageCacheRef.current;
    return () => disposeCanvasImageCache(imageCache);
  }, []);
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    paintSlideCanvas(t, {
      canvas,
      slide,
      slideSize: { width: slideSize.width, height: slideSize.height },
      zoom: width / Math.max(1, slideSize.width),
      objects,
      objectIndexes: objects.map((_, index) => index),
      renderRegion: { left: 0, top: 0, width: slideSize.width, height: slideSize.height },
      draftPosition: null,
      imageCache: imageCacheRef.current,
      requestRepaint: () => setPaintEpoch((value) => value + 1),
    });
  }, [objects, paintEpoch, slide, slideSize.height, slideSize.width, t, width]);
  return <canvas ref={canvasRef} aria-hidden className="block size-full" />;
}

export function paintSlideCanvas(
  t: OpenGeniText,
  options: {
    canvas: HTMLCanvasElement;
    slide: Slide;
    slideSize: { width: number; height: number };
    zoom: number;
    objects: DisplayObject[];
    objectIndexes: number[];
    renderRegion: PresentationPosition;
    draftPosition: DraftPosition | null;
    imageCache: Map<string, CanvasImageEntry>;
    requestRepaint: () => void;
  },
): void {
  const { canvas, slide, slideSize, zoom } = options;
  const context = canvas.getContext("2d");
  if (!context) return;
  const cssWidth = slideSize.width * zoom;
  const cssHeight = slideSize.height * zoom;
  const ratio = Math.max(
    0.0001,
    Math.min(
      2,
      Math.max(1, globalThis.devicePixelRatio || 1),
      MAX_CANVAS_EDGE / Math.max(1, cssWidth),
      MAX_CANVAS_EDGE / Math.max(1, cssHeight),
      Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, cssWidth * cssHeight)),
    ),
  );
  const pixelWidth = Math.max(1, Math.round(slideSize.width * zoom * ratio));
  const pixelHeight = Math.max(1, Math.round(slideSize.height * zoom * ratio));
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  context.setTransform(zoom * ratio, 0, 0, zoom * ratio, 0, 0);
  context.clearRect(0, 0, slideSize.width, slideSize.height);
  context.fillStyle = resolveColor(slide.background.fill);
  context.fillRect(0, 0, slideSize.width, slideSize.height);
  const usedImageSources = new Set<string>();
  for (const index of options.objectIndexes) {
    const entry = options.objects[index];
    if (!entry) continue;
    const position =
      entry.id === options.draftPosition?.objectId
        ? options.draftPosition.position
        : entry.object.position;
    drawObject(
      t,
      context,
      entry,
      position,
      options.imageCache,
      options.requestRepaint,
      options.renderRegion,
      zoom * ratio,
      usedImageSources,
    );
  }
  disposeUnusedCanvasImages(options.imageCache, usedImageSources);
}

export function disposeCanvasImageCache(cache: Map<string, CanvasImageEntry>): void {
  for (const entry of cache.values()) disposeCanvasImageEntry(entry);
  cache.clear();
}

function disposeUnusedCanvasImages(
  cache: Map<string, CanvasImageEntry>,
  usedSources: ReadonlySet<string>,
): void {
  for (const [source, entry] of cache) {
    if (usedSources.has(source)) continue;
    disposeCanvasImageEntry(entry);
    cache.delete(source);
  }
}

function disposeCanvasImageEntry(entry: CanvasImageEntry): void {
  entry.image.onload = null;
  entry.image.onerror = null;
  entry.image.removeAttribute("src");
}
