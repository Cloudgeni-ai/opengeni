// What the person does with a card, under its text: the buttons, when it
// should come back, and a written or spoken answer. The later, write and speak
// panels replace the buttons in place, so the card stays in view.
import type { DecisionCard } from "@opengeni/sdk";
import {
  ArrowUpIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  Clock3Icon,
  LoaderCircleIcon,
  MicIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";

import { answeredOnCard, useOpenRequest } from "../../../decision-card-open-request";
import { isRequestCard, questionMove, requestWordsMove } from "../../../decision-card-requests";
import {
  decisionCardAwayDay,
  decisionCardAwayOptions,
  decisionCardDismissible,
  decisionCardHeldBack,
  decisionCardMonth,
  decisionCardLeansNo,
  decisionCardNo,
  decisionCardTime,
  decisionCardYes,
  type DecisionCardAwayOption,
  type DecisionCardFill,
  type DecisionCardMove,
} from "../../../decision-cards-model";
import { humanInputAgentMayDecide } from "../../../human-input-model";
import { useOpenGeniText } from "../../../messages";
import { Button } from "../../../ui/button";
import { useDelayedFlag } from "../../../ui/content-swap";
import { useAppContext } from "../../app-context";
import { Link } from "../../lib/navigation";
import { cn } from "../../lib/utils";
import { decisionCardChat, useDecisionDeckHost } from "./host";
import type { DecisionCardVoice } from "./voice";

export type DecisionCardPanel = "none" | "write" | "speak" | "later";

export type DecisionCardFooterProps = {
  card: DecisionCard;
  /** The choice picked on the card, when it has choices. */
  choiceId: string | null;
  /** What the controls in its own HTML say; null until that is drawn. */
  fill: DecisionCardFill | null;
  panel: DecisionCardPanel;
  onPanel: (panel: DecisionCardPanel) => void;
  onMove: (move: DecisionCardMove) => void;
  /** Leaves what the agent chose; set while that answer is being changed. */
  onLeave?: (() => void) | undefined;
  /** The person opened the panel, so the keyboard goes there. */
  focusPanel: boolean;
  /** What is written on this card and not sent. */
  text: string;
  onText: (text: string) => void;
  /** Speaking an answer; null where the workspace can't transcribe. */
  voice: DecisionCardVoice | null;
};

const PANEL =
  "flex flex-col gap-2.5 animate-in fade-in-0 slide-in-from-bottom-2 duration-[180ms] ease-og-out";
const ROUND =
  "grid size-9 shrink-0 cursor-pointer place-items-center rounded-full border border-og-primary-border bg-og-primary text-og-primary-fg transition-colors duration-[120ms] hover:bg-og-primary-hover disabled:cursor-default disabled:opacity-40 [&_svg]:size-[18px]";
const TILE =
  "cursor-pointer rounded-[12px] bg-og-surface-2 px-3.5 text-left transition-colors duration-[120ms] hover:bg-og-surface-3";

/** Two share a line; long labels wrap inside. */
function useAct(): string {
  const { wide } = useDecisionDeckHost();
  return cn(
    "h-auto min-w-0 rounded-[12px] px-4 py-2 text-[15px] leading-5 whitespace-normal active:scale-[0.985]",
    wide ? "min-h-11" : "min-h-12",
  );
}

/** Moves the keyboard into a panel that just replaced the buttons. */
function useFocusFirst<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useLayoutEffect(() => ref.current?.focus({ preventScroll: true }), []);
  return ref;
}

