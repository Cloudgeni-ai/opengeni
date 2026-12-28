// When a press on the card on top counts. A card that has just come up takes
// none for a moment, so the second half of a double press never answers it.
import {
  DECISION_CARD_ARRIVES_MS,
  DECISION_CARD_IN_PLACE_MS,
} from "@opengeni/react/decision-cards-model";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { View, type ViewStyle } from "react-native";

/** Whether the card has been on top, in this version, long enough for a press to count. */
export function useStandsStill(current: boolean, version: string): boolean {
  const [stood, setStood] = useState<string | null>(null);
  useEffect(() => {
    if (!current) return setStood(null);
    const timer = setTimeout(
      () => setStood(version),
      DECISION_CARD_ARRIVES_MS + DECISION_CARD_IN_PLACE_MS,
    );
    return () => clearTimeout(timer);
  }, [current, version]);
  return current && stood === version;
}

const Still = createContext(true);

/** For what is pressed without a touch, such as with a screen reader. */
export const useInPlace = (): boolean => useContext(Still);

export function InPlaceProvider(props: { still: boolean; children: ReactNode }) {
  return <Still.Provider value={props.still}>{props.children}</Still.Provider>;
}

/** What can be pressed on a card. Inside a scroller: too early a touch still scrolls. */
export function InPlace(props: { style?: ViewStyle | undefined; children: ReactNode }) {
  return (
    <View pointerEvents={useInPlace() ? "auto" : "none"} style={props.style}>
      {props.children}
    </View>
  );
}

/**
 * For a notice above the card, mounted anew for each one: a press counts when it
 * has stood a moment. The second half of a double press on the one before would
 * else put it away unread.
 */
export function useOnceItStood(): (run: () => void) => () => void {
  const stood = useRef(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      stood.current = true;
    }, DECISION_CARD_IN_PLACE_MS);
    return () => clearTimeout(timer);
  }, []);
  return (run) => () => {
    if (stood.current) run();
  };
}
