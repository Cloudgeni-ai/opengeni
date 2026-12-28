// How a question or an approval looks inside something that is itself the card
// (the stack of decision cards): its text scrolls as one page, its buttons stay
// in place under it, and it draws no surface of its own.
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
} from "react";
import { ScrollView, TextInput, useWindowDimensions, View } from "react-native";
import { CaretScrollProvider, offsetShowingLine } from "./decisions/caret-in-view";
import { MoreBelowLine, useMoreBelow } from "./more-below";
import { NativeTimelineSizes, useNativeTimelineTheme } from "./theme";

export type DecisionFrame = {
  /** The card shows something else where these buttons are. */
  hidesActions: boolean;
  /** The card has just come up: a press meant for the one before it does nothing. */
  early: boolean;
  /** Whether its text scrolls: not while a drag has to bring up the card itself. */
  scrolls: boolean;
  /** The button as it was pressed: "Send email" says more than "Approved". */
  onPressed: (label: string) => void;
};

const Frame = createContext<DecisionFrame | null>(null);

/** Null everywhere else: these cards then draw their own surface. */
export const useDecisionFrame = (): DecisionFrame | null => useContext(Frame);

/** How tall a window has to be, counted in ordinary text sizes, for a note to stand
 * at the buttons without taking the room of what is asked. */
const NOTE_PINS_FROM = 600;
/** The same for the second way to approve, which takes more room. */
const STANDING_PINS_FROM = 740;

/** Whether there is room for each of these at the buttons. Otherwise it scrolls with the text. */
export function useRoomAtButtons(): { note: boolean; standing: boolean } {
  const { fontScale = 1, height } = useWindowDimensions();
  const room = height / Math.max(1, fontScale);
  return { note: room >= NOTE_PINS_FROM, standing: room >= STANDING_PINS_FROM };
}

/** The card's own sizes: 15 to read, 13 for labels. */
const TEXT = { xs: 13, sm: 13, base: 15, md: 15 };
const RADIUS = { md: 12 };

export function DecisionFrameProvider(props: DecisionFrame & { children: ReactNode }) {
  const { children, early, hidesActions, onPressed, scrolls } = props;
  const frame = useMemo(
    () => ({ early, hidesActions, onPressed, scrolls }),
    [early, hidesActions, onPressed, scrolls],
  );
  return (
    <Frame.Provider value={frame}>
      <NativeTimelineSizes size={TEXT} radius={RADIUS}>
        {children}
      </NativeTimelineSizes>
    </Frame.Provider>
  );
}

/** Room kept between a field and the edge it would otherwise touch. */
const FIELD_MARGIN = 12;

/** What is asked, scrolling as one page above its buttons. */
export function FramedDecision(props: {
  children: ReactNode;
  actions: ReactNode;
  /** Its form in place of what it says, or back: both begin at the top. */
  editing?: boolean | undefined;
  /** Which question it shows, where there are several: each begins at the top. */
  question?: string | undefined;
}) {
  const c = useNativeTimelineTheme().colors;
  const frame = useDecisionFrame();
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const page = useRef<ComponentRef<typeof View>>(null);
  const now = useRef({ offset: 0, view: 0 });
  const [view, setView] = useState(0);
  const { editing = false, question } = props;
  const shows = `${question ?? ""}:${editing}`;
  const showed = useRef(shows);
  useLayoutEffect(() => {
    if (showed.current === shows) return;
    showed.current = shows;
    scroller.current?.scrollTo({ y: 0, animated: false });
  }, [shows]);
  /** The line being typed in a field that is taller than the page. */
  const reveal = useCallback(
    (node: ComponentRef<typeof View> | null, line: { height: number; below: number }) => {
      if (!node || !page.current) return;
      node.measureLayout(page.current, (_x, y, _width, height) => {
        const bottom = y + height - line.below;
        const { offset, view: shown } = now.current;
        const next = offsetShowingLine({ top: bottom - line.height, bottom, offset, frame: shown });
        if (next !== null) scroller.current?.scrollTo({ y: next, animated: true });
      });
    },
    [],
  );
  const { more, above, line, next, onLayout, onScroll, onContentSizeChange } = useMoreBelow(
    question,
    true,
  );
  // Not in their own form: they are moving through its fields.
  const tells = line && !editing;
  // Too early a touch goes to the scroller, which still scrolls.
  const touches = frame?.early ? "none" : "auto";
  /** The keyboard takes room from the page: the field being written in stays in sight. */
  const follow = () => {
    const field = TextInput.State.currentlyFocusedInput();
    if (!field || !page.current) return;
    field.measureLayout(
      page.current,
      (_x, y, _width, height) => {
        const { offset, view: shown } = now.current;
        const top = Math.max(0, y - FIELD_MARGIN);
        const end = y + height + FIELD_MARGIN - shown;
        // Where it is taller than the page, any part of it will do.
        const to = Math.min(Math.max(top, end), Math.max(Math.min(top, end), offset));
        if (shown > 0 && to !== offset) scroller.current?.scrollTo({ y: to, animated: false });
      },
      // It belongs to something else on screen.
      () => undefined,
    );
  };
  return (
    <View
      style={{
        flex: 1,
        // What is gone above ends at a line, as it does at the buttons below.
        borderTopWidth: 1,
        borderTopColor: above ? c.border : "transparent",
      }}
    >
      <View style={{ flex: 1 }} onLayout={onLayout}>
        <ScrollView
          nestedScrollEnabled
          scrollEnabled={frame?.scrolls ?? true}
          ref={scroller}
          style={{ flex: 1 }}
          keyboardShouldPersistTaps="handled"
          alwaysBounceVertical={false}
          scrollEventThrottle={32}
          onLayout={(event) => {
            now.current.view = event.nativeEvent.layout.height;
            setView(event.nativeEvent.layout.height);
            follow();
          }}
          onContentSizeChange={(width, height) => {
            onContentSizeChange(width, height);
            follow();
          }}
          onScroll={(event) => {
            now.current.offset = event.nativeEvent.contentOffset.y;
            onScroll(event);
          }}
        >
          <View
            ref={page}
            pointerEvents={touches}
            collapsable={false}
            onFocus={follow}
            style={{ gap: 14, paddingHorizontal: 20, paddingTop: 5, paddingBottom: 20 }}
          >
            <CaretScrollProvider frame={view} reveal={reveal}>
              {props.children}
            </CaretScrollProvider>
          </View>
        </ScrollView>
        {tells ? (
          <View pointerEvents={touches}>
            <MoreBelowLine
              onPress={() => scroller.current?.scrollTo({ y: next(), animated: true })}
            />
          </View>
        ) : null}
      </View>
      {frame?.hidesActions ? null : (
        <View
          pointerEvents={touches}
          style={{
            paddingTop: 12,
            paddingHorizontal: 16,
            borderTopWidth: 1,
            borderTopColor: more && !tells ? c.border : "transparent",
          }}
        >
          {props.actions}
        </View>
      )}
    </View>
  );
}
