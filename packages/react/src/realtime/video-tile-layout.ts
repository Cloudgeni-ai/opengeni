/**
 * Where a call's live self-view tile sits: in one of the four corners of the
 * area it floats over, and after a drag, the corner nearest to where it was
 * let go. Shared by the web and React Native tiles.
 */

export type VideoTileCorner = "top-left" | "top-right" | "bottom-left" | "bottom-right";

export type VideoTileArea = { x: number; y: number; width: number; height: number };

export type VideoTileSize = { width: number; height: number };

/** The tile's top-left point when it rests in `corner`, `inset` from the edges. */
export function videoTileOrigin(
  corner: VideoTileCorner,
  tile: VideoTileSize,
  area: VideoTileArea,
  inset: number,
): { x: number; y: number } {
  const left = corner.endsWith("left");
  const top = corner.startsWith("top");
  return {
    x: left ? area.x + inset : Math.max(area.x + inset, area.x + area.width - tile.width - inset),
    y: top ? area.y + inset : Math.max(area.y + inset, area.y + area.height - tile.height - inset),
  };
}

/** The corner nearest to the tile's centre (`center`) within `area`. */
export function nearestVideoTileCorner(
  center: { x: number; y: number },
  area: VideoTileArea,
): VideoTileCorner {
  const left = center.x < area.x + area.width / 2;
  const top = center.y < area.y + area.height / 2;
  return `${top ? "top" : "bottom"}-${left ? "left" : "right"}`;
}

/** Moved less than this, a press on the tile is a tap, not a drag. */
export const VIDEO_TILE_DRAG_SLOP = 6;

/**
 * The tile's size for a track of `aspect` (width / height, or null when
 * unknown): its long side is `longSide`, and very tall or wide tracks are
 * shown cropped to between 9:16 and 16:9.
 */
export function videoTileSize(aspect: number | null, longSide: number): VideoTileSize {
  const ratio = Math.min(16 / 9, Math.max(9 / 16, aspect ?? 3 / 4));
  return ratio >= 1
    ? { width: longSide, height: Math.round(longSide / ratio) }
    : { width: Math.round(longSide * ratio), height: longSide };
}
