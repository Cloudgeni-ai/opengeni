// The lines above the deck: what the person just did, with the seconds left to
// undo it, what became of a card while they were looking, and what came.
import type { DecisionCard } from "@opengeni/sdk";
import { MessageCircleXIcon, XIcon } from "lucide-react";
import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { DecisionActions, DecisionButton } from "../../../components/decision-card";
import {
  DECISION_CARD_UNDO_MS,
  decisionCardLostWords,
  decisionCardMoveWords,
  decisionCardCouldntWords,
  decisionCardNoticeWords,
  decisionCardPriority,
  type DecisionCardLost,
  type DecisionCardNotice,
  type UnsentDecisionCardMove,
} from "../../../decision-cards-model";
import { copyTextToClipboard } from "../../../lib/clipboard";
import { inertProps } from "../../../lib/inert";
import { useOpenGeniText } from "../../../messages";
import { cn } from "../../lib/utils";
import type { ToolReviewUnsent } from "../../../tool-review-unsent-model";
import { useOnceItStood } from "./in-place";

/** Shows a whole email: only who changed one needs it. */
const UnsentNotice = lazy(async () => ({
  default: (await import("../../../components/tool-review-unsent")).UnsentNotice,
}));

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
  "grid size-11 shrink-0 place-items-center rounded-[10px] text-og-fg-muted transition-colors duration-[120ms] hover:bg-og-hover hover:text-og-fg";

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
        className="flex h-11 shrink-0 cursor-pointer items-center gap-2 rounded-[10px] px-3 font-semibold transition-colors duration-[120ms] hover:bg-og-hover"
      >
        <Countdown until={props.unsent.sendAt} />
        {t("decisionCards.undo")}
      </button>
    </Bar>
  );
}

const LINE =
  "flex h-12 w-full items-center gap-2 rounded-[12px] border border-og-border bg-og-surface-1 pr-0.5 pl-3 text-[14px] leading-[19px] text-og-fg";

function Close({ onClose }: { onClose: () => void }) {
  const t = useOpenGeniText();
  const onceItStood = useOnceItStood();
  return (
    <button
      type="button"
      aria-label={t("decisionCards.close")}
      onClick={onceItStood(onClose)}
      className={ICON_BUTTON}
    >
      <XIcon aria-hidden="true" className="size-[18px]" />
    </button>
  );
}

/** What became of a card, beside the page's own controls and never over them. */
export function NoticeLine(props: {
  notice: DecisionCardNotice;
  onClose: () => void;
  /** Take back what an agent answered for the person; rejects when it couldn't. */
  onTakeBack: (card: DecisionCard) => Promise<void>;
}) {
  const t = useOpenGeniText();
  const onceItStood = useOnceItStood();
  const [taking, setTaking] = useState(false);
  const [failed, setFailed] = useState("");
  const forYou = props.notice.kind === "answered_for_you";
  // The person didn't answer it, and another card is on screen by now. On the
  // narrowest phones the answer needs both lines.
  const title = forYou && !failed ? props.notice.card.title : "";
  const words = failed || decisionCardNoticeWords(props.notice, t);
  const { onClose } = props;
  useEffect(() => {
    // Long enough to read; a refused answer stays until it is put away.
    if (props.notice.kind === "refused" || taking || failed) return;
    const timer = setTimeout(onClose, 3_200 + (title.length + words.length) * 45);
    return () => clearTimeout(timer);
  }, [failed, onClose, props.notice.kind, taking, title, words]);
  const takeBack = () => {
    setTaking(true);
    props.onTakeBack(props.notice.card).catch((error: unknown) => {
      setTaking(false);
      setFailed(decisionCardCouldntWords("take_back", error, t));
    });
  };
  return (
    <div className={LINE}>
      {title ? (
        <div className="min-w-0 flex-1">
          <p className="truncate text-[12px] leading-4 text-og-fg-muted max-[349px]:hidden">
            {title}
          </p>
          <p className="line-clamp-1 break-words max-[349px]:line-clamp-2">{words}</p>
        </div>
      ) : (
        <p className="line-clamp-2 min-w-0 flex-1 break-words">{words}</p>
      )}
      {forYou ? (
        <button
          type="button"
          disabled={taking}
          onClick={onceItStood(takeBack)}
          className="h-11 shrink-0 cursor-pointer rounded-[10px] px-2.5 font-semibold transition-colors duration-[120ms] hover:bg-og-hover disabled:cursor-default disabled:opacity-50"
        >
          {t("decisionCards.takeBack")}
        </button>
      ) : null}
      <Close onClose={onClose} />
    </div>
  );
}

/** The same as {@link LostAnswer} in a line, while the person writes on that very card: their words are in the field. */
export function LostLine(props: { lost: DecisionCardLost; onClose: () => void }) {
  const t = useOpenGeniText();
  return (
    <div className={LINE} data-lost-answer={props.lost.id}>
      <p className="line-clamp-2 min-w-0 flex-1 break-words">
        <span className="font-medium">{t("decisionCards.lostTitle")}.</span>{" "}
        {decisionCardLostWords(props.lost, t).instead}
      </p>
      <Close onClose={props.onClose} />
    </div>
  );
}

