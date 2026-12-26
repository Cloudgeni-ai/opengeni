// Every card at a glance: what waits, what the agents have, what comes back
// later and what was answered lately.
import {
  DECISION_CARD_PRIORITIES,
  decisionCardCouldntWords,
  decisionCardLastWords,
  decisionCardPriority,
  decisionCardListLine,
  decisionCardPriorityWords,
  decisionCardWhen,
  type DecisionStackSnapshot,
} from "@opengeni/react/decision-cards-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { DecisionCard } from "@opengeni/sdk";
import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon } from "../timeline/icon";
import { fontStyle, useNativeTimelineTheme } from "../timeline/theme";
import { DecisionCardAvatar, useDecisionCardAsker, useDecisionCardHost } from "./body";

function Row(props: {
  card: DecisionCard;
  /** What the person did, or what waiting costs. */
  line: string;
  /** Something about it to notice, under the line. */
  extra?: string | null | undefined;
  extraTone?: "plain" | "danger" | undefined;
  current?: boolean | undefined;
  onPress: () => void;
  action?: ReactNode;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const asker = useDecisionCardAsker(props.card);
  const small = { ...fontStyle(theme), fontSize: 13, lineHeight: 18 };
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        borderRadius: 10,
        backgroundColor: props.current ? c.selection : "transparent",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected: Boolean(props.current) }}
        onPress={props.onPress}
        style={({ pressed }) => ({
          flex: 1,
          minHeight: 44,
          flexDirection: "row",
          gap: 10,
          paddingHorizontal: 8,
          paddingVertical: 10,
          borderRadius: 10,
          backgroundColor: pressed ? c["surface-2"] : "transparent",
        })}
      >
        <DecisionCardAvatar card={props.card} asker={asker} />
        <View style={{ flex: 1 }}>
          <Text
            numberOfLines={2}
            style={{ ...fontStyle(theme, 500), fontSize: 15, lineHeight: 20, color: c.fg }}
          >
            {props.card.title}
          </Text>
          {props.line ? (
            <Text numberOfLines={3} style={{ ...small, color: c["fg-muted"] }}>
              {props.line}
            </Text>
          ) : null}
          {props.extra ? (
            <Text
              style={{ ...small, color: props.extraTone === "danger" ? c.danger : c["fg-label"] }}
            >
              {props.extra}
            </Text>
          ) : null}
        </View>
      </Pressable>
      {props.action}
    </View>
  );
}

