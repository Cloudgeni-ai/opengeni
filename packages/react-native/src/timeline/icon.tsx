import { useCallback } from "react";
import { useWindowDimensions } from "react-native";
import Svg, { Circle, Line, Path, Polyline, Rect } from "react-native-svg";
import { iconNodes, type NativeIconName } from "./icon-nodes.generated";

export type { NativeIconName };

/**
 * Sizes for a glyph set beside text, and for the space kept for one, that
 * follow the system text size the way the text does: 14 stays 14 at the
 * default size and grows with larger text, so a row's chevron and icon keep
 * their proportion to its label.
 */
export function useTextScale(): (size: number) => number {
  const { fontScale } = useWindowDimensions();
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  return useCallback((size: number) => Math.round(size * scale), [scale]);
}

const ELEMENTS = { path: Path, circle: Circle, rect: Rect, line: Line, polyline: Polyline };

/** One lucide glyph with the web's geometry (24 viewBox, 2px round stroke). */
export function Icon({
  name,
  size = 14,
  color,
  strokeWidth = 2,
  fill,
}: {
  name: NativeIconName;
  size?: number;
  color: string;
  strokeWidth?: number;
  /** Solid glyphs (the web fills pause/play). */
  fill?: string | undefined;
}) {
  const node = iconNodes[name] as ReadonlyArray<readonly [string, Record<string, string | number>]>;
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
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
