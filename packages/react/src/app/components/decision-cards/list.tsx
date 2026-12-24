// Every card at a glance: what waits, what the agents have, what comes back
// later and what was answered lately.
import type { DecisionCard } from "@opengeni/sdk";
import { useState, type ReactNode } from "react";

import {
  DECISION_CARD_PRIORITIES,
  decisionCardCouldntWords,
  decisionCardLastWords,
  decisionCardPriority,
  decisionCardPriorityWords,
  decisionCardWhen,
  type DecisionStackSnapshot,
} from "../../../decision-cards-model";
import { useOpenGeniText } from "../../../messages";
import { notificationPlainText } from "../../../notification-text";
import { Button } from "../../../ui/button";
import { Link } from "../../lib/navigation";
import { cn } from "../../lib/utils";
import {
  DecisionCardAvatar,
  decisionCardChat,
  useDecisionCardAsker,
  useDecisionDeckHost,
} from "./host";

function Row(props: {
  card: DecisionCard;
  /** What the person did, or what waiting costs. */
  line: string;
  /** Something about it to notice, under the line. */
  extra?: string | null | undefined;
  danger?: boolean | undefined;
  current?: boolean | undefined;
  /** Shows the card; without it the row opens the card's chat. */
  onShow?: (() => void) | undefined;
  action?: ReactNode;
}) {
  const { card } = props;
  const asker = useDecisionCardAsker(card);
  const className = cn(
    "flex min-w-0 flex-1 cursor-pointer gap-2.5 rounded-[10px] px-2 py-[9px] text-left no-underline transition-colors duration-[120ms]",
    "hover:bg-og-hover",
    props.current && "bg-og-selection hover:bg-og-selection",
  );
  const content = (
    <>
      <DecisionCardAvatar card={card} asker={asker} />
      <span className="min-w-0 flex-1 break-words">
        <span className="line-clamp-2 text-[14px] leading-5 font-medium text-og-fg pointer-coarse:text-[15px]">
          {card.title}
        </span>
        <span className="line-clamp-3 text-[13px] leading-[18px] text-og-fg-muted">
          {props.line}
        </span>
        {props.extra ? (
          <span
            className={cn(
              "block text-[13px] leading-[18px]",
              props.danger ? "text-og-danger" : "text-og-fg-label",
            )}
          >
            {props.extra}
          </span>
        ) : null}
      </span>
    </>
  );
  return (
    <li className="flex items-center gap-1">
      {props.onShow ? (
        <button
          type="button"
          aria-current={props.current ? "true" : undefined}
          onClick={props.onShow}
          className={className}
        >
          {content}
        </button>
      ) : (
        <Link {...decisionCardChat(card)} className={className}>
          {content}
        </Link>
      )}
      {props.action}
    </li>
  );
}

function SectionTitle(props: { title: string; count?: number | undefined }) {
  return (
    <h2 className="px-2 pb-1 text-[13px] leading-5 font-medium text-og-fg-muted">
      {props.title}
      {props.count ? <span className="ml-1.5 tabular-nums">{props.count}</span> : null}
    </h2>
  );
}

function Section(props: { title: string; count?: number | undefined; children: ReactNode }) {
  return (
    <section>
      <SectionTitle title={props.title} count={props.count} />
      <ul className="flex flex-col">{props.children}</ul>
    </section>
  );
}

