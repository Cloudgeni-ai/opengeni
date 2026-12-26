// Whether a card's text goes on below its edge, and the line that says so
// above the buttons.
import {
  DECISION_CARD_MORE_LINE,
  decisionCardGoesOn,
  decisionCardMoreBelow,
  type DecisionCardPage,
} from "@opengeni/react/decision-cards-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Pressable,
  Text,
  useWindowDimensions,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { textScale } from "../text-scale";
import { Icon } from "./icon";
import { CARD_CONTROL_MAX_FONT_SCALE, fontStyle, useNativeTimelineTheme } from "./theme";

/**
 * How long the end has to show to have been seen, where nobody scrolled to it. A
 * page that opens as a sheet is laid out taller at first, and may show it then.
 */
const SEEN_MS = 500;

/**
 * Whether a scroll view has more under its lower edge, or some gone above, and
 * the handlers that measure it. `onLayout` is for what holds both the scroll view
 * and the line under it: its height is the same with and without the line.
 */
export function useMoreBelow(
  /** What it shows: once the end of that has been on screen, no line tells of it again. */
  version = "",
  /** Another version begins at its top. */
  fromTop = false,
): {
  more: boolean;
  above: boolean;
  /** `MoreBelowLine` should stand under the scroll view. */
  line: boolean;
  /** Where a press on that line scrolls to. */
  next: () => number;
  onLayout: (event: LayoutChangeEvent) => void;
  onContentSizeChange: (width: number, height: number) => void;
  onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
} {
  const { fontScale } = useWindowDimensions();
  const [more, setMore] = useState(false);
  const [above, setAbove] = useState(false);
  const [line, setLine] = useState(false);
  const page = useRef<DecisionCardPage>({ version, offset: 0, view: 0, content: 0 });
  const end = useRef<DecisionCardPage | null>(null);
  const seen = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const next = useRef(0);
  const lineHeight = DECISION_CARD_MORE_LINE * textScale(fontScale, CARD_CONTROL_MAX_FONT_SCALE);
  const measure = useCallback(
    (change: Partial<DecisionCardPage>) => {
      page.current = { ...page.current, ...change };
      const now = decisionCardGoesOn(page.current, end.current, lineHeight);
      clearTimeout(seen.current);
      if (now.end === end.current || page.current.offset > 1) end.current = now.end;
      else
        seen.current = setTimeout(() => {
          end.current = now.end;
        }, SEEN_MS);
      next.current = now.next;
      setMore(now.more);
      setLine(now.line);
      setAbove(page.current.offset > 1);
    },
    [lineHeight],
  );
  useEffect(() => () => clearTimeout(seen.current), []);
  useEffect(() => {
    const another = page.current.version !== version;
    measure({ version, ...(fromTop && another ? { offset: 0 } : null) });
  }, [fromTop, measure, version]);
  return {
    more,
    above,
    line,
    next: useCallback(() => next.current, []),
    onLayout: useCallback(
      ({ nativeEvent }) => measure({ view: nativeEvent.layout.height }),
      [measure],
    ),
    onContentSizeChange: useCallback((_width, content) => measure({ content }), [measure]),
    onScroll: useCallback(
      ({ nativeEvent }) => measure({ offset: nativeEvent.contentOffset.y }),
      [measure],
    ),
  };
}

/** Says that the text goes on below the card's edge, and scrolls down when pressed. */
export function MoreBelowLine(props: {
  /** How many choices are down there, besides the one the button names. */
  choices?: number | undefined;
  onPress: () => void;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      hitSlop={{ top: 4, bottom: 11 }}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        paddingTop: 10,
        paddingHorizontal: 16,
        borderTopWidth: 1,
        borderTopColor: c.border,
        opacity: pressed ? 0.6 : 1,
      })}
    >
      <Text
        numberOfLines={1}
        maxFontSizeMultiplier={CARD_CONTROL_MAX_FONT_SCALE}
        style={{
          ...fontStyle(theme, 500),
          flexShrink: 1,
          fontSize: 13,
          lineHeight: 18,
          color: c["fg-muted"],
        }}
      >
        {decisionCardMoreBelow(props.choices ?? 0, t)}
      </Text>
      <Icon
        name="chevron-down"
        size={14}
        color={c["fg-muted"]}
        scaleWithText={CARD_CONTROL_MAX_FONT_SCALE}
      />
    </Pressable>
  );
}
