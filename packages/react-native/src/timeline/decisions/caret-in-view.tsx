import {
  type ComponentRef,
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type StyleProp, Text, type TextStyle, View } from "react-native";

/** Room kept between the line being typed and the edge of what shows. */
const CARET_MARGIN_PX = 8;
/** Lets the card take its new height, and the system its own scroll, first. */
const SETTLE_MS = 80;

/** After the caret's own scroll, so a message about the field wins. */
const MESSAGE_SETTLE_MS = 400;

/** Where the scrolling content must be for a line to show, or null when it already does. */
export function offsetShowingLine(input: {
  top: number;
  bottom: number;
  offset: number;
  frame: number;
}): number | null {
  const { top, bottom, offset, frame } = input;
  if (frame <= 0) return null;
  if (bottom + CARET_MARGIN_PX > offset + frame) return bottom + CARET_MARGIN_PX - frame;
  if (top - CARET_MARGIN_PX < offset) return Math.max(0, top - CARET_MARGIN_PX);
  return null;
}

type CaretScroll = {
  /** The height that shows now; it shrinks when the keyboard comes up. */
  frame: number;
  /** Scrolls just enough for the end of `node` to show. */
  reveal: (
    node: ComponentRef<typeof View> | null,
    lastLine: { height: number; below: number },
  ) => void;
};

const CaretScrollContext = createContext<CaretScroll | null>(null);

/** The scrolling area of a card whose fields are as tall as their text. */
export function CaretScrollProvider({
  frame,
  reveal,
  children,
}: CaretScroll & { children: ReactNode }) {
  const value = useMemo(() => ({ frame, reveal }), [frame, reveal]);
  return <CaretScrollContext.Provider value={value}>{children}</CaretScrollContext.Provider>;
}

/**
 * Keeps the line being typed in view. The system scrolls to it too, but as
 * the field gets focus, before the card has made room for the keyboard, which
 * can leave that line under the buttons. An unseen copy of the text up to the
 * caret, set like the field, tells where the line is.
 */
export function useCaretInView(value: string): {
  onFocus: () => void;
  onBlur: () => void;
  onSelectionChange: (event: { nativeEvent: { selection: { end: number } } }) => void;
  /** Draw it beside the field, in a view exactly as wide, with the field's own style. */
  mirror: (style: StyleProp<TextStyle>, line: { height: number; below: number }) => ReactNode;
} {
  const [focused, setFocused] = useState(false);
  const [caret, setCaret] = useState<number | null>(null);
  return {
    onFocus: useCallback(() => setFocused(true), []),
    onBlur: useCallback(() => {
      setFocused(false);
      setCaret(null);
    }, []),
    onSelectionChange: useCallback(({ nativeEvent }) => setCaret(nativeEvent.selection.end), []),
    mirror: (style, line) =>
      focused && caret !== null ? (
        <CaretMirror text={value.slice(0, caret)} style={style} line={line} />
      ) : null,
  };
}

/** Scrolls its content into view when it appears, and again when the keyboard takes its room. */
export function RevealedMessage({ children }: { children: ReactNode }) {
  const scroll = useContext(CaretScrollContext);
  const node = useRef<ComponentRef<typeof View>>(null);
  const [height, setHeight] = useState(0);
  useEffect(() => {
    if (!scroll || height === 0) return;
    const timer = setTimeout(
      () => scroll.reveal(node.current, { height, below: 0 }),
      MESSAGE_SETTLE_MS,
    );
    return () => clearTimeout(timer);
  }, [scroll, height]);
  return (
    <View
      ref={node}
      collapsable={false}
      onLayout={({ nativeEvent }) => setHeight(nativeEvent.layout.height)}
    >
      {children}
    </View>
  );
}

function CaretMirror({
  text,
  style,
  line,
}: {
  text: string;
  style: StyleProp<TextStyle>;
  line: { height: number; below: number };
}) {
  const scroll = useContext(CaretScrollContext);
  const node = useRef<ComponentRef<typeof View>>(null);
  const [height, setHeight] = useState(0);
  const { height: lineHeight, below } = line;
  useEffect(() => {
    if (!scroll || height === 0) return;
    const timer = setTimeout(
      () => scroll.reveal(node.current, { height: lineHeight, below }),
      SETTLE_MS,
    );
    return () => clearTimeout(timer);
  }, [scroll, text, height, lineHeight, below]);
  return (
    <View
      ref={node}
      collapsable={false}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      onLayout={({ nativeEvent }) => setHeight(nativeEvent.layout.height)}
      style={{ position: "absolute", top: 0, left: 0, right: 0, opacity: 0 }}
    >
      {/* The mark gives an empty last line its height. */}
      <Text style={[style, { minHeight: 0 }]}>{`${text}\u200b`}</Text>
    </View>
  );
}
