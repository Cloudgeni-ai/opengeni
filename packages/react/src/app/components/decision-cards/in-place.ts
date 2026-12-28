// When a press on the card on top counts. A card that has just come up takes
// none for a moment, so the second half of a double press never answers it.
import {
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type SyntheticEvent,
} from "react";

import { DECISION_CARD_ARRIVES_MS, DECISION_CARD_IN_PLACE_MS } from "../../../decision-cards-model";
import { isTextEntryTarget } from "../../../lib/keyboard-targets";

export type InPlace = {
  /** Another card, or another version of it, is on its way to the top. */
  begin: () => void;
  /** Whether what begins now counts. */
  counts: () => boolean;
};

export function createInPlace(): InPlace {
  let from = Number.POSITIVE_INFINITY;
  return {
    begin: () => {
      from = performance.now() + DECISION_CARD_ARRIVES_MS + DECISION_CARD_IN_PLACE_MS;
    },
    counts: () => performance.now() >= from,
  };
}

const ignore = (event: SyntheticEvent) => {
  event.preventDefault();
  event.stopPropagation();
};

/** For the card: what began too early reaches nothing in it. Text still scrolls. */
export function useOnlyInPlace(inPlace: InPlace) {
  /** Whether the press going on now counts, as decided when it began. */
  const press = useRef<boolean | null>(null);
  return {
    onPointerDownCapture: (event: PointerEvent) => {
      press.current = inPlace.counts();
      if (!press.current) event.stopPropagation();
    },
    // Would put the keyboard in a field, or begin a selection.
    onMouseDownCapture: (event: MouseEvent) => {
      if (press.current === false) ignore(event);
    },
    onClickCapture: (event: MouseEvent) => {
      const began = press.current;
      press.current = null;
      // A key, assistive technology and `click()` have no press before them.
      const pressed = event.detail !== 0 && began !== null;
      if (!(pressed ? began : inPlace.counts())) ignore(event);
    },
    onKeyDownCapture: (event: KeyboardEvent) => {
      const presses = event.key === "Enter" || event.key === " ";
      if (presses && !isTextEntryTarget(event.target) && !inPlace.counts()) ignore(event);
    },
  };
}

/**
 * For a notice above the card, mounted anew for each one: a press counts when it
 * has stood a moment. The second half of a double press on the one before would
 * else put it away unread.
 */
export function useOnceItStood(): (run: () => void) => () => void {
  const [from] = useState(() => performance.now() + DECISION_CARD_IN_PLACE_MS);
  return (run) => () => {
    if (performance.now() >= from) run();
  };
}
