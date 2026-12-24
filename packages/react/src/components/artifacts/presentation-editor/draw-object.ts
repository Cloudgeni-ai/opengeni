import type {
  PresentationChart,
  PresentationGroup,
  PresentationImage,
  PresentationPosition,
  PresentationShape,
  PresentationTable,
} from "@opengeni/artifact-tool/reference";
import type { OpenGeniText } from "../../../messages/runtime";
import { applyFillAndLine, drawText, resolveRadius, roundedRect } from "./draw-basics";
import { drawChart } from "./draw-chart";
import { drawTable } from "./draw-table";
import { type DisplayObject, displayObjectFromElement, intersects, objectBounds } from "./objects";

export type CanvasImageEntry = {
  image: HTMLImageElement;
  ready: boolean;
};

export function drawObject(
  t: OpenGeniText,
  context: CanvasRenderingContext2D,
  entry: DisplayObject,
  position: PresentationPosition,
  imageCache: Map<string, CanvasImageEntry>,
  requestRepaint: () => void,
  renderRegion: PresentationPosition,
  pixelScale: number,
  usedImageSources: Set<string>,
): void {
  switch (entry.kind) {
    case "shape":
      drawShape(t, context, entry.object as PresentationShape, position);
      return;
    case "chart":
      drawChart(t, context, entry.object as PresentationChart, position);
      return;
    case "image": {
      const source = drawImage(
        t,
        context,
        entry.object as PresentationImage,
        position,
        imageCache,
        requestRepaint,
      );
      if (source) usedImageSources.add(source);
      return;
    }
    case "table":
      drawTable(t, context, entry.object as PresentationTable, position, renderRegion, pixelScale);
      return;
    case "group":
      drawGroup(
        t,
        context,
        entry.object as PresentationGroup,
        position,
        imageCache,
        requestRepaint,
        renderRegion,
        pixelScale,
        usedImageSources,
      );
  }
}

function drawGroup(
  t: OpenGeniText,
  context: CanvasRenderingContext2D,
  group: PresentationGroup,
  position: PresentationPosition,
  imageCache: Map<string, CanvasImageEntry>,
  requestRepaint: () => void,
  renderRegion: PresentationPosition,
  pixelScale: number,
  usedImageSources: Set<string>,
): void {
  const scaleX = position.width / group.childExtent.width;
  const scaleY = position.height / group.childExtent.height;
  const translatedX = position.left - group.childOffset.left * scaleX;
  const translatedY = position.top - group.childOffset.top * scaleY;
  const centerX = position.left + position.width / 2;
  const centerY = position.top + position.height / 2;
  context.save();
  context.translate(centerX, centerY);
  context.rotate((group.rotation * Math.PI) / 180);
  context.scale(group.flipHorizontal ? -1 : 1, group.flipVertical ? -1 : 1);
  context.translate(-centerX, -centerY);
  context.translate(translatedX, translatedY);
  context.scale(scaleX, scaleY);
  const childRenderRegion = inverseGroupRegion(group, position, renderRegion);
  for (const child of group.children) {
    const entry = displayObjectFromElement(child);
    if (!intersects(objectBounds(entry), childRenderRegion)) continue;
    drawObject(
      t,
      context,
      entry,
      child.position,
      imageCache,
      requestRepaint,
      childRenderRegion,
      pixelScale * Math.min(Math.abs(scaleX), Math.abs(scaleY)),
      usedImageSources,
    );
  }
  context.restore();
}

