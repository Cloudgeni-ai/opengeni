// Which choices of the card on top have been on screen. A swipe or a key sends
// a choice without naming it, so one further down is brought into view first.
import type { DecisionCard } from "@opengeni/sdk";
import { useCallback, useEffect, useState, type RefObject } from "react";

import { prefersReducedMotion } from "../../../lib/motion";

/** Room above and below the choices when they are brought into view. */
const MARGIN = 12;
/** Nearly all of a choice's name counts as all of it: positions are rounded. */
const SEEN = 0.9;

const nameOf = (top: RefObject<HTMLElement | null>, choiceId: string) =>
  top.current?.querySelector(`[data-decision-choice="${CSS.escape(choiceId)}"]`) ?? null;

export function useChoicesSeen(
  top: RefObject<HTMLElement | null>,
  card: DecisionCard | null,
  /** Lays the choices out differently. */
  wide: boolean,
): { seen: (choiceId: string) => boolean; show: (choiceId: string) => void } {
  const version = card && card.choices.length > 0 ? `${card.id}:${card.revision}` : null;
  const [seen, setSeen] = useState<{ version: string | null; ids: ReadonlySet<string> }>({
    version: null,
    ids: new Set(),
  });
  useEffect(() => {
    if (!version || typeof IntersectionObserver === "undefined") return;
    const ids = new Set<string>();
    // What scrolls and what hides it is worked out by the browser.
    const observer = new IntersectionObserver(
      (entries) => {
        const before = ids.size;
        for (const { intersectionRatio, target } of entries) {
          if (intersectionRatio >= SEEN) ids.add(target.getAttribute("data-decision-choice")!);
        }
        if (ids.size > before) setSeen({ version, ids: new Set(ids) });
      },
      { threshold: SEEN },
    );
    for (const name of top.current?.querySelectorAll("[data-decision-choice]") ?? []) {
      observer.observe(name);
    }
    return () => observer.disconnect();
  }, [top, version, wide]);

  const show = useCallback(
    (choiceId: string) => {
      const name = nameOf(top, choiceId);
      const scroller = name?.closest("[data-decision-card-scroller]");
      const group = name?.closest('[role="radiogroup"]');
      if (!name || !scroller || !group) return;
      const view = scroller.getBoundingClientRect();
      // All the choices, or this one with its picture, or at least its name.
      const cell = [...(group.firstElementChild?.children ?? [])].find((each) =>
        each.contains(name),
      );
      const shown =
        [group, cell].find(
          (each) => each && each.getBoundingClientRect().height <= view.height - 2 * MARGIN,
        ) ?? name;
      const { bottom, top: from } = shown.getBoundingClientRect();
      const under = bottom - view.bottom + MARGIN;
      const over = from - view.top - MARGIN;
      const by = over < 0 ? over : Math.max(0, under);
      scroller.scrollBy({ top: by, behavior: prefersReducedMotion() ? "auto" : "smooth" });
    },
    [top],
  );
  return {
    seen: (choiceId) =>
      typeof IntersectionObserver === "undefined" ||
      (seen.version === version && seen.ids.has(choiceId)),
    show,
  };
}
