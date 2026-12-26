import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";

import {
  DECISION_CARD_MORE_LINE,
  decisionCardGoesOn,
  type DecisionCardPage,
} from "../../../decision-cards-model";
import { prefersReducedMotion } from "../../../lib/motion";

/** The line under a scrolling part, which takes its room from it. */
export const moreLineHeight = (scroller: Element): number => {
  const line = scroller.nextElementSibling;
  return line instanceof HTMLElement && line.dataset["decisionMoreLine"] === "under"
    ? line.offsetHeight
    : 0;
};

/** How much of its room that line has, for what sizes itself by the scrolling part. */
export const LINE_ROOM = "--og-decision-line-room";
export const lineRoom = (shows: boolean): CSSProperties | undefined =>
  shows ? ({ [LINE_ROOM]: `${DECISION_CARD_MORE_LINE}px` } as CSSProperties) : undefined;

/**
 * Whether this scrolling part has more below its fold, and whether it is
 * scrolled so that some of it is gone above. `within` holds a part
 * that is drawn anew as it loads, so the one on screen is the one measured.
 */
export function useMoreBelow(
  find: () => Element | null,
  options: {
    /** What it shows: once the end of that has been on screen, no line tells of it again. */
    version: string;
    within?: RefObject<Element | null> | undefined;
  },
): {
  more: boolean;
  above: boolean;
  /** `MoreBelowLine` should stand under it. */
  line: boolean;
  /** Buttons that stay at the lower edge inside it, and cover its text. */
  foot: number;
  /** The choices whose names are below its edge. */
  choices: readonly string[];
  /** Scrolls on, for a press on the line. */
  onMore: () => void;
} {
  const { version, within } = options;
  const [now, setNow] = useState({ more: false, above: false, line: false, foot: 0 });
  const [choices, setChoices] = useState<readonly string[]>([]);
  const end = useRef<DecisionCardPage | null>(null);
  const next = useRef(0);
  useEffect(() => {
    let node: Element | null = null;
    const measure = () => {
      if (!node) {
        setNow((before) => (before.more || before.above || before.line ? NOTHING : before));
        return;
      }
      const foot = node.querySelector<HTMLElement>(":scope > footer")?.offsetHeight ?? 0;
      const page = {
        // The next question is another text, even one as tall as this.
        version: `${version}:${node.getAttribute(STEP) ?? ""}`,
        content: node.scrollHeight - foot,
        view: node.clientHeight + moreLineHeight(node) - foot,
        offset: node.scrollTop,
      };
      const { line, more, ...rest } = decisionCardGoesOn(page, end.current);
      end.current = rest.end;
      next.current = rest.next;
      const above = page.offset > 1;
      setNow((before) =>
        before.more === more &&
        before.above === above &&
        before.line === line &&
        before.foot === foot
          ? before
          : { more, above, line, foot },
      );
      const edge = node.getBoundingClientRect().bottom + 1;
      const under = [...node.querySelectorAll<HTMLElement>("[data-decision-choice]")].flatMap(
        (name) =>
          name.getBoundingClientRect().bottom > edge ? [name.dataset["decisionChoice"]!] : [],
      );
      setChoices((before) => (before.join() === under.join() ? before : under));
    };
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    let step: string | null = null;
    const look = () => {
      const found = find();
      if (found !== node) {
        node?.removeEventListener("scroll", measure);
        node = found;
        node?.addEventListener("scroll", measure, { passive: true });
      }
      // The next question begins at its top, also where it is as tall as the one before.
      const asked = node?.getAttribute(STEP) ?? null;
      if (node && step !== null && asked !== step) node.scrollTop = 0;
      step = asked;
      sizes?.disconnect();
      if (node) for (const each of [node, ...node.children]) sizes?.observe(each);
      measure();
    };
    look();
    const parts =
      within?.current && typeof MutationObserver !== "undefined"
        ? new MutationObserver(look)
        : null;
    parts?.observe(within!.current!, {
      childList: true,
      subtree: true,
      attributeFilter: [STEP],
    });
    return () => {
      parts?.disconnect();
      sizes?.disconnect();
      node?.removeEventListener("scroll", measure);
    };
  }, [find, version, within]);
  const onMore = useCallback(() => {
    find()?.scrollTo({
      top: next.current,
      behavior: prefersReducedMotion() ? "auto" : "smooth",
    });
  }, [find]);
  return { ...now, choices, onMore };
}

/** Which of its questions a form shows. */
const STEP = "data-human-input-step";
const NOTHING = { more: false, above: false, line: false, foot: 0 };
