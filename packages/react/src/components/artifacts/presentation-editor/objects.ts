import type {
  PresentationElement,
  PresentationGroup,
  PresentationGroupChild,
  PresentationImage,
  PresentationPosition,
  PresentationShape,
  Slide,
} from "@opengeni/artifact-tool/reference";
import type { DragState } from "./editor-core";
import type { PresentationObject, PresentationObjectKind } from "./types";

const SPATIAL_TILE = 256;

const MAX_SPATIAL_BUCKETS_PER_OBJECT = 1_024;

export const MAX_EDITOR_GEOMETRY = 1_000_000;

export type DisplayObject = {
  id: string;
  kind: PresentationObjectKind;
  object: PresentationObject;
  readOnly: boolean;
};

type SpatialIndex = {
  objects: DisplayObject[];
  bounds: PresentationPosition[];
  buckets: Map<string, number[]>;
  overflowObjects: number[];
};

export function listSlideObjects(slide: Slide): DisplayObject[] {
  return slide.elements.map(displayObjectFromElement);
}

export function displayObjectFromElement(
  object: PresentationElement | PresentationGroupChild,
): DisplayObject {
  const readOnly =
    (object as PresentationElement & { __projectionReadOnly?: boolean }).__projectionReadOnly ===
    true;
  if ("geometry" in object && "text" in object)
    return { id: object.id, kind: "shape", object, readOnly };
  if ("series" in object) return { id: object.id, kind: "chart", object, readOnly };
  if ("sourceForSvg" in object) return { id: object.id, kind: "image", object, readOnly };
  if ("rows" in object) return { id: object.id, kind: "table", object, readOnly };
  return { id: object.id, kind: "group", object, readOnly };
}

export function buildSpatialIndex(
  objects: DisplayObject[],
  slideSize: { width: number; height: number },
): SpatialIndex {
  const buckets = new Map<string, number[]>();
  const overflowObjects: number[] = [];
  const bounds = objects.map(objectBounds);
  const maxX = Math.max(0, Math.ceil(slideSize.width / SPATIAL_TILE) - 1);
  const maxY = Math.max(0, Math.ceil(slideSize.height / SPATIAL_TILE) - 1);
  for (const [index, entry] of objects.entries()) {
    const objectBound = bounds[index] ?? entry.object.position;
    if (!intersects(objectBound, { left: 0, top: 0, ...slideSize })) continue;
    const left = Math.max(0, Math.floor(objectBound.left / SPATIAL_TILE));
    const top = Math.max(0, Math.floor(objectBound.top / SPATIAL_TILE));
    const right = Math.min(maxX, Math.floor((objectBound.left + objectBound.width) / SPATIAL_TILE));
    const bottom = Math.min(
      maxY,
      Math.floor((objectBound.top + objectBound.height) / SPATIAL_TILE),
    );
    const bucketCount = (right - left + 1) * (bottom - top + 1);
    if (!Number.isSafeInteger(bucketCount) || bucketCount > MAX_SPATIAL_BUCKETS_PER_OBJECT) {
      overflowObjects.push(index);
      continue;
    }
    for (let y = top; y <= bottom; y += 1) {
      for (let x = left; x <= right; x += 1) {
        const key = `${x}:${y}`;
        const bucket = buckets.get(key);
        if (bucket) bucket.push(index);
        else buckets.set(key, [index]);
      }
    }
  }
  return { objects, bounds, buckets, overflowObjects };
}

export function querySpatialIndex(index: SpatialIndex, viewport: PresentationPosition): number[] {
  const seen = new Set<number>(index.overflowObjects);
  const left = Math.floor(viewport.left / SPATIAL_TILE);
  const top = Math.floor(viewport.top / SPATIAL_TILE);
  const right = Math.floor((viewport.left + viewport.width) / SPATIAL_TILE);
  const bottom = Math.floor((viewport.top + viewport.height) / SPATIAL_TILE);
  for (let y = top; y <= bottom; y += 1) {
    for (let x = left; x <= right; x += 1) {
      for (const objectIndex of index.buckets.get(`${x}:${y}`) ?? []) {
        if (intersects(index.bounds[objectIndex], viewport)) seen.add(objectIndex);
      }
    }
  }
  return [...seen]
    .filter((objectIndex) => {
      return !!index.objects[objectIndex] && intersects(index.bounds[objectIndex], viewport);
    })
    .sort((a, b) => a - b);
}

