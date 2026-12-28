import {
  approvedInstead,
  dismissUnsentToolReview,
  type ToolReviewUnsent,
  unsentToolReviewCopyText,
  unsentToolReviewText,
  useUnsentToolReviews,
} from "@opengeni/react/approval-review-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { DecisionActions, DecisionButton, DecisionCard } from "../decision-card";
import { HEADING_MAX_FONT_SCALE, fontStyle, useNativeTimelineTheme } from "../theme";
import { WholeWordText } from "../whole-word-text";
import { NativeReviewContent } from "./review-content";
import { ReviewBody, SHRINK } from "./strip-parts";

/**
 * Says that a person's own version of an email wasn't sent, and shows the one
 * that was, as on the web. One at a time: the newest, until it is dismissed.
 */
export function UnsentToolReviewNotices({
  scope,
  waiting,
  onCopy,
}: {
  /** The chat whose notices these are; every one without it. */
  scope?: string | undefined;
  /** Ids of the actions whose cards still show. */
  waiting?: readonly string[] | undefined;
  /** Puts text on the clipboard; without it the notice offers no copy. */
  onCopy?: ((text: string) => void) | undefined;
}) {
  const entry = useUnsentToolReviews({ scope, waiting }).at(-1);
  return entry ? <UnsentNotice key={entry.id} entry={entry} onCopy={onCopy} /> : null;
}

/** One of them, for a place that shows one thing at a time. */
export function UnsentNotice({
  entry,
  onCopy,
  onDismiss,
}: {
  entry: ToolReviewUnsent;
  onDismiss?: (() => void) | undefined;
  onCopy: ((text: string) => void) | undefined;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const { title, line } = unsentToolReviewText(t, entry);
  const approved = approvedInstead(entry);
  const mine = unsentToolReviewCopyText(t, entry);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <DecisionCard accessibilityLabel={title} style={SHRINK}>
      <View style={{ padding: 16, gap: 12, ...SHRINK }}>
        <WholeWordText
          accessibilityRole="header"
          maxFontSizeMultiplier={HEADING_MAX_FONT_SCALE}
          style={{
            ...fontStyle(theme, 600),
            fontSize: theme.size.md,
            lineHeight: 22,
            color: theme.colors.fg,
          }}
        >
          {title}
        </WholeWordText>
        <ReviewBody>
          <Text
            accessibilityRole="alert"
            style={{
              ...fontStyle(theme),
              fontSize: theme.size.base,
              lineHeight: 20,
              color: theme.colors.fg,
            }}
          >
            {line}
          </Text>
          {approved ? (
            <NativeReviewContent
              review={approved}
              edit={null}
              busy={false}
              canApprove={false}
              actionable={false}
            />
          ) : null}
        </ReviewBody>
        <DecisionActions
          pair
          primary={
            <DecisionButton
              kind="secondary"
              label={t("toolActionReview.edit.dismiss")}
              onPress={onDismiss ?? (() => dismissUnsentToolReview(entry.id))}
            />
          }
          secondary={
            onCopy && mine ? (
              <DecisionButton
                kind="secondary"
                label={copied ? t("copyButton.copied") : t("toolActionReview.unsent.copyMine")}
                onPress={() => {
                  onCopy(mine);
                  setCopied(true);
                }}
              />
            ) : undefined
          }
        />
      </View>
    </DecisionCard>
  );
}
