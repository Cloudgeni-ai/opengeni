// How much waiting costs the person, as a number with a fixed meaning. It is
// the whole order of the stack. The person can change it, and theirs wins.
import {
  DECISION_CARD_PRIORITIES,
  decisionCardPriority,
  decisionCardPriorityWords,
} from "@opengeni/react/decision-cards-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { DecisionCard } from "@opengeni/sdk";
import { useState } from "react";
import { Pressable } from "react-native";
import { Icon } from "../timeline/icon";
import { LabelText } from "../timeline/label-text";
import { CARD_CONTROL_MAX_FONT_SCALE, fontStyle, useNativeTimelineTheme } from "../timeline/theme";
import { useDecisionCardHost } from "./body";
import { PickSheet } from "./pick-sheet";

export function DecisionCardPriorityButton({ card }: { card: DecisionCard }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { onPriority } = useDecisionCardHost();
  const [open, setOpen] = useState(false);
  const priority = decisionCardPriority(card);
  const words = decisionCardPriorityWords(priority, t);
  // The agent went on already: nothing waits.
  if (card.state === "assumed") return null;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("decisionCards.priorityIs", { priority: words })}
        onPress={() => setOpen(true)}
        hitSlop={{ top: 6, bottom: 6, left: 4, right: 8 }}
        style={({ pressed }) => ({
          minHeight: 36,
          flexShrink: 0,
          maxWidth: "60%",
          marginRight: -8,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 8,
          borderRadius: 10,
          backgroundColor: pressed ? c["surface-2"] : "transparent",
        })}
      >
        <LabelText
          maxFontSizeMultiplier={CARD_CONTROL_MAX_FONT_SCALE}
          style={{
            ...fontStyle(theme),
            flexShrink: 1,
            fontSize: 13,
            lineHeight: 20,
            color: c["fg-muted"],
          }}
        >
          {words}
        </LabelText>
        <Icon name="chevron-down" size={14} color={c["fg-muted"]} />
      </Pressable>
      <PickSheet
        open={open}
        onClose={() => setOpen(false)}
        title={t("decisionCards.priorityIs", { priority: words })}
        // Another chat's agent moved it; they agreed that it may, and see why.
        note={
          card.priorityReason
            ? t("decisionCards.priorityBecause", { because: card.priorityReason.because })
            : null
        }
        value={priority}
        options={DECISION_CARD_PRIORITIES.map((each) => ({
          value: each,
          label: decisionCardPriorityWords(each, t),
          detail: String(each),
        }))}
        onPick={(picked) => onPriority(card, picked)}
      />
    </>
  );
}
