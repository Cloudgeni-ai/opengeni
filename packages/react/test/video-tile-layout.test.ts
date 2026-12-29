import { describe, expect, test } from "bun:test";
import {
  nearestVideoTileCorner,
  videoTileOrigin,
  videoTileSize,
} from "../src/realtime/video-tile-layout";

const area = { x: 0, y: 52, width: 375, height: 468 };

describe("the self-view tile's place", () => {
  test("rests inset in each corner of its area", () => {
    const tile = { width: 111, height: 148 };
    expect(videoTileOrigin("top-left", tile, area, 12)).toEqual({ x: 12, y: 64 });
    expect(videoTileOrigin("top-right", tile, area, 12)).toEqual({ x: 252, y: 64 });
    expect(videoTileOrigin("bottom-left", tile, area, 12)).toEqual({ x: 12, y: 360 });
    expect(videoTileOrigin("bottom-right", tile, area, 12)).toEqual({ x: 252, y: 360 });
    // Never pushed past the top-left inset in an area too small for it.
    expect(
      videoTileOrigin("bottom-right", tile, { x: 0, y: 0, width: 100, height: 100 }, 12),
    ).toEqual({ x: 12, y: 12 });
  });

  test("a drag settles in the corner nearest to where it was let go", () => {
    expect(nearestVideoTileCorner({ x: 40, y: 80 }, area)).toBe("top-left");
    expect(nearestVideoTileCorner({ x: 300, y: 100 }, area)).toBe("top-right");
    expect(nearestVideoTileCorner({ x: 100, y: 500 }, area)).toBe("bottom-left");
    expect(nearestVideoTileCorner({ x: 360, y: 480 }, area)).toBe("bottom-right");
  });

  test("follows the track's shape, within 9:16 and 16:9", () => {
    expect(videoTileSize(16 / 9, 240)).toEqual({ width: 240, height: 135 });
    expect(videoTileSize(9 / 16, 200)).toEqual({ width: 113, height: 200 });
    expect(videoTileSize(null, 148)).toEqual({ width: 111, height: 148 });
    expect(videoTileSize(4, 240)).toEqual({ width: 240, height: 135 });
  });
});