function PanelHead(props: {
  title: string;
  onClose: () => void;
  /** Closing throws away what is written, and says so. */
  discards?: boolean | undefined;
}) {
  const { onClose, title } = props;
  const t = useOpenGeniText();
  if (props.discards) {
    return (
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-base leading-6 font-semibold text-og-fg">{title}</h3>
        <button
          type="button"
          onClick={onClose}
          className="-my-1.5 -mr-2.5 h-11 shrink-0 cursor-pointer rounded-[10px] px-2.5 text-[15px] leading-5 font-medium text-og-fg-muted transition-colors duration-[120ms] hover:text-og-fg"
        >
          {t("decisionCards.discardRecording")}
        </button>
      </div>
    );
  }
  return (
    <div className="flex items-center justify-between gap-3">
      <h3 className="text-base leading-6 font-semibold text-og-fg">{title}</h3>
      <button
        type="button"
        aria-label={t("decisionCards.close")}
        onClick={onClose}
        className="-my-1.5 -mr-2.5 grid size-11 shrink-0 cursor-pointer place-items-center rounded-[10px] text-og-fg-muted transition-colors duration-[120ms] hover:text-og-fg"
      >
        <XIcon aria-hidden="true" className="size-[18px]" />
      </button>
    </div>
  );
}

export function DecisionCardFooter(props: DecisionCardFooterProps) {
  switch (props.panel) {
    case "later":
      return <LaterPanel {...props} />;
    case "write":
      return <WritePanel {...props} />;
    case "speak":
      return props.voice ? (
        <SpeakPanel {...props} voice={props.voice} />
      ) : (
        <WritePanel {...props} />
      );
    case "none":
      if (answeredOnCard(props.card)) return <RequestButtons {...props} />;
      return isRequestCard(props.card) ? <InChat {...props} /> : <Buttons {...props} />;
  }
}

/** Characters of a label that fit on one line of a half-width button on a phone. */
const HALF_FITS = 16;

function LaterButton({ onPanel }: Pick<DecisionCardFooterProps, "onPanel">) {
  const t = useOpenGeniText();
  return (
    <Button
      type="button"
      variant="outline"
      className={cn(useAct(), "[&_svg]:text-og-fg-muted")}
      onClick={() => onPanel("later")}
    >
      <Clock3Icon aria-hidden="true" />
      {t("decisionCards.later")}
    </Button>
  );
}

/** Closes the card without an answer, where that is one of the ways out. */
function DismissButton({ card, onMove }: Pick<DecisionCardFooterProps, "card" | "onMove">) {
  const t = useOpenGeniText();
  const act = useAct();
  if (!decisionCardDismissible(card)) return null;
  return (
    <Button
      type="button"
      variant="outline"
      className={act}
      onClick={() => onMove({ kind: "dismiss" })}
    >
      {t("decisionCards.dismiss")}
    </Button>
  );
}

