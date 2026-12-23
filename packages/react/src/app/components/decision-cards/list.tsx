// Every card at a glance: what waits, what the agents have, what comes back
// later and what was answered lately.
import type { DecisionCard } from "@opengeni/sdk";
import { useState, type ReactNode } from "react";

import {
  decisionCardLastWords,
  decisionCardWhen,
  type DecisionStackSnapshot,
} from "../../../decision-cards-model";
import { useOpenGeniText } from "../../../messages";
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

function Section(props: { title: string; count?: number | undefined; children: ReactNode }) {
  return (
    <section>
      <h2 className="px-2 pb-1 text-[13px] leading-5 font-medium text-og-fg-muted">
        {props.title}
        {props.count ? <span className="ml-1.5 tabular-nums">{props.count}</span> : null}
      </h2>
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
}) {
  const { stack } = props;
  const t = useOpenGeniText();
  const { subjectId } = useDecisionDeckHost();
  const [bringing, setBringing] = useState<{ id: string; failed: boolean } | null>(null);
  const said = (card: DecisionCard) => decisionCardLastWords(card, stack, subjectId, t);
  const onItsWay = (card: DecisionCard) =>
    stack.unsent.get(card.id)?.delayed ? t("decisionCards.notSentYet") : null;
  const bringBack = (card: DecisionCard) => {
    setBringing({ id: card.id, failed: false });
    props.onBringBack(card).then(
      () => setBringing(null),
      () => setBringing({ id: card.id, failed: true }),
    );
  };
  return (
    <div className="flex flex-col gap-5">
      {stack.waiting.length === 0 && props.moreWaiting ? null : (
        <Section title={t("decisionCards.waitingOnYou")} count={stack.waiting.length}>
          {stack.waiting.length === 0 ? (
            <li className="px-2 py-1 text-[14px] leading-5 text-og-fg-muted">
              {t("decisionCards.nothing")}
            </li>
          ) : (
            stack.waiting.map((card) => (
              <Row
                key={card.id}
                card={card}
                current={card.id === stack.current?.id}
                line={
                  card.kind === "fyi"
                    ? t("decisionCards.goodToKnow")
                    : (card.ifYouWait ?? card.body)
                }
                onShow={() => props.onShow(card)}
              />
            ))
          )}
        </Section>
      )}
      {stack.withAgents.length > 0 ? (
        <Section title={t("decisionCards.withYourAgents")} count={stack.withAgents.length}>
          {stack.withAgents.map((card) => (
            <Row key={card.id} card={card} line={said(card)} extra={onItsWay(card)} />
          ))}
        </Section>
      ) : null}
      {stack.away.length > 0 ? (
        <Section title={t("decisionCards.comingBack")} count={stack.away.length}>
          {stack.away.map((card) => {
            const failed = bringing?.id === card.id && bringing.failed;
            return (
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
                extra={failed ? t("decisionCards.couldnTBringItBack") : onItsWay(card)}
                danger={failed}
                action={
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={`${t("decisionCards.showNow")}, ${card.title}`}
                    disabled={bringing?.id === card.id && !bringing.failed}
                    onClick={() => bringBack(card)}
                    className="mr-1 pointer-coarse:h-11 pointer-coarse:rounded-[12px]"
                  >
                    {t("decisionCards.showNow")}
                  </Button>
                }
              />
            );
          })}
        </Section>
      ) : null}
      {stack.settled.length > 0 ? (
        <Section title={t("decisionCards.answeredLately")}>
          {stack.settled.map((card) => (
            <Row
              key={card.id}
              card={card}
              line={said(card)}
              extra={card.failed ? t("decisionCards.agentStopped") : null}
              danger
            />
          ))}
        </Section>
      ) : null}
    </div>
  );
}
