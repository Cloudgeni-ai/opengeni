// One card of the deck: on top, waiting underneath, or on its way out. It
// follows a finger sideways, says what letting go will do, and leaves the way
// it was answered. A mouse never drags it, so its text can be selected.
import type { DecisionCard } from "@opengeni/sdk";
import { CheckIcon, LoaderCircleIcon, XIcon } from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
  type Ref,
} from "react";

import { answeredOnCard, useOpenRequest } from "../../../decision-card-open-request";
import type { RequestMove } from "../../../decision-card-requests";
import {
  DECISION_CARD_SWIPE_ANSWER_SHOWN,
  DECISION_CARD_SWIPE_ANSWERS,
  DECISION_CARD_SWIPE_NAME_GONE,
  decisionCardSwipeAnswer,
  type DecisionCardFill,
  type DecisionCardFilled,
  type DecisionCardWay,
} from "../../../decision-cards-model";
import { inertProps } from "../../../lib/inert";
import { prefersReducedMotion } from "../../../lib/motion";
import { useOpenGeniText } from "../../../messages";
import { Button } from "../../../ui/button";
import { useAppContext } from "../../app-context";
import { cn } from "../../lib/utils";
import { CARD_TITLE, CardText, DecisionCardBody, DecisionCardWho } from "./body";
import { useDecisionDeckHost } from "./host";
import { useOnlyInPlace, type InPlace } from "./in-place";
import { lineRoom, useMoreBelow } from "./more-below";
import { MoreBelowLine } from "./more-below-line";
import { DecisionCardPriorityMenu } from "./priority";

/** What a question and an approval look like: only a stack that holds one needs it. */
export const loadRequestBody = () => import("./request");
const RequestBody = lazy(loadRequestBody);

export type CardMode = "current" | "behind" | "leaving";

/** What a swipe that way does; null when it does nothing. */
export type SwipeSide = {
  label: string;
  icon: "check" | "x";
  /** `card` as it was when the finger took hold of it; false when it answers nothing. */
  onAnswer: (card: DecisionCard) => boolean;
  /** What it does instead, until what it would send has been on screen. */
  first?: (() => void) | undefined;
} | null;

const AWAY: Record<DecisionCardWay, string> = {
  right: "translate3d(calc(60% + 50vw), 0, 0) rotate(10deg)",
  left: "translate3d(calc(-60% - 50vw), 0, 0) rotate(-10deg)",
  up: "translate3d(0, -118%, 0) scale(0.94)",
  down: "translate3d(0, 118%, 0) scale(0.94)",
};
const LEAVE = "cubic-bezier(0.3, 0, 0.6, 1)";
const SETTLE = "cubic-bezier(0.22, 1, 0.36, 1)";
/** How far a card gives when there is nothing to answer that way. */
const RESISTANCE = 0.18;
/** Drags from the screen's edge belong to the browser's back gesture. */
const SCREEN_EDGE = 24;

/** Something inside the card that a finger scrolls sideways itself. */
function scrollsSideways(target: Element, card: Element): boolean {
  for (let node: Element | null = target; node && node !== card; node = node.parentElement) {
    if (node.scrollWidth <= node.clientWidth + 1) continue;
    const { overflowX } = getComputedStyle(node);
    if (overflowX === "auto" || overflowX === "scroll") return true;
  }
  return false;
}

function Flag(props: { side: "right" | "left"; swipe: SwipeSide; ready: boolean }) {
  const { ready, side, swipe } = props;
  if (!swipe) return null;
  const Icon = swipe.icon === "check" ? CheckIcon : XIcon;
  return (
    <div
      aria-hidden="true"
      style={{ opacity: `var(--card-${side}, 0)` }}
      className={cn(
        "pointer-events-none absolute top-3 z-10 flex min-h-9 max-w-[80%] items-center gap-2 rounded-full border py-1.5 pr-[18px] pl-3.5 text-[15px] leading-5 font-semibold",
        "transition-colors duration-100",
        side === "right" ? "left-3.5" : "right-3.5",
        ready
          ? "border-og-accent bg-og-accent text-og-accent-fg"
          : "border-og-border-strong bg-og-surface-1 text-og-fg",
      )}
    >
      <Icon className="size-[18px] shrink-0" />
      <span className="truncate">{swipe.label}</span>
    </div>
  );
}