/** Something pressing that came while the person read another card. It stays until it is seen or closed. */
export function NewsLine(props: {
  card: DecisionCard;
  /** Where it is from, when that isn't the workspace on the page. */
  workspace?: string | null | undefined;
  onShow: () => void;
  onClose: () => void;
}) {
  const t = useOpenGeniText();
  const onceItStood = useOnceItStood();
  const now = decisionCardPriority(props.card) === 5;
  return (
    <div className={LINE}>
      <button
        type="button"
        onClick={onceItStood(props.onShow)}
        className="-ml-3 flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-[11px] pr-2 pl-3 text-left transition-colors duration-[120ms] hover:bg-og-hover"
      >
        <span className="min-w-0 flex-1">
          <span
            className={cn(
              "flex min-w-0 text-[12px] leading-4 font-medium",
              now ? "text-og-danger" : "text-og-fg-muted",
            )}
          >
            <span className="shrink-0">
              {t(now ? "decisionCards.newsNow" : "decisionCards.newsToday")}
            </span>
            {props.workspace ? (
              <span className="truncate whitespace-pre text-og-fg-muted">
                {" · "}
                {props.workspace}
              </span>
            ) : null}
          </span>
          <span className="block truncate font-medium">{props.card.title}</span>
        </span>
        <span className="shrink-0 font-semibold">{t("decisionCards.open")}</span>
      </button>
      <Close onClose={props.onClose} />
    </div>
  );
}

/** How long "Copied" stands on the button. */
const COPIED_MS = 1_600;

/**
 * An answer that didn't count: what it was about, what the person gave, what
 * happened instead, and their own words to copy. It looks as the notice about
 * a person's own version of an email, and stays until they put it away.
 */
export function LostAnswer(props: { lost: DecisionCardLost; onDismiss: () => void }) {
  const { lost, onDismiss } = props;
  const t = useOpenGeniText();
  const { did, instead, words } = decisionCardLostWords(lost, t);
  const title = t("decisionCards.lostTitle");
  const onceItStood = useOnceItStood();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <section
      aria-label={title}
      data-lost-answer={lost.id}
      className="og-root @container/decision rounded-[14px] border border-og-border bg-og-surface-1 px-4 pt-3 pb-3.5 text-og-fg"
    >
      <p className="flex min-w-0 items-center gap-1.5 text-[12px] leading-5 text-og-fg-muted">
        <MessageCircleXIcon aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="truncate font-medium">{lost.asked.title}</span>
      </p>
      <h2 className="mt-0.5 text-[16px] leading-[22px] font-semibold">{title}</h2>
      <p className="mt-1 text-[14px] leading-5 break-words">{instead}</p>
      {did ? (
        <p className="mt-1 text-[14px] leading-5 break-words text-og-fg-muted">
          {t("decisionCards.youWhat", { what: did })}
        </p>
      ) : null}
      {words ? (
        <p className="mt-2 max-h-[130px] overflow-y-auto overscroll-contain border-l-2 border-og-border-strong pl-3 text-[14px] leading-5 break-words whitespace-pre-wrap">
          {words}
        </p>
      ) : null}
      <DecisionActions pair className="mt-3">
        {words ? (
          <DecisionButton
            onClick={async () => {
              if (await copyTextToClipboard(words)) setCopied(true);
            }}
          >
            <span aria-live="polite">
              {t(copied ? "copyButton.copied" : "decisionCards.copyWords")}
            </span>
          </DecisionButton>
        ) : null}
        <DecisionButton onClick={onceItStood(onDismiss)}>
          {t("decisionCards.closeNotice")}
        </DecisionButton>
      </DecisionActions>
    </section>
  );
}

/** The person's own version of an email wasn't sent, as its chat says it. */
export function UnsentEmail(props: { entry: ToolReviewUnsent; onDismiss: () => void }) {
  const onceItStood = useOnceItStood();
  return (
    <div data-lost-answer={props.entry.id}>
      <Suspense fallback={null}>
        <UnsentNotice entry={props.entry} onDismiss={onceItStood(props.onDismiss)} />
      </Suspense>
    </div>
  );
}

/** Opens and closes without a jump; the card's buttons stay where they are. */
export function LineSlot({ children }: { children: ReactNode }) {
  const kept = useRef<ReactNode>(null);
  const on = Boolean(children);
  if (on) kept.current = children;
  return (
    <div
      role="status"
      {...inertProps(!on)}
      className={cn(
        "grid shrink-0 transition-[grid-template-rows,opacity] duration-[220ms] ease-og-out motion-reduce:transition-none",
        on ? "grid-rows-[1fr]" : "grid-rows-[0fr] opacity-0",
      )}
    >
      <div className="min-h-0 overflow-hidden">
        <div className="pb-2">{kept.current}</div>
      </div>
    </div>
  );
}
