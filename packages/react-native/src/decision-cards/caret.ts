// While the person writes in a card's own HTML, the line they write on stays in
// view above the keyboard: the page doesn't scroll, the card around it does.
import { useCallback, useRef, useState, type ComponentRef, type RefObject } from "react";
import type { ScrollView, View } from "react-native";

/** The line being written, from the top of the page to its top and bottom. */
export type DecisionCardCaret = readonly [number, number];

/** Between that line and the edge of what shows. */
const ROOM = 20;

type Measured = {
  measureInWindow?: (
    done: (left: number, top: number, width: number, height: number) => void,
  ) => void;
} | null;

export function useCaretInView(
  page: RefObject<ComponentRef<typeof View> | null>,
  scroll: RefObject<ComponentRef<typeof ScrollView> | null>,
  calm: boolean,
) {
  const scrolled = useRef(0);
  const caret = useRef<DecisionCardCaret | null>(null);
  const [writing, setWriting] = useState(false);
  const follow = useCallback(() => {
    if (!caret.current) return;
    const view = scroll.current;
    (page.current as Measured)?.measureInWindow?.((_left, pageTop) => {
      (view as Measured)?.measureInWindow?.((_x, top, _width, height) => {
        const line = caret.current;
        if (!line || height <= 0) return;
        const above = pageTop + line[0] - ROOM - top;
        const below = pageTop + line[1] + ROOM - (top + height);
        // Whatever doesn't fit, the line's bottom does.
        const by = below > 0 ? below : above < 0 ? above : 0;
        if (Math.abs(by) < 1) return;
        view?.scrollTo({ y: Math.max(0, scrolled.current + by), animated: !calm });
      });
    });
  }, [calm, page, scroll]);
  const onCaret = useCallback(
    (now: DecisionCardCaret | null) => {
      caret.current = now;
      setWriting(now !== null);
      follow();
    },
    [follow],
  );
  return { scrolled, writing, follow, onCaret };
}