/** A question or an approval, as its own chat asks it. */
function RequestMiddle(props: {
  card: DecisionCard;
  attempt: number;
  onMove: (move: RequestMove) => Promise<void>;
}) {
  const { card } = props;
  const t = useOpenGeniText();
  const { onStale, wide } = useDecisionDeckHost();
  const { client } = useAppContext();
  const { request, retry } = useOpenRequest(client, card);
  const state = request?.state ?? "loading";
  useEffect(() => {
    if (state === "gone") onStale();
  }, [onStale, state]);
  const around = (children: ReactNode) => (
    <div
      aria-busy={state === "loading" ? "true" : undefined}
      className={cn(
        "flex min-h-0 flex-1 flex-col items-start gap-3.5 overflow-y-auto overscroll-contain pt-1.5 pb-5 group-data-below/page:overflow-y-hidden",
        wide ? "px-7" : "px-5",
      )}
    >
      <h2 className={CARD_TITLE}>{card.title}</h2>
      {card.body ? <CardText card={card} /> : null}
      {children}
    </div>
  );
  // The chat's own words take the place of these as soon as they are here.
  const waiting = around(
    <LoaderCircleIcon
      aria-hidden="true"
      className="size-[18px] text-og-fg-muted motion-safe:animate-og-tw-spin"
    />,
  );
  if (request?.state === "open") {
    return (
      <Suspense fallback={waiting}>
        <RequestBody key={props.attempt} card={card} open={request.open} onMove={props.onMove} />
      </Suspense>
    );
  }
  if (state === "failed") {
    return around(
      <>
        <p role="alert" className="text-[15px] leading-[21px] text-og-fg-muted">
          {t("decisionCards.couldnTLoadRequest")}
        </p>
        <Button
          type="button"
          variant="outline"
          className="pointer-coarse:h-11 pointer-coarse:rounded-[12px]"
          onClick={retry}
        >
          {t("decisionCards.tryAgain")}
        </Button>
      </>,
    );
  }
  if (state === "gone") {
    return around(
      <p role="status" className="text-[15px] leading-[21px] text-og-fg-muted">
        {t("decisionCards.requestGone")}
      </p>,
    );
  }
  return waiting;
}

export type DecisionCardViewProps = {
  card: DecisionCard;
  mode: CardMode;
  /** Where it goes when it leaves. */
  way: DecisionCardWay | null;
  /** Where it comes back from after an undo. */
  enter: DecisionCardWay | null;
  /** When a press on the card on top counts. */
  inPlace: InPlace;
  /** Sideways drags answer only while the plain buttons are showing. */
  swipes: boolean;
  yes: SwipeSide;
  no: SwipeSide;
  choiceId: string | null;
  onPick: (choiceId: string) => void;
  /** What the controls in its own HTML say; null until that is drawn. */
  fill: DecisionCardFill | null;
  onFill: (filled: DecisionCardFilled | null) => void;
  /** Which version's own HTML has its room. */
  onRoom: (cardId: string, revision: number | null) => void;
  onGone: () => void;
  /** Answers a question or an approval; resolves once its chat has the answer. */
  onRequestMove: (move: RequestMove) => Promise<void>;
  /** Taken back this many times: its form starts over, with what was typed. */
  attempt: number;
  /** The footer shows something other than the card's buttons. */
  panelOpen: boolean;
  footer: ReactNode;
  ref?: Ref<HTMLElement> | undefined;
};

type Drag = {
  id: number;
  x: number;
  y: number;
  at: number;
  on: boolean;
  dx: number;
  /** The version it was when it was taken hold of; the agent may change it under the finger. */
  card: DecisionCard;
};