/** A short button at the end of a card's line. */
function RowButton(props: {
  label: string;
  title: string;
  disabled?: boolean | undefined;
  onPress: () => void;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${props.label}, ${props.title}`}
      accessibilityState={{ disabled: Boolean(props.disabled) }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => ({
        minHeight: 44,
        justifyContent: "center",
        marginHorizontal: 8,
        paddingHorizontal: 14,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: pressed ? c["surface-2"] : c["surface-1"],
        opacity: props.disabled ? 0.5 : 1,
      })}
    >
      <Text style={{ ...fontStyle(theme, 500), fontSize: 14, lineHeight: 20, color: c.fg }}>
        {props.label}
      </Text>
    </Pressable>
  );
}

function SectionTitle(props: { title: string; count?: number | undefined }) {
  const theme = useNativeTimelineTheme();
  return (
    <Text
      accessibilityRole="header"
      style={{
        ...fontStyle(theme, 500),
        paddingHorizontal: 8,
        paddingBottom: 4,
        fontSize: 13,
        lineHeight: 20,
        color: theme.colors["fg-muted"],
        fontVariant: ["tabular-nums"],
      }}
    >
      {props.title}
      {props.count ? `  ${props.count}` : ""}
    </Text>
  );
}

function Section(props: { title: string; count?: number | undefined; children: ReactNode }) {
  return (
    <View>
      <SectionTitle title={props.title} count={props.count} />
      {props.children}
    </View>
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
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { onOpenChat, subjectId } = useDecisionCardHost();
  /** The card on its way back into the stack. */
  const [returning, setReturning] = useState<{ id: string; error?: unknown } | null>(null);
  const comes = (card: DecisionCard) => returning?.id === card.id && !("error" in returning);
  const failed = (card: DecisionCard) => returning?.id === card.id && "error" in returning;

  const said = (card: DecisionCard) => decisionCardLastWords(card, stack, subjectId, t);
  const onItsWay = (card: DecisionCard): string | null => {
    const unsent = stack.unsent.get(card.id);
    if (!unsent) return null;
    return unsent.delayed ? t("decisionCards.notSentYet") : null;
  };
  const comeBack = (card: DecisionCard, back: (card: DecisionCard) => Promise<void>) => {
    setReturning({ id: card.id });
    back(card).then(
      () => setReturning(null),
      (error: unknown) => setReturning({ id: card.id, error }),
    );
  };

  return (
    <View style={{ gap: 20 }}>
      {stack.waiting.length === 0 && props.moreWaiting ? null : (
        <View>
          <SectionTitle title={t("decisionCards.waitingOnYou")} count={stack.waiting.length} />
          {levels.length === 0 ? (
            <Text
              style={{
                ...fontStyle(theme),
                paddingHorizontal: 8,
                paddingVertical: 4,
                fontSize: 15,
                lineHeight: 20,
                color: c["fg-muted"],
              }}
            >
              {t("decisionCards.nothing")}
            </Text>
          ) : (
            <View style={{ gap: 12 }}>
              {levels.map(({ cards, priority }) => (
                <View key={priority}>
                  <Text
                    accessibilityRole="header"
                    style={{
                      ...fontStyle(theme, 600),
                      paddingHorizontal: 8,
                      paddingBottom: 2,
                      fontSize: 13,
                      lineHeight: 20,
                      color: c.fg,
                    }}
                  >
                    {decisionCardPriorityWords(priority, t)}
                  </Text>
                  {cards.map((card) => (
                    <Row
                      key={card.id}
                      card={card}
                      current={card.id === stack.current?.id}
                      line={decisionCardListLine(card)}
                      onPress={() => props.onShow(card)}
                    />
                  ))}
                </View>
              ))}
            </View>
          )}
        </View>
      )}
      {stack.elsewhere > 0 ? (
        <Pressable
          accessibilityRole="button"
          onPress={props.onAll}
          style={({ pressed }) => ({
            minHeight: 44,
            justifyContent: "center",
            marginTop: -12,
            paddingHorizontal: 8,
            borderRadius: 10,
            backgroundColor: pressed ? c["surface-2"] : "transparent",
          })}
        >
          <Text style={{ ...fontStyle(theme), fontSize: 13, lineHeight: 20, color: c["fg-muted"] }}>
            {t("decisionCards.elsewhere", { count: stack.elsewhere })}
          </Text>
        </Pressable>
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
              extraTone="danger"
              onPress={() => onOpenChat(card)}
              action={
                <RowButton
                  label={t("decisionCards.takeBack")}
                  title={card.title}
                  disabled={comes(card)}
                  onPress={() => comeBack(card, props.onTakeBack)}
                />
              }
            />
          ))}
        </Section>
      ) : null}
      {stack.withAgents.length > 0 ? (
        <Section title={t("decisionCards.withYourAgents")} count={stack.withAgents.length}>
          {stack.withAgents.map((card) => (
            <Row
              key={card.id}
              card={card}
              line={said(card)}
              extra={onItsWay(card)}
              onPress={() => onOpenChat(card)}
            />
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
              extraTone={failed(card) ? "danger" : "plain"}
              onPress={() => onOpenChat(card)}
              action={
                <RowButton
                  label={t("decisionCards.showNow")}
                  title={card.title}
                  disabled={comes(card)}
                  onPress={() => comeBack(card, props.onBringBack)}
                />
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
              extraTone="danger"
              onPress={() => onOpenChat(card)}
              action={
                card.state === "assumed" ? (
                  <RowButton
                    label={t("decisionCards.change")}
                    title={card.title}
                    onPress={() => props.onChange(card)}
                  />
                ) : null
              }
            />
          ))}
        </Section>
      ) : null}
    </View>
  );
}

/** The way to what isn't a card, at the foot of the list and always in sight. */
export function AlsoLine(props: {
  label: string;
  onPress: () => void;
  /** Centred on the page by itself: as wide as its words, not as a row in the list. */
  alone?: boolean | undefined;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      style={({ pressed }) => ({
        minHeight: 44,
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 8,
        borderRadius: 10,
        backgroundColor: pressed ? c["surface-2"] : "transparent",
      })}
    >
      <Text
        style={{
          ...fontStyle(theme),
          // On the phone itself a label that may grow takes the page's whole width, centred or not.
          flexGrow: props.alone ? 0 : 1,
          flexShrink: 1,
          fontSize: 14,
          lineHeight: 20,
          color: c["fg-muted"],
        }}
      >
        {props.label}
      </Text>
      <Icon name="chevron-right" size={16} color={c["fg-muted"]} />
    </Pressable>
  );
}
