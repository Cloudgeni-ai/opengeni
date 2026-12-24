import {
  type ToolReviewParts,
  type ToolReviewPartsOptions,
  useToolReviewPartsState,
} from "@opengeni/react/approval-review-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import { fontStyle, useNativeTimelineTheme } from "../theme";
import { NativeReviewContent } from "./review-content";

export type NativeToolReviewParts = ToolReviewParts<ReactNode>;

/**
 * One approval's title, content and buttons, for a host that draws the card
 * around them itself: the same as `useToolReviewParts` on the web. What the
 * person wrote stays when a decision fails, is undone or the card is
 * remounted.
 */
export function useToolReviewParts(options: ToolReviewPartsOptions): NativeToolReviewParts {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const state = useToolReviewPartsState(options);
  const { colors } = theme;
  const small = { ...fontStyle(theme), fontSize: theme.size.sm, lineHeight: 18 };
  const cause = state.failure?.cause;
  return {
    title: state.review.title,
    accountLabel: state.review.accountLabel,
    editing: state.edit?.editing ?? false,
    actions: state.actions,
    content: (
      <View style={{ gap: 12 }}>
        <NativeReviewContent
          review={state.review}
          edit={state.edit}
          busy={state.busy}
          canApprove={state.canApprove}
        />
        {state.notice ? (
          <Text style={{ ...small, color: colors["fg-muted"] }}>{state.notice}</Text>
        ) : null}
        {state.failure ? (
          <Text accessibilityRole="alert" style={{ ...small, color: colors["status-failed"] }}>
            {t(
              state.failure.decision === "approve"
                ? "approvalSurface.couldntSendApproval"
                : "approvalSurface.couldntSendDecline",
              { error: cause instanceof Error && cause.message ? cause.message : String(cause) },
            )}
          </Text>
        ) : null}
      </View>
    ),
  };
}
