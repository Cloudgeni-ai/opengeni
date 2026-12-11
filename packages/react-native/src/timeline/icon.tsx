import { useCallback } from "react";
import { useWindowDimensions } from "react-native";
import Svg, { Circle, Line, Path, Polyline, Rect } from "react-native-svg";
import { textScale, textScaledSize } from "../text-scale";
import { iconNodes, type NativeIconName } from "./icon-nodes.generated";

export type { NativeIconName };

/**
 * Sizes for a glyph set beside text, and for the space kept for one, that
 * follow the system text size the way the text does: 14 stays 14 at the
 * default size and grows with larger text, so a row's chevron and icon keep
 * their proportion to its label. Pass the label's `maxFontSizeMultiplier` as
 * `max` when its text is capped (bars).
 */
export function useTextScale(max?: number): (size: number) => number {
  const { fontScale } = useWindowDimensions();
  const scale = textScale(fontScale, max);
  return useCallback((size: number) => Math.round(size * scale), [scale]);
}

const ELEMENTS = { path: Path, circle: Circle, rect: Rect, line: Line, polyline: Polyline };

/**
 * One lucide glyph with the web's geometry (24 viewBox, 2px round stroke).
 *
 * `size` is exact unless `scaleWithText` is set. Set it for a glyph beside
 * text (a row's icon or chevron, a chip's mark, a label's badge) so it grows
 * with the system text size like the text does; `size` is then its size at the
 * default text size. A number caps the multiplier, like the label's
 * `maxFontSizeMultiplier`. Leave it off for the glyph of a fixed-size control
 * (a round button, an avatar), whose frame doesn't grow.
 */
export function Icon({
  name,
  size = 14,
  color,
  strokeWidth = 2,
  fill,
  scaleWithText,
}: {
  name: NativeIconName;
  size?: number;
  color: string;
  strokeWidth?: number;
  /** Solid glyphs (the web fills pause/play). */
  fill?: string | undefined;
  /** Grow with the system text size (true), up to a multiplier (a number). */
  scaleWithText?: boolean | number | undefined;
}) {
  const { fontScale } = useWindowDimensions();
  const shown = textScaledSize(size, fontScale, scaleWithText);
  const node = iconNodes[name] as ReadonlyArray<readonly [string, Record<string, string | number>]>;
  return (
    <Svg width={shown} height={shown} viewBox="0 0 24 24" fill="none">
      {node.map(([tag, attrs]) => {
        const Element = ELEMENTS[tag as keyof typeof ELEMENTS];
        if (!Element) return null;
        const props = { ...attrs } as Record<string, unknown>;
        return (
          <Element
            key={`${tag}:${JSON.stringify(attrs)}`}
            {...props}
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
            fill={fill ?? "none"}
          />
        );
      })}
    </Svg>
  );
}