export function hitTest(index: SpatialIndex, x: number, y: number): DisplayObject | null {
  const candidates = querySpatialIndex(index, { left: x, top: y, width: 0, height: 0 });
  for (let candidateIndex = candidates.length - 1; candidateIndex >= 0; candidateIndex -= 1) {
    const entry = index.objects[candidates[candidateIndex] ?? -1];
    if (entry && objectContainsPoint(entry, x, y)) return entry;
  }
  return null;
}

function objectContainsPoint(entry: DisplayObject, x: number, y: number): boolean {
  const position = entry.object.position;
  const rotation = objectRotation(entry);
  if (rotation === 0) {
    return (
      x >= position.left &&
      x <= position.left + position.width &&
      y >= position.top &&
      y <= position.top + position.height
    );
  }
  const centerX = position.left + position.width / 2;
  const centerY = position.top + position.height / 2;
  const radians = (-rotation * Math.PI) / 180;
  const dx = x - centerX;
  const dy = y - centerY;
  const localX = dx * Math.cos(radians) - dy * Math.sin(radians) + centerX;
  const localY = dx * Math.sin(radians) + dy * Math.cos(radians) + centerY;
  return (
    localX >= position.left &&
    localX <= position.left + position.width &&
    localY >= position.top &&
    localY <= position.top + position.height
  );
}

export function objectBounds(entry: DisplayObject): PresentationPosition {
  const position = entry.object.position;
  const rotation = objectRotation(entry);
  if (rotation === 0) return position;
  const radians = (rotation * Math.PI) / 180;
  const width =
    Math.abs(position.width * Math.cos(radians)) + Math.abs(position.height * Math.sin(radians));
  const height =
    Math.abs(position.width * Math.sin(radians)) + Math.abs(position.height * Math.cos(radians));
  return {
    left: position.left + (position.width - width) / 2,
    top: position.top + (position.height - height) / 2,
    width,
    height,
  };
}

export function objectRotation(entry: DisplayObject): number {
  if (entry.kind === "shape") return finite((entry.object as PresentationShape).rotation, 0);
  if (entry.kind === "image") return finite((entry.object as PresentationImage).rotation, 0);
  if (entry.kind === "group") return finite((entry.object as PresentationGroup).rotation, 0);
  return 0;
}

export function normalizeEditorPosition(position: PresentationPosition): PresentationPosition {
  return {
    left: clampGeometry(finite(position.left, 0)),
    top: clampGeometry(finite(position.top, 0)),
    width: Math.min(MAX_EDITOR_GEOMETRY, Math.max(8, finite(position.width, 8))),
    height: Math.min(MAX_EDITOR_GEOMETRY, Math.max(8, finite(position.height, 8))),
  };
}

function clampGeometry(value: number): number {
  return Math.max(-MAX_EDITOR_GEOMETRY, Math.min(MAX_EDITOR_GEOMETRY, value));
}

export function positionFromDrag(
  drag: DragState,
  point: { x: number; y: number },
): PresentationPosition {
  const dx = point.x - drag.start.x;
  const dy = point.y - drag.start.y;
  const radians = (-drag.rotation * Math.PI) / 180;
  const resizeDx = dx * Math.cos(radians) - dy * Math.sin(radians);
  const resizeDy = dx * Math.sin(radians) + dy * Math.cos(radians);
  return normalizeEditorPosition(
    drag.mode === "move"
      ? {
          ...drag.before,
          left: drag.before.left + dx,
          top: drag.before.top + dy,
        }
      : {
          ...drag.before,
          width: Math.max(8, drag.before.width + resizeDx),
          height: Math.max(8, drag.before.height + resizeDy),
        },
  );
}

export function selectionTransform(
  entry: DisplayObject,
  position: PresentationPosition,
): string | undefined {
  const rotation = objectRotation(entry);
  if (rotation === 0) return undefined;
  const centerX = position.left + position.width / 2;
  const centerY = position.top + position.height / 2;
  return `rotate(${rotation} ${centerX} ${centerY})`;
}

export function intersects(a: PresentationPosition | undefined, b: PresentationPosition): boolean {
  return (
    !!a &&
    a.left <= b.left + b.width &&
    a.left + a.width >= b.left &&
    a.top <= b.top + b.height &&
    a.top + a.height >= b.top
  );
}

export function finite(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}