export function DecisionCardList(props: {
  stack: DecisionStackSnapshot;
  /** Something that isn't a card needs the person too. */
  moreWaiting?: boolean | undefined;
  onShow: (card: DecisionCard) => void;
  /** Bring a card that was put away back now; rejects when it couldn't. */
  onBringBack: (card: DecisionCard) => Promise<void>;
  /** Take back what an agent answered for the person; rejects when it couldn't. */
  onTakeBack: (card: DecisionCard) => Promise<void>;
  /** Answer a card after all that its agent went on without. */
  onChange: (card: DecisionCard) => void;
  /** Look at every workspace again. */
  onAll: () => void;
}) {
  const { stack } = props;
  const levels = DECISION_CARD_PRIORITIES.flatMap((priority) => {
    const cards = stack.waiting.filter((card) => decisionCardPriority(card) === priority);
    return cards.length > 0 ? [{ priority, cards }] : [];
  });
  const t = useOpenGeniText();
  const { subjectId } = useDecisionDeckHost();
  /** The card on its way back into the stack. */
  const [returning, setReturning] = useState<{ id: string; error?: unknown } | null>(null);
  const comes = (card: DecisionCard) => returning?.id === card.id && !("error" in returning);
  const failed = (card: DecisionCard) => returning?.id === card.id && "error" in returning;
  const said = (card: DecisionCard) => decisionCardLastWords(card, stack, subjectId, t);
  const onItsWay = (card: DecisionCard) =>
    stack.unsent.get(card.id)?.delayed ? t("decisionCards.notSentYet") : null;
  const comeBack = (card: DecisionCard, back: (card: DecisionCard) => Promise<void>) => {
    setReturning({ id: card.id });
    back(card).then(
      () => setReturning(null),
      (error: unknown) => setReturning({ id: card.id, error }),
    );
  };
  return (
    <div className="flex flex-col gap-5">
      {stack.waiting.length === 0 && props.moreWaiting ? null : (
        <section className="flex flex-col gap-1.5">
          <SectionTitle title={t("decisionCards.waitingOnYou")} count={stack.waiting.length} />
          {levels.length === 0 ? (
            <p className="px-2 py-1 text-[14px] leading-5 text-og-fg-muted">
              {t("decisionCards.nothing")}
            </p>
          ) : (
            <div className="flex flex-col gap-3">
              {levels.map(({ cards, priority }) => (
                <div key={priority}>
                  <h3 className="px-2 pb-0.5 text-[13px] leading-5 font-semibold text-og-fg">
                    {decisionCardPriorityWords(priority, t)}
                  </h3>
                  <ul className="flex flex-col">
                    {cards.map((card) => (
                      <Row
                        key={card.id}
                        card={card}
                        current={card.id === stack.current?.id}
                        line={card.ifYouWait ?? notificationPlainText(card.body)}
                        onShow={() => props.onShow(card)}
                      />
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
      {stack.elsewhere > 0 ? (
        <button
          type="button"
          onClick={props.onAll}
          className="-mt-3 min-h-9 cursor-pointer rounded-[10px] px-2 text-left text-[13px] leading-5 text-og-fg-muted transition-colors duration-[120ms] hover:bg-og-hover hover:text-og-fg pointer-coarse:min-h-11"
        >
          {t("decisionCards.elsewhere", { count: stack.elsewhere })}
        </button>
      ) : null}
      {stack.forYou.length > 0 ? (
        <Section title={t("decisionCards.answeredForYou")} count={stack.forYou.length}>
          {stack.forYou.map((card) => (
            <Row
              key={card.id}
              card={card}
              line={said(card)}
              extra={
                failed(card)
                  ? decisionCardCouldntWords("take_back", returning?.error, t)
                  : card.failed
                    ? t("decisionCards.agentStopped")
                    : null
              }
              danger
              action={
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={`${t("decisionCards.takeBack")}, ${card.title}`}
                  disabled={comes(card)}
                  onClick={() => comeBack(card, props.onTakeBack)}
                  className="mr-1 pointer-coarse:h-11 pointer-coarse:rounded-[12px]"
                >
                  {t("decisionCards.takeBack")}
                </Button>
              }
            />
          ))}
        </Section>
      ) : null}
      {stack.withAgents.length > 0 ? (
        <Section title={t("decisionCards.withYourAgents")} count={stack.withAgents.length}>
          {stack.withAgents.map((card) => (
            <Row key={card.id} card={card} line={said(card)} extra={onItsWay(card)} />
          ))}
        </Section>
      ) : null}
      {stack.away.length > 0 ? (
        <Section title={t("decisionCards.comingBack")} count={stack.away.length}>
          {stack.away.map((card) => (
            <Row
              key={card.id}
              card={card}
              line={
                card.awayUntil
                  ? t("decisionCards.backWhen", {
                      when: decisionCardWhen(new Date(card.awayUntil), t),
                    })
                  : ""
              }
              extra={
                failed(card)
                  ? decisionCardCouldntWords("bring_back", returning?.error, t)
                  : onItsWay(card)
              }
              danger={failed(card)}
              action={
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={`${t("decisionCards.showNow")}, ${card.title}`}
                  disabled={comes(card)}
                  onClick={() => comeBack(card, props.onBringBack)}
                  className="mr-1 pointer-coarse:h-11 pointer-coarse:rounded-[12px]"
                >
                  {t("decisionCards.showNow")}
                </Button>
              }
            />
          ))}
        </Section>
      ) : null}
      {stack.settled.length > 0 ? (
        <Section title={t("decisionCards.earlier")}>
          {stack.settled.map((card) => (
            <Row
              key={card.id}
              card={card}
              line={said(card)}
              extra={card.failed ? t("decisionCards.agentStopped") : null}
              danger
              action={
                card.state === "assumed" ? (
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={`${t("decisionCards.change")}, ${card.title}`}
                    onClick={() => props.onChange(card)}
                    className="mr-1 pointer-coarse:h-11 pointer-coarse:rounded-[12px]"
                  >
                    {t("decisionCards.change")}
                  </Button>
                ) : null
              }
            />
          ))}
        </Section>
      ) : null}
    </div>
  );
}