function inverseGroupRegion(
  group: PresentationGroup,
  position: PresentationPosition,
  region: PresentationPosition,
): PresentationPosition {
  const scaleX = position.width / group.childExtent.width;
  const scaleY = position.height / group.childExtent.height;
  const translatedX = position.left - group.childOffset.left * scaleX;
  const translatedY = position.top - group.childOffset.top * scaleY;
  const centerX = position.left + position.width / 2;
  const centerY = position.top + position.height / 2;
  const radians = (-group.rotation * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const points = [
    [region.left, region.top],
    [region.left + region.width, region.top],
    [region.left, region.top + region.height],
    [region.left + region.width, region.top + region.height],
  ].map(([x = 0, y = 0]) => {
    const dx = x - centerX;
    const dy = y - centerY;
    const rotatedX = dx * cos - dy * sin;
    const rotatedY = dx * sin + dy * cos;
    const unflippedX = rotatedX * (group.flipHorizontal ? -1 : 1) + centerX;
    const unflippedY = rotatedY * (group.flipVertical ? -1 : 1) + centerY;
    return {
      x: (unflippedX - translatedX) / scaleX,
      y: (unflippedY - translatedY) / scaleY,
    };
  });
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const left = Math.min(...xs);
  const right = Math.max(...xs);
  const top = Math.min(...ys);
  const bottom = Math.max(...ys);
  return { left, top, width: right - left, height: bottom - top };
}

function drawShape(
  t: OpenGeniText,
  context: CanvasRenderingContext2D,
  shape: PresentationShape,
  position: PresentationPosition,
): void {
  context.save();
  context.translate(position.left + position.width / 2, position.top + position.height / 2);
  context.rotate((shape.rotation * Math.PI) / 180);
  const x = -position.width / 2;
  const y = -position.height / 2;
  context.beginPath();
  switch (shape.geometry) {
    case "ellipse":
      context.ellipse(0, 0, position.width / 2, position.height / 2, 0, 0, Math.PI * 2);
      break;
    case "triangle":
      context.moveTo(0, y);
      context.lineTo(x + position.width, y + position.height);
      context.lineTo(x, y + position.height);
      context.closePath();
      break;
    case "rightArrow": {
      const body = position.width * 0.65;
      context.moveTo(x, y + position.height * 0.25);
      context.lineTo(x + body, y + position.height * 0.25);
      context.lineTo(x + body, y);
      context.lineTo(x + position.width, 0);
      context.lineTo(x + body, y + position.height);
      context.lineTo(x + body, y + position.height * 0.75);
      context.lineTo(x, y + position.height * 0.75);
      context.closePath();
      break;
    }
    case "line":
      context.moveTo(x, y);
      context.lineTo(x + position.width, y + position.height);
      break;
    case "roundRect":
      roundedRect(
        context,
        x,
        y,
        position.width,
        position.height,
        resolveRadius(shape.borderRadius, position),
      );
      break;
    default:
      context.rect(x, y, position.width, position.height);
  }
  applyFillAndLine(context, shape.fill, shape.line, shape.geometry === "line");
  const text = shape.text.toString();
  if (text)
    drawText(t, context, text, shape.text.style, {
      left: x,
      top: y,
      width: position.width,
      height: position.height,
    });
  context.restore();
}

function drawImage(
  t: OpenGeniText,
  context: CanvasRenderingContext2D,
  image: PresentationImage,
  position: PresentationPosition,
  imageCache: Map<string, CanvasImageEntry>,
  requestRepaint: () => void,
): string | undefined {
  context.save();
  applyImageTransform(context, image, position);
  imageClipPath(context, image, position);
  context.clip();
  context.fillStyle = "#f1f5f9";
  context.fillRect(position.left, position.top, position.width, position.height);
  const source = imageSourceForCanvas(image);
  if (source && typeof Image !== "undefined") {
    let cached = imageCache.get(source);
    if (!cached) {
      const element = new Image();
      cached = { image: element, ready: false };
      imageCache.set(source, cached);
      element.onload = () => {
        const current = imageCache.get(source);
        if (!current || current.image !== element) return;
        current.ready = true;
        requestRepaint();
      };
      element.onerror = () => {
        const current = imageCache.get(source);
        if (current?.image === element) current.ready = false;
      };
      element.src = source;
    }
    if (cached.ready && cached.image.naturalWidth > 0 && cached.image.naturalHeight > 0) {
      drawFittedImage(context, cached.image, image, position);
      context.restore();
      return source;
    }
  }
  context.strokeStyle = "#94a3b8";
  context.lineWidth = 1;
  context.setLineDash([8, 6]);
  imageClipPath(context, image, position);
  context.stroke();
  context.setLineDash([]);
  drawText(
    t,
    context,
    image.alt || image.prompt || t("artifacts.presentationEditor.image"),
    { fontSize: 14, color: "slate-600" },
    {
      left: position.left + 12,
      top: position.top + 12,
      width: Math.max(1, position.width - 24),
      height: Math.max(1, position.height - 24),
    },
  );
  context.restore();
  return source;
}

function imageSourceForCanvas(image: PresentationImage): string | undefined {
  try {
    return image.sourceForSvg();
  } catch {
    return undefined;
  }
}

function applyImageTransform(
  context: CanvasRenderingContext2D,
  image: PresentationImage,
  position: PresentationPosition,
): void {
  const centerX = position.left + position.width / 2;
  const centerY = position.top + position.height / 2;
  context.translate(centerX, centerY);
  context.rotate((image.rotation * Math.PI) / 180);
  context.scale(image.flipHorizontal ? -1 : 1, image.flipVertical ? -1 : 1);
  context.translate(-centerX, -centerY);
}

function imageClipPath(
  context: CanvasRenderingContext2D,
  image: PresentationImage,
  position: PresentationPosition,
): void {
  context.beginPath();
  if (image.geometry === "ellipse") {
    context.ellipse(
      position.left + position.width / 2,
      position.top + position.height / 2,
      position.width / 2,
      position.height / 2,
      0,
      0,
      Math.PI * 2,
    );
  } else if (image.geometry === "roundRect") {
    roundedRect(
      context,
      position.left,
      position.top,
      position.width,
      position.height,
      resolveRadius(image.borderRadius, position),
    );
  } else {
    context.rect(position.left, position.top, position.width, position.height);
  }
  context.closePath();
}

function drawFittedImage(
  context: CanvasRenderingContext2D,
  source: HTMLImageElement,
  image: PresentationImage,
  position: PresentationPosition,
): void {
  const crop = image.crop ?? { left: 0, top: 0, right: 0, bottom: 0 };
  const sourceX = source.naturalWidth * crop.left;
  const sourceY = source.naturalHeight * crop.top;
  const sourceWidth = source.naturalWidth * (1 - crop.left - crop.right);
  const sourceHeight = source.naturalHeight * (1 - crop.top - crop.bottom);
  if (sourceWidth <= 0 || sourceHeight <= 0) return;
  const scale =
    image.fit === "cover"
      ? Math.max(position.width / sourceWidth, position.height / sourceHeight)
      : Math.min(position.width / sourceWidth, position.height / sourceHeight);
  const width = sourceWidth * scale;
  const height = sourceHeight * scale;
  const left = position.left + (position.width - width) / 2;
  const top = position.top + (position.height - height) / 2;
  context.drawImage(source, sourceX, sourceY, sourceWidth, sourceHeight, left, top, width, height);
}
