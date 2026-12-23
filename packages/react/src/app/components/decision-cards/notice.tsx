// The line above the deck: what the person just did, with the seconds left to
// undo it, or what became of a card while they were looking.
import type { DecisionCard } from "@opengeni/sdk";
import { XIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";

import {
  DECISION_CARD_UNDO_MS,
  decisionCardMoveWords,
  decisionCardNoticeWords,
  type DecisionCardNotice,
  type UnsentDecisionCardMove,
} from "../../../decision-cards-model";
import { useOpenGeniText } from "../../../messages";

const RING = 2 * Math.PI * 8;

/** Runs out as the time to undo does. It tells the time, so it runs with less motion too. */
function Countdown({ until }: { until: number }) {
  const ring = useRef<SVGCircleElement>(null);
  useLayoutEffect(() => {
    const left = Math.max(0, until - Date.now());
    const gone = 1 - Math.min(1, left / DECISION_CARD_UNDO_MS);
    const run = ring.current?.animate(
      [{ strokeDashoffset: gone * RING }, { strokeDashoffset: RING }],
      { duration: left, fill: "forwards" },
    );
    return () => run?.cancel();
  }, [until]);
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 20 20"
      className="size-[18px] -rotate-90 fill-none stroke-og-border [stroke-width:2.5]"
    >
      <circle cx={10} cy={10} r={8} />
      <circle ref={ring} cx={10} cy={10} r={8} className="stroke-og-fg" strokeDasharray={RING} />
    </svg>
  );
}

function Bar({ children }: { children: ReactNode }) {
  return (
    <div className="absolute inset-0 flex items-center gap-2.5 rounded-[14px] border border-og-border bg-og-surface-1 pr-1 pl-3.5 text-[14px] leading-[19px] text-og-fg animate-in fade-in-0 slide-in-from-top-2 duration-200 ease-og-out">
      {children}
    </div>
  );
}

const ICON_BUTTON =
  "grid size-11 shrink-0 place-items-center rounded-[10px] text-og-fg-muted outline-none transition-colors duration-[120ms] hover:bg-og-hover hover:text-og-fg focus-visible:ring-2 focus-visible:ring-og-accent/60";

export function UndoBar(props: {
  card: DecisionCard;
  unsent: UnsentDecisionCardMove;
  onUndo: () => void;
}) {
  const t = useOpenGeniText();
  // "You:" quiet, what they did in full strength.
  const [before, after] = t("decisionCards.youWhat", { what: "\u0000" }).split("\u0000");
  return (
    <Bar>
      <p className="line-clamp-2 min-w-0 flex-1 break-words">
        <span className="text-og-fg-muted">{before}</span>
        {decisionCardMoveWords(props.card, props.unsent.move, t)}
        {after}
      </p>
      <button
        type="button"
        onClick={props.onUndo}
        className="flex h-11 shrink-0 cursor-pointer items-center gap-2 rounded-[10px] px-3 font-semibold outline-none transition-colors duration-[120ms] hover:bg-og-hover focus-visible:ring-2 focus-visible:ring-og-accent/60"
      >
        <Countdown until={props.unsent.sendAt} />
        {t("decisionCards.undo")}
      </button>
    </Bar>
  );
}

export function NoticeBar(props: { notice: DecisionCardNotice; onClose: () => void }) {
  const t = useOpenGeniText();
  const words = decisionCardNoticeWords(props.notice, t);
  const { onClose } = props;
  useEffect(() => {
    // Long enough to read; a refused answer stays until it is put away.
    if (props.notice.kind === "refused") return;
    const timer = setTimeout(onClose, 3_200 + words.length * 45);
    return () => clearTimeout(timer);
  }, [onClose, props.notice.kind, words]);
  return (
    <Bar>
      <p className="line-clamp-2 min-w-0 flex-1 break-words">{words}</p>
      <button
        type="button"
        aria-label={t("decisionCards.close")}
        onClick={onClose}
        className={ICON_BUTTON}
      >
        <XIcon aria-hidden="true" className="size-[18px]" />
      </button>
    </Bar>
  );
}
