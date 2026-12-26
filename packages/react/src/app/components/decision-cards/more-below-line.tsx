import { ChevronDownIcon } from "lucide-react";

import { decisionCardMoreBelow } from "../../../decision-cards-model";
import { useOpenGeniText } from "../../../messages";
import { cn } from "../../lib/utils";

/** Says that the text goes on below the card's edge, and scrolls down when pressed. */
export function MoreBelowLine(props: {
  /** How many choices are down there, besides the one the button names. */
  choices?: number | undefined;
  /** Above buttons this tall, which cover the scrolling part; otherwise it stands under that part. */
  over?: number | undefined;
  onPress: () => void;
}) {
  const t = useOpenGeniText();
  const { over } = props;
  return (
    <button
      type="button"
      data-decision-more-line={over === undefined ? "under" : "over"}
      // No stop on the way to the buttons: the keyboard scrolls the text as it moves through it.
      tabIndex={-1}
      // The focus stays where it was, since this goes away.
      onMouseDown={(event) => event.preventDefault()}
      onClick={props.onPress}
      // One pixel into the buttons' own space: their height isn't always a whole number.
      style={over === undefined ? undefined : { bottom: over - 1 }}
      className={cn(
        // As tall as `DECISION_CARD_MORE_LINE`.
        "flex h-[29px] w-full shrink-0 cursor-pointer items-end justify-center gap-1.5 border-t border-og-border bg-og-surface-1 px-4",
        "text-[13px] leading-[18px] font-medium text-og-fg-muted transition-colors duration-[120ms] hover:text-og-fg",
        over === undefined ? "relative" : "absolute inset-x-0 z-[1]",
        // A finger gets more than the line.
        "after:absolute after:inset-x-0 after:-top-1 after:-bottom-2.5 after:content-['']",
      )}
    >
      <span className="truncate">{decisionCardMoreBelow(props.choices ?? 0, t)}</span>
      <ChevronDownIcon aria-hidden="true" className="mb-0.5 size-3.5 shrink-0" />
    </button>
  );
}