export function DecisionCardView(props: DecisionCardViewProps) {
  const { card, enter, inPlace, mode, way } = props;
  /** What a swipe to the right answers now. */
  const yes = props.yes?.first ? null : props.yes;
  const { wide } = useDecisionDeckHost();
  const root = useRef<HTMLElement | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  /** Where it was when it was called back halfway out. */
  const caught = useRef<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [ready, setReady] = useState(false);
  const below = useMoreBelow(
    useCallback(() => scroller.current, []),
    { version: `${card.id}:${card.revision}` },
  );
  /** Which version's own HTML has its room: what stands under it shows only then. */
  const [room, setRoom] = useState<number | null>(null);
  const { onRoom: tellRoom } = props;
  const onRoom = useCallback(
    (cardId: string, revision: number | null) => {
      setRoom(revision);
      tellRoom(cardId, revision);
    },
    [tellRoom],
  );
  const tells = below.line && !(card.html && room !== card.revision);
  const asks = answeredOnCard(card);
  const only = useOnlyInPlace(inPlace);
  const round = card.request?.round;
  useLayoutEffect(() => {
    if (mode === "current") inPlace.begin();
  }, [card.revision, inPlace, mode, round]);

  const place = (dx: number) => {
    const node = root.current;
    if (!node) return;
    const side = dx > 0 ? yes : props.no;
    const shown = side ? dx : dx * RESISTANCE;
    const span = DECISION_CARD_SWIPE_ANSWER_SHOWN - DECISION_CARD_SWIPE_NAME_GONE;
    const past = (Math.abs(dx) - DECISION_CARD_SWIPE_NAME_GONE) / span;
    const flag = side ? Math.min(1, Math.max(0, past)) : 0;
    const who = side ? Math.max(0, 1 - Math.abs(dx) / DECISION_CARD_SWIPE_NAME_GONE) : 1;
    node.style.transform = dx ? `translate3d(${shown}px, 0, 0) rotate(${shown * 0.018}deg)` : "";
    node.style.setProperty("--card-right", String(dx > 0 ? flag : 0));
    node.style.setProperty("--card-left", String(dx < 0 ? flag : 0));
    node.style.setProperty("--card-who", String(who));
    setReady(side !== null && Math.abs(dx) >= DECISION_CARD_SWIPE_ANSWERS);
  };

  /** On its way out it keeps its size, whatever room the next one gets. */
  const height = useRef(0);
  useLayoutEffect(() => {
    const node = root.current;
    if (!node) return;
    if (mode === "current") height.current = node.offsetHeight;
    const keeps = mode === "leaving" && height.current > 0;
    node.style.height = keeps ? `${height.current}px` : "";
    node.style.bottom = keeps ? "auto" : "";
  });

  const gone = useRef(props.onGone);
  gone.current = props.onGone;
  useLayoutEffect(() => {
    const node = root.current;
    if (!node) return;
    if (mode === "leaving" && way) {
      const calm = prefersReducedMotion();
      const play = node.animate(
        calm
          ? [{ opacity: 1 }, { opacity: 0 }]
          : [{ transform: node.style.transform || "none" }, { transform: AWAY[way] }],
        {
          duration: calm ? 120 : way === "left" || way === "right" ? 260 : 300,
          easing: LEAVE,
          fill: "forwards",
        },
      );
      play.onfinish = () => gone.current();
      return () => {
        if (!calm) caught.current = getComputedStyle(node).transform;
        play.onfinish = null;
        play.cancel();
      };
    }
    if (mode !== "current") return;
    for (const name of ["transform", "--card-right", "--card-left", "--card-who"]) {
      node.style.removeProperty(name);
    }
    setReady(false);
    const from = caught.current ?? (enter ? AWAY[enter] : null);
    caught.current = null;
    if (!from) return;
    node.animate(
      prefersReducedMotion()
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [{ transform: from }, { transform: "none" }],
      { duration: prefersReducedMotion() ? 120 : 280, easing: SETTLE },
    );
    // Only when it changes place.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, way]);

  const begin = (event: PointerEvent) => {
    const target = event.target as Element;
    if (mode !== "current" || !props.swipes || event.pointerType === "mouse") return;
    if (!event.isPrimary) {
      // A second finger is a pinch, not an answer.
      if (drag.current?.on) end(event, true);
      drag.current = null;
      return;
    }
    if (event.clientX < SCREEN_EDGE || scrollsSideways(target, event.currentTarget)) return;
    drag.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      at: event.timeStamp,
      on: false,
      dx: 0,
      card,
    };
  };
  const follow = (event: PointerEvent) => {
    const now = drag.current;
    if (!now || now.id !== event.pointerId) return;
    const dx = event.clientX - now.x;
    const dy = event.clientY - now.y;
    if (!now.on) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) {
        drag.current = null;
        return;
      }
      if (Math.abs(dx) <= 10 || Math.abs(dx) <= Math.abs(dy) * 1.2) return;
      now.on = true;
      setDragging(true);
      root.current?.setPointerCapture?.(event.pointerId);
    }
    now.dx = dx;
    place(dx);
  };
  const end = (event: PointerEvent, cancelled = false) => {
    const now = drag.current;
    if (!now) return;
    drag.current = null;
    if (!now.on) return;
    setDragging(false);
    const speed = now.dx / Math.max(1, event.timeStamp - now.at);
    const to = cancelled ? null : decisionCardSwipeAnswer(now.dx, speed);
    const side = to === "right" ? yes : to === "left" ? props.no : null;
    if (to === "right") props.yes?.first?.();
    if (!side?.onAnswer(now.card)) place(0);
  };

  const live = mode === "current";
  const who = (
    <div
      className="flex min-w-0 items-center justify-between gap-3"
      style={{ opacity: "var(--card-who, 1)" }}
    >
      <DecisionCardWho card={card} />
      <DecisionCardPriorityMenu card={card} />
    </div>
  );
  return (
    <article
      ref={(node) => {
        root.current = node;
        const { ref } = props;
        if (typeof ref === "function") ref(node);
        else if (ref) ref.current = node;
      }}
      {...inertProps(!live)}
      tabIndex={-1}
      aria-label={card.title}
      data-decision-card={card.id}
      data-mode={mode}
      data-panel={props.panelOpen ? "true" : undefined}
      {...only}
      onPointerDown={begin}
      onPointerMove={follow}
      onPointerUp={end}
      onPointerCancel={(event) => end(event, true)}
      onClickCapture={(event) => {
        only.onClickCapture(event);
        // The click that ends a drag is not a press.
        if (root.current?.style.transform) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      className={cn(
        "group/card absolute inset-0 flex flex-col overflow-hidden rounded-[20px] border border-og-border bg-og-surface-1 outline-hidden",
        // The scrolling text too, or the browser keeps sideways drags for itself.
        !asks && "touch-pan-y **:touch-pan-y [&_pre]:touch-auto",
        live ? "z-[2]" : mode === "leaving" ? "z-[3]" : "z-[1] scale-[0.965]",
        dragging || mode === "leaving"
          ? "shadow-og-lg select-none"
          : "transition-[transform,scale] duration-[240ms] ease-og-out",
      )}
    >
      <Flag side="right" swipe={yes} ready={ready} />
      <Flag side="left" swipe={props.no} ready={ready} />
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col transition-opacity duration-200",
          mode === "behind" && "opacity-40",
        )}
      >
        {asks ? (
          <>
            <div className={cn("shrink-0 pb-2", wide ? "px-7 pt-6" : "px-5 pt-[18px]")}>{who}</div>
            <RequestMiddle card={card} attempt={props.attempt} onMove={props.onRequestMove} />
          </>
        ) : (
          <>
            <div
              ref={scroller}
              data-decision-card-scroller
              style={lineRoom(tells)}
              className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain [container-type:size] group-data-below/page:overflow-y-hidden"
            >
              <DecisionCardBody
                card={card}
                live={live}
                who={who}
                choiceId={props.choiceId}
                onPick={props.onPick}
                fill={props.fill}
                onFill={props.onFill}
                onRoom={onRoom}
              />
            </div>
            {tells ? (
              <MoreBelowLine
                choices={below.choices.filter((id) => id !== props.choiceId).length}
                onPress={below.onMore}
              />
            ) : null}
          </>
        )}
        <div
          className={cn(
            "relative max-h-[80%] shrink-0 overflow-y-auto border-t transition-colors duration-[120ms]",
            below.more && !tells ? "border-og-border" : "border-transparent",
            wide ? "px-7 pb-6" : "px-4 pb-4",
            // Right under the buttons of a question or an approval, which keep room for their focus ring.
            asks && !props.panelOpen ? "pt-1" : wide ? "pt-4" : "pt-3",
          )}
        >
          {props.footer}
        </div>
      </div>
    </article>
  );
}
