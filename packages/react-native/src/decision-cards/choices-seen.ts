// Which choices of the card on top have been on screen. A swipe sends a choice
// without naming it, so one further down is brought into view first. And how
// many are still below the card's edge.
import { decisionCardSwipeShows } from "@opengeni/react/decision-cards-model";
import type { DecisionCard } from "@opengeni/sdk";
import { useCallback, useEffect, useRef, useState, type ComponentRef } from "react";
import { useWindowDimensions, type LayoutRectangle, type ScrollView } from "react-native";
import { useStandsStill } from "./in-place";

/** Room above and below the choices when they are brought into view. */
const MARGIN = 12;
/** A choice's name on two lines, and the edge above it. A long note may follow. */
const NAME_HEIGHT = 52;

type Box = Pick<LayoutRectangle, "y" | "height">;

/** Told by the card's body where its choices are, each inside the one before. */
export type ChoicesLaidOut = {
  /** What stands under the agent's own page, on a card that has one. */
  onBelow: (box: Box) => void;
  onGroup: (box: Box) => void;
  /** A choice with its picture. */
  onCell: (choiceId: string, box: Box) => void;
  /** The choice itself, under its picture. */
  onRow: (choiceId: string, box: Box) => void;
};

export function useChoicesSeen(props: {
  card: DecisionCard;
  choiceId: string | null;
  /** All of the card is on screen, and on top. */
  whole: boolean;
  /** Where the card's words begin in what scrolls. */
  from: number;
  calm: boolean;
}) {
  const { calm, card, from, whole } = props;
  const { fontScale } = useWindowDimensions();
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const known = useRef({
    offset: 0,
    view: 0,
    below: 0,
    group: null as Box | null,
    cells: new Map<string, Box>(),
    rows: new Map<string, Box>(),
  });
  const drawn = Boolean(card.html);
  /** Where the choices begin in what scrolls. */
  const groupAt = useCallback(
    (group: Box) => from + (drawn ? known.current.below : 0) + group.y,
    [drawn, from],
  );
  const version = `${card.id}:${card.revision}`;
  /**
   * A card the agent changed is drawn before its rows say where they are now, and
   * a row that hasn't moved never says so again. Until it has stood for a moment,
   * what is known may be the version before.
   */
  const stands = useStandsStill(whole, version);
  const [seen, setSeen] = useState<{ version: string; ids: ReadonlySet<string> }>({
    version,
    ids: new Set(),
  });
  const nameAt = useCallback(
    (choiceId: string): { top: number; bottom: number } | null => {
      const { cells, group, rows } = known.current;
      const cell = cells.get(choiceId);
      if (!group || !cell) return null;
      const row = rows.get(choiceId) ?? { y: 0, height: cell.height };
      const top = groupAt(group) + cell.y + row.y;
      return { top, bottom: top + Math.min(row.height, NAME_HEIGHT * fontScale) };
    },
    [fontScale, groupAt],
  );
  const { choices } = card;
  const [below, setBelow] = useState<readonly string[]>([]);
  const look = useCallback(() => {
    const { offset, view } = known.current;
    const under = choices.flatMap(({ id }) => {
      const name = nameAt(id);
      return name && view > 0 && name.bottom > offset + view + 1 ? [id] : [];
    });
    setBelow((before) => (before.join() === under.join() ? before : under));
    if (!stands) return;
    const now = choices.flatMap(({ id }) => {
      const name = nameAt(id);
      return name && name.top >= offset - 1 && name.bottom <= offset + view + 1 ? [id] : [];
    });
    setSeen((before) => {
      const ids = before.version === version ? before.ids : new Set<string>();
      if (before.version === version && now.every((id) => ids.has(id))) return before;
      return { version, ids: new Set([...ids, ...now]) };
    });
  }, [choices, nameAt, stands, version]);
  useEffect(look, [look]);
  const latest = useRef(look);
  latest.current = look;

  const laidOut = useRef<ChoicesLaidOut>({
    onBelow: (box) => {
      known.current.below = box.y;
      latest.current();
    },
    onGroup: (box) => {
      known.current.group = box;
      latest.current();
    },
    onCell: (choiceId, box) => {
      known.current.cells.set(choiceId, box);
      latest.current();
    },
    onRow: (choiceId, box) => {
      known.current.rows.set(choiceId, box);
      latest.current();
    },
  }).current;
  const onView = useCallback((view: number) => {
    known.current.view = view;
    latest.current();
  }, []);
  const onOffset = useCallback((offset: number) => {
    known.current.offset = offset;
    latest.current();
  }, []);

  /** Counts how often they were brought into view: what moved takes no press for a moment. */
  const [shown, setShown] = useState(0);
  const target = decisionCardSwipeShows(card, props.choiceId);
  const show = useCallback(() => {
    setShown((count) => count + 1);
    const { cells, group, offset, view } = known.current;
    const name = target && nameAt(target);
    const cell = target && cells.get(target);
    if (!group || !name || !cell) return;
    const at = groupAt(group);
    // All the choices, or this one with its picture, or at least its name.
    const boxes = [
      { top: at, bottom: at + group.height },
      { top: at + cell.y, bottom: at + cell.y + cell.height },
    ];
    const { bottom, top } = boxes.find((box) => box.bottom - box.top <= view - 2 * MARGIN) ?? name;
    const to = top - MARGIN < offset ? top - MARGIN : Math.max(offset, bottom + MARGIN - view);
    scroller.current?.scrollTo({ y: Math.max(0, to), animated: !calm });
  }, [calm, groupAt, nameAt, target]);

  const waits = target !== null && !(seen.version === version && seen.ids.has(target));
  return {
    scroller,
    laidOut,
    onView,
    onOffset,
    shown,
    /** How many are below the card's edge, besides the one its button names. */
    below: below.filter((id) => id !== props.choiceId).length,
    /** What a swipe to the right does instead, until its choice has been on screen. */
    first: waits ? show : null,
  };
}
