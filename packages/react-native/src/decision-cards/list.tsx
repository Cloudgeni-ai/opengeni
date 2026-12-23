// Every card at a glance: what waits, what the agents have, what comes back
// later and what was answered lately.
import {
  decisionCardMoveWords,
  decisionCardWhen,
  type DecisionStackSnapshot,
} from "@opengeni/react/decision-cards-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { DecisionCard } from "@opengeni/sdk";
import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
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
          <Text numberOfLines={3} style={{ ...small, color: c["fg-muted"] }}>
            {props.line}
          </Text>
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

function Section(props: { title: string; count?: number; children: ReactNode }) {
  const theme = useNativeTimelineTheme();
  return (
    <View>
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
      {props.children}
    </View>
  );
}

export function DecisionCardList(props: {
  stack: DecisionStackSnapshot;
  onShow: (card: DecisionCard) => void;
  /** Bring a card that was put away back now; rejects when it couldn't. */
  onBringBack: (card: DecisionCard) => Promise<void>;
}) {
  const { stack } = props;
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { onOpenChat, subjectId } = useDecisionCardHost();
  const [bringing, setBringing] = useState<{ id: string; failed: boolean } | null>(null);

  /** How the last answer reads: the person's own, someone else's, or an agent's for them. */
  const said = (card: DecisionCard): string => {
    const move = stack.unsent.get(card.id)?.move;
    if (move) return t("decisionCards.youWhat", { what: decisionCardMoveWords(card, move, t) });
    const last = card.answers.at(-1);
    if (!last) return "";
    if (last.agentSessionId) return t("decisionCards.answeredForYou", { said: last.said });
    return last.by.subjectId === subjectId
      ? t("decisionCards.youWhat", { what: last.said })
      : t("decisionCards.personWhat", { name: last.by.label, what: last.said });
  };
  const onItsWay = (card: DecisionCard): string | null => {
    const unsent = stack.unsent.get(card.id);
    if (!unsent) return null;
    return unsent.delayed ? t("decisionCards.notSentYet") : null;
  };
  const bringBack = (card: DecisionCard) => {
    setBringing({ id: card.id, failed: false });
    props.onBringBack(card).then(
      () => setBringing(null),
      () => setBringing({ id: card.id, failed: true }),
    );
  };

  return (
    <View style={{ gap: 20 }}>
      <Section title={t("decisionCards.waitingOnYou")} count={stack.waiting.length}>
        {stack.waiting.length === 0 ? (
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
          stack.waiting.map((card) => (
            <Row
              key={card.id}
              card={card}
              current={card.id === stack.current?.id}
              line={
                card.kind === "fyi" ? t("decisionCards.goodToKnow") : (card.ifYouWait ?? card.body)
              }
              onPress={() => props.onShow(card)}
            />
          ))
        )}
      </Section>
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
                extraTone={failed ? "danger" : "plain"}
                onPress={() => onOpenChat(card)}
                action={
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${t("decisionCards.showNow")}, ${card.title}`}
                    disabled={bringing?.id === card.id && !bringing.failed}
                    onPress={() => bringBack(card)}
                    style={({ pressed }) => ({
                      minHeight: 44,
                      justifyContent: "center",
                      marginHorizontal: 8,
                      paddingHorizontal: 14,
                      borderRadius: 12,
                      borderWidth: 1,
                      borderColor: c.border,
                      backgroundColor: pressed ? c["surface-2"] : c["surface-1"],
                      opacity: bringing?.id === card.id && !bringing.failed ? 0.5 : 1,
                    })}
                  >
                    <Text
                      style={{
                        ...fontStyle(theme, 500),
                        fontSize: 14,
                        lineHeight: 20,
                        color: c.fg,
                      }}
                    >
                      {t("decisionCards.showNow")}
                    </Text>
                  </Pressable>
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
              line={card.state === "withdrawn" ? t("decisionCards.takenAway") : said(card)}
              extra={card.failed ? t("decisionCards.agentStopped") : null}
              extraTone="danger"
              onPress={() => onOpenChat(card)}
            />
          ))}
        </Section>
      ) : null}
    </View>
  );
}