/** Opens the field for the person's own words, or the microphone. */
function WordsPill(
  props: Pick<DecisionCardFooterProps, "onPanel" | "voice"> & { label: string; begun?: string },
) {
  const { begun, label, onPanel, voice } = props;
  const t = useOpenGeniText();
  const { wide } = useDecisionDeckHost();
  return (
    // Beside the microphone, not around it: a screen reader reaches both.
    <div className="flex min-w-0 grow basis-[150px] items-center rounded-full bg-og-surface-2 pr-1.5 transition-colors duration-[120ms] has-[[data-write]:hover]:bg-og-surface-3">
      <button
        type="button"
        data-write
        onClick={() => onPanel("write")}
        className={cn(
          "min-w-0 flex-1 cursor-text truncate rounded-full pr-2 pl-[18px] text-left text-[15px] leading-5",
          begun ? "text-og-fg" : "text-og-fg-muted",
          wide ? "min-h-11" : "min-h-12",
        )}
      >
        {/* Words begun and not sent stay in sight, so nobody thinks they are gone. */}
        {begun ? (
          <>
            <span className="sr-only">{label}: </span>
            {begun}
          </>
        ) : (
          label
        )}
      </button>
      {voice ? (
        <button
          type="button"
          aria-label={t("decisionCards.speak")}
          title={t("decisionCards.speak")}
          onClick={() => onPanel("speak")}
          className={ROUND}
        >
          <MicIcon aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

/** Under a question's or an approval's own buttons: what isn't an answer to it. */
function RequestButtons({ card, onMove, onPanel, voice }: DecisionCardFooterProps) {
  const t = useOpenGeniText();
  const act = useAct();
  const { client } = useAppContext();
  const { request } = useOpenRequest(client, card);
  const open = request?.state === "open" ? request.open : null;
  const question = open?.kind === "question" ? open.request : null;
  const pass = (label: string, response: Parameters<typeof questionMove>[1]) => (
    <Button
      type="button"
      variant="outline"
      className={cn(act, "grow basis-[140px]")}
      onClick={() => question && onMove(questionMove(question, response, t))}
    >
      {label}
    </Button>
  );
  return (
    <div className="flex flex-wrap gap-2.5">
      <LaterButton onPanel={onPanel} />
      {question && humanInputAgentMayDecide(question)
        ? pass(t("decisionCards.letTheAgentDecide"), { outcome: "skipped", agentDecides: true })
        : question?.allowSkip
          ? pass(t("decisionCards.skip"), { outcome: "skipped" })
          : null}
      {open && requestWordsMove(open, "?", t) ? (
        <WordsPill label={wordsLabel(card, t)} onPanel={onPanel} voice={voice} />
      ) : null}
    </div>
  );
}

/** An app to connect, or a paused goal: what it needs is done in its chat. */
function InChat({ card, onMove, onPanel }: DecisionCardFooterProps) {
  const t = useOpenGeniText();
  return (
    <div className="flex flex-wrap gap-2.5">
      <LaterButton onPanel={onPanel} />
      <DismissButton card={card} onMove={onMove} />
      <Button asChild className={cn(useAct(), "grow")}>
        <Link {...decisionCardChat(card)}>{t("decisionCards.openChat")}</Link>
      </Button>
    </div>
  );
}

/**
 * What the card's own controls say, so the person sees what a yes takes along.
 * Without a button, what goes with their own words: only what they changed.
 */
function GoesWith({ button, fill }: { button?: string; fill: DecisionCardFill | null }) {
  const t = useOpenGeniText();
  const { wide } = useDecisionDeckHost();
  const goes = fill !== null && !fill.failed && (button !== undefined || fill.edited);
  const problem = goes && button !== undefined ? fill.problem : null;
  const said = goes ? fill.said : "";
  const words = useRef<HTMLParagraphElement>(null);
  const [cut, setCut] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const node = words.current;
    if (!node || open) return;
    const measure = () => setCut(node.scrollHeight > node.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(measure);
    watch.observe(node);
    return () => watch.disconnect();
  }, [button, open, problem, said]);
  const all = open && !problem && said ? fill!.lines : null;
  return (
    <div
      className={cn(
        "text-[14px] leading-[19px] has-[>p:empty]:hidden",
        button !== undefined && !wide && "px-1",
      )}
    >
      {/* Always there, or a screen reader isn't told what changes in it. */}
      <p
        ref={words}
        role="status"
        data-decision-card-goes-with
        className="line-clamp-3 break-words text-og-fg"
      >
        {problem ? (
          <span className="text-og-danger">{problem}</span>
        ) : said ? (
          <>
            <span className="text-og-fg-muted">
              {button === undefined
                ? t("decisionCards.goesWithWords")
                : t("decisionCards.goesWith", { button })}{" "}
            </span>
            {all ? null : said}
          </>
        ) : null}
      </p>
      {all ? (
        <ul className="mt-1 max-h-[min(218px,24dvh)] touch-pan-y overflow-y-auto overscroll-contain text-og-fg">
          {all.map((line, at) => (
            // They have no other name, and stay in the page's own order.
            // oxlint-disable-next-line react/no-array-index-key
            <li key={at} className="py-0.5 break-words">
              {line}
            </li>
          ))}
        </ul>
      ) : null}
      {all || (cut && !problem) ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="-mx-1 cursor-pointer rounded-[6px] px-1 py-1 font-medium text-og-fg-muted transition-colors duration-[120ms] hover:text-og-fg pointer-coarse:-mb-2.5 pointer-coarse:min-h-11"
        >
          {open
            ? t("decisionCards.goesWithLess")
            : (fill?.lines.length ?? 0) > 1
              ? t("decisionCards.goesWithAllCount", { count: fill!.lines.length })
              : t("decisionCards.goesWithAll")}
        </button>
      ) : null}
    </div>
  );
}

/** What the person's own words are for on this card. */
function wordsLabel(card: DecisionCard, t: ReturnType<typeof useOpenGeniText>): string {
  return t(
    card.request?.kind === "approval"
      ? "decisionCards.sayWhatToChange"
      : card.wordsOnly
        ? "decisionCards.yourAnswer"
        : "decisionCards.sayWhatYouWant",
  );
}

function Buttons(props: DecisionCardFooterProps) {
  const { card, choiceId, fill, onLeave, onMove, onPanel, text, voice } = props;
  const t = useOpenGeniText();
  const { wide } = useDecisionDeckHost();
  const act = useAct();
  const yes = decisionCardYes(card, choiceId, t, decisionCardHeldBack(card, fill));
  const no = decisionCardNo(card);
  const leansNo = decisionCardLeansNo(card, choiceId);
  const begun = text.trim();
  const drawing = Boolean(card.html) && !fill;
  const slow = useDelayedFlag(drawing, 1_000);
  // Halves while both labels fit in one; a longer one takes the room it needs.
  const long = !wide && Math.max(yes.label.length, no?.label.length ?? 0) > HALF_FITS;
  const half = cn(act, "grow", long ? "basis-auto" : "basis-[calc(50%-5px)]");
  return (
    <div className="flex flex-col gap-2.5">
      {card.html && !card.wordsOnly ? <GoesWith button={yes.label} fill={fill} /> : null}
      {no || !card.wordsOnly ? (
        <div className={cn("flex gap-2.5", long && "flex-wrap")}>
          {no ? (
            <Button
              type="button"
              variant={leansNo ? "default" : "outline"}
              className={half}
              onClick={() => onMove(no.move)}
            >
              {no.label}
            </Button>
          ) : null}
          {card.wordsOnly ? null : (
            <Button
              type="button"
              variant={leansNo ? "outline" : "default"}
              // Not dimmed for the moment before the card's own HTML is here.
              className={cn(half, drawing && !slow && "disabled:opacity-100")}
              disabled={yes.move === null}
              onClick={() => {
                if (yes.move) onMove(yes.move);
              }}
            >
              {yes.label}
            </Button>
          )}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2.5">
        {onLeave ? (
          <Button type="button" variant="outline" className={act} onClick={onLeave}>
            {t("decisionCards.leaveIt")}
          </Button>
        ) : (
          <>
            <LaterButton onPanel={onPanel} />
            <DismissButton card={card} onMove={onMove} />
          </>
        )}
        <WordsPill label={wordsLabel(card, t)} begun={begun} onPanel={onPanel} voice={voice} />
      </div>
    </div>
  );
}

const OPTION_LABEL = {
  hours: "decisionCards.inTwoHours",
  tonight: "decisionCards.tonight",
  tomorrow: "decisionCards.tomorrow",
  week: "decisionCards.inAWeek",
  month: "decisionCards.inAMonth",
} as const satisfies Record<DecisionCardAwayOption["key"], string>;

function LaterPanel({ card, onMove, onPanel }: DecisionCardFooterProps) {
  const t = useOpenGeniText();
  const [calendar, setCalendar] = useState(false);
  const [now] = useState(() => new Date());
  const first = useFocusFirst<HTMLButtonElement>();
  const putAway = (until: Date) => onMove({ kind: "away", until: until.toISOString() });
  const day = new Intl.DateTimeFormat(t.locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
  if (calendar) {
    return (
      <div key="calendar" className={PANEL}>
        <PanelHead title={t("decisionCards.anotherDay")} onClose={() => setCalendar(false)} />
        <Calendar from={now} onPick={(picked) => putAway(decisionCardAwayDay(picked))} />
      </div>
    );
  }
  return (
    <div key="options" className={PANEL}>
      <PanelHead title={t("decisionCards.bringItBack")} onClose={() => onPanel("none")} />
      <div className="grid grid-cols-2 gap-2">
        {decisionCardAwayOptions(now, card.decideBy).map((option, index) => (
          <button
            key={option.key}
            ref={index === 0 ? first : undefined}
            type="button"
            onClick={() => putAway(option.until)}
            className={cn(TILE, "min-h-14 py-2")}
          >
            <span className="block text-[15px] leading-5 font-medium text-og-fg">
              {t(OPTION_LABEL[option.key])}
            </span>
            <span
              className={cn(
                "block text-[13px] leading-[18px]",
                option.tooLate ? "text-og-danger" : "text-og-fg-muted",
              )}
            >
              {option.tooLate
                ? t("decisionCards.tooLateBy")
                : option.key === "week" || option.key === "month"
                  ? day.format(option.until)
                  : decisionCardTime(option.until, t)}
            </span>
          </button>
        ))}
      </div>
      <button
        type="button"
        onClick={() => setCalendar(true)}
        className={cn(
          TILE,
          "flex min-h-12 items-center justify-between text-[15px] leading-5 font-medium text-og-fg",
        )}
      >
        {t("decisionCards.anotherDay")}
        <ChevronRightIcon aria-hidden="true" className="size-[18px] text-og-fg-muted" />
      </button>
    </div>
  );
}

const dayKey = (day: Date) => `${day.getFullYear()}-${day.getMonth()}-${day.getDate()}`;
const addDays = (day: Date, days: number) =>
  new Date(day.getFullYear(), day.getMonth(), day.getDate() + days);

/** One month at a time, laid out as the person's own calendar is. */
function Calendar({ from, onPick }: { from: Date; onPick: (day: Date) => void }) {
  const t = useOpenGeniText();
  const [first] = useState(() => addDays(from, 1));
  /** The day the arrow keys are on; the month shown is its month. */
  const [day, setDay] = useState(first);
  const byKey = useRef(true);
  const grid = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!byKey.current) return;
    grid.current?.querySelector<HTMLElement>(`[data-day="${dayKey(day)}"]`)?.focus();
  }, [day]);
  const shown = decisionCardMonth(day, t);
  const long = new Intl.DateTimeFormat(t.locale, { dateStyle: "full" });
  const go = (to: Date, key: boolean) => {
    byKey.current = key;
    setDay(to < first ? first : to);
  };
  /** The same day of another month, or that month's last day. */
  const turn = (by: number, key: boolean) => {
    const last = new Date(day.getFullYear(), day.getMonth() + by + 1, 0).getDate();
    go(
      new Date(day.getFullYear(), day.getMonth() + by, Math.min(key ? day.getDate() : 1, last)),
      key,
    );
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key];
    if (step !== undefined) go(addDays(day, step), true);
    else if (event.key === "PageUp") turn(-1, true);
    else if (event.key === "PageDown") turn(1, true);
    else return;
    event.preventDefault();
  };
  const arrow =
    "grid size-11 cursor-pointer place-items-center rounded-[10px] text-og-fg transition-colors duration-[120ms] hover:bg-og-hover disabled:cursor-default disabled:opacity-30 disabled:hover:bg-transparent";
  const atFirst = day.getFullYear() === first.getFullYear() && day.getMonth() === first.getMonth();
  return (
    <div className="mx-auto w-full max-w-[400px]">
      <div className="-mx-2 flex items-center">
        <button
          type="button"
          aria-label={t("decisionCards.previousMonth")}
          disabled={atFirst}
          onClick={() => turn(-1, false)}
          className={arrow}
        >
          <ChevronLeftIcon aria-hidden="true" className="size-[18px]" />
        </button>
        <p
          aria-live="polite"
          className="flex-1 text-center text-[15px] leading-5 font-medium text-og-fg"
        >
          {shown.title}
        </p>
        <button
          type="button"
          aria-label={t("decisionCards.nextMonth")}
          onClick={() => turn(1, false)}
          className={arrow}
        >
          <ChevronRightIcon aria-hidden="true" className="size-[18px]" />
        </button>
      </div>
      <div ref={grid} role="grid" aria-label={shown.title} onKeyDown={onKeyDown}>
        <div role="row" className="grid grid-cols-7">
          {shown.weekdays.map((weekday) => (
            <span
              key={weekday.long}
              role="columnheader"
              aria-label={weekday.long}
              className="grid h-6 place-items-center text-xs text-og-fg-muted"
            >
              {weekday.short}
            </span>
          ))}
        </div>
        {shown.weeks.map((week, row) => (
          // A month's weeks never change places.
          // oxlint-disable-next-line react/no-array-index-key
          <div key={row} role="row" className="grid grid-cols-7">
            {week.map((each, column) => (
              <span
                // oxlint-disable-next-line react/no-array-index-key
                key={column}
                role="gridcell"
                className="grid h-10 place-items-center"
              >
                {each ? (
                  <button
                    type="button"
                    data-day={dayKey(each)}
                    tabIndex={dayKey(each) === dayKey(day) ? 0 : -1}
                    aria-label={long.format(each)}
                    disabled={each < first}
                    onClick={() => onPick(each)}
                    className="grid size-[38px] cursor-pointer place-items-center rounded-full text-[15px] font-medium text-og-fg tabular-nums transition-colors duration-[120ms] hover:bg-og-surface-3 disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent"
                  >
                    {each.getDate()}
                  </button>
                ) : null}
              </span>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

function WritePanel(props: DecisionCardFooterProps) {
  const { card, fill, focusPanel, onMove, onPanel, onText, text, voice } = props;
  const t = useOpenGeniText();
  const input = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const node = input.current;
    if (!node || !focusPanel) return;
    node.focus({ preventScroll: true });
    node.setSelectionRange(node.value.length, node.value.length);
    // Only when it opens.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const words = text.trim();
  // Nobody approves with a condition in this field that never reaches the
  // agent: the buttons come back when the words are sent or thrown away.
  const holds = Boolean(words) && isRequestCard(card);
  const send = () => {
    if (words) onMove({ kind: "answer", answer: "words", text: words });
  };
  return (
    <div className={PANEL}>
      <PanelHead
        title={wordsLabel(card, t)}
        discards={holds}
        onClose={() => {
          if (holds) onText("");
          onPanel("none");
        }}
      />
      {card.html ? <GoesWith fill={fill} /> : null}
      <div className="flex min-h-12 items-end gap-2 rounded-[24px] border border-og-border-strong pr-1.5 pl-[18px] transition-colors duration-[120ms] focus-within:border-og-accent">
        <textarea
          ref={input}
          value={text}
          rows={1}
          aria-label={t("decisionCards.yourAnswer")}
          placeholder={t("decisionCards.writeAnything")}
          onChange={(event) => onText(event.target.value)}
          onKeyDown={(event) => {
            // Enter sends, as in the chat; on a phone it makes a new line.
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            const touch = window.matchMedia?.("(pointer: coarse)").matches ?? false;
            if (touch && !event.metaKey && !event.ctrlKey) return;
            event.preventDefault();
            send();
          }}
          className="max-h-28 min-w-0 flex-1 resize-none self-center bg-transparent py-3 text-base leading-[22px] text-og-fg outline-hidden! field-sizing-content placeholder:text-og-fg-muted"
        />
        <span className="flex h-[46px] items-center">
          {words || !voice ? (
            <button
              type="button"
              aria-label={t("decisionCards.send")}
              title={t("decisionCards.send")}
              disabled={!words}
              onClick={send}
              className={ROUND}
            >
              <ArrowUpIcon aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              aria-label={t("decisionCards.speak")}
              title={t("decisionCards.speak")}
              onClick={() => onPanel("speak")}
              className={ROUND}
            >
              <MicIcon aria-hidden="true" />
            </button>
          )}
        </span>
      </div>
    </div>
  );
}

function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

function RecordingClock({ startedAt }: { startedAt: number | null }) {
  const t = useOpenGeniText();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);
  const time = clock(startedAt === null ? 0 : (now - startedAt) / 1_000);
  return (
    <span
      role="timer"
      aria-label={t("decisionCards.recording", { time })}
      className="text-[14px] font-medium text-og-fg-muted tabular-nums"
    >
      {time}
    </span>
  );
}

/** The microphone's level over the last seconds, newest to the right; at rest until it is on. */
function Levels({ level, on }: { level: () => number | null; on: boolean }) {
  const { wide } = useDecisionDeckHost();
  const bars = wide ? 60 : 36;
  const [levels, setLevels] = useState<number[]>([]);
  const read = useRef(level);
  read.current = level;
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(
      () => setLevels((now) => [...now.slice(1 - bars), read.current() ?? 0.15]),
      80,
    );
    return () => clearInterval(timer);
  }, [bars, on]);
  return (
    <span className="flex h-10 min-w-0 flex-1 items-center justify-between" aria-hidden="true">
      {Array.from({ length: bars }, (_, index) => {
        const value = levels[levels.length - bars + index] ?? 0;
        return (
          <span
            // Fixed slots: the meter scrolls by shifting values, not keys.
            // oxlint-disable-next-line react/no-array-index-key
            key={index}
            className="w-[3px] rounded-full bg-og-fg transition-[height] duration-[80ms]"
            style={{
              height: 4 + Math.round(value * 36),
              opacity: 0.35 + (index / bars) * 0.65,
            }}
          />
        );
      })}
    </span>
  );
}

function SpeakPanel(props: DecisionCardFooterProps & { voice: DecisionCardVoice }) {
  const { card, fill, onPanel, voice } = props;
  const t = useOpenGeniText();
  const act = useAct();
  const { status } = voice;
  const on = voice.startedAt !== null;
  // Enter sends as soon as the microphone is on, and tries again after an error.
  const main = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (on || status === "error") main.current?.focus({ preventScroll: true });
  }, [on, status]);
  // Opening the panel is what starts it.
  const started = useRef(false);
  const start = voice.start;
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    start();
  }, [start]);
  const heard = useRef(false);
  if (status !== "idle") heard.current = true;
  const stopped = status === "idle" && heard.current;
  // It ended without words to send, or its time ran out: what it heard is written.
  useEffect(() => {
    if (stopped) onPanel("write");
  }, [onPanel, stopped]);
  const line = "flex min-h-14 items-center gap-3.5 text-[15px] leading-[21px]";
  const half = cn(act, "flex-1");
  if (status === "error") {
    return (
      <div className={PANEL}>
        <p role="alert" className={cn(line, "text-og-fg")}>
          {voice.error}
        </p>
        <div className="flex gap-2.5">
          <Button
            type="button"
            variant="outline"
            className={half}
            onClick={() => {
              voice.discard();
              onPanel("none");
            }}
          >
            {t("decisionCards.discardRecording")}
          </Button>
          <Button ref={main} type="button" className={half} onClick={voice.again}>
            {t("decisionCards.tryAgain")}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className={PANEL}>
      {card.html ? <GoesWith fill={fill} /> : null}
      <div className={line}>
        {status === "writing" ? (
          <p role="status" className="flex items-center gap-3 text-og-fg-muted">
            <LoaderCircleIcon
              aria-hidden="true"
              className="size-[18px] motion-safe:animate-og-tw-spin"
            />
            {t("decisionCards.writingItDown")}
          </p>
        ) : (
          <>
            <Levels level={voice.level} on={on} />
            <RecordingClock startedAt={voice.startedAt} />
          </>
        )}
      </div>
      {voice.silent ? (
        <p role="status" className="-mt-2 text-[13px] leading-[18px] text-og-fg-muted">
          {voice.silent}
        </p>
      ) : null}
      <div className="flex gap-2.5">
        <Button
          type="button"
          variant="outline"
          className={half}
          onClick={() => {
            voice.discard();
            onPanel("none");
          }}
        >
          {t("decisionCards.cancel")}
        </Button>
        <Button ref={main} type="button" className={half} disabled={!on} onClick={voice.send}>
          {t("decisionCards.send")}
        </Button>
      </div>
    </div>
  );
}
